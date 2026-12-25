// PC 商店内置下载引擎
// 直接在 NebulaX UI 内下载 Steam / Epic 游戏，不唤起官方客户端：
//   - Epic   : legendary 官方协议开源实现（独立 exe），复用本应用已登录的 Epic OAuth token
//   - Steam  : DepotDownloader（SteamKit2 独立 exe），使用 Steam 账号登录下载已拥有的 depot
// 工具按需下载到 userData/tools，不进入更新清单，不修改完整包。

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');
const store = require('./store');

const EPIC_VER = '0.21.1';
const STEAM_VER = 'DepotDownloader_3.4.0';
const EPIC_EXE = 'legendary.exe';
const EPIC_SIZE = 17654404;
const STEAM_ZIP = 'DepotDownloader-windows-x64.zip';
const STEAM_SIZE = 33474005;
const STEAM_EXE = 'DepotDownloader.exe';

const MIRRORS = [
  s => s,
  s => 'https://ghfast.top/' + s,
  s => 'https://gh-proxy.com/' + s
];

function toolsDir() { return path.join(store.dataDir(), 'tools'); }
function epicTool() { return path.join(toolsDir(), EPIC_EXE); }
function epicCfgDir() { return path.join(toolsDir(), 'legendary-config'); }
function steamTool() { return path.join(toolsDir(), 'DepotDownloader', STEAM_EXE); }
function dlLogFile() { return path.join(store.dataDir(), 'pc-download.log'); }
function dlLog(msg) {
  try {
    const line = '[' + new Date().toISOString() + '] ' + String(msg).replace(/[\r\n]+/g, ' ') + '\n';
    const f = dlLogFile();
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { /* ignore */ }
    const lines = (txt + line).split('\n').filter(Boolean).slice(-80);
    fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  } catch (e) { /* ignore */ }
}
const TLS_ERR_RE = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT|unable to verify the first certificate/i;

function toolStatus() {
  return {
    epic: { ready: fs.existsSync(epicTool()), size: fs.existsSync(epicTool()) ? fs.statSync(epicTool()).size : 0 },
    steam: { ready: fs.existsSync(steamTool()), size: fs.existsSync(steamTool()) ? fs.statSync(steamTool()).size : 0 }
  };
}

// ---------------------------------------------------------------- 下载工具本体
function fetchUrl(url, dest, onProgress, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let res = null;
    let file = null;
    let received = 0;
    let total = 0;
    let idleTimer = null;
    let slowTimer = null;
    const startedAt = Date.now();
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(slowTimer);
      try { if (req) req.destroy(); } catch (e) { /* ignore */ }
      try { if (file) file.close(); } catch (e) { /* ignore */ }
      if (err) { try { fs.unlinkSync(dest); } catch (e) { /* ignore */ } reject(err); }
      else resolve();
    };
    const kick = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(new Error('下载超时')), timeoutMs);
      if (!slowTimer) {
        slowTimer = setTimeout(() => {
          const speed = received / Math.max(1, (Date.now() - startedAt) / 1000);
          if (speed < 180 * 1024) finish(new Error('源站速度过慢'));
        }, 22000);
      }
    };
    const go = (u, depth, tlsLoose) => {
      if (depth > 6) return finish(new Error('重定向次数过多'));
      const mod = u.startsWith('https:') ? https : http;
      kick();
      req = mod.get(u, {
        headers: { 'User-Agent': 'NebulaX-UI/0.4', 'Cache-Control': 'no-cache' },
        rejectUnauthorized: u.startsWith('https:') ? !tlsLoose : undefined
      }, (r) => {
        res = r;
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          try { if (file) file.close(); file = null; } catch (e) { /* ignore */ }
          const next = new URL(r.headers.location, u).toString();
          r.resume();
          return go(next, depth + 1, tlsLoose);
        }
        if (r.statusCode !== 200) {
          r.resume();
          return finish(new Error('HTTP ' + r.statusCode));
        }
        total = Number(r.headers['content-length']) || 0;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        received = 0;
        file = fs.createWriteStream(dest);
        r.on('data', (chunk) => {
          kick();
          received += chunk.length;
          if (onProgress) onProgress({ downloaded: received, total, percent: total ? Math.min(100, received / total * 100) : 0 });
        });
        r.on('error', e => finish(e));
        r.pipe(file);
        file.on('finish', () => {
          if (total && received < total * 0.95) return finish(new Error('下载不完整'));
          finish();
        });
        file.on('error', e => finish(e));
      });
      req.on('error', e => {
        // 加速器/代理做 HTTPS 中间人时，Node 默认不信任系统证书库，放宽校验重试一次
        if (!tlsLoose && TLS_ERR_RE.test((e && e.code || '') + ' ' + (e && e.message || ''))) {
          dlLog('TLS verify failed for ' + u.slice(0, 120) + ', retry with loose CA');
          try { if (file) file.close(); file = null; } catch (x) { /* ignore */ }
          return go(u, depth, true);
        }
        finish(e);
      });
    };
    go(url, 0, false);
  });
}

function unzipWin(zip, target) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(target, { recursive: true });
    const tar = spawn('tar.exe', ['-xf', zip, '-C', target], { windowsHide: true });
    let err = '';
    tar.stderr.on('data', d => { err += d.toString(); });
    tar.on('error', () => {
      const ps = spawn('powershell.exe', ['-NoProfile', '-Command',
        'Expand-Archive -LiteralPath "' + zip.replace(/"/g, '""') + '" -DestinationPath "' + target.replace(/"/g, '""') + '" -Force'],
      { windowsHide: true });
      let pe = '';
      ps.stderr.on('data', d => { pe += d.toString(); });
      ps.on('error', e => reject(e));
      ps.on('close', c => c === 0 ? resolve() : reject(new Error(pe || '解压失败')));
    });
    tar.on('close', c => c === 0 ? resolve() : reject(new Error(err || '解压失败')));
  });
}

async function ensureTool(platform, onProgress) {
  const isEpic = platform === 'epic';
  const exe = isEpic ? epicTool() : steamTool();
  if (fs.existsSync(exe) && fs.statSync(exe).size > 1024 * 1024) return exe;
  // Epic 引擎随增量清单内置（Gitee 对单文件 >10MB 要求登录，故以三个分片下发），
  // 优先复制内置完整 exe，否则本地合并分片，完全避免联网拉取 GitHub 引擎。
  if (isEpic) {
    const toolFolder = path.join(__dirname, '..', 'tools');
    const bundled = path.join(toolFolder, EPIC_EXE);
    try {
      if (fs.existsSync(bundled) && fs.statSync(bundled).size > 1024 * 1024) {
        fs.mkdirSync(path.dirname(exe), { recursive: true });
        fs.copyFileSync(bundled, exe);
        dlLog('Epic tool copied from bundled resources size=' + fs.statSync(exe).size);
        return exe;
      }
      const parts = [1, 2, 3].map(i => path.join(toolFolder, EPIC_EXE + '.part' + i));
      if (parts.every(p => fs.existsSync(p))) {
        const merged = Buffer.concat(parts.map(p => fs.readFileSync(p)));
        if (merged.length < 8 * 1024 * 1024 || merged.slice(0, 2).toString() !== 'MZ') {
          throw new Error('内置引擎分片校验失败');
        }
        fs.mkdirSync(path.dirname(exe), { recursive: true });
        const tmp = exe + '.part';
        fs.writeFileSync(tmp, merged);
        fs.renameSync(tmp, exe);
        dlLog('Epic tool assembled from bundled parts size=' + merged.length);
        return exe;
      }
    } catch (e) { dlLog('bundled Epic tool prepare failed: ' + (e && e.message || e)); }
  }
  const file = isEpic ? EPIC_EXE : STEAM_ZIP;
  const expectSize = isEpic ? EPIC_SIZE : STEAM_SIZE;
  const folder = isEpic ? 'legendary-gl/legendary' : 'SteamRE/DepotDownloader';
  const tag = isEpic ? EPIC_VER : STEAM_VER;
  const origin = 'https://github.com/' + folder + '/releases/download/' + tag + '/' + file;
  const tmp = path.join(toolsDir(), file + '.part');
  let lastErr = null;
  for (const mirror of MIRRORS) {
    try {
      const url = mirror(origin);
      await fetchUrl(url, tmp, p => {
        if (onProgress) onProgress('downloading-tool', '正在准备下载引擎…', p);
      }, 25000);
      const gotSize = fs.statSync(tmp).size;
      if (isEpic) {
        const head = Buffer.alloc(2);
        const fd = fs.openSync(tmp, 'r');
        try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
        if (head.toString() !== 'MZ' || gotSize < 8 * 1024 * 1024) {
          throw new Error('下载引擎文件无效（大小 ' + gotSize + '，期望约 ' + expectSize + '）');
        }
      } else if (expectSize && gotSize < expectSize * 0.8) {
        throw new Error('下载引擎不完整（大小 ' + gotSize + '，期望约 ' + expectSize + '）');
      }
      dlLog('tool fetched ' + (isEpic ? 'epic' : 'steam') + ' size=' + gotSize + ' via ' + mirror(origin).slice(0, 90));
      if (isEpic) {
        fs.mkdirSync(toolsDir(), { recursive: true });
        fs.renameSync(tmp, exe);
      } else {
        const zipPath = path.join(toolsDir(), STEAM_ZIP);
        try { fs.unlinkSync(zipPath); } catch (e) { /* ignore */ }
        fs.renameSync(tmp, zipPath);
        if (onProgress) onProgress('unpacking-tool', '正在解压下载引擎…', null);
        await unzipWin(zipPath, path.dirname(exe));
        try { fs.unlinkSync(zipPath); } catch (e) { /* ignore */ }
      }
      if (!fs.existsSync(exe)) throw new Error('下载引擎未就绪');
      return exe;
    } catch (e) {
      lastErr = e;
      dlLog('tool fetch failed via ' + mirror(origin).slice(0, 90) + ' : ' + (e && e.message || e));
      try { fs.unlinkSync(tmp); } catch (x) { /* ignore */ }
    }
  }
  throw new Error('下载引擎准备失败：' + (lastErr && lastErr.message || '网络不可用'));
}

// ---------------------------------------------------------------- 公共工具
const active = { epic: null, steam: null };
function cancel(platform) {
  const p = active[platform];
  if (p && p.child && !p.child.killed) {
    p.canceled = true;
    try { p.child.kill(); } catch (e) { /* ignore */ }
    return true;
  }
  return false;
}
function submitGuard(code) {
  const p = active.steam;
  if (p && p.guardWait) {
    p.guardWait(String(code || '').trim());
    p.guardWait = null;
    return true;
  }
  return false;
}
function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, '');
}
function findGameExe(dir, name) {
  if (!dir || !fs.existsSync(dir)) return '';
  const candidates = [];
  const walk = (d, depth) => {
    if (depth > 4 || candidates.length > 400) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const en of entries) {
      const full = path.join(d, en.name);
      if (en.isDirectory()) {
        if (/^(redistributable|_CommonRedist|directx|vcredist|redist|Bonus|Extras|DLC)$/i.test(en.name)) continue;
        walk(full, depth + 1);
      } else if (/\.exe$/i.test(en.name) && !/^(unins|setup|redist|vcredist|dxsetup|directx|install|launcher|crash|report|updater|eac|easyanticheat|bink|dotnet)/i.test(en.name)) {
        let score = 0;
        const base = en.name.toLowerCase();
        const key = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (key && base.includes(key.slice(0, 8))) score += 10;
        if (/launcher|game|client|win64|win32|x64/i.test(base)) score += 3;
        if (d === dir) score += 4;
        candidates.push({ full, score, size: (() => { try { return fs.statSync(full).size; } catch (e) { return 0; } })() });
      }
    }
  };
  walk(dir, 0);
  candidates.sort((a, b) => (b.score - a.score) || (b.size - a.size));
  return candidates.length ? candidates[0].full : '';
}
function scanInstallDirs(baseDir, name, preferred) {
  if (preferred && fs.existsSync(preferred)) {
    const hit = findGameExe(preferred, name);
    if (hit) return { installDir: preferred, exePath: hit };
  }
  if (!baseDir || !fs.existsSync(baseDir)) return null;
  let entries = [];
  try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch (e) { return null; }
  const dirs = entries.filter(e => e.isDirectory()).map(e => path.join(baseDir, e.name));
  const key = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
  dirs.sort((a, b) => (Number(!!(key && path.basename(b).toLowerCase().replace(/[^a-z0-9]/g, '').includes(key))) -
    Number(!!(key && path.basename(a).toLowerCase().replace(/[^a-z0-9]/g, '').includes(key)))) ||
    fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const d of dirs) {
    const exe = findGameExe(d, name);
    if (exe) return { installDir: d, exePath: exe };
  }
  return null;
}

// ---------------------------------------------------------------- Epic 下载
function writeEpicAuth(token) {
  if (!token || !token.accessToken) throw new Error('Epic 登录凭据无效，请重新登录 Epic 账号');
  const dir = epicCfgDir();
  fs.mkdirSync(dir, { recursive: true });
  const exp = Date.now() + 2 * 3600 * 1000;
  const data = {
    access_token: token.accessToken,
    expires_at: new Date(token.expiresAt || exp).toISOString(),
    refresh_token: token.refreshToken || '',
    account_id: token.accountId || '',
    client_id: '34a02cf8f4414e29b15921876da36f9a',
    client_secret: 'daafbccc737745039dffe53d94fc76cf',
    device_id: 'nebulax-ui'
  };
  fs.writeFileSync(path.join(dir, 'user.json'), JSON.stringify(data, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'config.ini'), '[Legendary]\ndisable_update_check = true\n', 'utf8');
}

async function startEpicDownload(opt) {
  const exe = await ensureTool('epic', opt.onProgress);
  writeEpicAuth(opt.token);
  const baseDir = opt.baseDir;
  fs.mkdirSync(baseDir, { recursive: true });
  dlLog('Epic download start appName=' + opt.appName + ' baseDir=' + baseDir + ' tokenLen=' + (opt.token && opt.token.accessToken || '').length);
  const args = ['install', opt.appName, '--base-path', baseDir, '--yes'];
  const ctx = { child: null, canceled: false };
  active.epic = ctx;
  const env = Object.assign({}, process.env, {
    LEGENDARY_CONFIG_PATH: epicCfgDir(), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1'
  });
  let progress = 0, speed = '', eta = '', downloaded = '';
  let phase = 'analyzing';
  const child = spawn(exe, args, { cwd: toolsDir(), env, windowsHide: true });
  ctx.child = child;
  let stderrTail = '';
  const onChunk = (chunk, isErr) => {
    const text = stripAnsi(chunk.toString());
    if (isErr) {
      stderrTail = (stderrTail + text).slice(-2000);
      if (/Traceback|Exception|Error:/i.test(text)) return;
    }
    for (const ln of text.split(/\r\n|\n|\r/)) {
      const s = ln.trim();
      if (!s) continue;
      let m = s.match(/=\s*Progress:\s*([\d.]+)%\s*\((\d+)\/(\d+)\)(?:,\s*ETA:\s*(\d{2}:\d{2}:\d{2}))?/);
      if (m) {
        progress = Number(m[1]);
        if (m[4]) eta = m[4];
        phase = 'downloading';
      }
      m = s.match(/-\s*Downloaded:\s*([\d.]+)\s*MiB/);
      if (m) downloaded = m[1] + ' MiB';
      m = s.match(/\+\s*Download\s*-\s*([\d.]+)\s*MiB\/s/);
      if (m) speed = m[1] + ' MiB/s';
      if (/Starting download workers|Downloads are resumable/i.test(s)) phase = 'downloading';
      if (/Waiting for installation to finish|Verifying|All done/i.test(s)) phase = 'verifying';
      if (isErr && /^(\[|INFO|WARNING|ERROR)/i.test(s) && progress === 0) {
        if (/Download size|Install size|Analysis/i.test(s)) phase = 'analyzing';
      }
      if (opt.onProgress) opt.onProgress(phase, s, { progress, speed, eta, downloaded });
    }
  };
  child.stdout.on('data', d => onChunk(d, false));
  child.stderr.on('data', d => onChunk(d, true));
  const res = await new Promise((resolve, reject) => {
    child.on('error', e => reject(new Error('无法启动 Epic 下载引擎：' + e.message)));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  active.epic = null;
  if (ctx.canceled) return { canceled: true };
  if (res.code !== 0) {
    const errLine = stderrTail.split(/\r?\n/).reverse().find(l => /Error|Exception|failed|denied|not available/i.test(l)) || '';
    const msg = errLine.slice(0, 200) || ('下载引擎退出码 ' + res.code);
    dlLog('Epic download failed code=' + res.code + ' signal=' + signal + ' : ' + msg + ' | tail=' + stderrTail.slice(-600));
    throw new Error(msg);
  }
  let preferred = path.join(baseDir, opt.appName);
  try {
    const instFile = path.join(epicCfgDir(), 'installed.json');
    const inst = JSON.parse(fs.readFileSync(instFile, 'utf8'));
    if (inst && inst[opt.appName] && inst[opt.appName].install_path) preferred = inst[opt.appName].install_path;
  } catch (e) { /* ignore */ }
  const found = scanInstallDirs(baseDir, opt.name, preferred);
  return { installDir: found ? found.installDir : baseDir, exePath: found ? found.exePath : '' };
}

// ---------------------------------------------------------------- Steam 下载
function steamGuardWait(ctx, onNeedGuard) {
  return new Promise((resolve) => {
    if (!onNeedGuard) return resolve('');
    ctx.guardWait = resolve;
    try { onNeedGuard(); } catch (e) { ctx.guardWait = null; resolve(''); }
  });
}

async function startSteamDownload(opt) {
  const exe = await ensureTool('steam', opt.onProgress);
  const baseDir = opt.baseDir;
  fs.mkdirSync(baseDir, { recursive: true });
  const args = ['-app', String(opt.appId), '-dir', baseDir, '-os', 'windows', '-language', opt.language || 'english'];
  if (opt.username) {
    args.push('-username', opt.username);
    if (opt.password) args.push('-password', opt.password);
    args.push('-remember-password');
  }
  const ctx = { child: null, canceled: false, guardWait: null };
  active.steam = ctx;
  let progress = 0, speed = '', eta = '', downloaded = '', phase = 'connecting';
  const tail = [];
  const emit = (step) => { if (opt.onProgress) opt.onProgress(phase, step, { progress, speed, eta, downloaded }); };
  const child = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  ctx.child = child;
  let guardAsked = false;
  const onChunk = (chunk) => {
    const text = stripAnsi(chunk.toString());
    for (const ln of text.split(/\r\n|\n|\r/)) {
      const s = ln.trim();
      if (!s) continue;
      tail.push(s);
      if (tail.length > 40) tail.shift();
      let m = s.match(/^\s*([\d.]+)%\s+(.+)$/);
      if (m) {
        progress = Number(m[1]);
        phase = 'downloading';
        downloaded = m[2].slice(0, 80);
      }
      m = s.match(/Depot\s+(\d+)\s+-\s+Downloaded\s+(\d+)\s+bytes/);
      if (m) downloaded = (Number(m[2]) / 1024 / 1024).toFixed(1) + ' MiB';
      if (/Steam Guard|authenticator code|Enter the code|2-factor|two-factor|guard code/i.test(s) && !guardAsked) {
        guardAsked = true;
        phase = 'guard';
        emit('需要 Steam Guard 验证码');
        if (opt.guardCode) { try { child.stdin.write(opt.guardCode + '\n'); } catch (e) { /* ignore */ } }
        else steamGuardWait(ctx, opt.onNeedGuard).then(code => {
          if (code) { try { child.stdin.write(code + '\n'); } catch (e) { /* ignore */ } }
        });
      }
      if (/Downloading|Connected to Steam|Logged in|Download started/i.test(s) && phase === 'connecting') {
        phase = 'downloading';
      }
      emit(s);
    }
  };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  const res = await new Promise((resolve, reject) => {
    child.on('error', e => reject(e));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  active.steam = null;
  if (ctx.canceled) return { canceled: true };
  if (res.code !== 0) {
    const errLine = tail.slice().reverse().find(l => /error|exception|failed|invalid|denied|guard|offline|subscription|license|timeout|refused/i.test(l)) || tail.slice(-1)[0] || '';
    const reason = errLine.slice(0, 180);
    dlLog('Steam download failed code=' + res.code + ' : ' + reason + ' | tail=' + tail.slice(-8).join(' | ').slice(-500));
    throw new Error('Steam 下载失败（退出码 ' + res.code + '）' + (reason ? '：' + reason : '，请检查账号权限或 Steam Guard 验证码'));
  }
  const found = scanInstallDirs(baseDir, opt.name);
  return { installDir: found ? found.installDir : baseDir, exePath: found ? found.exePath : '' };
}

module.exports = {
  toolsDir, toolStatus, ensureTool,
  startEpicDownload, startSteamDownload,
  cancel, submitGuard, findGameExe
};
