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

// 展开注册表常见的 %ProgramData% / %LOCALAPPDATA% 等环境变量
function expandEnv(p) {
  if (!p || typeof p !== 'string') return '';
  return normPath(p.replace(/%([^%\\/]+)%/g, (m, k) => process.env[k] || m));
}

// ---------- Steam ----------

function steamInstallPath() {
  // 支持环境变量覆盖（便于测试/自定义安装位置）
  if (process.env.NEBULA_STEAM_ROOT && isDir(path.join(process.env.NEBULA_STEAM_ROOT, 'steamapps'))) {
    return process.env.NEBULA_STEAM_ROOT;
  }
  // 注册表优先：自定义安装到非默认盘符时，文件系统枚举可能找不到
  for (const [key, val] of [
    ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
    ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'],
    ['HKCU\\SOFTWARE\\Valve\\Steam', 'SteamPath']
  ]) {
    const p = regValue(key, val);
    if (p && isDir(path.join(p, 'steamapps'))) return p;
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

// 递归找 Steam 游戏主程序：很多游戏把 exe 放在 bin/x64、Binaries/Win64 等子目录，
// 只扫安装目录顶层会漏掉大量游戏。
function findSteamExe(common, installdir, name) {
  const candidates = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > 4 || visited > 4000) return;
    for (const e of safeDirs(dir)) {
      if (++visited > 4000) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (/^(redistributable|_CommonRedist|directx|vcredist|redist|Bonus|Extras|DLC|\.egstore)$/i.test(e.name)) continue;
        walk(full, depth + 1);
      } else if (e.isFile() && /\.exe$/i.test(e.name) &&
        !/^(unins|uninstall|setup|redist|vcredist|dxsetup|directx|install|launcher|crash|report|updater|eac|easyanticheat|bink|dotnet)/i.test(e.name)) {
        const stem = e.name.replace(/\.exe$/i, '');
        const key = String(name || installdir || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        let score = 0;
        if (stem.toLowerCase() === installdir.toLowerCase()) score += 20;
        else if (key && stem.toLowerCase().includes(key.slice(0, 8))) score += 10;
        if (/launcher|game|client|win64|win32|x64|shipping|release/i.test(stem)) score += 3;
        if (dir === common) score += 4;
        try { score += Math.min(10, safeStat(full).size / 10485760); } catch (err) { /* ignore */ }
        candidates.push({ full, score });
      }
    }
  };
  walk(common, 0);
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].full : '';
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
      if (!acf.appid || (!acf.name && !acf.installdir)) continue;
      const installdir = acf.installdir || acf.name;
      const common = path.join(appsDir, 'common', installdir);
      // 找主 exe：优先目录名同名 exe，否则取第一个非卸载 exe；顶层没有时递归子目录
      let exePath = '';
      for (const f of safeDirs(common)) {
        if (!f.isFile() || !/\.exe$/i.test(f.name)) continue;
        if (/unins|uninstall|setup|redist|crash|vcredist/i.test(f.name)) continue;
        if (f.name.replace(/\.exe$/i, '').toLowerCase() === installdir.toLowerCase()) { exePath = path.join(common, f.name); break; }
        if (!exePath) exePath = path.join(common, f.name);
      }
      if (!exePath) exePath = findSteamExe(common, installdir, acf.name);
      if (!exePath) continue;
      games.push({
        name: acf.name || installdir,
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
    return m ? expandEnv(m[1].trim()) : '';
  } catch (e) { return ''; }
}

// ---------- Epic ----------

// Epic 清单目录：
//  1) 经典启动器：%ProgramData%\Epic\EpicGamesLauncher\Data\Manifests\*.item
//  2) EOS/新版启动器：%ProgramData%\Epic\EpicOnlineServicesShared\InstallHelper\InstalledItems\*.egi
//  3) 引擎安装记录：%ProgramData%\Epic\UnrealEngineLauncher\LauncherInstalled.dat
// 自定义目录记录在注册表 AppDataPath / ModSdkMetadataDir。
// 定位本机 Epic Games Launcher 可执行文件（经典版与预览版）
function epicClientExe() {
  if (process.env.NEBULA_EPIC_EXE && isFile(process.env.NEBULA_EPIC_EXE)) return process.env.NEBULA_EPIC_EXE;
  const candidates = [];
  for (const [key, val] of [
    ['HKLM\\SOFTWARE\\WOW6432Node\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKLM\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKCU\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath']
  ]) {
    const p = regValue(key, val);
    if (p) {
      const base = path.dirname(path.dirname(p));
      candidates.push(path.join(base, 'Engine', 'Binaries', 'Win64', 'EpicGamesLauncher.exe'));
      candidates.push(path.join(p, '..', 'Engine', 'Binaries', 'Win64', 'EpicGamesLauncher.exe'));
    }
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Epic Games', 'Launcher', 'EpicGamesLauncher.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Epic Games', 'Launcher', 'Engine', 'Binaries', 'Win64', 'EpicGamesLauncher.exe'));
  }
  for (const d of driveLetters()) {
    candidates.push(path.join(d, 'Program Files (x86)', 'Epic Games', 'Launcher', 'Engine', 'Binaries', 'Win64', 'EpicGamesLauncher.exe'));
    candidates.push(path.join(d, 'Program Files', 'Epic Games', 'Launcher', 'Engine', 'Binaries', 'Win64', 'EpicGamesLauncher.exe'));
  }
  for (const p of candidates) if (isFile(p)) return normPath(p);
  return '';
}

function epicManifestCandidates() {
  const dirs = [];
  const add = p => {
    const n = expandEnv(p);
    if (n && !dirs.some(x => x.toLowerCase() === n.toLowerCase())) dirs.push(n);
  };
  if (process.env.NEBULA_EPIC_MANIFESTS) add(process.env.NEBULA_EPIC_MANIFESTS);
  if (process.env.NEBULA_EPIC_ROOT) {
    add(path.join(process.env.NEBULA_EPIC_ROOT, 'Manifests'));
    add(path.join(process.env.NEBULA_EPIC_ROOT, 'Data', 'Manifests'));
  }

  for (const [key, val] of [
    ['HKLM\\SOFTWARE\\WOW6432Node\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKLM\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKCU\\SOFTWARE\\Epic Games\\EpicGamesLauncher', 'AppDataPath'],
    ['HKCU\\SOFTWARE\\Epic Games\\EOS', 'ModSdkMetadataDir'],
    ['HKLM\\SOFTWARE\\WOW6432Node\\Epic Games\\EOS', 'ModSdkMetadataDir']
  ]) {
    const v = regValue(key, val);
    if (!v) continue;
    // AppDataPath 可能指向经典 Data 目录（其下 Manifests），也可能直接是新版 com.epicgames.eglv2 目录
    add(v);
    if (path.basename(v).toLowerCase() !== 'manifests') add(path.join(v, 'Manifests'));
  }

  const programDataDirs = [
    path.join('Epic', 'EpicGamesLauncher', 'Data', 'Manifests'),
    path.join('Epic', 'EpicOnlineServicesShared', 'InstallHelper', 'InstalledItems'),
    path.join('Epic', 'UnrealEngineLauncher')
  ];
  if (process.env.PROGRAMDATA) programDataDirs.forEach(d => add(path.join(process.env.PROGRAMDATA, d)));
  programDataDirs.forEach(d => add(path.join('C:\\ProgramData', d)));
  if (process.env.LOCALAPPDATA) {
    add(path.join(process.env.LOCALAPPDATA, 'EpicGamesLauncher', 'Data', 'Manifests'));
    // Epic Launcher V2（eglv2）：安装记录在 installations.jsonl
    add(path.join(process.env.LOCALAPPDATA, 'com.epicgames.eglv2'));
  }

  for (const d of driveLetters()) {
    programDataDirs.forEach(sub => add(path.join(d, 'ProgramData', sub)));
    add(path.join(d, 'EpicGamesLauncher', 'Data', 'Manifests'));
    add(path.join(d, 'Program Files (x86)', 'Epic Games', 'Launcher', 'Engine', 'Data', 'Manifests'));
    add(path.join(d, 'Program Files', 'Epic Games', 'Launcher', 'Engine', 'Data', 'Manifests'));
  }
  return dirs;
}

// 收集 Epic 清单文件：*.item / *.egi / LauncherInstalled.dat，顶层与一层子目录（如 Pending）
function collectManifestFiles(dir) {
  const seen = new Set();
  const out = [];
  const push = p => {
    const k = p.toLowerCase();
    const ok = /\.item$/i.test(p) || /\.egi$/i.test(p) ||
      /^(launcherinstalled\.dat|installations\.jsonl)$/i.test(path.basename(p));
    if (!seen.has(k) && ok && isFile(p)) { seen.add(k); out.push(p); }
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

// 合并所有候选目录的清单文件（不再只挑 .item 最多的一个目录，避免遗漏新版 .egi）
function collectEpicManifests() {
  const seen = new Set();
  const files = [];
  const checked = [];
  const roots = [];
  for (const dir of epicManifestCandidates()) {
    if (!isDir(dir)) continue;
    const found = collectManifestFiles(dir);
    checked.push(dir);
    if (found.length) roots.push(dir);
    for (const f of found) {
      const k = f.toLowerCase();
      if (!seen.has(k)) { seen.add(k); files.push(f); }
    }
  }
  const weight = p => /\.item$/i.test(p) ? 0 : /\.egi$/i.test(p) ? 1
    : /^installations\.jsonl$/i.test(path.basename(p)) ? 2 : 3;
  files.sort((a, b) => weight(a) - weight(b));
  return { files, checked, roots };
}

// 每秒跟踪 Epic 客户端下载时复用目录列表与未变化的清单解析，避免反复枚举磁盘
let epicDirCache = { at: 0, data: null };
const epicItemCache = new Map();
function collectEpicManifestsCached() {
  const now = Date.now();
  if (epicDirCache.data && now - epicDirCache.at < 5000) return epicDirCache.data;
  epicDirCache = { at: now, data: collectEpicManifests() };
  return epicDirCache.data;
}
function readEpicManifestCached(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return null; }
  const hit = epicItemCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let data = null;
  if (/\.item$/i.test(file) || /\.egi$/i.test(file)) data = parseItemJson(readItemText(file));
  else if (/^installations\.jsonl$/i.test(path.basename(file))) data = readItemText(file);
  const entry = { data, mtimeMs: st.mtimeMs, size: st.size };
  epicItemCache.set(file, entry);
  if (epicItemCache.size > 300) epicItemCache.clear();
  return entry;
}
// 按 Epic AppName 查询安装清单状态（完成 / 未完成 / 安装目录 / 主程序）
// 同时兼容经典启动器（*.item）、EOS 清单（*.egi）与新版启动器 eglv2（installations.jsonl）：
// 新版记录以 namespace:itemId:artifactId 作为下载键，artifactId 即商店库里的 appName，
// itemId 即商店库里的 catalog appId，且下载中会先写 complete=false 的安装记录。
function epicManifestState(appName, opt) {
  const key = String(appName || '').trim().toLowerCase();
  if (!key) return { found: false };
  const o = opt || {};
  const appId = String(o.appId || '').trim().toLowerCase();
  const ns = String(o.namespace || '').trim().toLowerCase();
  const comp = (a, b, c) => [a, b, c].filter(Boolean).map(x => String(x).trim().toLowerCase()).join(':');
  const compositeKeys = [
    ns && appId ? comp(ns, appId, key) : '',
    ns && key ? comp(ns, o.itemId || appId, key) : ''
  ].filter(Boolean);
  const match = ids => ids.some(id => {
    const s = String(id || '').trim().toLowerCase();
    return s && (s === key || compositeKeys.includes(s));
  });
  const { files, roots } = collectEpicManifestsCached();
  for (const file of files) {
    const cached = readEpicManifestCached(file);
    if (!cached || cached.data == null) continue;
    const base = path.basename(file);
    if (/\.item$/i.test(base)) {
      const d = cached.data;
      if (!d || typeof d !== 'object') continue;
      const app = String(d.AppName || '').toLowerCase();
      const stem = base.replace(/\.item$/i, '').toLowerCase();
      if (app !== key && stem !== key) continue;
      const incomplete = d.bIsIncompleteInstall === true || d.bIsIncompleteInstall === 'true';
      const installDir = normPath(d.InstallLocation);
      let exePath = '';
      if (!incomplete && installDir && isDir(installDir)) {
        exePath = findEpicExe(installDir, {
          LaunchExecutable: d.LaunchExecutable, LaunchCommand: d.LaunchCommand,
          MandatoryAppFolderName: d.MandatoryAppFolderName, DisplayName: d.DisplayName || ''
        });
      }
      return { found: true, incomplete, name: String(d.DisplayName || '').trim(),
        installDir, exePath, manifestPath: file, mtimeMs: cached.mtimeMs, source: 'classic' };
    }
    if (/\.egi$/i.test(base) && cached.data && typeof cached.data === 'object') {
      for (const [appKey, rec] of Object.entries(cached.data)) {
        if (String(appKey).toLowerCase() !== key || !rec || typeof rec !== 'object') continue;
        const state = String(rec.state || '').toLowerCase();
        const incomplete = state === 'installing' || state === 'downloading' || state === 'pending';
        const md = rec.manifestData || {};
        const installDir = normPath(rec.dir || md.installLocation || md.InstallLocation || '');
        let exePath = '';
        if (!incomplete && installDir && isDir(installDir)) {
          exePath = findEpicExe(installDir, {
            LaunchExecutable: md.launchExe || md.LaunchExecutable || '',
            LaunchCommand: md.launchCommand || md.LaunchCommand || '',
            DisplayName: md.displayName || md.DisplayName || ''
          });
        }
        return { found: true, incomplete, name: md.displayName || md.DisplayName || '',
          installDir, exePath, manifestPath: file, mtimeMs: cached.mtimeMs, source: 'egi' };
      }
    }
    if (/^installations\.jsonl$/i.test(base)) {
      let titles = null;
      for (const rec of parseEglv2Installations(cached.data)) {
        const artifactId = String(rec.artifactId || '').trim().toLowerCase();
        const itemId = String(rec.itemId || '').trim().toLowerCase();
        const recNs = String(rec.namespace || '').trim().toLowerCase();
        if (!match([artifactId, rec.appName, rec.appId, rec.installationId,
          itemId, comp(recNs, itemId, artifactId), comp(recNs, itemId, rec.appName)])) continue;
        const incomplete = rec.complete === false || rec.complete === 'false';
        const installDir = normPath(rec.dir || rec.installDir || rec.installLocation);
        let exePath = '';
        if (!incomplete && installDir && isDir(installDir)) {
          exePath = findEpicExe(installDir, {
            LaunchExecutable: rec.launchExecutable, LaunchCommand: rec.launchCommand,
            DisplayName: rec.displayName || ''
          });
        }
        if (!titles) titles = loadEglv2Titles([path.dirname(file)].concat(roots || []));
        const name = rec.displayName || (itemId && titles.get(itemId)) || '';
        return { found: true, incomplete, name, installDir, exePath,
          manifestPath: file, mtimeMs: cached.mtimeMs, source: 'eglv2',
          artifactId, itemId, namespace: recNs, installationId: rec.installationId || '' };
      }
    }
  }
  return { found: false };
}

// 容错读取清单：兼容 UTF-8 / UTF-8 BOM / UTF-16LE(含无 BOM) / UTF-16BE
function readItemText(file) {
  const buf = safeRead(file, null);
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) return buf.swap16().toString('utf16le');
  // 无 BOM 的 UTF-16LE：奇数位字节绝大多数为 0x00
  if (buf.length >= 4) {
    const sample = Math.min(buf.length, 512);
    let nul = 0;
    for (let i = 1; i < sample; i += 2) if (buf[i] === 0) nul++;
    if (nul / Math.floor(sample / 2) > 0.25) return buf.toString('utf16le');
  }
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

// Epic Launcher V2（eglv2）：installations.jsonl 为追加式日志，按 installationId 取最新一条
function parseEglv2Installations(text) {
  const byId = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); } catch (e) { continue; }
    if (!rec || typeof rec !== 'object' || !rec.installationId) continue;
    byId.set(String(rec.installationId).toLowerCase(), rec);
  }
  return Array.from(byId.values());
}

// 从 eglv2 商品缓存按 itemId 查正式标题（如 Cat Quest）
function loadEglv2Titles(roots) {
  const titles = new Map();
  for (const root of roots) {
    const p = path.join(root, 'cache', 'prod', 'catalog-cache.json');
    if (!isFile(p)) continue;
    try {
      const data = JSON.parse(readItemText(p));
      const items = data && data.items;
      if (items && typeof items === 'object') {
        for (const [id, rec] of Object.entries(items)) {
          const title = rec && rec.item && rec.item.title;
          if (title) titles.set(id.toLowerCase(), title);
        }
      }
    } catch (e) { /* 缓存损坏时退回 exe 名 */ }
  }
  return titles;
}

function eglv2GameName(rec, titles, install) {
  const id = String(rec.itemId || '').toLowerCase();
  if (id && titles.has(id)) return titles.get(id);
  const exe = extractExeRel(rec.launchExecutable);
  if (exe) {
    const stem = path.basename(exe).replace(/\.exe$/i, '').replace(/[_-]+/g, ' ').trim();
    if (stem) return stem;
  }
  return path.basename(install);
}

const BAD_EXE = /^(unins|uninstall|setup|install|redist|vcredist|crash|report|error|dxsetup|directx|eac|easyanticheat|battleye)/i;

// 从 LaunchExecutable / LaunchCommand 中提取 exe 路径（兼容引号、前后参数）
function extractExeRel(rel) {
  if (!rel || typeof rel !== 'string') return '';
  const s = rel.trim();
  const quoted = s.match(/"([^"]+\.exe)"/i);
  if (quoted) return normPath(quoted[1]);
  const m = s.match(/^(.*?\.exe)(?:\s+.*)?$/i);
  return normPath(m ? m[1] : s);
}

function findEpicExe(install, item) {
  if (!isDir(install)) return '';
  const tryRel = rel => {
    const p = extractExeRel(rel);
    if (!p) return '';
    const full = path.isAbsolute(p) ? p : path.join(install, p);
    return isFile(full) ? full : '';
  };
  // 优先清单声明的启动程序
  let exe = tryRel(item.LaunchExecutable);
  if (!exe) exe = tryRel(item.LaunchCommand);
  if (exe) return exe;

  // 兜底：在 InstallLocation 下搜索主程序（最多 5 层），优先同名/Shipping/Binaries Win64
  const candidates = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > 5 || visited > 6000) return;
    for (const e of safeDirs(dir)) {
      if (++visited > 6000) break;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (/^(\.egstore|__MACOSX|ThirdParty)$/i.test(e.name) || /\\Binaries\\ThirdParty\\/i.test(p + '\\')) continue;
        walk(p, depth + 1);
      } else if (e.isFile() && /\.exe$/i.test(e.name)) {
        candidates.push({ path: p, depth, bad: BAD_EXE.test(e.name) });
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
  const good = candidates.find(c => !c.bad || preferred.some(p => path.basename(c.path).replace(/\.exe$/i, '').toLowerCase() === p));
  return good ? good.path : '';
}

// 内置 legendary 下载引擎的安装记录（%APPDATA%\nebulax-ui\tools\legendary-config\installed.json）
// 通过客户端直接下载安装的 Epic 游戏不写官方启动器清单，需要单独读取。
function legendaryInstalledGames(stats, seenInstall, nameByInstall, checked) {
  const found = [];
  const dirs = [];
  const add = p => {
    const n = normPath(p);
    if (n && !dirs.some(x => x.toLowerCase() === n.toLowerCase())) dirs.push(n);
  };
  if (process.env.NEBULA_LEGENDARY_CONFIG) add(process.env.NEBULA_LEGENDARY_CONFIG);
  if (process.env.APPDATA) add(path.join(process.env.APPDATA, 'nebulax-ui', 'tools', 'legendary-config'));
  add(path.join(path.dirname(process.execPath), 'data', 'tools', 'legendary-config'));
  for (const dir of dirs) {
    const file = path.join(dir, 'installed.json');
    if (!isFile(file)) continue;
    if (!checked.some(x => x.toLowerCase() === dir.toLowerCase())) checked.push(dir);
    let data;
    try { data = JSON.parse(safeRead(file)); } catch (e) { stats.jsonFail++; continue; }
    if (!data || typeof data !== 'object') continue;
    for (const [appKey, rec] of Object.entries(data)) {
      if (!rec || typeof rec !== 'object' || rec.is_dlc) continue;
      const cleanInstall = normPath(rec.install_path || rec.installPath);
      if (!cleanInstall || !isDir(cleanInstall)) { stats.noInstall++; continue; }
      const key = cleanInstall.toLowerCase();
      if (seenInstall.has(key)) { stats.dup++; continue; }
      const name = String(rec.title || rec.app_name || appKey || path.basename(cleanInstall)).trim();
      if (!name) { stats.noName++; continue; }
      const exePath = findEpicExe(cleanInstall, {
        LaunchExecutable: rec.executable || '',
        LaunchCommand: rec.launch_parameters || '',
        DisplayName: name
      });
      if (!exePath) { stats.noExe++; continue; }
      seenInstall.add(key);
      nameByInstall.set(key, name);
      found.push({
        name, exePath,
        args: '',
        // Epic AppName 是32位哈希，不能当作 Steam AppID 使用
        appId: '',
        cwd: cleanInstall,
        platform: 'Epic',
        source: 'epic',
        foundPath: cleanInstall
      });
    }
  }
  return found;
}

function scanEpic() {
  const { files, checked, roots } = collectEpicManifests();
  const games = [];
  const seenInstall = new Set();
  const nameByInstall = new Map();
  const stats = { jsonFail: 0, noName: 0, noInstall: 0, noExe: 0, dup: 0, incomplete: 0 };
  const legendaryGames = legendaryInstalledGames(stats, seenInstall, nameByInstall, checked);
  games.push(...legendaryGames);
  if (!files.length && !legendaryGames.length) {
    return {
      ok: false,
      error: checked.length
        ? '未找到含 .item / .egi 的 Epic 清单目录（已检查 ' + checked.length + ' 处：' +
          checked.slice(0, 3).join('、') + (checked.length > 3 ? ' 等' : '') + '）'
        : '未找到 Epic 安装目录',
      games: [], candidates: checked
    };
  }
  const manifestDir = roots[0] || (legendaryGames.length ? checked[checked.length - 1] : '');

  const addGame = (name, install, relExe, cmd, extra) => {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanInstall = normPath(install);
    if (!cleanName) { stats.noName++; return; }
    if (!cleanInstall || !isDir(cleanInstall)) { stats.noInstall++; return; }
    if (extra && (extra.bIsIncompleteInstall === true || extra.bIsIncompleteInstall === 'true')) {
      stats.incomplete++; return;
    }
    const key = cleanInstall.toLowerCase();
    if (seenInstall.has(key)) { stats.dup++; return; }
    const exePath = findEpicExe(cleanInstall, {
      LaunchExecutable: relExe,
      LaunchCommand: cmd,
      MandatoryAppFolderName: extra && extra.MandatoryAppFolderName,
      DisplayName: cleanName
    });
    if (!exePath) { stats.noExe++; return; }
    seenInstall.add(key);
    nameByInstall.set(key, cleanName);
    const c = typeof cmd === 'string' ? cmd.trim() : '';
    games.push({
      name: cleanName,
      exePath,
      args: (c.startsWith('-') || c.startsWith('/')) ? c : '',
      // Epic AppName 是32位哈希，不能当作 Steam AppID 使用，留空以免误触发 Steam 素材接口
      appId: '',
      cwd: cleanInstall,
      platform: 'Epic',
      source: 'epic',
      foundPath: cleanInstall
    });
  };

  let eglv2Titles = null;
  for (const file of files) {
    // JSON Lines 格式，不能整体 JSON.parse，需逐行解析
    if (/^installations\.jsonl$/i.test(path.basename(file))) {
      if (!eglv2Titles) eglv2Titles = loadEglv2Titles(roots);
      for (const rec of parseEglv2Installations(readItemText(file))) {
        if (rec.complete === false) continue;
        const install = normPath(rec.dir);
        if (!install) { stats.noInstall++; continue; }
        addGame(eglv2GameName(rec, eglv2Titles, install), install,
          rec.launchExecutable, rec.launchCommand, null);
      }
      continue;
    }
    const data = parseItemJson(readItemText(file));
    if (!data || typeof data !== 'object') { stats.jsonFail++; continue; }
    if (/\.item$/i.test(file)) {
      addGame(data.DisplayName, data.InstallLocation, data.LaunchExecutable, data.LaunchCommand, data);
    } else if (/\.egi$/i.test(file)) {
      for (const [appKey, rec] of Object.entries(data)) {
        if (!rec || typeof rec !== 'object') continue;
        const state = String(rec.state || '').toLowerCase();
        if (state && state !== 'installed') continue;
        const md = rec.manifestData || {};
        const dir = rec.dir || md.installLocation || md.InstallLocation || '';
        const name = md.displayName || md.DisplayName || md.appName || appKey ||
          path.basename(normPath(dir));
        addGame(name, dir, md.launchExe || md.LaunchExecutable || '',
          md.launchCommand || md.LaunchCommand || '', null);
      }
    } else if (/^launcherinstalled\.dat$/i.test(path.basename(file))) {
      if (!Array.isArray(data.InstallList)) { stats.jsonFail++; continue; }
      for (const rec of data.InstallList) {
        if (!rec || typeof rec !== 'object') continue;
        const install = normPath(rec.InstallLocation);
        const name = nameByInstall.get(install.toLowerCase()) ||
          path.basename(install) || rec.AppName;
        addGame(name, install, '', '', null);
      }
    }
  }
  const skipped = Object.values(stats).reduce((a, b) => a + b, 0);
  if (!games.length) {
    const reason = Object.entries(stats).filter(([, v]) => v > 0)
      .map(([k, v]) => k + ':' + v).join('、');
    return {
      ok: false,
      error: 'Epic 清单目录 ' + roots.join(' / ') + ' 中找到 ' + files.length +
        ' 个清单文件，但无有效游戏（' + (reason || '无有效安装记录') + '）',
      games: [], root: manifestDir, manifestDir, itemCount: files.length,
      itemSkipped: skipped, skipStats: stats, candidates: checked
    };
  }
  return {
    ok: true, games, root: manifestDir, manifestDir,
    itemCount: files.length, itemSkipped: skipped, skipStats: stats, candidates: checked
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
      itemCount: epic.itemCount || 0, itemSkipped: epic.itemSkipped || 0,
      skipStats: epic.skipStats || null, candidates: epic.candidates || []
    },
    games: steam.games.concat(epic.games)
  };
}

module.exports = { scanSteam, scanEpic, scanAll, epicManifestState, epicClientExe };
