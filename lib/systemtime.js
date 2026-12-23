const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { execFile } = require('child_process');
const store = require('./store');

// Windows 系统时钟读写：
// - 读取：直接取系统本地时间与时区（无需提权）
// - 网络对时：UDP NTPv4 向多个公共授时服务器取 UTC（无需提权）
// - 写入系统时钟：需要 SeSystemtimePrivilege，沿用 autostart.js 的
//   「参数写 config.json + Start-Process -Verb RunAs + 轮询 result.json」模式，
//   避免命令行拼接空格/中文路径问题，并真实回传 UAC 结果与 Win32 错误码。

const NTP_SERVERS = [
  'ntp.aliyun.com',
  'cn.ntp.org.cn',
  'pool.ntp.org',
  'time.nist.gov',
  'time.windows.com'
];
const NTP_PORT = 123;
const NTP_TIMEOUT = 4500;
const NTP_EPOCH_OFFSET = 2208988800; // 1900-01-01 → 1970-01-01（秒）

const APPLY_PS1 = `$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$configPath = Join-Path $dir "systemtime-config.json"
$resultPath = Join-Path $dir "systemtime-result.json"
$result = [ordered]@{ ok = $false; error = ""; utc = ""; local = "" }
try {
  $cfg = Get-Content -Raw -LiteralPath $configPath -Encoding UTF8 | ConvertFrom-Json
  $utcIso = [string]$cfg.utcIso
  if (-not $utcIso) { throw "缺少目标时间" }
  $utc = [DateTimeOffset]::Parse($utcIso, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
  $sig = @'
using System;
using System.Runtime.InteropServices;
public class NebulaNativeTime {
  [StructLayout(LayoutKind.Sequential)]
  public struct SYSTEMTIME {
    public ushort Year; public ushort Month; public ushort DayOfWeek;
    public ushort Day; public ushort Hour; public ushort Minute;
    public ushort Second; public ushort Milliseconds;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct LUID_AND_ATTRIBUTES { public long Luid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  public struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID_AND_ATTRIBUTES Privileges; }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetSystemTime(ref SYSTEMTIME st);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr h, int access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool LookupPrivilegeValue(string sys, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool AdjustTokenPrivileges(IntPtr token, bool disable, ref TOKEN_PRIVILEGES tp, int bufLen, IntPtr prev, IntPtr retLen);
}
'@
  if (-not ("NebulaNativeTime" -as [type])) { Add-Type -TypeDefinition $sig -Language CSharp }
  $token = [IntPtr]::Zero
  if ([NebulaNativeTime]::OpenProcessToken([System.Diagnostics.Process]::GetCurrentProcess().Handle, 0x0020 -bor 0x0008, [ref]$token)) {
    $luid = [int64]0
    if ([NebulaNativeTime]::LookupPrivilegeValue($null, "SeSystemtimePrivilege", [ref]$luid)) {
      $tp = New-Object NebulaNativeTime+TOKEN_PRIVILEGES
      $tp.PrivilegeCount = 1
      $tp.Privileges.Luid = $luid
      $tp.Privileges.Attributes = 0x00000002
      [void][NebulaNativeTime]::AdjustTokenPrivileges($token, $false, [ref]$tp, 0, [IntPtr]::Zero, [IntPtr]::Zero)
    }
  }
  $st = New-Object NebulaNativeTime+SYSTEMTIME
  $st.Year = [ushort]$utc.Year
  $st.Month = [ushort]$utc.Month
  $st.Day = [ushort]$utc.Day
  $st.DayOfWeek = [ushort]$utc.DayOfWeek
  $st.Hour = [ushort]$utc.Hour
  $st.Minute = [ushort]$utc.Minute
  $st.Second = [ushort]$utc.Second
  $st.Milliseconds = [ushort]$utc.Millisecond
  if (-not [NebulaNativeTime]::SetSystemTime([ref]$st)) {
    $errCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw ("SetSystemTime 失败，Win32 错误码 " + $errCode + "（需要管理员权限）")
  }
  $result.utc = $utc.ToString("o")
  $result.local = [DateTime]::Now.ToString("yyyy-MM-dd HH:mm:ss")
  $result.ok = $true
} catch {
  $result.error = $_.Exception.Message
}
$result | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
`;

const ELEVATE_PS1 = `$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "systemtime.ps1"
$resultPath = Join-Path $dir "systemtime-result.json"
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $ps1 + '"'
try {
  Start-Process -FilePath "powershell.exe" -ArgumentList $argLine -Verb RunAs -PassThru -Wait | Out-Null
} catch {
  $obj = [ordered]@{ ok = $false; error = ("UAC 已取消或提权失败：" + $_.Exception.Message); utc = ""; local = "" }
  $obj | ConvertTo-Json -Compress | Set-Content -LiteralPath $resultPath -Encoding UTF8 -Force
  exit 1
}
`;

function scriptsDir() {
  const dir = path.join(store.dataDir(), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ensureScripts() {
  const dir = scriptsDir();
  const ps1 = path.join(dir, 'systemtime.ps1');
  const elevate = path.join(dir, 'elevate-time.ps1');
  const config = path.join(dir, 'systemtime-config.json');
  const result = path.join(dir, 'systemtime-result.json');
  // PowerShell 5.1 读取含非 ASCII 的脚本需要 UTF-8 BOM
  fs.writeFileSync(ps1, '\uFEFF' + APPLY_PS1, 'utf8');
  fs.writeFileSync(elevate, '\uFEFF' + ELEVATE_PS1, 'utf8');
  return { dir, ps1, elevate, config, result };
}

function pollResult(file, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      try {
        if (fs.existsSync(file)) {
          const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
          if (raw) {
            try { return resolve(JSON.parse(raw)); } catch (e) { /* 写入中 */ }
          }
        }
      } catch (e) { /* 忽略瞬时读写错误 */ }
      if (Date.now() - start >= timeoutMs) {
        return resolve({ ok: false, error: 'UAC 已取消或提权超时，系统时间未修改', timeout: true });
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

// 单次 NTPv4 查询，使用 T1/T2/T3/T4 计算时钟偏移
function queryNtp(host) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const packet = Buffer.alloc(48);
    packet[0] = 0x1b; // LI=0, VN=4, Mode=3 (client)
    const t1 = Date.now();
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* ignore */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, server: host, error: '超时' }), NTP_TIMEOUT);
    sock.on('message', (msg) => {
      if (msg.length < 48 || (msg[0] & 0x07) !== 4) return finish({ ok: false, server: host, error: '无效响应' });
      const stratum = msg[1];
      if (stratum === 0 || stratum > 15) return finish({ ok: false, server: host, error: '不可信授时源' });
      const t2 = (msg.readUInt32BE(32) - NTP_EPOCH_OFFSET) * 1000 + (msg.readUInt32BE(36) / 4294967296) * 1000;
      const t3 = (msg.readUInt32BE(40) - NTP_EPOCH_OFFSET) * 1000 + (msg.readUInt32BE(44) / 4294967296) * 1000;
      const t4 = Date.now();
      if (!Number.isFinite(t2) || !Number.isFinite(t3) || t3 < 1600000000000) return finish({ ok: false, server: host, error: '时间解析失败' });
      const offset = ((t2 - t1) + (t3 - t4)) / 2;
      const rtt = (t4 - t1) - (t3 - t2);
      finish({ ok: true, server: host, stratum, rtt: Math.max(0, Math.round(rtt)), offsetMs: Math.round(offset), date: new Date(t4 + offset) });
    });
    sock.on('error', (e) => finish({ ok: false, server: host, error: e.message }));
    try { sock.send(packet, NTP_PORT, host); } catch (e) { finish({ ok: false, server: host, error: e.message }); }
  });
}

// 依次尝试授时服务器，返回首个成功结果
async function fetchNetworkTime() {
  const errors = [];
  for (const host of NTP_SERVERS) {
    const r = await queryNtp(host);
    if (r.ok) return r;
    errors.push(host + ': ' + r.error);
  }
  return { ok: false, error: '无法连接网络授时服务器（' + errors.slice(0, 3).join('；') + '）' };
}

// 提权写入 Windows UTC 系统时钟
async function applyUtc(utcDate) {
  if (!(utcDate instanceof Date) || !Number.isFinite(utcDate.getTime())) {
    return { ok: false, error: '无效的目标时间' };
  }
  const paths = ensureScripts();
  fs.writeFileSync(paths.config, JSON.stringify({ utcIso: utcDate.toISOString() }, null, 2), 'utf8');
  try { fs.unlinkSync(paths.result); } catch (e) { /* 不存在 */ }
  execFile('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', paths.elevate],
    { windowsHide: true, timeout: 180000 },
    () => {});
  const r = await pollResult(paths.result, 90000);
  if (r && typeof r.ok === 'boolean') return r;
  return { ok: false, error: '无法确认提权结果' };
}

// 按指定显示时区，把用户选择的年月日时分秒换算成 UTC 目标时刻
function wallClockToUtc({ year, month, day, hour, minute, second }, timeZone) {
  const guessWall = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!timeZone || timeZone === 'auto') {
    return new Date(year, month - 1, day, hour, minute, second);
  }
  const offsetOf = (utcMs) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(utcMs));
    const o = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second) - Math.floor(utcMs / 1000) * 1000;
  };
  let utc = guessWall - offsetOf(guessWall);
  utc = guessWall - offsetOf(utc);
  return new Date(utc);
}

function info() {
  const now = new Date();
  let timeZone = '';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
  return {
    epoch: now.getTime(),
    local: now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0') +
      ' ' + String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0'),
    timeZone,
    utcOffsetMinutes: -now.getTimezoneOffset(),
    year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(),
    hour: now.getHours(), minute: now.getMinutes(), second: now.getSeconds()
  };
}

async function setManual(parts, timeZone) {
  const utcDate = wallClockToUtc(parts, timeZone);
  const r = await applyUtc(utcDate);
  return Object.assign({}, r, { targetUtc: utcDate.toISOString() });
}

async function applyNetworkTime() {
  const ntp = await fetchNetworkTime();
  if (!ntp.ok) return ntp;
  const r = await applyUtc(ntp.date);
  return Object.assign({}, r, { server: ntp.server, stratum: ntp.stratum, offsetMs: ntp.offsetMs, rtt: ntp.rtt, utc: ntp.date.toISOString() });
}

module.exports = { info, fetchNetworkTime, setManual, applyNetworkTime, applyUtc, wallClockToUtc, queryNtp, NTP_SERVERS };
