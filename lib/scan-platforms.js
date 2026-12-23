const fs = require('fs');
const path = require('path');
const cp = require('child_process');

// 扫描本机 Steam / Epic 已安装游戏，纯本地读取，不联网、不需要凭据。
// 返回条目统一结构：{ name, exePath, args, appId, cwd, platform, source, foundPath }

function safeStat(p) { try { return fs.statSync(p); } catch (e) { return null; } }
function safeRead(p, enc) { try { return fs.readFileSync(p, enc === undefined ? 'utf8' : enc); } catch (e) { return ''; } }
function safeDirs(p) { try { return fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return []; } }
function isFile(p) { const st = safeStat(p); return !!(st && st.isFile()); }
function isDir(p) { const st = safeStat(p); return !!(st && st.isDirectory()); }
function normPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim().replace(/^"|"$/g, '').replace(/\//g, '\\');
  s = s.replace(/^\\\\\?\\/, '').replace(/\\+/g, '\\');
  return s.replace(/\\+$/, '');
}

// ---------- Steam ----------

function steamInstallPath() {
  // 支持环境变量覆盖（便于测试/自定义安装位置）
  if (process.env.NEBULA_STEAM_ROOT && isDir(path.join(process.env.NEBULA_STEAM_ROOT, 'steamapps'))) {
    return process.env.NEBULA_STEAM_ROOT;
  }
  // 纯文件系统探测：常见安装位置（不依赖 reg.exe，兼容受限环境）
  const drives = driveLetters();
  const candidates = [];
  for (const d of drives) {
    candidates.push(path.join(d, 'Program Files (x86)', 'Steam'));
    candidates.push(path.join(d, 'Program Files', 'Steam'));
    candidates.push(path.join(d, 'Steam'));
  }
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
    if (base) candidates.push(path.join(base, 'Steam'));
  }
  for (const p of candidates) {
    if (p && isDir(path.join(p, 'steamapps'))) return p;
  }
  return '';
}

// 解析 Valve VDF/ACF：返回顶层键值对（字符串），足够我们取 appid/name/folder/installdir
function parseVdf(text) {
  const out = {};
  const re = /"([^"]+)"\s+"([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2];
  return out;
}

function steamLibraryPaths(steamRoot) {
  const paths = [steamRoot];
  const vdfPath = path.join(steamRoot, 'steamapps', 'libraryfolders.vdf');
  const txt = safeRead(vdfPath);
  if (txt) {
    // 新格式："path"  "D:\\SteamLibrary"；旧格式："1" "D:\\SteamLibrary"
    const re = /"path"\s+"([^"]+)"/g;
    let m;
    while ((m = re.exec(txt))) {
      const p = normPath(m[1]);
      if (p && !paths.includes(p)) paths.push(p);
    }
    const reOld = /"[1-9]\d*"\s+"([^"]+)"/g;
    while ((m = reOld.exec(txt))) {
      const p = normPath(m[1]);
      if (p && isDir(p) && !paths.includes(p)) paths.push(p);
    }
  }
  return paths.filter(p => isDir(path.join(p, 'steamapps')));
}

function scanSteam() {
  const root = steamInstallPath();
  if (!root) return { ok: false, error: '未找到 Steam 安装目录', games: [] };
  const games = [];
  for (const lib of steamLibraryPaths(root)) {
    const appsDir = path.join(lib, 'steamapps');
    for (const entry of safeDirs(appsDir)) {
      if (!entry.isFile() || !/^appmanifest_\d+\.acf$/i.test(entry.name)) continue;
      const acf = parseVdf(safeRead(path.join(appsDir, entry.name)));
      if (!acf.appid || !acf.name) continue;
      const installdir = acf.installdir || acf.name;
      const common = path.join(appsDir, 'common', installdir);
      // 找主 exe：优先目录名同名 exe，否则取第一个非卸载 exe
      let exePath = '';
      for (const f of safeDirs(common)) {
        if (!f.isFile() || !/\.exe$/i.test(f.name)) continue;
        if (/unins|uninstall|setup|redist|crash|vcredist/i.test(f.name)) continue;
        if (f.name.replace(/\.exe$/i, '').toLowerCase() === installdir.toLowerCase()) { exePath = path.join(common, f.name); break; }
        if (!exePath) exePath = path.join(common, f.name);
      }
      if (!exePath) continue;
      games.push({
        name: acf.name,
        exePath,
        args: '',
        appId: String(acf.appid),
        cwd: common,
        platform: 'Steam',
        source: 'steam',
        foundPath: common
      });
    }
  }
  return { ok: true, games, root };
}

// ---------- 通用本地盘符与注册表 ----------

function driveLetters() {
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':';
    if (isDir(d + '\\')) out.push(d);
  }
  return out;
}

// 只读查询注册表字符串值，失败静默降级（不依赖它也能完成文件系统扫描）
function regValue(key, name) {
  if (process.platform !== 'win32') return '';
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  if (!isFile(reg)) return '';
  try {
    const buf = cp.execFileSync(reg, ['query', key, '/v', name], {
      timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    let text;
    try { text = new TextDecoder('gbk').decode(buf); } catch (e) { text = buf.toString('utf8'); }
    const m = text.match(new RegExp('^\\s*' + name + '\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+)$', 'im'));
    return m ? normPath(m[1].trim()) : '';
  } catch (e) { return ''; }
}

// ---------- Epic ----------

// Epic 清单目录：默认 %ProgramData%\Epic\EpicGamesLauncher\Data\Manifests，
// 自定义目录记录在注册表 AppDataPath / ModSdkMetadataDir。
function epicManifestCandidates() {
  const dirs = [];
  const add = p => {
    const n = normPath(p);
    if (n && !dirs.some(x => x.toLowerCase() === n.toLowerCase())) dirs.push(n);
  };
  if (process.env.NEBULA_EPIC_MANIFESTS) add(process.env.NEBULA_EPIC_MANIFESTS);
  if (process.env.NEBULA_EPIC_ROOT) add(path.join(process.env.NEBULA_EPIC_ROOT, 'Manifests'));

  for (const [key, val] of [
    ['HKLM\\SOFTWARE\\WOW6432Node\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKLM\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKCU\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKCU\\SOFTWARE\\Epic Games\\EOS', 'ModSdkMetadataDir']
  ]) {
    const v = regValue(key, val);
    if (!v) continue;
    if (val === 'ModSdkMetadataDir' || path.basename(v).toLowerCase() === 'manifests') add(v);
    else add(path.join(v, 'Manifests'));
  }

  if (process.env.PROGRAMDATA) add(path.join(process.env.PROGRAMDATA, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests'));
  add('C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests');
  if (process.env.LOCALAPPDATA) add(path.join(process.env.LOCALAPPDATA, 'EpicGamesLauncher', 'Data', 'Manifests'));

  for (const d of driveLetters()) {
    add(path.join(d, 'ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests'));
    add(path.join(d, 'EpicGamesLauncher', 'Data', 'Manifests'));
    add(path.join(d, 'Program Files (x86)', 'Epic Games', 'Launcher', 'Engine', 'Data', 'Manifests'));
    add(path.join(d, 'Program Files', 'Epic Games', 'Launcher', 'Engine', 'Data', 'Manifests'));
  }
  return dirs;
}

// 收集 .item：Epic 标准布局是 Manifests\*.item（顶层），
// 同时兼容子目录一层（如 Pending），顶层优先且按路径去重。
function collectItemFiles(dir) {
  const seen = new Set();
  const out = [];
  const push = p => {
    const k = p.toLowerCase();
    if (!seen.has(k) && /\.item$/i.test(p) && isFile(p)) { seen.add(k); out.push(p); }
  };
  for (const e of safeDirs(dir)) {
    if (e.isFile()) push(path.join(dir, e.name));
  }
  for (const e of safeDirs(dir)) {
    if (!e.isDirectory()) continue;
    const sub = path.join(dir, e.name);
    for (const f of safeDirs(sub)) if (f.isFile()) push(path.join(sub, f.name));
  }
  return out;
}

function findEpicManifestDir() {
  let best = null;
  let bestCount = 0;
  const checked = [];
  for (const dir of epicManifestCandidates()) {
    if (!isDir(dir)) continue;
    const items = collectItemFiles(dir);
    checked.push(dir);
    if (items.length > bestCount) { best = { dir, items }; bestCount = items.length; }
  }
  return { found: best, checked };
}

// 容错读取 .item：兼容 UTF-8 / UTF-8 BOM / UTF-16 BOM、// 与 /* */ 注释、尾逗号
function readItemText(file) {
  const buf = safeRead(file, null);
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) return buf.swap16().toString('utf16le');
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function cleanJson(text) {
  let out = '';
  let inStr = false, esc = false, i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      i++; continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2; while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2; while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2; continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') { i++; continue; }
    }
    out += ch; i++;
  }
  return out;
}

function parseItemJson(text) {
  if (!text) return null;
  try { return JSON.parse(cleanJson(text.replace(/^\uFEFF/, ''))); } catch (e) { return null; }
}

const BAD_EXE = /^(unins|uninstall|setup|install|redist|vcredist|crash|report|error|dxsetup|directx|eac|easyanticheat|battleye)/i;

function findEpicExe(install, item) {
  if (!isDir(install)) return '';
  const tryRel = rel => {
    if (!rel || typeof rel !== 'string') return '';
    const p = normPath(rel);
    if (!p) return '';
    const full = path.isAbsolute(p) ? p : path.join(install, p);
    return isFile(full) ? full : '';
  };
  // 优先清单声明的启动程序
  let exe = tryRel(item.LaunchExecutable);
  if (!exe && typeof item.LaunchCommand === 'string' && /\.exe\s*$/i.test(item.LaunchCommand.trim())) {
    exe = tryRel(item.LaunchCommand.trim());
  }
  if (exe) return exe;

  // 兜底：在InstallLocation下搜索主程序（最多3层），优先同名/Shipping/Binaries Win64
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const e of safeDirs(dir)) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (/^(\.egstore|__MACOSX|ThirdParty)$/i.test(e.name) || /\\Binaries\\ThirdParty\\/i.test(p + '\\')) continue;
        walk(p, depth + 1);
      } else if (e.isFile() && /\.exe$/i.test(e.name) && !BAD_EXE.test(e.name)) {
        candidates.push({ path: p, depth });
      }
    }
  };
  walk(install, 0);
  if (!candidates.length) return '';
  const preferred = [
    String(item.MandatoryAppFolderName || '').split('\\').pop(),
    path.basename(install),
    String(item.DisplayName || '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '')
  ].filter(Boolean).map(s => s.toLowerCase());
  const score = c => {
    const stem = path.basename(c.path).replace(/\.exe$/i, '').toLowerCase();
    let s = 0;
    if (preferred.some(p => stem === p)) s += 100;
    else if (preferred.some(p => stem.includes(p) || p.includes(stem))) s += 40;
    if (/shipping|release/i.test(stem)) s += 20;
    if (/\\binaries\\win(?:64|32)\\/i.test(c.path)) s += 10;
    return s - c.depth * 2;
  };
  candidates.sort((a, b) => score(b) - score(a));
  return candidates[0].path;
}

function scanEpic() {
  const { found, checked } = findEpicManifestDir();
  if (!found) {
    return {
      ok: false,
      error: checked.length ? '未找到含 .item 的 Epic 清单目录' : '未找到 Epic 安装目录',
      games: [], candidates: checked
    };
  }
  const manifestDir = found.dir;
  const games = [];
  const seenInstall = new Set();
  let skipped = 0;
  for (const file of found.items) {
    const item = parseItemJson(readItemText(file));
    if (!item || typeof item !== 'object') { skipped++; continue; }
    const name = typeof item.DisplayName === 'string' ? item.DisplayName.trim() : '';
    const install = normPath(item.InstallLocation);
    if (!name || !install) { skipped++; continue; }
    const key = install.toLowerCase();
    if (seenInstall.has(key)) { skipped++; continue; }
    const exePath = findEpicExe(install, item);
    if (!exePath) { skipped++; continue; }
    seenInstall.add(key);
    const cmd = typeof item.LaunchCommand === 'string' ? item.LaunchCommand.trim() : '';
    games.push({
      name,
      exePath,
      args: (cmd.startsWith('-') || cmd.startsWith('/')) ? cmd : '',
      // Epic AppName 是32位哈希，不能当作 Steam AppID 使用，留空以免误触发 Steam 素材接口
      appId: '',
      cwd: install,
      platform: 'Epic',
      source: 'epic',
      foundPath: install
    });
  }
  if (!games.length) {
    return {
      ok: false,
      error: 'Epic 清单目录 ' + manifestDir + ' 中找到 ' + found.items.length + ' 个 .item，但无有效游戏（跳过 ' + skipped + ' 个）',
      games: [], root: manifestDir, manifestDir, itemCount: found.items.length,
      itemSkipped: skipped, candidates: checked
    };
  }
  return {
    ok: true, games, root: manifestDir, manifestDir,
    itemCount: found.items.length, itemSkipped: skipped, candidates: checked
  };
}

// options.platforms 可选：['steam'] / ['epic'] / ['steam','epic']，未传则全部扫描
function scanAll(options) {
  const want = options && Array.isArray(options.platforms)
    ? new Set(options.platforms.map(x => String(x).toLowerCase()))
    : null;
  const doSteam = !want || want.has('steam');
  const doEpic = !want || want.has('epic');
  const steam = doSteam ? scanSteam() : { ok: false, error: '', games: [] };
  const epic = doEpic ? scanEpic() : { ok: false, error: '', games: [] };
  return {
    ok: steam.ok || epic.ok,
    steam: {
      ok: steam.ok, skipped: !doSteam, error: steam.error || '',
      count: steam.games.length, root: steam.root || ''
    },
    epic: {
      ok: epic.ok, skipped: !doEpic, error: epic.error || '', count: epic.games.length,
      root: epic.root || '', manifestDir: epic.manifestDir || '',
      itemCount: epic.itemCount || 0, itemSkipped: epic.itemSkipped || 0
    },
    games: steam.games.concat(epic.games)
  };
}

module.exports = { scanSteam, scanEpic, scanAll };
