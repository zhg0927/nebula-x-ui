const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');

// 说明（2026-12-22 重写）：
// 旧实现有两个致命问题：
// 1) runElevated 用 Start-Process -ArgumentList 数组拼接参数，userData 路径含空格
//    （如 "...\NebulaX UI\scripts\..."）时会被 PowerShell 拆散，提权脚本根本拿不到
//    正确的 -File/-AppPath/-LauncherPath，注册表未被修改 → "设置不生效"。
// 2) 提权进程的输出无法回传，无论脚本成功失败都返回 ok:true → "假成功"。
// 3) VBS / PS1 以 UTF-8 无 BOM 写入，中文 Windows 下 WScript 按 GBK 解析，
//    中文路径乱码 → 启动器找不到 exe → "shell 闪退"。
// 新实现：参数写入同目录 config.json（完全绕开命令行拼接）；提权脚本把结果写回
// result.json 供主进程轮询；所有脚本按各自解释器要求写 BOM。

// 实际执行注册表修改的脚本。参数从同目录 autostart-config.json 读取。
// "run" 模式用 Winlogon\Userinit 而不是 HKCU\Run：Userinit 由 Winlogon 在桌面
// （explorer.exe）启动之前执行，可让应用抢在 Windows 桌面出现前启动。
const APPLY_PS1 = `$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path $dir "autostart-config.json"
$resultPath = Join-Path $dir "autostart-result.json"
$result = [ordered]@{ ok = $false; mode = ""; error = ""; shell = ""; userinit = "" }
try {
  $cfg = Get-Content -Raw -LiteralPath $configPath -Encoding UTF8 | ConvertFrom-Json
  $mode = [string]$cfg.mode
  $appPath = [string]$cfg.appPath
  $launcherPath = [string]$cfg.launcherPath
  $result.mode = $mode
  $runKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"
  $winlogon = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon"
  $name = "NebulaX UI"
  $oldName = "HandheldFrontend"

  function Get-UserinitItems([string]$val) {
    $arr = @($val -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    return ,$arr
  }
  function Remove-AppFromUserinit([string[]]$items, [string]$target) {
    $t = $target.Trim().Trim('"')
    $out = @()
    foreach ($it in $items) {
      $bare = $it.Trim().Trim('"')
      if ($bare -ieq $t -or $bare -ieq $oldName) { continue }
      $out += $it
    }
    return ,$out
  }
  function Join-Userinit([string[]]$items) {
    return (($items -join ',') + ',')
  }

  $curUserinit = [string](Get-ItemProperty -Path $winlogon -Name "Userinit" -ErrorAction SilentlyContinue).Userinit
  if (-not $curUserinit) { $curUserinit = 'C:\\Windows\\system32\\userinit.exe,' }
  $uItems = Get-UserinitItems $curUserinit

  switch ($mode) {
    "none" {
      Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
      Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
      Set-ItemProperty -Path $winlogon -Name "Shell" -Value "explorer.exe" -ErrorAction Stop
      $uItems = Remove-AppFromUserinit $uItems $appPath
      Set-ItemProperty -Path $winlogon -Name "Userinit" -Value (Join-Userinit $uItems) -ErrorAction Stop
    }
    "run" {
      Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
      Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
      Set-ItemProperty -Path $winlogon -Name "Shell" -Value "explorer.exe" -ErrorAction Stop
      if (-not $appPath) { throw "缺少应用路径" }
      $uItems = @(Remove-AppFromUserinit $uItems $appPath) + @('"' + $appPath + '"')
      Set-ItemProperty -Path $winlogon -Name "Userinit" -Value (Join-Userinit $uItems) -ErrorAction Stop
    }
    "shell" {
      if (-not $launcherPath -or -not (Test-Path -LiteralPath $launcherPath)) { throw "启动器文件不存在：$launcherPath" }
      Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
      Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
      $uItems = Remove-AppFromUserinit $uItems $appPath
      Set-ItemProperty -Path $winlogon -Name "Userinit" -Value (Join-Userinit $uItems) -ErrorAction Stop
      $value = 'C:\\Windows\\System32\\wscript.exe "' + $launcherPath + '"'
      Set-ItemProperty -Path $winlogon -Name "Shell" -Value $value -ErrorAction Stop
    }
    default { throw "未知模式：$mode" }
  }
  $result.shell = [string](Get-ItemProperty -Path $winlogon -Name "Shell" -ErrorAction SilentlyContinue).Shell
  $result.userinit = [string](Get-ItemProperty -Path $winlogon -Name "Userinit" -ErrorAction SilentlyContinue).Userinit
  $result.ok = $true
} catch {
  $result.error = $_.Exception.Message
}
$result | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
`;

// 提权包装器：Start-Process -Verb RunAs。路径由 PowerShell 自己拼接，
// 避免从 Node 侧拼接含空格的命令行。UAC 取消时也会写 result.json。
const ELEVATE_PS1 = `$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "autostart.ps1"
$resultPath = Join-Path $dir "autostart-result.json"
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $ps1 + '"'
try {
  Start-Process -FilePath "powershell.exe" -ArgumentList $argLine -Verb RunAs -PassThru -Wait | Out-Null
} catch {
  $obj = [ordered]@{ ok = $false; mode = ""; error = ("UAC 已取消或提权失败：" + $_.Exception.Message); shell = "" }
  $obj | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
  exit 1
}
`;

function scriptsDir() {
  const dir = path.join(store.dataDir(), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// PowerShell 5.1 需要 UTF-8 BOM 才能正确读取含非 ASCII 的脚本
function writeUtf8Bom(file, text) {
  fs.writeFileSync(file, '\uFEFF' + text, 'utf8');
}

// WScript 对 UTF-8 BOM 支持不一致，UTF-16LE BOM 最可靠（中文路径不乱码）
function writeUtf16Bom(file, text) {
  fs.writeFileSync(file, '\uFEFF' + text, 'utf16le');
}

// VBScript 字符串字面量：把 " 变成 ""（用于普通字符串）
function vbStr(s) {
  return '"' + String(s).replace(/"/g, '""') + '"';
}

// sh.Run 的命令行参数：路径含空格时必须包一层引号，
// VBScript 里写成 """path""" 才会得到字符串 "path"
function vbRunPath(p) {
  return '"""' + String(p).replace(/"/g, '""') + '"""';
}

function ensureScripts(appPath) {
  const dir = scriptsDir();
  const ps1 = path.join(dir, 'autostart.ps1');
  const elevate = path.join(dir, 'elevate.ps1');
  const launcher = path.join(dir, 'shell-launcher.vbs');
  const restore = path.join(dir, 'restore-shell.vbs');
  const config = path.join(dir, 'autostart-config.json');
  const result = path.join(dir, 'autostart-result.json');
  const log = path.join(dir, 'shell-launcher.log');

  writeUtf8Bom(ps1, APPLY_PS1);
  writeUtf8Bom(elevate, ELEVATE_PS1);

  const exe = appPath || process.execPath;
  // 直接启动前端（不先拉起 explorer.exe，避免先弹出文件管理器窗口）；
  // 无限 Sleep 保持 Shell 宿主进程存活，避免 Winlogon 重启 Shell。
  writeUtf16Bom(launcher, [
    'Option Explicit',
    'Dim sh, fso, logf',
    'Set sh = CreateObject("WScript.Shell")',
    'On Error Resume Next',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set logf = fso.OpenTextFile(' + vbStr(log) + ', 8, True)',
    'logf.WriteLine Now & " launcher started"',
    'logf.WriteLine Now & " app: " & ' + vbStr(exe),
    'sh.Run ' + vbRunPath(exe) + ', 1, False',
    'logf.WriteLine Now & " app launch requested"',
    'On Error GoTo 0',
    'Do While True',
    '  WScript.Sleep 60000',
    'Loop',
    ''
  ].join('\r\n'));

  // 应急恢复：同样以 runas 提权，调用 apply.ps1 的 none 模式（写 config 后执行）
  writeUtf16Bom(restore, [
    'Option Explicit',
    'Dim fso, folder, cfg, sh',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'folder = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\\"))',
    'Set cfg = fso.CreateTextFile(folder & "autostart-config.json", True, True)',
    'cfg.WriteLine "{""mode"":""none"",""appPath"":"""",""launcherPath"":""""}"',
    'cfg.Close',
    'Set sh = CreateObject("Shell.Application")',
    'sh.ShellExecute "powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File """ & folder & "autostart.ps1""", "", "runas", 0',
    'MsgBox "已提交恢复桌面 Shell，请在 UAC 弹窗确认，然后注销并重新登录。", 64, "NebulaX UI"',
    ''
  ].join('\r\n'));

  return { dir, ps1, elevate, launcher, restore, config, result, log };
}

function pollResult(file, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      try {
        if (fs.existsSync(file)) {
          const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
          if (raw) {
            try { return resolve(JSON.parse(raw)); } catch (e) { /* 写入中，继续等 */ }
          }
        }
      } catch (e) { /* 忽略瞬时读写错误 */ }
      if (Date.now() - start >= timeoutMs) {
        return resolve({ ok: false, error: 'UAC 已取消或提权超时，设置未生效', timeout: true });
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

function runElevated(mode, appPath) {
  const paths = ensureScripts(appPath);
  const exe = appPath || process.execPath;
  // 参数写入文件，彻底绕开命令行拼接（路径含空格/中文都安全）
  fs.writeFileSync(paths.config, JSON.stringify({
    mode: String(mode || ''),
    appPath: exe,
    launcherPath: paths.launcher
  }, null, 2), 'utf8');
  // 清理旧结果，避免误读
  try { fs.unlinkSync(paths.result); } catch (e) { /* 不存在 */ }

  // 启动提权包装器；结果由轮询 result.json 获得，不依赖子进程输出
  execFile('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', paths.elevate],
    { windowsHide: true, timeout: 120000 },
    () => {});

  return pollResult(paths.result, 30000).then((r) => {
    if (r && typeof r.ok === 'boolean') {
      return Object.assign({}, r, { scriptsDir: paths.dir, shellLauncher: paths.launcher });
    }
    return { ok: false, error: '无法确认提权结果', scriptsDir: paths.dir };
  });
}

function regQuery(args) {
  return new Promise((resolve) => {
    execFile('reg', args, { windowsHide: true }, (err, stdout) => resolve(err ? '' : (stdout || '')));
  });
}

async function getStatus() {
  const shellOut = await regQuery(['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', '/v', 'Shell']);
  const userinitOut = await regQuery(['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', '/v', 'Userinit']);
  const runOut = await regQuery(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'NebulaX UI']);
  const oldRunOut = await regQuery(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'HandheldFrontend']);
  const match = shellOut.match(/REG_SZ\s+(.+)$/m);
  const shell = match ? match[1].trim() : '';
  const uMatch = userinitOut.match(/REG_SZ\s+(.+)$/m);
  const userinit = uMatch ? uMatch[1].trim() : '';
  const dir = scriptsDir();
  let last = null;
  try {
    const rp = path.join(dir, 'autostart-result.json');
    if (fs.existsSync(rp)) {
      const raw = fs.readFileSync(rp, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) last = JSON.parse(raw);
    }
  } catch (e) { /* 忽略 */ }
  let launchLog = '';
  try {
    const lp = path.join(dir, 'shell-launcher.log');
    if (fs.existsSync(lp)) {
      const lines = fs.readFileSync(lp, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
      launchLog = lines.slice(-4).join('\n');
    }
  } catch (e) { /* 忽略 */ }
  return {
    shell,
    userinit,
    shellReplaced: !!shell && !/explorer\.exe/i.test(shell),
    runEnabled: /NebulaX UI/i.test(runOut) || /HandheldFrontend/i.test(oldRunOut) || /NebulaX UI/i.test(userinit),
    lastResult: last,
    launchLog,
    scriptsDir: dir
  };
}

module.exports = { runElevated, getStatus, ensureScripts };
