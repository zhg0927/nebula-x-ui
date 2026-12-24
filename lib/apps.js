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
    const out = execFileSync('reg', ['query', key, '/v', name], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = out.match(new RegExp('^\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s+REG_SZ\\s+(.+)$', 'm'));
    return m ? m[1].trim() : '';
  } catch (e) { return ''; }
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
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) { /* ignore */ }
  }
  return '';
}

function findSteam() {
  const reg = regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  if (reg) {
    const p = path.join(reg, 'steam.exe');
    try { if (fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  }
  return candidates([
    'Steam\\steam.exe',
    'Program Files (x86)\\Steam\\steam.exe',
    'Program Files\\Steam\\steam.exe',
    'SteamLibrary\\steam.exe'
  ]);
}

function findEpic() {
  return candidates([
    'Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe',
    'Epic Games\\Launcher\\Portal\\Binaries\\Win32\\EpicGamesLauncher.exe',
    'Program Files (x86)\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe',
    'Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe'
  ]);
}

function defaults() {
  const list = [];
  const steam = findSteam();
  if (steam) list.push({ id: 'steam', name: 'Steam', exePath: steam, args: '-bigpicture', builtin: true, tag: '大屏模式' });
  const epic = findEpic();
  if (epic) list.push({ id: 'epic', name: 'Epic Games', exePath: epic, args: '', builtin: true, tag: '启动器' });
  return list;
}

async function extractIcon(exePath, id) {
  try {
    const image = await app.getFileIcon(exePath, { size: 'large' });
    if (!image || image.isEmpty()) return '';
    const png = image.toPNG();
    const file = path.join(iconDir(), String(id || crypto.createHash('md5').update(exePath).digest('hex')) + '.png');
    fs.writeFileSync(file, png);
    return path.basename(file);
  } catch (e) { return ''; }
}

function iconDataUrl(icon) {
  if (!icon) return '';
  try {
    const p = path.join(iconDir(), icon);
    if (!fs.existsSync(p)) return '';
    return 'data:image/png;base64,' + fs.readFileSync(p).toString('base64');
  } catch (e) { return ''; }
}

function decorate(apps) {
  return apps.map(a => Object.assign({}, a, { iconData: iconDataUrl(a.icon) }));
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
    } else if (apps[idx].exePath !== def.exePath || !apps[idx].icon) {
      apps[idx].exePath = def.exePath;
      if (!apps[idx].icon) apps[idx].icon = await extractIcon(def.exePath, def.id);
      changed = true;
    }
  }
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
      if (!apps[idx].icon) apps[idx].icon = await extractIcon(def.exePath, def.id);
    } else {
      def.icon = await extractIcon(def.exePath, def.id);
      def.addedAt = Date.now();
      apps.push(def);
      added++;
    }
  }
  writeJson(apps);
  return { ok: true, added, apps: decorate(apps), found: found.length };
}

async function importFiles(paths) {
  const apps = readJson();
  let added = 0, skipped = 0;
  for (const exe of paths || []) {
    if (!exe || !fs.existsSync(exe)) { skipped++; continue; }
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
  if (!fs.existsSync(item.exePath)) return { ok: false, error: '找不到可执行文件：' + item.exePath };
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

module.exports = { list, restoreDefaults, importFiles, remove, launch, defaults, findSteam, findEpic };
