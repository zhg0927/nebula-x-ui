// 构建 WinRT Wi-Fi 无线电开关助手：tools/wifi-radio.exe
// 仅依赖 Windows 自带 .NET Framework csc.exe 与 WinMetadata，无需额外 SDK。
// 用法：node scripts/build-wifi-radio.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const win = process.env.WINDIR || 'C:\\Windows';
const fx = path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const winmd = path.join(win, 'System32', 'WinMetadata');
const csc = path.join(fx, 'csc.exe');
const out = path.join(root, 'tools', 'wifi-radio.exe');

if (!fs.existsSync(csc)) throw new Error('未找到 .NET Framework 编译器：' + csc);

execFileSync(csc, [
  '/nologo', '/target:exe', '/platform:x64', '/optimize+',
  '/out:' + out,
  '/r:' + path.join(fx, 'System.Runtime.dll'),
  '/r:' + path.join(winmd, 'Windows.Foundation.winmd'),
  '/r:' + path.join(winmd, 'Windows.Devices.winmd'),
  path.join(__dirname, 'wifi-radio.cs')
], { stdio: 'inherit', windowsHide: true });

console.log('built:', out, fs.statSync(out).size, 'bytes');
