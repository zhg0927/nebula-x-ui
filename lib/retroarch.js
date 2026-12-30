// RetroArch 原生后端管理（替代 EmulatorJS wasm）
// 本体：buildbot.libretro.com/nightly/windows/x86_64/RetroArch_update.7z（约 61MB，含 retroarch.exe 与依赖 DLL）
// 核心：buildbot.libretro.com/nightly/windows/x86_64/latest/<core>_libretro.dll.zip
// 解压：.7z 用随包 tools/7zr.exe（老系统 tar 无 LZMA），.zip 用系统 bsdtar。
// 中文：精简本体包不含 assets，随包内置 Droid Sans Fallback 中文回退字体与 RGUI 点阵字库。
// 手柄映射：settings.emuBindings -> input_player1_*（RetroArch xinput 驱动编号与 Windows XInput API
// 不同：Start=6/Back=7/L3=8/R3=9，十字键为 hat：h0up/h0down/h0left/h0right，LT/RT 为正轴 +4/+5；
// 关闭 autodetect 保证设置页「模拟器手柄」是唯一真源）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const paths = require('./paths');

const BUILDBOT = 'https://buildbot.libretro.com/nightly/windows/x86_64';
const RUNTIME_URL = BUILDBOT + '/RetroArch_update.7z';
const CORES_URL = BUILDBOT + '/latest';
const RA_VERSION = '1.22.2';
const FETCH_TIMEOUT = 180000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) NebulaX-UI';

// 平台 -> 原生 libretro 核心注册表（ID 与旧 EJS 内核保持一致，便于迁移用户默认选择）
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

const COMMON_CORES = [
  'nestopia', 'snes9x', 'genesis_plus_gx', 'gambatte', 'mgba', 'fbneo',
  'mupen64plus_next', 'melonds', 'pcsx_rearmed', 'ppsspp', 'mednafen_pce', 'dosbox_pure'
];

// RetroArch 1.22.2 xinput joypad 驱动（input/drivers_joypad/xinput_joypad.c）的按钮编号
// 与 Windows XInput API 顺序不同，必须按此表转换，否则十字键无响应、Start/Back/L3/R3 错位
const RA_XINPUT_BTN = {
  a: 0, b: 1, x: 2, y: 3, lb: 4, rb: 5,
  start: 6, back: 7, l3: 8, r3: 9
};
const RA_XINPUT_HAT = { up: 'h0up', down: 'h0down', left: 'h0left', right: 'h0right' };
// 扳机在 XInput 驱动下是互斥正轴：4=LT、5=RT，不是按钮
const RA_XINPUT_AXIS = { lt: '+4', rt: '+5' };
// 模拟器功能 -> RetroArch input_player1_<name>_btn（DInput 按钮号或 POV hat）
const EMU_TO_RA = {
  emuA: 'a', emuB: 'b', emuX: 'x', emuY: 'y',
  emuSelect: 'select', emuStart: 'start',
  emuUp: 'up', emuDown: 'down', emuLeft: 'left', emuRight: 'right',
  emuL: 'l', emuR: 'r', emuL2: 'l2', emuR2: 'r2',
  emuL3: 'l3', emuR3: 'r3'
};
const DEFAULT_EMU_BINDINGS = {
  emuA: ['a'], emuB: ['b'], emuX: ['x'], emuY: ['y'],
  emuSelect: ['back'], emuStart: ['start'],
  emuUp: ['up'], emuDown: ['down'], emuLeft: ['left'], emuRight: ['right'],
  emuL: ['lb'], emuR: ['rb'], emuL2: ['lt'], emuR2: ['rt'],
  emuL3: ['l3'], emuR3: ['r3'],
  // 关闭游戏（关闭 RetroArch 窗口）组合键：select + A，对应物理键 back + a
  emuCloseGame: ['back', 'a']
};

let DIRS = null;
let EPOCH = 0;
function dirs() {
  if (DIRS) return DIRS;
  const root = paths.userDataDir();
  const ra = path.join(root, 'retroarch');
  DIRS = {
    root,
    ra,
    cores: path.join(ra, 'cores'),
    system: path.join(ra, 'system'),
    saves: path.join(ra, 'saves'),
    states: path.join(ra, 'states'),
    config: path.join(ra, 'config'),
    assets: path.join(ra, 'assets'),
    versions: path.join(ra, 'versions.json'),
    exe: path.join(ra, 'retroarch.exe')
  };
  for (const key of ['ra', 'cores', 'system', 'saves', 'states', 'config', 'assets']) {
    try { fs.mkdirSync(DIRS[key], { recursive: true }); } catch (e) { /* ignore */ }
  }
  // 迁移旧 EJS 时代的默认核心选择，避免用户设置丢失
  try {
    const legacy = path.join(root, 'core-store', 'versions.json');
    if (fs.existsSync(legacy) && !fs.existsSync(DIRS.versions)) {
      const old = JSON.parse(fs.readFileSync(legacy, 'utf8')) || {};
      if (old.defaults) writeVersions({ defaults: old.defaults });
    }
  } catch (e) { /* ignore */ }
  return DIRS;
}
function resetDirs() { DIRS = null; }
// 恢复初始设置：终止进行中的下载/解压任务并清空进度，避免重置后残留任务把文件写回
function cancelAll() { EPOCH++; for (const k of Object.keys(jobs)) delete jobs[k]; DIRS = null; }

// 随包中文字体同步到 RetroArch 资源目录：
// 精简本体包（RetroArch_update.7z）不含 assets，语言虽内置简体中文，但缺
// assets/pkg/chinese-fallback-font.ttf 时菜单汉字会全部渲染为问号/方块。
const LOCALE_ASSETS = [
  { src: 'tools/chinese-fallback-font.ttf', rel: 'assets/pkg/chinese-fallback-font.ttf' },
  { src: 'tools/bitmap10x10_chn.bin', rel: 'assets/rgui/font/bitmap10x10_chn.bin' }
];
function ensureLocaleAssets() {
  const d = dirs();
  let ok = true;
  for (const a of LOCALE_ASSETS) {
    const src = path.join(__dirname, '..', a.src);
    const dst = path.join(d.ra, a.rel);
    if (!fs.existsSync(src)) { ok = false; continue; }
    try {
      if (fs.existsSync(dst) && fs.statSync(dst).size === fs.statSync(src).size) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const tmp = dst + '.part';
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dst);
    } catch (e) { ok = false; }
  }
  return ok;
}

// 屏蔽 Windows 全屏时弹出的「需要使用新应用以打开此 ms-gamingoverlay 链接」：
// 精简版 Win10/11 删除了 Xbox Game Bar，但系统仍会唤起该 URI 协议。
// 仅写 HKCU（无需管理员），且仅在协议缺少有效处理器时注册本应用为静默占位。
let gameBarSuppressed = false;
function suppressGameBarPopup() {
  if (process.platform !== 'win32' || gameBarSuppressed) return;
  gameBarSuppressed = true;
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const run = args => {
    try { spawnSync(reg, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 }); }
    catch (e) { /* ignore */ }
  };
  const query = key => {
    try {
      const r = spawnSync(reg, ['query', key, '/ve'], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
      return r.status === 0 && r.stdout ? r.stdout : '';
    } catch (e) { return ''; }
  };
  // 关闭 GameDVR / 游戏栏自动触发
  run(['add', 'HKCU\\System\\GameConfigStore', '/v', 'GameDVR_Enabled', '/t', 'REG_DWORD', '/d', '0', '/f']);
  run(['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR', '/v', 'AppCaptureEnabled', '/t', 'REG_DWORD', '/d', '0', '/f']);
  run(['add', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'AllowAutoGameMode', '/t', 'REG_DWORD', '/d', '0', '/f']);
  run(['add', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'ShowStartupPanel', '/t', 'REG_DWORD', '/d', '0', '/f']);
  // 只补没有处理器的协议；已有 Xbox Game Bar 等有效处理器时不覆盖
  const cmd = '"' + process.execPath + '" --noop-protocol "%1"';
  for (const scheme of ['ms-gamingoverlay', 'ms-gamebar']) {
    const key = 'HKCU\\Software\\Classes\\' + scheme + '\\shell\\open\\command';
    const cur = query(key);
    if (cur && !cur.includes('--noop-protocol')) continue;
    run(['add', key, '/ve', '/d', cmd, '/f']);
    run(['add', 'HKCU\\Software\\Classes\\' + scheme, '/v', 'NoOpenWith', '/t', 'REG_SZ', '/f']);
  }
}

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

function runtimeStatus() {
  const d = dirs();
  ensureLocaleAssets();
  const ok = fs.existsSync(d.exe) && fs.statSync(d.exe).size > 1024 * 1024;
  const v = readVersions();
  const active = Object.values(jobs).reverse().find(j =>
    j.core === 'RetroArch 本体' && ['downloading', 'extracting', 'error'].includes(j.phase));
  return {
    ok,
    dir: d.ra,
    exe: d.exe,
    files: ['retroarch.exe'],
    version: (v.runtime && v.runtime.version) || RA_VERSION,
    job: active ? { phase: active.phase, core: active.core, got: active.got, total: active.total, error: active.error } : null
  };
}
function ejsRuntimeStatus() { return runtimeStatus(); }

function coreFile(core) {
  return path.join(dirs().cores, core + '_libretro.dll');
}
function coreStatus(core) {
  const file = coreFile(core);
  const exists = fs.existsSync(file) && fs.statSync(file).size > 1024;
  const v = readVersions();
  const installedVersion = (v.installed && v.installed[core]) || '';
  return {
    core, exists, complete: exists,
    variants: [{ name: path.basename(file), exists, size: exists ? fs.statSync(file).size : 0 }],
    size: exists ? fs.statSync(file).size : 0,
    version: installedVersion || (exists ? RA_VERSION : ''),
    upToDate: exists && (installedVersion === RA_VERSION || !installedVersion),
    path: file
  };
}

function status() {
  const defaults = getDefaults();
  const platforms = [];
  for (const [pid, cfg] of Object.entries(PLATFORM_CORES)) {
    platforms.push({
      id: pid, name: cfg.name, default: defaults[pid],
      cores: cfg.cores.map(c => Object.assign({ id: c }, coreStatus(c)))
    });
  }
  return {
    registry: BUILDBOT, version: RA_VERSION,
    runtime: runtimeStatus(),
    defaults, platforms,
    jobs: Object.fromEntries(Object.entries(jobs).map(([k, j]) => [k, {
      phase: j.phase, core: j.core, got: j.got, total: j.total, error: j.error
    }]))
  };
}

// ---------------------------------------------------------------- 下载与解压
const jobs = {};
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function bsdTar() {
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(systemTar) ? systemTar : 'tar.exe';
}
// 随包自带 7zr.exe：不依赖系统 tar.exe 是否编译了 LZMA 解码器（老版 Win10 / 精简系统不支持 7z LZMA）
function bundled7z() {
  const exe = path.join(__dirname, '..', 'tools', '7zr.exe');
  return fs.existsSync(exe) ? exe : null;
}
function extract7zWithBundled(zr, archive, dest, strip) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(path.dirname(dest), '.ra-unpack-' + process.pid + '-' + Date.now());
    try { fs.mkdirSync(tmp, { recursive: true }); }
    catch (e) { return reject(e); }
    const p = spawn(zr, ['x', '-y', '-o' + tmp, archive], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    if (p.stderr) p.stderr.on('data', d => { err += d.toString(); });
    p.on('error', e => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {} reject(e); });
    p.on('close', code => {
      if (code !== 0) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
        return reject(new Error(err.trim().slice(0, 300) || ('7z 解压失败 code=' + code)));
      }
      try {
        let src = tmp;
        for (let i = 0; i < strip; i++) {
          const dirs = fs.readdirSync(src).filter(n => {
            try { return fs.statSync(path.join(src, n)).isDirectory(); } catch (e2) { return false; }
          });
          if (dirs.length !== 1) break;
          src = path.join(src, dirs[0]);
        }
        fs.mkdirSync(dest, { recursive: true });
        for (const name of fs.readdirSync(src)) {
          const to = path.join(dest, name);
          fs.rmSync(to, { recursive: true, force: true });
          fs.renameSync(path.join(src, name), to);
        }
        fs.rmSync(tmp, { recursive: true, force: true });
        resolve();
      } catch (e) { reject(e); }
    });
  });
}
function extractArchive(archive, dest, strip = 0) {
  const zr = bundled7z();
  if (/\.7z$/i.test(archive) && zr) return extract7zWithBundled(zr, archive, dest, strip);
  return new Promise((resolve, reject) => {
    const args = ['-xf', archive, '-C', dest];
    if (strip > 0) args.push('--strip-components=' + strip);
    const p = spawn(bsdTar(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    if (p.stderr) p.stderr.on('data', d => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(err.trim().slice(0, 300) || ('解压失败 code=' + code))));
  });
}

async function fetchFile(url, dest, job, timeout = FETCH_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let last = null;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { signal: controller.signal,
        headers: { 'User-Agent': UA, Accept: '*/*' }, redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length') || 0);
      const tmp = dest + '.part';
      const chunks = [];
      let got = 0;
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length;
          if (job) { job.got = got; job.total = total || got; }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        chunks.push(buf); got = buf.length;
        if (job) { job.got = got; job.total = total || got; }
      }
      fs.writeFileSync(tmp, Buffer.concat(chunks));
      fs.renameSync(tmp, dest);
      clearTimeout(timer);
      return got;
    } catch (e) {
      last = e;
      try { const p = dest + '.part'; if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e2) {}
      if (i < 2) await sleep((2, 5)[i] * 1000);
    }
  }
  clearTimeout(timer);
  throw last;
}

// 安装 RetroArch 本体（首次启动游戏或设置页点击安装时自动调用）
async function installRuntime(force = false, jobId = null) {
  const d = dirs();
  suppressGameBarPopup();
  const st = runtimeStatus();
  if (st.ok && !force) return { ok: true, skipped: true, version: st.version };
  const myEpoch = EPOCH;
  const checkCancel = () => { if (myEpoch !== EPOCH) throw new Error('cancelled'); };
  const id = jobId || Math.random().toString(36).slice(2, 10);
  const job = jobs[id] = { phase: 'downloading', core: 'RetroArch 本体', got: 0, total: 0, error: '' };
  const archive = path.join(d.ra, '.RetroArch_update.7z');
  try {
    // 清理上次解压异常残留的临时目录
    for (const name of fs.readdirSync(d.root)) {
      if (name.startsWith('.ra-unpack-')) {
        try { fs.rmSync(path.join(d.root, name), { recursive: true, force: true }); } catch (e2) {}
      }
    }
    job.phase = 'downloading';
    await fetchFile(RUNTIME_URL, archive, job);
    checkCancel();
    job.phase = 'extracting';
    await extractArchive(archive, d.ra, 1);
    checkCancel();
    try { fs.unlinkSync(archive); } catch (e) {}
    ensureLocaleAssets();
    if (!runtimeStatus().ok) throw new Error('解压后未找到 retroarch.exe');
    const v = readVersions();
    v.runtime = { version: RA_VERSION, installedAt: Date.now() };
    writeVersions(v);
    job.phase = 'done';
    for (const [k, j] of Object.entries(jobs)) {
      if (k !== id && j.core === 'RetroArch 本体') delete jobs[k];
    }
    return { ok: true, version: RA_VERSION, job: id };
  } catch (e) {
    if (myEpoch !== EPOCH) return { ok: false, cancelled: true };
    job.phase = 'error'; job.error = String(e.message || e).slice(0, 200);
    return { ok: false, error: job.error, job: id };
  }
}

async function downloadCore(core, force = false, jobId = null) {
  const d = dirs();
  const file = coreFile(core);
  const st = coreStatus(core);
  if (!force && st.upToDate) return { ok: true, skipped: true, core, version: st.version };
  const myEpoch = EPOCH;
  const checkCancel = () => { if (myEpoch !== EPOCH) throw new Error('cancelled'); };
  const id = jobId || Math.random().toString(36).slice(2, 10);
  const job = jobs[id] = { phase: 'downloading', core, got: 0, total: 0, error: '' };
  const archive = path.join(d.ra, '.' + core + '.zip');
  const tmpOut = path.join(d.ra, '.tmp-' + core);
  try {
    job.phase = 'downloading';
    await fetchFile(CORES_URL + '/' + core + '_libretro.dll.zip', archive, job);
    checkCancel();
    job.phase = 'extracting';
    fs.rmSync(tmpOut, { recursive: true, force: true });
    fs.mkdirSync(tmpOut, { recursive: true });
    await extractArchive(archive, tmpOut, 0);
    checkCancel();
    const dll = path.join(tmpOut, core + '_libretro.dll');
    if (!fs.existsSync(dll)) throw new Error('压缩包中缺少 ' + core + '_libretro.dll');
    const tmpDest = file + '.part';
    fs.copyFileSync(dll, tmpDest);
    fs.renameSync(tmpDest, file);
    fs.rmSync(tmpOut, { recursive: true, force: true });
    try { fs.unlinkSync(archive); } catch (e) {}
    const v = readVersions();
    v.installed = v.installed || {};
    v.installed[core] = RA_VERSION;
    v.sha = v.sha || {};
    v.sha[core] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    writeVersions(v);
    job.phase = 'done'; job.got = fs.statSync(file).size;
    return { ok: true, core, version: RA_VERSION, size: job.got, job: id };
  } catch (e) {
    try { fs.rmSync(tmpOut, { recursive: true, force: true }); } catch (e2) {}
    try { if (fs.existsSync(archive)) fs.unlinkSync(archive); } catch (e2) {}
    if (myEpoch !== EPOCH) return { ok: false, cancelled: true };
    job.phase = 'error'; job.error = String(e.message || e).slice(0, 200);
    return { ok: false, core, error: job.error, job: id };
  }
}

async function ensureCore(core, jobId = null) {
  const st = coreStatus(core);
  if (st.upToDate) return { ok: true, core, reason: 'ready' };
  const reason = !st.exists ? 'missing' : 'outdated';
  const r = await downloadCore(core, true, jobId);
  return { ok: !!r.ok, core, reason, error: r.error || '' };
}

function progress(jobId) {
  const j = jobs[jobId];
  if (!j) return { phase: 'unknown' };
  return { phase: j.phase, core: j.core, got: j.got, total: j.total, error: j.error };
}

function downloadMany(cores, force = false) {
  const list = Array.isArray(cores) && cores.length ? cores : COMMON_CORES;
  const batchId = Math.random().toString(36).slice(2, 10);
  const myEpoch = EPOCH;
  const batch = jobs[batchId] = { phase: 'running', core: '批量', got: 0, total: list.length, error: '' };
  setImmediate(async () => {
    if (myEpoch !== EPOCH) return;
    if (!runtimeStatus().ok) {
      const ri = await installRuntime(false, batchId + '-rt');
      if (myEpoch !== EPOCH) return;
      if (!ri.ok) { batch.phase = 'error'; batch.error = ri.error; return; }
    }
    for (let i = 0; i < list.length; i++) {
      if (myEpoch !== EPOCH) return;
      batch.core = list[i]; batch.got = i;
      await downloadCore(list[i], force, batchId + '-' + i);
      if (myEpoch !== EPOCH) return;
      batch.got = i + 1;
    }
    batch.phase = 'done';
  });
  return { job: batchId, total: list.length };
}

function removeCore(core) {
  const f = coreFile(core);
  try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
  const v = readVersions();
  if (v.installed) delete v.installed[core];
  if (v.sha) delete v.sha[core];
  writeVersions(v);
  return { ok: true, core };
}

function resolveForPlatform(platformId) {
  const defaults = getDefaults();
  const cfg = PLATFORM_CORES[platformId];
  if (!cfg) return null;
  const core = defaults[platformId] || cfg.default;
  return { platform: platformId, platformName: cfg.name, core, status: coreStatus(core) };
}

// 按 settings.emuBindings 生成一次性 RetroArch 配置。
// 关闭 autodetect，确保 UI「设置 → 控制器 → 模拟器手柄」是唯一真源。
function generateConfig(emuBindings) {
  const d = dirs();
  ensureLocaleAssets();
  suppressGameBarPopup();
  const bindings = Object.assign({}, DEFAULT_EMU_BINDINGS, emuBindings || {});
  const keyOf = act => {
    const v = bindings[act];
    return Array.isArray(v) ? v[0] : v;
  };
  const assets = d.assets.replace(/\\/g, '/');
  const font = path.join(d.assets, 'pkg', 'chinese-fallback-font.ttf').replace(/\\/g, '/');
  const lines = [
    '# Generated by NebulaX UI - do not edit',
    'user_language = "Chinese (Simplified)"',
    'assets_directory = "' + assets + '"',
    'xmb_font = "' + font + '"',
    'ozone_font = "' + font + '"',
    'video_font_path = "' + font + '"',
    'input_autodetect_enable = "false"',
    'input_joypad_driver = "xinput"',
    'input_player1_joypad_index = "0"',
    'input_player1_analog_dpad_mode = "1"',
    'input_remap_binds_enable = "false"',
    'video_fullscreen = "true"',
    'video_windowed_fullscreen = "true"',
    'video_fullscreen_x = "1280"',
    'video_fullscreen_y = "720"',
    'video_vsync = "true"',
    'rewind_enable = "false"',
    'libretro_directory = "' + d.cores.replace(/\\/g, '/') + '"',
    'system_directory = "' + d.system.replace(/\\/g, '/') + '"',
    'savefile_directory = "' + d.saves.replace(/\\/g, '/') + '"',
    'savestate_directory = "' + d.states.replace(/\\/g, '/') + '"',
    'input_menu_toggle_gamepad_combo = "0"'
  ];
  for (const [act, name] of Object.entries(EMU_TO_RA)) {
    const key = keyOf(act);
    if (Object.prototype.hasOwnProperty.call(RA_XINPUT_BTN, key)) {
      lines.push('input_player1_' + name + '_btn = "' + RA_XINPUT_BTN[key] + '"');
    } else if (RA_XINPUT_HAT[key]) {
      lines.push('input_player1_' + name + '_btn = "' + RA_XINPUT_HAT[key] + '"');
    } else if (RA_XINPUT_AXIS[key]) {
      lines.push('input_player1_' + name + '_btn = "nul"');
      lines.push('input_player1_' + name + '_axis = "' + RA_XINPUT_AXIS[key] + '"');
    }
  }
  // 关闭游戏组合键（默认 select + A，对应物理键 back + a）映射到 RetroArch 热键 + 退出模拟器：
  // 只有组合键同时按下才关闭 RetroArch 窗口，单独按仍传给游戏核心。
  const closeKeys = Array.isArray(bindings.emuCloseGame) ? bindings.emuCloseGame : DEFAULT_EMU_BINDINGS.emuCloseGame;
  const closeBtns = closeKeys.map(k => RA_XINPUT_BTN[k]).filter(v => v !== undefined);
  if (closeBtns.length >= 2) {
    lines.push('input_enable_hotkey_btn = "' + closeBtns[0] + '"');
    lines.push('input_exit_emulator_btn = "' + closeBtns[1] + '"');
  } else if (closeBtns.length === 1) {
    lines.push('input_enable_hotkey_btn = "nul"');
    lines.push('input_exit_emulator_btn = "' + closeBtns[0] + '"');
  }
  return lines.join('\n') + '\n';
}

function writeRuntimeConfig(emuBindings) {
  const d = dirs();
  const cfg = path.join(d.config, 'nebula-emu.cfg');
  fs.writeFileSync(cfg, generateConfig(emuBindings), 'utf8');
  return cfg;
}

module.exports = {
  PLATFORM_CORES, COMMON_CORES, BUILDBOT, RA_VERSION,
  RA_XINPUT_BTN, RA_XINPUT_HAT, RA_XINPUT_AXIS, EMU_TO_RA, DEFAULT_EMU_BINDINGS,
  status, coreStatus, getDefaults, setDefault,
  installRuntime, downloadCore, downloadMany, progress, removeCore,
  resolveForPlatform, ensureCore, runtimeStatus, ejsRuntimeStatus,
  generateConfig, writeRuntimeConfig, dirs, resetDirs, cancelAll, suppressGameBarPopup
};
