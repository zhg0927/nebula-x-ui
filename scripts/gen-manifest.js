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
//
// 注意：package.json 不能进入 files —— electron-builder 打包时会重写 resources/app/package.json
// （剥离 devDependencies/scripts/build 等开发字段），若按源项目哈希比对，任何 MSI 安装版都会
// 被判定为「有差异」，从而一直提示有更新并在安装时尝试覆盖 package.json。
// 同理 scripts/restore-shell.* 由 lib/autostart.js 动态生成到用户数据目录，不属于安装目录文件。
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
  'app-version.json',
  'main.js', 'preload.js', 'emu-preload.js',
  'lib/store.js', 'lib/media.js', 'lib/launcher.js', 'lib/autostart.js', 'lib/systemtime.js', 'lib/systempanel.js', 'lib/updater.js', 'lib/scan-platforms.js', 'lib/store-online.js', 'lib/pc-store.js', 'lib/pc-downloader.js', 'lib/cores.js', 'lib/paths.js', 'lib/apps.js',
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/nebula-theme.css', 'src/nebula-pages.css', 'src/nebula-themes.css', 'src/i18n.js', 'src/pad-art.js', 'src/pad-profiles.js', 'src/emu.html',
  'src/assets/logo.png', 'src/assets/controller.png', 'src/assets/intro.mp4', 'src/assets/fonts/SwichFont.ttf',
  'src/assets/wallpaper-nebula.jpg', 'src/assets/nx-controller-hero.png', 'src/assets/about-device.png',
  'src/assets/nx-preview-screen.png', 'src/assets/nx-controller-panel.png',
  'src/assets/icon.svg', 'src/assets/icon-1024.png', 'src/assets/icon-256.png', 'src/assets/icon.ico',
  'ejs/loader.js', 'ejs/emulator.min.js', 'ejs/emulator.min.css', 'ejs/emulator.css',
  'ejs/compression/extract7z.js', 'ejs/compression/extractzip.js', 'ejs/compression/libunrar.js', 'ejs/compression/libunrar.wasm',
  'ejs/localization/zh-CN.json',
  'tools/legendary.exe.part1', 'tools/legendary.exe.part2', 'tools/legendary.exe.part3', 'tools/wifi-radio.exe'
];

// 独立应用版本文件：随增量更新下发，供 UI 显示与更新版本比对。
// 不能直接改 resources/app/package.json（electron-builder 会重写，且把它列入清单会导致安装版误报更新）。
fs.writeFileSync(path.join(root, 'app-version.json'),
  JSON.stringify({ version }, null, 2).replace(/\r\n/g, '\n') + '\n', 'utf8');

// 自动纳入 nebula-x 设计图标集（48 个 64px 透明 PNG，总计约 200KB）
const iconDir = path.join(root, 'src/assets/nx-icons');
if (fs.existsSync(iconDir)) {
  for (const group of fs.readdirSync(iconDir)) {
    const gdir = path.join(iconDir, group);
    if (!fs.statSync(gdir).isDirectory()) continue;
    for (const name of fs.readdirSync(gdir)) {
      if (!name.toLowerCase().endsWith('.png')) continue;
      FILES.push('src/assets/nx-icons/' + group + '/' + name);
    }
  }
}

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

// 完整客户端包：纯净版 MSI，由 GitHub Release 分发。
// 注意：自动更新器的完整包更新流程仅支持 zip 覆盖安装，不处理 MSI；
// 因此 pkg.url 留空，避免旧客户端把 MSI 当 zip 解压，MSI 信息单独放在 installer 字段。
const RELEASE_BASE = 'https://github.com/zhg0927/nebula-x-ui/releases/download';
const msiName = 'NebulaX-UI-' + runtimeVersion + '.msi';
// 不在清单中记录 MSI 自身哈希：manifest.json 会打包进 MSI，自引用会导致每次打包哈希变化。
// MSI 的 SHA256 在 GitHub Release 说明中公布。
const installer = {
  name: msiName,
  url: RELEASE_BASE + '/v' + runtimeVersion + '/' + msiName
};

const pkg = {
  version: runtimeVersion,
  url: '',
  sha256: '',
  size: 0,
  note: '完整客户端请从 GitHub Release v' + runtimeVersion + ' 下载 ' + msiName + ' 安装；自动更新仅推送增量文件'
};

const manifest = {
  version,
  runtimeVersion,
  generatedAt: new Date().toISOString(),
  note: 'NebulaX UI 在线更新清单，由 scripts/gen-manifest.js 生成',
  files,
  pkg,
  installer
};

const out = path.join(root, 'manifest.json');
// 强制 LF 换行，保证清单哈希/内容在各平台一致
fs.writeFileSync(out, JSON.stringify(manifest, null, 2).replace(/\r\n/g, '\n') + '\n', 'utf8');
console.log('manifest.json written:', out);
console.log('app version:', version, '| runtime version:', runtimeVersion);
console.log('files:', Object.keys(files).length, '| pkg.sha256:', pkg.sha256.slice(0, 16) || '(empty)');
