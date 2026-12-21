const fs = require('fs');
const path = require('path');

// 扫描本机 Steam / Epic 已安装游戏，纯本地读取，不联网、不需要凭据。
// 返回条目统一结构：{ name, exePath, args, appId, cwd, platform, source, foundPath }

function safeStat(p) { try { return fs.statSync(p); } catch (e) { return null; } }
function safeRead(p, enc) { try { return fs.readFileSync(p, enc || 'utf8'); } catch (e) { return ''; } }
function safeDirs(p) { try { return fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return []; } }

// ---------- Steam ----------

function steamInstallPath() {
  // 支持环境变量覆盖（便于测试/自定义安装位置）
  if (process.env.NEBULA_STEAM_ROOT && safeStat(path.join(process.env.NEBULA_STEAM_ROOT, 'steamapps'))) {
    return process.env.NEBULA_STEAM_ROOT;
  }
  // 纯文件系统探测：常见安装位置（不依赖 reg.exe，兼容受限环境）
  const drives = ['C:', 'D:', 'E:', 'F:', 'G:'];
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
    if (p && safeStat(path.join(p, 'steamapps'))) return p;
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
      const p = m[1].replace(/\\\\/g, '\\');
      if (p && !paths.includes(p)) paths.push(p);
    }
    const reOld = /"[1-9]\d*"\s+"([^"]+)"/g;
    while ((m = reOld.exec(txt))) {
      const p = m[1].replace(/\\\\/g, '\\');
      if (p && safeStat(p) && !paths.includes(p)) paths.push(p);
    }
  }
  return paths.filter(p => safeStat(path.join(p, 'steamapps')));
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

// ---------- Epic ----------

function epicInstallPath() {
  // 支持环境变量覆盖
  if (process.env.NEBULA_EPIC_ROOT && safeStat(path.join(process.env.NEBULA_EPIC_ROOT, 'Manifests'))) {
    return process.env.NEBULA_EPIC_ROOT;
  }
  const local = process.env.LOCALAPPDATA;
  if (local) {
    const p = path.join(local, 'EpicGamesLauncher', 'Data');
    if (safeStat(path.join(p, 'Manifests'))) return p;
  }
  // Epic 也可自定义 AppDataPath，扫描常见盘符
  const drives = ['C:', 'D:', 'E:', 'F:', 'G:'];
  for (const d of drives) {
    const p = path.join(d, 'ProgramData', 'Epic', 'EpicGamesLauncher', 'Data');
    if (safeStat(path.join(p, 'Manifests'))) return p;
  }
  return '';
}

function scanEpic() {
  const dataRoot = epicInstallPath();
  if (!dataRoot) return { ok: false, error: '未找到 Epic 安装目录', games: [] };
  const manifestDir = path.join(dataRoot, 'Manifests');
  if (!safeStat(manifestDir)) return { ok: false, error: '未找到 Epic 清单目录', games: [] };
  const games = [];
  for (const dir of safeDirs(manifestDir)) {
    if (!dir.isDirectory()) continue;
    for (const f of safeDirs(path.join(manifestDir, dir.name))) {
      if (!f.isFile() || !/\.item$/i.test(f.name)) continue;
      let item;
      try { item = JSON.parse(safeRead(path.join(manifestDir, dir.name, f.name))); } catch (e) { continue; }
      if (!item.DisplayName || !item.InstallLocation) continue;
      const install = item.InstallLocation.replace(/\//g, '\\');
      let exePath = '';
      if (item.LaunchExecutable) {
        const candidate = path.join(install, item.LaunchExecutable.replace(/\//g, '\\'));
        if (safeStat(candidate)) exePath = candidate;
      }
      if (!exePath && item.InstallLocation) {
        for (const e of safeDirs(install)) {
          if (e.isFile() && /\.exe$/i.test(e.name) && !/unins|uninstall|setup|redist/i.test(e.name)) {
            exePath = path.join(install, e.name); break;
          }
        }
      }
      if (!exePath) continue;
      games.push({
        name: item.DisplayName,
        exePath,
        args: item.LaunchArguments || '',
        appId: '',
        cwd: install,
        platform: 'Epic',
        source: 'epic',
        foundPath: install
      });
    }
  }
  return { ok: true, games, root: dataRoot };
}

function scanAll() {
  const steam = scanSteam();
  const epic = scanEpic();
  return {
    ok: steam.ok || epic.ok,
    steam: { ok: steam.ok, error: steam.error || '', count: steam.games.length, root: steam.root || '' },
    epic: { ok: epic.ok, error: epic.error || '', count: epic.games.length, root: epic.root || '' },
    games: steam.games.concat(epic.games)
  };
}

module.exports = { scanSteam, scanEpic, scanAll };
