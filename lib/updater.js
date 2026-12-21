const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

// 在线更新模块：从所选渠道（GitHub / Gitee）拉取 manifest，比对本地文件哈希，仅下载差异文件；
// 同时对比完整包版本，若客户端本体（Electron 运行时等）有更新，则下载 Release 完整 zip 覆盖安装。
// 下载完成后写好替换脚本，重启 APP 时在进程退出后由脚本替换文件再拉起 APP。
//
// 双渠道：增量文件（小文件）按用户所选渠道走 raw；完整客户端包（约 150MB）Gitee 放不下，
// 始终固定从 GitHub Release 下载（见 manifest.json 的 pkg.url，两仓库清单内容一致）。
const CHANNELS = {
  github: {
    label: 'GitHub',
    url: 'https://raw.githubusercontent.com/zhg0927/nebula-x-ui/master',
    note: '默认渠道，完整包也在此'
  },
  gitee: {
    label: 'Gitee',
    url: 'https://gitee.com/zhang_darkmoon/nebula-x-ui/raw/master',
    note: '国内访问快；完整包仍从 GitHub 下载'
  }
};
const DEFAULT_CHANNEL = 'github';

function channelBase(name) {
  const c = CHANNELS[name] ? name : DEFAULT_CHANNEL;
  return CHANNELS[c].url;
}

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
  // base 形如 https://raw.githubusercontent.com/<user>/<repo>/<branch> 或
  //           https://gitee.com/<user>/<repo>/raw/<branch>
  return normalizeUrl(base) + '/' + relPath.split(path.sep).join('/').replace(/^\/+/, '');
}

// platformRoot(): 客户端本体所在目录（便携版 win-unpacked 根）。
// 打包后 appRoot 指向 resources/app，其上一级 resources 的上级即程序根。
function platformRoot() {
  const root = appRoot();
  try {
    // 打包后：<root>/resources/app  → 程序根是 <root>
    if (path.basename(root) === 'app' && path.basename(path.dirname(root)) === 'resources') {
      return path.dirname(path.dirname(root));
    }
  } catch (e) { /* ignore */ }
  return root;
}

// 本地客户端包版本：便携版根目录下的 client-version.json
function localClientVersion() {
  try {
    const f = path.join(platformRoot(), 'client-version.json');
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return j.version || '';
    }
  } catch (e) { /* ignore */ }
  return '';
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

// 下载单个应用文件：raw 失败时，GitHub 仓库自动走 jsDelivr CDN 兜底
async function fetchFileWithFallback(base, relPath) {
  try {
    return await fetchBuffer(rawFileUrl(base, relPath));
  } catch (e) {
    const m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(base);
    if (m) {
      const rel = relPath.split(path.sep).join('/').replace(/^\/+/, '');
      return await fetchBuffer(`https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${rel}`);
    }
    throw e;
  }
}

// raw 的 manifest.json 在 push 后可能被 CDN 缓存旧版本，导致误判更新。
// 优先走平台开放 API 读取仓库真实内容（base64），失败再回退 raw。
// 支持 GitHub raw 与 Gitee raw（兼容用户已保存的旧地址）。
function apiManifestUrl(base) {
  // GitHub: https://raw.githubusercontent.com/<user>/<repo>/<branch>
  let m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(base);
  if (m) return `https://api.github.com/repos/${m[1]}/${m[2]}/contents/manifest.json?ref=${m[3]}`;
  // Gitee: https://gitee.com/<user>/<repo>/raw/<branch>
  m = /^https?:\/\/gitee\.com\/([^/]+)\/([^/]+)\/raw\/([^/]+)$/i.exec(base);
  if (m) return `https://gitee.com/api/v5/repos/${m[1]}/${m[2]}/contents/manifest.json?ref=${m[3]}`;
  return '';
}

async function fetchManifest(base) {
  const errors = [];
  const apiUrl = apiManifestUrl(base);
  if (apiUrl) {
    try {
      const txt = await fetchText(apiUrl);
      const j = JSON.parse(txt);
      if (j && j.content) return Buffer.from(j.content, 'base64').toString('utf8');
      errors.push('API 返回内容为空');
    } catch (e) { errors.push('API: ' + e.message); }
  }
  // 回退 1：raw 直链（GitHub / Gitee 均支持）
  try {
    return await fetchText(rawFileUrl(base, 'manifest.json'));
  } catch (e) { errors.push('raw: ' + e.message); }
  // 回退 2：GitHub 仓库走 jsDelivr CDN，绕开 GitHub API 限流与直连问题
  const m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(base);
  if (m) {
    const cdn = `https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/manifest.json`;
    try {
      return await fetchText(cdn);
    } catch (e) { errors.push('CDN: ' + e.message); }
  }
  throw new Error(errors.join(' | ') || '未知错误');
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

  // 完整包（客户端本体）更新：对比本地 client-version.json 与清单 pkg.version
  const localClientVer = localClientVersion();
  const pkg = manifest.pkg || null;
  let clientUpdate = null;
  if (pkg && pkg.version && pkg.url) {
    const verChanged = localClientVer !== pkg.version;
    // 版本不同 或 本地无版本标记（老版本客户端），都认为需要完整包更新
    if (verChanged) {
      clientUpdate = {
        version: pkg.version,
        localVersion: localClientVer,
        url: pkg.url,
        sha256: pkg.sha256 || '',
        size: pkg.size || 0,
        note: pkg.note || ''
      };
    }
  }

  return {
    ok: true,
    currentVersion: currentVersion || '',
    remoteVersion,
    hasUpdate: changes.length > 0 || !!clientUpdate,
    versionChanged: !!changedVersion,
    changes,
    clientUpdate,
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
      const buf = await fetchFileWithFallback(base, item.path);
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

// 下载完整客户端包（zip）到 pending 目录，校验 SHA256。
// 返回 { ok, zipPath, sha256, size, error }
async function downloadPackage(clientUpdate, onProgress) {
  const dir = pendingDir();
  fs.mkdirSync(dir, { recursive: true });
  const zipPath = path.join(dir, 'client-package.zip');
  const url = clientUpdate && clientUpdate.url;
  if (!url) return { ok: false, error: '完整包下载地址缺失' };
  try {
    const ctl = new AbortController();
    // 完整包约 150MB，给 10 分钟超时
    const timer = setTimeout(() => ctl.abort(), 600000);
    try {
      const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'NebulaX-UI-Updater' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length') || 0);
      const chunks = [];
      let received = 0;
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
          received += value.length;
          if (onProgress) onProgress(received, total);
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        chunks.push(buf);
        received = buf.length;
        if (onProgress) onProgress(received, total);
      }
      const buf = Buffer.concat(chunks);
      const hash = sha256(buf);
      if (clientUpdate.sha256 && hash !== clientUpdate.sha256) {
        return { ok: false, error: '完整包校验失败（期望 ' + clientUpdate.sha256.slice(0, 12) + '，实际 ' + hash.slice(0, 12) + '）' };
      }
      fs.writeFileSync(zipPath, buf);
      return { ok: true, zipPath, sha256: hash, size: buf.length };
    } finally { clearTimeout(timer); }
  } catch (e) {
    return { ok: false, error: '完整包下载失败：' + e.message };
  }
}

// 生成完整包更新脚本：等 APP 退出 → 解压 zip 到临时目录 → 用新程序文件覆盖旧目录 → 写标记 → 重启。
// 使用 PowerShell Expand-Archive 解压（Windows 自带），robocopy 覆盖目录并清理多余文件。
function writeFullUpdateScript(exePath, platformRootPath, zipPath, version) {
  const dir = pendingDir();
  const vbsPath = path.join(dir, 'apply-full-update.vbs');
  const marker = path.join(dir, 'applied.marker');
  const logPath = path.join(dir, 'apply-full.log');
  const pid = process.pid;
  const q = (s) => String(s).replace(/"/g, '""');
  const unpackDir = path.join(dir, 'unpacked');

  const lines = [
    'On Error Resume Next',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set shell = CreateObject("WScript.Shell")',
    'logFile = "' + q(logPath) + '"',
    'Set log = fso.OpenTextFile(logFile, 8, True)',
    'log.WriteLine "[" & Now & "] full update start, wait pid ' + pid + '"',
    '',
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    'Do',
    '  Set procs = wmi.ExecQuery("Select * from Win32_Process Where ProcessId = ' + pid + '")',
    '  If procs.Count = 0 Then Exit Do',
    '  WScript.Sleep 300',
    'Loop',
    'log.WriteLine "[" & Now & "] app exited"',
    '',
    'zipPath = "' + q(zipPath) + '"',
    'unpackDir = "' + q(unpackDir) + '"',
    'targetDir = "' + q(platformRootPath) + '"',
    '',
    'If fso.FolderExists(unpackDir) Then fso.DeleteFolder unpackDir, True',
    'fso.CreateFolder unpackDir',
    'log.WriteLine "[" & Now & "] expanding zip"',
    'cmd = "powershell -NoProfile -Command \\"Expand-Archive -LiteralPath \'" & zipPath & "\' -DestinationPath \'" & unpackDir & "\' -Force\\""',
    'shell.Run cmd, 0, True',
    'log.WriteLine "[" & Now & "] expand done, err=" & Err.Number',
    'Err.Clear',
    '',
    'Set srcFolder = fso.GetFolder(unpackDir)',
    'srcRoot = ""',
    'For Each f In srcFolder.SubFolders',
    '  If LCase(f.Name) = "win-unpacked" Then srcRoot = f.Path',
    'Next',
    'If fso.FileExists(unpackDir & "\\NebulaX UI.exe") Then srcRoot = unpackDir',
    'log.WriteLine "[" & Now & "] srcRoot=" & srcRoot',
    '',
    'If srcRoot <> "" Then',
    '  robocmd = "robocopy \\"" & srcRoot & "\\" \\"" & targetDir & "\\" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP"',
    '  shell.Run robocmd, 0, True',
    '  log.WriteLine "[" & Now & "] robocopy done, err=" & Err.Number',
    '  Err.Clear',
    'End If',
    '',
    'Set mark = fso.CreateTextFile("' + q(marker) + '", True)',
    'mark.WriteLine "' + q(version || 'updated') + '"',
    'mark.Close',
    'log.WriteLine "[" & Now & "] restart exe"',
    'shell.Run """" & "' + q(exePath) + '" & """", 0, False',
    'log.WriteLine "[" & Now & "] done"',
    'log.Close',
    'WScript.Quit 0'
  ];
  fs.writeFileSync(vbsPath, lines.join('\r\n'), 'utf8');
  return { vbsPath, marker, logPath };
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
  APP_FILES, CHANNELS, DEFAULT_CHANNEL, channelBase, sha256, appRoot, dataDir, pendingDir,
  platformRoot, localClientVersion,
  normalizeUrl, rawFileUrl, checkForUpdate, downloadUpdate, downloadPackage,
  writeApplyScriptByList, writeFullUpdateScript, launchApply, readAppliedMarker, clearPending
};
