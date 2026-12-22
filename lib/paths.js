// 统一下载目录解析
// 所有「下载得到的内容」分类保存在一个可配置的根目录下：
//   默认 = EXE 所在目录/Downloads（便携版跟着 APP 走，方便整体拷贝）
//   若该目录不可写（例如安装在 Program Files）= 回退到 userData/Downloads
//   用户可在 设置 → 数据管理 里指定任意目录（settings.downloadDir）
// 分类子目录：Games / Media / Covers / Pages / Cores
// 读取时对新目录与旧目录（userData 下历史位置）都做兜底，避免切换目录后旧数据「消失」。
const fs = require('fs');
const path = require('path');

const SUB = {
  games: 'Games',       // 商店下载的游戏/ROM
  media: 'Media',       // 游戏素材（封面/背景/图标/Logo/简介）
  covers: 'StoreCovers',// 商店封面缓存
  pages: 'StorePages',  // 商店索引页缓存
  cores: 'Cores'        // 模拟器内核
};

let _root = null;
let _info = null;

function userDataDir() {
  try { return require('electron').app.getPath('userData'); }
  catch (e) { return path.join(process.env.APPDATA || process.cwd(), 'nebulax-ui'); }
}

function exeDir() {
  try { return path.dirname(require('electron').app.getPath('exe')); }
  catch (e) { return path.dirname(process.execPath || process.cwd()); }
}

// 实测目录是否可写：真建一个临时文件再删掉，比 fs.access 更可靠（Windows 权限）
function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.writable-' + process.pid + '-' + Date.now());
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}

function defaultRoot() {
  const fallback = path.join(userDataDir(), 'Downloads');
  const beside = path.join(exeDir(), 'Downloads');
  // portable  untouched：exe 旁的 Downloads 优先；不可写再回退 userData
  if (writable(beside)) return { dir: beside, reason: 'exe', fallback };
  return { dir: fallback, reason: 'fallback', fallback };
}

function readSetting() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(userDataDir(), 'settings.json'), 'utf8'));
    return String((s && s.downloadDir) || '').trim();
  } catch (e) { return ''; }
}

function resolve() {
  if (_info) return _info;
  const custom = readSetting();
  const def = defaultRoot();
  let dir = def.dir, reason = def.reason;
  if (custom && writable(custom)) {
    dir = custom;
    reason = 'custom';
  }
  _info = { dir, reason, fallback: def.fallback, custom };
  return _info;
}

// 供设置变更时清缓存，使新目录立即生效
function reset() { _root = null; _info = null; }

function root() {
  if (!_root) {
    const info = resolve();
    fs.mkdirSync(info.dir, { recursive: true });
    _root = info.dir;
  }
  return _root;
}

function sub(key) {
  const dir = path.join(root(), SUB[key] || key);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
  return dir;
}

function games() { return sub('games'); }
function media() { return sub('media'); }
function covers() { return sub('covers'); }
function pages() { return sub('pages'); }
function cores() { return sub('cores'); }

// 旧目录（改造前的位置）——仅用于读取兜底
function legacyRoot() { return userDataDir(); }
function legacySub(key) {
  const map = {
    media: 'media', covers: 'store-covers', pages: 'store-pages',
    games: path.join('store-downloads'), cores: path.join('core-store', 'cores')
  };
  return path.join(legacyRoot(), map[key] || key);
}

// 在 [新目录, 旧目录] 中按顺序找第一个存在的文件，返回其完整路径或 null
function firstExisting(key, relPath) {
  for (const base of [sub(key), legacySub(key)]) {
    const p = path.join(base, relPath);
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) { /* ignore */ }
  }
  return null;
}

// 把旧目录内容复制到新目录（仅复制新目录不存在的文件，不删除旧文件）。
// 用于切换下载目录后，让已下载的内核/素材/封面等继续可用。返回复制的文件数。
function migrateLegacy(key) {
  const srcRoot = legacySub(key);
  const dstRoot = sub(key);
  let count = 0;
  function walk(src, dst) {
    let entries;
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const s = path.join(src, ent.name);
      const d = path.join(dst, ent.name);
      if (ent.isDirectory()) { walk(s, d); continue; }
      try {
        if (fs.existsSync(d) && fs.statSync(d).size > 0) continue;
        fs.mkdirSync(dst, { recursive: true });
        fs.copyFileSync(s, d);
        count++;
      } catch (e) { /* ignore */ }
    }
  }
  if (path.resolve(srcRoot) !== path.resolve(dstRoot)) walk(srcRoot, dstRoot);
  return count;
}

// 给设置页展示：当前实际目录、来源、默认目录、是否自定义
function info() {
  const r = resolve();
  return {
    dir: r.dir,
    reason: r.reason,                 // custom | exe | fallback
    defaultDir: path.join(exeDir(), 'Downloads'),
    fallbackDir: r.fallback,
    custom: r.custom,
    writable: writable(r.dir),
    subdirs: Object.keys(SUB).map(k => ({ key: k, dir: sub(k) }))
  };
}

module.exports = {
  SUB, root, sub, games, media, covers, pages, cores,
  legacyRoot, legacySub, firstExisting, migrateLegacy, info, reset,
  userDataDir, exeDir, writable
};
