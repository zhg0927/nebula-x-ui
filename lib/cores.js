// 模拟器内核管理（移植自 8 位牛 FPK 的 EmulatorJS 内核机制）
// 运行环境（loader.js / emulator.min.js / emulator.min.css）已内嵌在 ejs/ 目录；
// 各主机内核 wasm.data 从阿里 npmmirror 的 @emulatorjs/core-{name} 包按需下载到 userData/core-store。
// 依赖：仅 Node 内置模块。

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const paths = require('./paths');

// ---------------------------------------------------------------- 配置
const REGISTRY = 'https://registry.npmmirror.com';
const EJS_VERSION = '4.2.3';
const FETCH_TIMEOUT = 60000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) NebulaX-UI';

// 平台 -> 内核注册表。default 来自 8 位牛 platforms.py / CORE_BY_PLAT，可在设置里改。
// cores 为该平台可选内核（对齐 8 位牛同平台的候选）。
const PLATFORM_CORES = {
  arcade: { name: '街机', default: 'fbneo', cores: ['fbneo', 'mame2003_plus', 'fbalpha2012_cps1', 'fbalpha2012_cps2'] },
  nes: { name: '红白机', default: 'nestopia', cores: ['nestopia', 'fceumm'] },
  snes: { name: '超级任天堂', default: 'snes9x', cores: ['snes9x', 'bsnes'] },
  md: { name: '世嘉 MD', default: 'genesis_plus_gx', cores: ['genesis_plus_gx'] },
  gb: { name: 'Game Boy', default: 'gambatte', cores: ['gambatte'] },
  gba: { name: 'GBA', default: 'mgba', cores: ['mgba'] },
  n64: { name: '任天堂 64', default: 'mupen64plus_next', cores: ['mupen64plus_next'] },
  nds: { name: '任天堂 DS', default: 'melonds', cores: ['melonds'] },
  psx: { name: 'PlayStation', default: 'pcsx_rearmed', cores: ['pcsx_rearmed'] },
  psp: { name: 'PSP', default: 'ppsspp', cores: ['ppsspp'] },
  pce: { name: 'PC Engine', default: 'mednafen_pce', cores: ['mednafen_pce'] },
  dos: { name: 'DOS 电脑', default: 'dosbox_pure', cores: ['dosbox_pure'] }
};

// 常用内核（设置页一键下载全部时按此顺序）
// 覆盖全部平台的默认内核：街机/红白机/超任/MD/GB/GBA + N64/NDS/PSX/PSP/PCE/DOS。
// 之前遗漏了后 6 个平台，导致「一键下载常用内核」不会下载 N64/NDS/PSX/PSP/PCE/DOS 的内核。
const COMMON_CORES = [
  'nestopia', 'snes9x', 'genesis_plus_gx', 'gambatte', 'mgba', 'fbneo',
  'mupen64plus_next', 'melonds', 'pcsx_rearmed', 'ppsspp', 'mednafen_pce', 'dosbox_pure'
];

// ---------------------------------------------------------------- 目录
let DIRS = null;
function dirs() {
  if (DIRS) return DIRS;
  const root = paths.userDataDir();
  const newCores = paths.cores();
  DIRS = {
    root,
    store: path.join(root, 'core-store'),
    cores: newCores,
    versions: path.join(root, 'core-store', 'versions.json'),
    ejs: path.join(__dirname, '..', 'ejs')
  };
  for (const key of ['store', 'cores']) {
    try { fs.mkdirSync(DIRS[key], { recursive: true }); } catch (e) { /* ignore */ }
  }
  // 切换下载目录后，把旧 userData/core-store/cores 里的内核复制到新目录，
  // 保证 emu://data/cores/ 能加载到；旧文件保留不删。
  // 仅在旧目录存在且新目录缺任一内核主文件时迁移（幂等、避免每次启动全量扫描）。
  const legacyCores = paths.legacySub('cores');
  try {
    if (fs.existsSync(legacyCores)) {
      const legacyData = fs.readdirSync(legacyCores).filter(f => /-wasm\.data$/.test(f));
      const needMigrate = legacyData.some(f => !fs.existsSync(path.join(newCores, f)));
      if (needMigrate) paths.migrateLegacy('cores');
    }
  } catch (e) { /* ignore */ }
  return DIRS;
}

// 设置变更使下载目录改变后，重建目录缓存
function resetDirs() { DIRS = null; }

// EJS 4.2.x 会按运行环境动态选择内核文件变体：
//   {core}-wasm.data              支持 WebGL2、单线程
//   {core}-legacy-wasm.data       不支持 WebGL2（ROG Ally 等/老显卡常见）
//   {core}-thread-wasm.data       支持 WebGL2 + 多线程
//   {core}-thread-legacy-wasm.data 多线程 + 无 WebGL2
// 文件名由 emulator.min.js 拼装：getCore() + (-thread?) + (-legacy?) + '-wasm.data'
// 但并非每个内核包都提供全部 4 个变体（ppsspp 只有 thread，dosbox_pure 只有 thread/thread-legacy），
// 若按固定 4 个判断，会永远显示「缺变体 · 需更新」，下载后还会因主文件不存在而报错。
// 期望变体优先级：本次下载实际发现的清单 > 已知特殊内核 > 默认 4 个。
const DEFAULT_VARIANT_SUFFIXES = ['-wasm.data', '-legacy-wasm.data', '-thread-wasm.data', '-thread-legacy-wasm.data'];
const KNOWN_VARIANTS = {
  ppsspp: ['ppsspp-thread-wasm.data'],
  dosbox_pure: ['dosbox_pure-thread-legacy-wasm.data', 'dosbox_pure-thread-wasm.data']
};
function coreVariants(core) {
  const v = readVersions();
  const discovered = v.variants && v.variants[core];
  if (Array.isArray(discovered) && discovered.length) return discovered.slice();
  if (KNOWN_VARIANTS[core]) return KNOWN_VARIANTS[core].slice();
  return DEFAULT_VARIANT_SUFFIXES.map(s => core + s);
}

function coreFile(core) {
  // 取第一个实际存在的变体作为代表文件；没有时退回默认主文件名。
  const dir = dirs().cores;
  const names = coreVariants(core);
  const existing = names.find(name => {
    const p = path.join(dir, name);
    try { return fs.existsSync(p) && fs.statSync(p).size > 0; } catch (e) { return false; }
  });
  return path.join(dir, existing || names[0]);
}

function ejsRuntimeStatus() {
  const d = dirs();
  const files = ['loader.js', 'emulator.min.js', 'emulator.min.css'];
  const ok = files.every(f => fs.existsSync(path.join(d.ejs, f)) && fs.statSync(path.join(d.ejs, f)).size > 0);
  return { ok, dir: d.ejs, files };
}

// ---------------------------------------------------------------- 版本记录
function readVersions() {
  try { return JSON.parse(fs.readFileSync(dirs().versions, 'utf8')) || {}; }
  catch (e) { return {}; }
}
function writeVersions(v) {
  const d = dirs();
  const tmp = d.versions + '.part';
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), 'utf8');
  fs.renameSync(tmp, d.versions);
}

// ---------------------------------------------------------------- 默认内核配置
function getDefaults() {
  const v = readVersions();
  const out = {};
  for (const [pid, cfg] of Object.entries(PLATFORM_CORES)) {
    out[pid] = (v.defaults && v.defaults[pid]) || cfg.default;
  }
  return out;
}
function setDefault(platform, core) {
  const cfg = PLATFORM_CORES[platform];
  if (!cfg) throw new Error('未知平台: ' + platform);
  if (!cfg.cores.includes(core)) throw new Error('该内核不属于此平台: ' + core);
  const v = readVersions();
  v.defaults = v.defaults || {};
  v.defaults[platform] = core;
  writeVersions(v);
  return { ok: true, platform, core };
}

// ---------------------------------------------------------------- 状态查询
function coreStatus(core) {
  const file = coreFile(core);
  const v = readVersions();
  const variants = coreVariants(core).map(name => {
    const p = path.join(dirs().cores, name);
    const ok = fs.existsSync(p) && fs.statSync(p).size > 0;
    return { name, exists: ok, size: ok ? fs.statSync(p).size : 0 };
  });
  const exists = variants.some(x => x.exists);
  const complete = variants.every(x => x.exists);
  const installedVersion = (v.installed && v.installed[core]) || '';
  return {
    core, exists, complete, variants, size: variants.reduce((s, x) => s + x.size, 0),
    version: installedVersion, upToDate: installedVersion === EJS_VERSION && complete,
    path: file
  };
}

function status() {
  const defaults = getDefaults();
  const platforms = [];
  for (const [pid, cfg] of Object.entries(PLATFORM_CORES)) {
    const core = defaults[pid];
    platforms.push({
      id: pid, name: cfg.name, default: core,
      cores: cfg.cores.map(c => Object.assign({ id: c }, coreStatus(c)))
    });
  }
  return {
    registry: REGISTRY, version: EJS_VERSION,
    runtime: ejsRuntimeStatus(),
    defaults, platforms,
    jobs: Object.fromEntries(Object.entries(jobs).map(([k, j]) => [k, { phase: j.phase, core: j.core, got: j.got, total: j.total, error: j.error }]))
  };
}

// ---------------------------------------------------------------- 下载
const jobs = {};
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchBuffer(url, job, timeout = FETCH_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let last = null;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: controller.signal,
        headers: { 'User-Agent': UA, Accept: '*/*' }, redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length') || 0);
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length;
          if (job) { job.got = got; job.total = total || got; }
        }
        clearTimeout(timer);
        return Buffer.concat(chunks);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (job) { job.got = buf.length; job.total = buf.length; }
      clearTimeout(timer);
      return buf;
    } catch (e) {
      last = e;
      if (i < 2) await sleep((2, 5)[i] * 1000);
    }
  }
  clearTimeout(timer);
  throw last;
}

// 从 tgz 里解出全部成员（tar 是 512 字节头 + 八进制大小字段），只解压一次。
// 返回 { 成员名: Buffer }，便于按包内实际文件名发现内核变体。
function untarEntries(tgz) {
  const raw = zlib.gunzipSync(tgz);
  const entries = {};
  let off = 0;
  while (off + 512 <= raw.length) {
    const header = raw.slice(off, off + 512);
    const name = header.slice(0, 100).toString('utf8').replace(/\0.*$/, '').replace(/^\.\//, '');
    if (!name) break;
    const sizeField = header.slice(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const bodyStart = off + 512;
    if (size > 0) entries[name] = raw.slice(bodyStart, bodyStart + size);
    off = bodyStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}
function untarMember(entries, memberName) {
  return entries[memberName] || null;
}

function tgzUrl(pkg) {
  const base = pkg.split('/').pop();
  return REGISTRY + '/' + pkg + '/-/' + base + '-' + EJS_VERSION + '.tgz';
}

async function downloadCore(core, force = false, jobId = null) {
  const d = dirs();
  const file = coreFile(core);
  const v = readVersions();
  const installed = (v.installed && v.installed[core]) || '';
  // 只有「版本最新 + 全部变体齐全 + 主文件非空」才算真正装好，可跳过；
  // 旧版本只下了主文件、缺 legacy/thread 变体时，即使 force=false 也必须下载补齐。
  const allVariants = coreVariants(core).every(name => {
    const p = path.join(d.cores, name);
    return fs.existsSync(p) && fs.statSync(p).size > 0;
  });
  if (!force && installed === EJS_VERSION && allVariants && fs.existsSync(file) && fs.statSync(file).size > 0) {
    return { ok: true, skipped: true, core, version: installed };
  }
  const id = jobId || Math.random().toString(36).slice(2, 10);
  const job = jobs[id] = { phase: 'downloading', core, got: 0, total: 0, error: '' };
  try {
    job.phase = 'downloading';
    const pkg = '@emulatorjs/core-' + core;
    const url = tgzUrl(pkg);
    const tgz = await fetchBuffer(url, job);
    const entries = untarEntries(tgz);
    // 以包内实际存在的变体为准：ppsspp 只有 thread，dosbox_pure 只有 thread/thread-legacy，
    // 其他内核通常是 4 个。不能按固定 4 个判断，否则会永远显示缺变体且找不到主文件。
    const discovered = Object.keys(entries)
      .filter(n => /^package\/[^/]+-wasm\.data$/.test(n))
      .map(n => n.slice('package/'.length))
      .filter(n => n.startsWith(core + '-'));
    const wanted = discovered.length ? discovered : coreVariants(core);
    let totalSize = 0;
    const found = [];
    for (const name of wanted) {
      const data = untarMember(entries, 'package/' + name);
      if (!data || data.length < 1000) continue;
      const dest = path.join(d.cores, name);
      const tmp = dest + '.part';
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, dest);
      found.push(name); totalSize += data.length;
    }
    if (!found.length) throw new Error('内核包中未找到任何 wasm.data 变体');
    // 顺带解出内核报告（EJS 用它判断兼容性，缺失会打警告并禁用内核缓存）
    const report = untarMember(entries, 'package/reports/' + core + '.json');
    if (report) {
      const rdir = path.join(d.cores, 'reports');
      try {
        if (!fs.existsSync(rdir)) fs.mkdirSync(rdir, { recursive: true });
        fs.writeFileSync(path.join(rdir, core + '.json'), report);
      } catch (e) { /* ignore */ }
    }
    v.installed = v.installed || {};
    v.installed[core] = EJS_VERSION;
    // 记住本次实际发现的变体，状态判断与后续更新都按这个清单来
    v.variants = v.variants || {};
    v.variants[core] = found.slice();
    v.sha = v.sha || {};
    v.sha[core] = crypto.createHash('sha256').update(fs.readFileSync(path.join(d.cores, found[0]))).digest('hex');
    writeVersions(v);
    job.phase = 'done'; job.got = totalSize; job.total = totalSize;
    return { ok: true, core, version: EJS_VERSION, size: totalSize, variants: found, job: id };
  } catch (e) {
    job.phase = 'error'; job.error = String(e.message || e).slice(0, 200);
    return { ok: false, core, error: job.error, job: id };
  }
}

// 启动前补齐：对已下载但缺变体（旧版本只下了主文件）的内核，重新下载补齐全部变体。
// 若内核完全未安装或版本落后，也会下载。返回 {ok, core, reason}。
async function ensureCore(core) {
  const st = coreStatus(core);
  if (st.complete && st.upToDate) return { ok: true, core, reason: 'ready' };
  const reason = !st.exists ? 'missing' : (!st.complete ? 'missing-variants' : 'outdated');
  const r = await downloadCore(core, true);
  return { ok: !!r.ok, core, reason, error: r.error || '' };
}

function progress(jobId) {
  const j = jobs[jobId];
  if (!j) return { phase: 'unknown' };
  return { phase: j.phase, core: j.core, got: j.got, total: j.total, error: j.error };
}

// 后台批量下载（设置页一键下载常用内核）
function downloadMany(cores, force = false) {
  const list = Array.isArray(cores) && cores.length ? cores : COMMON_CORES;
  const batchId = Math.random().toString(36).slice(2, 10);
  const batch = jobs[batchId] = { phase: 'running', core: '批量', got: 0, total: list.length, error: '' };
  setImmediate(async () => {
    for (let i = 0; i < list.length; i++) {
      batch.core = list[i]; batch.got = i;
      await downloadCore(list[i], force, batchId + '-' + i);
      batch.got = i + 1;
    }
    batch.phase = 'done';
  });
  return { job: batchId, total: list.length };
}

// 删除某个内核
function removeCore(core) {
  const v = readVersions();
  const names = (v.variants && v.variants[core]) || coreVariants(core);
  for (const name of names) {
    const p = path.join(dirs().cores, name);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
  }
  if (v.installed) delete v.installed[core];
  if (v.sha) delete v.sha[core];
  if (v.variants) delete v.variants[core];
  if (v.defaults) delete v.defaults[core];
  writeVersions(v);
  return { ok: true, core };
}

// 解析器：给定游戏平台 id，返回应选内核与其状态
function resolveForPlatform(platformId) {
  const defaults = getDefaults();
  const cfg = PLATFORM_CORES[platformId];
  if (!cfg) return null;
  const core = defaults[platformId] || cfg.default;
  const st = coreStatus(core);
  return { platform: platformId, platformName: cfg.name, core, status: st };
}

module.exports = {
  PLATFORM_CORES, COMMON_CORES, REGISTRY, EJS_VERSION,
  status, coreStatus, getDefaults, setDefault,
  downloadCore, downloadMany, progress, removeCore, resolveForPlatform, ensureCore,
  coreVariants, ejsRuntimeStatus, dirs, resetDirs
};
