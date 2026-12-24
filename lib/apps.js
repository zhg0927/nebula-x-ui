// 我的应用：本机 EXE 应用管理（独立于游戏库）
// 数据保存在 userData/apps.json，图标提取到 userData/app-icons/。
// 首次启动自动检测并导入 Steam（默认 Steam 大屏模式 -bigpicture）与 Epic。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { app } = require('electron');
const launcher = require('./launcher');

function dataDir() {
  return app.getPath('userData');
}
function listFile() {
  return path.join(dataDir(), 'apps.json');
}
function iconDir() {
  const d = path.join(dataDir(), 'app-icons');
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* ignore */ }
  return d;
}
function isFile(p) {
  try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (e) { return false; }
}
function readJson() {
  try {
    const arr = JSON.parse(fs.readFileSync(listFile(), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function writeJson(apps) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(listFile(), JSON.stringify(apps, null, 2), 'utf8');
}

function regValue(key, name) {
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    if (!isFile(reg)) return '';
    const out = execFileSync(reg, ['query', key, '/v', name], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = out.match(new RegExp('^\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+REG_SZ\\s+(.+)$', 'm'));
    return m ? m[1].trim() : '';
  } catch (e) { return ''; }
}

function regQueryAll(key, value) {
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    if (!isFile(reg)) return [];
    const out = execFileSync(reg, ['query', key, '/s', '/v', value], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const res = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(.+?)\s+REG_SZ\s+(.+)$/);
      if (m) res.push({ key: m[1].trim(), value: m[2].trim() });
    }
    return res;
  } catch (e) { return []; }
}

function candidates(relPaths, regQueries) {
  const out = [];
  for (const q of regQueries || []) {
    const v = regValue(q.key, q.name);
    if (v) {
      for (const rel of relPaths) {
        const p = path.join(v, rel);
        if (!out.includes(p)) out.push(p);
      }
    }
  }
  const env = [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean);
  for (const base of env) {
    for (const rel of relPaths) {
      const p = path.join(base, rel);
      if (!out.includes(p)) out.push(p);
    }
  }
  for (const drive of ['C', 'D', 'E', 'F', 'G', 'H']) {
    for (const rel of relPaths) {
      const p = path.join(drive + ':\\', rel);
      if (!out.includes(p)) out.push(p);
    }
  }
  for (const p of out) {
    if (isFile(p)) return p;
  }
  return '';
}

function findInTree(root, fileName, maxDepth) {
  if (!root || !fs.existsSync(root)) return '';
  const stack = [[root, 0]];
  const limit = maxDepth || 3;
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase() === fileName.toLowerCase()) return p;
      if (ent.isDirectory() && depth < limit) stack.push([p, depth + 1]);
    }
  }
  return '';
}

function findSteam() {
  for (const key of ['HKCU\\Software\\Valve\\Steam', 'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam']) {
    const exe = regValue(key, 'SteamExe');
    if (exe && isFile(exe)) return exe;
    const reg = regValue(key, 'SteamPath');
    if (reg) {
      const p = path.join(reg, 'steam.exe');
      if (isFile(p)) return p;
    }
  }
  return candidates([
    'Steam\\steam.exe',
    'Program Files (x86)\\Steam\\steam.exe',
    'Program Files\\Steam\\steam.exe',
    'SteamLibrary\\steam.exe'
  ]);
}

function findEpicByRegistry() {
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  for (const root of roots) {
    const names = regQueryAll(root, 'DisplayName');
    const hit = names.find(x => /Epic Games Launcher/i.test(x.value));
    if (!hit) continue;
    const icons = regQueryAll(hit.key, 'DisplayIcon');
    const icon = icons[0] && icons[0].value.split(',')[0].replace(/^"|"$/g, '').trim();
    if (isFile(icon) && /EpicGamesLauncher\.exe$/i.test(icon)) return icon;
    const locs = regQueryAll(hit.key, 'InstallLocation');
    const loc = locs[0] && locs[0].value.replace(/^"|"$/g, '').trim();
    if (loc) {
      for (const rel of ['EpicGamesLauncher.exe', 'Portal\\Binaries\\Win64\\EpicGamesLauncher.exe', 'Portal\\Binaries\\Win32\\EpicGamesLauncher.exe']) {
        const p = path.join(loc, rel);
        if (isFile(p)) return p;
      }
    }
  }
  return '';
}

function findEpic() {
  // 新版 Epic 启动器：%LOCALAPPDATA%\Epic Games\Launcher\EpicGamesLauncher.exe
  const direct = candidates([
    'Epic Games\\Launcher\\EpicGamesLauncher.exe',
    'Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe',
    'Epic Games\\Launcher\\Portal\\Binaries\\Win32\\EpicGamesLauncher.exe',
    'Program Files (x86)\\Epic Games\\Launcher\\EpicGamesLauncher.exe',
    'Program Files\\Epic Games\\Launcher\\EpicGamesLauncher.exe',
    'Epic Games\\Launcher\\EpicGamesLauncher.exe'
  ]);
  if (direct) return direct;
  if (process.env.LOCALAPPDATA) {
    const found = findInTree(path.join(process.env.LOCALAPPDATA, 'Epic Games'), 'EpicGamesLauncher.exe', 3);
    if (found) return found;
  }
  return findEpicByRegistry();
}

function defaults() {
  const list = [];
  const steam = findSteam();
  if (steam) list.push({ id: 'steam', name: 'Steam', exePath: steam, args: '-bigpicture', builtin: true, tag: '大屏模式' });
  const epic = findEpic();
  if (epic) list.push({ id: 'epic', name: 'Epic Games', exePath: epic, args: '', builtin: true, tag: '启动器' });
  return list;
}

function iconValid(icon) {
  if (!icon) return false;
  try {
    const p = path.join(iconDir(), icon);
    return isFile(p) && fs.statSync(p).size > 200;
  } catch (e) { return false; }
}

async function extractIcon(exePath, id) {
  for (const size of ['large', 'normal', 'small']) {
    try {
      const image = await app.getFileIcon(exePath, { size });
      if (!image || image.isEmpty()) continue;
      const png = image.toPNG();
      if (!png || png.length < 200) continue;
      // 排除系统返回的空白/全透明图标，逐级回退到更小尺寸
      try {
        const bmp = image.toBitmap();
        if (bmp && bmp.length >= 4) {
          let opaque = 0;
          for (let i = 3; i < bmp.length; i += 4) if (bmp[i] > 8) opaque++;
          if (opaque < bmp.length / 4 * 0.01) continue;
        }
      } catch (e) { /* bitmap 不可用时直接接受 */ }
      const fileName = String(id || crypto.createHash('md5').update(exePath).digest('hex').slice(0, 12)) + '.png';
      fs.writeFileSync(path.join(iconDir(), fileName), png);
      return fileName;
    } catch (e) { /* try smaller size */ }
  }
  return '';
}

function decorate(apps) {
  return apps.map(a => {
    let iconUrl = '';
    if (iconValid(a.icon)) {
      iconUrl = 'appicon://' + encodeURIComponent(a.id) + '.png';
      try { iconUrl += '?v=' + fs.statSync(path.join(iconDir(), a.icon)).mtimeMs; } catch (e) { /* ignore */ }
    }
    return Object.assign({}, a, { iconUrl });
  });
}

async function refreshIcons(apps) {
  let changed = false;
  for (const a of apps) {
    if (!iconValid(a.icon)) {
      const icon = await extractIcon(a.exePath, a.id);
      if (icon) { a.icon = icon; changed = true; }
    }
  }
  return changed;
}

async function initDefaults() {
  const apps = readJson();
  const found = defaults();
  let changed = false;
  for (const def of found) {
    const idx = apps.findIndex(a => a.id === def.id);
    if (idx < 0) {
      def.icon = await extractIcon(def.exePath, def.id);
      def.addedAt = Date.now();
      apps.push(def);
      changed = true;
    } else if (apps[idx].exePath !== def.exePath) {
      apps[idx].exePath = def.exePath;
      apps[idx].icon = await extractIcon(def.exePath, def.id);
      changed = true;
    }
  }
  if (await refreshIcons(apps)) changed = true;
  if (changed) writeJson(apps);
  return apps;
}

async function list() {
  return decorate(await initDefaults());
}

async function restoreDefaults() {
  const apps = readJson();
  const found = defaults();
  let added = 0;
  for (const def of found) {
    const idx = apps.findIndex(a => a.id === def.id);
    if (idx >= 0) {
      apps[idx].exePath = def.exePath;
      apps[idx].args = def.args;
      apps[idx].tag = def.tag;
      if (!iconValid(apps[idx].icon)) apps[idx].icon = await extractIcon(def.exePath, def.id);
    } else {
      def.icon = await extractIcon(def.exePath, def.id);
      def.addedAt = Date.now();
      apps.push(def);
      added++;
    }
  }
  await refreshIcons(apps);
  writeJson(apps);
  return { ok: true, added, apps: decorate(apps), found: found.length };
}

async function importFiles(paths) {
  const apps = readJson();
  let added = 0, skipped = 0;
  for (const exe of paths || []) {
    if (!isFile(exe)) { skipped++; continue; }
    const norm = path.resolve(exe);
    if (apps.some(a => path.resolve(a.exePath).toLowerCase() === norm.toLowerCase())) { skipped++; continue; }
    const id = 'app-' + crypto.createHash('md5').update(norm.toLowerCase()).digest('hex').slice(0, 12);
    const name = path.basename(norm, path.extname(norm));
    const icon = await extractIcon(norm, id);
    apps.push({ id, name, exePath: norm, args: '', icon, builtin: false, addedAt: Date.now() });
    added++;
  }
  writeJson(apps);
  return { ok: true, added, skipped, apps: decorate(apps) };
}

function remove(id) {
  const apps = readJson();
  const idx = apps.findIndex(a => a.id === id);
  if (idx < 0) return { ok: false, error: '应用不存在' };
  const item = apps[idx];
  if (item.icon) {
    try { fs.unlinkSync(path.join(iconDir(), item.icon)); } catch (e) { /* ignore */ }
  }
  apps.splice(idx, 1);
  writeJson(apps);
  return { ok: true, apps: decorate(apps) };
}

function launch(id, notify) {
  const apps = readJson();
  const item = apps.find(a => a.id === id);
  if (!item) return { ok: false, error: '应用不存在' };
  if (!isFile(item.exePath)) return { ok: false, error: '找不到可执行文件：' + item.exePath };
  const info = launcher.launch(item, ({ minutes, error }) => {
    const cur = readJson();
    const t = cur.find(a => a.id === id);
    if (t) { t.lastUsed = Date.now(); writeJson(cur); }
    if (typeof notify === 'function') notify('应用已关闭', (item.name || '应用') + ' 已运行约 ' + minutes + ' 分钟' + (error ? '（' + error + '）' : ''));
  });
  const cur = readJson();
  const t = cur.find(a => a.id === id);
  if (t) { t.lastUsed = Date.now(); writeJson(cur); }
  return { ok: true, pid: info.pid, app: item };
}

module.exports = { list, restoreDefaults, importFiles, remove, launch, defaults, findSteam, findEpic, iconDir };
