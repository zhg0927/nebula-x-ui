const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULT_SETTINGS = {
  autostart: 'none',
  showClock: true,
  showBattery: true,
  showIntro: true,
  controller: true,
  padType: 'xbox',
  sortBy: 'name',
  // 手柄按键绑定：每项为按键 id 数组（组合键），id 见 renderer.js 的 PAD_BUTTONS
  keyBindings: {
    up: ['up'], down: ['down'], left: ['left'], right: ['right'],
    confirm: ['a'], cancel: ['b'], favorite: ['x'], media: ['y'],
    prevTab: ['lb'], nextTab: ['rb'], settings: ['start'], home: ['back'],
    taskmgr: ['start', 'y'], osk: ['start', 'x'], showFrontend: ['back', 'start']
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
  return merged;
}

function saveSettings(settings) {
  writeJson(settingsFile(), settings);
}

function mediaDir(id) {
  return path.join(dataDir(), 'media', String(id));
}

function mediaSavePath(id, type, ext) {
  const dir = mediaDir(id);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, type + ext);
}

function mediaPath(id, type) {
  const dir = mediaDir(id);
  if (!fs.existsSync(dir)) return null;
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    const p = path.join(dir, type + ext);
    if (fs.existsSync(p)) return p;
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
