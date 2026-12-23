const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let games = [];
let settings = {};
let appInfo = {};
let selected = 0;
let currentView = 'home';
let filter = 'all';
let currentGame = null;
let toastTimer = null;

/* 在线商店状态 */
const storeUI = {
  platform: '', q: '', page: 1, pageSize: 12, pages: 1, total: 0,
  items: [], cats: [], coverCache: {}, poll: 0, buildPoll: 0, listKey: '',
  status: null, loading: false
};

/* 主机类型徽标：识别游戏平台，在封面左上角显示彩色标签 */
const PLATFORM_BADGES = {
  pc:     { label: 'PC',        short: 'PC',   c1: '#3a7bd5', c2: '#2350a0' },
  win:    { label: 'PC',        short: 'PC',   c1: '#3a7bd5', c2: '#2350a0' },
  steam:  { label: 'Steam',     short: 'ST',   c1: '#2a475e', c2: '#1b2838' },
  epic:   { label: 'Epic',      short: 'EP',   c1: '#5a5f6b', c2: '#2b2f38' },
  arcade: { label: '街机',      short: 'AC',   c1: '#e0513a', c2: '#a32a1c' },
  nes:    { label: '红白机',    short: 'NES',  c1: '#e34a4a', c2: '#a32424' },
  snes:   { label: '超任',      short: 'SNES', c1: '#8a5cd6', c2: '#5a2fa8' },
  md:     { label: '世嘉 MD',   short: 'MD',   c1: '#3b6fd4', c2: '#1f3f8a' },
  gb:     { label: 'Game Boy',  short: 'GB',   c1: '#7a8b6a', c2: '#4c5a40' },
  gbc:    { label: 'GBC',       short: 'GBC',  c1: '#b06a3a', c2: '#7c4423' },
  gba:    { label: 'GBA',       short: 'GBA',  c1: '#c0527e', c2: '#862f56' },
  n64:    { label: 'N64',       short: 'N64',  c1: '#4a90c2', c2: '#285d86' },
  nds:    { label: 'NDS',       short: 'NDS',  c1: '#4a6fb5', c2: '#2b4680' },
  psx:    { label: 'PlayStation', short: 'PS', c1: '#6b7fa8', c2: '#3d4c6b' },
  ps1:    { label: 'PlayStation', short: 'PS', c1: '#6b7fa8', c2: '#3d4c6b' },
  psp:    { label: 'PSP',       short: 'PSP',  c1: '#4b79c9', c2: '#2a4c8c' },
  pce:    { label: 'PC Engine', short: 'PCE',  c1: '#d08a35', c2: '#965c18' },
  dos:    { label: 'DOS',       short: 'DOS',  c1: '#6d7787', c2: '#444c5a' }
};
// 从游戏对象推断平台 id：优先用 platformId（模拟器 ROM），否则按 platform 文本匹配
function platformBadge(g) {
  if (!g) return null;
  const raw = String(g.platformId || g.platform || '').toLowerCase().trim();
  if (!raw) return null;
  if (PLATFORM_BADGES[raw]) return { id: raw, ...PLATFORM_BADGES[raw] };
  // platform 可能是 "Steam" / "Nintendo Switch" 等文本，做关键词匹配
  if (/steam/.test(raw)) return { id: 'steam', ...PLATFORM_BADGES.steam };
  if (/epic/.test(raw)) return { id: 'epic', ...PLATFORM_BADGES.epic };
  if (/switch|ns\b/.test(raw)) return { id: 'switch', label: 'Switch', short: 'NS', c1: '#e04b4b', c2: '#a92424' };
  if (/xbox/.test(raw)) return { id: 'xbox', label: 'Xbox', short: 'XB', c1: '#2e9e5b', c2: '#1c6d3d' };
  if (/playstation|ps5|ps4|ps3/.test(raw)) return { id: 'psx', ...PLATFORM_BADGES.psx };
  if (/pc|windows|win\b/.test(raw)) return { id: 'pc', ...PLATFORM_BADGES.pc };
  return { id: raw, label: g.platform || raw, short: (g.platform || raw).slice(0, 3).toUpperCase(), c1: '#5a6272', c2: '#363c48' };
}

/* 全局手柄焦点 */
let focusEl = null;
let focusBeforeModal = null;
let focusBeforeOsk = null;
let keyboardTarget = null;
let oskShift = false;
let oskSymbols = false;
let gpPrev = {};
let gpCool = 0;
let keyCapture = null; // { action, lastKey, holdStart, confirmed }
let gpPrevMatch = {};  // 各 action 上一帧是否匹配，用于边沿触发
let gpPrevPressed = new Set(); // 上一帧按下的按键集合，用于判断"新按键按下"

const FOCUS_SEL = 'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), .game-card, .store-card, .store-cat, .radio-card, .scan-row, .detail-shot, [tabindex="0"]';

const PAD_LABELS = {
  xbox: { a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'LB', rb: 'RB', lt: 'LT', rt: 'RT', back: '视图', start: '菜单', dpad: '方向键', l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' },
  playstation: { a: '×', b: '○', x: '□', y: '△', lb: 'L1', rb: 'R1', lt: 'L2', rt: 'R2', back: '分享', start: '选项', dpad: '方向键', l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' },
  switch: { a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'L', rb: 'R', lt: 'ZL', rt: 'ZR', back: '-', start: '+', dpad: '方向键', l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' }
};

const PAD_BUTTONS = [
  { pad: 'a', idx: 0 }, { pad: 'b', idx: 1 }, { pad: 'x', idx: 2 }, { pad: 'y', idx: 3 },
  { pad: 'lb', idx: 4 }, { pad: 'rb', idx: 5 }, { pad: 'lt', idx: 6 }, { pad: 'rt', idx: 7 },
  { pad: 'back', idx: 8 }, { pad: 'start', idx: 9 }, { pad: 'l3', idx: 10 }, { pad: 'r3', idx: 11 },
  { pad: 'up', idx: 12 }, { pad: 'down', idx: 13 }, { pad: 'left', idx: 14 }, { pad: 'right', idx: 15 },
  { pad: 'home', idx: 16 }
];

// SVG 上的 data-p 名称与逻辑按键 id 的别名：
// 摇杆按下在图上标 ls/rs，逻辑键为 l3/r3；view/share 都对应标准 B8（返回/视图）。
const PAD_ART_ALIAS = { ls: 'l3', rs: 'r3', view: 'back', share: 'back' };

let padTestOpen = false;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// 按钮加载态：置灰 + 右侧小圆圈转（转圈由 CSS .btn.is-loading::after 绘制，不改动按钮文字）
function setBtnLoading(btn, on) {
  if (!btn) return;
  btn.classList.toggle('is-loading', !!on);
  btn.disabled = !!on;
  // 置灰时把手柄焦点让给同区域其它可操作按钮，避免焦点卡在禁用按钮上
  if (on && focusEl === btn) {
    const alt = focusables().find(el => isShown(el) && !el.disabled);
    if (alt) setFocus(alt);
  }
}

function fmtMinutes(m) {
  m = m || 0;
  return m >= 60 ? Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分' : m + ' 分钟';
}

function mediaUrl(g, type) {
  return 'media://' + g.id + '/' + type + '?t=' + (g.mediaVersion || 0);
}

function escapeAttr(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function padLabels() {
  return PAD_LABELS[settings.padType] || PAD_LABELS.xbox;
}

/* ---------- 组合键匹配 ---------- */

// 当前手柄实际按下的按键 id 集合
function pressedPadSet(p) {
  const set = new Set();
  if (!p) return set;
  PAD_BUTTONS.forEach(b => {
    const btn = p.buttons[b.idx];
    if (btn && (btn.pressed || btn.value > 0.5)) set.add(b.pad);
  });
  // 摇杆方向并入方向键，便于把导航绑定配置成组合键
  const x = p.axes[0] || 0, y = p.axes[1] || 0;
  if (x < -0.6) set.add('left');
  if (x > 0.6) set.add('right');
  if (y < -0.6) set.add('up');
  if (y > 0.6) set.add('down');
  return set;
}

// 把按键 id 数组转成可读标签，如 LB + A
function comboLabel(ids) {
  const L = padLabels();
  return (ids || []).map(id => L[id] || id).join(' + ');
}

// keyBindings 默认兜底（与 store.js 保持一致）
const DEFAULT_BINDINGS = {
  up: ['up'], down: ['down'], left: ['left'], right: ['right'],
  confirm: ['a'], cancel: ['b'], favorite: ['x'], media: ['y'],
  prevTab: ['lb'], nextTab: ['rb'], settings: ['start'], home: ['back'],
  taskmgr: ['start', 'y'], osk: ['start', 'x'], showFrontend: ['back', 'start']
};

function bindings() {
  return Object.assign({}, DEFAULT_BINDINGS, settings.keyBindings || {});
}

// 判断某个 action 的组合键是否与当前按下集合精确匹配（不多不少）
function bindingMatches(action, pressedSet) {
  const combo = bindings()[action] || [];
  if (!combo.length || combo.length !== pressedSet.size) return false;
  return combo.every(id => pressedSet.has(id));
}

function updateGpHint() {
  const L = padLabels();
  const hint = $('#gp-hint');
  if (!hint) return;
  const key = (txt, label) => '<span class="gp-key">' + txt + '</span><span>' + label + '</span>';
  const viewName = { home: '全部游戏', recent: '最近游玩', favorites: '收藏', store: '游戏商店', settings: '设置', detail: '游戏详情' }[currentView] || '全部游戏';
  hint.innerHTML = currentView === 'settings'
    ? key(L.up + '/' + L.down, '选分类') + key(L.a, '进入内容') + key(L.b, '返回分类/退出') + '<span class="gp-view">' + viewName + '</span>'
    : currentView === 'detail'
    ? key(padComboLabel('confirm'), '确认') + key(padComboLabel('cancel'), '返回') +
      key(padComboLabel('favorite'), '收藏') + key(padComboLabel('media'), '更新资料') +
      key(padComboLabel('prevTab') + '/' + padComboLabel('nextTab'), '上/下个游戏') +
      '<span class="gp-view">' + viewName + '</span>'
    : key(L.a, '确认') + key(L.b, '返回') + key(L.x, '收藏') + key(L.y, '素材') + key(L.lb + '/' + L.rb, '切换') + '<span class="gp-view">' + viewName + '</span>';
}

// 把当前手柄类型与自定义按键映射转成提示文字（例如 Xbox 的 LB / B）
function padComboLabel(action) {
  const L = padLabels();
  return (bindings()[action] || []).map(id => L[id] || String(id || '').toUpperCase()).join('+') || '—';
}

function updateLightboxHint() {
  const el = $('#shot-lightbox-hint');
  if (!el) return;
  el.innerHTML =
    '<span><span class="pad-key">' + padComboLabel('prevTab') + '</span>上一张</span>' +
    '<span><span class="pad-key">' + padComboLabel('nextTab') + '</span>下一张</span>' +
    '<span><span class="pad-key">' + padComboLabel('cancel') + '</span>关闭</span>';
}

function applyPadLabels() {
  const L = padLabels();
  $$('[data-pad]').forEach(el => {
    if (L[el.dataset.pad]) el.textContent = L[el.dataset.pad];
  });
  updateGpHint();
  updateLightboxHint();
  $('#osk-tip').textContent = L.dpad + '移动 · ' + L.a + ' 输入 · ' + L.x + ' 退格 · ' + L.y + ' 空格 · ' + L.b + ' 完成';
  renderKeyBindings();
}

function visibleGames() {
  let list = games.slice();
  if (filter === 'favorites') list = list.filter(g => g.favorite);
  if (filter === 'recent') list = list.filter(g => g.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed);
  const sort = settings.sortBy || 'name';
  if (sort === 'name') list.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
  if (sort === 'recent') list.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
  if (sort === 'added') list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  if (sort === 'playtime') list.sort((a, b) => (b.playtimeMinutes || 0) - (a.playtimeMinutes || 0));
  return list;
}

/* ---------- 焦点导航核心 ---------- */

function modalOpen() { return !$('#modal').classList.contains('hidden'); }
function oskOpen() { return !$('#osk').classList.contains('hidden'); }
function lightboxOpen() { return !$('#shot-lightbox').classList.contains('hidden'); }
function overlayOpen() { return modalOpen() || oskOpen() || lightboxOpen(); }
function isHomeView() { return ['home', 'recent', 'favorites'].includes(currentView); }

function isShown(el) {
  if (!el || el.disabled) return false;
  if (el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function focusScope() {
  if (lightboxOpen()) return $('#shot-lightbox');
  if (oskOpen()) return $('#osk');
  if (modalOpen()) return $('#modal');
  return document.querySelector('.view:not(.hidden)') || document;
}

function focusables() {
  const scope = focusScope();
  let list = $$(FOCUS_SEL).filter(el => scope.contains(el) && isShown(el) && !el.disabled);
  list = list.filter(el => {
    const rc = el.closest('.radio-card');
    const sr = el.closest('.scan-row');
    return !(rc && rc !== el) && !(sr && sr !== el);
  });
  if (!overlayOpen()) list = list.concat($$('#bottombar .nav-item').filter(isShown));
  return list;
}

// 设置页两段式焦点分区：左侧分类菜单与右侧内容互不串跳
function settingsZoneOf(el) {
  if (!el || currentView !== 'settings' || overlayOpen()) return null;
  if (el.closest('.settings-nav')) return 'nav';
  if (el.closest('.settings-content') || el.id === 'btn-save-settings') return 'content';
  return null;
}

function settingsContentFocusables() {
  const scope = $('#view-settings .settings-content');
  if (!scope) return [];
  return focusables().filter(el => scope.contains(el));
}

function clearFocus() {
  if (focusEl) focusEl.classList.remove('gp-focus');
  focusEl = null;
}

function defaultFocus() {
  if (oskOpen()) return $('#osk-keys button');
  if (modalOpen()) return focusables()[0] || null;
  if (currentView === 'detail') return $('#detail-play');
  if (currentView === 'settings') return $('.set-tab.active') || $('#view-settings .radio-card') || $('#btn-save-settings');
  if (currentView === 'store') return $('#store-cats .store-cat') || $('#store-q') || $('#store-grid .store-card') || $('#store-source');
  return $$('#grid .game-card')[selected] || $('#btn-import');
}

function setFocus(el) {
  if (!el || !isShown(el)) return;
  if (focusEl && focusEl !== el) focusEl.classList.remove('gp-focus');
  focusEl = el;
  el.classList.add('gp-focus');
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (el.classList.contains('game-card')) {
    const idx = $$('#grid .game-card').indexOf(el);
    if (idx >= 0 && idx !== selected) setSelected(idx, false);
  }
}

function center(el, axis) {
  const r = el.getBoundingClientRect();
  return axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2;
}

function navigate(dir) {
  // 截图放大期间手柄不移动焦点，直接用专用按键切图/关闭
  if (lightboxOpen()) return;
  // 手柄左右键直接调节亮度/音量滑块，上下键仍可移出
  if (focusEl && focusEl.matches('input[type="range"]') && (dir === 'left' || dir === 'right')) {
    const step = Number(focusEl.step) || 1;
    const delta = (dir === 'right' ? 1 : -1) * (step === 1 ? 5 : step);
    const nv = Math.max(Number(focusEl.min), Math.min(Number(focusEl.max), Number(focusEl.value) + delta));
    focusEl.value = String(nv);
    focusEl.dispatchEvent(new Event('input', { bubbles: true }));
    focusEl.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  let list = focusables();
  if (!list.length) return;
  if (!focusEl || !list.includes(focusEl)) { setFocus(list[0]); return; }

  // 设置页：左侧菜单只上下切换，按 A 确认后才进右侧；右侧内容左右不跨回左侧菜单
  const zone = settingsZoneOf(focusEl);
  if (zone === 'nav') {
    if (dir === 'left' || dir === 'right') return;
    list = list.filter(el => settingsZoneOf(el) === 'nav');
  } else if (zone === 'content') {
    if (dir === 'left' || dir === 'right') {
      const scope = $('#view-settings .settings-content');
      list = list.filter(el => scope && scope.contains(el));
    } else {
      list = list.filter(el => settingsZoneOf(el) === 'content');
    }
  }
  if (!list.length) return;

  const cur = focusEl.getBoundingClientRect();
  const cx = cur.left + cur.width / 2;
  const cy = cur.top + cur.height / 2;
  const axis = (dir === 'left' || dir === 'right') ? 'x' : 'y';
  let best = null;
  let bestScore = Infinity;

  for (const el of list) {
    if (el === focusEl) continue;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    let primary, secondary;
    if (dir === 'left') { if (dx >= -3) continue; primary = -dx; secondary = Math.abs(dy); }
    else if (dir === 'right') { if (dx <= 3) continue; primary = dx; secondary = Math.abs(dy); }
    else if (dir === 'up') { if (dy >= -3) continue; primary = -dy; secondary = Math.abs(dx); }
    else { if (dy <= 3) continue; primary = dy; secondary = Math.abs(dx); }
    const score = primary + secondary * 2.2;
    if (score < bestScore) { bestScore = score; best = el; }
  }

  if (!best) {
    const forward = dir === 'right' || dir === 'down';
    best = list.slice().sort((a, b) => forward ? center(a, axis) - center(b, axis) : center(b, axis) - center(a, axis))[0];
  }
  if (best) setFocus(best);
}

function activate() {
  if (lightboxOpen()) return;
  if (!focusEl) { const list = focusables(); if (list[0]) setFocus(list[0]); return; }
  if (focusEl.classList.contains('game-card')) {
    const idx = $$('#grid .game-card').indexOf(focusEl);
    if (idx >= 0) {
      setSelected(idx, false);
      openDetail(visibleGames()[selected]);
    }
    return;
  }
  if (focusEl.classList.contains('store-card')) {
    openStoreDetail(Number(focusEl.dataset.idx));
    return;
  }
  if (focusEl.classList.contains('set-tab')) {
    switchSettingsTab(focusEl.dataset.tab, true);
    const first = settingsContentFocusables()[0];
    if (first) setFocus(first);
    return;
  }
  if (focusEl.matches('input[type="text"], input[type="password"]')) { openKeyboard(focusEl); return; }
  if (focusEl.tagName === 'SELECT') { openPicker(focusEl); return; }
  focusEl.click();
}

/* ---------- 屏幕键盘 ---------- */

function openKeyboard(input) {
  focusBeforeOsk = focusEl;
  keyboardTarget = input;
  oskShift = false;
  oskSymbols = false;
  $('#osk').classList.remove('hidden');
  renderKeyboard();
  setFocus($('#osk-keys button'));
}

function renderKeyboard() {
  const box = $('#osk-keys');
  box.innerHTML = '';
  const rows = oskSymbols
    ? ['!@#$%^&*()', '-_=+[]{};:', '.,/?\\|~`<>']
    : ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

  rows.forEach((row, ri) => {
    const line = document.createElement('div');
    line.className = 'osk-row';
    for (const ch of row) {
      const key = document.createElement('button');
      key.className = 'osk-key';
      key.textContent = oskShift ? ch.toUpperCase() : ch;
      key.onclick = () => typeChar(key.textContent);
      line.appendChild(key);
    }
    if (ri === 0) {
      const page = document.createElement('button');
      page.className = 'osk-key osk-toggle';
      page.textContent = oskSymbols ? 'ABC' : '符号';
      page.onclick = () => { oskSymbols = !oskSymbols; renderKeyboard(); setFocus($('#osk-keys button')); };
      line.appendChild(page);
      if (!oskSymbols) {
        const shift = document.createElement('button');
        shift.className = 'osk-key osk-toggle' + (oskShift ? ' on' : '');
        shift.textContent = oskShift ? '大写' : '小写';
        shift.onclick = () => { oskShift = !oskShift; renderKeyboard(); setFocus($('#osk-keys button')); };
        line.appendChild(shift);
      }
    }
    box.appendChild(line);
  });
  updateOskValue();
}

function updateOskValue() {
  if (!keyboardTarget) return;
  const v = keyboardTarget.value || '';
  $('#osk-value').textContent = keyboardTarget.type === 'password' ? '•'.repeat(v.length) : (v || '（空）');
}

function typeChar(ch) {
  if (!keyboardTarget) return;
  keyboardTarget.value += ch;
  updateOskValue();
}

function backspace() {
  if (!keyboardTarget) return;
  keyboardTarget.value = keyboardTarget.value.slice(0, -1);
  updateOskValue();
}

function closeKeyboard() {
  $('#osk').classList.add('hidden');
  keyboardTarget = null;
  const back = focusBeforeOsk && isShown(focusBeforeOsk) ? focusBeforeOsk : defaultFocus();
  focusBeforeOsk = null;
  clearFocus();
  setFocus(back);
}

/* ---------- 按键配置 ---------- */

const KEY_ACTION_META = [
  { id: 'up', name: '向上', group: '导航' },
  { id: 'down', name: '向下', group: '导航' },
  { id: 'left', name: '向左', group: '导航' },
  { id: 'right', name: '向右', group: '导航' },
  { id: 'confirm', name: '选择 / 确认', group: '导航' },
  { id: 'cancel', name: '取消 / 返回', group: '导航' },
  { id: 'favorite', name: '收藏', group: '导航' },
  { id: 'media', name: '下载素材', group: '导航' },
  { id: 'prevTab', name: '上一个标签', group: '导航' },
  { id: 'nextTab', name: '下一个标签', group: '导航' },
  { id: 'settings', name: '打开设置', group: '导航' },
  { id: 'home', name: '返回游戏库', group: '导航' },
  { id: 'taskmgr', name: '打开任务管理器', group: '快捷功能' },
  { id: 'osk', name: '打开屏幕键盘', group: '快捷功能' },
  { id: 'showFrontend', name: '呼出游戏前端', group: '快捷功能' }
];

function renderKeyBindings() {
  const box = $('#keybind-list');
  if (!box) return;
  const b = bindings();
  const groups = ['导航', '快捷功能'];
  box.innerHTML = groups.map(g => {
    const rows = KEY_ACTION_META.filter(m => m.group === g).map(m => {
      const ids = b[m.id] || [];
      return '<button class="keybind-row" data-action="' + m.id + '">' +
        '<span class="kb-name">' + m.name + '</span>' +
        '<span class="kb-combo">' + comboLabel(ids) + '</span>' +
        '<span class="kb-edit">设置</span></button>';
    }).join('');
    return '<div class="keybind-group"><div class="kb-group-title">' + g + '</div>' + rows + '</div>';
  }).join('');
  $$('.keybind-row').forEach(row => { row.onclick = () => openKeyCapture(row.dataset.action); });
}

function openKeyCapture(action) {
  const meta = KEY_ACTION_META.find(m => m.id === action);
  if (!meta) return;
  keyCapture = { action, lastKey: '', holdStart: 0, confirmed: false };
  const cur = comboLabel((bindings()[action] || []));
  openModal('设置按键 · ' + meta.name,
    '<p class="hint">请按下单独按键或组合按键并保持 2 秒进行设置。</p>' +
    '<div class="capture-box"><div class="capture-title" id="capture-title">等待按键…</div>' +
    '<div class="capture-keys" id="capture-keys">—</div>' +
    '<div class="capture-bar"><div id="capture-progress"></div></div>' +
    '<div class="capture-status" id="capture-status">当前：' + escapeAttr(cur) + '</div></div>' +
    '<div class="modal-actions"><button class="btn" id="cap-cancel">取消</button>' +
    '<button class="btn primary" id="cap-ok" disabled>确定</button></div>');
  $('#cap-cancel').onclick = () => { keyCapture = null; closeModal(); };
  $('#cap-ok').onclick = () => {
    if (!keyCapture || !keyCapture.confirmed) return;
    const ids = keyCapture.lastKey.split('+').filter(Boolean);
    settings.keyBindings = Object.assign({}, bindings());
    settings.keyBindings[action] = ids;
    keyCapture = null;
    closeModal();
    renderKeyBindings();
    toast('按键已设置，点击「保存设置」生效');
  };
}

function updateCaptureDisplay(pressedSet) {
  if (!keyCapture) return;
  const title = $('#capture-title');
  const keys = $('#capture-keys');
  const status = $('#capture-status');
  const prog = $('#capture-progress');
  const ok = $('#cap-ok');
  const shownIds = keyCapture.confirmed
    ? keyCapture.lastKey.split('+').filter(Boolean)
    : Array.from(pressedSet);
  if (keys) keys.textContent = shownIds.length ? comboLabel(shownIds) : '—';
  if (title) title.textContent = keyCapture.confirmed ? '已锁定按键' : (pressedSet.size ? '已检测到按键，请保持…' : '请按下单独按键或组合按键');
  if (status) status.textContent = keyCapture.confirmed ? '已锁定，点击确定保存' : '保持 2 秒以确认';
  if (prog) {
    const pct = keyCapture.confirmed ? 100 : (keyCapture.holdStart ? Math.min(100, (performance.now() - keyCapture.holdStart) / 2000 * 100) : 0);
    prog.style.width = pct + '%';
  }
  if (ok) ok.disabled = !keyCapture.confirmed;
}

function showCaptureConfirmed(ids) {
  const status = $('#capture-status');
  const prog = $('#capture-progress');
  const ok = $('#cap-ok');
  if (status) status.textContent = '已锁定：' + comboLabel(ids) + '，点击确定保存';
  if (prog) prog.style.width = '100%';
  if (ok) ok.disabled = false;
}

/* ---------- 下拉选择 ---------- */

function openPicker(sel) {
  const label = sel.closest('label') ? sel.closest('label').childNodes[0].textContent.trim() : '选项';
  const opts = Array.from(sel.options).map(o =>
    '<button class="btn picker-opt" data-value="' + escapeAttr(o.value) + '">' + escapeAttr(o.textContent) + '</button>'
  ).join('');
  openModal('选择' + label, opts + '<div class="modal-actions"><button class="btn" id="picker-cancel">取消</button></div>');
  $$('.picker-opt').forEach(b => {
    b.onclick = () => { sel.value = b.dataset.value; closeModal(); };
  });
  $('#picker-cancel').onclick = closeModal;
  const cur = $$('.picker-opt').find(b => b.dataset.value === sel.value);
  if (cur) setFocus(cur);
}

/* ---------- 通用确认与路径输入 ---------- */

function confirmDialog(title, message, onYes) {
  openModal(title, '<p class="hint" style="font-size:13px">' + escapeAttr(message) + '</p>' +
    '<div class="modal-actions"><button class="btn" id="cf-no">取消</button><button class="btn danger" id="cf-yes">确定</button></div>');
  $('#cf-no').onclick = closeModal;
  $('#cf-yes').onclick = () => { closeModal(); onYes(); };
}

function openPathDialog(title, initial, onConfirm, native) {
  openModal(title, `
    <label>路径<input id="pd-path" type="text" value="${escapeAttr(initial || '')}" placeholder="可直接用屏幕键盘输入"></label>
    <p class="hint">在输入框上按 A 呼出屏幕键盘，输入完整路径后按确定。</p>
    <div class="modal-actions">
      <button class="btn" id="pd-native">系统选择器</button>
      <button class="btn" id="pd-cancel">取消</button>
      <button class="btn primary" id="pd-ok">确定</button>
    </div>`);
  $('#pd-ok').onclick = async () => {
    const p = $('#pd-path').value.trim();
    if (!p) { toast('请输入路径'); return; }
    const ok = await onConfirm(p);
    if (ok !== false) closeModal();
  };
  $('#pd-cancel').onclick = closeModal;
  $('#pd-native').onclick = async () => {
    const p = await native();
    if (p) { $('#pd-path').value = p; setFocus($('#pd-ok')); }
  };
  setFocus($('#pd-path'));
}

/* ---------- 页面渲染 ---------- */

function renderHero() {
  const list = visibleGames();
  const g = list[selected];
  const title = $('#hero-title');
  const meta = $('#hero-meta');
  const desc = $('#hero-desc');
  const logo = $('#hero-logo');

  if (!g) {
    const dBg = $('#detail-bg');
    if (dBg) dBg.style.backgroundImage = 'none';
    logo.style.display = 'none';
    title.textContent = '没有游戏';
    meta.innerHTML = '';
    desc.textContent = '按方向键移动到「手动导入游戏」或「扫描平台游戏」，按 A 添加你的第一款游戏。';
    return;
  }

  const bg = 'media://' + g.id + '/background?t=' + (g.mediaVersion || 0);
  const dBg = $('#detail-bg');
  if (dBg) dBg.style.backgroundImage = 'url("' + bg + '")';
  logo.onerror = () => { logo.style.display = 'none'; };
  logo.src = mediaUrl(g, 'logo');
  logo.style.display = '';
  title.textContent = g.name || '未命名游戏';
  meta.innerHTML = [
    '<span class="meta">' + (g.platform || 'PC') + '</span>',
    '<span class="meta">已游玩 ' + fmtMinutes(g.playtimeMinutes) + '</span>',
    g.lastPlayed ? '<span class="meta">最近 ' + new Date(g.lastPlayed).toLocaleDateString('zh-CN') + '</span>' : '',
    g.favorite ? '<span class="meta">收藏</span>' : ''
  ].join('');
  desc.textContent = g.description || '在详情页可编辑游戏信息，或从 Steam / SteamGridDB / IGDB 下载封面、背景与图标。';
}

function updateCardSelection() {
  $$('#grid .game-card').forEach((c, i) => c.classList.toggle('selected', i === selected));
}

function renderGrid() {
  const grid = $('#grid');
  const list = visibleGames();
  const hadCardFocus = !!(focusEl && focusEl.classList.contains('game-card'));
  grid.innerHTML = '';
  grid.classList.toggle('empty-state', !list.length);
  if (selected >= list.length) selected = Math.max(0, list.length - 1);

  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '这里还没有游戏，按方向键移动到「手动导入游戏」或「扫描平台游戏」并按 A 开始添加。';
    grid.appendChild(empty);
    renderHero();
    return;
  }

  list.forEach((g, i) => {
    const card = document.createElement('div');
    card.className = 'game-card' + (i === selected ? ' selected' : '');

    const coverWrap = document.createElement('div');
    coverWrap.className = 'cover-wrap';

    const img = document.createElement('img');
    img.className = 'cover';
    img.src = mediaUrl(g, 'cover');
    const ph = document.createElement('div');
    ph.className = 'cover-ph';
    ph.textContent = (g.name || '?').slice(0, 1).toUpperCase();
    ph.style.display = 'none';
    img.onerror = () => {
      img.remove();
      ph.style.display = 'flex';
    };

    coverWrap.appendChild(img);
    coverWrap.appendChild(ph);
    // 主机类型徽标（封面左上角）
    const badge = platformBadge(g);
    if (badge) {
      const tag = document.createElement('div');
      tag.className = 'plat-badge';
      tag.style.setProperty('--b-c1', badge.c1);
      tag.style.setProperty('--b-c2', badge.c2);
      tag.title = badge.label;
      // 缩写与中文名相同/已包含时只显示一段，避免 "PC PC"、"GBA GBA" 重复
      const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9\u4e00-\u9fa5]/g, '');
      const dup = norm(badge.short) === norm(badge.label) || norm(badge.label).indexOf(norm(badge.short)) >= 0;
      if (dup) {
        tag.classList.add('single');
        tag.innerHTML = '<span class="pb-label">' + escapeAttr(badge.label) + '</span>';
      } else {
        tag.innerHTML = '<span class="pb-ico">' + escapeAttr(badge.short) + '</span><span class="pb-label">' + escapeAttr(badge.label) + '</span>';
      }
      coverWrap.appendChild(tag);
    }

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = g.name || '未命名';

    card.appendChild(coverWrap);
    card.appendChild(name);
    if (g.favorite) {
      const dot = document.createElement('div');
      dot.className = 'fav-dot';
      coverWrap.appendChild(dot);
    }
    card.onclick = () => { setSelected(i, false); setFocus(card); openDetail(g); };
    grid.appendChild(card);
  });

  const active = grid.children[selected];
  if (active && active.scrollIntoView) active.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  if (hadCardFocus && active) { clearFocus(); setFocus(active); }
  renderHero();
}

function setSelected(i, rerender = true) {
  const list = visibleGames();
  if (!list.length) return;
  selected = (i + list.length) % list.length;
  if (rerender) renderGrid();
  else { updateCardSelection(); renderHero(); }
}

function render() {
  const titles = { all: '全部游戏', recent: '最近游玩', favorites: '我的收藏' };
  $('#lib-title').textContent = titles[filter] || '全部游戏';
  renderGrid();
}

function switchView(view) {
  if (lightboxOpen()) closeShotLightbox();
  const changed = currentView !== view;
  currentView = view;
  $('#view-home').classList.toggle('hidden', view === 'settings' || view === 'detail' || view === 'store');
  $('#app').classList.toggle('detail-mode', view === 'detail');
  $('#view-detail').classList.toggle('hidden', view !== 'detail');
  $('#view-settings').classList.toggle('hidden', view !== 'settings');
  $('#view-store').classList.toggle('hidden', view !== 'store');
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view || (view === 'detail' && b.dataset.view === 'home')));

  if (view === 'home' || view === 'recent' || view === 'favorites') {
    filter = view === 'home' ? 'all' : view;
    selected = 0;
    render();
  }
  if (view === 'settings') renderSettings();
  if (view === 'store') renderStore();
  updateGpHint();
  if (changed && !overlayOpen()) { clearFocus(); setFocus(defaultFocus()); }
}

function switchSettingsTab(name, enterContent = false) {
  const tab = document.querySelector('.set-tab[data-tab="' + name + '"]');
  const panel = document.querySelector('.set-panel[data-panel="' + name + '"]');
  if (!tab || !panel) return;
  $$('.set-tab').forEach(t => t.classList.toggle('active', t === tab));
  $$('.set-panel').forEach(p => p.classList.toggle('hidden', p !== panel));
  if (name === 'about') renderAboutPanel();
  if (name === 'cores') loadCoresPanel();
  if (name === 'data') loadDownloadPanel();
  if (name === 'display') refreshDisplayInfo();
  if (name === 'audio') refreshAudioInfo();
  if (name === 'controller') renderKeyBindings();
  if (name === 'network') { refreshNetworkInfo(); if (!$('#net-list').children.length) scanNetworks(); }
  if (name === 'storage') refreshStorageInfo();
  if (!enterContent) setFocus(tab);
}

/* ---------- 截图放大预览 ---------- */
let lightboxShots = [];
let lightboxIndex = 0;
let focusBeforeLightbox = null;

function renderLightboxShot() {
  const img = $('#shot-lightbox-img');
  if (!img || !lightboxShots[lightboxIndex]) { closeShotLightbox(); return; }
  img.src = lightboxShots[lightboxIndex];
  $('#lightbox-count').textContent = (lightboxIndex + 1) + ' / ' + lightboxShots.length;
  const multi = lightboxShots.length > 1;
  $('#lightbox-prev').disabled = !multi;
  $('#lightbox-next').disabled = !multi;
}

function openShotLightbox(urls, idx) {
  if (!urls || !urls.length) return;
  focusBeforeLightbox = focusEl;
  lightboxShots = urls.slice();
  lightboxIndex = Math.max(0, Math.min(Number(idx) || 0, lightboxShots.length - 1));
  updateLightboxHint();
  $('#shot-lightbox').classList.remove('hidden');
  renderLightboxShot();
  clearFocus();
}

function closeShotLightbox() {
  if (!lightboxOpen()) return;
  $('#shot-lightbox').classList.add('hidden');
  lightboxShots = [];
  const back = focusBeforeLightbox && isShown(focusBeforeLightbox) ? focusBeforeLightbox : defaultFocus();
  focusBeforeLightbox = null;
  clearFocus();
  setFocus(back);
}

function lightboxStep(delta) {
  if (!lightboxOpen() || lightboxShots.length < 2) return;
  lightboxIndex = (lightboxIndex + delta + lightboxShots.length) % lightboxShots.length;
  renderLightboxShot();
}

function renderDetailFacts(g) {
  const box = $('#detail-facts');
  if (box) {
    const facts = [];
    const add = (k, v) => { if (v) facts.push({ k, v }); };
    if (g.releaseDate) add('发行日期', g.releaseDate);
    if (g.rating) add(g.ratingSource || '评分', g.rating + ' / 100');
    if (g.ageRating) add('分级', g.ageRating);
    if (g.developers && g.developers.length) add('开发商', g.developers.join('、'));
    if (g.publishers && g.publishers.length) add('发行商', g.publishers.join('、'));
    if (g.genres && g.genres.length) add('类型', g.genres.join(' / '));
    if (g.modes && g.modes.length) add('模式', g.modes.join(' / '));
    if (g.criticScore) add('媒体评分', g.criticScore + ' / 100');
    box.innerHTML = facts.map(f =>
      '<div class="detail-fact"><div class="fk">' + escapeAttr(f.k) +
      '</div><div class="fv">' + escapeAttr(f.v) + '</div></div>').join('');
  }
  const shots = $('#detail-shots');
  if (shots) {
    shots.innerHTML = '';
    const count = Math.min(3, Number(g.shots) || 0);
    const urls = [];
    for (let i = 1; i <= count; i++) {
      const url = 'media://' + g.id + '/shot' + i + '?t=' + (g.mediaVersion || 0);
      urls.push(url);
      const img = document.createElement('img');
      img.className = 'detail-shot';
      img.tabIndex = 0;
      img.src = url;
      img.alt = '截图 ' + i;
      img.title = '点击或按确认键放大查看截图';
      img.onerror = () => { img.remove(); };
      img.onclick = () => openShotLightbox(urls, i - 1);
      shots.appendChild(img);
    }
  }
}

function openDetail(g) {
  if (!g) return;
  currentGame = g;
  const dBg = $('#detail-bg');
  if (dBg) dBg.style.backgroundImage = 'url("media://' + g.id + '/background?t=' + (g.mediaVersion || 0) + '")';
  renderDetailFacts(g);
  const desc = $('#detail-desc');
  if (g.descriptionZh) {
    desc.textContent = g.descriptionZh;
    desc.classList.remove('empty');
  } else {
    desc.textContent = '尚无简介，点击「下载素材」可自动获取并按所选语言翻译。';
    desc.classList.add('empty');
  }

  const cover = $('#detail-cover');
  const coverPh = $('#detail-cover-ph');
  coverPh.textContent = (g.name || '?').slice(0, 1).toUpperCase();
  cover.onerror = () => { cover.style.display = 'none'; coverPh.style.display = 'flex'; };
  cover.onload = () => { cover.style.display = ''; coverPh.style.display = 'none'; };
  cover.style.display = '';
  coverPh.style.display = 'none';
  cover.src = mediaUrl(g, 'cover');

  const logo = $('#detail-logo');
  logo.onerror = () => { logo.style.display = 'none'; };
  logo.style.display = '';
  logo.src = mediaUrl(g, 'logo');

  $('#detail-name').textContent = g.name || '未命名游戏';
  $('#detail-meta').innerHTML = [
    '<span class="meta">' + (g.platform || 'PC') + '</span>',
    '<span class="meta">启动 ' + (g.launchCount || 0) + ' 次</span>',
    '<span class="meta">累计 ' + fmtMinutes(g.playtimeMinutes) + '</span>',
    '<span class="meta">最近 ' + (g.lastPlayed ? new Date(g.lastPlayed).toLocaleDateString('zh-CN') : '从未') + '</span>'
  ].join('');
  const favBtn = $('#detail-fav');
  if (favBtn) {
    favBtn.classList.toggle('is-fav', !!g.favorite);
    favBtn.title = g.favorite ? '取消收藏' : '收藏';
    const ico = favBtn.querySelector('.btn-ico');
    if (ico) ico.textContent = g.favorite ? '★' : '☆';
  }
  switchView('detail');
}

function openConfig() {
  if (!currentGame) return;
  const g = currentGame;
  openModal('启动配置 - ' + (g.name || '未命名游戏'), `
    <div class="form-grid">
      <label>显示名称<input id="f-name" type="text" value="${escapeAttr(g.name || '')}"></label>
      <label>启动程序<span class="input-row"><input id="f-exe" type="text" value="${escapeAttr(g.exePath || '')}"><button id="f-exe-browse" class="mini-btn">键盘</button><button id="f-exe-native" class="mini-btn">浏览</button></span></label>
      <label>启动参数<input id="f-args" type="text" value="${escapeAttr(g.args || '')}" placeholder="例如 -windowed -nohlt"></label>
      <label>工作目录<input id="f-cwd" type="text" value="${escapeAttr(g.cwd || '')}" placeholder="留空则使用程序所在目录"></label>
      <label>Steam AppID<input id="f-appid" type="text" value="${escapeAttr(g.appId || '')}" placeholder="用于 Steam 素材与所选语言简介获取"></label>
    </div>
    <p class="hint">修改后点击「保存修改」，窗口会自动关闭。</p>
    <div class="modal-actions"><button class="btn primary" id="f-save">保存修改</button></div>
  `);

  $('#f-exe-browse').onclick = () => openKeyboard($('#f-exe'));
  $('#f-exe-native').onclick = async () => {
    const p = await api.openFile();
    if (p) { $('#f-exe').value = p; setFocus($('#f-exe')); }
  };
  $('#f-save').onclick = async () => {
    g.name = $('#f-name').value.trim() || g.name;
    g.exePath = $('#f-exe').value.trim();
    g.args = $('#f-args').value.trim();
    g.cwd = $('#f-cwd').value.trim();
    g.appId = $('#f-appid').value.trim();
    await api.saveGames(games);
    closeModal();
    openDetail(g);
    render();
    toast('启动配置已保存');
  };
}

async function toggleFavorite() {
  const list = visibleGames();
  const g = list[selected];
  if (!g) return;
  g.favorite = !g.favorite;
  await api.saveGames(games);
  render();
  toast(g.favorite ? '已加入收藏' : '已取消收藏');
}

async function launchGame(g) {
  if (!g) return;
  // 模拟器游戏首次启动可能要下载内核（几秒），先给提示避免误以为卡死
  if (g.platformId) {
    try {
      const st = await api.coresStatus();
      const plat = st.platforms.find(p => p.id === g.platformId);
      const active = plat && plat.cores.find(c => c.id === plat.default);
      if (active && (!active.complete || !active.upToDate)) toast('正在准备游戏内核，请稍候…');
    } catch (e) { /* 状态查询失败不影响启动 */ }
  }
  const r = await api.launchGame(g);
  if (!r.ok) { toast(r.error || '启动失败'); return; }
  toast('正在启动 ' + g.name);
  setTimeout(() => api.showDesktop(), 500);
}

const DOWNLOAD_LANG_LABELS = { 'zh-CN': '简体中文', 'en': 'English', 'ja': '日本語', 'zh-TW': '繁體中文' };
function downloadLang() {
  return DOWNLOAD_LANG_LABELS[settings.language] ? settings.language : 'zh-CN';
}
function downloadLangLabel() {
  return DOWNLOAD_LANG_LABELS[downloadLang()];
}

// 资料下载串行执行，避免详情页按钮与批量导入并发时互相覆盖同一份 games.json
let mediaDownloadChain = Promise.resolve();
function queueMediaDownload(fn) {
  const next = mediaDownloadChain.then(fn, fn);
  mediaDownloadChain = next.catch(() => {});
  return next;
}

// 只更新指定游戏的资料：素材、简介、详情元数据；rename=true 时额外把名称译为所选语言
async function _downloadMediaFor(g, source, opts = {}) {
  if (!g) return { okCount: 0, descOk: false };
  // 在游戏库中按 id 定位唯一对象，确保只改动当前这一款游戏
  const target = games.find(x => x.id === g.id) || g;
  const lang = downloadLang();
  const langLabel = DOWNLOAD_LANG_LABELS[lang];
  const names = { steam: 'Steam CDN', sgdb: 'SteamGridDB', igdb: 'IGDB' };
  const sources = source === 'all'
    ? (settings && settings.steamGridKey ? ['steam', 'sgdb', 'igdb'] : ['steam', 'igdb'])
    : [source];
  let okCount = 0;
  let anyOk = false;
  let detailsOk = false;

  // 下载前：把当前显示名译成英文，用英文名搜 IGDB/Steam 命中率更高。
  // 素材按 game.id 存盘，因此用同 id 的副本去下载，不影响最终入库对象。
  const displayName = String(target.name || '').trim();
  let searchName = displayName;
  let nameChanged = false;
  if (/[\u3400-\u9fff\u3040-\u30ff]/.test(displayName)) {
    try {
      toast('正在把游戏名译成英文…');
      const en = await api.translateName(displayName, 'auto', 'en');
      if (en && en.ok && en.text) searchName = en.text;
    } catch (e) { /* 翻译失败沿用当前名称 */ }
  }
  const searchGame = Object.assign({}, target, { name: searchName });

  for (const s of sources) {
    toast('正在从 ' + names[s] + ' 下载素材…');
    let r;
    try {
      r = await api.downloadMedia(searchGame, settings, s, ['cover', 'background', 'icon', 'logo']);
    } catch (e) {
      continue;
    }
    if (!r.ok) continue;
    for (const item of r.results) {
      if (item.ok) { anyOk = true; okCount++; }
    }
  }

  // 素材下载后同步获取简介，按设置中所选语言请求/翻译（用英文名查）
  let descOk = false;
  try {
    toast('正在获取 ' + langLabel + ' 简介…');
    const d = await api.downloadDescription(searchGame, lang);
    if (d && d.ok && d.text) {
      target.descriptionZh = d.text;
      target.descriptionSource = d.source || '';
      descOk = true;
    }
  } catch (e) { /* 简介获取失败不影响素材结果 */ }

  // 获取 Playnite 风格详情资料（发行日期、开发商、发行商、类型、分级、评分、链接、截图）
  try {
    toast('正在获取游戏详情资料…');
    const info = await api.downloadDetails(searchGame, lang);
    if (info && info.ok) {
      if (info.releaseDate) target.releaseDate = info.releaseDate;
      if (info.developers && info.developers.length) target.developers = info.developers;
      if (info.publishers && info.publishers.length) target.publishers = info.publishers;
      if (info.genres && info.genres.length) target.genres = info.genres;
      if (info.modes && info.modes.length) target.modes = info.modes;
      if (info.ageRating) target.ageRating = info.ageRating;
      if (info.rating) { target.rating = info.rating; target.ratingSource = info.ratingSource || ''; }
      if (info.criticScore) target.criticScore = info.criticScore;
      if (info.links && info.links.length) target.links = info.links;
      if (info.shots) target.shots = info.shots;
      detailsOk = true;
    }
  } catch (e) { /* 详情元数据失败不影响素材结果 */ }

  // 入库流程需要把名称译为所选语言；详情页按钮只更新资料，保留用户设置的显示名称
  if (opts.rename) {
    try {
      if (searchName && !/[\u3400-\u9fff\u3040-\u30ff]/.test(searchName)) {
        if (lang === 'en') {
          if (searchName !== target.name) { target.name = searchName; nameChanged = true; }
        } else {
          toast('正在把游戏名译为' + langLabel + '…');
          const localized = await api.translateName(searchName, 'en', lang);
          if (localized && localized.ok && localized.text && localized.text !== target.name) {
            target.name = localized.text;
            nameChanged = true;
          }
        }
      }
    } catch (e) { /* 翻译失败沿用原名称 */ }
  }

  if (anyOk || descOk || detailsOk) target.mediaVersion = (target.mediaVersion || 0) + 1;
  if (anyOk || descOk || detailsOk || nameChanged) {
    await api.saveGames(games);
    // 仅当仍停留在同一款游戏的详情页时刷新，避免误刷其他游戏
    if (currentGame && currentGame.id === target.id && currentView === 'detail') openDetail(target);
  }
  render();
  if (anyOk) toast('已更新「' + (target.name || '当前游戏') + '」' + okCount + ' 项素材' +
    (descOk ? '，简介已更新' : '') + (detailsOk ? '，资料已更新' : ''));
  else if (descOk || detailsOk) toast('「' + (target.name || '当前游戏') + '」的资料已更新');
  else toast('没有下载到素材，请检查 AppID 或游戏名称');
  return { okCount, descOk, detailsOk };
}

// 带按钮加载态的包装：下载期间按钮置灰 + 小圆圈转，结束/异常都恢复
async function downloadMediaFor(g, source, btn) {
  // 未传 btn 时默认操作详情页下载按钮；传 null 表示无按钮（首页快捷键），不碰详情页按钮
  const button = btn === undefined ? $('#detail-download') : btn;
  setBtnLoading(button, true);
  try {
    await queueMediaDownload(() => _downloadMediaFor(g, source, { rename: false }));
  } finally {
    setBtnLoading(button, false);
  }
}

// 批量下载资料（供导入流程使用）：英文名称/简介按所选语言翻译后再存储
async function downloadMediaSilent(g, onStep) {
  if (onStep) onStep('下载资料并翻译为' + downloadLangLabel() + '…');
  return await queueMediaDownload(() => _downloadMediaFor(g, 'all', { rename: true }));
}

/* ---------- 在线游戏商店 ---------- */

function storeCoverUrl(item) {
  if (typeof item.cover !== 'string' || !item.cover) return '';
  return storeUI.coverCache[item.cover] || '';
}

// 商店缩略图兜底图标：按平台画掌机/摇杆/软盘/手柄，避免封面缺失时只显示一个汉字
function storeThumbIcon(platform) {
  const p = String(platform || '');
  const cat = storeUI.cats.find(c => c.id === p);
  const accent = (cat && cat.accent) || '#137bc1';
  let shape;
  if (['gb', 'gba', 'nds', 'psp'].includes(p)) {
    shape = '<rect x="11" y="5" width="26" height="38" rx="3"/>' +
      '<rect x="14" y="9" width="20" height="15" rx="1.5" class="ph-cut"/>' +
      '<path d="M15 31h7M18.5 27.5v7" class="ph-line"/>' +
      '<circle cx="31" cy="30" r="2" class="ph-dot"/><circle cx="31" cy="35.5" r="2" class="ph-dot"/>';
  } else if (p === 'arcade') {
    shape = '<rect x="8" y="7" width="32" height="21" rx="2"/>' +
      '<path d="M7 28h34l3 13H4z"/>' +
      '<circle cx="16" cy="34.5" r="2" class="ph-dot"/><circle cx="23" cy="34.5" r="2" class="ph-dot"/>' +
      '<path d="M33 34v-6M30 28h6" class="ph-line"/>';
  } else if (p === 'dos') {
    shape = '<path d="M9 7h23l7 7v27H9z"/>' +
      '<path d="M15 7v14h16V7" class="ph-cut"/>' +
      '<rect x="15" y="27" width="18" height="14" rx="1" class="ph-cut"/>';
  } else {
    shape = '<path d="M13 14h22c5 0 8 3.5 9 9l1.5 10c.4 2.6-1.8 4.6-4.2 3.3L35 33H13l-6.3 3.3c-2.4 1.3-4.6-.7-4.2-3.3L4 23c1-5.5 4-9 9-9z"/>' +
      '<path d="M14 22h7M17.5 18.5v7" class="ph-line"/>' +
      '<circle cx="31" cy="21" r="2" class="ph-dot"/><circle cx="36" cy="25" r="2" class="ph-dot"/>';
  }
  return '<svg class="store-thumb-icon" viewBox="0 0 48 48" aria-hidden="true" style="color:' + escapeAttr(accent) + '">' + shape + '</svg>';
}

async function resolveStoreCovers(items) {
  const urls = [...new Set(items.map(it => it.cover).filter(c => typeof c === 'string' && c && !(c in storeUI.coverCache)))];
  if (!urls.length) return;
  // 分批代理下载，避免整页并发过多导致掌机网络超时
  for (let i = 0; i < urls.length; i += 6) {
    await Promise.all(urls.slice(i, i + 6).map(async url => {
      try {
        const r = await api.storeCover(url);
        storeUI.coverCache[url] = (r && r.ok && r.url) ? r.url : '';
      } catch (e) {
        storeUI.coverCache[url] = '';
      }
    }));
  }
}

async function loadStoreStatus() {
  try {
    const r = await api.storeStatus();
    storeUI.status = r || null;
    renderStoreStatus();
    if ((r && (r.building || r.langSync)) || storeUI.buildingLocal) {
      clearTimeout(storeUI.buildPoll);
      storeUI.buildPoll = setTimeout(async () => {
        if (currentView !== 'store') return;
        const wasSyncing = !!(r && r.langSync);
        await loadStoreStatus();
        if (wasSyncing && !(storeUI.status && storeUI.status.langSync)) loadStoreList();
      }, 1500);
    }
    return r;
  } catch (e) { return null; }
}

function renderStoreStatus() {
  const box = $('#store-status');
  if (!box) return;
  const r = storeUI.status;
  if (!r) { box.textContent = ''; box.classList.remove('show'); return; }
  let text = '';
  if (r.building || storeUI.buildingLocal) {
    text = '正在建立索引：' + (r.progress || '请稍候…');
  } else if (r.langSync) {
    text = r.progress || '正在按所选语言更新商店标题…';
  } else if (r.error) {
    text = '索引更新失败：' + r.error + '（点「更新索引」重试）';
  } else if (r.count > 0) {
    const when = r.builtAt ? new Date(r.builtAt * 1000).toLocaleDateString('zh-CN') : '';
    text = '在线库 ' + r.count + ' 款' + (when ? '（' + when + '更新）' : '');
  } else {
    text = '在线库为空 · 点「源站设置」填入源站地址后更新索引';
  }
  box.textContent = text;
  box.classList.toggle('show', !!text);
}

async function loadStoreCats() {
  try {
    const r = await api.storeCategories();
    storeUI.cats = (r && r.platforms) || [];
  } catch (e) {
    storeUI.cats = [];
  }
  renderStoreCats();
}

function renderStoreCats() {
  const box = $('#store-cats');
  if (!box) return;
  if (!storeUI.cats.length) { box.innerHTML = ''; return; }
  const frag = document.createDocumentFragment();
  const all = document.createElement('button');
  all.className = 'store-cat' + (storeUI.platform ? '' : ' on');
  all.dataset.plat = '';
  all.textContent = '全部';
  frag.appendChild(all);
  for (const c of storeUI.cats) {
    const b = document.createElement('button');
    b.className = 'store-cat' + (storeUI.platform === c.id ? ' on' : '');
    b.dataset.plat = c.id;
    b.textContent = c.name + ' ' + c.count;
    frag.appendChild(b);
  }
  box.replaceChildren(frag);
}

function renderStorePager() {
  const nav = $('#store-pager');
  if (!nav) return;
  if (storeUI.pages <= 1) { nav.innerHTML = ''; nav.classList.remove('show'); return; }
  const { page, pages, total } = storeUI;
  nav.classList.add('show');
  const nums = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - page) <= 2) nums.push(i);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  nav.innerHTML =
    '<button class="pg-btn" data-pg="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>‹ 上一页</button>' +
    nums.map(n => n === '…' ? '<span class="pg-ell">…</span>'
      : '<button class="pg-num' + (n === page ? ' on' : '') + '" data-pg="' + n + '">' + n + '</button>').join('') +
    '<button class="pg-btn" data-pg="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页 ›</button>' +
    '<span class="pg-info">第 ' + page + ' / ' + pages + ' 页 · 共 ' + total + ' 款</span>';
}

async function loadStoreList() {
  const grid = $('#store-grid');
  if (!grid) return;
  if (storeUI.loading) return;
  storeUI.loading = true;
  grid.classList.add('loading');
  let r;
  try {
    r = await api.storeList(storeUI.platform, storeUI.q, storeUI.page, storeUI.pageSize);
  } catch (e) {
    grid.classList.remove('loading');
    storeUI.loading = false;
    grid.innerHTML = '<div class="store-empty">读取失败，请重试</div>';
    return;
  }
  grid.classList.remove('loading');
  storeUI.loading = false;
  storeUI.items = (r && r.items) || [];
  storeUI.total = (r && r.total) || 0;
  storeUI.pages = Math.max(1, (r && r.pages) || 1);
  storeUI.page = Math.max(1, Math.min(storeUI.pages, (r && r.page) || 1));

  await resolveStoreCovers(storeUI.items);
  renderStorePager();

  if (!storeUI.items.length) {
    grid.innerHTML = '<div class="store-empty">' + (storeUI.q ? '没有匹配的游戏' : '在线库还没有游戏，请先点「更新索引」') + '</div>';
    return;
  }

  // 8位牛风格紧凑行：小图标 + 游戏名 + 游戏描述（这里只是下载区，不是游戏库海报墙）
  const frag = document.createDocumentFragment();
  storeUI.items.forEach((it, i) => {
    const card = document.createElement('div');
    card.className = 'store-card';
    card.dataset.idx = String(i);
    const cover = storeCoverUrl(it);
    const plat = storeUI.cats.find(c => c.id === it.platform);
    const thumb = document.createElement('div');
    thumb.className = 'store-thumb';
    if (cover) {
      const img = document.createElement('img');
      img.src = cover;
      img.alt = '';
      img.onerror = () => { img.remove(); thumb.innerHTML = storeThumbIcon(it.platform); };
      thumb.appendChild(img);
    } else {
      thumb.innerHTML = storeThumbIcon(it.platform);
    }
    const body = document.createElement('div');
    body.className = 'store-card-body';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = it.title || '未命名';
    const desc = document.createElement('div');
    desc.className = 'store-desc';
    const bits = [];
    if (plat) bits.push(plat.name);
    else if (it.platform) bits.push(it.platform);
    if (it.year) bits.push(it.year);
    if (it.rating) bits.push('★' + it.rating);
    if (it.have) bits.push('已下载');
    desc.textContent = bits.join(' · ') || '点击查看详情并下载';
    body.appendChild(name);
    body.appendChild(desc);
    card.appendChild(thumb);
    card.appendChild(body);
    if (it.have) {
      const done = document.createElement('span');
      done.className = 'store-have';
      done.textContent = '✓';
      card.appendChild(done);
    }
    frag.appendChild(card);
  });
  grid.replaceChildren(frag);
  setFocus(grid.firstElementChild);
}

function openStoreDetail(idx) {
  const it = storeUI.items[idx];
  if (!it) return;
  const cover = storeCoverUrl(it);
  const plat = storeUI.cats.find(c => c.id === it.platform);
  const meta = [plat ? plat.name : (it.platform || ''), it.year || '', it.rating ? '评分 ' + it.rating : ''].filter(Boolean).join(' · ');
  openModal(it.title || '游戏详情', `
    <div class="store-detail">
      <div class="store-detail-cover">${cover ? '<img src="' + escapeAttr(cover) + '" alt="">' : '<div class="store-thumb-ph big">' + storeThumbIcon(it.platform) + '</div>'}</div>
      <div class="store-detail-info">
        <div class="store-detail-meta">${escapeAttr(meta)}</div>
        <p class="hint">${it.have ? '本地已有这个文件，点击后不会重复下载，只更新封面、背景、图标、Logo 与所选语言简介。' : '点击下载会把游戏文件保存到本地、加入游戏库，并自动下载封面、背景、图标、Logo 与所选语言简介。'}</p>
        <div class="store-dl-state" id="store-dl-state"></div>
        <div class="modal-actions"><button class="btn primary" id="store-dl-go">${it.have ? '更新资料' : '下载游戏并补资料'}</button></div>
      </div>
    </div>
  `, true);
  $('#store-dl-go').onclick = () => startStoreDownload(it, $('#store-dl-go'));
  setFocus($('#store-dl-go'));
}

async function startStoreDownload(item, btn) {
  setBtnLoading(btn, true);
  const state = $('#store-dl-state');
  state.textContent = '正在加入下载队列…';
  let r;
  try { r = await api.storeDownload(item.slug, item.platform); }
  catch (e) {
    setBtnLoading(btn, false); btn.textContent = '重试';
    state.textContent = '下载失败：' + e.message;
    return;
  }
  if (!r || !r.ok) {
    setBtnLoading(btn, false); btn.textContent = '重试';
    state.textContent = '下载失败：' + ((r && r.error) || '未知错误');
    return;
  }
  btn.textContent = '下载中…';
  const job = r.job;
  const tick = async () => {
    let st;
    try { st = await api.storeProgress(job); }
    catch (e) { st = { phase: 'error', error: '查询进度失败' }; }
    if (!st) st = { phase: 'error', error: '任务丢失' };
    if (st.phase === 'done') {
      state.textContent = (st.skipped ? '完成：本地已有文件，已更新 ' : '完成：已入库，下载 ') + st.okCount + ' 项素材' + (st.descOk ? '，简介已更新' : '') + (st.warn && !st.skipped ? '（' + st.warn + '）' : '');
      btn.textContent = '已下载';
      setBtnLoading(btn, false);
      games = await api.getGames();
      item.have = true;
      render();
      return;
    }
    if (st.phase === 'error') {
      state.textContent = '下载失败：' + (st.error || '未知错误');
      btn.textContent = '重试'; setBtnLoading(btn, false);
      return;
    }
    if (st.phase === 'downloading') {
      btn.textContent = st.total ? Math.round((st.got / st.total) * 100) + '%' : (st.got ? Math.round(st.got / 1024) + ' KB' : '下载中…');
      state.textContent = '正在下载游戏文件…';
    } else if (st.phase === 'media') {
      btn.textContent = '补资料…';
      state.textContent = st.step || '正在下载素材…';
    }
    setTimeout(tick, 700);
  };
  setTimeout(tick, 500);
}

async function openStoreSource() {
  const src = String((settings && settings.storeSource) || '').trim();
  openModal('在线库源站设置', `
    <div class="form-grid">
      <label style="grid-column:1/-1">源站地址<input id="ss-url" type="text" value="${escapeAttr(src)}" placeholder="https://retrogamesnexus.com"></label>
    </div>
    <p class="hint">填入在线库源站地址后点「更新索引」抓取游戏列表；页面格式与 8 位牛在线库一致（/zh-TW/games?page=N）。源站封面经本地代理缓存，避免防盗链白图。这里是下载区，游戏下载后会自动加入游戏库。</p>
    <div class="modal-actions"><button class="btn primary" id="ss-save">保存并关闭</button></div>
  `, false);
  $('#ss-save').onclick = async () => {
    settings.storeSource = $('#ss-url').value.trim();
    await api.saveSettings(settings);
    closeModal();
    toast(settings.storeSource ? '源站已保存，点「更新索引」开始抓取' : '已清空源站，在线库将显示为空');
    loadStoreStatus();
  };
  setFocus($('#ss-url'));
}

async function rebuildStoreIndex() {
  if (storeUI.buildingLocal) { toast('正在抓取中，请稍候'); return; }
  // 源站地址以 settings 为准（storeStatus().source 来自索引文件，只在抓取成功后才有）
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  if (!src) {
    openStoreSource();
    toast('请先配置源站地址');
    return;
  }
  confirmDialog('更新在线库索引', '从源站重新抓取游戏列表并覆盖旧索引，可能需要几分钟。是否开始？', () => {
    storeUI.buildingLocal = true;
    toast('已开始抓取，可继续浏览其它页面');
    // 抓取在主进程后台进行：不阻塞 UI，用轮询刷新进度，完成后刷新列表
    api.storeBuild(src, 'full').then(() => {
      storeUI.buildingLocal = false;
      clearTimeout(storeUI.buildPoll);
      loadStoreStatus();
      loadStoreCats();
      loadStoreList();
      toast('索引更新完成');
    }).catch(e => {
      storeUI.buildingLocal = false;
      clearTimeout(storeUI.buildPoll);
      loadStoreStatus();
      toast('抓取失败：' + ((e && e.message) || e));
    });
    setTimeout(loadStoreStatus, 250);
  });
}

function renderStore() {
  loadStoreStatus();
  loadStoreCats();
  loadStoreList();
}

/* ---------- 模拟器内核 ---------- */
let coresPoll = null;

function coresProgressShow(jobId) {
  const box = $('#cores-progress');
  if (!box) return;
  box.classList.remove('hidden');
  const tick = async () => {
    try {
      const p = await api.coresProgress(jobId);
      if (!p || p.phase === 'unknown') return;
      const pct = p.total ? Math.round((p.got || 0) / p.total * 100) : 0;
      const bar = $('#cores-bar'), pctEl = $('#cores-pct');
      if (bar) bar.style.width = Math.min(100, pct) + '%';
      if (pctEl) pctEl.textContent = pct + '%';
      if (p.phase === 'done' || p.phase === 'error') {
        clearTimeout(coresPoll);
        setTimeout(() => { if (box) box.classList.add('hidden'); }, 1200);
        loadCoresPanel();
        if (p.phase === 'error') toast('内核下载失败：' + (p.error || '未知错误'));
        else toast('内核下载完成');
        return;
      }
      coresPoll = setTimeout(tick, 400);
    } catch (e) { /* ignore */ }
  };
  clearTimeout(coresPoll);
  tick();
}

async function loadCoresPanel() {
  const env = $('#cores-env'), list = $('#cores-list');
  if (!env || !list) return;
  let st;
  try { st = await api.coresStatus(); }
  catch (e) { env.textContent = '无法读取内核状态：' + e.message; return; }
  if (st && st.runtime) {
    env.textContent = st.runtime.ok
      ? '运行环境正常 · 内核版本 ' + (st.version || '—') + ' · 来源 ' + (st.registry || 'npmmirror')
      : '运行环境缺少文件，请重新安装应用';
    env.classList.toggle('ok', !!(st.runtime.ok));
  }
  if (!st || !st.platforms) { list.innerHTML = ''; return; }
  let html = '';
  for (const p of st.platforms) {
    const active = p.cores.find(c => c.id === p.default) || p.cores[0];
    const ready = active && active.complete && active.upToDate;
    const partial = active && active.exists && !active.complete;
    const ver = ready && active.version ? active.version : (partial ? '需补齐' : '未下载');
    const opts = p.cores.map(c => '<option value="' + escapeAttr(c.id) + '"' + (c.id === p.default ? ' selected' : '') + '>' + escapeAttr(c.id) + (c.exists ? ' ✓' : '') + '</option>').join('');
    html += '<div class="core-row">'
      + '<div class="core-info"><b>' + escapeAttr(p.name) + '</b><span>' + escapeAttr(p.id) + '</span></div>'
      + '<select class="core-sel" data-pid="' + escapeAttr(p.id) + '">' + opts + '</select>'
      + '<span class="core-ver ' + (ready ? 'ok' : 'missing') + '">' + (ready ? '已装 ' + escapeAttr(ver) : (partial ? '缺变体 · 需更新' : '未下载')) + '</span>'
      + '<button class="btn core-dl" data-core="' + escapeAttr(active ? active.id : '') + '" data-force="1">' + (ready ? '更新' : (partial ? '补齐' : '下载')) + '</button>'
      + '</div>';
  }
  list.innerHTML = html;
  // 事件
  $$('#cores-list .core-sel').forEach(sel => {
    sel.onchange = async () => {
      const r = await api.coresSetDefault(sel.dataset.pid, sel.value);
      if (r && r.ok) { toast('默认内核已更新'); loadCoresPanel(); }
      else toast('设置失败：' + ((r && r.error) || '未知错误'));
    };
  });
  $$('#cores-list .core-dl').forEach(b => {
    b.onclick = async () => {
      const core = b.dataset.core;
      if (!core) return;
      b.disabled = true;
      const r = await api.coresDownload(core, b.dataset.force === '1');
      if (r && r.job) coresProgressShow(r.job);
      else if (r && r.ok) { b.disabled = false; toast('内核「' + core + '」已是最新'); loadCoresPanel(); }
      else { b.disabled = false; toast('下载失败：' + ((r && r.error) || '未知错误')); }
    };
  });
}

function openModal(title, html, wide) {
  focusBeforeModal = focusEl;
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  const box = $('#modal .modal-box');
  if (box) box.classList.toggle('wide', !!wide);
  $('#modal').classList.remove('hidden');
  clearFocus();
  setFocus(focusables()[0]);
}

function closeModal() {
  padTestOpen = false;
  $('#modal').classList.add('hidden');
  $('#modal-body').innerHTML = '';
  const back = focusBeforeModal && isShown(focusBeforeModal) ? focusBeforeModal : defaultFocus();
  focusBeforeModal = null;
  clearFocus();
  setFocus(back);
}

function openImport() {
  openModal('手动导入游戏', `
    <h2 style="font-size:14px;margin-bottom:10px">手动添加</h2>
    <div class="form-grid">
      <label>游戏名称<input id="i-name" type="text"></label>
      <label>启动程序<span class="input-row"><input id="i-exe" type="text"><button id="i-browse-native" class="mini-btn">浏览</button></span></label>
    </div>
    <div class="modal-actions"><button class="btn primary" id="i-save">添加游戏并下载资料</button></div>
  `);

  $('#i-browse-native').onclick = async () => {
    const p = await api.openFile();
    if (p) { $('#i-exe').value = p; setFocus($('#i-exe')); }
  };
  $('#i-save').onclick = async () => {
    const btn = $('#i-save');
    const name = $('#i-name').value.trim();
    const exePath = $('#i-exe').value.trim();
    if (!name || !exePath) { toast('请填写名称和启动程序'); return; }
    setBtnLoading(btn, true);
    const g = {
      id: 'g' + Date.now() + Math.floor(Math.random() * 1000),
      name, exePath,
      args: '', appId: '',
      cwd: '', platform: 'PC', favorite: false,
      lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
      addedAt: Date.now(), description: ''
    };
    games.push(g);
    await api.saveGames(games);
    setBtnLoading(btn, false);
    closeModal();
    selected = 0;
    render();
    toast('已添加 ' + name + '，正在下载资料并翻译为' + downloadLangLabel() + '…');
    await downloadMediaSilent(g);
  };

  setFocus($('#i-name'));
}

function openPlatformScan() {
  openModal('扫描平台游戏', `
    <h2 style="font-size:14px;margin-bottom:10px">选择扫描平台</h2>
    <div class="scan-platform-opts">
      <label class="check"><input type="checkbox" id="sp-steam" checked> Steam</label>
      <label class="check"><input type="checkbox" id="sp-epic" checked> Epic</label>
    </div>
    <p class="hint">按勾选的平台读取本机已安装游戏；添加时自动下载封面、背景、图标、Logo 及所选语言（当前：${downloadLangLabel()}）的简介与名称。</p>
    <div class="modal-actions" style="justify-content:flex-start">
      <button class="btn" id="sp-scan"><span class="btn-ico">⌕</span>扫描已安装的游戏</button>
    </div>
    <div class="scan-list" id="sp-list"></div>
    <div class="modal-actions"><button class="btn primary" id="sp-add">添加选中并下载资料</button></div>
  `);

  $('#sp-scan').onclick = async () => {
    const platforms = [];
    if ($('#sp-steam').checked) platforms.push('steam');
    if ($('#sp-epic').checked) platforms.push('epic');
    if (!platforms.length) { toast('请至少勾选一个平台'); return; }
    const btn = $('#sp-scan');
    const names = platforms.map(p => p === 'steam' ? 'Steam' : 'Epic').join(' / ');
    setBtnLoading(btn, true);
    toast('正在扫描 ' + names + '…');
    let r;
    try { r = await api.scanPlatforms({ platforms }); } catch (e) { r = null; }
    setBtnLoading(btn, false);
    const list = $('#sp-list');
    list.innerHTML = '';
    list._found = [];
    if (!r || !r.games || !r.games.length) {
      const parts = [];
      if ($('#sp-steam').checked && r && r.steam && !r.steam.ok && r.steam.error) parts.push('Steam：' + r.steam.error);
      if ($('#sp-epic').checked && r && r.epic && !r.epic.ok && r.epic.error) parts.push('Epic：' + r.epic.error);
      list.textContent = parts.length ? '未找到游戏（' + parts.join('；') + '）' : '未找到已安装的游戏';
      setFocus(btn);
      return;
    }
    // 与现有游戏库去重（按 appId 或 exePath）
    const existingIds = new Set(games.map(g => g.appId).filter(Boolean));
    const existingPaths = new Set(games.map(g => g.exePath).filter(Boolean));
    const fresh = r.games.filter(g => !(g.appId && existingIds.has(g.appId)) && !existingPaths.has(g.exePath));
    const skipped = r.games.length - fresh.length;
    r.games.forEach(g => {
      const isDup = !(fresh.includes(g));
      const row = document.createElement('label');
      row.className = 'scan-row';
      row.innerHTML = '<input type="checkbox" data-idx="' + r.games.indexOf(g) + '"' + (isDup ? ' disabled' : ' checked') + '> ' +
        '<span class="plat-tag">' + escapeAttr(g.platform) + '</span> ' +
        '<span>' + escapeAttr(g.name) + '</span> ' +
        '<span style="color:#98a1b0;margin-left:auto">' + (isDup ? '已存在' : (g.appId ? 'AppID ' + escapeAttr(g.appId) : escapeAttr(g.source || ''))) + '</span>';
      list.appendChild(row);
    });
    list._found = r.games;
    toast('找到 ' + r.games.length + ' 款' + (skipped ? '，' + skipped + ' 款已在库中' : '') + '，默认勾选未添加的');
    setFocus(list.querySelector('input:not([disabled])') ? list.querySelector('.scan-row') : btn);
  };

  $('#sp-add').onclick = async () => {
    const list = $('#sp-list');
    const found = list._found || [];
    const checked = Array.from(list.querySelectorAll('input:checked:not([disabled])'));
    if (!checked.length) { toast('请先勾选游戏'); return; }
    const added = [];
    for (const box of checked) {
      const item = found[Number(box.dataset.idx)];
      if (!item) continue;
      const g = {
        id: 'g' + Date.now() + Math.floor(Math.random() * 10000),
        name: item.name, exePath: item.exePath, args: item.args || '', appId: item.appId || '',
        cwd: item.cwd || '', platform: item.platform, favorite: false, lastPlayed: null,
        playtimeMinutes: 0, launchCount: 0, addedAt: Date.now(), description: ''
      };
      games.push(g);
      added.push(g);
    }
    await api.saveGames(games);
    closeModal();
    render();
    toast('已添加 ' + added.length + ' 款游戏，开始下载资料…');

    let totalOk = 0, totalDesc = 0;
    for (let i = 0; i < added.length; i++) {
      toast('下载资料 ' + (i + 1) + '/' + added.length + '：' + added[i].name);
      const res = await downloadMediaSilent(added[i]);
      totalOk += res.okCount;
      if (res.descOk) totalDesc++;
    }
    await api.saveGames(games);
    render();
    toast('资料下载完成：' + totalOk + ' 项素材' + (totalDesc ? '，' + totalDesc + ' 篇简介' : ''));
  };
}

function exportGames() {
  openPathDialog('导出游戏库', 'nebulax-games.json', async (path) => {
    const r = await api.exportGamesTo(games, path);
    toast(r.ok ? '已导出到 ' + r.path : '导出失败：' + r.error);
    return r.ok;
  }, () => toast('可在路径框输入目标文件'));
}

function importGames() {
  openPathDialog('导入游戏库', '', async (path) => {
    const r = await api.importGamesFrom(path);
    if (!r.ok) { toast(r.error || '导入失败'); return false; }
    const existing = new Set(games.map(g => g.exePath));
    let added = 0;
    for (const g of r.games) {
      if (!g.id || existing.has(g.exePath)) continue;
      games.push(g);
      added++;
    }
    await api.saveGames(games);
    render();
    toast('已导入 ' + added + ' 款游戏');
    return true;
  }, () => toast('可在路径框输入 JSON 文件'));
}

// 数据管理：下载位置
async function loadDownloadPanel() {
  const box = $('#download-path-info');
  const input = $('#s-download-dir');
  if (input) input.value = settings.downloadDir || '';
  const libBox = $('#library-config-info');
  if (libBox) libBox.innerHTML = '配置目录：<b>' + escapeAttr(appInfo.userData || '—') + '</b><br>'
    + '<span class="dl-sub">games.json（游戏库）· settings.json（设置）</span>';
  if (!box) return;
  try {
    const info = await api.pathsInfo();
    if (!info) { box.textContent = '无法读取下载目录'; return; }
    const reason = info.reason === 'custom' ? '自定义目录'
      : info.reason === 'exe' ? '默认（APP 所在文件夹）'
      : '回退（APP 目录不可写，改用应用数据目录）';
    const subs = (info.subdirs || []).map(s => s.key + ' → ' + s.dir.split(/[\\/]/).pop()).join(' · ');
    box.innerHTML = '当前下载目录：<b>' + escapeAttr(info.dir) + '</b><br>'
      + '<span class="dl-sub">来源：' + escapeAttr(reason) + ' · 可写：' + (info.writable ? '是' : '否') + '</span><br>'
      + '<span class="dl-sub">分类：' + escapeAttr(subs) + '</span>';
  } catch (e) { box.textContent = '读取下载目录失败：' + e.message; }
}

async function applyDownloadDir() {
  const input = $('#s-download-dir');
  const dir = input ? input.value.trim() : '';
  settings.downloadDir = dir;
  await api.saveSettings(settings);
  await api.pathsReset();
  toast(dir ? '下载目录已应用，旧文件会自动复制过去' : '已恢复默认下载目录');
  await loadDownloadPanel();
}

async function renderSettings() {
  $('#s-clock').checked = !!settings.showClock;
  $('#s-battery').checked = !!settings.showBattery;
  $('#s-intro').checked = settings.showIntro !== false;
  $('#s-controller').checked = !!settings.controller;
  $('#s-sort').value = settings.sortBy || 'name';
  $('#s-padtype').value = settings.padType || 'xbox';
  $('#s-language').value = settings.language || 'zh-CN';
  $('#s-timezone').value = settings.timeZone || 'auto';
  $('#s-clock24').value = settings.clock24 === false ? '12' : '24';
  $('#s-battery-pct').value = settings.batteryPercent || 'outside';
  refreshSystemTimeInputs();
  const dlInput = $('#s-download-dir'); if (dlInput) dlInput.value = settings.downloadDir || '';
  $('#s-autostart').value = settings.autostart || 'none';
  renderKeyBindings();
}

async function saveSettings() {
  const prevLang = downloadLang();
  settings.showClock = $('#s-clock').checked;
  settings.showBattery = $('#s-battery').checked;
  settings.showIntro = $('#s-intro').checked;
  settings.controller = $('#s-controller').checked;
  settings.padType = $('#s-padtype').value;
  settings.sortBy = $('#s-sort').value;
  const pickedLang = $('#s-language').value || 'zh-CN';
  settings.language = DOWNLOAD_LANG_LABELS[pickedLang] ? pickedLang : 'zh-CN';
  settings.timeZone = $('#s-timezone').value || 'auto';
  settings.clock24 = $('#s-clock24').value !== '12';
  settings.batteryPercent = $('#s-battery-pct').value || 'outside';
  settings.autostart = $('#s-autostart').value || 'none';
  await api.saveSettings(settings);
  applyPadLabels();
  render();
  tick();
  const langNote = settings.language !== prevLang ? '，下载资料与商店索引将使用' + downloadLangLabel() : '';
  const generalTab = document.querySelector('.set-tab.active');
  if (generalTab && generalTab.dataset.tab === 'general') {
    const ok = await applyAutostart(settings.autostart);
    toast((ok ? '设置已保存，启动方式已提交（注销并重新登录后生效）' : '设置已保存，但启动方式应用失败') + langNote);
  } else {
    toast('设置已保存' + langNote);
  }
}

// ===== 关于与在线增量更新 =====
let updateResult = null;       // 最近一次检查结果
let updateDownloaded = false;  // 最近一次结果是否已下载完成

function setUText(sel, text) { const el = $(sel); if (el) el.textContent = text; }
function setUpdateStatus(text, cls) {
  const el = $('#u-status');
  if (!el) return;
  el.textContent = text;
  el.title = text;
  el.className = cls || '';
}
function showBtn(sel, show) { const el = $(sel); if (el) el.classList.toggle('hidden', !show); }
function syncUpdateButtons() {
  if (!updateResult) { showBtn('#u-download', false); showBtn('#u-apply', false); return; }
  showBtn('#u-download', !updateDownloaded);
  showBtn('#u-apply', updateDownloaded);
}

function fmtSize(n) {
  if (!n) return '—';
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
}

function renderAboutPanel() {
  setUText('#a-version', appInfo.version ? 'v' + appInfo.version : '—');
  setUText('#a-client', appInfo.clientVersion ? 'v' + appInfo.clientVersion : '—');
  setUText('#a-data', appInfo.userData || '—');
  const rt = [];
  if (appInfo.electron) rt.push('Electron ' + appInfo.electron);
  if (appInfo.chrome) rt.push('Chromium ' + appInfo.chrome);
  if (appInfo.node) rt.push('Node ' + appInfo.node);
  if (appInfo.platform) rt.push(appInfo.platform);
  setUText('#a-runtime', rt.join(' · ') || '—');
  (async () => {
    try {
      const info = await api.updateGetConfig ? await api.updateGetConfig() : await api.updateGetUrl();
      const channel = info.channel || 'gitee';
      const ch = (info.channels || {})[channel];
      setUText('#a-channel', ch ? ch.label + (channel === 'gitee' ? '（默认）' : '') : channel);
    } catch (e) { setUText('#a-channel', '—'); }
  })();
}

function openUpdateModal() {
  const tpl = $('#update-tpl');
  if (!tpl) return;
  openModal('在线更新', tpl.innerHTML, true);
  bindUpdateModal();
  renderUpdatePanel();
}

function bindUpdateModal() {
  const bind = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  bind('#u-check', checkUpdate);
  bind('#u-download', downloadUpdate);
  bind('#u-apply', applyUpdate);
  bind('#u-save-url', saveUpdateUrl);
  bind('#u-close', closeModal);
  $$('#modal .u-channel-btn').forEach(b => { b.onclick = () => setUpdateChannel(b.dataset.channel); });
}

async function renderUpdatePanel() {
  try {
    const info = await api.updateGetConfig ? await api.updateGetConfig() : await api.updateGetUrl();
    const urlInput = $('#u-url');
    if (urlInput) urlInput.value = info.url || '';
    const channel = info.channel || 'gitee';
    $$('#modal .u-channel-btn').forEach(b => b.classList.toggle('on', b.dataset.channel === channel));
    const note = $('#u-channel-note');
    const ch = (info.channels || {})[channel];
    if (note) note.textContent = ch ? ('当前：' + ch.label + (ch.note ? ' · ' + ch.note : '')) : '';
    const applied = await api.updateApplied();
    if (applied && applied.version) setUpdateStatus('已更新到 ' + applied.version + '，可检查是否还有新版本');
  } catch (e) { /* ignore */ }
  setUText('#u-current', appInfo.version || '—');
  setUText('#u-client', appInfo.clientVersion || '—');
  syncUpdateButtons();
}

async function setUpdateChannel(channel) {
  try {
    const r = await api.updateSetChannel(channel);
    if (!r || !r.ok) { toast('切换渠道失败'); return; }
    const label = channel === 'gitee' ? 'Gitee' : channel === 'custom' ? '自定义' : 'GitHub';
    toast('已切换更新渠道：' + label + '，请重新检查更新');
    updateResult = null;
    updateDownloaded = false;
    syncUpdateButtons();
    setUpdateStatus('渠道已切换，请重新检查');
    await renderUpdatePanel();
  } catch (e) { toast('切换渠道失败：' + e.message); }
}

async function checkUpdate() {
  setUpdateStatus('正在检查…');
  const changesEl = $('#u-changes'); if (changesEl) changesEl.innerHTML = '';
  updateDownloaded = false;
  syncUpdateButtons();
  const prog = $('#u-pkg-progress'); if (prog) prog.classList.add('hidden');
  let r;
  try { r = await api.updateCheck(); }
  catch (e) { setUpdateStatus('检查失败：' + e.message, 'err'); return; }
  if (!r || !r.ok) { setUpdateStatus((r && r.error) || '检查失败', 'err'); toast('检查更新失败：' + ((r && r.error) || '未知错误')); return; }
  setUText('#u-latest', r.remoteVersion || '—');
  if (r.clientUpdate && r.clientUpdate.localVersion) setUText('#u-client', r.clientUpdate.localVersion);
  if (!r.hasUpdate) {
    setUpdateStatus('已是最新版本', 'ok');
    if (changesEl) changesEl.innerHTML = '<div class="uc-item">所有文件均为最新，无需更新。</div>';
    updateResult = null;
    syncUpdateButtons();
    return;
  }
  updateResult = r;
  // 检查到有更新时不再逐条显示更新文件列表，仅在状态栏给出概要
  if (changesEl) changesEl.innerHTML = '';
  if (r.clientUpdate) {
    setUpdateStatus('发现客户端新版本 ' + r.clientUpdate.version, 'ok');
    toast('发现客户端新版本，将下载完整包');
  } else {
    const ver = r.versionChanged ? (r.currentVersion + ' → ' + r.remoteVersion) : '内容有更新';
    setUpdateStatus('发现更新：' + ver, 'ok');
    toast('发现新版本，点击下载更新');
  }
  syncUpdateButtons();
}

async function downloadUpdate() {
  if (!updateResult) { toast('请先检查更新'); return; }
  const isFull = !!updateResult.clientUpdate;
  if (!isFull && !updateResult.changes.length) { toast('请先检查更新'); return; }
  const btn = $('#u-download');
  if (btn) btn.disabled = true;
  setUpdateStatus('正在下载…');
  let r;
  try {
    if (isFull) {
      showBtn('#u-download', false);
      const prog = $('#u-pkg-progress'); if (prog) prog.classList.remove('hidden');
      if (api.onPackageProgress) {
        api.onPackageProgress((p) => {
          const bar = $('#u-pkg-bar'); const pct = $('#u-pkg-pct');
          if (bar) bar.style.width = (p.pct || 0) + '%';
          if (pct) pct.textContent = (p.pct || 0) + '%';
          setUpdateStatus('正在下载完整包 ' + fmtSize(p.received) + ' / ' + fmtSize(p.total));
        });
      }
      r = await api.updateDownloadPackage(updateResult.clientUpdate);
    } else {
      r = await api.updateDownload(updateResult.changes);
    }
  } catch (e) { setUpdateStatus('下载失败：' + e.message, 'err'); if (btn) btn.disabled = false; return; }
  if (btn) btn.disabled = false;
  if (!r || !r.ok) { setUpdateStatus('下载失败：' + ((r && r.error) || '未知错误'), 'err'); toast('下载失败：' + ((r && r.error) || '未知错误')); return; }
  setUpdateStatus(isFull ? '完整包已下载，点击「安装并重启」生效' : '更新已下载，点击「安装并重启」生效', 'ok');
  updateDownloaded = true;
  syncUpdateButtons();
  toast(isFull ? '完整包已下载，点击安装并重启' : '更新文件已下载，点击安装并重启');
}

async function applyUpdate() {
  if (!updateResult) { toast('没有可安装的更新'); return; }
  const isFull = !!updateResult.clientUpdate;
  const version = isFull ? updateResult.clientUpdate.version : updateResult.remoteVersion;
  confirmDialog('安装更新', '将安装' + (isFull ? '完整客户端包' : '更新') + '并重启应用，请确保已保存当前工作。确定继续？', async () => {
    toast('正在安装更新并重启…');
    const r = isFull ? await api.updateApplyFull(version) : await api.updateApply(version, updateResult.changes.map(c => c.path));
    if (!r || !r.ok) toast('安装失败：' + ((r && r.error) || '未知错误'));
  });
}

async function saveUpdateUrl() {
  const url = $('#u-url').value.trim();
  const r = await api.updateSetUrl(url);
  if (r && r.ok) await api.updateSetChannel('custom');
  toast(r && r.ok ? '自定义地址已保存并启用' : '保存失败');
  if (r && r.ok) { updateResult = null; updateDownloaded = false; await renderUpdatePanel(); }
}

// 由「保存设置」触发：把当前下拉框所选启动方式写入系统
async function applyAutostart(mode) {
  toast('请在弹出的 UAC 窗口点击“是”，等待启动设置完成…');
  setBtnLoading($('#btn-save-settings'), true);
  let r;
  try {
    r = await api.autostartApply(mode);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || '调用失败' };
  } finally {
    setBtnLoading($('#btn-save-settings'), false);
  }
  if (!r || r.ok === false) {
    const why = (r && r.error) ? ('：' + r.error) : '';
    toast('启动设置失败' + why + '（可点击「紧急恢复桌面 Shell」）');
    return false;
  }
  return true;
}

async function restoreShell() {
  confirmDialog('恢复桌面 Shell', '将取消开机直入前端，注销并重新登录后恢复常规桌面。确定继续？', async () => {
    await api.autostartApply('none');
    settings.autostart = 'none';
    await api.saveSettings(settings);
    $('#s-autostart').value = 'none';
    toast('已提交恢复桌面 Shell，注销后生效');
    setTimeout(renderSettings, 1500);
  });
}

// 按通用设置计算显示时间：直接读取 Windows 系统时钟，再换算到所选显示时区
function displayNow() {
  const base = new Date();
  const tz = settings.timeZone || 'auto';
  if (tz === 'auto') return base;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(base);
    const o = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return new Date(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second);
  } catch (e) {
    return base;
  }
}

function pad2(n) { return String(n).padStart(2, '0'); }

function setTimeStatus(text, busy) {
  const el = $('#time-status');
  if (!el) return;
  el.textContent = text;
  el.dataset.busy = busy ? '1' : '';
}

function fillTimeSelects() {
  const hour = $('#t-hour'), minute = $('#t-minute'), second = $('#t-second');
  if (!hour || !minute || !second) return;
  if (hour.dataset.ready) return;
  for (let i = 0; i < 24; i++) hour.add(new Option(pad2(i), String(i)));
  for (let i = 0; i < 60; i++) {
    minute.add(new Option(pad2(i), String(i)));
    second.add(new Option(pad2(i), String(i)));
  }
  hour.dataset.ready = '1';
}

async function refreshSystemTimeInputs() {
  fillTimeSelects();
  const dateEl = $('#t-date');
  if (!dateEl) return;
  try {
    const info = await api.systemTimeInfo();
    dateEl.value = info.year + '-' + pad2(info.month) + '-' + pad2(info.day);
    $('#t-hour').value = String(info.hour);
    $('#t-minute').value = String(info.minute);
    $('#t-second').value = String(info.second);
    if (!($('#time-status').dataset.busy)) {
      const off = (info.utcOffsetMinutes || 0) / 60;
      setTimeStatus('当前系统时间：' + info.local + ' · 系统时区 ' + (info.timeZone || '未知') + '（UTC' + (off >= 0 ? '+' : '') + off + '）', false);
    }
  } catch (e) {
    if (!($('#time-status').dataset.busy)) setTimeStatus('无法读取系统时间：' + (e && e.message ? e.message : '未知错误'), false);
  }
}

async function applyManualTime() {
  const rawDate = $('#t-date').value || '';
  const m = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) { toast('请选择有效日期'); return; }
  const parts = {
    year: +m[1], month: +m[2], day: +m[3],
    hour: parseInt($('#t-hour').value, 10),
    minute: parseInt($('#t-minute').value, 10),
    second: parseInt($('#t-second').value, 10)
  };
  if (!Number.isFinite(parts.hour) || !Number.isFinite(parts.minute) || !Number.isFinite(parts.second)) {
    toast('请选择有效的时分秒'); return;
  }
  const btn = $('#btn-apply-time');
  if (btn) { btn.disabled = true; btn.textContent = '正在等待 UAC 确认…'; }
  setTimeStatus('请在弹出的 UAC 窗口点击“是”，正在写入 Windows 系统时钟…', true);
  toast('请在弹出的 UAC 窗口点击“是”，等待设置完成…');
  let r;
  try {
    r = await api.systemTimeSet(parts, settings.timeZone || 'auto');
  } catch (e) {
    r = { ok: false, error: (e && e.message) || '调用失败' };
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '应用系统时间'; }
  }
  if (r && r.ok) {
    setTimeStatus('系统时间已修改为：' + (r.local || (parts.year + '-' + pad2(parts.month) + '-' + pad2(parts.day) + ' ' + pad2(parts.hour) + ':' + pad2(parts.minute) + ':' + pad2(parts.second))), false);
    toast('Windows 系统时间已更新');
  } else {
    setTimeStatus('修改系统时间失败' + (r && r.error ? '：' + r.error : ''), false);
    toast('修改系统时间失败，请确认已批准 UAC 提权');
  }
  await refreshSystemTimeInputs();
  tick();
}

async function syncNetworkTime() {
  const btn = $('#btn-sync-ntp');
  if (btn) { btn.disabled = true; btn.textContent = '正在获取网络时间…'; }
  setTimeStatus('正在连接网络授时服务器…', true);
  let ntp;
  try { ntp = await api.systemTimeNtp(); }
  catch (e) { ntp = { ok: false, error: (e && e.message) || '获取失败' }; }
  if (!ntp || !ntp.ok) {
    if (btn) { btn.disabled = false; btn.textContent = '使用网络时间对时'; }
    setTimeStatus('获取网络时间失败：' + ((ntp && ntp.error) || '无法连接授时服务器'), false);
    toast('网络时间获取失败，请检查网络连接');
    return;
  }
  const preview = ntp.date ? new Date(ntp.date) : new Date();
  setTimeStatus('已获取 ' + ntp.server + ' 授时（偏差 ' + (ntp.offsetMs >= 0 ? '+' : '') + ntp.offsetMs + ' ms），请在 UAC 窗口点击“是”完成校时…', true);
  if (btn) { btn.textContent = '正在等待 UAC 确认…'; }
  toast('请在弹出的 UAC 窗口点击“是”，等待校时完成…');
  let r;
  try { r = await api.systemTimeApplyNtp(); }
  catch (e) { r = { ok: false, error: (e && e.message) || '调用失败' }; }
  finally {
    if (btn) { btn.disabled = false; btn.textContent = '使用网络时间对时'; }
  }
  if (r && r.ok) {
    setTimeStatus('网络对时成功：' + (r.server || ntp.server) + ' · 系统时间 ' + (r.local || preview.toLocaleString('zh-CN')) + ' · 偏差 ' + (ntp.offsetMs >= 0 ? '+' : '') + ntp.offsetMs + ' ms', false);
    toast('已使用网络时间校准 Windows 系统时钟');
  } else {
    setTimeStatus('网络校时失败' + (r && r.error ? '：' + r.error : ''), false);
    toast('网络校时失败，请确认已批准 UAC 提权');
  }
  await refreshSystemTimeInputs();
  tick();
}

// ===== 显示 / 音频 / 网络 / 存储 =====
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}

async function refreshDisplayInfo() {
  const status = $('#display-status');
  const slider = $('#s-brightness');
  if (!status || !slider) return;
  try {
    const r = await api.displayInfo();
    if (r && r.ok && r.supported) {
      slider.disabled = false;
      slider.value = r.brightness;
      $('#s-brightness-val').textContent = r.brightness + '%';
      status.textContent = '当前亮度：' + r.brightness + '%（范围 ' + r.min + '–' + r.max + '）';
    } else {
      slider.disabled = true;
      $('#s-brightness-val').textContent = '—';
      const err = r && r.error && !/不支持\s*$/.test(r.error) ? '（' + r.error + '）' : '';
      status.textContent = '当前设备不支持 WMI 亮度调节' + err;
    }
  } catch (e) {
    slider.disabled = true;
    status.textContent = '读取亮度失败：' + e.message;
  }
}

async function setBrightness(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  $('#s-brightness-val').textContent = v + '%';
  try {
    const r = await api.displaySetBrightness(v);
    if (r && r.ok) $('#display-status').textContent = '当前亮度：' + r.brightness + '%';
    else {
      $('#display-status').textContent = '亮度调节失败：' + ((r && r.error) || '设备不支持');
      toast('亮度调节失败');
    }
  } catch (e) { toast('亮度调节失败：' + e.message); }
}

async function refreshAudioInfo() {
  const status = $('#audio-status');
  const sel = $('#a-device');
  const slider = $('#a-volume');
  if (!status || !sel || !slider) return;
  try {
    const r = await api.audioInfo();
    if (!r || !r.ok) {
      status.textContent = '读取音频设备失败：' + ((r && r.error) || '未知错误');
      return;
    }
    const devices = Array.isArray(r.devices) ? r.devices : [];
    sel.innerHTML = devices.length
      ? devices.map(d => '<option value="' + escapeAttr(d.id) + '">' + escapeAttr(d.name || ('输出设备 ' + String(d.id || '').slice(0, 8))) + '</option>').join('')
      : '<option value="">未检测到声音输出设备</option>';
    if (r.defaultId) sel.value = r.defaultId;
    sel.disabled = devices.length === 0;
    slider.disabled = devices.length === 0;
    slider.value = r.volume || 0;
    $('#a-volume-val').textContent = (r.volume || 0) + '%';
    const cur = devices.find(d => d.isDefault) || {};
    status.textContent = devices.length
      ? '当前输出：' + (cur.name || '默认设备') + ' · 音量 ' + (r.volume || 0) + '%'
      : '未检测到可用声音输出设备';
  } catch (e) { status.textContent = '读取音频设备失败：' + e.message; }
}

async function setAudioVolume(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  $('#a-volume-val').textContent = v + '%';
  try {
    const r = await api.audioSetVolume(v);
    if (r && r.ok) $('#audio-status').textContent = '音量已设为 ' + r.volume + '%';
    else { toast('音量设置失败：' + ((r && r.error) || '未知错误')); await refreshAudioInfo(); }
  } catch (e) { toast('音量设置失败：' + e.message); }
}

async function setAudioDevice(id) {
  if (!id) return;
  try {
    const r = await api.audioSetDevice(id);
    if (r && r.ok) { toast('已切换声音输出设备'); await refreshAudioInfo(); }
    else toast('切换输出设备失败：' + ((r && r.error) || '未知错误'));
  } catch (e) { toast('切换输出设备失败：' + e.message); }
}

async function refreshNetworkInfo() {
  const box = $('#net-info');
  if (!box) return;
  try {
    const r = await api.networkInfo();
    if (!r || !r.ok) { box.textContent = '读取网络信息失败：' + ((r && r.error) || '未知错误'); return; }
    const rows = [];
    rows.push('连接状态：<b>' + (r.connected ? '<span class="ok">已连接</span>' : '<span class="err">未连接</span>') +
      (r.status ? '（' + escapeAttr(r.status) + '）' : '') + '</b>');
    if (r.ssid) rows.push('Wi-Fi 名称：<b>' + escapeAttr(r.ssid) + '</b>');
    if (r.signal) rows.push('信号强度：<b>' + r.signal + '%</b>');
    if (r.auth) rows.push('加密方式：<b>' + escapeAttr(r.auth) + '</b>');
    if (r.band || r.channel) rows.push('频段 / 信道：<b>' + escapeAttr([r.band, r.channel].filter(Boolean).join(' · ')) + '</b>');
    if (r.ip) rows.push('IPv4 地址：<b>' + escapeAttr(r.ip) + '</b>');
    if (r.gateway) rows.push('默认网关：<b>' + escapeAttr(r.gateway) + '</b>');
    if (Array.isArray(r.dns) && r.dns.length) rows.push('DNS：<b>' + escapeAttr(r.dns.join(' / ')) + '</b>');
    if (r.mac) rows.push('网卡 MAC：<b>' + escapeAttr(r.mac) + '</b>');
    if (r.adapter) rows.push('网络适配器：<b>' + escapeAttr(r.adapter) + '</b>');
    box.innerHTML = rows.join('<br>');
  } catch (e) { box.textContent = '读取网络信息失败：' + e.message; }
}

async function scanNetworks() {
  const btn = $('#btn-net-scan');
  const list = $('#net-list');
  if (!btn || !list) return;
  setBtnLoading(btn, true);
  list.innerHTML = '<div class="status-box">正在扫描附近 Wi-Fi…</div>';
  try {
    const r = await api.networkScan();
    const nets = (r && r.networks) || [];
    const curSsid = (r && r.ssid) || '';
    if (!nets.length) list.innerHTML = '<div class="status-box">未扫描到可用 Wi-Fi</div>';
    else {
      list.innerHTML = nets.map(n => {
        const connected = n.ssid === curSsid && !!r.connected;
        return '<div class="net-row' + (connected ? ' connected' : '') + '">' +
          '<span class="net-name">' + escapeAttr(n.ssid) + '</span>' +
          '<span class="net-meta">' + escapeAttr([n.auth, n.band, n.channel].filter(Boolean).join(' · ')) + '</span>' +
          '<span class="net-sig">' + (n.signal || 0) + '%</span>' +
          (connected ? '<button class="btn" disabled>已连接</button>' :
            '<button class="btn" data-connect="' + escapeAttr(n.ssid) + '">连接</button>') +
          '</div>';
      }).join('');
      $$('#net-list [data-connect]').forEach(b => { b.onclick = () => connectNetwork(b.dataset.connect); });
    }
    await refreshNetworkInfo();
  } catch (e) { list.innerHTML = '<div class="status-box">扫描失败：' + escapeAttr(e.message) + '</div>'; }
  finally { setBtnLoading(btn, false); }
}

function connectNetwork(ssid) {
  openModal('连接 Wi-Fi', `
    <p class="hint">正在连接「${escapeAttr(ssid)}」。若该网络尚未保存，请输入密码；开放网络可留空直接连接。</p>
    <label class="u-url-label">Wi-Fi 密码<input id="wifi-pass" type="password" placeholder="输入密码（开放网络留空）"></label>
    <div class="settings-actions">
      <button class="btn" id="wifi-osk">屏幕键盘</button>
      <button class="btn" id="wifi-cancel">取消</button>
      <button class="btn primary" id="wifi-go">连接</button>
    </div>
  `);
  const pass = $('#wifi-pass');
  if (pass) pass.onkeydown = (e) => { if (e.key === 'Enter') $('#wifi-go').click(); };
  $('#wifi-osk').onclick = () => api.openOSK();
  $('#wifi-cancel').onclick = closeModal;
  $('#wifi-go').onclick = async () => {
    const btn = $('#wifi-go');
    setBtnLoading(btn, true);
    let r;
    try { r = await api.networkConnect(ssid, pass ? pass.value : ''); }
    catch (e) { r = { ok: false, error: e.message }; }
    setBtnLoading(btn, false);
    if (r && r.ok) {
      closeModal();
      toast('已提交 Wi-Fi 连接：' + ssid);
      await refreshNetworkInfo();
      await scanNetworks();
    } else toast('连接失败：' + ((r && r.error) || '未知错误'));
  };
}

async function refreshStorageInfo() {
  const box = $('#storage-groups');
  if (!box) return;
  box.innerHTML = '<div class="status-box">正在读取存储信息…</div>';
  try {
    const r = await api.storageInfo();
    if (!r || !r.ok) {
      box.innerHTML = '<div class="status-box">读取存储失败：' + escapeAttr((r && r.error) || '未知错误') + '</div>';
      return;
    }
    const groups = [
      { key: 'internal', title: '内部存储' },
      { key: 'sd', title: 'SD 卡' },
      { key: 'external', title: '外置存储' }
    ];
    box.innerHTML = groups.map(g => {
      const disks = (r.disks || []).filter(d => d.category === g.key);
      const body = disks.length ? disks.map(d =>
        '<div class="storage-disk"><div class="storage-disk-top"><span>' +
        escapeAttr(d.letter + (d.label ? ' ' + d.label : '')) + '</span><b>' +
        fmtBytes(d.used) + ' / ' + fmtBytes(d.size) + '（' + d.percent + '%）</b></div>' +
        '<div class="storage-bar"><i style="width:' + Math.min(100, Math.max(0, d.percent)) + '%"></i></div>' +
        '<div class="storage-disk-top"><span>剩余 ' + fmtBytes(d.free) + '</span><span>' +
        escapeAttr(d.fileSystem || '') + '</span></div></div>'
      ).join('') : '<div class="storage-empty">未检测到</div>';
      return '<div class="storage-card"><h3>' + g.title + '<small>' + disks.length + ' 个卷</small></h3>' + body + '</div>';
    }).join('');
  } catch (e) { box.innerHTML = '<div class="status-box">读取存储失败：' + escapeAttr(e.message) + '</div>'; }
}

function openVibrateTest() {
  openModal('震动检测', `
    <p class="hint">点击下列按钮测试已连接手柄的震动马达。需手柄支持震动功能。</p>
    <div class="pad-vibe">
      <button class="btn" data-vibe="light">轻震</button>
      <button class="btn" data-vibe="heavy">重震</button>
      <button class="btn" data-vibe="pulse">脉冲</button>
    </div>
    <div class="modal-actions"><button class="btn primary" id="vibe-test-close">关闭</button></div>
  `);
  $$('#modal-body [data-vibe]').forEach(b => { b.onclick = () => vibrate(b.dataset.vibe); });
  $('#vibe-test-close').onclick = closeModal;
}

function tick() {
  const d = displayNow();
  const clock = $('#status-clock');
  let hh = d.getHours();
  let label = hh.toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
  if (settings.clock24 === false) {
    const ampm = hh >= 12 ? 'PM' : 'AM';
    hh = hh % 12 || 12;
    label = hh.toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0') + ' ' + ampm;
  }
  clock.querySelector('.chip-text').textContent = label;
  clock.style.display = settings.showClock ? '' : 'none';
  const nowEl = $('#sys-time-now');
  if (nowEl) {
    const now = new Date();
    nowEl.textContent = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) + ' ' +
      pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());
  }
  const battery = $('#status-battery');
  battery.style.display = settings.showBattery ? '' : 'none';
  const pctMode = settings.batteryPercent || 'outside';
  battery.classList.toggle('pct-inside', pctMode === 'inside');
  battery.classList.toggle('pct-none', pctMode === 'none');
}

function setBatteryStatus(level, charging, unknown) {
  const el = $('#status-battery');
  if (!el) return;
  const fill = el.querySelector('.battery-level');
  const txt = unknown ? '--%' : Math.round(level * 100) + '%';
  const outer = el.querySelector('.chip-text');
  const inner = el.querySelector('.battery-in-text');
  if (outer) outer.textContent = txt;
  if (inner) inner.textContent = txt;
  if (unknown) {
    if (fill) fill.setAttribute('width', '0');
    return;
  }
  if (fill) fill.setAttribute('width', Math.max(0.01, 17.5 * Math.min(1, Math.max(0, level))).toFixed(1));
  el.classList.toggle('is-charging', !!charging);
  el.classList.toggle('is-low', !charging && level <= 0.2);
}

function back() {
  if (lightboxOpen()) { closeShotLightbox(); return; }
  if (oskOpen()) { closeKeyboard(); return; }
  if (modalOpen()) { closeModal(); return; }
  if (currentView === 'settings' && settingsZoneOf(focusEl) === 'content') {
    setFocus($('.set-tab.active'));
    return;
  }
  if (currentView === 'detail' || currentView === 'settings' || currentView === 'store') switchView('home');
}

function cycleTab(delta) {
  if (overlayOpen()) return;
  const tabs = ['home', 'recent', 'favorites', 'store', 'settings'];
  let i = tabs.indexOf(currentView);
  if (i < 0) i = 0;
  switchView(tabs[(i + delta + tabs.length) % tabs.length]);
}

// 详情页收藏：按 X 或点星标都走这里，气泡明确提示收藏结果
async function detailFavorite() {
  if (currentView !== 'detail' || !currentGame || overlayOpen()) return;
  const target = games.find(x => x.id === currentGame.id) || currentGame;
  target.favorite = !target.favorite;
  currentGame = target;
  await api.saveGames(games);
  render();
  openDetail(target);
  toast(target.favorite ? '收藏成功' : '取消收藏');
}

function quickFavorite() {
  if (overlayOpen()) return;
  if (currentView === 'detail') { detailFavorite(); return; }
  if (!isHomeView()) return;
  toggleFavorite();
}

function quickDownload() {
  if (overlayOpen()) return;
  if (currentView === 'detail') {
    const btn = $('#detail-download');
    if (currentGame && !(btn && btn.disabled)) downloadMediaFor(currentGame, 'all', btn);
    return;
  }
  if (!isHomeView()) return;
  const g = visibleGames()[selected];
  if (g) downloadMediaFor(g, 'steam', null);
}

// 详情页 LB/RB：直接切换上/下一个游戏的详情（沿当前筛选列表循环）
function stepDetailGame(delta) {
  if (currentView !== 'detail' || !currentGame || overlayOpen()) return;
  const list = visibleGames();
  if (!list.length) return;
  let i = list.findIndex(g => g.id === currentGame.id);
  if (i < 0) {
    const all = games.slice();
    i = all.findIndex(g => g.id === currentGame.id);
    if (i < 0) return;
    openDetail(all[(i + delta + all.length) % all.length]);
    return;
  }
  selected = (i + delta + list.length) % list.length;
  render();
  openDetail(list[selected]);
}

function padTypeName() {
  return { xbox: 'Xbox', playstation: 'PlayStation', switch: 'Switch Pro' }[settings.padType] || 'Xbox';
}

// 检测面板状态：已测按键集合、摇杆峰值/回中偏移、震动、多玩家
let padSeen = new Set();
let padPlayer = 0;
let padPeak = { ls: 0, rs: 0 };
let padDrift = { ls: 0, rs: 0 };
let padRaw = { buttons: [], axes: [] };

function openPadTest() {
  padTestOpen = true;
  padSeen = new Set();
  padPlayer = 0;
  padPeak = { ls: 0, rs: 0 };
  padDrift = { ls: 0, rs: 0 };
  openModal('手柄按键检测', `
    <p class="hint">按下手柄任意按键，图上对应位置会点亮。检测期间手柄按键仅用于检测显示，不会操作其它界面；完成后请点击「关闭检测」退出。</p>
    <div class="pad-top">
      <div class="pad-slots" id="pad-slots"></div>
      <span class="pad-dev" id="pad-name">等待手柄 · 按任意键识别</span>
      <button class="btn sm" id="pad-reset">重置</button>
    </div>
    <div id="pad-visual" class="pad-visual"></div>
    <div class="pad-tested">按键 <b id="pad-tested">0</b> / 17 已测</div>
    <div class="pad-panels">
      <div class="pad-panel">
        <h3>摇杆 <small>圆度与漂移</small></h3>
        <div class="pad-row"><span>左摇杆</span><b id="pad-ls">—</b></div>
        <div class="pad-row"><span>圆度误差</span><b id="pad-ls-round">—</b></div>
        <div class="pad-row"><span>松手偏移</span><b id="pad-ls-drift">—</b></div>
        <div class="pad-row"><span>右摇杆</span><b id="pad-rs">—</b></div>
        <div class="pad-row"><span>圆度误差</span><b id="pad-rs-round">—</b></div>
        <div class="pad-row"><span>松手偏移</span><b id="pad-rs-drift">—</b></div>
      </div>
      <div class="pad-panel">
        <h3>扳机 <small>压感与行程</small></h3>
        <div class="pad-row"><span>${escapeAttr(padLabels().lt)} 左扳机</span><b id="pad-lt">—</b></div>
        <div class="pad-row"><span>最大 / 静止</span><b id="pad-lt-range">—</b></div>
        <div class="pad-row"><span>${escapeAttr(padLabels().rt)} 右扳机</span><b id="pad-rt">—</b></div>
        <div class="pad-row"><span>最大 / 静止</span><b id="pad-rt-range">—</b></div>
        <h3 style="margin-top:14px">震动</h3>
        <div class="pad-vibe">
          <button class="btn sm" data-vibe="light">轻震</button>
          <button class="btn sm" data-vibe="heavy">重震</button>
          <button class="btn sm" data-vibe="pulse">脉冲</button>
        </div>
      </div>
    </div>
    <div class="pad-raw"><div class="pad-raw-title">原始数据 <span>B0–B16 · A0–A3</span></div><div id="pad-raw-data">等待手柄…</div></div>
    <div class="modal-actions"><button class="btn primary" id="pad-test-close">关闭检测</button></div>
  `, true);
  renderPadTest();
  $('#pad-test-close').onclick = closeModal;
  $('#pad-reset').onclick = () => { padSeen = new Set(); padPeak = { ls: 0, rs: 0 }; padDrift = { ls: 0, rs: 0 }; renderPadTest(); toast('检测数据已重置'); };
  $$('#pad-slots button').forEach(b => b.onclick = () => { padPlayer = Number(b.dataset.player); renderPadTest(); });
  $$('[data-vibe]').forEach(b => b.onclick = () => vibrate(b.dataset.vibe));
  setFocus($('#pad-test-close'));
}

function renderPadSlots() {
  const box = $('#pad-slots');
  if (!box) return;
  box.innerHTML = [0, 1, 2, 3].map(i =>
    '<button class="' + (i === padPlayer ? 'on' : '') + '" data-player="' + i + '">P' + (i + 1) + '</button>'
  ).join('');
}

function renderPadTest() {
  const box = $('#pad-visual');
  if (!box) return;
  const L = padLabels();
  const sw = settings.padType === 'switch';
  box.innerHTML = PAD_ART_SVG;
  // 面键字母按手柄类型重排：Xbox/PS 上Y右B下A左X，Switch 上X右A下B左Y
  const facePos = sw ? { top: 'x', right: 'a', bottom: 'b', left: 'y' } : { top: 'y', right: 'b', bottom: 'a', left: 'x' };
  $$('#pad-visual [data-pos]').forEach(g => {
    const key = facePos[g.dataset.pos];
    g.setAttribute('data-p', key);
    const t = g.querySelector('text.pzi-l');
    if (t) t.textContent = L[key] || key;
  });
  // 其余按键/扳机标签跟随手柄类型
  const map = { view: 'back', menu: 'start', home: 'home', lb: 'lb', rb: 'rb', lt: 'lt', rt: 'rt' };
  Object.keys(map).forEach(p => {
    const g = $('#pad-visual [data-p="' + p + '"]');
    if (g) {
      const t = g.querySelector('text.pzi-l');
      if (t) t.textContent = L[map[p]] || p;
    }
  });
  const clt = $('#pad-visual [data-c="lt"] .pzi-cn');
  if (clt) clt.textContent = L.lt;
  const crt = $('#pad-visual [data-c="rt"] .pzi-cn');
  if (crt) crt.textContent = L.rt;
  renderPadSlots();
  updateTestedCount();
}

function updateTestedCount() {
  const el = $('#pad-tested');
  if (el) el.textContent = padSeen.size;
}

function setNum(id, val) {
  const el = $('#' + id);
  if (el) el.textContent = val;
}

function updatePadTest(p) {
  if (!padTestOpen || !p) return;
  padRaw = { buttons: p.buttons.map(b => b.value || (b.pressed ? 1 : 0)), axes: (p.axes || []).slice() };
  const name = $('#pad-name');
  if (name) name.textContent = (p.id || '手柄 P' + (padPlayer + 1)) + ' · 按任意键识别';
  const ctl = $('#pad-visual [data-c]');
  if (ctl) ctl.classList.add('on');

  // 按键点亮 + 已测标记
  $$('#pad-visual .pzi-k[data-p]').forEach(el => {
    const key = el.getAttribute('data-p');
    const id = PAD_ART_ALIAS[key] || key;
    const b = PAD_BUTTONS.find(x => x.pad === id);
    if (!b) return;
    const btn = p.buttons[b.idx];
    const on = !!(btn && (btn.pressed || btn.value > 0.5));
    el.classList.toggle('on', on);
    if (on) {
      if (!padSeen.has(id)) { padSeen.add(id); updateTestedCount(); }
      el.classList.add('ok');
    }
  });

  // 摇杆：位置点移动 + 圆度/回中偏移统计
  const reach = parseFloat($('#pad-visual svg')?.getAttribute('data-reach')) || 11;
  const stickCfg = [['ls', 0, 1, 'l', 120], ['rs', 2, 3, 'r', 140]];
  stickCfg.forEach(([tag, xi, yi]) => {
    const x = p.axes[xi] || 0, y = p.axes[yi] || 0;
    const mag = Math.hypot(x, y);
    const cap = $('#pad-visual [data-s="' + tag + '"]');
    if (cap) cap.setAttribute('transform', 'translate(' + (x * reach).toFixed(2) + ' ' + (y * reach).toFixed(2) + ')');
    if (mag > padPeak[tag]) padPeak[tag] = mag;
    // 回中偏移：仅当轴值较小且稳定时记录（近似松手状态）
    if (mag < 0.15 && mag > 0.02) padDrift[tag] = Math.max(padDrift[tag] * 0.9, mag);
    setNum('pad-' + tag, x.toFixed(2) + ', ' + y.toFixed(2));
    setNum('pad-' + tag + '-round', padPeak[tag] > 0 ? (Math.abs(1 - padPeak[tag]) * 100).toFixed(0) + '%' : '—');
    setNum('pad-' + tag + '-drift', padDrift[tag] >= 0.1 ? padDrift[tag].toFixed(2) + ' 漂移?' : (padDrift[tag] > 0.02 ? padDrift[tag].toFixed(2) : '—'));
    const call = $('#pad-visual [data-c="' + tag + '"]');
    if (call) call.classList.toggle('on', mag > 0.1);
    const cv = $('#pad-visual [data-v="' + tag + '"]');
    if (cv) cv.textContent = x.toFixed(2) + ', ' + y.toFixed(2);
  });

  // 扳机：压感行程填充 + 最大/静止
  const trig = parseFloat($('#pad-visual svg')?.getAttribute('data-trig')) || 28.2;
  [['lt', 6], ['rt', 7]].forEach(([tag, idx]) => {
    const raw = p.buttons[idx] ? (p.buttons[idx].value || 0) : 0;
    const tf = $('#pad-visual [data-t="' + tag + '"]');
    if (tf) tf.style.transform = 'translateY(' + (-raw * trig).toFixed(2) + 'px)';
    const pct = Math.round(raw * 100);
    setNum('pad-' + tag, pct + '%');
    const call = $('#pad-visual [data-c="' + tag + '"]');
    if (call) call.classList.toggle('on', raw > 0.05);
    const cv = $('#pad-visual [data-v="' + tag + '"]');
    if (cv) cv.textContent = pct + '%';
  });
  const ltIdle = padRaw.buttons[6] == null ? '—' : Math.round(padRaw.buttons[6] * 100) + '%';
  setNum('pad-lt-range', ltIdle);
  setNum('pad-rt-range', padRaw.buttons[7] == null ? '—' : Math.round(padRaw.buttons[7] * 100) + '%');

  // 原始数据
  const rawBox = $('#pad-raw-data');
  if (rawBox) {
    const bs = padRaw.buttons.map((v, i) => '<span>B' + i + ' <b>' + Math.round(v * 100) + '</b></span>').join('');
    const as = padRaw.axes.map((v, i) => '<span>A' + i + ' <b>' + v.toFixed(2) + '</b></span>').join('');
    rawBox.innerHTML = '<div class="pad-raw-line">' + bs + '</div><div class="pad-raw-line">' + as + '</div>';
  }
}

function vibrate(kind) {
  const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
  const p = pads[padPlayer] && pads[padPlayer].connected ? pads[padPlayer] : pads.find(x => x && x.connected);
  if (!p) { toast('未检测到手柄'); return; }
  const act = p.vibrationActuator || (p.hapticActuators && p.hapticActuators[0]);
  if (!act || !act.playEffect) { toast('此手柄不支持震动'); return; }
  try {
    const cfg = kind === 'light' ? { duration: 200, strongMagnitude: 0.15, weakMagnitude: 0.35 }
      : kind === 'pulse' ? { duration: 600, strongMagnitude: 0.8, weakMagnitude: 0.4, startDelay: 0 }
        : { duration: 500, strongMagnitude: 1, weakMagnitude: 1 };
    if (act.playEffect.length !== undefined && kind !== 'pulse') act.playEffect('dual-rumble', cfg).catch(() => {});
    else if (act.playEffect) act.playEffect('dual-rumble', cfg).catch(() => {});
    toast(kind === 'light' ? '轻震' : kind === 'pulse' ? '脉冲震动' : '重震');
  } catch (e) { toast('震动调用失败'); }
}

function gamepadLoop(ts) {
  const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
  const p = pads.find(x => x && x.connected);
  const pressedSet = pressedPadSet(p);
  const pressedKey = Array.from(pressedSet).sort().join('+');
  // 启动动画期间，手柄任意按键跳过
  if (introActive && p) {
    const anyBtn = p.buttons.some(b => b && (b.pressed || b.value > 0.5));
    const anyAxis = (p.axes || []).some(v => Math.abs(v) > 0.6);
    if (anyBtn || anyAxis) finishIntro();
  }
  // 检测面板打开时独占手柄：按键只用于检测图点亮与原始数据展示，
  // 不驱动主界面导航/确认/返回，也不触发收藏/素材/切标签/系统快捷键等任何动作。
  // 同步按键状态，避免关闭检测后残留按键被当作"新按下"误触发；关闭后自动恢复正常。
  if (padTestOpen) {
    const target = pads[padPlayer] && pads[padPlayer].connected ? pads[padPlayer] : p;
    if (target) updatePadTest(target);
    else {
      const nm = $('#pad-name');
      if (nm) nm.textContent = '等待手柄 · 按任意键识别';
    }
    gpPrevMatch = {};
    gpPrevPressed = new Set(pressedSet);
    requestAnimationFrame(gamepadLoop);
    return;
  }
  if (currentView === 'settings') {
    const conn = $('#pad-connected');
    if (conn) conn.textContent = p ? '已连接：' + (p.id || '未知手柄') : '未检测到手柄';
  }

  // 捕获模式：实时展示按键，按住不变持续 2 秒即锁定；锁定后保持，直到确定或取消
  if (keyCapture) {
    if (!keyCapture.confirmed) {
      if (pressedKey && pressedKey !== keyCapture.lastKey) {
        keyCapture.lastKey = pressedKey;
        keyCapture.holdStart = ts;
      } else if (!pressedKey) {
        keyCapture.lastKey = '';
        keyCapture.holdStart = 0;
      } else if (keyCapture.holdStart && ts - keyCapture.holdStart >= 2000) {
        keyCapture.confirmed = true;
        showCaptureConfirmed(keyCapture.lastKey.split('+'));
      }
    }
    updateCaptureDisplay(pressedSet);
    gpPrevMatch = {};
    gpPrevPressed = new Set(pressedSet);
    requestAnimationFrame(gamepadLoop);
    return;
  }

  if (p && settings.controller !== false) {
    // 是否有"新按下"的键（相对上一帧），用于边沿触发；松开键不产生新键，避免组合键松开时误触发
    let hasNewKey = false;
    pressedSet.forEach(id => { if (!gpPrevPressed.has(id)) hasNewKey = true; });

    const fire = action => {
      const cur = bindingMatches(action, pressedSet);
      const isNew = cur && hasNewKey && !gpPrevMatch[action];
      gpPrevMatch[action] = cur;
      return isNew;
    };
    // 截图放大期间：手柄直接切图/关闭，无需把焦点移到「上一张 / 下一张 / 关闭」按钮
    if (lightboxOpen()) {
      const step = dir => { if (ts > gpCool) { lightboxStep(dir === 'left' ? -1 : 1); gpCool = ts + 170; } };
      if (bindingMatches('left', pressedSet)) step('left');
      else if (bindingMatches('right', pressedSet)) step('right');
      if (fire('prevTab')) lightboxStep(-1);
      if (fire('nextTab')) lightboxStep(1);
      if (fire('cancel')) back();
      gpPrevMatch = {};
      gpPrevPressed = new Set(pressedSet);
      requestAnimationFrame(gamepadLoop);
      return;
    }

    const nav = dir => { if (ts > gpCool) { navigate(dir); gpCool = ts + 170; } };

    // 方向键：持续匹配 + 冷却，推住摇杆可连续导航
    if (bindingMatches('up', pressedSet)) nav('up');
    else if (bindingMatches('down', pressedSet)) nav('down');
    else if (bindingMatches('left', pressedSet)) nav('left');
    else if (bindingMatches('right', pressedSet)) nav('right');

    if (fire('confirm')) {
      if (oskOpen()) { const k = $('#osk-keys .gp-focus'); if (k) k.click(); }
      else activate();
    }
    if (fire('cancel')) back();

    if (oskOpen()) {
      if (fire('favorite')) backspace();
      if (fire('media')) typeChar(' ');
    } else {
      if (fire('favorite')) quickFavorite();
      if (fire('media')) quickDownload();
    }
    if (fire('prevTab')) {
      if (currentView === 'detail') stepDetailGame(-1);
      else cycleTab(-1);
    }
    if (fire('nextTab')) {
      if (currentView === 'detail') stepDetailGame(1);
      else cycleTab(1);
    }
    if (fire('settings') && !overlayOpen()) switchView('settings');
    if (fire('home') && !overlayOpen()) switchView('home');
    if (fire('taskmgr')) api.openTaskManager();
    if (fire('osk')) api.openOSK();
    if (fire('showFrontend')) api.showFrontend();

    gpPrevPressed = new Set(pressedSet);
  } else {
    gpPrevMatch = {};
    gpPrevPressed = new Set();
  }
  requestAnimationFrame(gamepadLoop);
}

// 全屏自适应：以 1280×720 为设计基准，X/Y 双轴独立缩放铺满任意分辨率。
// - 常见比例（16:9 桌面、16:10 掌机如 ROG Ally 1280×800）：双轴拉伸铺满，无黑边，形变极小。
// - 极端比例（4:3、21:9 等宽高比偏差过大）：退化为等比居中，避免 UI 被明显拉变形。
function fitScreen() {
  const DESIGN_W = 1280;
  const DESIGN_H = 720;
  const w = window.innerWidth || DESIGN_W;
  const h = window.innerHeight || DESIGN_H;
  const sx = w / DESIGN_W;
  const sy = h / DESIGN_H;
  const designRatio = DESIGN_W / DESIGN_H;
  const screenRatio = w / h;
  const ratioDiff = Math.abs(screenRatio - designRatio) / designRatio;
  const root = document.documentElement.style;

  if (ratioDiff <= 0.16) {
    // 比例接近设计基准：双轴铺满，完全填满视口
    root.setProperty('--ui-scale-x', sx);
    root.setProperty('--ui-scale-y', sy);
  } else {
    // 极端比例：等比居中，只留必要留白，避免严重拉伸变形
    const s = Math.min(sx, sy);
    root.setProperty('--ui-scale-x', s);
    root.setProperty('--ui-scale-y', s);
  }
  // 兼容可能读取单值的旧代码
  root.setProperty('--ui-scale', Math.min(sx, sy));
}

function bind() {
  fitScreen();
  window.addEventListener('resize', fitScreen);

  $('#btn-import').onclick = openImport;
  $('#btn-scan-platforms').onclick = openPlatformScan;
  $('#btn-export').onclick = exportGames;
  $('#btn-export2').onclick = exportGames;
  $('#btn-import2').onclick = importGames;
  $('#btn-apply-download').onclick = applyDownloadDir;
  $('#btn-pick-download').onclick = async () => {
    const pick = await api.openFolder();
    if (pick) { $('#s-download-dir').value = pick; await applyDownloadDir(); }
  };

  document.querySelectorAll('.nav-item').forEach(b => {
    b.onclick = () => switchView(b.dataset.view);
  });

  // 商店交互
  $('#store-source').onclick = openStoreSource;
  $('#store-rebuild').onclick = rebuildStoreIndex;
  $('#store-cats').onclick = (e) => {
    const b = e.target.closest('.store-cat');
    if (!b) return;
    storeUI.platform = b.dataset.plat || '';
    storeUI.page = 1;
    renderStoreCats();
    loadStoreList();
  };
  $('#store-pager').onclick = (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    const n = Number(b.dataset.pg);
    if (!n || n < 1 || n > storeUI.pages || n === storeUI.page) return;
    storeUI.page = n;
    loadStoreList();
  };
  $('#store-q').oninput = (e) => {
    storeUI.q = e.target.value.trim();
    storeUI.page = 1;
    clearTimeout(storeUI.qTimer);
    storeUI.qTimer = setTimeout(() => { if (currentView === 'store') loadStoreList(); }, 350);
  };
  $('#store-grid').onclick = (e) => {
    const card = e.target.closest('.store-card');
    if (card) openStoreDetail(Number(card.dataset.idx));
  };

  $('#modal-close').onclick = closeModal;
  $('#modal').onclick = (e) => { if (e.target === $('#modal')) closeModal(); };

  $('#osk-close').onclick = closeKeyboard;
  $('#osk-backspace').onclick = backspace;
  $('#osk-space').onclick = () => typeChar(' ');
  $('#osk-enter').onclick = closeKeyboard;

  $('#detail-play').onclick = () => launchGame(currentGame);
  $('#detail-download').onclick = (e) => downloadMediaFor(currentGame, 'all', e.currentTarget);
  $('#detail-config').onclick = openConfig;
  $('#detail-fav').onclick = detailFavorite;
  $('#detail-delete').onclick = () => {
    if (!currentGame) return;
    const name = currentGame.name;
    confirmDialog('删除游戏', '确定删除「' + name + '」？素材文件不会被删除。', async () => {
      games = games.filter(g => g.id !== currentGame.id);
      await api.saveGames(games);
      currentGame = null;
      switchView('home');
      toast('已删除游戏');
    });
  };
  $('#lightbox-close').onclick = closeShotLightbox;
  $('#lightbox-prev').onclick = () => lightboxStep(-1);
  $('#lightbox-next').onclick = () => lightboxStep(1);
  $('#shot-lightbox-img').onclick = closeShotLightbox;
  $('#shot-lightbox').onclick = (e) => { if (e.target.id === 'shot-lightbox') closeShotLightbox(); };
  $('#btn-save-settings').onclick = saveSettings;
  $$('.set-tab').forEach(t => { t.onclick = () => switchSettingsTab(t.dataset.tab); });
  $('#btn-apply-time').onclick = applyManualTime;
  $('#btn-sync-ntp').onclick = syncNetworkTime;
  $('#btn-refresh-time').onclick = () => refreshSystemTimeInputs();
  $('#cores-refresh').onclick = loadCoresPanel;
  $('#cores-download-common').onclick = async () => {
    const r = await api.coresDownloadMany([], false);
    if (r && r.job) { toast('开始下载常用内核'); coresProgressShow(r.job); }
    else toast('下载失败：' + ((r && r.error) || '未知错误'));
  };
  $('#about-check-update').onclick = openUpdateModal;
  $('#btn-pad-test').onclick = openPadTest;
  $('#btn-vibe-test').onclick = openVibrateTest;
  $('#s-brightness').addEventListener('input', (e) => { $('#s-brightness-val').textContent = e.target.value + '%'; });
  $('#s-brightness').addEventListener('change', (e) => setBrightness(e.target.value));
  $('#a-volume').addEventListener('input', (e) => { $('#a-volume-val').textContent = e.target.value + '%'; });
  $('#a-volume').addEventListener('change', (e) => setAudioVolume(e.target.value));
  $('#a-device').onchange = (e) => setAudioDevice(e.target.value);
  $('#btn-net-refresh').onclick = refreshNetworkInfo;
  $('#btn-net-scan').onclick = scanNetworks;
  $('#btn-storage-refresh').onclick = refreshStorageInfo;
  $('#btn-restore-shell').onclick = restoreShell;
  $('#btn-exit').onclick = () => api.exitApp();
  $('#btn-shutdown').onclick = () => {
    confirmDialog('关机', '确定关闭掌机吗？系统将在 5 秒后关机，请先保存游戏进度。', async () => {
      const r = await api.shutdown();
      toast(r && r.ok ? '系统将在 5 秒后关机，请保存游戏进度' : '关机指令发送失败：' + ((r && r.error) || '未知错误'));
    });
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest(FOCUS_SEL);
    if (el && !el.classList.contains('nav-item') && isShown(el) && el !== focusEl) setFocus(el);
  });

  window.addEventListener('keydown', (e) => {
    if (oskOpen()) {
      if (e.key === 'Escape' || e.key === 'Enter') { closeKeyboard(); e.preventDefault(); }
      return;
    }
    if (lightboxOpen()) {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') { closeShotLightbox(); e.preventDefault(); }
      else if (e.key === 'ArrowLeft') { lightboxStep(-1); e.preventDefault(); }
      else if (e.key === 'ArrowRight') { lightboxStep(1); e.preventDefault(); }
      return;
    }
    const tag = e.target.tagName;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) {
      if (e.key === 'Escape') { e.target.blur(); back(); }
      return;
    }
    if (e.key === 'Escape') { back(); e.preventDefault(); return; }
    const dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
    if (dirs[e.key]) { navigate(dirs[e.key]); e.preventDefault(); return; }
    if (e.key === 'Enter') { activate(); e.preventDefault(); return; }
    if (modalOpen()) return;
    if (isHomeView()) {
      if (e.key.toLowerCase() === 'd') openDetail(visibleGames()[selected]);
      if (e.key.toLowerCase() === 'f') toggleFavorite();
    } else if (currentView === 'detail') {
      if (e.key.toLowerCase() === 'f') detailFavorite();
    }
  });

  if (navigator.getBattery) {
    navigator.getBattery().then(b => {
      const update = () => setBatteryStatus(b.level, b.charging);
      update();
      b.addEventListener('levelchange', update);
      b.addEventListener('chargingchange', update);
    }).catch(() => setBatteryStatus(0, false, true));
  } else {
    setBatteryStatus(0, false, true);
  }
}

/* ---------- 启动动画 ---------- */
let introActive = false;

function finishIntro() {
  if (!introActive) return;
  introActive = false;
  const intro = $('#intro');
  if (!intro) return;
  intro.classList.add('fade-out');
  setTimeout(() => intro.classList.add('hidden'), 650);
}

function playIntro() {
  // 用户设置里关闭了片头则直接跳过
  if (settings && settings.showIntro === false) return;
  const intro = $('#intro');
  const video = $('#intro-video');
  if (!intro || !video) return;
  introActive = true;
  intro.classList.remove('hidden', 'fade-out');

  try { video.src = 'assets/intro.mp4'; } catch (e) {}

  // 播完自动进入
  video.addEventListener('ended', finishIntro);
  // 视频出错/无法解码时兜底跳过，避免卡死
  video.addEventListener('error', finishIntro);
  video.addEventListener('stalled', () => setTimeout(finishIntro, 400));

  // 鼠标点击跳过
  intro.addEventListener('click', finishIntro);
  // 键盘任意键跳过
  const keySkip = () => finishIntro();
  window.addEventListener('keydown', keySkip, { once: true, capture: true });

  // 超时兜底：无论如何最多 20 秒后进入主界面
  setTimeout(finishIntro, 20000);

  // 尝试播放（自动播放策略下 muted 通常允许）
  const p = video.play();
  if (p && p.catch) p.catch(() => {
    // 若被策略拦截，提示点击跳过
    const tip = $('#intro-skip');
    if (tip) tip.textContent = '点击任意位置进入';
  });
}

async function init() {
  settings = await api.getSettings();
  games = await api.getGames();
  appInfo = await api.appInfo();
  applyPadLabels();
  bind();
  switchView('home');
  clearFocus();
  setFocus(defaultFocus());
  playIntro();
  tick();
  setInterval(tick, 1000);
  api.onToast(p => toast(p.message));
  api.onGameExited(async (p) => {
    games = await api.getGames();
    await api.showFrontend();
    render();
    toast(p.error ? '游戏启动异常：' + p.error : '游戏已关闭，本次游玩约 ' + p.minutes + ' 分钟');
  });
  requestAnimationFrame(gamepadLoop);
}

init();
