const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const paths = require('./paths');

const DEFAULT_SETTINGS = {
  autostart: 'none',
  showClock: true,
  showBattery: true,
  showIntro: true,
  controller: true,
  padType: 'xbox',
  vibration: 'high',
  gyro: false,
  // 系统电源：TDP 档位与性能模式（与顶部状态栏徽章联动）
  tdp: 28,
  powerMode: 'beast',
  sortBy: 'name',
  // 通用：主题、语言、时间显示与电池百分比位置
  theme: 'nebula',
  language: 'zh-CN',
  timeZone: 'auto',
  clock24: true,
  batteryPercent: 'outside',
  // 显示：色彩模式 / 护眼模式 / HDR / 动态刷新率 / 界面缩放
  colorMode: 'standard',
  eyeCare: false,
  hdr: false,
  vrr: false,
  uiScale: 100,
  // 在线游戏商店源站，可选 https://retrogamesnexus.com 或 https://playretrohub.com（设置→数据管理→游戏商店数据管理 选择）
  storeSource: 'https://retrogamesnexus.com',
  // 下载根目录（空=默认 EXE所在目录/Downloads，不可写回退 userData/Downloads）
  downloadDir: '',
  // 手柄按键绑定：每项为按键 id 数组（组合键），id 见 renderer.js 的 PAD_BUTTONS
  keyBindings: {
    up: ['up'], down: ['down'], left: ['left'], right: ['right'],
    confirm: ['a'], cancel: ['b'], favorite: ['x'], media: ['y'],
    prevTab: ['lb'], nextTab: ['rb'], settings: ['start'], home: ['back'],
    taskmgr: ['start', 'y'], showFrontend: ['back', 'start']
  },
  // 模拟器手柄映射（仅运行模拟器游戏时生效）：功能 -> 物理按键 id，对齐 8 位牛默认键位
  emuBindings: {
    emuA: ['a'], emuB: ['b'], emuX: ['x'], emuY: ['y'],
    emuSelect: ['back'], emuStart: ['start'],
    emuUp: ['up'], emuDown: ['down'], emuLeft: ['left'], emuRight: ['right'],
    emuL: ['lb'], emuR: ['rb'], emuL2: ['lt'], emuR2: ['rt'],
    emuL3: ['l3'], emuR3: ['r3']
  }
};

function dataDir() {
  return app.getPath('userData');
}

function gamesFile() {
  return path.join(dataDir(), 'games.json');
}

function settingsFile() {
  return path.join(dataDir(), 'settings.json');
}

function ensureDir() {
  fs.mkdirSync(dataDir(), { recursive: true });
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function getGames() {
  const list = readJson(gamesFile(), []);
  return Array.isArray(list) ? list : [];
}

function saveGames(list) {
  writeJson(gamesFile(), list);
}

function getSettings() {
  const saved = readJson(settingsFile(), {});
  const merged = Object.assign({}, DEFAULT_SETTINGS, saved);
  merged.keyBindings = Object.assign({}, DEFAULT_SETTINGS.keyBindings, saved.keyBindings || {});
  merged.emuBindings = Object.assign({}, DEFAULT_SETTINGS.emuBindings, saved.emuBindings || {});
  return merged;
}

function saveSettings(settings) {
  writeJson(settingsFile(), settings);
}

function mediaDir(id) {
  return path.join(paths.media(), String(id));
}

function mediaSavePath(id, type, ext) {
  const dir = mediaDir(id);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, type + ext);
}

function mediaPath(id, type) {
  // 新目录优先，旧目录（userData/media）兜底，切换下载目录后旧素材仍可用
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    const p = paths.firstExisting('media', path.join(String(id), type + ext));
    if (p) return p;
  }
  return null;
}

function mediaExists(id, type) {
  return !!mediaPath(id, type);
}

module.exports = {
  DEFAULT_SETTINGS,
  dataDir,
  getGames,
  saveGames,
  getSettings,
  saveSettings,
  mediaSavePath,
  mediaPath,
  mediaExists
};
