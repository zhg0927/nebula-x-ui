const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

// 增量更新模块：从 Gitee raw 拉取 manifest，比对本地文件哈希，仅下载差异文件，
// 下载完成后写好替换脚本，重启 APP 时在进程退出后由脚本替换文件再拉起 APP。
const APP_FILES = [
  'main.js', 'preload.js', 'package.json',
  'lib/store.js', 'lib/media.js', 'lib/launcher.js', 'lib/autostart.js', 'lib/updater.js', 'lib/scan-platforms.js',
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/pad-art.js',
  'src/assets/logo.png', 'src/assets/intro.mp4',
  'scripts/restore-shell.ps1', 'scripts/restore-shell.vbs'
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function appRoot() {
  // app.getAppPath(): 打包后指向 resources/app，开发时指向项目根
  try { return require('electron').app.getAppPath(); }
  catch (e) { return path.join(__dirname, '..'); }
}

function dataDir() {
  try { return require('electron').app.getPath('userData'); }
  catch (e) { return path.join(process.env.APPDATA || process.cwd(), 'nebulax-ui'); }
}

function pendingDir() { return path.join(dataDir(), 'pending-update'); }

function normalizeUrl(base) {
  let u = (base || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  // 支持传仓库主页或 raw 目录
  return u;
}

function rawFileUrl(base, relPath) {
  // base 形如 https://gitee.com/<user>/<repo>/raw/<branch>
  return normalizeUrl(base) + '/' + relPath.split(path.sep).join('/').replace(/^\/+/, '');
}

// Gitee raw 偶发 451（限流）/ 5xx，做几次退避重试，避免更新检查随机失败。
async function fetchWithRetry(url, asBuffer, timeoutMs, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'NebulaX-UI-Updater' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return asBuffer ? Buffer.from(await res.arrayBuffer()) : await res.text();
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, 500 * (i + 1)));
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}

async function fetchText(url, timeoutMs = 20000) {
  return fetchWithRetry(url, false, timeoutMs);
}

async function fetchBuffer(url, timeoutMs = 60000) {
  return fetchWithRetry(url, true, timeoutMs);
}

// Gitee raw 的 manifest.json 在 push 后可能被 CDN 缓存旧版本，导致误判更新。
// 优先走 Gitee 开放 API 读取仓库真实内容（base64），失败再回退 raw。
function giteeApiManifestUrl(base) {
  const m = /^https?:\/\/gitee\.com\/([^/]+)\/([^/]+)\/raw\/([^/]+)$/i.exec(base);
  if (!m) return '';
  return `https://gitee.com/api/v5/repos/${m[1]}/${m[2]}/contents/manifest.json?ref=${m[3]}`;
}

async function fetchManifest(base) {
  const apiUrl = giteeApiManifestUrl(base);
  if (apiUrl) {
    try {
      const txt = await fetchText(apiUrl);
      const j = JSON.parse(txt);
      if (j && j.content) return Buffer.from(j.content, 'base64').toString('utf8');
    } catch (e) { /* 回退 raw */ }
  }
  return fetchText(rawFileUrl(base, 'manifest.json'));
}

// 检查更新：返回 { ok, currentVersion, remoteVersion, hasUpdate, changes, error }
async function checkForUpdate(baseUrl, currentVersion) {
  const base = normalizeUrl(baseUrl);
  if (!base) return { ok: false, error: '未配置更新源地址' };
  let manifest;
  try {
    const txt = await fetchManifest(base);
    manifest = JSON.parse(txt);
  } catch (e) {
    return { ok: false, error: '获取更新清单失败：' + e.message };
  }
  if (!manifest || !manifest.files) return { ok: false, error: '更新清单格式错误' };

  const remoteVersion = manifest.version || '';
  const root = appRoot();
  const changes = [];
  for (const [rel, meta] of Object.entries(manifest.files)) {
    const localPath = path.join(root, rel);
    let localHash = '';
    try {
      if (fs.existsSync(localPath)) localHash = sha256(fs.readFileSync(localPath));
    } catch (e) { localHash = ''; }
    if (localHash !== meta.sha256) {
      changes.push({ path: rel, sha256: meta.sha256, size: meta.size || 0, missing: !localHash });
    }
  }
  const changedVersion = currentVersion && remoteVersion && currentVersion !== remoteVersion;
  return {
    ok: true,
    currentVersion: currentVersion || '',
    remoteVersion,
    hasUpdate: changes.length > 0,
    versionChanged: !!changedVersion,
    changes,
    manifest
  };
}

// 下载差异文件到 pending 目录，返回 { ok, downloaded, error }
async function downloadUpdate(baseUrl, changes, onProgress) {
  const base = normalizeUrl(baseUrl);
  if (!base) return { ok: false, error: '未配置更新源地址' };
  const dir = pendingDir();
  fs.mkdirSync(dir, { recursive: true });
  const downloaded = [];
  for (let i = 0; i < changes.length; i++) {
    const item = changes[i];
    if (onProgress) onProgress(i + 1, changes.length, item.path);
    try {
      const buf = await fetchBuffer(rawFileUrl(base, item.path));
      const hash = sha256(buf);
      if (item.sha256 && hash !== item.sha256) {
        return { ok: false, error: '文件校验失败：' + item.path, downloaded };
      }
      const dest = path.join(dir, item.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      downloaded.push(item.path);
    } catch (e) {
      return { ok: false, error: '下载失败 ' + item.path + '：' + e.message, downloaded };
    }
  }
  return { ok: true, downloaded };
}

// 生成按清单逐文件复制的 VBS（避免 robocopy 把 pending 内辅助文件也复制过去）
// 等待 APP 退出 → 复制 pending 中的差异文件覆盖 → 写完成标记 → 重启 APP。
function writeApplyScriptByList(exePath, appRootPath, files, version) {
  const dir = pendingDir();
  const vbsPath = path.join(dir, 'apply-update.vbs');
  const marker = path.join(dir, 'applied.marker');
  const logPath = path.join(dir, 'apply.log');
  const pid = process.pid;
  const q = (s) => String(s).replace(/"/g, '""');

  const lines = [
    'On Error Resume Next',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set shell = CreateObject("WScript.Shell")',
    'logFile = "' + q(logPath) + '"',
    'Set log = fso.OpenTextFile(logFile, 8, True)',
    'log.WriteLine "[" & Now & "] apply start, wait pid ' + pid + '"',
    '',
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    'Do',
    '  Set procs = wmi.ExecQuery("Select * from Win32_Process Where ProcessId = ' + pid + '")',
    '  If procs.Count = 0 Then Exit Do',
    '  WScript.Sleep 300',
    'Loop',
    'log.WriteLine "[" & Now & "] app exited"',
    '',
    'pending = "' + q(dir) + '"',
    'appRoot = "' + q(appRootPath) + '"'
  ];
  for (const rel of files) {
    const srcRel = path.join(dir, rel);
    const dstRel = path.join(appRootPath, rel);
    const dstParent = path.dirname(dstRel);
    lines.push('If fso.FileExists("' + q(srcRel) + '") Then');
    lines.push('  If Not fso.FolderExists("' + q(dstParent) + '") Then shell.Run "cmd /c mkdir """ & "' + q(dstParent) + '" & """", 0, True');
    lines.push('  fso.CopyFile "' + q(srcRel) + '", "' + q(dstRel) + '", True');
    lines.push('  log.WriteLine "copied ' + q(rel) + '"');
    lines.push('End If');
  }
  lines.push('');
  lines.push('Set mark = fso.CreateTextFile("' + q(marker) + '", True)');
  lines.push('mark.WriteLine "' + q(version || 'updated') + '"');
  lines.push('mark.Close');
  lines.push('log.WriteLine "[" & Now & "] restart exe"');
  lines.push('shell.Run """" & "' + q(exePath) + '" & """", 0, False');
  lines.push('log.WriteLine "[" & Now & "] done"');
  lines.push('log.Close');
  lines.push('WScript.Quit 0');
  fs.writeFileSync(vbsPath, lines.join('\r\n'), 'utf8');
  return { vbsPath, marker, logPath };
}

function launchApply(vbsPath) {
  return new Promise((resolve) => {
    execFile('wscript.exe', [vbsPath], { windowsHide: true, shell: false }, (err) => {
      resolve({ ok: !err, error: err ? err.message : null });
    });
  });
}

// 读取上次更新完成标记
function readAppliedMarker() {
  try {
    const m = path.join(pendingDir(), 'applied.marker');
    if (!fs.existsSync(m)) return null;
    const v = fs.readFileSync(m, 'utf8').trim();
    return v || null;
  } catch (e) { return null; }
}

function clearPending() {
  const dir = pendingDir();
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); }
  catch (e) { /* ignore */ }
}

module.exports = {
  APP_FILES, sha256, appRoot, dataDir, pendingDir,
  normalizeUrl, rawFileUrl, checkForUpdate, downloadUpdate,
  writeApplyScriptByList, launchApply, readAppliedMarker, clearPending
};
