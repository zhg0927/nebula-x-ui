// 生成在线更新清单 manifest.json
// 用法：node scripts/gen-manifest.js <应用版本号>
// 输出：项目根/manifest.json，供 GitHub raw / API 访问。
//
// 版本分两层（关键设计）：
//   - version（应用版本）：来自 package.json / 参数，随应用代码迭代，走增量更新（files 小文件）
//   - pkg.version（运行时版本）：来自 client-version.json，只有 Electron 运行时/EXE 变化才需要 bump。
//     运行时版本不变时，应用代码再怎么升版本都不会触发完整包下载。
//
//   - files: 应用代码文件（走 raw 增量下载，每个文件强制 < 50MB）
//   - pkg:   完整客户端包（走 Release zip，仅运行时版本变化时更新）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.argv[2] || pkgJson.version;

// 运行时版本：单独存在 client-version.json，与应用版本解耦
const RUNTIME_FILE = path.join(root, 'client-version.json');
let runtimeVersion = '';
try {
  const rj = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
  runtimeVersion = (rj.version || '').trim();
} catch (e) { /* ignore */ }
if (!runtimeVersion) runtimeVersion = version;

// 单文件大小上限：50MB。任何进入增量清单的文件超限则中止，保证在线更新文件均可直链下载。
const MAX_FILE_BYTES = 50 * 1024 * 1024;

const FILES = [
  'main.js', 'preload.js', 'emu-preload.js', 'package.json',
  'lib/store.js', 'lib/media.js', 'lib/launcher.js', 'lib/autostart.js', 'lib/systemtime.js', 'lib/systempanel.js', 'lib/updater.js', 'lib/scan-platforms.js', 'lib/store-online.js', 'lib/pc-store.js', 'lib/pc-downloader.js', 'lib/cores.js', 'lib/paths.js', 'lib/apps.js',
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/i18n.js', 'src/pad-art.js', 'src/pad-profiles.js', 'src/emu.html',
  'src/assets/logo.png', 'src/assets/controller.png', 'src/assets/intro.mp4', 'src/assets/fonts/SwichFont.ttf',
  'src/assets/icon.svg', 'src/assets/icon-1024.png', 'src/assets/icon-256.png', 'src/assets/icon.ico',
  'ejs/loader.js', 'ejs/emulator.min.js', 'ejs/emulator.min.css', 'ejs/emulator.css',
  'ejs/compression/extract7z.js', 'ejs/compression/extractzip.js', 'ejs/compression/libunrar.js', 'ejs/compression/libunrar.wasm',
  'ejs/localization/zh-CN.json',
  'tools/legendary.exe.part1', 'tools/legendary.exe.part2', 'tools/legendary.exe.part3',
  'scripts/restore-shell.ps1', 'scripts/restore-shell.vbs'
];

const files = {};
const oversized = [];
for (const rel of FILES) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) {
    console.warn('[skip] missing:', rel);
    continue;
  }
  const buf = fs.readFileSync(abs);
  if (buf.length > MAX_FILE_BYTES) {
    oversized.push(rel + ' (' + (buf.length / 1048576).toFixed(1) + ' MB)');
    continue;
  }
  files[rel] = {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length
  };
}
if (oversized.length) {
  console.error('[FATAL] 以下文件超过 50MB，不能进入增量更新清单：');
  oversized.forEach(x => console.error('  - ' + x));
  console.error('请拆分文件或移出更新清单后再生成。');
  process.exit(1);
}

// 完整客户端包：哈希与大小从 dist 下已打包的 zip 读取。
// 文件名与 URL 用「运行时版本」而非应用版本——应用升版本不换包、不触发完整包下载。
const RELEASE_BASE = 'https://github.com/zhg0927/nebula-x-ui/releases/download';
const zipName = 'NebulaX-UI-' + runtimeVersion + '-portable.zip';
const zipPath = path.join(root, 'dist', zipName);
let pkg = {
  version: runtimeVersion,
  url: RELEASE_BASE + '/v' + runtimeVersion + '/' + zipName,
  sha256: '',
  size: 0,
  note: '完整客户端包（含 NebulaX UI 运行时），仅运行时版本变化时更新'
};
if (fs.existsSync(zipPath)) {
  const buf = fs.readFileSync(zipPath);
  pkg.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  pkg.size = buf.length;
  console.log('pkg zip found:', zipPath, 'size:', buf.length);
} else {
  console.warn('[warn] zip not found yet, pkg.sha256 留空（打包后请重新运行本脚本）:', zipPath);
}

const manifest = {
  version,
  runtimeVersion,
  generatedAt: new Date().toISOString(),
  note: 'NebulaX UI 在线更新清单，由 scripts/gen-manifest.js 生成',
  files,
  pkg
};

const out = path.join(root, 'manifest.json');
// 强制 LF 换行，保证清单哈希/内容在各平台一致
fs.writeFileSync(out, JSON.stringify(manifest, null, 2).replace(/\r\n/g, '\n') + '\n', 'utf8');
console.log('manifest.json written:', out);
console.log('app version:', version, '| runtime version:', runtimeVersion);
console.log('files:', Object.keys(files).length, '| pkg.sha256:', pkg.sha256.slice(0, 16) || '(empty)');
