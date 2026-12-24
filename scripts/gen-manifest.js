// 生成在线更新清单 manifest.json
// 用法：node scripts/gen-manifest.js <应用版本号>
// 输出：项目根/manifest.json，供 GitHub raw / API 访问。
//
// 版本分两层（关键设计）：
//   - version（应用版本）：来自 package.json / 参数，随应用代码迭代，走增量更新（files 小文件）
//   - msi.version（客户端版本）：来自 client-version.json，只有客户端本体/运行时变化才需要 bump。
//     客户端版本不变时，应用代码再怎么升版本都不会触发 MSI 下载。
//
//   - files: 应用代码文件（走 raw 增量下载，每个文件强制 < 50MB）
//   - msi:   最新客户端 MSI 安装包（走 GitHub Release，仅客户端版本变化时更新）
//   - pkg:   旧版便携 zip 字段，版本固定 0.4.0。保留给 ≤0.5.21 的老客户端做兼容判断，
//            使它们只走增量更新拿到新版 updater，再由新版执行 MSI 覆盖安装。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.argv[2] || pkgJson.version;

// 客户端版本：单独存在 client-version.json，与应用版本解耦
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
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/i18n.js', 'src/pad-art.js', 'src/emu.html',
  'src/assets/logo.png', 'src/assets/controller.png', 'src/assets/intro.mp4', 'src/assets/fonts/SwichFont.ttf',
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

const RELEASE_BASE = 'https://github.com/zhg0927/nebula-x-ui/releases/download';

// 最新客户端 MSI：优先从 dist/msi-info.json（由打包脚本生成）读取实际产物名与哈希，
// 也兼容直接把 dist/NebulaX-UI-<runtimeVersion>.msi 放好后重跑本脚本。
const MSI_INFO = path.join(root, 'dist', 'msi-info.json');
let msi = null;
let msiInfo = null;
try { msiInfo = JSON.parse(fs.readFileSync(MSI_INFO, 'utf8')); } catch (e) {}
const msiVersion = (msiInfo && msiInfo.version) || runtimeVersion;
const msiName = (msiInfo && msiInfo.fileName) || ('NebulaX-UI-' + msiVersion + '.msi');
const msiPath = path.join(root, 'dist', msiName);
if (fs.existsSync(msiPath)) {
  const buf = fs.readFileSync(msiPath);
  msi = {
    version: msiVersion,
    url: RELEASE_BASE + '/v' + msiVersion + '/' + msiName,
    sha256: (msiInfo && msiInfo.sha256) || crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length,
    note: '完整客户端 MSI 安装包，下载后关闭应用并自动覆盖安装'
  };
  console.log('msi found:', msiPath, 'size:', buf.length);
} else {
  console.warn('[warn] MSI not found yet, manifest.msi 暂不写入:', msiPath);
}

// 旧版便携 zip 字段：版本固定 0.4.0，仅供 ≤0.5.21 老客户端增量过渡。
const LEGACY_PKG_VERSION = '0.4.0';
const zipName = 'NebulaX-UI-' + LEGACY_PKG_VERSION + '-portable.zip';
const zipPath = path.join(root, 'dist', zipName);
let pkg = {
  version: LEGACY_PKG_VERSION,
  url: RELEASE_BASE + '/v' + LEGACY_PKG_VERSION + '/' + zipName,
  sha256: '',
  size: 0,
  note: '旧版便携 zip 兼容字段（固定 0.4.0），新客户端以 msi 字段为准'
};
if (fs.existsSync(zipPath)) {
  const buf = fs.readFileSync(zipPath);
  pkg.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  pkg.size = buf.length;
}

const manifest = {
  version,
  runtimeVersion,
  generatedAt: new Date().toISOString(),
  note: 'NebulaX UI 在线更新清单，由 scripts/gen-manifest.js 生成',
  files
};
if (msi) manifest.msi = msi;
manifest.pkg = pkg;

const out = path.join(root, 'manifest.json');
// 强制 LF 换行，保证清单哈希/内容在各平台一致
fs.writeFileSync(out, JSON.stringify(manifest, null, 2).replace(/\r\n/g, '\n') + '\n', 'utf8');
console.log('manifest.json written:', out);
console.log('app version:', version, '| client version:', runtimeVersion);
console.log('files:', Object.keys(files).length, '| msi:', msi ? (msi.version + ' ' + msi.sha256.slice(0, 16)) : '(none)');
