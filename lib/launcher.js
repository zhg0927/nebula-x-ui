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

function launch(game, onExit) {
  const exe = game.exePath;
  const args = parseArgs(game.args);
  const cwd = game.cwd || path.dirname(exe);
  const startedAt = Date.now();

  const child = spawn(exe, args, {
    cwd,
    detached: false,
    stdio: 'ignore',
    windowsHide: false
  });

  let settled = false;
  const finish = (exitCode) => {
    if (settled) return;
    settled = true;
    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    if (typeof onExit === 'function') onExit({ exitCode, minutes });
  };

  child.on('error', (err) => finish({ error: err.message }));
  child.on('exit', (code) => finish({ exitCode: code }));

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
