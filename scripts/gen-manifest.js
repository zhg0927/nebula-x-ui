// 生成在线更新清单 manifest.json
// 用法：node scripts/gen-manifest.js <版本号>
// 输出：项目根/manifest.json，供 GitHub raw / API 访问。
//   - files: 应用代码文件（走 raw 增量下载）
//   - pkg:   完整客户端包（走 Release zip，用于客户端本体更新）；sha256 从已打包的 zip 读取
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const version = process.argv[2] || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const FILES = [
  'main.js', 'preload.js', 'package.json',
  'lib/store.js', 'lib/media.js', 'lib/launcher.js', 'lib/autostart.js', 'lib/updater.js', 'lib/scan-platforms.js',
  'src/index.html', 'src/renderer.js', 'src/styles.css', 'src/pad-art.js',
  'src/assets/logo.png', 'src/assets/intro.mp4',
  'scripts/restore-shell.ps1', 'scripts/restore-shell.vbs'
];

const files = {};
for (const rel of FILES) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) {
    console.warn('[skip] missing:', rel);
    continue;
  }
  const buf = fs.readFileSync(abs);
  files[rel] = {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length
  };
}

// 完整客户端包：优先从 dist 下已打包的 zip 读取哈希与大小
const RELEASE_BASE = 'https://github.com/zhg0927/nebula-x-ui/releases/download';
const zipName = 'NebulaX-UI-' + version + '-portable.zip';
const zipPath = path.join(root, 'dist', zipName);
let pkg = {
  version,
  url: RELEASE_BASE + '/v' + version + '/' + zipName,
  sha256: '',
  size: 0,
  note: '完整客户端包（含 Electron 运行时）'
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
  generatedAt: new Date().toISOString(),
  note: 'NebulaX UI 在线更新清单，由 scripts/gen-manifest.js 生成',
  files,
  pkg
};

const out = path.join(root, 'manifest.json');
fs.writeFileSync(out, JSON.stringify(manifest, null, 2), 'utf8');
console.log('manifest.json written:', out);
console.log('version:', version, 'files:', Object.keys(files).length, 'pkg.sha256:', pkg.sha256.slice(0, 16) || '(empty)');
