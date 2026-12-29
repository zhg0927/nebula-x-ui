const { spawn } = require('child_process');
const path = require('path');

function parseArgs(str) {
  if (!str) return [];
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// 启动器/系统进程名：按游戏目录匹配真实游戏进程时排除，避免把 Steam/Epic 客户端误判为游戏仍在运行
const LAUNCHER_NAMES = new Set([
  'steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe',
  'gog galaxy.exe', 'explorer.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
  'conhost.exe', 'wscript.exe', 'cscript.exe'
]);

// 查询系统进程表（pid / 父 pid / 名称 / 可执行文件路径），失败返回 null 退化到直接子进程跟踪
function queryProcesses() {
  return new Promise(resolve => {
    let ps;
    try {
      ps = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress'
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (e) { return resolve(null); }
    let out = '';
    const timer = setTimeout(() => { try { ps.kill(); } catch (e) {} resolve(null); }, 3000);
    ps.stdout.on('data', d => { out += d.toString(); });
    ps.on('error', () => { clearTimeout(timer); resolve(null); });
    ps.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) return resolve(null);
      try {
        const j = JSON.parse(out);
        resolve(Array.isArray(j) ? j : [j]);
      } catch (e) { resolve(null); }
    });
  });
}

function launch(game, onExit, onStart) {
  const exe = game.exePath;
  // 支持数组参数（spawn 原生转义，路径含空格也安全）与旧的字符串命令行两种形式
  const args = Array.isArray(game.args) ? game.args : parseArgs(game.args);
  const cwd = game.cwd || path.dirname(exe);
  const startedAt = Date.now();
  const exeLower = path.resolve(exe).toLowerCase();
  const exeDir = path.dirname(exeLower);
  const exeBase = path.basename(exeLower);
  const isLauncherExe = LAUNCHER_NAMES.has(exeBase);

  const child = spawn(exe, args, {
    cwd,
    detached: false,
    stdio: 'ignore',
    windowsHide: false
  });

  let settled = false;
  let started = false;
  let pollTimer = null;
  let emptyStreak = 0;
  let pollCount = 0;
  const tracked = new Set();
  if (child && child.pid) tracked.add(child.pid);

  const finish = info => {
    if (settled) return;
    settled = true;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    if (typeof onExit === 'function') onExit(Object.assign({ minutes }, info || {}));
  };

  child.on('error', err => finish({ error: err.message }));

  const poll = async () => {
    if (settled) return;
    const procs = await queryProcesses();
    if (settled) return;
    pollCount++;
    if (!procs) {
      // 查询失败时退化为直接子进程逻辑，避免启动流程卡住
      const childAlive = child.exitCode === null && child.signalCode === null;
      if (childAlive) {
        if (!started) { started = true; if (typeof onStart === 'function') onStart(); }
        emptyStreak = 0;
      } else {
        emptyStreak++;
        if (!started && emptyStreak >= 3) finish({ error: '游戏进程未能启动' });
        else if (started && emptyStreak >= 2) finish({});
      }
      if (!settled) pollTimer = setTimeout(poll, 1000);
      return;
    }

    const byId = new Map();
    const childrenOf = new Map();
    for (const p of procs) {
      if (!p || !p.ProcessId) continue;
      const pid = Number(p.ProcessId);
      const ppid = Number(p.ParentProcessId) || 0;
      const name = String(p.Name || '').toLowerCase();
      const ep = String(p.ExecutablePath || '').toLowerCase();
      const item = { pid, ppid, name, ep };
      byId.set(pid, item);
      if (ppid) {
        if (!childrenOf.has(ppid)) childrenOf.set(ppid, []);
        childrenOf.get(ppid).push(pid);
      }
    }

    // 1. 从已知 pid 扩展全部后代进程（覆盖启动器拉起真实游戏的情况）
    const alive = new Set();
    const queue = [...tracked];
    while (queue.length) {
      const pid = queue.shift();
      if (alive.has(pid) || !byId.has(pid)) continue;
      alive.add(pid);
      (childrenOf.get(pid) || []).forEach(c => { if (!alive.has(c)) queue.push(c); });
    }
    // 2. 按精确 exe 路径、或游戏安装目录匹配真实游戏进程（覆盖脱离父进程的独立游戏进程）
    for (const p of byId.values()) {
      if (!p.ep || LAUNCHER_NAMES.has(p.name.toLowerCase())) continue;
      if (p.ep === exeLower) { alive.add(p.pid); continue; }
      if (!isLauncherExe && (p.ep.startsWith(exeDir + '\\') || path.dirname(p.ep) === exeDir)) {
        alive.add(p.pid);
      }
    }
    tracked.clear();
    alive.forEach(pid => tracked.add(pid));

    const childAlive = byId.has(child.pid);
    if (tracked.size > 0) {
      emptyStreak = 0;
      if (!started && (pollCount >= 2 || childAlive)) {
        started = true;
        if (typeof onStart === 'function') onStart();
      }
    } else {
      emptyStreak++;
      if (!started && (emptyStreak >= 3 || Date.now() - startedAt > 25000)) {
        finish({ error: '游戏进程未能启动' });
      } else if (started && emptyStreak >= 2) {
        finish({});
      }
    }
    if (!settled) pollTimer = setTimeout(poll, 1000);
  };
  pollTimer = setTimeout(poll, 1200);

  return {
    pid: child.pid,
    startedAt
  };
}

function openExplorer() {
  try {
    spawn('explorer.exe', [], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { launch, parseArgs, openExplorer };
