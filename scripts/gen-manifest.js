// 生成增量更新清单 manifest.json
// 用法：node scripts/gen-manifest.js <版本号>
// 输出：项目根/manifest.json，供 Gitee raw 访问；列出需要更新的应用代码文件及其 SHA256。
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

const manifest = {
  version,
  generatedAt: new Date().toISOString(),
  note: 'NebulaX UI 增量更新清单，由 scripts/gen-manifest.js 生成',
  files
};

const out = path.join(root, 'manifest.json');
fs.writeFileSync(out, JSON.stringify(manifest, null, 2), 'utf8');
console.log('manifest.json written:', out);
console.log('version:', version, 'files:', Object.keys(files).length);
