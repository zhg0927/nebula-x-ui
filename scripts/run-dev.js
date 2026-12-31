// 源码方式启动开发版，并让 Windows 任务管理器把进程显示为「NebulaX UI」。
// 任务管理器按可执行文件名与文件版本信息（文件说明/产品名）显示应用：
// 直接 electron . 显示的是 Electron。这里在 electron 安装目录内生成一份改名为
// 「NebulaX UI.exe」并写入软件名/图标的副本（electron 版本变化时自动重建），
// 再以它启动，不改动 electron 原始文件，也不影响打包版。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const root = path.join(__dirname, '..');
const src = require('electron'); // 源码运行时返回 electron.exe 的绝对路径
const dir = path.dirname(src);
const APP_NAME = 'NebulaX UI';
const dst = path.join(dir, APP_NAME + '.exe');
const stamp = dst + '.buildinfo';

function rceditPath() {
  const p = path.join(root, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe');
  return fs.existsSync(p) ? p : '';
}

function ensureBrandedExe() {
  try {
    const a = fs.statSync(src);
    const want = a.size + '|' + a.mtimeMs;
    let ok = false;
    try { ok = fs.readFileSync(stamp, 'utf8').trim() === want && fs.statSync(dst).size > 0; } catch (e) { /* 未生成 */ }
    if (ok) return dst;

    // rcedit 不识别中文路径，先在系统临时目录（纯英文路径）完成改写，再移到 electron 目录
    const tmpExe = path.join(os.tmpdir(), 'nebulax-ui-dev-' + process.pid + '.exe');
    fs.copyFileSync(src, tmpExe);

    // 写入版本信息与图标，使任务管理器「进程/详细信息」里的名称与描述都显示软件名
    const rcedit = rceditPath();
    if (rcedit) {
      const args = [
        tmpExe,
        '--set-version-string', 'FileDescription', APP_NAME,
        '--set-version-string', 'ProductName', APP_NAME,
        '--set-version-string', 'CompanyName', APP_NAME,
        '--set-version-string', 'InternalName', APP_NAME,
        '--set-version-string', 'OriginalFilename', APP_NAME + '.exe'
      ];
      const ico = path.join(root, 'src', 'assets', 'icon.ico');
      if (fs.existsSync(ico)) {
        const tmpIco = path.join(os.tmpdir(), 'nebulax-ui-dev-' + process.pid + '.ico');
        try { fs.copyFileSync(ico, tmpIco); args.push('--set-icon', tmpIco); } catch (e) { /* 无图标也能用 */ }
      }
      try { execFileSync(rcedit, args, { windowsHide: true, timeout: 60000 }); } catch (e) { /* 失败时仍可用文件名显示软件名 */ }
      try { fs.rmSync(path.join(os.tmpdir(), 'nebulax-ui-dev-' + process.pid + '.ico'), { force: true }); } catch (e) { /* ignore */ }
    }

    try { fs.rmSync(dst, { force: true }); } catch (e) { /* ignore */ }
    try {
      fs.renameSync(tmpExe, dst);
    } catch (e) {
      fs.copyFileSync(tmpExe, dst);
      try { fs.rmSync(tmpExe, { force: true }); } catch (e2) { /* ignore */ }
    }
    try { fs.writeFileSync(stamp, want, 'utf8'); } catch (e) { /* ignore */ }
  } catch (e) {
    try { fs.rmSync(path.join(os.tmpdir(), 'nebulax-ui-dev-' + process.pid + '.exe'), { force: true }); } catch (e2) { /* ignore */ }
    return src; // 生成失败时退回原始 electron.exe，保证还能启动
  }
  return fs.existsSync(dst) ? dst : src;
}

const exe = ensureBrandedExe();
const extra = process.argv.slice(2);
const env = Object.assign({}, process.env);
// 用户环境若带了这个变量，Electron 会退化成纯 Node 运行，必须清掉
delete env.ELECTRON_RUN_AS_NODE;

// electron [应用目录] [附加参数]；分离启动，关闭终端不影响应用
const child = spawn(exe, [root].concat(extra), {
  cwd: root,
  detached: true,
  stdio: 'ignore',
  env,
  windowsHide: false
});
child.unref();
