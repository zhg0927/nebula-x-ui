const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');

const PS1 = `@param(
  [Parameter(Mandatory=$true)][string]$Mode,
  [string]$AppPath = "",
  [string]$LauncherPath = ""
)

$runKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"
$winlogon = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon"
$name = "NebulaX UI"
$oldName = "HandheldFrontend"

switch ($Mode) {
  "none" {
    Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
    Set-ItemProperty -Path $winlogon -Name "Shell" -Value "explorer.exe"
    Write-Output "OK: desktop shell restored"
  }
  "run" {
    Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
    Set-ItemProperty -Path $winlogon -Name "Shell" -Value "explorer.exe"
    New-ItemProperty -Path $runKey -Name $name -Value ('"' + $AppPath + '"') -PropertyType String -Force | Out-Null
    Write-Output "OK: run key configured"
  }
  "shell" {
    Remove-ItemProperty -Path $runKey -Name $name -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runKey -Name $oldName -ErrorAction SilentlyContinue
    $value = 'C:\\Windows\\System32\\wscript.exe "' + $LauncherPath + '"'
    Set-ItemProperty -Path $winlogon -Name "Shell" -Value $value
    Write-Output "OK: shell replaced"
  }
}
`;

function ensureScripts(appPath) {
  const dir = path.join(store.dataDir(), 'scripts');
  fs.mkdirSync(dir, { recursive: true });

  const ps1 = path.join(dir, 'autostart.ps1');
  const launcher = path.join(dir, 'shell-launcher.vbs');
  const restore = path.join(dir, 'restore-shell.vbs');

  fs.writeFileSync(ps1, PS1, 'utf8');

  const safeApp = (appPath || process.execPath).replace(/"/g, '""');
  fs.writeFileSync(launcher, [
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Run "explorer.exe", 1, False',
    'WScript.Sleep 1500',
    'sh.Run "' + safeApp + '", 1, False',
    'Do While True',
    '  WScript.Sleep 60000',
    'Loop',
    ''
  ].join('\r\n'), 'utf8');

  fs.writeFileSync(restore, [
    'Set UAC = CreateObject("Shell.Application")',
    'folder = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\\"))',
    'UAC.ShellExecute "powershell.exe", "-NoProfile -ExecutionPolicy Bypass -File """ & folder & "autostart.ps1"" -Mode none", "", "runas", 1',
    ''
  ].join('\r\n'), 'utf8');

  return { ps1, launcher, restore, dir };
}

function runElevated(mode, appPath) {
  const paths = ensureScripts(appPath);
  const argList = [
    "'-NoProfile'",
    "'-ExecutionPolicy'",
    "'Bypass'",
    "'-File'",
    "'" + paths.ps1 + "'",
    "'-Mode'",
    "'" + mode + "'",
    "'-AppPath'",
    "'" + (appPath || process.execPath) + "'",
    "'-LauncherPath'",
    "'" + paths.launcher + "'"
  ].join(',');
  const cmd = 'Start-Process -FilePath \'powershell.exe\' -Verb RunAs -ArgumentList @(' + argList + ')';

  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve({ ok: true, output: (stdout || '') + (stderr || ''), scriptsDir: paths.dir });
    });
  });
}

function regQuery(args) {
  return new Promise((resolve) => {
    execFile('reg', args, { windowsHide: true }, (err, stdout) => resolve(err ? '' : (stdout || '')));
  });
}

async function getStatus() {
  const shellOut = await regQuery(['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', '/v', 'Shell']);
  const runOut = await regQuery(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'NebulaX UI']);
  const oldRunOut = await regQuery(['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'HandheldFrontend']);
  const match = shellOut.match(/REG_SZ\s+(.+)$/m);
  const shell = match ? match[1].trim() : '';
  return {
    shell,
    shellReplaced: !!shell && !/explorer\.exe/i.test(shell),
    runEnabled: /NebulaX UI/i.test(runOut) || /HandheldFrontend/i.test(oldRunOut)
  };
}

module.exports = { runElevated, getStatus, ensureScripts };
