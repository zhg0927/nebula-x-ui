const { contextBridge, ipcRenderer } = require('electron');

const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  getGames: () => call('games:get'),
  saveGames: (games) => call('games:save', games),
  exportGames: (games) => call('games:export', games),
  importGames: () => call('games:import'),

  getSettings: () => call('settings:get'),
  saveSettings: (settings) => call('settings:save', settings),
  pathsInfo: () => call('paths:info'),
  pathsReset: () => call('paths:reset'),

  openFile: (options) => call('dialog:file', options),
  openFolder: () => call('dialog:folder'),
  exportGamesTo: (games, path) => call('games:export:path', games, path),
  importGamesFrom: (path) => call('games:import:path', path),
  scanPlatforms: (options) => call('games:scan-platforms', options),

  launchGame: (game) => call('game:launch', game),
  downloadMedia: (game, settings, source, types) => call('media:download', game, settings, source, types),
  downloadBundle: (game, settings, lang, opts) => call('media:bundle', game, settings, lang, opts),
  downloadDescription: (game, lang) => call('media:description', game, lang),
  downloadDetails: (game, lang) => call('media:details', game, lang),
  translateName: (text, from, to) => call('media:translate', text, from, to),
  openUrl: (url) => call('system:open-url', url),

  storeStatus: () => call('store:status'),
  storeCategories: () => call('store:categories'),
  storeList: (platform, q, page, pageSize) => call('store:list', platform, q, page, pageSize),
  storeBuild: (source, mode) => call('store:build', source, mode),
  storeBuildProgress: () => call('store:build-progress'),
  storeCover: (url) => call('store:cover', url),
  storeDownload: (slug, platform) => call('store:download', slug, platform),
  storeProgress: (job) => call('store:progress', job),

  coresStatus: () => call('cores:status'),
  coresSetDefault: (platform, core) => call('cores:set-default', platform, core),
  coresDownload: (core, force) => call('cores:download', core, force),
  coresDownloadMany: (list, force) => call('cores:download-many', list, force),
  coresProgress: (job) => call('cores:progress', job),
  coresRemove: (core) => call('cores:remove', core),

  autostartApply: (mode) => call('autostart:apply', mode),
  autostartStatus: () => call('autostart:status'),

  systemTimeInfo: () => call('systemtime:info'),
  systemTimeNtp: () => call('systemtime:ntp'),
  systemTimeSet: (parts, timeZone) => call('systemtime:set', parts, timeZone),
  systemTimeApplyNtp: () => call('systemtime:apply-ntp'),

  displayInfo: () => call('display:info'),
  displaySetBrightness: (value) => call('display:set-brightness', value),
  audioInfo: () => call('audio:info'),
  audioSetVolume: (value) => call('audio:set-volume', value),
  audioSetDevice: (id) => call('audio:set-device', id),
  networkInfo: () => call('network:info'),
  networkScan: () => call('network:scan'),
  networkConnect: (ssid, password) => call('network:connect', ssid, password),
  storageInfo: () => call('storage:info'),

  exitApp: () => call('app:exit'),
  shutdown: () => call('app:shutdown'),
  restart: () => call('app:restart'),
  logoff: () => call('app:logoff'),
  openTaskManager: () => call('app:taskmgr'),
  openSystemKeyboard: () => call('app:keyboard'),
  showDesktop: () => call('app:desktop'),
  showFrontend: () => call('app:front'),
  openExplorer: () => call('app:explorer'),
  appInfo: () => call('app:info'),
  notify: (title, body) => call('app:notify', title, body),

  updateCheck: () => call('update:check'),
  updateDownload: (changes) => call('update:download', changes),
  updateApply: (version, files) => call('update:apply', version, files),
  updateDownloadPackage: (clientUpdate) => call('update:download-package', clientUpdate),
  updateApplyFull: (version) => call('update:apply-full', version),
  updateGetUrl: () => call('update:get-url'),
  updateGetConfig: () => call('update:get-config'),
  updateSetChannel: (channel) => call('update:set-channel', channel),
  updateSetUrl: (url) => call('update:set-url', url),
  updateApplied: () => call('update:applied'),
  updateClear: () => call('update:clear'),

  onPackageProgress: (cb) => ipcRenderer.on('update:pkg-progress', (_, payload) => cb(payload)),
  onGameExited: (cb) => ipcRenderer.on('game:exited', (_, payload) => cb(payload)),
  onToast: (cb) => ipcRenderer.on('app:toast', (_, payload) => cb(payload))
});
