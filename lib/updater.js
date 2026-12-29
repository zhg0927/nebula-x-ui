const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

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
    note: '完整包下载源'
  },
  gitee: {
    label: 'Gitee',
    url: 'https://gitee.com/zhang_darkmoon/nebula-x-ui/raw/master',
    note: '默认渠道，国内访问快；完整包仍从 GitHub 下载'
  }
};
const DEFAULT_CHANNEL = 'gitee';

function channelBase(name) {
  const c = CHANNELS[name] ? name : DEFAULT_CHANNEL;
  return CHANNELS[c].url;
}

const APP_FILES = [
  'main.js', 'preload.js',
  'lib/store.js', 'lib/media.js', 'lib/launcher.js', 'lib/autostart.js', 'lib/systemtime.js', 'lib/systempanel.js', 'lib/updater.js', 'lib/scan-platforms.js', 'lib/retroarch.js',
  'tools/7zr.exe', 'tools/chinese-fallback-font.ttf', 'tools/bitmap10x10_chn.bin',
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/pad-art.js',
  'src/assets/logo.png', 'src/assets/intro.mp4'
];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function appRoot() {
  // app.getAppPath(): 打包后指向 resources/app，开发时指向项目根
  try { return require('electron').app.getAppPath(); }
  catch (e) { return path.join(__dirname, '..'); }
}

// 探测应用目录是否可写（Program Files 等受保护目录会返回 false）
function isWritableDir(dir) {
  try {
    const probe = path.join(dir, '.nebulax-write-test-' + process.pid);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (e) { return false; }
}

function isPermissionError(err) {
  const code = err && err.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EROFS' || /permission|denied|拒绝访问/i.test(String(err && err.message));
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
    writable: isWritableDir(root),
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
  // 记录本次要应用的文件清单，供启动自恢复使用（避免误复制 pending 内的辅助文件）
  try {
    fs.writeFileSync(path.join(dir, 'apply-plan.json'), JSON.stringify({ files: downloaded }, null, 2), 'utf8');
  } catch (e) {}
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
// 用纯 PowerShell 脚本实现（Windows 自带，支持中文路径）；PS1 以 UTF-8 BOM 写入，
// 避免 Windows PowerShell 5.1 按 GBK 解析导致中文路径乱码。
// 注意：之前用 VBS 拼 PowerShell/robocopy 命令行，反斜杠转义引号（\"）在 VBScript 里非法，
// 会导致脚本编译失败、升级不生效；改用 PS1 后不再有该问题。
function writeFullUpdateScript(exePath, platformRootPath, zipPath, version) {
  const dir = pendingDir();
  const ps1Path = path.join(dir, 'apply-full.ps1');
  const marker = path.join(dir, 'applied.marker');
  const logPath = path.join(dir, 'apply-full.log');
  const pid = process.pid;
  const unpackDir = path.join(dir, 'unpacked');
  // PowerShell 单引号字符串内用两个单引号表示一个单引号
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

  const lines = [
    '$ErrorActionPreference = "Stop"',
    'function Write-Log($msg) { Add-Content -LiteralPath ' + q(logPath) + ' -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) }',
    'Write-Log "=== full update start pid=' + pid + ' ==="',
    '',
    'try {',
    '  $deadline = (Get-Date).AddSeconds(30)',
    '  do {',
    '    $proc = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue',
    '    if (-not $proc) { break }',
    '    Start-Sleep -Milliseconds 300',
    '  } while ((Get-Date) -lt $deadline)',
    '  Write-Log ("app exited, still running=" + [bool]$proc)',
    '  Start-Sleep -Seconds 3',
    '',
    '  $zip = ' + q(zipPath),
    '  $unpack = ' + q(unpackDir),
    '  $target = ' + q(platformRootPath),
    '',
    '  if (Test-Path -LiteralPath $unpack) { Remove-Item -LiteralPath $unpack -Recurse -Force }',
    '  New-Item -ItemType Directory -Path $unpack -Force | Out-Null',
    '  Write-Log "expanding zip"',
    '  Expand-Archive -LiteralPath $zip -DestinationPath $unpack -Force',
    '  Write-Log "expand done"',
    '',
    '  $srcRoot = Join-Path $unpack "win-unpacked"',
    '  if (-not (Test-Path -LiteralPath (Join-Path $srcRoot "NebulaX UI.exe"))) { $srcRoot = $unpack }',
    '  Write-Log ("srcRoot=" + $srcRoot)',
    '',
    '  $fail = 0',
    '  if (Test-Path -LiteralPath (Join-Path $srcRoot "NebulaX UI.exe")) {',
    '    & robocopy $srcRoot $target /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP',
    '    $rc = $LASTEXITCODE',
    '    Write-Log ("robocopy exit=" + $rc)',
    '    if ($rc -ge 8) { $fail++ }',
    '    if (-not (Test-Path -LiteralPath (Join-Path $target "NebulaX UI.exe"))) { $fail++ }',
    '  } else {',
    '    $fail++',
    '  }',
    '',
    '  $mark = ' + q(marker),
    '  if ($fail -eq 0) {',
    '    Set-Content -LiteralPath $mark -Value ' + q(version || 'updated') + ' -Encoding ASCII',
    '    Write-Log "full update OK"',
    '  } else {',
    '    Set-Content -LiteralPath $mark -Value "FAILED:$fail" -Encoding ASCII',
    '    Write-Log ("full update FAILED count=" + $fail)',
    '  }',
    '',
    '  Write-Log "restart exe"',
    // 重启单独 try/catch：即便重启失败（exe 短暂占用等），更新文件已落地，不能把成功标记改成 FAILED
    '  try { Start-Process -FilePath ' + q(exePath) + ' } catch { Write-Log ("restart failed: " + $_.Exception.Message) }',
    '  Write-Log "=== done ==="',
    '} catch {',
    '  Write-Log ("ERROR: " + $_.Exception.Message)',
    '  Set-Content -LiteralPath ' + q(marker) + ' -Value ("FAILED:exception") -Encoding ASCII',
    // 更新失败时也尝试重启，让用户能继续使用旧版本；重启失败不影响上面的 FAILED 标记
    '  try { Start-Process -FilePath ' + q(exePath) + ' } catch {}',
    '}'
  ];
  // Windows PowerShell 5.1 需要 UTF-8 BOM 才能正确读取含非 ASCII 的脚本
  fs.writeFileSync(ps1Path, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return { ps1Path, marker, logPath };
}

// 生成按清单逐文件复制的 VBS（避免 robocopy 把 pending 内辅助文件也复制过去）
// 等待 APP 进程彻底消失（含额外延迟，确保文件句柄与单实例锁释放）→ 逐文件复制并校验
// → 只有全部成功才写成功标记，否则写 FAILED 标记 → 用 cmd start 可靠重启 APP。
function writeApplyScriptByList(exePath, appRootPath, files, version) {
  const dir = pendingDir();
  const vbsPath = path.join(dir, 'apply-update.vbs');
  const marker = path.join(dir, 'applied.marker');
  const logPath = path.join(dir, 'apply.log');
  const pid = process.pid;
  const q = (s) => String(s).replace(/"/g, '""').replace(/[\r\n]/g, '');

  const lines = [
    'On Error Resume Next',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set shell = CreateObject("WScript.Shell")',
    'Set log = fso.OpenTextFile("' + q(logPath) + '", 8, True)',
    'log.WriteLine "[" & Now & "] === apply start pid=' + pid + ' ==="',
    '',
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
    'If Err.Number <> 0 Then log.WriteLine "WMI init err=" & Err.Number : Err.Clear',
    'deadline = DateAdd("s", 30, Now)',
    'Do While Now < deadline',
    '  Set procs = wmi.ExecQuery("Select ProcessId from Win32_Process Where ProcessId = ' + pid + '")',
    '  If procs.Count = 0 Then Exit Do',
    '  WScript.Sleep 300',
    'Loop',
    'log.WriteLine "[" & Now & "] app exited, procs=" & procs.Count',
    'WScript.Sleep 3000',
    '',
    'failCount = 0',
    'copiedCount = 0'
  ];
  for (const rel of files) {
    const srcRel = path.join(dir, rel);
    const dstRel = path.join(appRootPath, rel);
    const dstParent = path.dirname(dstRel);
    lines.push('On Error Resume Next');
    lines.push('If Not fso.FolderExists("' + q(dstParent) + '") Then fso.CreateFolder "' + q(dstParent) + '"');
    lines.push('Err.Clear');
    lines.push('fso.CopyFile "' + q(srcRel) + '", "' + q(dstRel) + '", True');
    lines.push('If Err.Number <> 0 Then');
    lines.push('  log.WriteLine "COPY FAIL ' + q(rel) + ' err=" & Err.Number & " " & Err.Description');
    lines.push('  failCount = failCount + 1');
    lines.push('  Err.Clear');
    lines.push('ElseIf Not fso.FileExists("' + q(dstRel) + '") Then');
    lines.push('  log.WriteLine "COPY MISSING ' + q(rel) + '"');
    lines.push('  failCount = failCount + 1');
    lines.push('Else');
    lines.push('  copiedCount = copiedCount + 1');
    lines.push('  log.WriteLine "COPIED ' + q(rel) + '"');
    lines.push('End If');
  }
  lines.push('');
  lines.push('Set mark = fso.CreateTextFile("' + q(marker) + '", True)');
  lines.push('If failCount = 0 Then');
  lines.push('  mark.WriteLine "' + q(version || 'updated') + '"');
  lines.push('  log.WriteLine "[" & Now & "] apply OK copied=" & copiedCount');
  lines.push('Else');
  lines.push('  mark.WriteLine "FAILED:" & failCount');
  lines.push('  log.WriteLine "[" & Now & "] apply FAILED count=" & failCount');
  lines.push('End If');
  lines.push('mark.Close');
  lines.push('');
  lines.push('log.WriteLine "[" & Now & "] restart exe"');
  lines.push('dq = Chr(34)');
  lines.push('shell.Run "cmd /c start " & dq & dq & " " & dq & "' + q(exePath) + '" & dq, 0, False');
  lines.push('log.WriteLine "[" & Now & "] === done ==="');
  lines.push('log.Close');
  lines.push('WScript.Quit 0');
  fs.writeFileSync(vbsPath, lines.join('\r\n'), 'utf8');
  return { vbsPath, marker, logPath };
}

function launchApply(vbsPath) {
  return new Promise((resolve) => {
    // 用 detached + stdio ignore 启动，wscript 完全脱离主进程；
    // 即使主进程立即退出，脚本仍独立运行到“复制 + 重启”完成。
    try {
      const child = spawn('wscript.exe', [vbsPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false
      });
      child.unref();
      resolve({ ok: true, error: null });
    } catch (e) {
      // 极端情况回退到 execFile
      execFile('wscript.exe', [vbsPath], { windowsHide: true, shell: false }, (err) => {
        resolve({ ok: !err, error: err ? err.message : null });
      });
    }
  });
}

// 完整包更新：用 PowerShell 执行 PS1（同样 detached 脱离主进程）。
// -ExecutionPolicy Bypass 避免执行策略拦截；-File 直接跑脚本文件，不经命令行拼接，中文路径安全。
function launchApplyPs1(ps1Path) {
  return new Promise((resolve) => {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path];
    try {
      const child = spawn('powershell.exe', args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false
      });
      child.unref();
      resolve({ ok: true, error: null });
    } catch (e) {
      execFile('powershell.exe', args, { windowsHide: true, shell: false }, (err) => {
        resolve({ ok: !err, error: err ? err.message : null });
      });
    }
  });
}

// 受保护安装目录（如 C:\Program Files）的 UAC 提权回退：
// 参数全部写入 elevated-config.json，彻底绕开命令行拼接（路径含空格/中文均安全）；
// 提权包装器沿用 autostart.js 已验证的 Start-Process -ArgumentList $argLine -Verb RunAs 模式，
// 取消 UAC 时写 elevated-result.json，主进程轮询确认提权成功后再退出，避免「提示后直接退出且未更新」。
function writeElevatedApplyScript(exePath, files, version) {
  const dir = pendingDir();
  const ps1Path = path.join(dir, 'apply-elevated.ps1');
  const elevatePs1 = path.join(dir, 'elevate-apply.ps1');
  const configPath = path.join(dir, 'elevated-config.json');
  const started = path.join(dir, 'elevated.started');
  const result = path.join(dir, 'elevated-result.json');
  const marker = path.join(dir, 'applied.marker');
  const logPath = path.join(dir, 'apply-elevated.log');
  const pairs = (files || []).map(rel => ({
    src: path.join(dir, rel),
    dst: path.join(appRoot(), rel)
  }));

  fs.writeFileSync(configPath, JSON.stringify({
    exePath: exePath || process.execPath,
    pid: process.pid,
    version: version || 'updated',
    pairs,
    marker,
    logPath,
    result,
    started
  }, null, 2), 'utf8');
  try { fs.unlinkSync(started); } catch (e) {}
  try { fs.unlinkSync(result); } catch (e) {}

  const APPLY_PS1 = `$ErrorActionPreference = "Continue"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Get-Content -Raw -LiteralPath (Join-Path $dir "elevated-config.json") -Encoding UTF8 | ConvertFrom-Json
function Write-Log($msg) { Add-Content -LiteralPath $cfg.logPath -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) -Encoding UTF8 }
function Write-Result($obj) { $obj | ConvertTo-Json -Compress -Depth 6 | Set-Content -LiteralPath $cfg.result -Encoding UTF8 -Force }
Write-Log "=== elevated apply start pid=$($cfg.pid) ==="
Set-Content -LiteralPath $cfg.started -Value "started" -Encoding ASCII -Force
try {
  $deadline = (Get-Date).AddSeconds(40)
  do {
    $proc = Get-Process -Id ([int]$cfg.pid) -ErrorAction SilentlyContinue
    if (-not $proc) { break }
    Start-Sleep -Milliseconds 300
  } while ((Get-Date) -lt $deadline)
  Start-Sleep -Seconds 1
  $fail = 0; $copied = 0
  foreach ($p in $cfg.pairs) {
    try {
      $parent = Split-Path -Parent $p.dst
      if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
      if (Test-Path -LiteralPath $p.dst) {
        try { (Get-Item -LiteralPath $p.dst).IsReadOnly = $false } catch {}
      }
      Copy-Item -LiteralPath $p.src -Destination $p.dst -Force -ErrorAction Stop
      $copied++
      Write-Log ("COPIED " + $p.dst)
    } catch {
      $fail++
      Write-Log ("FAIL " + $p.dst + " " + $_.Exception.Message)
    }
  }
  if ($fail -eq 0) { Set-Content -LiteralPath $cfg.marker -Value $cfg.version -Encoding ASCII -Force }
  else { Set-Content -LiteralPath $cfg.marker -Value ("FAILED:" + $fail) -Encoding ASCII -Force }
  Write-Result ([ordered]@{ ok = ($fail -eq 0); copied = $copied; fail = $fail; error = "" })
  Write-Log ("elevated apply done copied=" + $copied + " fail=" + $fail)
} catch {
  Write-Log ("ERROR " + $_.Exception.Message)
  Set-Content -LiteralPath $cfg.marker -Value "FAILED:exception" -Encoding ASCII -Force
  Write-Result ([ordered]@{ ok = $false; copied = 0; fail = -1; error = $_.Exception.Message })
}
try { Start-Process -FilePath $cfg.exePath } catch { Write-Log ("restart failed: " + $_.Exception.Message) }
Write-Log "=== done ==="
`;

  const ELEVATE_PS1 = `$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "apply-elevated.ps1"
$resultPath = Join-Path $dir "elevated-result.json"
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $ps1 + '"'
try {
  Start-Process -FilePath "powershell.exe" -ArgumentList $argLine -Verb RunAs -PassThru -Wait | Out-Null
} catch {
  $obj = [ordered]@{ ok = $false; copied = 0; fail = -1; error = ("UAC 已取消或提权失败：" + $_.Exception.Message) }
  $obj | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
  exit 1
}
`;

  // PS1 以 UTF-8 BOM 写入，保证 Windows PowerShell 5.1 正确解析中文路径
  fs.writeFileSync(ps1Path, '\uFEFF' + APPLY_PS1, 'utf8');
  fs.writeFileSync(elevatePs1, '\uFEFF' + ELEVATE_PS1, 'utf8');
  return { ps1Path, elevatePs1, configPath, started, result, marker, logPath };
}

// 触发 UAC 并轮询结果：仅在确认提权脚本已启动后才返回 ok:true，
// 若 UAC 被取消或超时则返回失败，由主进程保持应用运行并提示用户。
function launchElevated(elevated) {
  const info = typeof elevated === 'string'
    ? { elevatePs1: elevated, started: path.join(pendingDir(), 'elevated.started'), result: path.join(pendingDir(), 'elevated-result.json') }
    : elevated;
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', info.elevatePs1], {
        detached: true, stdio: 'ignore', windowsHide: true, shell: false
      });
      child.unref();
    } catch (e) {
      return resolve({ ok: false, error: '启动提权失败：' + e.message });
    }
    const start = Date.now();
    const TIMEOUT = 120000;
    const tick = () => {
      try { if (fs.existsSync(info.started)) return resolve({ ok: true, error: null }); } catch (e) {}
      try {
        if (fs.existsSync(info.result)) {
          const raw = fs.readFileSync(info.result, 'utf8').replace(/^\uFEFF/, '').trim();
          if (raw) {
            try {
              const j = JSON.parse(raw);
              return resolve({ ok: false, error: j.error || 'UAC 已取消或提权失败' });
            } catch (e) { /* 写入中，继续等 */ }
          }
        }
      } catch (e) {}
      if (Date.now() - start >= TIMEOUT) {
        return resolve({ ok: false, error: '等待 UAC 确认超时（120 秒），更新未安装' });
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

// 立即应用差异文件（主进程内直接复制，不依赖退出后的外部脚本）。
// 关键点：js/html/css 等资源文件在运行期可被覆盖——主进程已把代码读入内存、渲染进程已加载页面，
// 覆盖磁盘文件不会影响当前进程，下次启动即读取新文件。因此无需等待进程退出，也不受文件占用影响。
// 只有确认安装目录本身不可写（如 Program Files）时才走 UAC 提权回退；
// 目标文件只读或瞬时占用时，先清除只读属性并重试，避免无谓弹 UAC。
function applyFilesNow(files, version, exePath) {
  const dir = pendingDir();
  const root = path.resolve(appRoot());
  const dirWritable = isWritableDir(root);
  const applied = [];
  const errors = [];
  let permDenied = false;
  const copyWithRetry = (src, dst, rel) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (fs.existsSync(dst)) {
          try {
            const st = fs.statSync(dst);
            if (!(st.mode & 0o200)) fs.chmodSync(dst, st.mode | 0o200);
          } catch (e) { /* 只读属性清除失败时继续尝试覆盖 */ }
        }
        fs.copyFileSync(src, dst);
        return null;
      } catch (e) {
        if (attempt === 2) return rel + ': ' + e.message;
        // 同步等待 150ms，避开 antivirus/文件系统的瞬时占用
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
    }
    return null;
  };
  for (const rel of files || []) {
    const src = path.join(dir, rel);
    const dst = path.resolve(root, rel);
    // 安全：禁止路径穿越到 app 目录之外
    if (dst.indexOf(root + path.sep) !== 0) {
      errors.push(rel + ': 非法路径');
      continue;
    }
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
      errors.push(rel + ': 缺少已下载文件');
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const err = copyWithRetry(src, dst, rel);
      if (err) {
        errors.push(err);
        if (isPermissionError({ code: '', message: err })) permDenied = true;
      } else applied.push(rel);
    } catch (e) {
      errors.push(rel + ': ' + e.message);
      if (isPermissionError(e)) permDenied = true;
    }
  }
  const marker = path.join(dir, 'applied.marker');
  if (errors.length) {
    try {
      fs.appendFileSync(path.join(dir, 'apply.log'),
        '[' + new Date().toISOString() + '] dirWritable=' + dirWritable + ' errors=' + errors.join('; ') + '\n', 'utf8');
    } catch (e) {}
  }
  // 仅当安装目录本身不可写且全部错误都是权限类时，才转交 UAC 提权脚本
  if (permDenied && !dirWritable && errors.every(s => /permission|denied|拒绝访问|EPERM|EACCES|EROFS/i.test(s))) {
    const elevated = writeElevatedApplyScript(exePath || process.execPath, files || [], version);
    return { ok: true, elevated: true, elevated, applied, errors, marker };
  }
  try {
    fs.writeFileSync(marker, errors.length ? ('FAILED:' + errors.length) : (version || 'updated'), 'utf8');
  } catch (e) {}
  return { ok: errors.length === 0, applied, errors, marker };
}

// 启动时自恢复：若上次更新脚本未落地，用 Node 自身把已下载且校验通过的文件复制到 app 目录。
// 返回 { recovered, files, error }。完整包更新不在此处理（需重启前覆盖 exe）。
function recoverPendingOnStartup() {
  const dir = pendingDir();
  if (!fs.existsSync(dir)) return { recovered: false, files: [], marker: null };
  const marker = readAppliedMarker();

  // 优先读 apply-plan.json（下载时写入的本次文件清单），避免误复制辅助文件
  let files = [];
  try {
    const planPath = path.join(dir, 'apply-plan.json');
    if (fs.existsSync(planPath)) {
      const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
      files = Array.isArray(plan.files) ? plan.files : [];
    }
  } catch (e) { files = []; }

  // 兜底：无清单时扫描 pending 内所有非辅助文件
  if (!files.length) {
    const walk = (d, prefix) => {
      for (const name of fs.readdirSync(d)) {
        const full = path.join(d, name);
        const rel = prefix ? prefix + '/' + name : name;
        if (fs.statSync(full).isDirectory()) {
          if (name === 'unpacked') continue;
          walk(full, rel);
        } else if (!/^(apply-update\.vbs|apply-full-update\.vbs|apply-full\.ps1|applied\.marker|apply\.log|apply-full\.log|client-package\.zip|apply-plan\.json|expand\.ps1)$/i.test(name)) {
          files.push(rel);
        }
      }
    };
    try { walk(dir, ''); } catch (e) {}
  }

  const candidates = [];
  const root = appRoot();
  for (const rel of files) {
    const src = path.join(dir, rel);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue;
    // 安全：禁止路径穿越到 app 目录之外
    const dst = path.resolve(root, rel);
    if (dst.indexOf(path.resolve(root) + path.sep) !== 0) continue;
    let different = false;
    try {
      if (!fs.existsSync(dst)) different = true;
      else different = sha256(fs.readFileSync(src)) !== sha256(fs.readFileSync(dst));
    } catch (e) { different = true; }
    if (different) candidates.push({ rel, src, dst });
  }
  if (!candidates.length) return { recovered: false, files: [], marker };

  const applied = [];
  const errors = [];
  for (const { rel, src, dst } of candidates) {
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      applied.push(rel);
    } catch (e) { errors.push(rel + ': ' + e.message); }
  }
  return {
    recovered: applied.length > 0,
    files: applied,
    errors,
    marker,
    version: applied.length ? (marker && !/^FAILED/.test(marker) ? marker : 'pending') : ''
  };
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
  writeApplyScriptByList, writeFullUpdateScript, launchApply, launchApplyPs1,
  writeElevatedApplyScript, launchElevated, isWritableDir, readAppliedMarker, clearPending,
  applyFilesNow, recoverPendingOnStartup
};
