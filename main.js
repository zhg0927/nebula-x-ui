const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, protocol, globalShortcut, shell, safeStorage } = require('electron');
const { exec, execFile, execFileSync } = require('child_process');

// Windows 全屏应用会触发 ms-gamingoverlay（Xbox Game Bar）协议；若系统组件缺失会弹
// 「需要使用新应用以打开此 ms-gamingoverlay 链接」。本进程被注册为静默占位处理器。
if (process.argv.includes('--noop-protocol')) {
  app.exit(0);
}

// 防止个别异步事件回调异常直接导致整个客户端闪退
process.on('uncaughtException', (e) => console.error('[uncaught]', (e && e.stack) || e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', (e && e.stack) || e));

// 固定数据目录名，避免产品改名导致已有游戏库/素材"消失"；旧目录数据自动迁移
const DATA_DIR_NAME = 'nebulax-ui';
const LEGACY_DATA_DIR_NAME = 'handheld-frontend';
const appDataRoot = app.getPath('appData');
const newDataDir = path.join(appDataRoot, DATA_DIR_NAME);
const legacyDataDir = path.join(appDataRoot, LEGACY_DATA_DIR_NAME);
if (!fs.existsSync(newDataDir)) fs.mkdirSync(newDataDir, { recursive: true });
app.setPath('userData', newDataDir);
app.setName('NebulaX UI');
app.setAppUserModelId('com.nebulax.ui');
// 进程标题同步为软件名（部分进程查看工具/任务管理器列会读取该值）
try { process.title = 'NebulaX UI'; } catch (e) { /* ignore */ }
if (fs.existsSync(legacyDataDir) && path.resolve(legacyDataDir) !== path.resolve(newDataDir)) {
  const copyIfAbsent = (name) => {
    const src = path.join(legacyDataDir, name);
    const dst = path.join(newDataDir, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try { fs.copyFileSync(src, dst); } catch (e) { console.error('[migrate]', name, e.message); }
    }
  };
  copyIfAbsent('games.json');
  copyIfAbsent('settings.json');
  for (const folder of ['media', 'scripts']) {
    const src = path.join(legacyDataDir, folder);
    const dst = path.join(newDataDir, folder);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try { fs.cpSync(src, dst, { recursive: true }); } catch (e) { console.error('[migrate]', folder, e.message); }
    }
  }
  console.log('[migrate] legacy data from', legacyDataDir);
}

// 应用版本优先取随增量更新下发的 app-version.json；
// packaged package.json 不会被增量更新覆盖，仅作为兜底（即完整客户端包版本）。
function appVersion() {
  try {
    const f = path.join(app.getAppPath(), 'app-version.json');
    if (fs.existsSync(f)) {
      const v = (JSON.parse(fs.readFileSync(f, 'utf8')).version || '').trim();
      if (v) return v;
    }
  } catch (e) { /* ignore */ }
  return app.getVersion();
}

const paths = require('./lib/paths');
const store = require('./lib/store');
const media = require('./lib/media');
const storeOnline = require('./lib/store-online');
const pcStore = require('./lib/pc-store');
const cores = require('./lib/retroarch');
const launcher = require('./lib/launcher');
const autostart = require('./lib/autostart');
const systemtime = require('./lib/systemtime');
const systempanel = require('./lib/systempanel');
const updater = require('./lib/updater');
const scanPlatforms = require('./lib/scan-platforms');
const apps = require('./lib/apps');

// GitHub raw 更新源默认地址（设置页可覆盖）。格式：
// https://raw.githubusercontent.com/<用户>/<仓库>/<分支>
const DEFAULT_UPDATE_URL = 'https://raw.githubusercontent.com/zhg0927/nebula-x-ui/master';

let win = null;

// 把全屏前端可靠恢复到前台：游戏（尤其 RetroArch 全屏）关闭后，Windows 会把焦点交给桌面或其他窗口，
// 仅 restore/show/focus 可能被系统前台锁拦截（窗口已显示但压在下面）。短暂置顶再取消以强制抢到 Z 序顶部。
function bringFront() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setAlwaysOnTop(true);
  win.focus();
  setTimeout(() => {
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(false);
      if (!win.isFocused()) win.focus();
    }
  }, 350);
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { bypassCSP: true, supportFetchAPI: true, standard: true } },
  { scheme: 'storecover', privileges: { bypassCSP: true, supportFetchAPI: true, standard: true } },
  { scheme: 'appicon', privileges: { bypassCSP: true, supportFetchAPI: true, standard: true } }
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    bringFront();
  });
}

function toast(message) {
  if (win && !win.isDestroyed()) win.webContents.send('app:toast', { message });
}

// 游戏库素材自动补全：PlayRetroHub 源站下，旧下载的条目缺封面/截图或只有短简介时后台补齐并通知界面刷新
function kickLibraryRepair() {
  setTimeout(async () => {
    try {
      const cfg = store.getSettings();
      const notify = payload => {
        if (win && !win.isDestroyed()) win.webContents.send('library:updated', payload || {});
      };
      // 先把 PlayRetroHub 旧索引里按 slug 拼接导致 404 的封面换成源站目录里的真实封面，再修复库内旧游戏素材
      try { await storeOnline.repairPrhCovers(cfg, notify); } catch (e) { /* 下次启动再试 */ }
      try { await storeOnline.repairLibrary(cfg, notify); } catch (e) { /* 后台静默失败，下次再试 */ }
    } catch (e) { /* ignore */ }
  }, 1500);
}

// 不展示 Windows 系统通知（避免通知中心显示默认 Electron 发布者）
function notify(title, body) { /* 已禁用系统通知 */ }

function createWindow() {
  const forced = process.env.HF_DEBUG_SIZE;
  const size = forced ? forced.split('x').map(Number) : null;
  win = new BrowserWindow({
    width: size ? size[0] : 1280,
    height: size ? size[1] : 720,
    fullscreen: !size,
    frame: false,
    backgroundColor: '#0d0f14',
    icon: path.join(__dirname, 'src/assets/icon-1024.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });

  if (process.env.HF_DEBUG) {
    console.log('[UD]', store.dataDir());
    win.webContents.on('console-message', (_, level, message) => console.log('[CONSOLE]', level, message));
    win.webContents.on('render-process-gone', (_, details) => console.log('[RENDER_GONE]', JSON.stringify(details)));
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      // 调试截图前先跳过片头动画，避免遮挡（HF_DEBUG_INTRO=1 时保留动画用于验证）
      if (!process.env.HF_DEBUG_INTRO) {
        try { await win.webContents.executeJavaScript('if (typeof finishIntro === "function") finishIntro();'); } catch (e) {}
      }
      await new Promise(r => setTimeout(r, 750));
      const view = process.env.HF_DEBUG_VIEW;
      if (view) {
        try {
          await win.webContents.executeJavaScript('document.querySelector(\'.nav-item[data-view="' + view + '"]\').click()');
          await new Promise(r => setTimeout(r, 600));
        } catch (e) {
          console.log('[VIEW_ERR]', e.message);
        }
      }
      const js = process.env.HF_DEBUG_JS;
      if (js) {
        try {
          await win.webContents.executeJavaScript(js);
          await new Promise(r => setTimeout(r, 350));
        } catch (e) {
          console.log('[JS_ERR]', e.message);
        }
      }
      try {
        const text = await win.webContents.executeJavaScript('document.body.innerText');
        console.log('[DOM]', text.slice(0, 600).replace(/\s+/g, ' '));
      } catch (e) {
        console.log('[DOM_ERR]', e.message);
      }
      try {
        const shot = await win.webContents.capturePage();
        fs.writeFileSync(path.join(__dirname, process.env.HF_DEBUG_SHOT || 'preview.png'), shot.toPNG());
      } catch (e) {
        console.log('[SHOT_ERR]', e.message);
      }
    }, 1200));
  }

  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.once('ready-to-show', () => bringFront());
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  // 开启桌面模式无硬件键盘时自动显示触摸键盘，保证触摸点击文本输入域可原生唤起
  try {
    execFileSync('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\TabletTip\\1.7',
      '/v', 'EnableDesktopModeAutoInvoke', '/t', 'REG_DWORD', '/d', '1', '/f'],
    { windowsHide: true, timeout: 3000 });
  } catch (e) { /* 忽略系统策略限制 */ }
  // 确保 TabTip 后台服务常驻（仅启动进程，不主动弹面板）
  try {
    const tabtip = path.join(process.env.ProgramFiles || 'C:\\Program Files',
      'Common Files', 'microsoft shared', 'ink', 'TabTip.exe');
    if (fs.existsSync(tabtip)) {
      exec('tasklist.exe /FI "IMAGENAME eq TabTip.exe" /NH', { windowsHide: true }, (err, stdout) => {
        if (err || !/tabtip\.exe/i.test(stdout || '')) {
          try { exec('"' + tabtip + '"', { windowsHide: false }); } catch (e) {}
        }
      });
    }
  } catch (e) { /* 忽略 */ }

  protocol.registerFileProtocol('media', (request, callback) => {
    try {
      const u = new URL(request.url);
      const id = decodeURIComponent(u.hostname);
      const type = u.pathname.replace(/^\//, '').split('?')[0];
      const file = store.mediaPath(id, type);
      if (file) callback({ path: file });
      else callback({ error: -6 });
    } catch (e) {
      callback({ error: -6 });
    }
  });

  // 商店封面：storecover://<hash>.jpg -> 下载目录/StoreCovers/<hash>.jpg（旧目录兜底）
  protocol.registerFileProtocol('storecover', (request, callback) => {
    try {
      const name = decodeURIComponent(new URL(request.url).hostname);
      if (!/^[0-9a-f]{20}\.(webp|png|jpg)$/.test(name)) return callback({ error: -6 });
      const file = paths.firstExisting('covers', name);
      if (file) callback({ path: file });
      else callback({ error: -6 });
    } catch (e) {
      callback({ error: -6 });
    }
  });

  // 我的应用图标：appicon://<id>.png -> userData/app-icons/<id>.png
  protocol.registerFileProtocol('appicon', (request, callback) => {
    try {
      const name = decodeURIComponent(new URL(request.url).hostname);
      if (!/^[a-z0-9_-]+\.png$/i.test(name)) return callback({ error: -6 });
      const file = path.join(apps.iconDir(), name);
      if (fs.existsSync(file)) callback({ path: file });
      else callback({ error: -6 });
    } catch (e) {
      callback({ error: -6 });
    }
  });

  // 启动自恢复：若上次更新脚本因文件占用/被中断未落地，用 Node 自身补齐差异文件。
  // 必须在 createWindow 之前同步完成，确保窗口加载到的是最新文件。
  try {
    const rec = updater.recoverPendingOnStartup();
    if (rec && rec.recovered) {
      console.log('[update] startup recovered files:', rec.files.join(', '));
      // 清除 FAILED 标记，改为成功版本，避免“已更新”提示反复出现
      try {
        const fs = require('fs');
        const path = require('path');
        const mf = path.join(updater.pendingDir(), 'applied.marker');
        fs.writeFileSync(mf, rec.version || 'recovered', 'utf8');
      } catch (e) {}
    }
    if (rec && rec.errors && rec.errors.length) {
      console.error('[update] startup recover errors:', rec.errors.join(' | '));
    }
  } catch (e) {
    console.error('[update] recoverPendingOnStartup failed:', e.message);
  }

  createWindow();
  // 启动后在后台补齐已下载怀旧游戏的封面/截图/中文资料（仅 PlayRetroHub 源站生效）
  kickLibraryRepair();

  // 启动后台自动检查更新：延迟 6 秒，避免与片头动画/启动争抢资源
  if (app.isPackaged && !process.env.HF_DEBUG) {
    setTimeout(async () => {
      try {
        const r = await updater.checkForUpdate(updateUrl(), appVersion());
        if (r.ok && r.hasUpdate) {
          let msg;
          if (r.clientUpdate) {
            msg = '发现客户端新版本 ' + r.clientUpdate.version + '（含程序本体）';
          } else if (r.versionChanged) {
            msg = '发现新版本（' + r.currentVersion + ' → ' + r.remoteVersion + '）';
          } else {
            msg = '检测到本地文件与云端不一致';
          }
          toast(msg + '，请在 设置 → 在线更新 中下载');
        }
      } catch (e) { /* 静默失败，不打扰用户 */ }
    }, 6000);
  }

  globalShortcut.register('Ctrl+Alt+D', () => {
    if (win) win.hide();
    toast('已返回桌面，按 Ctrl+Alt+F 回到前端');
  });
  globalShortcut.register('Ctrl+Alt+F', () => {
    bringFront();
  });
  globalShortcut.register('Ctrl+Alt+E', () => {
    launcher.openExplorer();
    toast('已启动 explorer.exe');
  });
  globalShortcut.register('Ctrl+Alt+X', () => app.quit());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  // 若亮度采用 Gamma 软件兜底，退出时恢复默认曲线，避免系统画面残留偏暗
  try { systempanel.displayRestore(); } catch (e) { /* ignore */ }
  try { systempanel.audioWatchStop(); } catch (e) { /* ignore */ }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('games:get', () => store.getGames());
ipcMain.handle('games:save', (_, games) => {
  store.saveGames(games);
  return { ok: true };
});

ipcMain.handle('settings:get', () => store.getSettings());
ipcMain.handle('settings:save', (_, settings) => {
  const prev = store.getSettings().downloadDir || '';
  const prevLang = store.getSettings().language || 'zh-CN';
  store.saveSettings(settings);
  // 下载目录变化：清路径与各模块目录缓存，使新目录立即生效
  if ((settings.downloadDir || '') !== prev) {
    paths.reset();
    storeOnline.resetDirs();
    cores.resetDirs();
  }
  // 界面语言变化：后台按新语言重译已同步的 PC 商店游戏名（不重新拉取账号数据）
  if (settings.language && settings.language !== prevLang) {
    setImmediate(() => { Promise.resolve(pcStore.relocalizeLibrary()).catch(() => {}); });
  }
  return { ok: true };
});

// 下载目录信息（设置页展示 + 选择后校验）
ipcMain.handle('paths:info', () => paths.info());
ipcMain.handle('paths:reset', () => { paths.reset(); storeOnline.resetDirs(); cores.resetDirs(); return { ok: true }; });

ipcMain.handle('dialog:file', async (_, options) => {
  const result = await dialog.showOpenDialog(win, {
    title: (options && options.title) || '选择文件',
    filters: (options && options.filters) || [{ name: '可执行文件', extensions: ['exe', 'lnk', 'bat', 'cmd'] }],
    properties: ['openFile']
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('dialog:folder', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '选择游戏文件夹',
    properties: ['openDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});

// 扫描本机 Steam / Epic 已安装游戏（纯本地，不联网、无需凭据）
ipcMain.handle('games:scan-platforms', (_, options) => {
  try { return scanPlatforms.scanAll(options || {}); }
  catch (e) { return { ok: false, steam: { ok: false, error: e.message, count: 0 }, epic: { ok: false, error: e.message, count: 0 }, games: [] }; }
});

// 我的应用：本机 EXE 应用管理
ipcMain.handle('apps:list', async () => {
  try { return { ok: true, apps: await apps.list() }; }
  catch (e) { return { ok: false, error: e.message, apps: [] }; }
});
ipcMain.handle('apps:import', async () => {
  try {
    const res = await dialog.showOpenDialog(win, {
      title: '导入本机 EXE 应用',
      defaultPath: 'C:\\',
      filters: [{ name: '可执行文件', extensions: ['exe'] }],
      properties: ['openFile', 'multiSelections']
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    return await apps.importFiles(res.filePaths);
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('apps:restore', async () => {
  try { return await apps.restoreDefaults(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('apps:remove', (_, id) => {
  try { return apps.remove(id); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('apps:launch', (_, id) => {
  try { return apps.launch(id, notify); }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('games:export', async (_, games) => {
  const result = await dialog.showSaveDialog(win, {
    title: '导出游戏库',
    defaultPath: 'nebulax-games.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (result.canceled) return { ok: false };
  fs.writeFileSync(result.filePath, JSON.stringify(games, null, 2), 'utf8');
  return { ok: true, path: result.filePath };
});

ipcMain.handle('games:import', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: '导入游戏库 JSON',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (result.canceled) return { ok: false };
  try {
    const list = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
    if (!Array.isArray(list)) throw new Error('文件格式不正确');
    return { ok: true, games: list };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 本地导入游戏：PC 可执行文件及全部受支持的怀旧 ROM 格式（可多选或选文件夹）
const IMPORT_EXTS = new Set([
  'exe', 'bat', 'cmd', 'lnk',
  'zip', '7z', 'nes', 'fds', 'unf', 'sfc', 'smc', 'swc', 'fig',
  'md', 'gen', 'gb', 'gbc', 'sgb', 'gba', 'n64', 'z64', 'v64',
  'nds', 'dsi', 'cue', 'bin', 'chd', 'pbp', 'toc', 'm3u',
  'iso', 'cso', 'pce', 'sgx'
]);
function collectImportFiles(dir, out, depth) {
  if (depth > 3 || out.length >= 300) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    if (out.length >= 300) break;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectImportFiles(full, out, depth + 1);
    else if (ent.isFile() && IMPORT_EXTS.has(path.extname(ent.name).slice(1).toLowerCase())) out.push(full);
  }
}
ipcMain.handle('games:pick-import', async (_, mode) => {
  const isFolder = mode === 'folder';
  const isSingle = mode === 'single';
  const exts = Array.from(IMPORT_EXTS);
  const opts = {
    title: '导入游戏',
    properties: isFolder ? ['openDirectory'] : (isSingle ? ['openFile'] : ['openFile', 'multiSelections'])
  };
  if (!isFolder) {
    opts.filters = [
      { name: '所有支持的游戏', extensions: exts },
      { name: 'PC 游戏', extensions: ['exe', 'bat', 'cmd', 'lnk'] },
      { name: '怀旧游戏 ROM', extensions: exts.filter(e => !['exe', 'bat', 'cmd', 'lnk'].includes(e)) },
      { name: '所有文件', extensions: ['*'] }
    ];
  }
  const result = await dialog.showOpenDialog(win, opts);
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const files = [];
  if (isFolder) collectImportFiles(result.filePaths[0], files, 0);
  else for (const f of result.filePaths) {
    if (IMPORT_EXTS.has(path.extname(f).slice(1).toLowerCase())) files.push(f);
  }
  return { ok: true, files };
});

// 本地导入后的资料下载：模拟器游戏复用怀旧游戏商店下载完毕入库时的逻辑，
// PC 游戏复用 PC 游戏商店下载完毕入库时的逻辑，保证与商店入库完全一致。
ipcMain.handle('import:fetch-media', async (_, game, settings, lang) => {
  try {
    const cfg = settings || store.getSettings();
    const g = game || {};
    const targetLang = lang || media.readLanguage(cfg);
    const target = store.getGames().find(x => x.id === g.id);
    if (!target) return { ok: false, error: '游戏未在库中找到' };
    const isRetro = !!(target.platformId && cores.PLATFORM_CORES[target.platformId]);
    if (isRetro) {
      // 与怀旧游戏商店「下载完毕入库」走同一条资料链路：按用户输入名定位商店条目，
      // 复用 retroMediaOpts（源站简体中文简介 + 英文 slug 对齐 IGDB/Steam 素材与截图），
      // 仅保留用户手动输入的游戏名不改；未命中商店条目时同样走商店自带回退流程。
      const item = await storeOnline.findStoreItemByName(target.name, targetLang);
      const retroOpts = Object.assign({ keepName: true, localImport: true, kind: 'retro' },
        item ? storeOnline.retroMediaOpts(item, targetLang) : {});
      const r = await storeOnline.fetchAndApplyRetroMedia(target, cfg, targetLang, null, retroOpts);
      // PlayRetroHub 源站下再用官网封面/截图与完整中文资料兜底（与商店下载、详情页「下载素材」一致）
      const after = await storeOnline.afterPrhBundle(target, cfg, targetLang,
        { okCount: r.okCount || 0, descOk: !!r.descOk, ok: !!r.mediaOk });
      const okCount = Math.max(r.okCount || 0, (after && after.okCount) || 0);
      const descOk = !!(r.descOk || (after && after.descOk));
      return { ok: !!(r.mediaOk || (after && after.okCount)), path: 'retro', ...r, okCount, descOk };
    }
    // PC 游戏与 PC 商店入库走同一条资料链路：先按输入名解析 Steam 官方英文名/appId，
    // 再由 fetchAndApplyMedia 走完整 Steam + IGDB 素材/截图流程，保留用户原名。
    const job = { phase: 'media', okCount: 0, warn: '' };
    const resolved = await pcStore.resolveImportMediaName(target.name, targetLang);
    await pcStore.fetchAndApplyMedia(target, job, cfg, targetLang,
      Object.assign({ keepName: true }, resolved));
    return { ok: !job.warn && !!job.okCount, path: 'pc', okCount: job.okCount || 0, warn: job.warn || '' };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
});

ipcMain.handle('games:export:path', (_, games, target) => {
  try {
    fs.writeFileSync(target, JSON.stringify(games, null, 2), 'utf8');
    return { ok: true, path: target };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('games:import:path', (_, source) => {
  try {
    const list = JSON.parse(fs.readFileSync(source, 'utf8'));
    if (!Array.isArray(list)) throw new Error('文件格式不正确');
    return { ok: true, games: list };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 启动模拟器游戏：RetroArch 原生后端 + 按 UI 手柄映射生成的临时 cfg + 本地 ROM
async function launchEmulator(game) {
  const resolved = cores.resolveForPlatform(game.platformId);
  if (!resolved) return { ok: false, error: '未知的游戏主机类型: ' + (game.platformId || '') };
  const launchStatus = (text) => {
    if (win && !win.isDestroyed()) win.webContents.send('launch:status', text);
  };
  // 自动安装本体/核心的 jobId 告知前端，纳入跨页面常驻进度跟踪；下载完全在主进程后台执行，
  // 切换页面不会取消或暂停，直到本体与核心就绪后继续启动游戏
  const stamp = Date.now().toString(36);
  const runtimeJob = 'auto-runtime-' + stamp;
  const coreJob = 'auto-core-' + stamp;
  if (win && !win.isDestroyed()) {
    win.webContents.send('launch:jobs', { runtimeJob, coreJob, core: resolved.core });
  }
  // 首次游玩自动安装 RetroArch 本体，做到「打开就玩」
  if (!cores.runtimeStatus().ok) {
    launchStatus('首次运行：正在安装 RetroArch 运行环境（约 61MB），请稍候');
    const ins = await cores.installRuntime(false, runtimeJob);
    if (!ins.ok) {
      return { ok: false, error: 'RetroArch 运行环境安装失败：' + (ins.error || '请到 设置 → 模拟器配置 重试') };
    }
  }
  if (!resolved.status.upToDate) {
    launchStatus('首次运行：正在下载「' + resolved.core + '」核心，请稍候');
    const ens = await cores.ensureCore(resolved.core, coreJob);
    if (!ens.ok) {
      return { ok: false, error: '核心「' + resolved.core + '」准备失败：' + (ens.error || '请到 设置 → 模拟器配置 下载') };
    }
  }
  launchStatus('正在启动游戏，请稍后');
  const emuSettings = store.getSettings();
  const cfgPath = cores.writeRuntimeConfig(emuSettings.emuBindings);
  const coreDll = cores.coreStatus(resolved.core).path;
  const info = launcher.launch({
    exePath: cores.runtimeStatus().exe,
    args: ['-L', coreDll, '--config', cfgPath, game.exePath],
    cwd: cores.dirs().ra
  }, ({ minutes, error }) => {
    const games = store.getGames();
    const target = games.find(g => g.id === game.id);
    if (target) {
      target.lastPlayed = Date.now();
      target.playtimeMinutes = (target.playtimeMinutes || 0) + minutes;
      target.launchCount = (target.launchCount || 0) + 1;
      store.saveGames(games);
    }
    bringFront();
    if (win && !win.isDestroyed()) win.webContents.send('game:exited', { id: game.id, minutes, error });
    if (!error) notify('游戏已关闭', (game.name || '游戏') + ' 本次游玩约 ' + minutes + ' 分钟');
  }, () => {
    // RetroArch 进程真正启动后才通知前端停止转圈并隐藏 UI 前端
    if (win && !win.isDestroyed()) win.webContents.send('game:started', { id: game.id });
  });
  return { ok: true, pid: info.pid, emu: true, core: resolved.core };
}

ipcMain.handle('game:launch', async (_, game) => {
  if (!game || !game.exePath) return { ok: false, error: '未配置启动路径' };
  if (!fs.existsSync(game.exePath)) return { ok: false, error: '找不到可执行文件: ' + game.exePath };

  // 模拟器游戏（商店下载的 ROM）走内核启动；PC 游戏走原模式
  if (game.platformId && cores.PLATFORM_CORES[game.platformId]) {
    return await launchEmulator(game);
  }

  const info = launcher.launch(game, ({ minutes, error }) => {
    const games = store.getGames();
    const target = games.find(g => g.id === game.id);
    if (target) {
      target.lastPlayed = Date.now();
      target.playtimeMinutes = (target.playtimeMinutes || 0) + minutes;
      target.launchCount = (target.launchCount || 0) + 1;
      store.saveGames(games);
    }
    bringFront();
    if (win && !win.isDestroyed()) {
      win.webContents.send('game:exited', { id: game.id, minutes, error });
    }
    if (!error) notify('游戏已关闭', (game.name || '游戏') + ' 本次游玩约 ' + minutes + ' 分钟');
  }, () => {
    // 游戏进程真正启动后才通知前端停止转圈并隐藏 UI 前端
    if (win && !win.isDestroyed()) win.webContents.send('game:started', { id: game.id });
  });

  return { ok: true, pid: info.pid };
});

ipcMain.handle('media:download', async (_, game, settings, source, types) => {
  try {
    const results = await media.downloadFor(game, settings, source, types);
    return { ok: true, results };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 统一资料下载：当前游戏名优先 -> 英文名兜底 -> 全部资料翻译为所选语言后返回
ipcMain.handle('media:bundle', async (_, game, settings, lang, opts) => {
  try {
    const cfg = settings || store.getSettings();
    const useLang = lang || cfg.language;
    const extra = await storeOnline.retroOptsForGame(game || {}, cfg, useLang);
    const merged = Object.assign({}, opts || {}, extra || {});
    const b = await media.fetchGameBundle(game || {}, cfg, useLang, null, merged);
    return await storeOnline.afterPrhBundle(game || {}, cfg, useLang, b);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('media:description', async (_, game, lang) => {
  try {
    return await media.fetchDescription(game || {}, lang || store.getSettings().language);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 游戏详情元数据（发行日期/开发商/发行商/类型/分级/评分/链接/截图）
ipcMain.handle('media:details', async (_, game, lang) => {
  try {
    return await media.fetchGameDetails(game || {}, lang || store.getSettings().language);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('system:open-url', async (_, url) => {
  try {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: '只允许打开 http/https 链接' };
    await shell.openExternal(u);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 游戏名双向翻译：详情页下载素材时「显示名→英文→下载→英文名→所选语言」
ipcMain.handle('media:translate', async (_, text, from, to) => {
  try {
    return { ok: true, text: await media.translateName(text, from, to) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---------- 在线游戏商店 ----------
ipcMain.handle('store:status', () => storeOnline.status());
ipcMain.handle('store:categories', () => storeOnline.categoryCounts());
ipcMain.handle('search:match-initials', (_, names, q) =>
  (Array.isArray(names) ? names : []).map(n => media.matchesInitialsQuery(n, q)));
ipcMain.handle('store:list', (_, platform, q, page, pageSize, sort) => storeOnline.listItems(platform, q, page, pageSize, sort));
ipcMain.handle('store:build', async (_, source, mode) => {
  try {
    const r = await storeOnline.build(source, mode);
    // 更新游戏库后，把游戏库里已有的旧下载条目按新索引自动补齐封面/截图/中文资料
    if (r && !r.error) kickLibraryRepair();
    return r;
  }
  catch (e) { return { building: false, error: e.message }; }
});
ipcMain.handle('store:build-progress', () => storeOnline.status());
ipcMain.handle('store:cover', async (_, url) => {
  try { return { ok: true, ...(await storeOnline.proxyCover(url, store.getSettings())) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('store:detail', async (_, slug, platform) => {
  try { return await storeOnline.detailItem(slug, platform, store.getSettings()); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('store:download', (_, slug, platform) => {
  try { return { ok: true, ...storeOnline.startDownload(slug, platform, store.getSettings()) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('store:progress', (_, job) => storeOnline.progress(job));
ipcMain.handle('store:remove-index', (_, slug, platform) => {
  try { return storeOnline.removeIndexItem(slug, platform); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('store:clear-index', () => {
  try { return storeOnline.clearIndex(); }
  catch (e) { return { ok: false, error: e.message }; }
});

// ---------- PC 游戏商店（Steam / Epic 账号登录与游戏库）
ipcMain.handle('pcstore:status', () => pcStore.status());
ipcMain.handle('pcstore:local-steam', () => pcStore.localSteamAccount());
ipcMain.handle('pcstore:steam-login', async (_, apiKey) => {
  try { return await pcStore.startSteamLogin(apiKey); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:steam-callback', (_, url, apiKey) => {
  try { return pcStore.submitSteamCallbackUrl(url, apiKey); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:steam-save', (_, steamid, apiKey) => {
  try { return pcStore.saveSteamAccount(steamid, apiKey); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:steam-verify-key', async (_, apiKey, steamid) => {
  try { return await pcStore.verifySteamKey(apiKey, steamid); }
  catch (e) { return { ok: false, valid: false, name: '', reason: e.message }; }
});
ipcMain.handle('pcstore:epic-login', async () => {
  try { return await pcStore.startEpicLogin(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:epic-callback', async (_, url) => {
  try { return await pcStore.submitEpicCallbackUrl(url); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:epic-code', async (_, code) => {
  try { return await pcStore.loginEpicCode(code); }
  catch (e) { return { ok: false, error: e.message }; }
});
// Steam 内置下载凭据：用系统级加密（Windows DPAPI）保存，不存明文，退出 Steam 账号时一并清除
const steamCredsFile = () => path.join(store.dataDir(), 'pc-steam-creds.json');
function readSteamCreds() {
  try {
    const d = JSON.parse(fs.readFileSync(steamCredsFile(), 'utf8'));
    if (!d || !d.user || !d.pass || !safeStorage.isEncryptionAvailable()) return null;
    const username = safeStorage.decryptString(Buffer.from(d.user, 'base64'));
    const password = safeStorage.decryptString(Buffer.from(d.pass, 'base64'));
    return username && password ? { username, password } : null;
  } catch (e) { return null; }
}
function saveSteamCreds(username, password) {
  if (!username || !password) return { ok: false, error: '账号或密码为空' };
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: '系统加密不可用' };
  const d = {
    user: safeStorage.encryptString(String(username)).toString('base64'),
    pass: safeStorage.encryptString(String(password)).toString('base64')
  };
  fs.writeFileSync(steamCredsFile(), JSON.stringify(d), 'utf8');
  return { ok: true };
}
function clearSteamCreds() {
  try { fs.unlinkSync(steamCredsFile()); } catch (e) { /* ignore */ }
  return { ok: true };
}
ipcMain.handle('pcstore:steam-creds-get', () => readSteamCreds());
ipcMain.handle('pcstore:steam-creds-save', (_, username, password) => {
  try { return saveSteamCreds(username, password); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:steam-creds-clear', () => clearSteamCreds());
ipcMain.handle('pcstore:logout', (_, platform) => {
  if (platform === 'steam' || !platform) clearSteamCreds();
  return pcStore.logout(platform);
});
ipcMain.handle('pcstore:sync', async () => {
  try { return await pcStore.syncLibrary(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:list', (_, platform, q, installedOnly, page, pageSize, sort) => pcStore.listItems(platform, q, installedOnly, page, pageSize, sort));
ipcMain.handle('pcstore:cover', async (_, url) => {
  try { return { ok: true, ...(await pcStore.proxyCover(url)) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:download', (_, id, opt) => {
  try { return { ok: true, ...pcStore.startDownload(id, store.getSettings(), opt) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:cancel', (_, job) => {
  try { return { ok: pcStore.cancelDownload(job) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:guard', (_, job, code) => {
  try { return { ok: pcStore.submitGuard(job, code) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:downloader-status', () => pcStore.downloaderStatus());
ipcMain.handle('pcstore:steam-client-status', () => pcStore.steamClientStatus());
ipcMain.handle('pcstore:steam-client-install', async (_, appId, name) => {
  try { return await pcStore.steamClientInstall(appId, name); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:steam-client-open', async () => {
  try {
    const st = pcStore.steamClientStatus();
    if (!st.installed) return { ok: false, error: '未检测到本机 Steam 客户端' };
    await shell.openPath(st.exe);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:epic-client-status', () => pcStore.epicClientStatus());
ipcMain.handle('pcstore:epic-client-open', async () => {
  try { return await pcStore.epicClientOpen(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:epic-client-install', async (_, app, name) => {
  try { return await pcStore.epicClientInstall(app, name); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:import-installed', async (_, id) => {
  try { return await pcStore.importInstalled(id, store.getSettings()); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:import-downloaded', async () => {
  try { return await pcStore.importDownloadedGames(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:progress', (_, job) => pcStore.progress(job));
ipcMain.handle('pcstore:remove-index', (_, id) => {
  try { return pcStore.removeLibraryItem(id); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('pcstore:clear-library', () => {
  try { return pcStore.clearLibrary(); }
  catch (e) { return { ok: false, error: e.message }; }
});

// ---------- 模拟器内核（RetroArch 原生后端） ----------
ipcMain.handle('cores:install-runtime', async (_, force) => {
  try { return await cores.installRuntime(!!force); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('cores:status', () => cores.status());
ipcMain.handle('cores:set-default', (_, platform, core) => {
  try { return cores.setDefault(platform, core); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('cores:download', async (_, core, force) => {
  try { return await cores.downloadCore(core, !!force); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('cores:download-many', (_, list, force) => cores.downloadMany(list, !!force));
ipcMain.handle('cores:progress', (_, job) => cores.progress(job));
ipcMain.handle('cores:remove', (_, core) => cores.removeCore(core));

ipcMain.handle('autostart:apply', async (_, mode) => {
  return autostart.runElevated(mode, app.isPackaged ? process.execPath : process.execPath);
});

ipcMain.handle('autostart:status', () => autostart.getStatus());

// ---------- Windows 系统时钟与网络对时 ----------
ipcMain.handle('systemtime:info', () => systemtime.info());
ipcMain.handle('systemtime:ntp', async () => {
  try { return await systemtime.fetchNetworkTime(); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('systemtime:set', async (_, parts, timeZone) => {
  try { return await systemtime.setManual(parts, timeZone); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('systemtime:apply-ntp', async () => {
  try { return await systemtime.applyNetworkTime(); }
  catch (e) { return { ok: false, error: e.message }; }
});

// ---------- 显示 / 音频 / 网络 / 存储 ----------
ipcMain.handle('display:info', () => systempanel.displayInfo());
ipcMain.handle('display:caps', () => systempanel.displayCaps());
ipcMain.handle('display:set-brightness', (_, value) => systempanel.displaySetBrightness(value));
ipcMain.handle('display:modes', () => systempanel.displayModes());
ipcMain.handle('display:set-mode', (_, w, h, hz) => systempanel.displaySetMode(w, h, hz));
ipcMain.handle('display:set-color', (_, opts) => systempanel.displaySetColor(opts || {}));
ipcMain.handle('display:hdr', (_, enable) => systempanel.displayHdr(enable));
ipcMain.handle('display:vrr', (_, enable, elevated) => systempanel.displayVrr(enable, !!elevated));
ipcMain.handle('audio:info', () => systempanel.audioInfo());
ipcMain.handle('audio:set-volume', (_, value) => systempanel.audioSetVolume(value));
ipcMain.handle('audio:set-device', (_, id) => systempanel.audioSetDevice(id));
ipcMain.handle('audio:set-mute', (_, muted) => systempanel.audioSetMute(!!muted));
ipcMain.handle('audio:set-mic-volume', (_, value) => systempanel.audioSetMicVolume(value));
// 硬件音量键 / 系统混音器 / 其他程序改动音量时，实时同步到前端
function sendAudioEvent(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}
systempanel.audioWatch(
  (e) => sendAudioEvent('audio:changed', e),
  () => sendAudioEvent('audio:device-changed', {})
);
ipcMain.handle('network:info', () => systempanel.networkInfo());
ipcMain.handle('network:speed', () => systempanel.networkSpeed());
ipcMain.handle('network:scan', () => systempanel.networkScan());
ipcMain.handle('network:connect', (_, ssid, password) => systempanel.networkConnect(ssid, password));
ipcMain.handle('network:disconnect', () => systempanel.networkDisconnect());
ipcMain.handle('network:forget', (_, ssid) => systempanel.networkForget(ssid));
ipcMain.handle('network:set-wifi', (_, enabled) => systempanel.networkSetWifi(!!enabled));
ipcMain.handle('network:open-system', (_, page) => {
  const map = {
    status: 'ms-settings:network-status',
    wifi: 'ms-settings:network-wifi',
    ethernet: 'ms-settings:network-ethernet',
    adapters: 'ncpa.cpl'
  };
  const target = map[page] || map.status;
  try {
    if (target === 'ncpa.cpl') exec('ncpa.cpl', { windowsHide: false });
    else shell.openExternal(target);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('storage:info', () => systempanel.storageInfo());
ipcMain.handle('system:temp', () => systempanel.systemTemp());
ipcMain.handle('system:device-info', () => systempanel.deviceInfo());
ipcMain.handle('power:set-tdp', (_, watts) => systempanel.powerSetTdp(watts, path.join(paths.root(), 'tools')));

ipcMain.handle('app:exit', () => app.quit());
ipcMain.handle('app:taskmgr', () => {
  try {
    exec('taskmgr.exe', { windowsHide: false });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
// 抬起 Windows 触摸键盘：通过 explorer 同款 ITipInvocation COM 切换接口显示面板。
// 先检测可见性，已显示时不做任何操作，避免与系统触摸点击自动唤起冲突。
const KBD_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $src = @'
using System;
using System.Runtime.InteropServices;
public static class NebulaKbd {
  [ComImport, Guid("4ce576fa-83dc-4F88-951c-9d0782b4e376")]
  public class UIHostNoLaunch { }
  [ComImport, Guid("37c994e7-432b-4834-a2f7-dce1f13b834b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface ITipInvocation { void Toggle(IntPtr hwnd); }
  [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  public static bool Visible() {
    IntPtr w = FindWindow("IPTip_Main_Window", null);
    if (w != IntPtr.Zero && IsWindowVisible(w)) return true;
    IntPtr frame = FindWindow("ApplicationFrameWindow", null);
    if (frame != IntPtr.Zero) {
      IntPtr core = FindWindowEx(frame, IntPtr.Zero, "Windows.UI.Core.CoreWindow", "Microsoft Text Input Application");
      if (core != IntPtr.Zero && IsWindowVisible(core)) return true;
    }
    return false;
  }
  public static void Toggle() {
    var host = new UIHostNoLaunch();
    ((ITipInvocation)host).Toggle(GetDesktopWindow());
    Marshal.ReleaseComObject(host);
  }
}
'@
  Add-Type -TypeDefinition $src -ErrorAction Stop
  if ([NebulaKbd]::Visible()) { exit 0 }
  $tabtip = Join-Path $env:ProgramFiles 'Common Files\\microsoft shared\\ink\\TabTip.exe'
  if (-not (Test-Path $tabtip)) { exit 2 }
  if (-not (Get-Process -Name TabTip -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $tabtip
    Start-Sleep -Milliseconds 900
  }
  if ([NebulaKbd]::Visible()) { exit 0 }
  [NebulaKbd]::Toggle()
  Start-Sleep -Milliseconds 500
  if ([NebulaKbd]::Visible()) { exit 0 }
  Get-Process -Name TabTip -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-Process -Name 'WindowsInternal.ComposableShell.Experiences.TextInput.InputApp' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 250
  Start-Process -FilePath $tabtip
  Start-Sleep -Milliseconds 900
  if (-not [NebulaKbd]::Visible()) { [NebulaKbd]::Toggle(); Start-Sleep -Milliseconds 500 }
  exit 0
} catch { exit 3 }
`;
ipcMain.handle('app:keyboard', () => {
  try {
    // 打开「桌面模式无键盘时自动显示触摸键盘」系统开关
    try {
      execFileSync('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\TabletTip\\1.7',
        '/v', 'EnableDesktopModeAutoInvoke', '/t', 'REG_DWORD', '/d', '1', '/f'],
      { windowsHide: true, timeout: 3000 });
    } catch (e) { /* 忽略系统策略限制 */ }
    // TabTip 只响应前台窗口的输入焦点
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', KBD_SCRIPT],
      { windowsHide: true, timeout: 15000 }, (err) => {
        if (err) console.error('[keyboard]', err.message);
      });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('app:shutdown', () => new Promise(resolve => {
  exec('shutdown.exe /s /t 5 /c "NebulaX UI 即将关机"', { windowsHide: true }, (err) => {
    resolve({ ok: !err, error: err ? err.message : null });
  });
}));
ipcMain.handle('app:restart', () => new Promise(resolve => {
  exec('shutdown.exe /r /t 5 /c "NebulaX UI 即将重启"', { windowsHide: true }, (err) => {
    resolve({ ok: !err, error: err ? err.message : null });
  });
}));
ipcMain.handle('app:logoff', () => new Promise(resolve => {
  exec('shutdown.exe /l', { windowsHide: true }, (err) => {
    resolve({ ok: !err, error: err ? err.message : null });
  });
}));
ipcMain.handle('app:hibernate', () => new Promise(resolve => {
  exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', { windowsHide: true }, (err) => {
    resolve({ ok: !err, error: err ? err.message : null });
  });
}));
ipcMain.handle('app:clear-cache', () => {
  try {
    const base = app.getPath('userData');
    let freed = 0;
    for (const name of ['cache', 'Cache', 'temp', 'Temp', 'GPUCache']) {
      const dir = path.join(base, name);
      if (!fs.existsSync(dir)) continue;
      const walk = (d) => {
        for (const item of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, item.name);
          if (item.isDirectory()) walk(p);
          else { try { freed += fs.statSync(p).size; fs.unlinkSync(p); } catch (e) {} }
        }
      };
      walk(dir);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    }
    return { ok: true, freed };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('app:export-log', async () => {
  try {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出系统日志',
      defaultPath: 'NebulaX-UI-system-' + new Date().toISOString().slice(0, 10) + '.txt',
      filters: [{ name: 'Text', extensions: ['txt'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const appVer = JSON.parse(fs.readFileSync(path.join(__dirname, 'app-version.json'), 'utf8')).version;
    const lines = [
      'NebulaX UI System Log',
      'Time: ' + new Date().toISOString(),
      'App Version: ' + appVer,
      'Electron: ' + process.versions.electron,
      'Chromium: ' + process.versions.chrome,
      'Node: ' + process.versions.node,
      'Platform: ' + process.platform + ' ' + process.arch,
      'UserData: ' + app.getPath('userData')
    ];
    fs.writeFileSync(filePath, lines.join('\r\n') + '\r\n', 'utf8');
    return { ok: true, filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('app:minimize', () => { if (win) win.minimize(); return { ok: true }; });
ipcMain.handle('app:desktop', () => { if (win) win.hide(); return { ok: true }; });
ipcMain.handle('app:front', () => { bringFront(); return { ok: true }; });
ipcMain.handle('app:explorer', () => ({ ok: launcher.openExplorer() }));
ipcMain.handle('app:notify', (_, title, body) => { notify(title, body); return { ok: true }; });

// 恢复初始设置：删除所有下载内容（含 RetroArch 本体与核心），清空游戏库、我的应用、设置、Steam/Epic 登录状态与两商店数据
ipcMain.handle('app:reset-all', () => {
  try {
    storeOnline.cancelAll();
    pcStore.cancelAll();
    cores.cancelAll();
    const ud = store.dataDir();
    const rm = (p) => {
      try { fs.rmSync(p, { recursive: true, force: true }); }
      catch (e) { console.error('[reset]', p, e.message); }
    };

    // 1. 下载根目录（默认 EXE 旁 Downloads，或用户自定义目录）下所有分类内容
    const root = paths.info().dir;
    for (const sub of Object.values(paths.SUB)) rm(path.join(root, sub));
    // 2. 旧版下载目录（userData 下的历史位置）
    for (const key of Object.keys(paths.SUB)) rm(paths.legacySub(key));
    rm(path.join(ud, 'core-store'));
    // 3. RetroArch 本体、libretro 核心、配置、存档与中文字体资源
    rm(path.join(ud, 'retroarch'));

    // 4. 游戏库、我的应用、设置、商店索引与账号登录状态
    for (const name of [
      'games.json', 'apps.json', 'settings.json',
      'store-index.json', 'store-titles.json',
      'pc-accounts.json', 'pc-library.json', 'epic-meta.json', 'pc-login.log'
    ]) rm(path.join(ud, name));
    rm(path.join(ud, 'app-icons'));

    // 5. 重置目录缓存，下次读取按默认设置重建干净状态
    paths.reset();
    storeOnline.resetDirs();
    return { ok: true };
  } catch (e) {
    console.error('[reset] failed', e);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('app:info', () => ({
  packaged: app.isPackaged,
  execPath: process.execPath,
  userData: store.dataDir(),
  downloadDir: paths.root(),
  version: appVersion(),
  clientVersion: updater.localClientVersion(),
  chrome: process.versions.chrome || '',
  node: process.versions.node || '',
  platform: process.platform + '/' + process.arch
}));

// ===== 在线增量更新（双渠道）=====
// 渠道：github / gitee 为内置渠道，custom 为用户自定义地址。默认 gitee（国内快）。
const LEGACY_URLS = [
  'https://gitee.com/zhang_darkmoon/nebula-x-ui/raw/master',
  'https://raw.githubusercontent.com/zhg0927/nebula-x-ui/master'
];
function validChannel(name) {
  return !!(name && (updater.CHANNELS[name] || name === 'custom'));
}
function updateChannel() {
  try {
    const saved = (store.getSettings().updateChannel || '').trim().toLowerCase();
    if (validChannel(saved)) return saved;
    // 迁移旧数据：曾保存过自定义地址（且非旧默认）则视为 custom 渠道
    const u = (store.getSettings().updateUrl || '').trim().replace(/\/+$/, '');
    if (u && /^https?:\/\//i.test(u) && LEGACY_URLS.indexOf(u) === -1) return 'custom';
  } catch (e) {}
  return updater.DEFAULT_CHANNEL;
}
function updateUrl() {
  const ch = updateChannel();
  if (ch === 'custom') {
    try {
      const saved = (store.getSettings().updateUrl || '').trim();
      // 兼容把 GitHub 仓库主页填成更新源
      const repoHome = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(saved);
      if (repoHome) return `https://raw.githubusercontent.com/${repoHome[1]}/${repoHome[2].replace(/\.git$/, '')}/master`;
      if (saved && /^https?:\/\//i.test(saved) && LEGACY_URLS.indexOf(saved.replace(/\/+$/, '')) === -1) return saved;
    } catch (e) {}
    return updater.channelBase(updater.DEFAULT_CHANNEL);
  }
  return updater.channelBase(ch);
}
function saveUpdateChannel(channel) {
  try {
    if (!validChannel(channel)) return false;
    const s = store.getSettings();
    s.updateChannel = String(channel).trim().toLowerCase();
    store.saveSettings(s);
    return true;
  } catch (e) { return false; }
}
function saveUpdateUrl(url) {
  try {
    const s = store.getSettings();
    s.updateUrl = (url || '').trim();
    store.saveSettings(s);
    return true;
  } catch (e) { return false; }
}

ipcMain.handle('update:check', async () => {
  return updater.checkForUpdate(updateUrl(), appVersion());
});
ipcMain.handle('update:download', async (_, changes) => {
  return updater.downloadUpdate(updateUrl(), changes || []);
});
ipcMain.handle('update:download-package', async (_, clientUpdate) => {
  return updater.downloadPackage(clientUpdate || {}, (received, total) => {
    if (win && !win.isDestroyed()) {
      const pct = total ? Math.min(100, Math.round(received / total * 100)) : 0;
      win.webContents.send('update:pkg-progress', { received, total, pct });
    }
  });
});
// 统一的重启动作：释放单实例锁 + app.relaunch + app.exit。
// 比依赖外部脚本拼字符串重启可靠得多（单实例锁已释放，新实例一定能起来）。
function restartApp() {
  try { app.releaseSingleInstanceLock(); } catch (e) {}
  try { systempanel.displayRestore(); } catch (e) { /* ignore */ }
  try { app.relaunch({ args: process.argv.slice(1) }); } catch (e) {}
  // 用 exit 而非 quit：跳过 will-quit 里可能存在的拦截，确保立即退出
  setTimeout(() => app.exit(0), 300);
}

ipcMain.handle('update:apply-full', async (_, version) => {
  try {
    const exePath = process.execPath;
    const root = updater.platformRoot();
    const zipPath = require('path').join(updater.pendingDir(), 'client-package.zip');
    const { ps1Path } = updater.writeFullUpdateScript(exePath, root, zipPath, version);
    // 完整包要覆盖正在运行的 exe，必须先由外部脚本在进程退出后替换（Node 自身无法覆盖占用中的 exe）。
    // 用 PowerShell 脚本执行（旧的 VBS+命令行转义有语法错误，会导致升级不生效）。
    const launched = await updater.launchApplyPs1(ps1Path);
    if (!launched.ok) return { ok: false, error: '启动更新脚本失败：' + launched.error };
    // 脚本里已带重启；这里再退出让脚本接管。脚本重启失败时，用户手动重开也会触发启动自恢复。
    setTimeout(() => app.quit(), 400);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('update:apply', async (_, version, files) => {
  try {
    // 主进程内直接覆盖差异文件：无需等待进程退出，不受文件占用影响。
    // 即使随后重启失败，更新也已落地，用户手动重开即为新版本。
    const res = updater.applyFilesNow(files || [], version, process.execPath);
    if (res.elevated) {
      // 安装目录受保护：轮询确认 UAC 已批准且提权脚本已启动后才退出，
      // 取消/超时则保持应用运行并把错误回报给界面，避免「提示后直接退出且未更新」。
      const launched = await updater.launchElevated(res.elevated);
      if (!launched.ok) {
        try { fs.writeFileSync(res.elevated.marker, 'FAILED:ELEVATED', 'utf8'); } catch (e) {}
        return { ok: false, error: launched.error || '未获得管理员权限，更新未安装' };
      }
      try { fs.writeFileSync(res.elevated.marker, 'ELEVATED', 'utf8'); } catch (e) {}
      setTimeout(() => app.quit(), 400);
      return { ok: true, elevated: true };
    }
    if (!res.ok) return { ok: false, error: '应用更新失败：' + res.errors.join('；') };
    // 用 Electron 官方 API 重启，稳定可靠
    restartApp();
    return { ok: true, applied: res.applied };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
ipcMain.handle('update:get-url', () => ({
  url: updateUrl(),
  defaultUrl: DEFAULT_UPDATE_URL,
  channel: updateChannel(),
  channels: updater.CHANNELS
}));
ipcMain.handle('update:get-config', () => ({
  channel: updateChannel(),
  url: updateUrl(),
  channels: updater.CHANNELS
}));
ipcMain.handle('update:set-channel', (_, channel) => ({ ok: saveUpdateChannel(channel) }));
ipcMain.handle('update:set-url', (_, url) => ({ ok: saveUpdateUrl(url) }));
ipcMain.handle('update:applied', () => ({ version: updater.readAppliedMarker() }));
ipcMain.handle('update:clear', () => { updater.clearPending(); return { ok: true }; });
