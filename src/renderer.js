const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const t = (key, vars) => window.I18N.t(key, vars);
const localeTag = () => {
  const l = window.I18N.getLang();
  return l === 'zh-TW' ? 'zh-Hant' : l === 'zh-CN' ? 'zh-Hans' : l;
};

let games = [];
let settings = {};
let appInfo = {};
let selected = 0;
let currentView = 'home';
let filter = 'all';
let homeCategory = 'all';
const HOME_CATS = ['all', 'installed', 'cloud', 'indie', 'arpg'];
let detailReturnView = 'home';
let detailReturnSelected = 0;
let currentGame = null;
let toastTimer = null;
let vkState = null; // 手柄 Wi-Fi 密码虚拟键盘状态

/* 学习园地内置浏览器默认地址 */
const STUDY_URL = 'https://www.gamer520.com/';

/* 在线商店状态 */
const storeUI = {
  tab: 'retro',
  platform: '', q: '', sort: 'default', page: 1, pageSize: 12, pages: 1, total: 0,
  items: [], cats: [], coverCache: {}, poll: 0, buildPoll: 0, listKey: '',
  status: null, loading: false, detailItem: null, activeJob: '', pendingEnter: false,
  gameIdx: { retro: 0, pc: 0 }, // 各市场上次选中的游戏位置，切回时恢复
  pc: {
    platform: '', q: '', sort: 'default', installedOnly: false, page: 1, pageSize: 12, pages: 1, total: 0,
    items: [], coverCache: {}, status: null, loading: false,
    jobs: [], activeJob: '', steamCreds: null
  },
  dl: { jobs: [], pollTimer: 0, rotateTimer: 0, showIndex: 0 }
};
// 跨页面常驻下载进度跟踪：所有下载都在主进程后台执行，切换视图不会取消或暂停；
// 这里汇总 RetroArch 本体/核心下载与商店游戏下载，在任意页面展示实时进度
const globalDl = { coreJobs: [], timer: 0 };
let storeSearching = false; // 电视式搜索进行中：全屏转圈并屏蔽所有操作
let storeListSeq = 0; // 怀旧商店列表请求序号，防止快速翻页时旧响应覆盖新页
let pcListSeq = 0;    // PC 商店列表请求序号，同上
let tvSearchQuery = '';
let tvSearchScope = null;   // 本次搜索发起时的页面范围（当前页/当前商店标签）
let localSearchQuery = '';  // 本地列表（我的游戏库/最近游玩/游戏收藏/我的应用）搜索词
let localSearchIds = null;  // 本次本地搜索命中的 id 集合，null 表示未搜索
let localSearchScope = '';  // 搜索结果所属范围，切换页面即失效
let settingsLoading = false; // 设置页正在读取系统数据：遮罩转圈，加载完毕后再展示
let settingsLoadSeq = 0;

/* 主机类型徽标：识别游戏平台，在封面左上角显示彩色标签 */
const PLATFORM_BADGES = {
  pc:     { label: 'PC',        short: 'PC',   c1: '#3a7bd5', c2: '#2350a0' },
  win:    { label: 'PC',        short: 'PC',   c1: '#3a7bd5', c2: '#2350a0' },
  steam:  { label: 'Steam',     short: 'ST',   c1: '#2a475e', c2: '#1b2838' },
  epic:   { label: 'Epic',      short: 'EP',   c1: '#5a5f6b', c2: '#2b2f38' },
  arcade: { label: t('街机'),      short: 'AC',   c1: '#e0513a', c2: '#a32a1c' },
  nes:    { label: t('红白机'),    short: 'NES',  c1: '#e34a4a', c2: '#a32424' },
  snes:   { label: t('超任'),      short: 'SNES', c1: '#8a5cd6', c2: '#5a2fa8' },
  md:     { label: t('世嘉 MD'),   short: 'MD',   c1: '#3b6fd4', c2: '#1f3f8a' },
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
let gpPrev = {};
let gpCool = 0;
let keyCapture = null; // { action, lastKey, holdStart, confirmed }
let gpPrevMatch = {};  // 各 action 上一帧是否匹配，用于边沿触发
let gpPrevPressed = new Set(); // 上一帧按下的按键集合，用于判断"新按键按下"
// 肩键（LB/RB）独立锁存与去抖：不依赖共享 gpPrevPressed，避免轮询卡顿/其它分支污染导致偶发漏翻页
const gpShoulderLatch = { lb: false, rb: false };
const gpShoulderLast = { lb: 0, rb: 0 };

const FOCUS_SEL = 'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), .game-card, .store-card, .app-card, .radio-card, .scan-row, .detail-shot, [tabindex="0"]';

const PAD_LABELS = {
  xbox: { a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'LB', rb: 'RB', lt: 'LT', rt: 'RT', back: t('视图'), start: t('菜单'), dpad: t('方向键'), l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' },
  playstation: { a: '×', b: '○', x: '□', y: '△', lb: 'L1', rb: 'R1', lt: 'L2', rt: 'R2', back: t('分享'), start: t('选项'), dpad: t('方向键'), l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' },
  switch: { a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'L', rb: 'R', lt: 'ZL', rt: 'ZR', back: '-', start: '+', dpad: t('方向键'), l3: 'L3', r3: 'R3', up: '↑', down: '↓', left: '←', right: '→' }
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

// sticky=true 时常驻显示，不自动消失，且期间不被普通提示顶掉；由 hideToast() 结束常驻
let stickyToast = false;
function toast(message, sticky = false) {
  const el = $('#toast');
  if (!el) return;
  if (!sticky && stickyToast) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  stickyToast = !!sticky;
  toastTimer = sticky ? null : setTimeout(() => {
    el.classList.remove('show');
    stickyToast = false;
  }, 2600);
}

function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  stickyToast = false;
  const el = $('#toast');
  if (el) el.classList.remove('show');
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
  return m >= 60 ? Math.floor(m / 60) + t(' 小时 ') + (m % 60) + t(' 分') : m + t(' 分钟');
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
  prevTab: ['lb'], nextTab: ['rb'], prevStoreTab: ['lt'], nextStoreTab: ['rt'], settings: ['start'], home: ['back'],
  taskmgr: ['start', 'y'], showFrontend: ['back', 'start']
};

function bindings() {
  return Object.assign({}, DEFAULT_BINDINGS, settings.keyBindings || {});
}

// 模拟器手柄映射：settings.emuBindings 为唯一真源，启动 RetroArch 时转换为其 xinput 驱动编号
const EMU_ACTION_META = [
  { id: 'emuA', name: 'A', bit: 8, group: t('模拟器功能'), ico: 'A' }, { id: 'emuB', name: 'B', bit: 0, group: t('模拟器功能'), ico: 'B' },
  { id: 'emuX', name: 'X', bit: 9, group: t('模拟器功能'), ico: 'X' }, { id: 'emuY', name: 'Y', bit: 1, group: t('模拟器功能'), ico: 'Y' },
  { id: 'emuSelect', name: t('选择'), bit: 2, group: t('模拟器功能'), ico: '≡' }, { id: 'emuStart', name: t('开始'), bit: 3, group: t('模拟器功能'), ico: '▶' },
  { id: 'emuUp', name: t('上'), bit: 4, group: t('模拟器功能'), ico: '↑' }, { id: 'emuDown', name: t('下'), bit: 5, group: t('模拟器功能'), ico: '↓' },
  { id: 'emuLeft', name: t('左'), bit: 6, group: t('模拟器功能'), ico: '←' }, { id: 'emuRight', name: t('右'), bit: 7, group: t('模拟器功能'), ico: '→' },
  { id: 'emuL', name: 'L', bit: 10, group: t('模拟器功能'), ico: 'L' }, { id: 'emuR', name: 'R', bit: 11, group: t('模拟器功能'), ico: 'R' },
  { id: 'emuL2', name: 'L2', bit: 12, group: t('模拟器功能'), ico: 'L2' }, { id: 'emuR2', name: 'R2', bit: 13, group: t('模拟器功能'), ico: 'R2' },
  { id: 'emuL3', name: 'L3', bit: 14, group: t('模拟器功能'), ico: 'L3' }, { id: 'emuR3', name: 'R3', bit: 15, group: t('模拟器功能'), ico: 'R3' }
];
// 模拟器手柄功能列表：与前端功能一致按「功能 → 按键」展示，含关闭游戏组合键
const EMU_LIST_META = EMU_ACTION_META.concat([
  { id: 'emuCloseGame', name: t('关闭游戏'), group: t('系统'), ico: '⏻' }
]);
const DEFAULT_EMU_BINDINGS = {
  emuA: ['a'], emuB: ['b'], emuX: ['x'], emuY: ['y'],
  emuSelect: ['back'], emuStart: ['start'],
  emuUp: ['up'], emuDown: ['down'], emuLeft: ['left'], emuRight: ['right'],
  emuL: ['lb'], emuR: ['rb'], emuL2: ['lt'], emuR2: ['rt'],
  emuL3: ['l3'], emuR3: ['r3'],
  // 关闭游戏（关闭 RetroArch 窗口）组合键：select + A，对应物理键 back + a
  emuCloseGame: ['back', 'a']
};

function emuBindings() {
  return Object.assign({}, DEFAULT_EMU_BINDINGS, settings.emuBindings || {});
}

// 判断某个 action 的组合键是否与当前按下集合精确匹配（不多不少）
function bindingMatches(action, pressedSet) {
  const combo = bindings()[action] || [];
  if (!combo.length || combo.length !== pressedSet.size) return false;
  return combo.every(id => pressedSet.has(id));
}

const HINT_KEY_COLORS = {
  A: '#9B5CFF', B: '#22D3EE', X: '#A855F7', Y: '#FACC15',
  LB: '#8B5CF6', RB: '#8B5CF6', LT: '#7C6BFF', RT: '#7C6BFF'
};
function hintKeyHtml(txt) {
  return String(txt || '').split('/').map(part => {
    const p = part.trim();
    const u = p.toUpperCase();
    return HINT_KEY_COLORS[u]
      ? '<span class="nx-pad-key" style="--pk:' + HINT_KEY_COLORS[u] + '">' + escapeAttr(p) + '</span>'
      : escapeAttr(p);
  }).join('');
}

// 各页面实际生效的手柄功能：按 gamepadTick / activate / back / quickFavorite / quickDownload 对齐，
// 页面上用不上的按键不再出现在底部提示中；用到但原先漏掉的按键补进提示。
function gpHintItems() {
  return {
    home:      [['A', '开始游戏'], ['B', '返回'], ['X', '排序'], ['Y', '搜索']],
    recent:    [['A', '开始游戏'], ['B', '返回'], ['Y', '移除记录']],
    favorites: [['A', '开始游戏'], ['B', '返回'], ['Y', '取消收藏']],
    apps:      [['A', '开始游戏'], ['B', '返回'], ['X', '导入应用'], ['Y', '删除应用']],
    store:     [['A', '购买'], ['B', '返回'], ['X', '搜索'], ['Y', '更新游戏库'], ['LB/RB', '翻页'], ['LT/RT', '切换商店']],
    study:     [['A', '确认'], ['B', '返回']],
    settings:  [['A', '确认'], ['B', '返回']],
    detail:    [['A', '开始游戏'], ['B', '返回'], ['X', '收藏'], ['Y', '更新素材'], ['LB/RB', '切换游戏']]
  };
}
function updateGpHint() {
  const hint = $('#gp-hint');
  if (!hint) return;
  const key = (txt, label) => '<span class="gp-key">' + hintKeyHtml(txt) + '</span><span>' + label + '</span>';
  let list = gpHintItems()[currentView] || gpHintItems().home;
  // 详情页简介获得焦点时，底部提示切换为滚动阅读（上下键滚动、到达首尾后离开）
  if (currentView === 'detail' && focusEl && focusEl.id === 'detail-desc') {
    list = [['↑↓', '滚动简介'], ['B', '返回'], ['LB/RB', '切换游戏']];
  }
  hint.innerHTML = list.map(([txt, label]) => key(txt, label)).join('');
}

// 把当前手柄类型与自定义按键映射转成提示文字（例如 Xbox 的 LB / B）
function padComboLabel(action) {
  const L = padLabels();
  return (bindings()[action] || []).map(id => L[id] || String(id || '').toUpperCase()).join('+') || '—';
}

let lightboxShots = [];
let lightboxIndex = 0;
let focusBeforeLightbox = null;

function renderLightboxCount() {
  const el = $('#lightbox-count');
  if (el) el.textContent = lightboxShots.length ? (lightboxIndex + 1) + ' / ' + lightboxShots.length : '';
}

// 底部仅显示手柄提示：LB 上一张 · 页码 · RB 下一张 · B 关闭
function updateLightboxHint() {
  const el = $('#shot-lightbox-hint');
  if (!el) return;
  el.innerHTML =
    '<span><span class="pad-key">' + padComboLabel('prevTab') + '</span>上一张</span>' +
    '<span id="lightbox-count" class="shot-lightbox-count"></span>' +
    '<span><span class="pad-key">' + padComboLabel('nextTab') + '</span>下一张</span>' +
    '<span><span class="pad-key">' + padComboLabel('cancel') + '</span>关闭</span>';
  renderLightboxCount();
}

function applyPadLabels() {
  const L = padLabels();
  $$('[data-pad]').forEach(el => {
    if (L[el.dataset.pad]) el.textContent = L[el.dataset.pad];
  });
  $$('[data-pad-action]').forEach(el => {
    el.textContent = padComboLabel(el.dataset.padAction);
  });
  updateGpHint();
  updateLightboxHint();
  smApplyHintLabels();
}

// 游戏库分类筛选：按真实字段（安装路径 / 云端平台 / 类型标签）匹配设计图五个分类
function matchHomeCategory(g, cat) {
  if (cat === 'all') return true;
  const plat = String(g.platformId || g.platform || '').toLowerCase();
  const src = String(g.source || '').toLowerCase();
  const genres = Array.isArray(g.genres) ? g.genres.join(' ').toLowerCase() : '';
  if (cat === 'installed') return !!(g.exePath || g.foundPath || g.romPath || g.installed);
  if (cat === 'cloud') return /steam|epic|pcstore|cloud/i.test(src + ' ' + plat) || !!g.appId;
  if (cat === 'indie') return /indie|独立|itch/i.test(genres + ' ' + plat + ' ' + src);
  if (cat === 'arpg') return /arpg|action[ -]?rpg|role[ -]?playing|动作角色|角色扮演|rpg/i.test(genres);
  return true;
}

function setHomeCategory(cat) {
  if (!HOME_CATS.includes(cat)) return;
  homeCategory = cat;
  selected = 0;
  document.querySelectorAll('.nx-cat').forEach(b => b.classList.toggle('active', b.dataset.cat === cat));
  render();
  const card = $('#grid .game-card.selected');
  if (card) setFocus(card);
}

function openHomeSort() {
  if (overlayOpen()) return;
  const opts = [
    ['name', t('按名称')], ['recent', t('最近游玩')], ['added', t('添加时间')], ['playtime', t('游玩时长')]
  ];
  const cur = settings.sortBy || 'name';
  openModal(t('排序'), `
    <p class="hint">${escapeAttr(t('选择游戏库的排序方式'))}</p>
    <div class="sort-opts">
      ${opts.map(([v, label]) => '<button class="btn' + (v === cur ? ' primary' : '') + '" data-sort="' + v + '">' + escapeAttr(label) + '</button>').join('')}
    </div>
    <div class="modal-actions"><button class="btn" id="sort-close">${escapeAttr(t('关闭'))}</button></div>
  `);
  $$('#modal-body [data-sort]').forEach(b => {
    b.onclick = async () => {
      settings.sortBy = b.dataset.sort;
      const sel = $('#s-sort');
      if (sel) sel.value = settings.sortBy;
      await api.saveSettings(settings);
      closeModal();
      render();
      toast(t('排序已更新'));
    };
  });
  const closeBtn = $('#sort-close');
  if (closeBtn) closeBtn.onclick = closeModal;
}

// 右上角圆形按钮按页面与筛选显示，避免最近/收藏/应用/商店出现无关入口
function updateToolbarVisibility() {
  const apply = (view, allowed) => {
    const head = document.querySelector('#view-' + view + ' #library-head');
    if (!head) return;
    head.querySelectorAll('[data-head-btn]').forEach(b => {
      b.classList.toggle('hidden', !allowed.includes(b.dataset.headBtn));
    });
  };
  // 我的游戏库（全部游戏）：导入、搜索、排序；最近游玩 / 游戏收藏：仅搜索
  apply('home', filter === 'all' ? ['import', 'search', 'sort'] : ['search']);
  // 游戏详情页（我的游戏库）：导入、搜索、排序
  apply('detail', ['import', 'search', 'sort']);
  // 游戏商店：下载、搜索（不显示导入游戏与排序）
  apply('store', ['download', 'search']);
  // 我的应用：仅搜索
  apply('apps', ['search']);
}

function localSearchActive(scope) {
  return !!localSearchQuery && !!localSearchIds && localSearchScope === scope;
}

function visibleGames() {
  let list = games.slice();
  if (currentView === 'home' && homeCategory !== 'all') list = list.filter(g => matchHomeCategory(g, homeCategory));
  if (filter === 'favorites') {
    list = list.filter(g => g.favorite);
  }
  if (filter === 'recent') list = list.filter(g => g.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed);
  if (localSearchActive(currentView + ':' + filter)) list = list.filter(g => localSearchIds.has(g.id));
  const sort = settings.sortBy || 'name';
  if (sort === 'name') list.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
  if (sort === 'recent') list.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
  if (sort === 'added') list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  if (sort === 'playtime') list.sort((a, b) => (b.playtimeMinutes || 0) - (a.playtimeMinutes || 0));
  return list;
}

/* ---------- 焦点导航核心 ---------- */

function modalOpen() { return !$('#modal').classList.contains('hidden'); }
function lightboxOpen() { return !$('#shot-lightbox').classList.contains('hidden'); }
function overlayOpen() { return modalOpen() || lightboxOpen(); }
function isHomeView() { return ['home', 'recent', 'favorites'].includes(currentView); }

function isShown(el) {
  if (!el || el.disabled) return false;
  if (el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function focusScope() {
  if (lightboxOpen()) return $('#shot-lightbox');
  if (modalOpen()) return $('#modal');
  return document.querySelector('.view:not(.hidden)') || document;
}

function focusables() {
  const scope = focusScope();
  let list = $$(FOCUS_SEL).filter(el => scope.contains(el) && isShown(el) && !el.disabled);
  list = list.filter(el => {
    const rc = el.closest('.radio-card');
    const sr = el.closest('.scan-row');
    return !(rc && rc !== el) && !(sr && sr !== el) && !el.closest('.nx-nav-sub') && !el.classList.contains('recent-play-btn');
  });
  // 底部六个菜单按钮不进入方向键候选列表，第一层菜单由方向键选择、A 确认进入
  return list;
}

// 设置页两段式焦点分区：左侧分类菜单与右侧内容互不串跳
function settingsZoneOf(el) {
  if (!el || currentView !== 'settings' || overlayOpen()) return null;
  if (el.closest('.settings-nav')) return 'nav';
  if (el.closest('.settings-content')) return 'content';
  return null;
}

function settingsContentFocusables() {
  if (settingsLoading) return [];
  const scope = $('#view-settings .settings-content');
  if (!scope) return [];
  return focusables().filter(el => scope.contains(el));
}

// 同一胶囊组在上下线性导航中只算一个停靠点，避免上下键在同组按钮间反复打转
function isRedundantPill(el) {
  const row = el.closest('.nx-pill-row');
  if (!row) return false;
  const pills = Array.from(row.querySelectorAll('.nx-pill'));
  if (pills.length <= 1) return false;
  const keep = pills.find(p => p.classList.contains('gp-focus')) || pills.find(p => p.classList.contains('active')) || pills[0];
  return el !== keep;
}

// ===== 商店三层焦点：第一层标签(LT/RT) → 第二层游戏区(上下左右) → 第三层页码区(左右) =====
function storeGrid() {
  return storeUI.tab === 'pc' ? $('#pc-grid') : $('#store-grid');
}
function storePager() {
  return storeUI.tab === 'pc' ? $('#pc-pager') : $('#store-pager');
}
function storeCards() {
  const g = storeGrid();
  return g ? Array.from(g.querySelectorAll('.store-card')).filter(isShown) : [];
}
function storePagerButtons() {
  const p = storePager();
  return p ? Array.from(p.querySelectorAll('button[data-pg]')).filter(isShown) : [];
}
function storeCols() {
  const g = storeGrid();
  if (!g) return 3;
  const tpl = getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean);
  return Math.max(1, tpl.length);
}
function storeFocusLayer(el) {
  if (currentView !== 'store' || overlayOpen()) return null;
  const f = el === undefined ? focusEl : el;
  if (!f) return null;
  if (f.closest('#store-head .store-tabs')) return 'tabs';
  const pane = storeUI.tab === 'pc' ? $('#store-pc') : $('#store-retro');
  if (!pane || !pane.contains(f) || !isShown(f)) return null;
  if (f.closest('.store-pager')) return 'pager';
  if (f.closest('#store-grid, #pc-grid')) return 'games';
  return 'content';
}
function storeBottomRow() {
  const cards = storeCards();
  if (!cards.length) return [];
  const cols = storeCols();
  return cards.slice(Math.floor((cards.length - 1) / cols) * cols);
}
function storeFocusPager() {
  const btns = storePagerButtons();
  if (!btns.length) return false;
  setFocus(btns.find(b => b.classList.contains('on')) || btns[0]);
  return true;
}
function storeReturnToBottomRow(fromEl) {
  const bottom = storeBottomRow();
  if (!bottom.length) return;
  const cx = center(fromEl, 'x');
  let best = bottom[0], bestD = Infinity;
  for (const c of bottom) {
    const d = Math.abs(center(c, 'x') - cx);
    if (d < bestD) { bestD = d; best = c; }
  }
  setFocus(best);
}
function enterStoreContent() {
  const cards = storeCards();
  if (!cards.length) { storeUI.pendingEnter = true; return; }
  const remembered = storeUI.gameIdx[storeUI.tab] || 0;
  setFocus(cards[Math.min(remembered, cards.length - 1)]);
}
function storeNavigate(dir) {
  const layer = storeFocusLayer();
  // 第一层只由 LT/RT 切换标签；按方向键直接回到第二层游戏区（并恢复上次位置），不会跳到第三层页码区
  if (layer === 'tabs') { enterStoreContent(); return; }
  if (layer === 'pager') {
    if (dir === 'left' || dir === 'right') {
      const btns = storePagerButtons();
      if (!btns.length) return;
      const i = btns.indexOf(focusEl);
      const ni = Math.max(0, Math.min(btns.length - 1, (i < 0 ? 0 : i) + (dir === 'right' ? 1 : -1)));
      setFocus(btns[ni]);
    } else if (dir === 'up') {
      storeReturnToBottomRow(focusEl);
    }
    return;
  }
  const cards = storeCards();
  if (!cards.length) return;
  if (layer !== 'games') { setFocus(cards[0]); return; }
  const cols = storeCols();
  const i = cards.indexOf(focusEl);
  if (i < 0) { setFocus(cards[0]); return; }
  const row = Math.floor(i / cols), col = i % cols;
  const lastRow = Math.floor((cards.length - 1) / cols);
  if (dir === 'down' && row === lastRow) { storeFocusPager(); return; }
  let ni = i;
  if (dir === 'left') ni = col > 0 ? i - 1 : i;
  else if (dir === 'right') ni = col < cols - 1 && i + 1 < cards.length ? i + 1 : i;
  else if (dir === 'up') ni = row > 0 ? i - cols : i;
  else if (dir === 'down') ni = Math.min(i + cols, cards.length - 1);
  if (ni !== i) setFocus(cards[ni]);
}

function clearFocus() {
  if (focusEl) focusEl.classList.remove('gp-focus');
  focusEl = null;
}

// 三层手柄焦点：1=左侧7菜单；2=各内容页 / 设置二级分类；3=设置各页选项
function focusLayer() {
  if (!focusEl || overlayOpen()) return 0;
  if (focusEl.closest('#bottombar .cat-strip')) return 1;
  if (currentView === 'settings' && focusEl.closest('.settings-content')) return 3;
  return 2;
}

// 第一层按 A 进入后的第二层默认焦点
function layer2Focus() {
  if (currentView === 'settings') return $('.set-tab.active') || null;
  if (currentView === 'detail') return $('#detail-play') || null;
  if (currentView === 'store') {
    const cards = storeCards();
    const i = storeUI.gameIdx[storeUI.tab] || 0;
    return cards[Math.min(i, cards.length - 1)] || $('.store-tab[data-store-tab="' + storeUI.tab + '"]') || null;
  }
  if (currentView === 'apps') return $('#apps-grid .app-card') || $('#apps-head button') || null;
  if (currentView === 'study') return null; // 学习园地为内嵌网页，无 DOM 焦点项
  return $$('#grid .game-card')[selected] || $('#nx-search-btn') || $('#nx-filter-btn') || null;
}

// 默认回到第一层左侧菜单
function defaultFocus() {
  if (modalOpen()) return focusables()[0] || null;
  if (currentView === 'detail') return $('#detail-play');
  return $('#bottombar .nav-item.active') || null;
}

function updateAppsTitle(el) {
  const title = $('.apps-title');
  if (!title) return;
  title.textContent = t('我的应用');
}

const APP_FALLBACK_ICONS = [
  [/浏览器|browser|edge|chrome|firefox/i, 'browser.png'],
  [/播放|video|player|pot|vlc/i, 'play.png'],
  [/串流|stream|moonlight|sunshine/i, 'stream.png'],
  [/模拟|emu|retro|steam/i, 'emulator.png'],
  [/文件|folder|explorer/i, 'folder.png'],
  [/截图|shot|image|相册/i, 'screenshot.png'],
  [/商店|store/i, 'store.png'],
  [/设置|setting|config/i, 'settings.png']
];

// 设置内容区焦点滚动：按整行计算，顶部避开吸顶标题、底部保留卡片底边与焦点光晕空间
function ensureSettingsFocusVisible(el) {
  const sc = $('#view-settings .settings-content');
  if (!sc || !el.closest || !sc.contains(el)) return false;
  const row = el.closest('.set-row') || el.closest('.emu-card') || el.closest('.emu-row') || el;
  // 模拟器配置内嵌滚动列表（模拟器类型 / 其他可下载核心）：焦点超出时滚动内层列表
  const inner = row.closest('.emu-list, .emu-rows');
  if (inner && inner !== sc) {
    const ir = row.getBoundingClientRect();
    const ic = inner.getBoundingClientRect();
    if (ir.top < ic.top + 4) inner.scrollTop -= (ic.top + 4 - ir.top);
    else if (ir.bottom > ic.bottom - 4) inner.scrollTop += (ir.bottom - (ic.bottom - 4));
    return true;
  }
  const r = row.getBoundingClientRect();
  const c = sc.getBoundingClientRect();
  const topSafe = c.top + 84;
  const bottomSafe = c.bottom - 30;
  if (r.top < topSafe) sc.scrollTop -= (topSafe - r.top);
  else if (r.bottom > bottomSafe) sc.scrollTop += (r.bottom - bottomSafe);
  return true;
}

function setFocus(el) {
  // 最近游玩「继续游玩」按钮仅作鼠标入口，手柄焦点始终落在大框卡片上
  if (el && el.classList && el.classList.contains('recent-play-btn')) el = el.closest('.recent-hero') || el;
  if (!el || !isShown(el)) return;
  if (focusEl && focusEl !== el) focusEl.classList.remove('gp-focus');
  focusEl = el;
  el.classList.add('gp-focus');
  if (currentView === 'detail') updateGpHint();
  if (!ensureSettingsFocusVisible(el)) {
    const recentGrid = el.closest && el.closest('#grid.recent-mode');
    if (recentGrid) {
      // 最近游玩为固定 1+4 两列布局，禁止焦点触发横向滚动
      recentGrid.scrollLeft = 0;
    } else {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  // 手柄回到设置页首个选项时滚回顶部，避免吸顶的页面标题遮住分组标题（如显示页「屏幕」）
  if (currentView === 'settings') {
    const sc = $('#view-settings .settings-content');
    const panel = el.closest && el.closest('.set-panel');
    if (sc && panel && sc.contains(el)) {
      const first = settingsContentFocusables().find(x => panel.contains(x));
      if (first === el && sc.scrollTop > 0) sc.scrollTop = 0;
    }
  }
  if (el.classList.contains('game-card')) {
    const grid = document.querySelector('#grid');
    const isRecentRow = grid && grid.classList.contains('recent-mode') && !el.classList.contains('recent-hero');
    if (!isRecentRow) {
      const idx = $$('#grid .game-card').indexOf(el);
      if (idx >= 0 && idx !== selected) setSelected(idx, false);
    }
  }
  if (el.classList.contains('app-card')) updateAppsTitle(el);
  if (el.classList.contains('store-card') && (storeUI.tab === 'retro' || storeUI.tab === 'pc')) {
    const i = storeCards().indexOf(el);
    if (i >= 0) storeUI.gameIdx[storeUI.tab] = i;
  }
}

function center(el, axis) {
  const r = el.getBoundingClientRect();
  return axis === 'x' ? r.left + r.width / 2 : r.top + r.height / 2;
}

// SteamOS 控制器设置弹窗导航：左侧菜单只上下切换，右侧功能列表上下遍历；
// 方向键不能移到「完成配置」，只有按 Start 才直接跳到右上角「完成配置」
function smNavigate(dir) {
  const root = $('#sm-modal');
  if (!root || !focusEl || !smModalOpen()) return false;
  const inSide = !!focusEl.closest('.sm-side');
  if (inSide) {
    if (dir === 'up' || dir === 'down') {
      const items = $$('.sm-side-item').filter(el => root.contains(el) && isShown(el));
      const i = items.indexOf(focusEl);
      const ni = i + (dir === 'down' ? 1 : -1);
      if (ni >= 0 && ni < items.length) setFocus(items[ni]);
    }
    return true;
  }
  // 监听按键页面：锁定后仅在「取消 / 确定」间切换，方向键不落到弹窗外
  if ($('#sm-modal .sm-capture')) {
    if (dir === 'left' || dir === 'right' || dir === 'up' || dir === 'down') {
      const target = root.querySelector(focusEl && focusEl.id === 'cap-ok' ? '#cap-cancel' : '#cap-ok');
      if (target && !target.disabled) setFocus(target);
    }
    return true;
  }
  // 未选择左侧操作集时右侧不提供任何可聚焦内容，焦点无法移入右侧
  if (mapTab === null) return true;
  // 焦点已在「完成配置」上时不接受方向键，只能按 A 完成或 B 返回功能列表
  if (focusEl.id === 'sm-apply') return true;
  if (smPicker) {
    const tabs = $$('.sm-picker-tab').filter(el => root.contains(el) && isShown(el));
    const opts = $$('.sm-cmd-opt').filter(el => root.contains(el) && isShown(el));
    if (focusEl.id === 'sm-picker-back') {
      if (dir === 'down' || dir === 'right') { const s = $('#sm-search'); if (s) setFocus(s); }
      return true;
    }
    if (focusEl.id === 'sm-search') {
      if (dir === 'up') { const b = $('#sm-picker-back'); if (b) setFocus(b); }
      else if (dir === 'down') { if (opts[0]) setFocus(opts[0]); }
      else if (dir === 'left' || dir === 'right') { if (tabs[0]) setFocus(tabs[0]); }
      return true;
    }
    if (focusEl.classList.contains('sm-picker-tab')) {
      if (dir === 'left' || dir === 'right') {
        const i = tabs.indexOf(focusEl);
        const ni = i + (dir === 'right' ? 1 : -1);
        if (ni >= 0 && ni < tabs.length) setFocus(tabs[ni]);
      } else if (dir === 'down') {
        if (opts[0]) setFocus(opts[0]);
      } else if (dir === 'up') {
        const s = $('#sm-search'); if (s) setFocus(s);
      }
      return true;
    }
    const i = opts.indexOf(focusEl);
    if (i >= 0) {
      if (dir === 'up' || dir === 'down') {
        const ni = i + (dir === 'down' ? 1 : -1);
        if (ni >= 0 && ni < opts.length) setFocus(opts[ni]);
        else if (dir === 'up' && tabs.length) setFocus(tabs[tabs.length - 1]);
      } else if (dir === 'left' || dir === 'right') {
        if (tabs.length) setFocus(dir === 'left' ? tabs[0] : tabs[tabs.length - 1]);
      }
      return true;
    }
    return true;
  }
  const cmds = $$('#sm-main .sm-cmd').filter(el => root.contains(el) && isShown(el));
  const i = cmds.indexOf(focusEl);
  if (i >= 0 && (dir === 'up' || dir === 'down')) {
    const ni = i + (dir === 'down' ? 1 : -1);
    if (ni >= 0 && ni < cmds.length) { setFocus(cmds[ni]); smSelectKey(smRowKey(cmds[ni]), false); }
  }
  return true;
}

function navigate(dir) {
  // 截图放大期间手柄不移动焦点，直接用专用按键切图/关闭
  if (lightboxOpen()) return;
  // 若异步重建选项（如刷新率胶囊）导致焦点落在已脱离 DOM 的旧节点上，先归位到当前页首个可见项
  if (focusEl && (!focusEl.isConnected || !isShown(focusEl))) {
    const fallback = (currentView === 'settings' && !overlayOpen() && settingsContentFocusables()[0])
      || focusScope().querySelector(FOCUS_SEL);
    if (fallback && isShown(fallback)) setFocus(fallback);
  }
  // 第一层：左侧 7 个主菜单，仅上下选择，按 A 确认后才进入第二层
  const layer = focusLayer();
  if (layer === 1) {
    if (dir === 'left' || dir === 'right') return;
    const navs = $$('#bottombar .nav-item').filter(isShown);
    const i = navs.indexOf(focusEl);
    const ni = i + (dir === 'down' ? 1 : -1);
    if (ni >= 0 && ni < navs.length) setFocus(navs[ni]);
    return;
  }
  // 第二层设置分类：仅上下选择，按 A 确认后才进入第三层设置页
  if (layer === 2 && currentView === 'settings') {
    if (dir === 'left' || dir === 'right') return;
    const tabs = $$('.set-tab').filter(isShown);
    const i = tabs.indexOf(focusEl);
    if (i < 0) { if (tabs[0]) setFocus(tabs[0]); return; }
    const ni = i + (dir === 'down' ? 1 : -1);
    if (ni >= 0 && ni < tabs.length) setFocus(tabs[ni]);
    return;
  }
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
  // 详情页简介获得焦点时，上下键优先滚动阅读全文；到达首尾后再交给常规焦点移动
  if (focusEl && focusEl.id === 'detail-desc' && (dir === 'up' || dir === 'down')) {
    const max = focusEl.scrollHeight - focusEl.clientHeight;
    if (max > 1) {
      const step = Math.max(48, Math.round(focusEl.clientHeight * 0.7));
      const next = Math.max(0, Math.min(max, focusEl.scrollTop + (dir === 'down' ? step : -step)));
      if (next !== focusEl.scrollTop) { focusEl.scrollTop = next; return; }
    }
  }
  let list = focusables();
  if (!list.length) return;
  if (!focusEl || !list.includes(focusEl)) { setFocus(list[0]); return; }

  // 手柄 Wi-Fi 虚拟键盘：网格内按严格方向移动，不绕回
  if (modalOpen() && vkState && $('#modal .vk-grid')) { vkNavigate(dir); return; }
  // SteamOS 风格按键配置弹窗：侧栏/绑定行/命令选择器独立导航
  if (smModalOpen()) { smNavigate(dir); return; }

  // 手动添加游戏弹窗：上下按 选择游戏文件 → 游戏名称 → 平台 → 操作按钮行；
  // 底部「批量导入 / 取消 / 导入」三按钮左右移动，不跨行横跳
  if (modalOpen() && $('#modal #mi-pick')) {
    const actionRow = ['#mi-batch', '#mi-cancel', '#mi-save'].map(s => $('#modal ' + s)).filter(Boolean);
    const rows = [$('#modal #mi-pick'), $('#modal #mi-name'), $('#modal #mi-plat'), actionRow];
    const rowIdx = rows.findIndex(r => Array.isArray(r) ? r.includes(focusEl) : r === focusEl);
    if (rowIdx < 0) return;
    if (Array.isArray(rows[rowIdx])) {
      if (dir === 'up' || dir === 'down') {
        const nr = rowIdx + (dir === 'down' ? 1 : -1);
        if (nr >= 0 && nr < rows.length) {
          const target = rows[nr];
          setFocus(Array.isArray(target) ? target[0] : target);
        }
        return;
      }
      const i = rows[rowIdx].indexOf(focusEl);
      const ni = i + (dir === 'right' ? 1 : -1);
      if (ni >= 0 && ni < rows[rowIdx].length) setFocus(rows[rowIdx][ni]);
      return;
    }
    if (dir === 'left' || dir === 'right') return;
    const nr = rowIdx + (dir === 'down' ? 1 : -1);
    if (nr >= 0 && nr < rows.length) {
      const target = rows[nr];
      setFocus(Array.isArray(target) ? target[0] : target);
    }
    return;
  }

  // 通用 / 显示 / 音频 / 控制器 / 数据管理 / 系统电源页：内容区按从上到下逐项命中，左右键不横跳，到首尾不绕回
  const linearPanels = currentView === 'settings' && !overlayOpen()
    ? $$('#view-settings .set-panel[data-panel="general"], #view-settings .set-panel[data-panel="display"], #view-settings .set-panel[data-panel="audio"], #view-settings .set-panel[data-panel="controller"], #view-settings .set-panel[data-panel="data"], #view-settings .set-panel[data-panel="power"]') : [];
  const linearPanel = linearPanels.find(p => p.contains(focusEl));
  if (linearPanel && linearPanel.dataset.panel === 'power') {
    // 系统电源：性能档位与六个电源操作按钮均支持上下左右移动焦点，按 A 才生效
    const items = list.filter(el => linearPanel.contains(el));
    const cur = focusEl.getBoundingClientRect();
    const cx = cur.left + cur.width / 2, cy = cur.top + cur.height / 2;
    let best = null, bestScore = Infinity;
    for (const el of items) {
      if (el === focusEl) continue;
      const r = el.getBoundingClientRect();
      const dx = (r.left + r.width / 2) - cx;
      const dy = (r.top + r.height / 2) - cy;
      if (dir === 'left' && dx >= -3) continue;
      if (dir === 'right' && dx <= 3) continue;
      if (dir === 'up' && dy >= -3) continue;
      if (dir === 'down' && dy <= 3) continue;
      const primary = (dir === 'left' || dir === 'right') ? Math.abs(dx) : Math.abs(dy);
      const secondary = (dir === 'left' || dir === 'right') ? Math.abs(dy) : Math.abs(dx);
      const score = primary + secondary * 2.2;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) setFocus(best);
    return;
  }
  if (linearPanel) {
    // 胶囊组：上下键整组算一行；刷新率左右键仅移动候选焦点，按 A 才真正切换；输出设备左右键即时切换
    const pillRow = focusEl && focusEl.closest('.nx-pill-row');
    if (pillRow && (dir === 'left' || dir === 'right')) {
      const pills = Array.from(pillRow.querySelectorAll('.nx-pill')).filter(el => list.includes(el));
      const i = pills.indexOf(focusEl);
      const ni = i + (dir === 'right' ? 1 : -1);
      if (ni >= 0 && ni < pills.length) {
        setFocus(pills[ni]);
        if (pillRow.id === 'nx-audio-pills') {
          const active = pillRow.querySelector('.nx-pill.active');
          if (!active || active.dataset.deviceId !== pills[ni].dataset.deviceId) pills[ni].click();
        }
      }
      return;
    }
    if (dir !== 'up' && dir !== 'down') return;
    const items = list.filter(el => linearPanel.contains(el) && !isRedundantPill(el))
      .sort((a, b) => {
        const ra = a.closest('.set-row'), rb = b.closest('.set-row');
        const ta = ra ? ra.getBoundingClientRect().top : a.getBoundingClientRect().top;
        const tb = rb ? rb.getBoundingClientRect().top : b.getBoundingClientRect().top;
        if (Math.abs(ta - tb) > 4) return ta - tb;
        return a.getBoundingClientRect().left - b.getBoundingClientRect().left;
      });
    let anchor = items.indexOf(focusEl);
    if (anchor < 0 && pillRow) {
      const rep = Array.from(pillRow.querySelectorAll('.nx-pill')).find(el => items.includes(el));
      anchor = rep ? items.indexOf(rep) : -1;
    }
    if (anchor < 0) return;
    const ni = anchor + (dir === 'down' ? 1 : -1);
    if (ni >= 0 && ni < items.length) setFocus(items[ni]);
    return;
  }

  // 模拟器配置：顶部「一键下载常用内核 / 安装运行环境（重新安装）」→ 左核心类别 + 右核心列表/下载本类别内核
  // 顶部两个按钮与下方双列互相可达，双列内上下逐项移动，左右键在两列间切换
  if (currentView === 'settings' && !overlayOpen() && focusEl) {
    const commonBtn = $('#cores-download-common');
    const rtBtn = $('#cores-rt-btn');
    const inCoresTop = focusEl === commonBtn || focusEl === rtBtn;
    const inEmuList = !!focusEl.closest('#emu-list');
    const inEmuDetail = !!focusEl.closest('.emu-detail');
    if (inCoresTop || inEmuList || inEmuDetail) {
      const cards = $$('#emu-list .emu-card').filter(isShown);
      const rows = $$('#emu-rows .emu-row').filter(isShown);
      const catBtn = $('#cores-download-cat');
      const activeCard = $('#emu-list .emu-card.active') || cards[0];
      const firstRight = rows[0] || catBtn;
      const topTarget = (rtBtn && !rtBtn.disabled) ? rtBtn : commonBtn;
      if (inCoresTop) {
        if (focusEl === commonBtn) {
          if (topTarget && topTarget !== commonBtn && (dir === 'down' || dir === 'left' || dir === 'right')) setFocus(topTarget);
          else if (dir === 'down') { const t = activeCard || firstRight; if (t) setFocus(t); }
          return;
        }
        if (dir === 'up' || dir === 'left') {
          if (commonBtn) setFocus(commonBtn);
          return;
        }
        if (dir === 'down') { const t = activeCard || firstRight; if (t) setFocus(t); }
        return;
      }
      if (inEmuList) {
        if (dir === 'up') {
          const i = cards.indexOf(focusEl);
          if (i <= 0) { if (topTarget) setFocus(topTarget); }
          else setFocus(cards[i - 1]);
          return;
        }
        if (dir === 'down') {
          const i = cards.indexOf(focusEl);
          const ni = i + 1;
          if (ni >= 0 && ni < cards.length) setFocus(cards[ni]);
          return;
        }
        if (dir === 'right') {
          const target = rows[0] || catBtn;
          if (target) setFocus(target);
          return;
        }
        return;
      }
      if (dir === 'left') {
        const active = $('#emu-list .emu-card.active') || cards[0];
        if (active) setFocus(active);
        return;
      }
      if (dir === 'up' || dir === 'down') {
        const rightItems = rows.concat(catBtn ? [catBtn] : []);
        const ri = rightItems.indexOf(focusEl);
        if (ri >= 0) {
          const ni = ri + (dir === 'down' ? 1 : -1);
          if (ni >= 0 && ni < rightItems.length) setFocus(rightItems[ni]);
          else if (dir === 'up' && ri === 0 && topTarget) setFocus(topTarget);
          return;
        }
        if (rows[0]) setFocus(rows[0]);
      }
      return;
    }
  }

  // 游戏商店网格（怀旧 / PC 均为 4 列 × 3 行）：左右键只在同一视觉行的卡片间移动。
  // 通用几何评分会把下方居中的翻页按钮算得比同行右邻更近，导致最后一行第 2 张按右键
  // 直接跳进翻页区；此处按行限定左右候选，上下键仍可正常进出翻页区与顶部按钮。
  if (currentView === 'store' && !overlayOpen() && focusEl && focusEl.classList.contains('store-card')) {
    const grid = focusEl.closest('#store-grid, #pc-grid');
    if (grid && (dir === 'left' || dir === 'right')) {
      const cards = Array.from(grid.querySelectorAll('.store-card')).filter(isShown);
      const cy = center(focusEl, 'y');
      const rowTolerance = focusEl.getBoundingClientRect().height / 2;
      const sameRow = cards.filter(c => Math.abs(center(c, 'y') - cy) < rowTolerance);
      const i = sameRow.indexOf(focusEl);
      if (i >= 0) {
        const ni = i + (dir === 'right' ? 1 : -1);
        if (ni >= 0 && ni < sameRow.length) setFocus(sameRow[ni]);
        return;
      }
    }
  }

  // 第二/三层：方向键只在当前页面内容内移动，不跨回左侧菜单或设置分类
  const scope = layer === 3 ? $('#view-settings .settings-content') : focusScope();
  list = list.filter(el => scope && scope.contains(el));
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
  // 第一层菜单按 A 才进入对应页面（第二层）
  if (focusLayer() === 1 && focusEl.dataset.view) {
    switchView(focusEl.dataset.view);
    const target = layer2Focus();
    if (target) setFocus(target);
    return;
  }
  // 第二层设置分类按 A 才进入对应设置页（第三层）
  if (focusLayer() === 2 && currentView === 'settings' && focusEl.classList.contains('set-tab')) {
    switchSettingsTab(focusEl.dataset.tab, true);
    const first = settingsContentFocusables()[0];
    if (first) setFocus(first);
    return;
  }
  if (focusEl.classList.contains('store-tab')) {
    enterStoreContent(); // 第一层按 A 进入第二层游戏区（不清空当前搜索状态）
    return;
  }
  if (focusEl.classList.contains('game-card')) {
    const idx = $$('#grid .game-card').indexOf(focusEl);
    if (idx < 0) return;
    const grid = document.querySelector('#grid');
    if (grid && grid.classList.contains('recent-mode')) {
      if (focusEl.classList.contains('recent-hero')) {
        launchGame(visibleGames()[selected]);
      } else {
        setSelected(idx, false);
        renderGrid();
        const hero = document.querySelector('#grid .recent-hero');
        if (hero) setFocus(hero);
      }
      return;
    }
    setSelected(idx, false);
    openDetail(visibleGames()[selected]);
    return;
  }
  if (focusEl.classList.contains('nx-sub-item')) {
    switchView('settings');
    switchSettingsTab(focusEl.dataset.jumpTab, true);
    const first = settingsContentFocusables()[0];
    if (first) setFocus(first);
    return;
  }
  if (focusEl.classList.contains('store-card')) {
    if (storeUI.tab === 'pc' && $('#store-pc').contains(focusEl)) openPcDetail(Number(focusEl.dataset.idx));
    else openStoreDetail(Number(focusEl.dataset.idx));
    return;
  }
  if (focusEl.classList.contains('app-card')) {
    startApp(focusEl.dataset.appId);
    return;
  }
  if (focusEl.matches('input[type="text"], input[type="password"], input[type="url"], input[type="search"], textarea')) {
    const kind = focusEl.dataset.input || 'text';
    if (kind === 'file' || kind === 'dir') activatePathInput(focusEl, kind);
    else activateTextInput(focusEl);
    return;
  }
  if (focusEl.tagName === 'SELECT') { openPicker(focusEl); return; }
  // 刷新率：左右键只移动候选焦点，按 A 确认后才调用 displaySetMode 切换
  if (focusEl.closest && focusEl.closest('#nx-refresh-pills')) { focusEl.click(); return; }
  focusEl.click();
}

/* ---------- 输入域：系统键盘 / Windows 文件与目录选择 ---------- */

// 手柄正停留在文字输入域（Windows 系统键盘已抬起）时，屏蔽前端快捷键，避免误触
function editingText() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === 'TEXTAREA') return true;
  return a.tagName === 'INPUT' && ['text', 'password', 'url', 'search', 'number', 'email'].includes(a.type);
}

// 文字输入域：A 键进入时聚焦并抬起 Windows 触摸键盘
function activateTextInput(input) {
  input.focus();
  if (input.select) input.select();
  api.openSystemKeyboard();
}

// 文件路径 / 目录输入域：直接打开 Windows 原生浏览对话框并回填
async function activatePathInput(input, kind) {
  try {
    const p = kind === 'dir' ? await api.openFolder() : await api.openFile();
    if (!p) return;
    input.value = p;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    setFocus(input);
  } catch (e) { toast(t('打开选择窗口失败：') + (e.message || t('未知错误'))); }
}

/* ---------- 按键配置（SteamOS 风格：左侧分类栏 + 右侧绑定行 + 命令选择器） ---------- */

const KEY_ACTION_META = [
  { id: 'up', name: t('向上'), group: t('导航'), ico: '↑' },
  { id: 'down', name: t('向下'), group: t('导航'), ico: '↓' },
  { id: 'left', name: t('向左'), group: t('导航'), ico: '←' },
  { id: 'right', name: t('向右'), group: t('导航'), ico: '→' },
  { id: 'confirm', name: t('选择 / 确认'), group: t('导航'), ico: '✓' },
  { id: 'cancel', name: t('取消 / 返回'), group: t('导航'), ico: '↩' },
  { id: 'favorite', name: t('收藏'), group: t('导航'), ico: '♥' },
  { id: 'media', name: t('下载素材'), group: t('导航'), ico: '⇩' },
  { id: 'prevTab', name: t('上一个标签'), group: t('导航'), ico: '◀' },
  { id: 'nextTab', name: t('下一个标签'), group: t('导航'), ico: '▶' },
  { id: 'settings', name: t('打开设置'), group: t('导航'), ico: '⚙' },
  { id: 'home', name: t('返回游戏库'), group: t('导航'), ico: '⌂' },
  { id: 'taskmgr', name: t('打开任务管理器'), group: t('快捷功能'), ico: '▣' },
  { id: 'showFrontend', name: t('呼出游戏前端'), group: t('快捷功能'), ico: '◎' }
];

const SM_ICONS = {
  frontend: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="4"/><path d="M8 12h8M12 8v8"/></svg>',
  emu: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="4"/><path d="M8 10v4M6 12h4M15.5 11h.01M17.5 13.5h.01"/></svg>'
};

let smSelectedKey = 'a';
let smPicker = null;   // { key, query, group }
let mapDraft = null;
let emuMapDraft = null;
let mapTab = null;     // null=未选择左侧操作集，'frontend' | 'emu'

function cloneBindings(src) {
  return Object.keys(src).reduce((o, k) => { o[k] = (src[k] || []).slice(); return o; }, {});
}

function mapBindings() { return mapDraft || bindings(); }
function activeMapDraft() { return mapTab === 'emu' ? emuMapDraft : mapDraft; }
function activeMapMeta() { return mapTab === 'emu' ? EMU_LIST_META : KEY_ACTION_META; }
function activeMapBindings() { return mapTab === 'emu' ? (emuMapDraft || emuBindings()) : mapBindings(); }
function setActiveMapDraft(b) { if (mapTab === 'emu') emuMapDraft = b; else mapDraft = b; }

function smModalOpen() { return !!(mapDraft && $('#sm-modal')); }
function smApplyHintLabels() {
  // 底部提示条固定使用前端功能按键（X 移除 / A 选择 / B 返回 / start 完成配置），
  // 切到「模拟器手柄」时不能去查 emuBindings；start/select 统一沿用控制器设置命名。
  const b = bindings();
  $$('.sm-hintbar kbd[data-pad]').forEach(el => {
    el.textContent = (b[el.dataset.pad] || []).map(id => smPadLabel(id)).join('+');
  });
}
function padKeyText(key) { return key === 'home' ? t('主页') : (padLabels()[key] || key); }
// 模拟器手柄设置中统一使用 select / start 命名，与 RetroArch 及设置页功能命名一致
function smPadLabel(key) {
  if (key === 'back') return 'select';
  if (key === 'start') return 'start';
  return padLabels()[key] || key;
}
function smComboLabel(ids) {
  return (ids || []).map(id => (mapTab === 'emu' ? smPadLabel(id) : (padLabels()[id] || id))).join(' + ');
}
function smRowKey(el) { return el ? (el.dataset.k || el.dataset.act || el.dataset.closeGame || '') : ''; }

// 按键 -> 唯一命令（组合键返回 null）
function smSingleAction(key) {
  const b = activeMapBindings();
  return activeMapMeta().find(m => {
    const c = b[m.id] || [];
    return c.length === 1 && c[0] === key;
  }) || null;
}

// 命令 -> 当前绑定的按键组合文字
function smActionKeys(action) {
  return smComboLabel(activeMapBindings()[action] || []) || t('未绑定');
}

function smSelectedOrDefaultKey() {
  if (!activeMapMeta().some(m => m.id === smSelectedKey)) {
    smSelectedKey = mapTab === 'frontend' ? 'confirm' : 'emuA';
  }
  return smSelectedKey;
}

function openKeyMapping() {
  mapDraft = cloneBindings(bindings());
  emuMapDraft = cloneBindings(emuBindings());
  mapTab = null;
  smSelectedKey = 'a';
  smPicker = null;
  openModal(t('控制器设置'), '<div id="sm-modal"></div>', true);
  const mb = $('#modal .modal-box');
  if (mb) mb.classList.add('map-modal');
  renderMapModal();
}

function renderKeyBindings() {
  if (!mapDraft || !$('#sm-modal')) return;
  renderMapModal();
}

function renderMapModal() {
  const root = $('#sm-modal');
  if (!root || !mapDraft) return;
  keyCapture = null;
  const prevFocus = focusEl && root.contains(focusEl) && focusEl.matches(FOCUS_SEL)
    ? (focusEl.classList.contains('sm-cmd') && focusEl.dataset.act ? 'fn:' + focusEl.dataset.act
      : focusEl.dataset.k ? 'k:' + focusEl.dataset.k
      : focusEl.dataset.fnAct ? 'fn:' + focusEl.dataset.fnAct
      : focusEl.dataset.gear ? 'gear:' + focusEl.dataset.gear
      : focusEl.dataset.mtab ? 'mtab:' + focusEl.dataset.mtab
      : focusEl.dataset.act ? 'act:' + focusEl.dataset.act
      : focusEl.id ? 'id:' + focusEl.id : null) : null;
  const title = $('#modal-title');
  if (title) title.textContent = t('控制器设置');

  const sideSets = [
    { id: 'frontend', name: t('前端功能'), ico: 'frontend' },
    { id: 'emu', name: t('模拟器手柄'), ico: 'emu' }
  ].map(s =>
    '<button type="button" class="sm-side-item sm-side-set' + (mapTab === s.id ? ' active' : '') + '" data-mtab="' + s.id + '">' +
      '<span class="sm-side-ico">' + SM_ICONS[s.ico] + '</span><span>' + escapeAttr(s.name) + '</span></button>'
  ).join('');

  root.innerHTML =
    '<div class="sm-shell">' +
      '<aside class="sm-side">' +
        '<div class="sm-side-title">' + escapeAttr(t('控制器设置')) + '</div>' +
        '<div class="sm-side-group">' + sideSets +
          '<div class="sm-side-divider"></div>' +
          '<button type="button" class="sm-side-item sm-side-reset" id="sm-reset">' +
            '<span class="sm-side-ico">↺</span><span>' + escapeAttr(t('恢复默认')) + '</span></button>' +
        '</div>' +
      '</aside>' +
      '<section class="sm-main" id="sm-main"></section>' +
    '</div>';

  if (smPicker) renderSmPicker();
  else renderSmBindings();

  restoreSmFocus(root, prevFocus);
  bindSmEvents(root);
}

function restoreSmFocus(root, prevFocus) {
  if (focusEl && !document.contains(focusEl)) clearFocus();
  let sel = null;
  if (prevFocus) {
    if (prevFocus.startsWith('k:')) sel = '.sm-cmd[data-k="' + prevFocus.slice(2) + '"]';
    else if (prevFocus.startsWith('fn:')) sel = '#sm-main .sm-cmd[data-act="' + prevFocus.slice(3) + '"]';
    else if (prevFocus.startsWith('gear:')) sel = '.sm-gear[data-gear="' + prevFocus.slice(5) + '"]';
    else if (prevFocus.startsWith('mtab:')) sel = '[data-mtab="' + prevFocus.slice(5) + '"]';
    else if (prevFocus.startsWith('act:')) sel = '.sm-cmd-opt[data-act="' + prevFocus.slice(4) + '"]';
    else if (prevFocus.startsWith('id:')) sel = '#' + prevFocus.slice(3);
  }
  const el = sel ? root.querySelector(sel) : null;
  if (el && (mapTab === null || !el.closest('.sm-side'))) { setFocus(el); return; }
  const first = mapTab === null
    ? root.querySelector('.sm-side-item[data-mtab]')
    : smPicker
      ? (root.querySelector('.sm-picker-tab') || root.querySelector('.sm-cmd-opt'))
      : ($('#sm-main .sm-cmd[data-act="' + smSelectedOrDefaultKey() + '"]')
        || $('#sm-main .sm-cmd[data-k="' + smSelectedOrDefaultKey() + '"]')
        || root.querySelector('.sm-cmd'));
  if (first) setFocus(first);
}

// SteamOS 右侧：前端功能与模拟器手柄均按「功能 → 按键」列出，点击功能行进入监听按键
function renderSmBindings() {
  const main = $('#sm-main');
  if (!main) return;
  const hintbar =
    '<footer class="sm-hintbar">' +
      '<span class="sm-hint"><kbd data-pad="favorite"></kbd>' + escapeAttr(t('移除命令')) + '</span>' +
      '<span class="sm-hint"><kbd data-pad="confirm"></kbd>' + escapeAttr(t('选择')) + '</span>' +
      '<span class="sm-hint"><kbd data-pad="cancel"></kbd>' + escapeAttr(t('返回')) + '</span>' +
      '<span class="sm-hint"><kbd data-pad="settings"></kbd>' + escapeAttr(t('完成配置')) + '</span>' +
    '</footer>';
  if (mapTab === null) {
    const emptyHintbar =
      '<footer class="sm-hintbar">' +
        '<span class="sm-hint"><kbd data-pad="confirm"></kbd>' + escapeAttr(t('选择操作集')) + '</span>' +
        '<span class="sm-hint"><kbd data-pad="cancel"></kbd>' + escapeAttr(t('关闭')) + '</span>' +
      '</footer>';
    main.innerHTML =
      '<header class="sm-main-head">' +
        '<div class="sm-main-titles"><h3>' + escapeAttr(t('控制器设置')) + '</h3>' +
        '<p>' + escapeAttr(t('请从左侧选择操作集')) + '</p></div>' +
      '</header>' +
      '<div class="sm-empty-state"><div class="sm-empty-ico">◎</div>' +
        '<p>' + escapeAttr(t('选择前端功能或模拟器手柄后配置按键')) + '</p></div>' +
      emptyHintbar;
    smApplyHintLabels();
    return;
  }
  const cur = smSelectedOrDefaultKey();
  let lastGroup = null;
  const rows = activeMapMeta().map(m => {
    const groupTitle = m.group !== lastGroup ? '<div class="sm-group-title">' + escapeAttr(m.group) + '</div>' : '';
    lastGroup = m.group;
    const sel = m.id === cur ? ' selected' : '';
    const tip = m.id === 'emuCloseGame' ? t('点击设置关闭游戏组合键') : t('点击设置按键');
    return groupTitle +
      '<div class="sm-bind-row sm-fn-row' + sel + '" data-row="' + m.id + '">' +
        '<button type="button" class="sm-cmd' + sel + '" data-act="' + m.id + '" title="' + escapeAttr(tip) + '">' +
          '<span>' + escapeAttr(m.name) + '</span>' +
        '</button>' +
        '<span class="sm-keys-val">' + escapeAttr(smActionKeys(m.id)) + '</span>' +
      '</div>';
  }).join('');
  main.innerHTML =
    '<header class="sm-main-head">' +
      '<div class="sm-main-titles"><h3>' + escapeAttr(mapTab === 'emu' ? t('模拟器手柄') : t('前端功能')) + '</h3>' +
      '<p>' + escapeAttr(t('设置功能对应的按键')) + '</p></div>' +
      '<div class="sm-head-actions">' +
        '<button type="button" class="btn primary" id="sm-apply">' + escapeAttr(t('完成配置')) + '</button>' +
      '</div>' +
    '</header>' +
    '<div class="sm-list">' + rows + '</div>' +
    hintbar;
  smApplyHintLabels();
}

// SteamOS 命令选择器：搜索 + 分组 + 命令列表
function renderSmPicker() {
  const main = $('#sm-main');
  if (!main || !smPicker) return;
  const key = smPicker.key;
  const query = (smPicker.query || '').trim().toLowerCase();
  const groups = mapTab === 'emu'
    ? [t('模拟器功能'), t('系统')]
    : [t('导航'), t('快捷功能')];
  const group = smPicker.group && groups.includes(smPicker.group) ? smPicker.group : t('全部');
  const tabs = [t('全部')].concat(groups).map(g =>
    '<button type="button" class="sm-picker-tab' + (group === g ? ' active' : '') + '" data-ptab="' + escapeAttr(g) + '">' + escapeAttr(g) + '</button>'
  ).join('');
  const cmds = activeMapMeta().filter(m => {
    if (group !== t('全部') && m.group !== group) return false;
    if (query && !m.name.toLowerCase().includes(query) && !m.group.toLowerCase().includes(query)) return false;
    return true;
  }).map(m =>
    '<button type="button" class="sm-cmd-opt' + (smSingleAction(key) && smSingleAction(key).id === m.id ? ' active' : '') + '" data-act="' + m.id + '">' +
      '<span class="sm-opt-ico">' + escapeAttr(m.ico || '◆') + '</span>' +
      '<span class="sm-opt-name">' + escapeAttr(m.name) + '</span>' +
      '<small>' + escapeAttr(smActionKeys(m.id)) + '</small>' +
    '</button>'
  ).join('');

  main.innerHTML =
    '<header class="sm-main-head sm-picker-head">' +
      '<div class="sm-main-titles"><h3>' + escapeAttr(t('选择命令')) + ' · <span>' + escapeAttr(smPadLabel(key)) + '</span></h3>' +
      '<p>' + escapeAttr(t('为 {key} 选择一个功能命令', { key: smPadLabel(key) })) + '</p></div>' +
      '<button type="button" class="btn" id="sm-picker-back">' + escapeAttr(t('返回')) + '</button>' +
    '</header>' +
    '<div class="sm-picker-search">' +
      '<input id="sm-search" type="search" value="' + escapeAttr(smPicker.query || '') + '" placeholder="' + escapeAttr(t('搜索命令')) + '" data-input="search">' +
      '<div class="sm-picker-tabs">' + tabs + '</div>' +
    '</div>' +
    '<div class="sm-picker-list" id="sm-picker-list">' + (cmds || '<div class="sm-empty">' + escapeAttr(t('没有匹配的命令')) + '</div>') +
      '<button type="button" class="sm-cmd-opt sm-remove-opt" data-act="__clear__">' +
        '<span class="sm-opt-ico">✕</span><span class="sm-opt-name">' + escapeAttr(t('移除命令')) + '</span>' +
        '<small>' + escapeAttr(t('清除当前按键绑定')) + '</small></button>' +
    '</div>' +
    '<footer class="sm-hintbar">' +
      '<span class="sm-hint"><kbd data-pad="confirm"></kbd>' + escapeAttr(t('选择')) + '</span>' +
      '<span class="sm-hint"><kbd data-pad="cancel"></kbd>' + escapeAttr(t('返回')) + '</span>' +
    '</footer>';
  smApplyHintLabels();
}

function renderSmPickerList() {
  const list = $('#sm-picker-list');
  if (!list || !smPicker) return;
  const key = smPicker.key;
  const query = (smPicker.query || '').trim().toLowerCase();
  const group = smPicker.group || t('全部');
  const cur = smSingleAction(key);
  const cmds = activeMapMeta().filter(m => {
    if (group !== t('全部') && m.group !== group) return false;
    if (query && !m.name.toLowerCase().includes(query) && !m.group.toLowerCase().includes(query)) return false;
    return true;
  }).map(m =>
    '<button type="button" class="sm-cmd-opt' + (cur && cur.id === m.id ? ' active' : '') + '" data-act="' + m.id + '">' +
      '<span class="sm-opt-ico">' + escapeAttr(m.ico || '◆') + '</span>' +
      '<span class="sm-opt-name">' + escapeAttr(m.name) + '</span>' +
      '<small>' + escapeAttr(smActionKeys(m.id)) + '</small>' +
    '</button>'
  ).join('');
  list.innerHTML = (cmds || '<div class="sm-empty">' + escapeAttr(t('没有匹配的命令')) + '</div>') +
    '<button type="button" class="sm-cmd-opt sm-remove-opt" data-act="__clear__">' +
      '<span class="sm-opt-ico">✕</span><span class="sm-opt-name">' + escapeAttr(t('移除命令')) + '</span>' +
      '<small>' + escapeAttr(t('清除当前按键绑定')) + '</small></button>';
}

function smSelectKey(key, rerender) {
  smSelectedKey = key;
  if (rerender) { renderSmBindings(); return; }
  $$('.sm-bind-row, .sm-cmd').forEach(el => el.classList.toggle('selected', el.dataset.row === key || smRowKey(el) === key));
}

function bindSmEvents(root) {
  const search = $('#sm-search');
  if (search) {
    search.oninput = () => { if (smPicker) { smPicker.query = search.value; renderSmPickerList(); } };
    search.onclick = (e) => { e.stopPropagation(); };
  }
  root.onclick = (e) => {
    const setEl = e.target.closest('[data-mtab]');
    if (setEl) {
      mapTab = setEl.dataset.mtab;
      smPicker = null;
      renderMapModal();
      const first = $('#sm-main .sm-cmd');
      if (first) setFocus(first);
      return;
    }
    if (e.target.closest('#sm-reset')) { resetKeyBindings(); return; }
    if (e.target.closest('#sm-apply')) { applyKeyMapping(); return; }
    if (e.target.closest('#sm-picker-back')) { smBack(); return; }
    const tabEl = e.target.closest('[data-ptab]');
    if (tabEl && smPicker) {
      smPicker.group = tabEl.dataset.ptab;
      renderMapModal();
      const first = $('#sm-main .sm-cmd-opt') || $('#sm-main .sm-picker-tab');
      if (first) setFocus(first);
      return;
    }
    const actEl = e.target.closest('.sm-cmd-opt[data-act]');
    if (actEl && smPicker) {
      if (actEl.dataset.act === '__clear__') smRemoveCommand();
      else assignPadKey(smPicker.key, actEl.dataset.act);
      return;
    }
    const fnEl = e.target.closest('.sm-cmd[data-act]');
    if (fnEl) {
      smSelectedKey = fnEl.dataset.act;
      openKeyCapture(fnEl.dataset.act, true, fnEl.dataset.act === 'emuCloseGame');
      return;
    }
    const kEl = e.target.closest('[data-k]');
    if (kEl) {
      smSelectedKey = kEl.dataset.k;
      smPicker = { key: smSelectedKey, query: '', group: t('全部') };
      renderMapModal();
      const first = $('#sm-main .sm-cmd-opt') || $('#sm-main #sm-picker-back');
      if (first) setFocus(first);
    }
  };
}

// 把物理按键绑定到命令：同一命令唯一，冲突按键的旧命令一并清除
function assignPadKey(key, action) {
  const b = cloneBindings(activeMapBindings());
  Object.keys(b).forEach(a => { if ((b[a] || []).includes(key)) b[a] = []; });
  b[action] = [key];
  setActiveMapDraft(b);
  smPicker = null;
  smSelectedKey = action;
  renderMapModal();
  const row = smFocusRowById(action);
  if (row) setFocus(row);
}

function smFocusRowById(id) {
  return $('#sm-main .sm-cmd[data-act="' + id + '"]')
    || $('#sm-main .sm-cmd[data-k="' + id + '"]');
}

function smRemoveCommand() {
  if (mapTab === null) return;
  const act = smSelectedOrDefaultKey();
  const meta = activeMapMeta().find(m => m.id === act);
  const b = cloneBindings(activeMapBindings());
  if ((b[act] || []).length) {
    b[act] = [];
    setActiveMapDraft(b);
    toast(act === 'emuCloseGame' ? t('已清除关闭游戏组合键') : t('已清除 {name} 的按键', { name: meta ? meta.name : act }));
  }
  smPicker = null;
  renderMapModal();
  const el = smFocusRowById(act);
  if (el) setFocus(el);
}

function smBack() {
  const root = $('#sm-modal');
  if (smPicker) {
    smPicker = null;
    renderMapModal();
    const el = smFocusRowById(smSelectedOrDefaultKey());
    if (el) setFocus(el);
    return;
  }
  // Start 跳到「完成配置」后按 B 回到功能列表，其他地方按 B 先回左侧菜单
  if (focusEl && focusEl.id === 'sm-apply') {
    const el = smFocusRowById(smSelectedOrDefaultKey()) || root.querySelector('.sm-cmd');
    if (el) setFocus(el);
    return;
  }
  if (focusEl && focusEl.closest && focusEl.closest('.sm-main')) {
    const active = root && (root.querySelector('[data-mtab="' + mapTab + '"]') || root.querySelector('.sm-side-item[data-mtab]'));
    if (active) setFocus(active);
    return;
  }
  closeModal();
}

function resetKeyBindings() {
  if (mapTab === null) {
    mapDraft = cloneBindings(DEFAULT_BINDINGS);
    emuMapDraft = cloneBindings(DEFAULT_EMU_BINDINGS);
  } else {
    setActiveMapDraft(cloneBindings(mapTab === 'emu' ? DEFAULT_EMU_BINDINGS : DEFAULT_BINDINGS));
  }
  smPicker = null;
  renderMapModal();
  const btn = $('#sm-reset');
  if (btn) setFocus(btn);
  toast(mapTab === null ? t('已恢复默认配置') : t('已恢复默认配置，点击「完成配置」套用'));
}

async function applyKeyMapping() {
  const kb = mapDraft ? cloneBindings(mapDraft) : null;
  const ekb = emuMapDraft ? cloneBindings(emuMapDraft) : null;
  mapDraft = null;
  emuMapDraft = null;
  mapTab = null;
  smPicker = null;
  if (kb) settings.keyBindings = kb;
  if (ekb) settings.emuBindings = ekb;
  closeModal();
  applyPadLabels();
  try {
    await api.saveSettings(settings);
    toast(t('手柄映射已套用'));
  } catch (e) {
    toast(t('按键保存失败：') + (e && e.message ? e.message : t('未知错误')));
  }
}

function openKeyCapture(action, inMap, isCombo) {
  const meta = action === 'emuCloseGame'
    ? { id: action, name: t('关闭游戏') }
    : activeMapMeta().find(m => m.id === action);
  if (!meta) return;
  keyCapture = { action, lastKey: '', holdStart: 0, confirmed: false };
  const src = inMap && activeMapDraft() ? activeMapDraft() : (mapTab === 'emu' ? emuBindings() : bindings());
  const cur = smComboLabel((src[action] || [])) || t('未绑定');
  const html =
    '<div class="sm-capture">' +
      '<p class="hint">' + escapeAttr(isCombo ? t('请按下关闭游戏的组合按键并保持 1 秒进行设置。') : t('请按下单独按键或组合按键并保持 1 秒进行设置。')) + '</p>' +
      '<div class="capture-box"><div class="capture-title" id="capture-title">' + escapeAttr(t('等待按键…')) + '</div>' +
      '<div class="capture-keys" id="capture-keys">—</div>' +
      '<div class="capture-bar"><div id="capture-progress"></div></div>' +
      '<div class="capture-status" id="capture-status">' + escapeAttr(t('保持 1 秒以确认')) + '</div>' +
      '<div class="capture-current" id="capture-current">' + escapeAttr(t('当前：')) + escapeAttr(cur) + '</div></div>' +
      '<div class="modal-actions"><button class="btn" id="cap-cancel">' + escapeAttr(t('取消')) + '</button>' +
      '<button class="btn primary" id="cap-ok" disabled>' + escapeAttr(t('确定')) + '</button></div>' +
    '</div>';
  if (inMap && activeMapDraft()) {
    const title = $('#modal-title');
    if (title) title.textContent = t('监听按键 · {name}', { name: meta.name });
    const content = $('#sm-modal');
    if (content) content.innerHTML = html;
    setFocus($('#cap-cancel'));
    $('#cap-cancel').onclick = () => { keyCapture = null; renderMapModal(); };
    $('#cap-ok').onclick = () => {
      if (!keyCapture || !keyCapture.confirmed) return;
      const ids = keyCapture.lastKey.split('+').filter(Boolean);
      const nb = cloneBindings(activeMapBindings());
      if (action === 'emuCloseGame') nb.emuCloseGame = ids;
      else {
        Object.keys(nb).forEach(a => {
          if (a !== action && a !== 'emuCloseGame' && (nb[a] || []).some(id => ids.includes(id))) nb[a] = [];
        });
        nb[action] = ids;
      }
      setActiveMapDraft(nb);
      keyCapture = null;
      renderMapModal();
    };
    return;
  }
  openModal(t('设置按键 · ') + meta.name, html);
  $('#cap-cancel').onclick = () => { keyCapture = null; closeModal(); };
  $('#cap-ok').onclick = async () => {
    if (!keyCapture || !keyCapture.confirmed) return;
    const ids = keyCapture.lastKey.split('+').filter(Boolean);
    settings.keyBindings = Object.assign({}, bindings());
    settings.keyBindings[action] = ids;
    keyCapture = null;
    closeModal();
    applyPadLabels();
    try {
      await api.saveSettings(settings);
      toast(t('按键已实时应用'));
    } catch (e) {
      toast(t('按键保存失败：') + (e && e.message ? e.message : t('未知错误')));
    }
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
  if (keys) keys.textContent = shownIds.length ? smComboLabel(shownIds) : '—';
  if (title) title.textContent = keyCapture.confirmed ? t('已锁定按键') : (pressedSet.size ? t('已检测到按键，请保持…') : t('请按下单独按键或组合按键'));
  if (status) status.textContent = keyCapture.confirmed ? t('已锁定，点击确定保存') : t('保持 1 秒以确认');
  if (prog) {
    const pct = keyCapture.confirmed ? 100 : (keyCapture.holdStart ? Math.min(100, (performance.now() - keyCapture.holdStart) / 1000 * 100) : 0);
    prog.style.width = pct + '%';
  }
  if (ok) ok.disabled = !keyCapture.confirmed;
}

function showCaptureConfirmed(ids) {
  const status = $('#capture-status');
  const prog = $('#capture-progress');
  const ok = $('#cap-ok');
  if (status) status.textContent = t('已锁定：') + smComboLabel(ids) + t('，点击确定保存');
  if (prog) prog.style.width = '100%';
  if (ok) ok.disabled = false;
}

/* ---------- 下拉选择 ---------- */

function openPicker(sel) {
  const label = sel.closest('label') ? sel.closest('label').childNodes[0].textContent.trim() : t('选项');
  const optionList = Array.from(sel.options);
  const curOpt = optionList.find(o => o.value === sel.value) || optionList[0];
  const opts = optionList.map(o =>
    '<button type="button" class="picker-opt' + (o.value === sel.value ? ' current' : '') + '" data-value="' + escapeAttr(o.value) + '">' + escapeAttr(o.textContent) + '</button>'
  ).join('');
  openModal(t('选择') + label,
    '<div class="picker-dropdown">' +
      '<div class="picker-combo"><span>' + escapeAttr(curOpt ? curOpt.textContent : '') + '</span>' +
      '<svg class="picker-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6l5 5 5-5"/></svg></div>' +
      '<div class="picker-list">' + opts + '</div>' +
    '</div>');
  const box = $('#modal .modal-box');
  if (box) box.classList.add('picker-modal');
  $$('.picker-opt').forEach(b => {
    b.onclick = () => {
      sel.value = b.dataset.value;
      closeModal();
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
  });
  const cur = $$('.picker-opt').find(b => b.dataset.value === sel.value);
  if (cur) setFocus(cur);
}

/* ---------- 通用确认 ---------- */

function confirmDialog(title, message, onYes, onNo) {
  openModal(title, '<p class="hint" style="font-size:13px">' + escapeAttr(message) + '</p>' +
    '<div class="modal-actions"><button class="btn" id="cf-no">取消</button><button class="btn danger" id="cf-yes">确定</button></div>');
  $('#cf-no').onclick = () => { closeModal(); if (onNo) onNo(); };
  $('#cf-yes').onclick = () => { closeModal(); onYes(); };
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
    title.textContent = (filter === 'recent' ? t('暂无最近游玩') : filter === 'favorites' ? t('暂无收藏游戏') : t('没有游戏'));
    meta.innerHTML = '';
    desc.innerHTML = emptyLibraryHint(false);
    return;
  }

  const bg = 'media://' + g.id + '/background?t=' + (g.mediaVersion || 0);
  const dBg = $('#detail-bg');
  if (dBg) dBg.style.backgroundImage = 'url("' + bg + '")';
  logo.onerror = () => { logo.style.display = 'none'; };
  logo.src = mediaUrl(g, 'logo');
  logo.style.display = '';
  title.textContent = g.name || t('未命名游戏');
  meta.innerHTML = [
    '<span class="meta">' + (g.platform || 'PC') + '</span>',
    '<span class="meta">' + t('已游玩') + ' ' + fmtMinutes(g.playtimeMinutes) + '</span>',
    g.lastPlayed ? '<span class="meta">' + t('最近') + ' ' + new Date(g.lastPlayed).toLocaleDateString(localeTag()) + '</span>' : '',
    g.favorite ? '<span class="meta">' + t('收藏') + '</span>' : ''
  ].join('');
  desc.textContent = g.description || t('在详情页可编辑游戏信息，或从 Steam / SteamGridDB / IGDB 下载封面、背景与图标。');
}

function updateCardSelection() {
  $$('#grid .game-card').forEach((c, i) => c.classList.toggle('selected', i === selected));
}

// 空库/空筛选时的准确提示：区分「库里没游戏」与「库里有游戏但没有游玩/收藏记录」
// 全部游戏页 X=排序、Y=搜索，添加游戏走右上角「＋」导入入口（手动添加 / 批量导入）
function emptyLibraryHint(forHero) {
  const favKey = '<b data-pad-action="favorite">' + escapeAttr(padComboLabel('favorite')) + '</b>';
  const addTip = t('点击右上角「＋」导入游戏，支持手动添加或批量导入，{action}', {
    action: forHero ? t('添加你的第一款游戏。') : t('开始添加。')
  });
  const hasGames = games.length > 0;
  if (filter === 'recent') {
    if (hasGames) return t('还没有游玩记录，启动任意游戏后会出现在这里。');
    return t('游戏库中还没有游戏，请先在全部游戏页面添加游戏并游玩。');
  }
  if (filter === 'favorites') {
    if (hasGames) return t('还没有收藏的游戏，在游戏详情按') + ' ' + favKey + ' ' + t('收藏后会出现在这里。');
    return t('游戏库中还没有游戏，请先在全部游戏页面添加游戏并收藏。');
  }
  return forHero ? addTip : t('这里还没有游戏，') + addTip;
}

function recentAgo(ts) {
  if (!ts) return '';
  const d = Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  if (d === 0) return t('今天');
  if (d === 1) return t('昨天');
  return t('{n} 天前', { n: d });
}

// 相对游玩时长占比：该游戏累计游玩时长 ÷ 所有最近游玩游戏总游玩时长 × 100%
function recentPct(g, totalPlay) {
  if (!totalPlay || totalPlay <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((g.playtimeMinutes || 0) / totalPlay) * 100)));
}

function makeCoverNodes(g) {
  const coverWrap = document.createElement('div');
  coverWrap.className = 'cover-wrap';
  const img = document.createElement('img');
  img.className = 'cover';
  img.src = mediaUrl(g, 'cover');
  const ph = document.createElement('div');
  ph.className = 'cover-ph';
  ph.textContent = (g.name || '?').slice(0, 1).toUpperCase();
  ph.style.display = 'none';
  img.onerror = () => { img.remove(); ph.style.display = 'flex'; };
  // 左上角圆形对勾：仅当前焦点落在卡片上时显示（参考 Switch 封面焦点样式）
  const focusCheck = document.createElement('span');
  focusCheck.className = 'card-focus-check';
  focusCheck.setAttribute('aria-hidden', 'true');
  focusCheck.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5.5 12.5l4.2 4.2L18.8 7.5"/></svg>';
  coverWrap.appendChild(img);
  coverWrap.appendChild(ph);
  coverWrap.appendChild(focusCheck);
  return coverWrap;
}

// 右上角圆形粉紫爱心：收藏标志（游戏库 / 最近游玩 / 游戏收藏统一显示）
function appendFavHeart(coverWrap, g) {
  if (!coverWrap || !g || !g.favorite) return;
  const heart = document.createElement('span');
  heart.className = 'fav-star';
  heart.title = t('已收藏');
  heart.setAttribute('aria-hidden', 'true');
  heart.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 20.6s-7.4-4.7-9.5-9.1C.7 8 2.6 4.4 6.1 4.05c2.05-.2 3.75.85 4.65 2.2h.5c.9-1.35 2.6-2.4 4.65-2.2 3.5.35 5.4 3.95 3.6 7.45-2.1 4.4-9.5 9.1-9.5 9.1z"/></svg>';
  coverWrap.appendChild(heart);
}

function renderRecentMode(grid, list) {
  const shown = list.slice(0, 5); // 1 张大卡 + 4 行列表，固定两列不产生横向滚动
  const totalPlay = shown.reduce((sum, g) => sum + (g.playtimeMinutes || 0), 0) || 1;
  shown.forEach((g, i) => {
    const card = document.createElement('div');
    card.className = 'game-card ' + (i === selected ? 'recent-hero selected' : 'recent-row');
    const coverWrap = makeCoverNodes(g);
    appendFavHeart(coverWrap, g);
    card.appendChild(coverWrap);
    if (i === selected) {
      const pct = recentPct(g, totalPlay);
      const shade = document.createElement('div');
      shade.className = 'recent-hero-shade';
      const body = document.createElement('div');
      body.className = 'recent-hero-body';
      body.innerHTML =
        '<div class=recent-hero-left>' +
          '<div class=recent-hero-title>' + escapeAttr(g.name || t('未命名')) + '</div>' +
          '<button class=recent-play-btn type=button data-i18n=继续游玩>继续游玩</button>' +
        '</div>' +
        '<div class=recent-hero-stat>' +
          '<div class=lbl data-i18n=上次游玩>上次游玩</div>' +
          '<div class=big>' + escapeAttr(fmtMinutes(g.playtimeMinutes)) + '</div>' +
          '<div class=recent-progress><i style="width:' + pct + '%"></i></div>' +
          '<div class=recent-foot><span>' + escapeAttr(t('已游玩') + ' ' + fmtMinutes(g.playtimeMinutes)) + '</span><span>' + pct + '%</span></div>' +
        '</div>';
      card.appendChild(shade);
      card.appendChild(body);
      const playBtn = body.querySelector('.recent-play-btn');
      playBtn.onclick = (e) => { e.stopPropagation(); launchGame(g); };
      card.onclick = () => { setSelected(i, false); setFocus(card); launchGame(g); };
    } else {
      const pct = recentPct(g, totalPlay);
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = g.name || t('未命名');
      const meta = document.createElement('div');
      meta.className = 'recent-row-meta';
      meta.textContent = t('上次游玩：') + recentAgo(g.lastPlayed);
      const bar = document.createElement('div');
      bar.className = 'recent-row-bar recent-progress';
      bar.innerHTML = '<i style="width:' + pct + '%"></i>';
      const pctEl = document.createElement('div');
      pctEl.className = 'recent-row-pct';
      pctEl.textContent = pct + '%';
      card.appendChild(name);
      card.appendChild(meta);
      card.appendChild(bar);
      card.appendChild(pctEl);
      card.onclick = () => { setSelected(i, false); renderGrid(); const hero = document.querySelector('#grid .recent-hero'); if (hero) setFocus(hero); };
    }
    grid.appendChild(card);
  });
}

function renderGrid() {
  const grid = document.querySelector('#grid');
  const list = visibleGames();
  const hadCardFocus = !!(focusEl && focusEl.classList.contains('game-card'));
  grid.innerHTML = '';
  grid.classList.toggle('empty-state', !list.length);
  grid.classList.toggle('recent-mode', filter === 'recent' && !!list.length);
  grid.classList.toggle('favorites-mode', filter === 'favorites' && !!list.length);
  if (filter === 'recent') selected = Math.min(selected, 4);
  if (selected >= list.length) selected = Math.max(0, list.length - 1);

  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = localSearchActive(currentView + ':' + filter)
      ? t('没有匹配的游戏。')
      : (currentView === 'home' && homeCategory !== 'all' && games.length)
        ? t('当前分类暂无符合条件的游戏。')
        : emptyLibraryHint(true);
    grid.appendChild(empty);
    renderHero();
    return;
  }

  if (filter === 'recent') { renderRecentMode(grid, list); }
  else {
    list.forEach((g, i) => {
      const card = document.createElement('div');
      card.className = 'game-card' + (i === selected ? ' selected' : '');
      card.appendChild(makeCoverNodes(g));
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = g.name || t('未命名');
      card.appendChild(name);
      appendFavHeart(card.querySelector('.cover-wrap'), g);
      card.onclick = () => { setSelected(i, false); setFocus(card); openDetail(g); };
      grid.appendChild(card);
    });
  }

  const active = grid.children[selected];
  if (grid.classList.contains('recent-mode')) {
    grid.scrollLeft = 0;
  } else if (active && active.scrollIntoView) {
    active.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  if (hadCardFocus && active) { clearFocus(); setFocus(active); }
  renderHero();
}

function setSelected(i, rerender = true) {
  const list = visibleGames();
  if (!list.length) return;
  selected = (i + list.length) % list.length;
  if (filter === 'recent') selected = Math.min(selected, 4, list.length - 1);
  if (rerender) renderGrid();
  else { updateCardSelection(); renderHero(); }
}

function render() {
  const titles = { all: t('我的游戏库'), recent: t('最近游玩'), favorites: t('游戏收藏') };
  $('#lib-title').textContent = titles[filter] || t('我的游戏库');
  updateToolbarVisibility();
  const hero = document.querySelector('#hero');
  if (hero) {
    hero.classList.toggle('recent-mode', filter === 'recent');
    hero.classList.add('no-cats');
  }
  const cats = document.querySelector('.nx-cats');
  if (cats) {
    cats.classList.remove('fav-cats');
    cats.innerHTML = '';
  }
  renderGrid();
}

function switchView(view) {
  if (lightboxOpen()) closeShotLightbox();
  const changed = currentView !== view;
  currentView = view;
  // 本地搜索结果只属于发起页面，切换视图立即失效
  localSearchQuery = '';
  localSearchIds = null;
  localSearchScope = '';
  updateToolbarVisibility();
  if (view !== 'settings') netSpeedStop();
  $('#view-home').classList.toggle('hidden', view === 'settings' || view === 'detail' || view === 'store' || view === 'study' || view === 'apps');
  $('#app').classList.toggle('detail-mode', view === 'detail');
  $('#app').classList.toggle('settings-mode', view === 'settings');
  $('#view-detail').classList.toggle('hidden', view !== 'detail');
  $('#view-settings').classList.toggle('hidden', view !== 'settings');
  $('#view-store').classList.toggle('hidden', view !== 'store');
  $('#view-study').classList.toggle('hidden', view !== 'study');
  $('#view-apps').classList.toggle('hidden', view !== 'apps');
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view || (view === 'detail' && b.dataset.view === 'home')));

  if (view === 'home' || view === 'recent' || view === 'favorites') {
    filter = view === 'home' ? 'all' : view;
    selected = 0;
    render();
  }
  if (view === 'settings') {
    renderSettings();
    const activeTab = document.querySelector('.set-tab.active');
    $$('#bottombar .nx-sub-item').forEach(b => b.classList.toggle('active', !!activeTab && b.dataset.jumpTab === activeTab.dataset.tab));
    if (changed && activeTab) switchSettingsTab(activeTab.dataset.tab);
  }
  if (view === 'store') renderStore();
  if (view === 'study') ensureStudyBrowser();
  if (view === 'apps') loadApps();
  updateGpHint();
  // 切换页面不中断任何后台下载；确保跨页面进度浮层与轮询始终在跑
  globalDlStart();
  if (changed && !overlayOpen()) { clearFocus(); setFocus(defaultFocus()); }
}

// 需读取系统数据的设置页：先显示转圈遮罩，所有读取完成后再展示内容
function setSettingsLoading(on) {
  settingsLoading = !!on;
  const sc = $('#view-settings .settings-content');
  const overlay = $('#set-loading');
  if (sc) sc.classList.toggle('is-loading', !!on);
  if (overlay) overlay.classList.toggle('hidden', !on);
}

function switchSettingsTab(name, enterContent = false) {
  const tab = document.querySelector('.set-tab[data-tab="' + name + '"]');
  const panel = document.querySelector('.set-panel[data-panel="' + name + '"]');
  if (!tab || !panel) return;
  $$('.set-tab').forEach(t => t.classList.toggle('active', t === tab));
  $$('#bottombar .nx-sub-item').forEach(b => b.classList.toggle('active', b.dataset.jumpTab === name));
  $$('.set-panel').forEach(p => p.classList.toggle('hidden', p !== panel));
  const sc = $('#view-settings .settings-content');
  if (sc) {
    sc.classList.toggle('no-scroll', name === 'network' || name === 'cores');
    sc.scrollTop = 0;
    sc.scrollLeft = 0;
  }
  const tasks = [];
  if (name === 'about') tasks.push(renderAboutPanel);
  if (name === 'cores') tasks.push(loadCoresPanel);
  if (name === 'data') { syncStoreSourceInput(); tasks.push(loadDownloadPanel, loadPcStatus); }
  if (name === 'display') tasks.push(refreshDisplayInfo);
  if (name === 'audio') tasks.push(refreshAudioInfo);
  if (name === 'controller') renderKeyBindings();
  if (name === 'network') {
    tasks.push(refreshNetworkInfo, scanNetworks);
  }
  netSpeedStop();
  if (name === 'storage') tasks.push(refreshStorageInfo);
  if (name === 'power') tasks.push(refreshPowerPanel);

  const seq = ++settingsLoadSeq;
  if (tasks.length) {
    setSettingsLoading(true);
    setFocus(tab); // 加载期间焦点留在当前分类，避免停留在隐藏内容或旧分类上
    // 20s 兜底：避免单个系统读取异常挂起导致永久转圈
    Promise.race([
      Promise.all(tasks.map(fn => Promise.resolve().then(() => fn()).catch(() => {}))),
      new Promise(res => setTimeout(res, 20000))
    ]).then(() => {
      if (seq !== settingsLoadSeq) return;
      setSettingsLoading(false);
      if (name === 'network' && currentView === 'settings') netSpeedStart();
      if (enterContent && currentView === 'settings') {
        const first = settingsContentFocusables()[0];
        if (first) setFocus(first);
        else setFocus(tab);
      }
    });
  } else {
    setSettingsLoading(false);
    if (!enterContent) setFocus(tab);
  }
}

/* ---------- 截图放大预览 ---------- */
function renderLightboxShot() {
  const img = $('#shot-lightbox-img');
  if (!img || !lightboxShots[lightboxIndex]) { closeShotLightbox(); return; }
  img.src = lightboxShots[lightboxIndex];
  renderLightboxCount();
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
    const add = (k, v, wide) => { if (v) facts.push({ k, v, wide }); };
    if (g.releaseDate) add(t('发行日期'), g.releaseDate);
    if (g.rating) add(g.ratingSource || t('评分'), g.rating + ' / 100');
    if (g.ageRating) add(t('分级'), g.ageRating);
    if (g.developers && g.developers.length) add(t('开发商'), g.developers.join('、'));
    if (g.publishers && g.publishers.length) add(t('发行商'), g.publishers.join('、'));
    if (g.modes && g.modes.length) add(t('模式'), g.modes.join(' / '));
    if (g.criticScore) add(t('媒体评分'), g.criticScore + ' / 100');
    // 类型数据通常较长，放在最后并跨两列拉长对齐
    if (g.genres && g.genres.length) add(t('类型'), g.genres.join(' / '), true);
    box.innerHTML = facts.map(f =>
      '<div class="detail-fact' + (f.wide ? ' wide' : '') + '"><div class="fk">' + escapeAttr(f.k) +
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
      img.alt = t('截图 ') + i;
      img.title = t('点击或按确认键放大查看截图');
      img.onerror = () => { img.remove(); };
      img.onclick = () => openShotLightbox(urls, i - 1);
      shots.appendChild(img);
    }
  }
}

function openDetail(g) {
  if (!g) return;
  // 记录进入详情前的页面与选中位置，供 B 键原路返回
  if (currentView !== 'detail') {
    detailReturnView = currentView;
    detailReturnSelected = selected;
  }
  currentGame = g;
  const dBg = $('#detail-bg');
  if (dBg) dBg.style.backgroundImage = 'url("media://' + g.id + '/background?t=' + (g.mediaVersion || 0) + '")';
  renderDetailFacts(g);
  const desc = $('#detail-desc');
  if (g.descriptionZh) {
    desc.textContent = g.descriptionZh;
    desc.classList.remove('empty');
  } else {
    desc.textContent = t('尚无简介，点击「下载素材」可自动获取并按所选语言翻译。');
    desc.classList.add('empty');
  }
  desc.scrollTop = 0;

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

  $('#detail-name').textContent = g.name || t('未命名游戏');
  $('#detail-meta').innerHTML = [
    '<span class="meta">' + (g.platform || 'PC') + '</span>',
    '<span class="meta">' + t('启动') + ' ' + (g.launchCount || 0) + ' ' + t('次') + '</span>',
    '<span class="meta">' + t('累计') + ' ' + fmtMinutes(g.playtimeMinutes) + '</span>',
    '<span class="meta">' + t('最近') + ' ' + (g.lastPlayed ? new Date(g.lastPlayed).toLocaleDateString(localeTag()) : t('从未')) + '</span>'
  ].join('');
  const favBtn = $('#detail-fav');
  if (favBtn) {
    favBtn.classList.toggle('is-fav', !!g.favorite);
    favBtn.title = g.favorite ? t('取消收藏') : t('收藏');
  }
  switchView('detail');
}

function openConfig() {
  if (!currentGame) return;
  const g = currentGame;
  openModal(t('启动配置 - ') + (g.name || t('未命名游戏')), `
    <div class="form-grid">
      <label>显示名称<input id="f-name" type="text" data-input="text" value="${escapeAttr(g.name || '')}"></label>
      <label>启动程序<span class="input-row"><input id="f-exe" type="text" data-input="file" value="${escapeAttr(g.exePath || '')}"><button id="f-exe-native" class="mini-btn">浏览</button></span></label>
      <label>启动参数<input id="f-args" type="text" data-input="text" value="${escapeAttr(g.args || '')}" placeholder="例如 -windowed -nohlt"></label>
      <label>工作目录<span class="input-row"><input id="f-cwd" type="text" data-input="dir" value="${escapeAttr(g.cwd || '')}" placeholder="留空则使用程序所在目录"><button id="f-cwd-native" class="mini-btn">浏览</button></span></label>
      <label>Steam AppID<input id="f-appid" type="text" data-input="text" value="${escapeAttr(g.appId || '')}" placeholder="用于 Steam 素材与所选语言简介获取"></label>
    </div>
    <p class="hint">修改后点击「保存修改」，窗口会自动关闭。</p>
    <div class="modal-actions"><button class="btn primary" id="f-save">保存修改</button></div>
  `);

  $('#f-exe-native').onclick = () => activatePathInput($('#f-exe'), 'file');
  $('#f-cwd-native').onclick = () => activatePathInput($('#f-cwd'), 'dir');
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
    toast(t('启动配置已保存'));
  };
}

async function toggleFavorite() {
  const list = visibleGames();
  const g = list[selected];
  if (!g) return;
  g.favorite = !g.favorite;
  await api.saveGames(games);
  render();
  toast(g.favorite ? t('已加入收藏') : t('已取消收藏'));
}

// 游戏启动中状态：点击开始游戏即转圈并常驻提示，直到主进程确认游戏真正启动（game:started）
let launchingGame = false;
function setLaunchingUI(on) {
  document.body.classList.toggle('game-launching', !!on);
  const btn = $('#detail-play');
  if (btn) btn.disabled = !!on;
  document.querySelectorAll('.recent-play-btn').forEach(el => { el.disabled = !!on; });
}
function clearLaunchingUI() {
  launchingGame = false;
  setLaunchingUI(false);
  hideToast();
}

async function launchGame(g) {
  if (!g || launchingGame) return;
  launchingGame = true;
  setLaunchingUI(true);
  toast(t('正在启动游戏，请稍后'), true);
  try {
    const r = await api.launchGame(g);
    if (!r.ok) {
      clearLaunchingUI();
      toast(r.error || t('启动失败'));
      return;
    }
    // 此时不隐藏前端：等主进程 game:started（游戏真正启动）后再 showDesktop()
  } catch (e) {
    clearLaunchingUI();
    toast(t('启动失败：') + (e && e.message ? e.message : t('未知错误')));
  }
}

const DOWNLOAD_LANG_LABELS = { 'zh-CN': t('简体中文'), 'en': 'English', 'ja': t('日本語'), 'zh-TW': t('繁體中文') };
function downloadLang() {
  return DOWNLOAD_LANG_LABELS[settings.language] ? settings.language : 'zh-CN';
}
function downloadLangLabel() {
  return DOWNLOAD_LANG_LABELS[downloadLang()];
}

// 资料下载串行执行，避免详情页按钮与批量导入并发时互相覆盖同一份 games.json
let mediaDownloadChain = Promise.resolve();
let libraryRefreshTimer = null;
function queueMediaDownload(fn) {
  const next = mediaDownloadChain.then(fn, fn);
  mediaDownloadChain = next.catch(() => {});
  return next;
}

// 只更新指定游戏的资料：当前游戏名优先搜索，找不到才改用英文名，全部资料翻译为所选语言后保存
async function _downloadMediaFor(g, source, opts = {}) {
  if (!g) return { okCount: 0, descOk: false, detailsOk: false };
  // 在游戏库中按 id 定位唯一对象，确保只改动当前这一款游戏
  const target = games.find(x => x.id === g.id) || g;
  const lang = downloadLang();
  const langLabel = DOWNLOAD_LANG_LABELS[lang];
  const holdToast = !!opts.holdToast;
  const fail = msg => {
    if (!holdToast) toast(msg);
    return { okCount: 0, descOk: false, detailsOk: false, error: msg };
  };
  let b;
  try {
    b = await api.downloadBundle(target, settings, lang, { source, rename: !!opts.rename });
  } catch (e) {
    return fail(t('下载资料失败：') + (e.message || t('未知错误')));
  }
  if (!b || b.error) {
    return fail(t('下载资料失败：') + ((b && b.error) || t('未知错误')));
  }
  if (b.triedEnglish && !holdToast) toast(t('已按英文名「') + b.englishName + t('」找到资料'));

  if (b.description) {
    target.descriptionZh = b.description;
    target.descriptionSource = b.descriptionSource || '';
  }
  if (b.releaseDate) target.releaseDate = b.releaseDate;
  if (b.developers && b.developers.length) target.developers = b.developers;
  if (b.publishers && b.publishers.length) target.publishers = b.publishers;
  if (b.genres && b.genres.length) target.genres = b.genres;
  if (b.modes && b.modes.length) target.modes = b.modes;
  if (b.ageRating) target.ageRating = b.ageRating;
  if (b.rating) { target.rating = b.rating; target.ratingSource = b.ratingSource || ''; }
  if (b.criticScore) target.criticScore = b.criticScore;
  if (b.links && b.links.length) target.links = b.links;
  if (b.shots) target.shots = b.shots;

  // 入库流程需要把名称译为所选语言；详情页按钮只更新资料，保留用户设置的显示名称
  let nameChanged = false;
  if (opts.rename && b.localizedName && b.localizedName !== target.name) {
    target.name = b.localizedName;
    nameChanged = true;
  }

  const okCount = b.okCount || 0;
  const descOk = !!b.descOk;
  const detailsOk = !!b.detailsOk;
  const anyOk = !!(okCount || descOk || detailsOk);
  if (anyOk) target.mediaVersion = (target.mediaVersion || 0) + 1;
  if (anyOk || nameChanged) {
    await api.saveGames(games);
    // 仅当仍停留在同一款游戏的详情页时刷新，避免误刷其他游戏
    if (currentGame && currentGame.id === target.id && currentView === 'detail') openDetail(target);
  }
  render();
  if (!holdToast) {
    if (anyOk) toast(t('已更新「') + (target.name || t('当前游戏')) + '」' + okCount + t(' 项素材') +
      (descOk ? t('，简介已更新') : '') + (detailsOk ? t('，资料已更新') : '') + '（' + langLabel + '）');
    else toast(t('没有找到「') + (target.name || t('当前游戏')) + t('」的资料，请检查名称或网络'));
  }
  return { okCount, descOk, detailsOk, name: target.name, langLabel };
}

// 带按钮加载态与常驻提示的包装：下载期间气泡一直显示「正在更新游戏介绍……」，完毕后再显示结果
async function downloadMediaFor(g, source, btn) {
  // 未传 btn 时默认操作详情页下载按钮；传 null 表示无按钮（首页快捷键），不碰详情页按钮
  const button = btn === undefined ? $('#detail-download') : btn;
  setBtnLoading(button, true);
  toast(t('正在更新游戏介绍……'), true);
  let r;
  try {
    r = await queueMediaDownload(() => _downloadMediaFor(g, source, { rename: false, holdToast: true }));
  } catch (e) {
    r = { error: t('下载资料失败：') + (e.message || t('未知错误')) };
  } finally {
    setBtnLoading(button, false);
    hideToast();
  }
  const name = (r && r.name) || (g && g.name) || t('当前游戏');
  if (r && r.error) toast(r.error);
  else if (r && (r.okCount || r.descOk || r.detailsOk)) {
    toast(t('已更新「') + name + '」' + (r.okCount || 0) + t(' 项素材') +
      (r.descOk ? t('，简介已更新') : '') + (r.detailsOk ? t('，资料已更新') : '') +
      '（' + (r.langLabel || DOWNLOAD_LANG_LABELS[downloadLang()]) + '）');
  } else toast(t('没有找到「') + name + t('」的资料，请检查名称或网络'));
  return r;
}

// 批量下载资料（供导入流程使用）：英文名称/简介按所选语言翻译后再存储
async function downloadMediaSilent(g, onStep) {
  if (onStep) onStep(t('下载资料并翻译为') + downloadLangLabel() + '…');
  return await queueMediaDownload(() => _downloadMediaFor(g, 'all', { rename: true }));
}

/* ---------- 我的应用（本机 EXE） ---------- */
let appItems = [];

async function loadApps() {
  try {
    const r = await api.appsList();
    appItems = (r && r.apps) || [];
  } catch (e) { appItems = []; }
  renderApps();
}

function renderApps() {
  const grid = $('#apps-grid');
  if (!grid) return;
  const shown = localSearchActive('apps') ? appItems.filter(a => localSearchIds.has(a.id)) : appItems;
  grid.classList.toggle('empty-state', !shown.length);
  if (!shown.length) {
    const importKey = '<b data-pad-action="favorite">' + escapeAttr(padComboLabel('favorite')) + '</b>';
    grid.innerHTML = '<div class="apps-empty">' + (localSearchActive('apps')
      ? t('没有匹配的应用。')
      : t('还没有应用，按 {importKey} 导入应用。', { importKey })) + '</div>';
    updateAppsTitle(null);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const a of shown) {
    const card = document.createElement('div');
    card.className = 'app-card';
    card.dataset.appId = a.id;
    card.title = a.name || t('未命名应用');
    const hit = APP_FALLBACK_ICONS.find(([re]) => re.test(a.name || ''));
    const fallback = hit ? '<img src="assets/nx-icons/nav/' + hit[1] + '" alt="">' :
      '<svg class="app-ph-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
    card.innerHTML = '<div class="app-icon">' + (a.iconUrl ? '<img src="' + escapeAttr(a.iconUrl) + '" alt="">' : fallback) + '</div>' +
      '<div class="app-name">' + escapeAttr(a.name || t('未命名应用')) + '</div>';
    frag.appendChild(card);
  }
  grid.replaceChildren(frag);
  updateAppsTitle(focusEl && focusEl.classList.contains('app-card') && grid.contains(focusEl) ? focusEl : null);
}

async function startApp(id) {
  const item = appItems.find(a => a.id === id);
  if (!item) return;
  try {
    const r = await api.appsLaunch(id);
    if (!r || !r.ok) { toast((r && r.error) || t('启动失败')); return; }
    toast(t('正在启动 ') + (item.name || t('应用')) + (item.args ? '（' + item.args + '）' : ''));
  } catch (e) { toast(t('启动失败：') + e.message); }
}

async function importApps() {
  try {
    const r = await api.appsImport();
    if (!r || r.canceled) return;
    if (!r.ok) { toast(r.error || t('导入失败')); return; }
    appItems = r.apps || [];
    renderApps();
    toast(r.added ? (t('已导入 ') + r.added + t(' 个应用') + (r.skipped ? t('，跳过 ') + r.skipped + t(' 个重复项') : '')) : t('没有新增应用（已存在或文件无效）'));
  } catch (e) { toast(t('导入失败：') + e.message); }
}

// Y 键删除应用：先弹出确认提示，确认后仅从列表移除，不删除本地程序文件
function deleteFocusedApp() {
  if (overlayOpen()) return;
  const card = focusEl && focusEl.classList.contains('app-card') ? focusEl : $('#apps-grid .app-card');
  if (!card) { toast(t('还没有应用')); return; }
  const item = appItems.find(a => a.id === card.dataset.appId);
  if (!item) return;
  if (item.builtin) { toast(t('内置应用不可删除')); return; }
  confirmDialog(t('移除应用'), t('仅从「我的应用」列表中移除「') + (item.name || t('未命名应用')) + t('」，不会删除本地程序文件。是否继续？'), async () => {
    try {
      const r = await api.appsRemove(item.id);
      if (r && r.ok) {
        appItems = r.apps || [];
        renderApps();
        const next = $('#apps-grid .app-card');
        if (next) setFocus(next);
        else { clearFocus(); updateAppsTitle(null); }
        toast(t('已移除应用'));
      } else toast((r && r.error) || t('移除失败'));
    } catch (e) { toast(t('移除失败') + '：' + e.message); }
  });
}

/* ---------- 在线游戏商店 ---------- */

// 商店卡片状态角标：磨砂玻璃胶囊 + 线性图标 + 文案（已下载 / 已入库）
function appendStoreHaveMarks(card, it) {
  if (it.have || it.installed) {
    const dl = document.createElement('span');
    dl.className = 'store-have downloaded';
    dl.title = t('已下载，未入库（点击入库）');
    dl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v10"/><path d="M8 10.5l4 4 4-4"/><path d="M5 18h14"/></svg><span>' +
      escapeAttr(t('已下载')) + '</span>';
    card.appendChild(dl);
  }
  if (it.inLibrary) {
    const lib = document.createElement('span');
    lib.className = 'store-have in-library';
    lib.title = t('已下载并入库');
    lib.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 12.5l4.2 4.2L18.8 7.5"/></svg><span>' +
      escapeAttr(t('已入库')) + '</span>';
    card.appendChild(lib);
  }
}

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
  // 分批代理下载，提高并发以加快整页封面加载，同时避免掌机网络超时
  for (let i = 0; i < urls.length; i += 10) {
    await Promise.all(urls.slice(i, i + 10).map(async url => {
      try {
        const r = await api.storeCover(url);
        // 成功才写缓存；失败（网络抖动/临时 404）不缓存，下次进入列表还能重试
        if (r && r.ok && r.url) storeUI.coverCache[url] = r.url;
      } catch (e) { /* ignore */ }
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
    text = t('正在建立索引：') + (r.progress || t('请稍候…'));
  } else if (r.langSync) {
    text = r.progress || t('正在按所选语言更新商店标题…');
  } else if (r.error) {
    text = t('索引更新失败：') + r.error + t('（点「更新游戏库」重试）');
  } else if (r.count > 0) {
    const when = r.builtAt ? new Date(r.builtAt * 1000).toLocaleDateString(localeTag()) : '';
    text = when ? (when + t('更新')) : t('在线库已就绪');
  } else {
    text = t('在线库为空 · 请在设置→数据管理→游戏商店数据管理填入源站地址后更新游戏库');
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
}

function renderStorePager() {
  const nav = $('#store-pager'), totalEl = $('#store-total');
  if (!nav) return;
  const { page, pages, total } = storeUI;
  if (totalEl) totalEl.textContent = total ? ('第 ' + page + ' / ' + pages + t(' 页 · 共 ') + total + ' 款') : '';
  if (pages <= 1) { nav.innerHTML = ''; nav.classList.remove('show'); return; }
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
    '<button class="pg-btn" data-pg="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页 ›</button>';
}

// 商店翻页/加载转圈：与设置页读取遮罩同款，仅在对应列表加载期间展示
function setStoreLoading(tab, on) {
  const el = $(tab === 'pc' ? '#pc-loading' : '#store-loading');
  if (el) el.classList.toggle('hidden', !on);
}

async function loadStoreList(force = false) {
  const grid = $('#store-grid');
  if (!grid) return;
  if (!force && storeUI.loading) return;
  const seq = ++storeListSeq;
  storeUI.loading = true;
  grid.classList.add('loading');
  setStoreLoading('retro', true);
  let r;
  try {
    r = await api.storeList(storeUI.platform, storeUI.q, storeUI.page, storeUI.pageSize, storeUI.sort || 'default');
  } catch (e) {
    if (seq !== storeListSeq) return;
    grid.classList.remove('loading');
    setStoreLoading('retro', false);
    storeUI.loading = false;
    grid.innerHTML = '<div class="store-empty">读取失败，请重试</div>';
    return;
  }
  if (seq !== storeListSeq) return;
  grid.classList.remove('loading');
  setStoreLoading('retro', false);
  storeUI.loading = false;
  storeUI.items = (r && r.items) || [];
  storeUI.total = (r && r.total) || 0;
  storeUI.pages = Math.max(1, (r && r.pages) || 1);
  storeUI.page = Math.max(1, Math.min(storeUI.pages, (r && r.page) || 1));

  await resolveStoreCovers(storeUI.items);
  if (seq !== storeListSeq) return;
  renderStoreFeatured();
  renderStorePager();

  if (!storeUI.items.length) {
    grid.innerHTML = '<div class="store-empty">' + (storeUI.q ? t('没有匹配的游戏') : t('在线库还没有游戏，请到 设置→数据管理→游戏商店数据管理 点「更新游戏库」')) + '</div>';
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
    name.textContent = it.title || t('未命名');
    const desc = document.createElement('div');
    desc.className = 'store-desc';
    const bits = [];
    if (plat) bits.push(plat.name);
    else if (it.platform) bits.push(it.platform);
    if (it.year) bits.push(it.year);
    if (it.rating) bits.push('★' + it.rating);
    if (it.inLibrary) bits.push(t('已在游戏库'));
    else if (it.have) bits.push(t('已下载 · 点击入库'));
    desc.textContent = bits.join(' · ') || t('点击查看详情并下载');
    body.appendChild(name);
    body.appendChild(desc);
    card.appendChild(thumb);
    card.appendChild(body);
    appendStoreHaveMarks(card, it);
    frag.appendChild(card);
  });
  grid.replaceChildren(frag);
  refocusStoreGrid(grid);
}

function refocusStoreGrid(grid) {
  const layer = storeFocusLayer();
  if (storeUI.pendingEnter || (layer !== 'tabs' && (layer !== 'pager' || !focusEl.isConnected))) {
    storeUI.pendingEnter = false;
    const cards = Array.from(grid.querySelectorAll('.store-card')).filter(isShown);
    if (cards.length) {
      const i = storeUI.gameIdx[storeUI.tab] || 0;
      setFocus(cards[Math.min(i, cards.length - 1)]);
    }
  }
}

function openStoreDetail(idx) {
  const it = storeUI.items[idx];
  if (!it) return;
  const cover = storeCoverUrl(it);
  const plat = storeUI.cats.find(c => c.id === it.platform);
  const meta = [plat ? plat.name : (it.platform || ''), it.year || '', it.rating ? t('评分 ') + it.rating : ''].filter(Boolean).join(' · ');
  const detailTip = it.inLibrary
    ? t('本地已有这个文件并已加入游戏库，点击「检测并更新资料」不会重复下载，只更新封面、背景、图标、Logo 与所选语言简介。')
    : (it.have
      ? t('本地已有游戏文件但尚未加入游戏库，点击「加入游戏库」将复用该文件直接入库，并补齐封面、背景、图标、Logo 与所选语言简介。')
      : t('点击「下载游戏并入库」将在本界面内直接下载（可实时查看进度），完成后自动加入游戏库并补齐资料。'));
  const zhUI = String(downloadLang()).startsWith('zh');
  const desc = zhUI ? String(it.desc || '').trim() : '';
  storeUI.detailItem = it;
  storeUI.detailError = '';
  const running = storeUI.dl.jobs.find(x => x.source === 'retro' && dlActive(x) &&
    (x.slug === it.slug || x.name === (it.title || it.slug)));
  storeUI.activeJob = running ? running.id : '';
  openModal(it.title || t('游戏详情'), `
    <div class="store-detail">
      <div class="store-detail-cover">${cover ? '<img src="' + escapeAttr(cover) + '" alt="">' : '<div class="store-thumb-ph big">' + storeThumbIcon(it.platform) + '</div>'}</div>
      <div class="store-detail-info">
        <div class="store-detail-meta">${escapeAttr(meta)}</div>
        <div class="store-detail-desc" id="store-detail-desc">${escapeAttr(desc)}</div>
        <p class="hint">${escapeAttr(detailTip)}</p>
        <div class="store-dl-state" id="store-dl-state"></div>
        <div id="store-dl-actions"></div>
      </div>
    </div>
  `, true);
  renderStoreDetailJob();
  setFocus(focusables()[0]);
  // 简体/繁体界面：按需从源站详情页补全长简介、关于此游戏与常见问题（PlayRetroHub 才有）
  if (zhUI && typeof api.storeDetail === 'function') {
    api.storeDetail(it.slug, it.platform).then(d => {
      if (!d || !d.ok || storeUI.detailItem !== it) return;
      const box = $('#store-detail-desc');
      if (!box) return;
      const text = String(d.aboutZh || d.descZh || '').trim();
      if (text) { box.textContent = text; box.scrollTop = 0; }
    }).catch(() => {});
  }
}

// 怀旧商店详情弹窗：与 PC 商店一致的状态区 + 操作区动态渲染
function renderStoreDetailJob() {
  const state = $('#store-dl-state');
  const actions = $('#store-dl-actions');
  const item = storeUI.detailItem;
  if (!state || !actions || !item) return;
  const j = storeUI.dl.jobs.find(x => x.source === 'retro' && x.id === storeUI.activeJob) || null;
  if (!j) {
    const label = storeUI.detailError ? t('重试下载')
      : (item.inLibrary ? t('检测并更新资料') : (item.have ? t('加入游戏库') : t('下载游戏并入库')));
    state.innerHTML = storeUI.detailError
      ? '<p class="hint">' + escapeAttr(storeUI.detailError) + '</p>'
      : ((item.inLibrary || item.have) ? '<p class="hint">本地已有文件，点击后将直接复用并更新资料，不会重复下载。</p>' : '');
    const key = 'idle|' + label;
    if (actions.dataset.boundKey === key) return;
    actions.dataset.boundKey = key;
    actions.innerHTML = '<div class="modal-actions"><button class="btn primary" id="store-dl-go">' + label + '</button></div>';
    $('#store-dl-go').onclick = () => startStoreDownload(item);
    return;
  }
  const doneTip = j.phase === 'done'
    ? '<p class="hint">' + (j.skipped ? t('完成：已用本地文件入库，更新 ') : t('完成：已入库，下载 ')) + (j.okCount || 0) +
      t(' 项素材') + (j.descOk ? t('，简介已更新') : '') + (j.warn && !j.skipped ? '（' + j.warn + '）' : '') + '</p>'
    : ((j.phase === 'error' || j.phase === 'partial') && (j.error || j.warn)
      ? '<p class="hint">' + escapeAttr(j.error || j.warn) + '</p>' : '');
  state.innerHTML = dlBarHtml(j) + doneTip;
  const key = j.id + '|' + j.phase;
  if (actions.dataset.boundKey === key) return;
  actions.dataset.boundKey = key;
  if (j.phase === 'done') {
    actions.innerHTML = '<div class="modal-actions"><button class="btn primary" id="store-dl-close">完成</button></div>';
    $('#store-dl-close').onclick = closeModal;
  } else if (j.phase === 'error' || j.phase === 'partial') {
    actions.innerHTML = '<div class="modal-actions"><button class="btn" id="store-dl-back">返回</button>' +
      '<button class="btn primary" id="store-dl-retry">' + (j.phase === 'partial' ? t('重试补资料') : t('重试下载')) + '</button></div>';
    $('#store-dl-back').onclick = () => { storeUI.activeJob = ''; storeUI.detailError = ''; renderStoreDetailJob(); setFocus(focusables()[0]); };
    $('#store-dl-retry').onclick = () => { storeUI.activeJob = ''; storeUI.detailError = ''; renderStoreDetailJob(); startStoreDownload(item); };
  } else {
    actions.innerHTML = '<div class="modal-actions"><button class="btn primary" id="store-dl-close">返回商店</button>' +
      '<button class="btn" id="store-dl-queue">查看下载队列</button></div>';
    $('#store-dl-close').onclick = closeModal;
    $('#store-dl-queue').onclick = openDownloads;
  }
}

async function startStoreDownload(item) {
  storeUI.detailError = '';
  const fail = (msg) => {
    storeUI.detailError = t('下载失败：') + msg;
    renderStoreDetailJob();
    setFocus(focusables()[0]);
  };
  let r;
  try { r = await api.storeDownload(item.slug, item.platform); }
  catch (e) { fail(e.message); return; }
  if (!r || !r.ok) { fail((r && r.error) || t('未知错误')); return; }
  const job = { id: r.job, slug: item.slug, platform: item.platform, name: item.title || item.slug,
    phase: 'queued', progress: 0, step: t('正在加入下载队列…') };
  dlAddJob('retro', job);
  storeUI.activeJob = job.id;
  closeModal();
  toast(t('正在下载 ') + (item.title || item.slug) + t(' 游戏，请到下载队列查看进度'));
}

// 怀旧游戏商店可选源站（设置 → 数据管理 → 游戏商店数据管理 → 怀旧游戏商店源站）
const STORE_SOURCES = [
  { url: 'https://retrogamesnexus.com', name: 'RetroGamesNexus' },
  { url: 'https://playretrohub.com', name: 'PlayRetroHub' }
];
function normStoreSource(v) { return String(v || '').trim().replace(/\/+$/, '').toLowerCase(); }
function storeSourceInfo(v) {
  const k = normStoreSource(v);
  return STORE_SOURCES.find(s => normStoreSource(s.url) === k) || null;
}

function openStoreSourceModal() {
  const cur = (storeSourceInfo(settings && settings.storeSource) || STORE_SOURCES[0]).url;
  openModal(t('源站设置'), `
    <p class="hint">${escapeAttr(t('选择怀旧游戏商店源站，选择后可在商店点「更新游戏库」抓取游戏列表'))}</p>
    <div class="source-opts">
      ${STORE_SOURCES.map(s => '<button class="btn source-opt' + (s.url === cur ? ' primary' : '') + '" data-src="' + escapeAttr(s.url) + '">' +
        '<span class="source-opt-name">' + escapeAttr(s.name) + '</span>' +
        '<span class="source-opt-url">' + escapeAttr(s.url) + '</span></button>').join('')}
    </div>
    <div class="modal-actions">
      <button class="btn" id="ss-cancel">${escapeAttr(t('关闭'))}</button>
    </div>
  `);
  $('#ss-cancel').onclick = closeModal;
  $$('#modal-body [data-src]').forEach(b => { b.onclick = () => saveStoreSource(b.dataset.src); });
}

async function saveStoreSource(value) {
  const url = String(value || '').trim().replace(/\/+$/, '');
  if (!url) return;
  const prev = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  settings.storeSource = url;
  try {
    await api.saveSettings(settings);
    closeModal();
    syncStoreSourceInput();
    toast(t('源站已保存，可在商店点「更新游戏库」开始抓取'));
    const st = await loadStoreStatus();
    const indexMismatch = !!(st && st.count && normStoreSource(st.source) !== normStoreSource(url));
    // 切换源站后旧索引不属于新源站，直接询问是否立即重新抓取，避免商店继续显示旧源站内容
    if (normStoreSource(prev) !== normStoreSource(url) || indexMismatch) rebuildStoreIndex();
  } catch (e) {
    toast(t('源站保存失败：') + (e && e.message ? e.message : t('未知错误')));
  }
}

async function rebuildStoreIndex() {
  if (storeUI.buildingLocal) { toast(t('正在抓取中，请稍候')); return; }
  // 源站地址以 settings 为准（storeStatus().source 来自索引文件，只在抓取成功后才有）
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  if (!src) {
    toast(t('请先在设置→数据管理→游戏商店数据管理中配置源站地址'));
    return;
  }
  confirmDialog(t('更新怀旧游戏库'), t('从源站重新抓取游戏列表并覆盖旧游戏库，通常几秒到十几秒即可完成。是否开始？'), () => {
    storeUI.buildingLocal = true;
    toast(t('已开始抓取，可继续浏览其它页面'));
    // 抓取在主进程后台进行：不阻塞 UI，用轮询刷新进度，完成后刷新列表
    api.storeBuild(src, 'full').then(() => {
      storeUI.buildingLocal = false;
      storeUI.coverCache = {};
      clearTimeout(storeUI.buildPoll);
      loadStoreStatus();
      loadStoreCats();
      loadStoreList();
      toast(t('游戏库更新完成'));
    }).catch(e => {
      storeUI.buildingLocal = false;
      clearTimeout(storeUI.buildPoll);
      loadStoreStatus();
      toast(t('抓取失败：') + ((e && e.message) || e));
    });
    setTimeout(loadStoreStatus, 250);
  });
}

async function deleteStoreLibrary(isPc) {
  const pc = typeof isPc === 'boolean' ? isPc : storeUI.tab === 'pc';
  const label = pc ? t('PC 游戏库') : t('怀旧游戏库');
  confirmDialog(t('删除') + label,
    t('仅清空') + label + t('索引，不删除已下载的游戏文件与本地游戏库记录。') +
    (pc ? t('Steam / Epic 账号登录状态会保留，可随时重新同步。') : '') + t('确定删除？'),
    async () => {
      try {
        const r = pc ? await api.pcClearLibrary() : await api.storeClearIndex();
        if (!r || !r.ok) { toast((r && r.error) || t('删除失败')); return; }
        toast(t('已删除') + label + '（' + r.removed + t(' 条）'));
        if (pc) {
          await loadPcStatus();
          loadPcList();
        } else {
          storeUI.page = 1;
          storeUI.platform = '';
          await loadStoreStatus();
          loadStoreCats();
          loadStoreList();
        }
      } catch (e) { toast(t('删除失败：') + ((e && e.message) || e)); }
    });
}

// 学习园地：首次进入时加载内置浏览器并自动打开指定站点
function ensureStudyBrowser() {
  const wv = $('#study-webview');
  if (!wv) return;
  if (!wv.dataset.booted) {
    wv.dataset.booted = '1';
    wv.src = STUDY_URL;
  }
}

function renderStoreFeatured() {
  const isPc = storeUI.tab === 'pc';
  const box = document.querySelector(isPc ? '#pc-featured' : '#store-featured');
  if (!box) return;
  const items = isPc ? (storeUI.pc.items || []) : (storeUI.items || []);
  box.innerHTML = '';
  box.style.gridTemplateColumns = '';
  if (!items.length) return;
  items.slice(0, 3).forEach((it, i) => {
    const el = document.createElement('div');
    el.className = 'store-feat';
    const cover = isPc ? (storeUI.pc.coverCache[it.cover] || '') : storeCoverUrl(it);
    if (cover) el.innerHTML = '<img src="' + escapeAttr(cover) + '" alt="">';
    const title = document.createElement('div');
    title.className = 'store-feat-title';
    title.textContent = it.name || it.title || t('未命名');
    el.appendChild(title);
    if (i === 0) {
      const badge = document.createElement('div');
      badge.className = 'store-feat-badge';
      badge.textContent = isPc ? (it.sources || []).map(s => s === 'steam' ? 'Steam' : 'Epic').join(' / ') : (it.year || '');
      if (badge.textContent) el.appendChild(badge);
    }
    el.onclick = () => isPc ? openPcDetail(i) : openStoreDetail(i);
    box.appendChild(el);
  });
  if (box.children.length === 2) box.style.gridTemplateColumns = '1fr 1fr';
  else box.style.gridTemplateColumns = '';
}

function renderStore() {
  renderDlQueueCard();
  if (storeUI.tab === 'pc') {
    renderPcStatus();
    renderPcAccounts();
    loadPcStatus();
    loadPcList();
  } else {
    loadStoreStatus();
    loadStoreCats();
    loadStoreList();
  }
}

function switchStoreTab(tab, fromPad = false) {
  if (tab !== 'retro' && tab !== 'pc') return;
  storeUI.tab = tab;
  storeUI.pendingEnter = false;
  // 切标签时清除上次的搜索与筛选，回到完整列表
  storeUI.q = ''; storeUI.platform = ''; storeUI.page = 1;
  storeUI.pc.q = ''; storeUI.pc.platform = ''; storeUI.pc.installedOnly = false; storeUI.pc.page = 1;
  $('#store-retro').classList.toggle('hidden', tab !== 'retro');
  $('#store-pc').classList.toggle('hidden', tab !== 'pc');
  setStoreLoading('retro', false);
  setStoreLoading('pc', false);
  $$('.store-tab').forEach(b => b.classList.toggle('on', b.dataset.storeTab === tab));
  renderStore();
  dlStartPoll();
  updateGpHint();
  clearFocus();
  // LT/RT 切换标签后焦点停在第一层标签上；按 A 才进入第二层游戏区
  setFocus(fromPad ? $('.store-tab[data-store-tab="' + tab + '"]') : defaultFocus());
}

function cycleStoreTab(delta) {
  const tabs = ['retro', 'pc'];
  const i = tabs.indexOf(storeUI.tab);
  switchStoreTab(tabs[((i < 0 ? 0 : i) + delta + tabs.length) % tabs.length], true);
}

// 商店页 LB/RB：对当前游戏库（怀旧 / PC）翻页
function storePageStep(delta) {
  if (currentView !== 'store' || overlayOpen()) return;
  const st = storeUI.tab === 'pc' ? storeUI.pc : storeUI;
  // 页数元数据可能滞后于实际总数，按总条数兜底修正，避免误判"已到末页"
  if (st.total > 0 && st.pageSize > 0) st.pages = Math.max(st.pages || 1, Math.ceil(st.total / st.pageSize));
  const n = st.page + delta;
  if (n < 1 || n > st.pages || n === st.page) return;
  st.page = n;
  storeUI.pendingEnter = true;
  if (storeUI.tab === 'pc') loadPcList(true);
  else loadStoreList(true);
}

// 肩键统一动作：-1=LB，1=RB；60ms 去抖，硬件事件与轮询共用
function shoulderAction(delta, ts) {
  const key = delta < 0 ? 'lb' : 'rb';
  if (ts - gpShoulderLast[key] < 60) return;
  if (introActive || storeSearching || keyCapture || padTestOpen || editingText() || smModalOpen()) return;
  if (lightboxOpen()) {
    gpShoulderLast[key] = ts;
    lightboxStep(delta);
    return;
  }
  if (overlayOpen()) return;
  if (currentView === 'detail') {
    gpShoulderLast[key] = ts;
    stepDetailGame(delta);
  } else if (currentView === 'store') {
    gpShoulderLast[key] = ts;
    storePageStep(delta);
  }
}

// 同步肩键锁存状态（用于屏蔽分支，避免恢复后残留按键被误判为新按下）
function syncShoulderLatch(pressedSet) {
  const kb = bindings();
  gpShoulderLatch.lb = (kb.prevTab || []).length > 0 && kb.prevTab.every(id => pressedSet.has(id));
  gpShoulderLatch.rb = (kb.nextTab || []).length > 0 && kb.nextTab.every(id => pressedSet.has(id));
}

// 独立锁存肩键按下边沿，不受 gpPrevPressed / gpPrevMatch 影响
function pollShoulder(pressedSet, ts) {
  const kb = bindings();
  const lbHeld = (kb.prevTab || []).length > 0 && kb.prevTab.every(id => pressedSet.has(id));
  const rbHeld = (kb.nextTab || []).length > 0 && kb.nextTab.every(id => pressedSet.has(id));
  const lbNew = lbHeld && !gpShoulderLatch.lb;
  const rbNew = rbHeld && !gpShoulderLatch.rb;
  gpShoulderLatch.lb = lbHeld;
  gpShoulderLatch.rb = rbHeld;
  if (lbNew && rbNew) return; // 两侧同时按下视为误触/抖动
  if (lbNew) shoulderAction(-1, ts);
  else if (rbNew) shoulderAction(1, ts);
  // 长按自愈/连续翻页：肩键按住超过 700ms 仍未收到松开帧时，按一次新按下处理，
  // 避免渲染卡顿漏采松开边沿后锁存永久卡住导致后续按 RB 无反应
  if (lbHeld && !lbNew && ts - gpShoulderLast.lb >= 700) shoulderAction(-1, ts);
  if (rbHeld && !rbNew && ts - gpShoulderLast.rb >= 700) shoulderAction(1, ts);
}

/* ---------- 电视式首字母搜索（X 键） ---------- */

function updateTvSearchDisplay() {
  const el = $('#tv-search-text');
  if (!el) return;
  el.innerHTML = tvSearchQuery
    ? escapeAttr(tvSearchQuery.toUpperCase())
    : '<span class="tv-ph">' + escapeAttr(t('输入游戏名每个字的首字母，如超级马里奥输入 CJMLA')) + '</span>';
}

function openTvSearch() {
  if (overlayOpen() || storeSearching) return;
  tvSearchQuery = '';
  // 记录发起搜索的页面范围：当前页或当前商店标签，避免跨页误搜
  tvSearchScope = currentView === 'store'
    ? { view: 'store', tab: storeUI.tab }
    : { view: currentView, filter: filter || '' };
  const keys = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
    .map(ch => '<button class="tv-key" data-tv="' + ch + '">' + ch + '</button>').join('') +
    '<button class="tv-key fn" data-tv="BACK">⌫ ' + escapeAttr(t('退格')) + '</button>' +
    '<button class="tv-key fn go" data-tv="SEARCH">' + escapeAttr(t('搜索')) + '</button>';
  openModal(currentView === 'apps' ? t('搜索应用') : t('搜索游戏'),
    '<div class="tv-search-box">' +
      '<div class="tv-search-display" id="tv-search-text"></div>' +
      '<div class="tv-search-keys">' + keys + '</div>' +
    '</div>');
  updateTvSearchDisplay();
}

function tvSearchKey(k) {
  if (k === 'BACK') tvSearchQuery = tvSearchQuery.slice(0, -1);
  else if (k === 'SEARCH') { runTvSearch(); return; }
  else if (/^[A-Z]$/.test(k) && tvSearchQuery.length < 40) tvSearchQuery += k;
  updateTvSearchDisplay();
}

async function runTvSearch() {
  const q = tvSearchQuery.trim().toLowerCase();
  const scope = tvSearchScope || { view: currentView, tab: storeUI.tab, filter: filter || '' };
  storeSearching = true;
  const busy = $('#search-busy');
  if (busy) busy.classList.remove('hidden');
  closeModal();
  try {
    if (scope.view === 'store') {
      // 商店搜索只作用于当前怀旧游戏商店或 PC 游戏商店
      if (scope.tab === 'pc') {
        storeUI.pc.q = q;
        storeUI.pc.platform = '';
        storeUI.pc.installedOnly = false;
        storeUI.pc.page = 1;
        await loadPcList(true);
        toast(t('搜索完成，找到 ') + storeUI.pc.total + t(' 款游戏'));
      } else {
        storeUI.q = q;
        storeUI.platform = '';
        storeUI.page = 1;
        await loadStoreList(true);
        toast(t('搜索完成，找到 ') + storeUI.total + t(' 款游戏'));
      }
    } else if (scope.view === 'apps') {
      // 我的应用：只搜索应用列表
      localSearchQuery = ''; localSearchIds = null; localSearchScope = '';
      const candidates = appItems;
      const hits = q && candidates.length ? await api.matchInitials(candidates.map(a => a.name || ''), q) : [];
      localSearchQuery = q;
      localSearchIds = q ? new Set(candidates.filter((_, i) => hits[i]).map(a => a.id)) : null;
      localSearchScope = q ? 'apps' : '';
      renderApps();
      toast(t('搜索完成，找到 ') + (localSearchIds ? localSearchIds.size : appItems.length) + t(' 个应用'));
    } else {
      // 我的游戏库 / 最近游玩 / 游戏收藏：只搜索当前页当前列表
      localSearchQuery = ''; localSearchIds = null; localSearchScope = '';
      const scopeKey = scope.view + ':' + (scope.filter || '');
      const candidates = (currentView === scope.view && filter === (scope.filter || '')) ? visibleGames() : [];
      const hits = q && candidates.length ? await api.matchInitials(candidates.map(g => g.name || ''), q) : [];
      localSearchQuery = q;
      localSearchIds = q ? new Set(candidates.filter((_, i) => hits[i]).map(g => g.id)) : null;
      localSearchScope = q ? scopeKey : '';
      render();
      toast(t('搜索完成，找到 ') + visibleGames().length + t(' 款游戏'));
    }
  } catch (e) {
    toast(t('搜索失败：') + e.message);
  } finally {
    storeSearching = false;
    if (busy) busy.classList.add('hidden');
    clearFocus();
    setFocus(defaultFocus());
  }
}

/* ---------- 通用下载进度查询（怀旧商店 + PC 商店共用一套） ---------- */
const DL_RETRO_ACTIVE = ['queued', 'downloading', 'media'];
const DL_RETRO_PHASE = {
  queued: t('准备中…'), downloading: t('正在下载游戏文件…'), media: t('正在下载封面与资料…'),
  done: t('已完成'), partial: t('资料未下载成功'), error: t('下载失败'), unknown: t('任务已失效')
};
function dlActive(j) {
  return j.source === 'retro' ? DL_RETRO_ACTIVE.includes(j.phase) : PC_DL_ACTIVE.includes(j.phase);
}
function dlNormalize(source, st) {
  const o = Object.assign({}, st);
  o.source = source;
  if (source === 'retro') {
    o.progress = o.total ? Math.round((o.got || 0) / o.total * 1000) / 10 : 0;
    if (o.name || o.title) o.name = o.name || o.title;
    else delete o.name;
  }
  return o;
}
// 同一游戏只保留一条下载记录：怀旧商店按 slug+platform，其余按 source+id
function dlJobKey(j) {
  if (!j) return '';
  if (j.source === 'retro') return 'retro:' + String(j.slug || '') + '|' + String(j.platform || '');
  return String(j.source || '') + ':' + String(j.id || '');
}
function dlAddJob(source, job) {
  job.source = source;
  if (source === 'retro') Object.assign(job, dlNormalize('retro', job));
  const key = dlJobKey(job);
  storeUI.dl.jobs = storeUI.dl.jobs.filter(j => dlJobKey(j) !== key);
  storeUI.dl.jobs.unshift(job);
  if (storeUI.dl.jobs.length > 40) storeUI.dl.jobs.length = 40;
  if (source === 'pc') {
    storeUI.pc.jobs = storeUI.pc.jobs.filter(j => j.id !== job.id);
    storeUI.pc.jobs.unshift(job);
    if (storeUI.pc.jobs.length > 30) storeUI.pc.jobs.length = 30;
  }
  renderDlQueueCard();
  dlRenderDownloadsModal();
  dlStartPoll();
}
function dlPhaseName(j) {
  return j.source === 'retro' ? (DL_RETRO_PHASE[j.phase] || t('处理中…')) : pcDlPhaseName(j.phase);
}
function dlSizeText(got, total) {
  if (!got) return '';
  const mb = n => (Math.round(n / 1048576 * 10) / 10) + ' MB';
  return total ? (mb(got) + ' / ' + mb(total)) : (Math.round(got / 1024) + ' KB');
}
function dlBarHtml(j) {
  const pct = Math.max(0, Math.min(100, Number(j.progress) || 0));
  const metas = [];
  if (j.downloaded) metas.push(t('已下载 ') + j.downloaded);
  else if (j.source === 'retro' && j.total) metas.push(dlSizeText(j.got, j.total));
  if (j.speed) metas.push(j.speed);
  if (j.eta) metas.push(t('剩余 ') + j.eta);
  const showPct = !['media', 'done', 'partial', 'error', 'canceled', 'need_steam_auth', 'need_guard'].includes(j.phase);
  return '<div class="pc-dl-progress">' +
    '<div class="pc-dl-top"><span>' + escapeAttr(dlPhaseName(j)) + '</span><span>' + (showPct ? pct.toFixed(1) + '%' : '') + '</span></div>' +
    '<div class="pc-dl-track"><div class="pc-dl-fill" style="width:' + (j.phase === 'done' ? 100 : pct) + '%"></div></div>' +
    (metas.length ? '<div class="pc-dl-meta">' + metas.map(escapeAttr).join(' · ') + '</div>' : '') +
    '<div class="pc-dl-step">' + escapeAttr(j.phase === 'error' ? (j.error || j.step || t('未知错误')) : (j.step || j.error || '')) + '</div>' +
    '</div>';
}
function dlRotateStop() {
  if (storeUI.dl.rotateTimer) { clearInterval(storeUI.dl.rotateTimer); storeUI.dl.rotateTimer = 0; }
}
function dlRotateEnsure() {
  const active = storeUI.dl.jobs.filter(dlActive);
  if (active.length <= 1) { dlRotateStop(); storeUI.dl.showIndex = 0; return; }
  if (storeUI.dl.rotateTimer) return;
  // 多个任务时每 3 秒滚动播放到下一个，屏幕内固定只显示一个游戏
  storeUI.dl.rotateTimer = setInterval(() => {
    const list = storeUI.dl.jobs.filter(dlActive);
    if (list.length <= 1) { dlRotateStop(); storeUI.dl.showIndex = 0; }
    else storeUI.dl.showIndex = (storeUI.dl.showIndex + 1) % list.length;
    renderDlQueueCard();
  }, 3000);
}
function dlTickerStatus(j) {
  if (j.phase === 'queued') return t('准备中');
  if (j.phase === 'downloading') return t('下载中');
  if (j.phase === 'media') return t('补资料中');
  return dlPhaseName(j);
}
function updateDownloadEntryBadge(active) {
  const entries = $$('.nx-download-entry');
  if (!entries.length) return;
  const pct = active.length ? Math.round(Math.max(0, Math.min(100, Number(active[0].progress) || 0))) + '%' : '';
  entries.forEach(btn => {
    const badge = btn.querySelector('.nx-dl-badge');
    if (!badge) return;
    badge.textContent = pct;
    badge.classList.toggle('hidden', !active.length);
  });
}
function globalDlRender(items) {
  const box = $('#nx-dl-status');
  if (!box) return;
  if (!items || !items.length) {
    box.classList.add('hidden');
    if (box.dataset.sig !== 'empty') { box.dataset.sig = 'empty'; box.innerHTML = ''; }
    return;
  }
  const MAX = 5;
  const shown = items.slice(0, MAX);
  const rest = items.length - shown.length;
  const sig = (items.length > 1 ? 'M' + items.length : '') + '|' +
    shown.map(x => x.key).join('|') + (rest ? '+' + rest : '');
  box.classList.remove('hidden');
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = (items.length > 1 ? '<div class="nx-dl-banner">' + t('同时下载 ') + items.length + t(' 项') + '</div>' : '') +
      shown.map(x =>
        '<div class="nx-dl-card" data-key="' + escapeAttr(x.key) + '">' +
          '<div class="nx-dl-head"><span class="nx-dl-count">' + t('下载中') + '</span><span class="nx-dl-pct"></span></div>' +
          '<div class="nx-dl-name"></div>' +
          '<div class="nx-dl-stage"></div>' +
          '<div class="nx-dl-bar"><i></i></div>' +
        '</div>').join('') +
      (rest > 0 ? '<div class="nx-dl-more">' + t('另有 ') + rest + t(' 项下载中，可在「下载管理」查看全部') + '</div>' : '');
  }
  const cards = box.querySelectorAll('.nx-dl-card');
  shown.forEach((cur, i) => {
    const card = cards[i];
    if (!card) return;
    const pct = Math.max(0, Math.min(100, Number(cur.pct) || 0));
    const pctEl = card.querySelector('.nx-dl-pct');
    const nameEl = card.querySelector('.nx-dl-name');
    const stageEl = card.querySelector('.nx-dl-stage');
    const bar = card.querySelector('.nx-dl-bar i');
    if (pctEl) pctEl.textContent = Math.round(pct) + '%';
    if (nameEl) nameEl.textContent = cur.name;
    if (stageEl) stageEl.textContent = cur.stage;
    if (bar) bar.style.width = pct + '%';
  });
}
function globalDlRegister(jobId, label) {
  if (!jobId) return;
  if (!globalDl.coreJobs.some(x => x.id === jobId)) globalDl.coreJobs.push({ id: jobId, label: label || '' });
  globalDlStart();
}
function globalDlStart() {
  if (globalDl.timer) return;
  const tick = async () => {
    const coreItems = [];
    for (const item of globalDl.coreJobs.slice()) {
      try {
        const p = await api.coresProgress(item.id);
        if (!p || p.phase === 'unknown' || p.phase === 'done' || p.phase === 'error') {
          globalDl.coreJobs = globalDl.coreJobs.filter(x => x.id !== item.id);
          continue;
        }
        const total = Number(p.total) || 0, got = Number(p.got) || 0;
        const tag = /运行环境/.test(item.label || '') ? t('运行环境') : t('内核');
        coreItems.push({
          key: 'core:' + item.id,
          name: item.label || p.core || t('内核下载'),
          stage: tag + ' · ' + (p.phase === 'extracting' ? t('解压中') : t('下载中')),
          pct: total ? Math.min(100, got / total * 100) : 0
        });
      } catch (e) { /* ignore */ }
    }
    const storeItems = storeUI.dl.jobs.filter(dlActive).map(j => {
      const tag = j.source === 'retro' ? t('怀旧')
        : (j.platform === 'steam-client' ? 'Steam' : j.platform === 'epic-client' ? 'Epic' : t('PC'));
      return {
        key: dlJobKey(j),
        name: j.name || t('游戏下载'),
        stage: tag + ' · ' + dlTickerStatus(j),
        pct: Math.max(0, Math.min(100, Number(j.progress) || 0))
      };
    });
    const all = coreItems.concat(storeItems);
    globalDlRender(all);
    globalDl.timer = all.length ? setTimeout(tick, 400) : 0;
  };
  globalDl.timer = setTimeout(tick, 100);
}
function renderDlQueueCard() {
  const box = $('#dl-queue-card');
  if (!box) return;
  const active = storeUI.dl.jobs.filter(dlActive);
  updateDownloadEntryBadge(active);
  const idx = active.length ? Math.min(storeUI.dl.showIndex, active.length - 1) : 0;
  storeUI.dl.showIndex = idx;
  if (active.length) dlRotateEnsure(); else dlRotateStop();
  const sig = active.length ? active.map(j => j.source + ':' + j.id).join('|') : 'idle';
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    if (!active.length) {
      box.innerHTML = '<div class="dl-ticker-screen idle">暂无下载任务</div>';
      return;
    }
    box.innerHTML = '<div class="dl-ticker-screen">' +
      '<div class="dl-ticker-viewport"><div class="dl-ticker-track">' +
      active.map(() => '<div class="dl-ticker-row">' +
        '<span class="dl-ticker-name"></span>' +
        '<span class="dl-ticker-dash">—</span>' +
        '<span class="dl-ticker-status"></span>' +
        '<span class="dl-ticker-dash">—</span>' +
        '<span class="dl-ticker-pct"></span>' +
        '<div class="dl-ticker-bar"><i></i></div></div>').join('') +
      '</div></div></div>';
  }
  const track = box.querySelector('.dl-ticker-track');
  if (!track) return;
  const rows = track.children;
  active.forEach((j, i) => {
    const row = rows[i];
    if (!row) return;
    const nameEl = row.querySelector('.dl-ticker-name');
    const statusEl = row.querySelector('.dl-ticker-status');
    const pctEl = row.querySelector('.dl-ticker-pct');
    const bar = row.querySelector('.dl-ticker-bar i');
    const pct = Math.max(0, Math.min(100, Number(j.progress) || 0));
    nameEl.textContent = j.name || t('未知游戏');
    statusEl.textContent = dlTickerStatus(j);
    pctEl.textContent = Math.round(pct) + '%';
    bar.style.width = pct + '%';
    row.classList.toggle('is-error', j.phase === 'error');
  });
  track.style.transform = 'translateY(-' + (idx * 32) + 'px)';
}
function dlStartPoll() {
  globalDlStart();
  if (storeUI.dl.pollTimer) return;
  const tick = async () => {
    const active = storeUI.dl.jobs.filter(dlActive);
    if (!active.length) { storeUI.dl.pollTimer = 0; renderDlQueueCard(); return; }
    let changed = false;
    for (const j of active) {
      try {
        const st = j.source === 'retro' ? await api.storeProgress(j.id) : await api.pcProgress(j.id);
        if (st) {
          const prev = j.phase;
          Object.assign(j, dlNormalize(j.source, st));
          if (st.phase !== prev) changed = true;
          if ((st.phase === 'done' || st.phase === 'partial') && prev !== st.phase) {
            try { games = await api.getGames(); } catch (e) { /* ignore */ }
            // 下载完成后素材与按所选语言翻译的名称已落库，立即刷新主游戏列表与详情页
            render();
            if (j.source === 'pc') { loadPcStatus(); loadPcList(); }
            else { loadStoreStatus(); loadStoreCats(); loadStoreList(); }
            changed = true;
          }
        }
      } catch (e) { /* ignore */ }
    }
    pcRenderDetailJob();
    renderStoreDetailJob();
    dlRenderDownloadsModal();
    if (changed) renderPcAccounts();
    renderDlQueueCard();
    storeUI.dl.pollTimer = setTimeout(tick, 500);
  };
  storeUI.dl.pollTimer = setTimeout(tick, 300);
}
function dlRenderDownloadsModal() {
  const box = $('#dl-downloads-list');
  if (!box) return;
  const seen = new Set();
  const jobs = storeUI.dl.jobs.filter(j => {
    if (String(j.id).startsWith('need-auth-')) return false;
    const key = dlJobKey(j);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (Number(dlActive(b)) - Number(dlActive(a))));
  if (!jobs.length) {
    if (box.dataset.sig !== 'empty') {
      box.dataset.sig = 'empty';
      box.innerHTML = '<p class="hint">暂无下载任务。在怀旧游戏商店或 PC 游戏商店选择游戏下载，即可在此查看进度。</p>';
    }
    return;
  }
  const sig = jobs.map(j => dlJobKey(j) + '|' + j.phase + '|' + (dlActive(j) ? 1 : 0) + '|' + (j.platform || '')).join('||');
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = jobs.map(j => {
      const active = dlActive(j);
      const isOfficialClient = j.platform === 'steam-client' || j.platform === 'epic-client';
      const tag = j.source === 'retro' ? t('怀旧')
        : (j.platform === 'steam-client' ? 'Steam' : j.platform === 'epic-client' ? 'Epic' : 'PC');
      return '<div class="pc-dl-item">' +
        '<div class="pc-dl-item-head"><span class="pc-badge ' + (j.source === 'retro' ? 'dl' : 'steam') + '">' + tag + '</span>' +
        '<span class="pc-dl-name">' + escapeAttr(j.name) + '</span>' +
        '<span class="pc-dl-tag ' + escapeAttr(j.phase) + '">' + escapeAttr(dlPhaseName(j)) + '</span></div>' +
        dlBarHtml(j) +
        (active && j.source === 'pc' && !isOfficialClient ? '<button class="btn sm pc-dl-item-cancel" data-dl-cancel="' + escapeAttr(j.id) + '">取消</button>' : '') +
        '</div>';
    }).join('');
    return;
  }
  // 进度刷新时只更新进度条与阶段文字，保留取消按钮 DOM，避免手柄焦点每 500ms 被重置
  const items = box.querySelectorAll('.pc-dl-item');
  jobs.forEach((j, i) => {
    const el = items[i];
    if (!el) return;
    const bar = el.querySelector('.pc-dl-progress');
    if (bar) bar.innerHTML = dlBarHtml(j);
    const tag = el.querySelector('.pc-dl-tag');
    if (tag) { tag.className = 'pc-dl-tag ' + escapeAttr(j.phase); tag.textContent = dlPhaseName(j); }
  });
}
function openDownloads() {
  openModal(t('下载管理'), '<div id="dl-downloads-list" class="pc-downloads-list"></div>', true);
  dlRenderDownloadsModal();
  dlStartPoll();
  setFocus(focusables()[0]);
}

/* ---------- PC 游戏商店（Steam / Epic） ---------- */

function renderPcStatus() {
  const box = $('#pc-status');
  if (!box) return;
  const s = storeUI.pc.status;
  let text = '';
  if (!s) text = t('正在读取账号状态…');
  else if (s.syncing) text = s.progress || t('正在同步游戏库…');
  else if (!s.steam.loggedIn && !s.epic.loggedIn) text = t('请到 设置→数据管理→游戏商店数据管理 登录 Steam 或 Epic 账号，以同步账号下的全部游戏');
  else {
    const when = s.updatedAt ? new Date(s.updatedAt).toLocaleDateString(localeTag()) : '';
    text = (when ? (when + t('同步')) : t('已同步账号游戏库')) +
      ((s.errors && s.errors.length) ? ' · ' + s.errors.join('；') : '');
  }
  box.textContent = text;
  box.classList.toggle('show', !!text);
}

function renderPcAccounts() {
  const box = $('#data-pc-accounts');
  if (!box) return;
  const s = storeUI.pc.status || {};
  const st = s.steam || {}, ep = s.epic || {};
  const row = (id, label, info, loggedIn) => {
    const div = document.createElement('div');
    div.className = 'set-row pc-account';
    const state = loggedIn
      ? escapeAttr(info.name || (id === 'steam' ? t('Steam 账号') : t('Epic 账号')))
      : t('未登录');
    const act = (attrs, text, danger) =>
      '<span class="nx-value-ctrl pc-act"><button type="button" class="nx-val-btn' + (danger ? ' nx-danger-txt' : '') + '" ' +
      attrs + '>' + escapeAttr(text) + '</button><span class="nx-chev">›</span></span>';
    const btns = loggedIn
      ? (id === 'steam'
          ? act('data-pc-steam-key', st.hasApiKey ? t('设置 Web API Key') : t('填写 Web API Key 并同步'))
          : '') +
        act('data-pc-login="' + id + '"', t('切换账号')) +
        act('data-pc-logout="' + id + '"', t('退出'), true)
      : act('data-pc-login="' + id + '"', t('登录 ') + label);
    div.innerHTML = '<div class="set-row-info"><div class="row-label">' + label + t(' 账号') + '</div>' +
      '<div class="set-row-desc">' + state + '</div></div>' +
      '<div class="set-row-ctrl pc-actions">' + btns + '</div>';
    return div;
  };
  box.replaceChildren(row('steam', 'Steam', st, !!st.loggedIn), row('epic', 'Epic', ep, !!ep.loggedIn));
}

function renderPcPager() {
  const nav = $('#pc-pager'), totalEl = $('#pc-total');
  if (!nav) return;
  const { page, pages, total } = storeUI.pc;
  if (totalEl) totalEl.textContent = total ? ('第 ' + page + ' / ' + pages + t(' 页 · 共 ') + total + ' 款') : '';
  if (pages <= 1) { nav.innerHTML = ''; nav.classList.remove('show'); return; }
  const nums = [];
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - page) <= 2) nums.push(i);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  nav.classList.add('show');
  nav.innerHTML =
    '<button class="pg-btn" data-pg="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>‹ 上一页</button>' +
    nums.map(n => n === '…' ? '<span class="pg-ell">…</span>'
      : '<button class="pg-num' + (n === page ? ' on' : '') + '" data-pg="' + n + '">' + n + '</button>').join('') +
    '<button class="pg-btn" data-pg="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页 ›</button>';
}

async function resolvePcCovers(items) {
  const urls = [...new Set(items.map(it => it.cover).filter(c => typeof c === 'string' && c && !(c in storeUI.pc.coverCache)))];
  for (let i = 0; i < urls.length; i += 8) {
    await Promise.all(urls.slice(i, i + 8).map(async url => {
      try {
        const r = await api.pcCover(url);
        storeUI.pc.coverCache[url] = (r && r.ok && r.url) ? r.url : '';
      } catch (e) { storeUI.pc.coverCache[url] = ''; }
    }));
  }
}

// 启动时读取本机加密保存的 Steam 下载凭据（仅用于内置 DepotDownloader 下载）
let pcCredsLoaded = false;
async function loadPcSteamCreds() {
  if (pcCredsLoaded) return;
  pcCredsLoaded = true;
  try {
    const c = await api.pcSteamCredsGet();
    if (c && c.username && c.password) storeUI.pc.steamCreds = c;
  } catch (e) { /* ignore */ }
}

async function loadPcStatus() {
  loadPcSteamCreds();
  try {
    const s = await api.pcStoreStatus();
    storeUI.pc.status = s || null;
    renderPcStatus();
    renderPcAccounts();
    if (s && s.syncing) {
      clearTimeout(storeUI.pc.poll);
      storeUI.pc.poll = setTimeout(() => { if (currentView === 'store' || currentView === 'settings') loadPcStatus(); }, 1500);
    }
  } catch (e) { /* ignore */ }
}

async function loadPcList(force = false) {
  const grid = $('#pc-grid');
  if (!grid || (!force && storeUI.pc.loading)) return;
  const seq = ++pcListSeq;
  storeUI.pc.loading = true;
  grid.classList.add('loading');
  setStoreLoading('pc', true);
  let r;
  try {
    r = await api.pcList(storeUI.pc.platform, storeUI.pc.q, storeUI.pc.installedOnly, storeUI.pc.page, storeUI.pc.pageSize, storeUI.pc.sort || 'default');
  } catch (e) {
    if (seq !== pcListSeq) return;
    grid.classList.remove('loading'); setStoreLoading('pc', false); storeUI.pc.loading = false;
    grid.innerHTML = '<div class="store-empty">读取 PC 游戏库失败，请重试</div>';
    return;
  }
  if (seq !== pcListSeq) return;
  grid.classList.remove('loading');
  setStoreLoading('pc', false);
  storeUI.pc.loading = false;
  storeUI.pc.items = (r && r.items) || [];
  storeUI.pc.total = (r && r.total) || 0;
  storeUI.pc.pages = Math.max(1, (r && r.pages) || 1);
  storeUI.pc.page = Math.max(1, Math.min(storeUI.pc.pages, (r && r.page) || 1));
  await resolvePcCovers(storeUI.pc.items);
  if (seq !== pcListSeq) return;
  renderPcPager();
  if (!storeUI.pc.items.length) {
    const s = storeUI.pc.status || {};
    const empty = (!s.steam || !s.steam.loggedIn) && (!s.epic || !s.epic.loggedIn)
      ? t('请到 设置→数据管理→游戏商店数据管理 登录 Steam 或 Epic 账号，然后同步游戏库')
      : (storeUI.pc.q ? t('没有匹配的游戏') : t('还没有同步到游戏，请到 设置→数据管理→游戏商店数据管理 点「更新游戏库」'));
    grid.innerHTML = '<div class="store-empty">' + escapeAttr(empty) + '</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  storeUI.pc.items.forEach((it, i) => {
    const card = document.createElement('div');
    card.className = 'store-card';
    card.dataset.idx = String(i);
    const cover = storeUI.pc.coverCache[it.cover] || '';
    const thumb = document.createElement('div');
    thumb.className = 'store-thumb';
    if (cover) {
      const img = document.createElement('img');
      img.src = cover; img.alt = '';
      img.onerror = () => { img.remove(); thumb.innerHTML = storeThumbIcon('pc'); };
      thumb.appendChild(img);
    } else thumb.innerHTML = storeThumbIcon('pc');
    const body = document.createElement('div');
    body.className = 'store-card-body';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = it.name || t('未命名');
    const desc = document.createElement('div');
    desc.className = 'store-desc';
    desc.innerHTML = (it.sources || []).map(s => '<span class="pc-badge ' + s + '">' + (s === 'steam' ? 'Steam' : 'Epic') + '</span>').join('') +
      escapeAttr(it.inLibrary ? t('已在游戏库') : (it.installed ? t('本地已安装 · 点击入库') : t('点击下载并安装到游戏库')));
    body.appendChild(name);
    body.appendChild(desc);
    card.appendChild(thumb);
    card.appendChild(body);
    appendStoreHaveMarks(card, it);
    frag.appendChild(card);
  });
  grid.replaceChildren(frag);
  renderStoreFeatured();
  refocusStoreGrid(grid);
}

// Steam 已登录后单独填写 Web API Key（无需重填 SteamID64，保存即校验并同步）
function openSteamKeyModal() {
  const s = (storeUI.pc.status && storeUI.pc.status.steam) || {};
  const steamid = s.steamid || '';
  const html = `
    <div class="pc-login-form">
      <p class="hint">已登录 Steam（${escapeAttr(steamid)}）。只需填写本账号的 Web API Key 即可同步完整游戏库（含私密游戏库）；Key 必须与当前登录账号一致，申请时「域名」请留空（Any domain/IP）。</p>
      <div class="row"><button class="btn" id="steam-key-open">打开 Web API Key 申请页</button></div>
      <label>Web API Key<input id="steam-key-input" type="text" data-input="text" placeholder="32 位十六进制 Key"></label>
      <div class="modal-actions">
        <button class="btn" id="steam-key-clear">清除 Key</button>
        <button class="btn primary" id="steam-key-save">保存并同步游戏库</button>
      </div>
    </div>
  `;
  openModal(t('Steam Web API Key'), html, true);
  const keyVal = () => { const el = $('#steam-key-input'); return el ? el.value.trim() : ''; };
  $('#steam-key-open').onclick = () => {
    api.openUrl('https://steamcommunity.com/dev/apikey');
    toast(t('已在系统浏览器打开 Steam Web API Key 页面，请登录同一账号并复制 Key'));
  };
  $('#steam-key-clear').onclick = async () => {
    const r = await api.pcSteamSave(steamid, '');
    if (!r || !r.ok) { toast((r && r.error) || t('清除失败')); return; }
    closeModal();
    toast(t('已清除 Web API Key'));
    await loadPcStatus();
  };
  $('#steam-key-save').onclick = async () => {
    const key = keyVal();
    if (!key) { toast(t('请先填写 Web API Key')); return; }
    const b = $('#steam-key-save');
    if (b) { b.disabled = true; b.textContent = t('正在校验…'); }
    try {
      const v = await api.pcSteamVerifyKey(key, steamid);
      if (v && v.valid === false) {
        toast(v.reason || t('Web API Key 无效'));
        return;
      }
      const r = await api.pcSteamSave(steamid, key);
      if (!r || !r.ok) { toast((r && r.error) || t('保存失败')); return; }
      closeModal();
      toast(t('已保存 Web API Key') + (v && v.name ? '（' + v.name + '）' : '') + t('，正在同步游戏库…'));
      await loadPcStatus();
      pcSyncLibrary();
    } catch (e) { toast(t('校验失败：') + (e && e.message || e)); }
    finally { if (b && b.isConnected) { b.disabled = false; b.textContent = t('保存并同步游戏库'); } }
  };
  const input = $('#steam-key-input');
  if (input) input.value = s.apiKey || '';
  setFocus(focusables()[0]);
}

// Steam 登录：不弹框，直接打开系统浏览器的 Steam 官方登录页，回调成功后自动保存并同步
async function startSteamLoginDirect() {
  toast(t('已在系统浏览器打开 Steam 登录页，完成后将自动返回'));
  let r;
  try { r = await api.pcSteamLogin(''); }
  catch (e) { toast(t('Steam 登录失败：') + ((e && e.message) || e)); return; }
  if (!r || !r.ok) { toast((r && r.error) || t('登录未完成')); return; }
  toast(t('已登录 Steam：') + (r.name || r.steamid || '') +
    (r.hasApiKey ? t(' · 已保存 Web API Key') : ''));
  await loadPcStatus();
  if (!(storeUI.pc.status && storeUI.pc.status.steam && storeUI.pc.status.steam.hasApiKey)) {
    toast(t('已登录 Steam，填写 Web API Key 后即可同步游戏库'));
    openSteamKeyModal();
    return;
  }
  pcSyncLibrary();
}

// Epic 登录：不弹框，打开内置浏览器窗口完成官方授权，自动读取授权码并同步游戏库
let epicLoginBusy = false;
async function startEpicLoginDirect() {
  if (epicLoginBusy) return;
  epicLoginBusy = true;
  toast(t('已打开内置 Epic 登录窗口，完成授权后自动登录'));
  let r;
  try { r = await api.pcEpicLogin(); }
  catch (e) { toast(t('Epic 登录失败：') + ((e && e.message) || e)); return; }
  finally { epicLoginBusy = false; }
  if (r && r.canceled) { toast(t('已取消 Epic 登录')); return; }
  if (!r || !r.ok) { toast((r && r.error) || t('登录未完成')); return; }
  toast(t('已登录 Epic：') + (r.name || r.accountId || '') +
    (r.hasApiKey ? t(' · 已保存 Web API Key') : ''));
  await loadPcStatus();
  pcSyncLibrary();
}

function openPcLogin(platform) {
  if (platform === 'steam') { startSteamLoginDirect(); return; }
  startEpicLoginDirect();
}

async function pcSyncLibrary() {
  let timer = 0;
  try {
    toast(t('已开始抓取，可继续浏览其它页面'));
    timer = setInterval(async () => {
      try { storeUI.pc.status = await api.pcStatus(); renderPcStatus(); } catch (e) { /* ignore */ }
    }, 700);
    const r = await api.pcSync();
    await loadPcStatus();
    const s = storeUI.pc.status && storeUI.pc.status.steam;
    const firstErr = (r && r.errors && r.errors[0]) || (r && r.error) || '';
    if (!r || !r.ok) toast(t('抓取失败：') + ((r && r.error) || t('同步失败')));
    else toast(t('游戏库更新完成') + (firstErr ? '（' + firstErr + '）' : ''));
    if (s && s.loggedIn && /Web API Key|Steam|游戏详情/i.test(firstErr)) {
      toast(t('Steam 同步遇到问题，可填写或更换 Web API Key 后重试'));
      openSteamKeyModal();
    }
    loadPcList();
  } catch (e) { toast(t('抓取失败：') + e.message); }
  finally { clearInterval(timer); }
}

const PC_DL_ACTIVE = ['queued', 'preparing', 'downloading-tool', 'unpacking-tool', 'analyzing',
  'downloading', 'verifying', 'connecting', 'media', 'installing', 'need_guard'];
function pcDlPhaseName(phase) {
  return {
    queued: t('准备中…'), preparing: t('准备中…'), 'downloading-tool': t('正在下载内置下载引擎…'),
    'unpacking-tool': t('正在解压下载引擎…'), analyzing: t('正在分析游戏文件…'),
    connecting: t('正在连接平台…'), downloading: t('正在下载游戏…'), verifying: t('正在校验与安装…'),
    media: t('正在下载封面与资料…'), installing: t('正在安装…'),
    need_steam_auth: t('需要 Steam 账号'), need_guard: t('需要 Steam Guard 验证码'),
    done: t('已完成'), error: t('下载失败'), canceled: t('已取消')
  }[phase] || t('处理中…');
}
function pcDlBarHtml(job) { return dlBarHtml(Object.assign({ source: 'pc' }, job)); }
function pcFindJob(id) { return storeUI.pc.jobs.find(j => j.id === id) || null; }
function pcActiveJobs() { return storeUI.pc.jobs.filter(j => PC_DL_ACTIVE.includes(j.phase)); }
function pcStartPoll() { dlStartPoll(); }

function pcRenderDetailJob() {
  const state = $('#pc-dl-state');
  const actions = $('#pc-dl-actions');
  const item = storeUI.pc.detailItem;
  if (!state || !actions || !item) return;
  const j = pcFindJob(storeUI.pc.activeJob);
  if (!j) {
    const btnLabel = item.inLibrary ? t('检测并更新资料') : (item.installed ? t('加入游戏库') : t('下载游戏并入库'));
    const multi = !item.installed && !item.inLibrary && (item.sources || []).length > 1;
    const idleKey = 'idle|' + item.id + '|' + btnLabel + '|' + multi;
    if (state.dataset.boundKey !== 'idle') {
      state.dataset.boundKey = 'idle';
      state.innerHTML = '';
    }
    if (actions.dataset.boundKey === idleKey) return;
    actions.dataset.boundKey = idleKey;
    if (multi) {
      actions.innerHTML = '<div class="modal-actions"><button class="btn" id="pc-dl-steam">从 Steam 下载</button>' +
        '<button class="btn primary" id="pc-dl-epic">从 Epic 下载</button></div>';
      $('#pc-dl-steam').onclick = () => startPcDownload(item, { platform: 'steam' });
      $('#pc-dl-epic').onclick = () => startPcDownload(item, { platform: 'epic' });
    } else {
      actions.innerHTML = '<div class="modal-actions"><button class="btn primary" id="pc-dl-go">' + btnLabel + '</button></div>';
      $('#pc-dl-go').onclick = () => startPcDownload(item);
    }
    return;
  }
  const actKey = j.id + '|' + j.phase + '|' + item.id +
    (j.phase === 'need_steam_auth' ? '|' + ((storeUI.pc.steamCreds && storeUI.pc.steamCreds.username) || '') : '');
  const rebuildActions = actions.dataset.boundKey !== actKey;
  if (rebuildActions) actions.dataset.boundKey = actKey;
  if (j.phase === 'need_steam_auth') {
    const c = storeUI.pc.steamCreds || {};
    const formKey = 'form|' + j.id + '|' + j.phase + '|' + (c.username || '');
    if (state.dataset.boundKey === formKey) return;
    state.dataset.boundKey = formKey;
    state.innerHTML = '<div class="pc-login-form">' +
      '<p class="hint">' + (c.username
        ? t('已加密记住上次填写的 Steam 下载凭据，可使用内置引擎下载；也可改用本机已登录的 Steam 客户端免填下载。')
        : t('未检测到本机 Steam 客户端，可填写 Steam 账号密码使用内置下载引擎，凭据加密保存在本机。')) + '</p>' +
      '<label>Steam 账号<input id="pc-dl-user" type="text" data-input="text" autocomplete="off" placeholder="Steam 登录名" value="' + escapeAttr(c.username || '') + '"></label>' +
      '<label>密码<input id="pc-dl-pass" type="password" data-input="text" autocomplete="off" placeholder="加密保存在本机，仅用于内置下载" value="' + escapeAttr(c.password || '') + '"></label>' +
      '<label>Steam Guard 验证码（选填）<input id="pc-dl-guard" type="text" data-input="text" autocomplete="off" placeholder="开启手机令牌时留空，稍后按提示输入"></label>' +
      '<label>安装目录（选填）<input id="pc-dl-dir" type="text" data-input="text" placeholder="留空则自动使用下载目录/Games"></label>' +
      '</div>';
    if (rebuildActions) {
      actions.innerHTML = '<div class="modal-actions">' +
        '<button class="btn" id="pc-dl-steam-client">' + t('用本机 Steam 客户端下载') + '</button>' +
        (c.username ? '<button class="btn" id="pc-dl-creds-clear">' + t('清除已记住凭据') + '</button>' : '') +
        '<button class="btn" id="pc-dl-back">' + t('返回') + '</button>' +
        '<button class="btn primary" id="pc-dl-go">' + t('开始下载并入库') + '</button></div>';
      $('#pc-dl-back').onclick = () => {
        storeUI.pc.jobs = storeUI.pc.jobs.filter(x => x.id !== j.id);
        storeUI.dl.jobs = storeUI.dl.jobs.filter(x => x.id !== j.id);
        storeUI.pc.activeJob = '';
        pcRenderDetailJob();
        setFocus(focusables()[0]);
      };
      if ($('#pc-dl-creds-clear')) $('#pc-dl-creds-clear').onclick = async () => {
        storeUI.pc.steamCreds = null;
        await api.pcSteamCredsClear().catch(() => {});
        pcRenderDetailJob();
        setFocus($('#pc-dl-user'));
      };
      if ($('#pc-dl-steam-client')) $('#pc-dl-steam-client').onclick = async () => {
        const app = (item.apps || []).find(a => a.source === 'steam' && a.appId);
        if (!app) { toast(t('这款游戏没有 Steam 下载条目')); return; }
        let r;
        try { r = await api.pcSteamClientInstall(app.appId, item.name); }
        catch (e) { toast(t('唤起 Steam 客户端失败：') + (e && e.message || e)); return; }
        if (r && r.ok) {
          if (r.job) dlAddJob('pc', { id: r.job, name: item.name, phase: 'queued',
            step: t('已唤起 Steam 客户端，等待下载开始…'), progress: 0, platform: 'steam-client' });
          toast(t('已唤起本机 Steam 客户端下载，进度可在下载管理中查看，完成后自动入库'));
          closeModal();
          return;
        }
        if (r && r.needLogin) {
          let o = null;
          try { o = await api.pcSteamClientOpen(); } catch (e) { /* ignore */ }
          toast(o && o.ok ? t('已打开 Steam 客户端，请登录后重新点击下载') : ((r && r.error) || t('请先登录本机 Steam 客户端')));
          return;
        }
        toast((r && r.error) || t('无法使用本机 Steam 客户端下载'));
      };
      $('#pc-dl-go').onclick = () => startPcDownload(item, {
        platform: 'steam', username: $('#pc-dl-user').value.trim(), password: $('#pc-dl-pass').value,
        guardCode: $('#pc-dl-guard').value.trim(), baseDir: $('#pc-dl-dir').value.trim()
      });
    }
    return;
  }
  if (j.phase === 'need_guard') {
    const guardKey = 'guard|' + j.id;
    if (state.dataset.boundKey === guardKey) return;
    state.dataset.boundKey = guardKey;
    state.innerHTML = pcDlBarHtml(j) +
      '<div class="pc-login-form"><label>Steam Guard 验证码<input id="pc-dl-guard-in" type="text" data-input="text" autocomplete="off" placeholder="输入手机令牌或邮箱验证码"></label></div>';
    if (rebuildActions) {
      actions.innerHTML = '<div class="modal-actions"><button class="btn" id="pc-dl-cancel">取消</button>' +
        '<button class="btn primary" id="pc-dl-guard-go">提交验证码</button></div>';
      $('#pc-dl-guard-go').onclick = async () => {
        const code = $('#pc-dl-guard-in').value.trim();
        if (!code) return;
        await api.pcSteamGuard(j.id, code);
        j.phase = 'downloading';
        pcRenderDetailJob();
      };
      $('#pc-dl-cancel').onclick = () => pcCancelJob(j.id);
    }
    return;
  }
  state.dataset.boundKey = 'bar|' + j.id;
  state.innerHTML = pcDlBarHtml(j) + (j.error ? '<p class="hint">' + escapeAttr(j.error) + '</p>' : '');
  if (rebuildActions) {
    if (j.phase === 'done') {
      actions.innerHTML = '<div class="modal-actions"><button class="btn primary" id="pc-dl-close">完成</button></div>';
      $('#pc-dl-close').onclick = closeModal;
    } else if (j.phase === 'error' || j.phase === 'canceled') {
      actions.innerHTML = '<div class="modal-actions"><button class="btn" id="pc-dl-back">返回</button>' +
        '<button class="btn primary" id="pc-dl-retry">重试下载</button></div>';
      $('#pc-dl-back').onclick = () => { storeUI.pc.activeJob = ''; pcRenderDetailJob(); setFocus(focusables()[0]); };
      $('#pc-dl-retry').onclick = () => { storeUI.pc.activeJob = ''; pcRenderDetailJob(); startPcDownload(item); };
    } else {
      actions.innerHTML = '<div class="modal-actions"><button class="btn" id="pc-dl-cancel">取消下载</button>' +
        '<button class="btn" id="pc-dl-queue">查看下载队列</button></div>';
      $('#pc-dl-cancel').onclick = () => pcCancelJob(j.id);
      $('#pc-dl-queue').onclick = openDownloads;
    }
  }
}

async function pcCancelJob(id) {
  try { await api.pcCancelDownload(id); } catch (e) { /* ignore */ }
  const j = pcFindJob(id);
  if (j) { j.phase = 'canceled'; j.step = t('已取消下载'); }
  pcRenderDetailJob();
  dlRenderDownloadsModal();
  renderPcAccounts();
}

async function pcBeginDownload(item, opt) {
  storeUI.pc.jobs = storeUI.pc.jobs.filter(j => !String(j.id).startsWith('need-auth-'));
  storeUI.dl.jobs = storeUI.dl.jobs.filter(j => !String(j.id).startsWith('need-auth-'));
  const job = { id: 'pending-' + Date.now(), name: item.name, phase: 'preparing',
    step: t('正在准备内置下载引擎…'), progress: 0 };
  dlAddJob('pc', job);
  storeUI.pc.activeJob = job.id;
  pcRenderDetailJob();
  let r;
  try { r = await api.pcDownload(item.id, opt || {}); }
  catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) {
    job.phase = 'error'; job.error = (r && r.error) || t('启动下载失败');
    pcRenderDetailJob();
    return;
  }
  job.id = r.job;
  job.phase = 'queued';
  if (r.platform) job.platform = r.platform;
  dlStartPoll();
  pcRenderDetailJob();
  renderPcAccounts();
  closeModal();
  toast(t('正在下载 ') + item.name + t(' 游戏，请到下载管理中查看'));
}

async function startPcDownload(item, opt) {
  if (item.installed || item.inLibrary) {
    const state = $('#pc-dl-state');
    if (state) state.textContent = t('正在检测本地安装…');
    let r;
    try { r = await api.pcImportInstalled(item.id); }
    catch (e) { r = { ok: false, error: e.message }; }
    if (!r || !r.ok) {
      if (state) state.textContent = t('操作失败：') + ((r && r.error) || t('未知错误'));
      return;
    }
    const job = { id: r.job, name: item.name, phase: 'media', step: t('正在加入游戏库并下载资料…'), progress: 0 };
    dlAddJob('pc', job);
    storeUI.pc.activeJob = job.id;
    pcRenderDetailJob();
    closeModal();
    toast(t('正在将 ') + item.name + t(' 加入游戏库，请到下载管理中查看'));
    return;
  }
  // Steam 下载：优先复用本机已登录的 Steam 客户端；否则使用本机加密记住的凭据
  await loadPcSteamCreds();
  opt = Object.assign({}, opt || {});
  const steamApp = (item.apps || []).find(a => a.source === 'steam' && a.appId);
  const epicApp = (item.apps || []).find(a => a.source === 'epic' && (a.appName || a.appId));
  const pickEpic = opt.platform === 'epic' ||
    (opt.platform !== 'steam' && epicApp && (!steamApp ||
      (storeUI.pc.status && storeUI.pc.status.epic && storeUI.pc.status.epic.loggedIn)));
  // Epic 下载：不再使用内置引擎，直接复用本机 Epic 客户端登录态与下载队列
  if (pickEpic) {
    let es = null;
    try { es = await api.pcEpicClientStatus(); } catch (e) { /* ignore */ }
    if (es && es.installed && epicApp) {
      if (!es.loggedIn) {
        toast(t('请先在设置 - 数据管理中登录 Epic 账号，再下载游戏'));
        return;
      }
      let r = null;
      try { r = await api.pcEpicClientInstall(epicApp, item.name); } catch (e) { /* ignore */ }
      if (r && r.ok) {
        const job = { id: r.job, name: item.name, phase: 'queued',
          step: t('已唤起 Epic 客户端，等待下载开始…'), progress: 0, platform: 'epic-client' };
        dlAddJob('pc', job);
        closeModal();
        toast(t('已唤起本机 Epic 客户端下载，进度可在下载管理中查看，完成后自动入库'));
        return;
      }
      toast((r && r.error) || t('唤起 Epic 客户端失败'));
      return;
    }
    toast((es && es.error) || t('未检测到本机 Epic 客户端，请先安装 Epic Games Launcher'));
    return;
  }
  const pickSteam = opt.platform === 'steam' ||
    (steamApp && (!epicApp || !(storeUI.pc.status && storeUI.pc.status.epic && storeUI.pc.status.epic.loggedIn)));
  if (pickSteam && !opt.username && storeUI.pc.steamCreds) Object.assign(opt, storeUI.pc.steamCreds);
  if (pickSteam && !opt.username) {
    // 默认复用本机 Steam 客户端登录态下载，不再弹出填写账号密码的表单
    let cs = null;
    try { cs = await api.pcSteamClientStatus(); } catch (e) { /* ignore */ }
    if (cs && cs.installed && steamApp) {
      if (!cs.loggedIn) {
        try { await api.pcSteamClientOpen(); } catch (e) { /* ignore */ }
        toast(t('已打开 Steam 客户端，请登录后重新点击下载，无需填写账号密码'));
        return;
      }
      let r = null;
      try { r = await api.pcSteamClientInstall(steamApp.appId, item.name); } catch (e) { /* ignore */ }
      if (r && r.ok) {
        const job = { id: r.job, name: item.name, phase: 'queued',
          step: t('已唤起 Steam 客户端，等待下载开始…'), progress: 0, platform: 'steam-client' };
        dlAddJob('pc', job);
        closeModal();
        toast(t('已唤起本机 Steam 客户端下载，进度可在下载管理中查看，完成后自动入库'));
        return;
      }
      if (r && r.needLogin) {
        try { await api.pcSteamClientOpen(); } catch (e) { /* ignore */ }
        toast(t('已打开 Steam 客户端，请登录后重新点击下载，无需填写账号密码'));
        return;
      }
      toast((r && r.error) || t('唤起 Steam 客户端失败'));
      return;
    }
    // 未安装 Steam 客户端时，才回退到内置下载引擎的凭据表单
    const j = { id: 'need-auth-' + Date.now(), name: item.name, phase: 'need_steam_auth',
      step: t('未检测到本机 Steam 客户端，请填写 Steam 账号密码使用内置下载') };
    dlAddJob('pc', j);
    storeUI.pc.activeJob = j.id;
    pcRenderDetailJob();
    setFocus($('#pc-dl-user'));
    return;
  }
  if (opt.username && opt.password) {
    storeUI.pc.steamCreds = { username: opt.username, password: opt.password };
    try {
      const sr = await api.pcSteamCredsSave(opt.username, opt.password);
      if (sr && sr.ok === false) toast(t('记住 Steam 下载凭据失败：') + (sr.error || t('系统加密不可用')) + t('，本次仍可继续下载'));
    } catch (e) { toast(t('记住 Steam 下载凭据失败，本次仍可继续下载')); }
  }
  await pcBeginDownload(item, opt);
}

function openPcDetail(idx) {
  const it = storeUI.pc.items[idx];
  if (!it) return;
  const cover = storeUI.pc.coverCache[it.cover] || '';
  const badges = (it.sources || []).map(s => '<span class="pc-badge ' + s + '">' + (s === 'steam' ? 'Steam' : 'Epic') + '</span>').join('');
  const note = it.inLibrary
    ? t('这款游戏已在游戏库中，可点击「检测并更新资料」重新核对本地安装与游戏资料。')
    : (it.installed
      ? t('本地已检测到安装，点击「加入游戏库」直接入库并下载封面与简介。')
      : t('点击「下载游戏并入库」将复用本机 Steam 客户端登录状态（Steam 游戏）或本机 Epic 客户端（Epic 游戏）下载，可实时查看进度，完成后自动加入游戏库。'));
  storeUI.pc.detailItem = it;
  storeUI.pc.activeJob = '';
  openModal(it.name || t('游戏详情'), `
    <div class="store-detail">
      <div class="store-detail-cover">${cover ? '<img src="' + escapeAttr(cover) + '" alt="">' : '<div class="store-thumb-ph big">' + storeThumbIcon('pc') + '</div>'}</div>
      <div class="store-detail-info">
        <div class="store-detail-meta">${badges}</div>
        <p class="hint">${escapeAttr(note)}</p>
        <div class="store-dl-state" id="pc-dl-state"></div>
        <div id="pc-dl-actions"></div>
      </div>
    </div>
  `, true);
  pcRenderDetailJob();
  setFocus(focusables()[0]);
}

/* ---------- 模拟器配置：左核心类别 + 右当前核心 / 其他可下载核心 ---------- */
const CORE_CAT_FALLBACK = [
  ['arcade', '街机'], ['nes', '红白机'], ['snes', '超级任天堂'], ['md', '世嘉 MD'],
  ['gb', 'Game Boy'], ['gba', 'GBA'], ['n64', '任天堂 64'], ['nds', '任天堂 DS'],
  ['psx', 'PlayStation'], ['psp', 'PSP'], ['pce', 'PC Engine'], ['dos', 'DOS 电脑']
];
let selectedCoreCat = 'arcade';
let coresStatusCache = null;
let coresPoll = null;
let coreJobTarget = null;

const CORE_CHIP_ICO = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/></svg>';

function corePlatforms() {
  const st = coresStatusCache;
  if (st && Array.isArray(st.platforms) && st.platforms.length) return st.platforms;
  return CORE_CAT_FALLBACK.map(([id, name]) => ({ id, name, default: '', cores: [] }));
}

function coreDownloading(id) {
  if (!id) return false;
  if (coreJobTarget && coreJobTarget.core === id) return true;
  const jobs = (coresStatusCache && coresStatusCache.jobs) || {};
  return Object.values(jobs).some(j => j.core === id && ['downloading', 'extracting'].includes(j.phase));
}

function coreState(c) {
  if (!c) return 'missing';
  if (coreDownloading(c.id)) return 'downloading';
  if (c.complete && c.upToDate) return 'ready';
  if (c.exists && !c.complete) return 'partial';
  return 'missing';
}

function coreStateLabel(s) {
  return s === 'ready' ? t('已安装') : s === 'partial' ? t('待补齐') : s === 'downloading' ? t('下载中') : t('未下载');
}

function coreActionLabel(s) {
  return s === 'ready' ? t('设为当前') : s === 'partial' ? t('补齐') : s === 'downloading' ? t('下载中') : t('下载');
}

function renderEmuPanel() {
  const list = $('#emu-list'), rows = $('#emu-rows'), nameEl = $('#emu-detail-name'), subEl = $('#emu-detail-sub');
  if (!list || !rows) return;
  const platforms = corePlatforms();
  if (!platforms.some(p => p.id === selectedCoreCat)) selectedCoreCat = platforms[0].id;
  list.innerHTML = platforms.map(p => {
    const active = p.cores.find(c => c.id === p.default) || p.cores[0];
    const activeName = active ? active.id : '—';
    const ast = coreState(active);
    return '<button class="emu-card' + (p.id === selectedCoreCat ? ' active' : '') + '" data-cat="' + escapeAttr(p.id) + '">'
      + '<span class="emu-cat-ico">' + CORE_CHIP_ICO + '</span>'
      + '<span class="emu-txt"><span class="emu-name">' + escapeAttr(p.name) + '</span>'
      + '<span class="emu-ver">' + escapeAttr(activeName) + ' · ' + coreStateLabel(ast) + '</span></span>'
      + '<span class="emu-arrow" aria-hidden="true">›</span>'
      + '</button>';
  }).join('');
  const plat = platforms.find(p => p.id === selectedCoreCat) || platforms[0];
  const active = plat.cores.find(c => c.id === plat.default) || plat.cores[0];
  const activeState = coreState(active);
  if (nameEl) nameEl.textContent = active ? active.id : '—';
  if (subEl) {
    subEl.innerHTML = '<span class="emu-cat-tag">' + escapeAttr(plat.name) + '</span>'
      + '<span class="core-badge ' + activeState + '">' + coreStateLabel(activeState) + '</span>'
      + (active && active.size ? '<span class="emu-ver">' + (active.size / 1048576).toFixed(1) + ' MB</span>' : '');
  }
  const others = plat.cores.filter(c => !active || c.id !== active.id);
  const shown = others.length ? others : plat.cores;
  rows.innerHTML = shown.map(c => {
    const s = coreState(c);
    return '<button class="emu-row" data-pid="' + escapeAttr(plat.id) + '" data-core="' + escapeAttr(c.id) + '" data-state="' + s + '">'
      + '<span class="emu-row-ico">' + CORE_CHIP_ICO + '</span>'
      + '<span class="emu-row-label">' + escapeAttr(c.id) + '<span class="core-badge ' + s + '">' + coreStateLabel(s) + '</span></span>'
      + '<span class="emu-row-val">' + coreActionLabel(s) + '</span>'
      + '<span class="emu-row-arrow" aria-hidden="true">›</span>'
      + '</button>';
  }).join('');
  $$('#emu-list .emu-card').forEach(b => {
    b.onclick = () => {
      if (selectedCoreCat === b.dataset.cat) return;
      selectedCoreCat = b.dataset.cat;
      renderEmuPanel();
      const card = document.querySelector('#emu-list .emu-card.active');
      if (card) setFocus(card);
    };
  });
  $$('#emu-rows .emu-row').forEach(b => {
    b.onclick = () => activateCore(b.dataset.pid, b.dataset.core, b.dataset.state);
  });
  const commonBtn = $('#cores-download-common');
  if (commonBtn) commonBtn.onclick = () => downloadCoreList([], t('开始下载常用内核'));
  const catBtn = $('#cores-download-cat');
  if (catBtn) catBtn.onclick = () => downloadCoreList(plat.cores.map(c => c.id), t('开始下载本类别内核'));
}

function renderRuntimeStatus(st) {
  const badge = $('#cores-rt-badge'), text = $('#cores-rt-text'), btn = $('#cores-rt-btn');
  if (!badge || !text || !btn) return;
  const rt = (st && st.runtime) || {};
  const job = rt.job || null;
  let state = 'missing', label = t('未安装'), desc = 'RetroArch ' + (rt.version || '') + ' · ' + label;
  let act = t('安装运行环境'), busy = false, reinstall = false;
  if (job && job.phase === 'error') {
    label = t('安装失败');
    desc = String(job.error || t('安装失败')).slice(0, 100);
    act = t('重试');
    reinstall = true;
  } else if (job && ['downloading', 'extracting'].includes(job.phase)) {
    state = 'downloading';
    label = job.phase === 'extracting' ? t('解压中') : t('下载中');
    const mb = job.total ? ' · ' + (job.got / 1048576).toFixed(1) + ' / ' + (job.total / 1048576).toFixed(1) + ' MB' : '';
    desc = t('安装运行环境') + mb;
    act = label; busy = true;
  } else if (rt.ok) {
    state = 'ok'; label = t('已安装');
    desc = t('运行环境正常 · ') + 'RetroArch ' + (rt.version || '1.22.2');
    act = t('重新安装'); reinstall = true;
  }
  badge.className = 'core-badge ' + state;
  badge.textContent = label;
  text.textContent = desc;
  text.title = desc;
  btn.textContent = act;
  btn.disabled = busy;
  btn.onclick = () => installRuntimeUi(reinstall);
}

async function installRuntimeUi(force) {
  const btn = $('#cores-rt-btn');
  if (btn) btn.disabled = true;
  let r;
  try { r = await api.coresInstallRuntime(!!force); }
  catch (e) { r = { ok: false, error: e.message }; }
  if (r && r.ok === false) {
    if (btn) btn.disabled = false;
    toast(t('安装失败：') + (r.error || t('未知错误')));
    await loadCoresPanel();
    return;
  }
  if (r && r.job) {
    toast(t('开始安装 RetroArch 运行环境'));
    coresProgressShow(r.job);
    return;
  }
  if (btn) btn.disabled = false;
  if (r && r.ok) toast(t('RetroArch 已是最新'));
  await loadCoresPanel();
}

async function downloadCoreList(list, msg) {
  coreJobTarget = null;
  const r = await api.coresDownloadMany(list, false);
  if (r && r.job) { toast(msg); coresProgressShow(r.job); }
  else toast(t('下载失败：') + ((r && r.error) || t('未知错误')));
}

async function activateCore(pid, core, state) {
  if (!pid || !core) return;
  if (state === 'ready') {
    const r = await api.coresSetDefault(pid, core);
    if (r && r.ok) { toast(t('当前核心已切换为') + ' ' + core); await loadCoresPanel(); }
    else toast(t('设置失败：') + ((r && r.error) || t('未知错误')));
    return;
  }
  coreJobTarget = { pid, core };
  renderEmuPanel();
  const r = await api.coresDownload(core, state === 'partial');
  if (r && r.job) coresProgressShow(r.job);
  else {
    coreJobTarget = null;
    toast(t('下载失败：') + ((r && r.error) || t('未知错误')));
  }
}

function openCoresModal() {
  const tpl = $('#cores-modal-tpl');
  if (!tpl) return;
  openModal(t('内核管理'), tpl.innerHTML, true);
  $('#cores-refresh').onclick = loadCoresPanel;
  $('#cores-download-common').onclick = async () => {
    const r = await api.coresDownloadMany([], false);
    if (r && r.job) { toast(t('开始下载常用内核')); coresProgressShow(r.job); }
    else toast(t('下载失败：') + ((r && r.error) || t('未知错误')));
  };
  loadCoresPanel();
}

function coresProgressShow(jobId) {
  globalDlRegister(jobId);
  const box = $('#cores-progress');
  if (!box) return;
  box.classList.remove('hidden');
  let ticks = 0;
  const tick = async () => {
    try {
      const p = await api.coresProgress(jobId);
      if (!p || p.phase === 'unknown') return;
      const pct = p.total ? Math.round((p.got || 0) / p.total * 100) : 0;
      const bar = $('#cores-bar'), pctEl = $('#cores-pct'), stageEl = $('#cores-stage');
      if (bar) bar.style.width = Math.min(100, pct) + '%';
      if (pctEl) pctEl.textContent = pct + '%';
      if (stageEl) {
        const phase = p.phase === 'downloading' ? t('下载中') : p.phase === 'extracting' ? t('解压中') : '';
        const name = p.core && p.core !== '批量' ? p.core : '';
        stageEl.textContent = name + (name && phase ? ' · ' : '') + phase;
      }
      if ((ticks === 1 || ticks % 3 === 0) && p.phase !== 'done' && p.phase !== 'error') {
        try {
          coresStatusCache = await api.coresStatus();
          renderEmuPanel();
          renderRuntimeStatus(coresStatusCache);
        } catch (e) { /* ignore */ }
      }
      if (p.phase === 'done' || p.phase === 'error') {
        clearTimeout(coresPoll);
        setTimeout(() => { if (box) box.classList.add('hidden'); }, 1200);
        if (p.phase === 'done' && coreJobTarget) {
          const target = coreJobTarget;
          coreJobTarget = null;
          try { await api.coresSetDefault(target.pid, target.core); } catch (e) { /* ignore */ }
        } else if (p.phase === 'error') coreJobTarget = null;
        loadCoresPanel();
        if (p.phase === 'error') toast(t('内核下载失败：') + (p.error || t('未知错误')));
        else toast(t('内核下载完成'));
        return;
      }
      coresPoll = setTimeout(tick, 400);
    } catch (e) { /* ignore */ }
  };
  clearTimeout(coresPoll);
  tick();
}

function syncStoreSourceInput() {
  const desc = $('#ss-url-desc');
  if (!desc) return;
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  const info = storeSourceInfo(src);
  desc.textContent = info ? (info.name + ' · ' + info.url) : (src || t('未设置'));
  desc.title = src || '';
}

async function loadCoresPanel() {
  const env = $('#cores-env'), list = $('#cores-list');
  let st;
  try { st = await api.coresStatus(); }
  catch (e) {
    if (env) env.textContent = t('无法读取内核状态：') + e.message;
    renderRuntimeStatus(null);
    renderEmuPanel();
    return;
  }
  coresStatusCache = st;
  renderRuntimeStatus(st);
  renderEmuPanel();
  if (!env || !list) return;
  if (st && st.runtime) {
    const ok = !!st.runtime.ok;
    env.textContent = ok ? t('运行环境正常 · ') + 'RetroArch ' + (st.version || '—') : t('运行环境异常') + ' · RetroArch';
    env.className = 'set-row-desc core-env-tag ' + (ok ? 'ok' : 'err');
  }
  if (!st || !st.platforms) { list.innerHTML = ''; return; }
  let html = '';
  for (const p of st.platforms) {
    const active = p.cores.find(c => c.id === p.default) || p.cores[0];
    const ready = active && active.complete && active.upToDate;
    const partial = active && active.exists && !active.complete;
    const badge = ready ? 'ok' : partial ? 'partial' : 'missing';
    const badgeText = ready ? t('已安装') : partial ? t('待补齐') : t('未下载');
    const sub = ready && active.version ? active.version : p.id;
    const opts = p.cores.map(c => '<option value="' + escapeAttr(c.id) + '"' + (c.id === p.default ? ' selected' : '') + '>' + escapeAttr(c.id) + (c.exists ? ' ✓' : '') + '</option>').join('');
    html += '<div class="set-row core-row' + (ready ? ' ready' : '') + '">'
      + '<div class="set-row-info">'
      + '<div class="row-label">' + escapeAttr(p.name) + '<span class="core-badge ' + badge + '">' + badgeText + '</span></div>'
      + '<div class="set-row-desc">' + escapeAttr(sub) + '</div>'
      + '</div>'
      + '<div class="set-row-ctrl core-ctrl">'
      + '<select class="core-sel" data-pid="' + escapeAttr(p.id) + '">' + opts + '</select>'
      + '<button class="btn core-dl" data-core="' + escapeAttr(active ? active.id : '') + '" data-force="1">' + (ready ? t('更新') : (partial ? t('补齐') : t('下载'))) + '</button>'
      + '</div>'
      + '</div>';
  }
  list.innerHTML = html;
  // 事件
  $$('#cores-list .core-sel').forEach(sel => {
    sel.onchange = async () => {
      const r = await api.coresSetDefault(sel.dataset.pid, sel.value);
      if (r && r.ok) { toast(t('默认内核已更新')); loadCoresPanel(); }
      else toast(t('设置失败：') + ((r && r.error) || t('未知错误')));
    };
  });
  $$('#cores-list .core-dl').forEach(b => {
    b.onclick = async () => {
      const core = b.dataset.core;
      if (!core) return;
      b.disabled = true;
      const r = await api.coresDownload(core, b.dataset.force === '1');
      if (r && r.job) coresProgressShow(r.job);
      else if (r && r.ok) { b.disabled = false; toast(t('内核「') + core + t('」已是最新')); loadCoresPanel(); }
      else { b.disabled = false; toast(t('下载失败：') + ((r && r.error) || t('未知错误'))); }
    };
  });
}

let resetCountdownTimer = null;
function clearResetCountdown() {
  if (resetCountdownTimer) { clearInterval(resetCountdownTimer); resetCountdownTimer = null; }
}

function openModal(title, html, wide) {
  focusBeforeModal = focusEl;
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  const box = $('#modal .modal-box');
  if (box) { box.classList.remove('map-modal', 'disclaimer-modal'); box.classList.toggle('wide', !!wide); }
  $('#modal').classList.remove('hidden');
  clearFocus();
  setFocus(focusables()[0]);
}

function closeModal() {
  clearResetCountdown();
  padTestOpen = false;
  padTestBHoldStart = 0;
  mapDraft = null;
  emuMapDraft = null;
  mapTab = null;
  smPicker = null;
  keyCapture = null;
  vkState = null;
  $('#modal').classList.add('hidden');
  $('#modal-body').innerHTML = '';
  const back = focusBeforeModal && isShown(focusBeforeModal) ? focusBeforeModal : defaultFocus();
  focusBeforeModal = null;
  clearFocus();
  setFocus(back);
}

// 本地导入：扩展名 -> 平台（与 lib/retroarch.js 的 12 个平台一致，其余按 PC 启动）
const IMPORT_EXT_PLATFORM = {
  exe: 'pc', bat: 'pc', cmd: 'pc', lnk: 'pc',
  zip: 'arcade', '7z': 'arcade',
  nes: 'nes', fds: 'nes', unf: 'nes',
  sfc: 'snes', smc: 'snes', swc: 'snes', fig: 'snes',
  md: 'md', gen: 'md',
  gb: 'gb', gbc: 'gb', sgb: 'gb',
  gba: 'gba',
  n64: 'n64', z64: 'n64', v64: 'n64',
  nds: 'nds', dsi: 'nds',
  cue: 'psx', bin: 'psx', chd: 'psx', pbp: 'psx', toc: 'psx', m3u: 'psx',
  iso: 'psp', cso: 'psp',
  pce: 'pce', sgx: 'pce'
};
const IMPORT_PLATFORM_OPTIONS = [
  ['pc', 'PC'], ['arcade', '街机'], ['nes', '红白机'], ['snes', '超级任天堂'],
  ['md', '世嘉 MD'], ['gb', 'Game Boy'], ['gba', 'GBA'], ['n64', '任天堂 64'],
  ['nds', '任天堂 DS'], ['psx', 'PlayStation'], ['psp', 'PSP'],
  ['pce', 'PC Engine'], ['dos', 'DOS 电脑']
];
const IMPORT_PLATFORM_NAME = Object.fromEntries(IMPORT_PLATFORM_OPTIONS);
function importPlatformOf(file) {
  const ext = String(file || '').split('.').pop().toLowerCase();
  return IMPORT_EXT_PLATFORM[ext] || 'pc';
}

// 导入后按平台分流下载资料：模拟器游戏走怀旧游戏商店入库链路，PC 游戏走 PC 游戏商店入库链路
async function commitImportedGames(items) {
  const existing = new Set(games.map(g => String(g.exePath || '').toLowerCase()));
  const fresh = [];
  let dup = 0;
  for (const it of items) {
    const key = String(it.path || '').toLowerCase();
    if (!key || existing.has(key)) { dup++; continue; }
    existing.add(key);
    const plat = it.platformId || importPlatformOf(it.path);
    const g = {
      id: 'g' + Date.now() + Math.floor(Math.random() * 10000) + fresh.length,
      name: String(it.name || '').trim() || String(it.path).split(/[\\/]/).pop().replace(/\.[^.]+$/, ''),
      exePath: it.path, args: '', appId: '', cwd: '',
      platformId: plat, platform: IMPORT_PLATFORM_NAME[plat] || 'PC',
      favorite: false, lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
      addedAt: Date.now(), description: ''
    };
    games.push(g);
    fresh.push(g);
  }
  if (!fresh.length) {
    toast(t('没有新增游戏（已存在或文件无效）'));
    return;
  }
  await api.saveGames(games);
  closeModal();
  selected = 0;
  render();
  toast(t('已导入 ') + fresh.length + t(' 款游戏') +
    (dup ? (t('，跳过 ') + dup + t(' 个重复项')) : '') +
    '，' + t('正在下载资料…'), true);

  let okGames = 0, okCount = 0;
  try {
    for (let i = 0; i < fresh.length; i++) {
      toast(t('下载资料 ') + (i + 1) + '/' + fresh.length + '：' + fresh[i].name, true);
      let r;
      try { r = await api.importFetchMedia(fresh[i], settings, downloadLang()); }
      catch (e) { r = { ok: false, error: e && e.message }; }
      if (r && r.ok) { okGames++; okCount += (r.okCount || 0); }
    }
  } finally {
    // 常驻进度条必须先清除，否则后续非 sticky 提示会被 toast() 直接忽略而一直挂在底部
    hideToast();
  }
  games = await api.getGames();
  render();
  toast(t('资料下载完成：') + okGames + '/' + fresh.length + t(' 款游戏') + '，' + okCount + t(' 项素材') +
    (okGames < fresh.length ? ('，' + (fresh.length - okGames) + t(' 款未找到资料，可在详情页手动补')) : ''));
}

// 手动添加游戏：直接弹框输入名称、选择游戏文件，旁边提供批量导入入口
function openLocalImport() {
  let picked = '';
  let autoName = '';
  const platOptions = () => IMPORT_PLATFORM_OPTIONS.map(([id, label]) =>
    '<option value="' + id + '"' + (id === importPlatformOf(picked || 'a.exe') ? ' selected' : '') + '>' + escapeAttr(label) + '</option>').join('');
  openModal(t('手动添加游戏'), `
    <h2 style="font-size:14px;margin-bottom:10px">${escapeAttr(t('支持 PC 与全部怀旧游戏格式，选择后可自动下载资料'))}</h2>
    <div class="form-grid" style="grid-template-columns:1fr">
      <label>${escapeAttr(t('游戏文件'))}
        <span class="mi-file-row">
          <span id="mi-file" class="mi-file" title="">${escapeAttr(t('未选择游戏文件'))}</span>
          <button class="btn" id="mi-pick" type="button">${escapeAttr(t('选择游戏文件'))}</button>
        </span>
      </label>
      <label>${escapeAttr(t('游戏名称'))}<input id="mi-name" type="text" data-input="text" placeholder="${escapeAttr(t('游戏名称'))}"></label>
      <label>${escapeAttr(t('平台'))}<select id="mi-plat" class="mi-plat">${platOptions()}</select></label>
    </div>
    <div class="modal-actions">
      <button class="btn" id="mi-batch" type="button">${escapeAttr(t('批量导入'))}</button>
      <button class="btn" id="mi-cancel" type="button">${escapeAttr(t('取消'))}</button>
      <button class="btn primary" id="mi-save" type="button">${escapeAttr(t('导入'))}</button>
    </div>
  `);
  $('#mi-pick').onclick = async () => {
    let r;
    try { r = await api.pickImport('single'); }
    catch (e) { toast(t('导入失败：') + (e.message || t('未知错误'))); return; }
    if (!r || !r.ok || !r.files || !r.files.length) return;
    picked = r.files[0];
    const base = String(picked).split(/[\\/]/).pop();
    const nameEl = $('#mi-name');
    if (!nameEl.value.trim() || nameEl.value.trim() === autoName) {
      autoName = base.replace(/\.[^.]+$/, '');
      nameEl.value = autoName;
    }
    const fileEl = $('#mi-file');
    fileEl.textContent = base;
    fileEl.title = picked;
    $('#mi-plat').value = importPlatformOf(picked);
    setFocus(nameEl);
  };
  $('#mi-batch').onclick = () => openBatchImport();
  $('#mi-cancel').onclick = closeModal;
  $('#mi-save').onclick = async () => {
    const name = String($('#mi-name').value || '').trim();
    if (!picked) { toast(t('请填写游戏名称和选择游戏文件')); return; }
    if (!name) { toast(t('请填写游戏名称和选择游戏文件')); return; }
    const btn = $('#mi-save');
    setBtnLoading(btn, true);
    try {
      await commitImportedGames([{ name, path: picked, platformId: $('#mi-plat').value }]);
    } finally { setBtnLoading(btn, false); }
  };
  setFocus($('#mi-pick'));
}

// 批量导入：选择文件或文件夹后，列出游戏名称（可改）与游戏文件，再统一导入
function openBatchImport() {
  let pending = [];
  const renderList = () => {
    const box = $('#bi-list');
    if (!box) return;
    if (!pending.length) {
      box.innerHTML = '<div class="li-empty">' + escapeAttr(t('未找到可导入的游戏文件')) + '</div>';
      return;
    }
    box.innerHTML =
      '<div class="bi-head"><span>' + escapeAttr(t('游戏名称')) + '</span><span>' + escapeAttr(t('游戏文件')) + '</span></div>' +
      pending.map((it, idx) =>
        '<div class="li-row bi-row">' +
          '<input class="bi-name" type="text" data-input="text" data-idx="' + idx + '" value="' + escapeAttr(it.name) + '">' +
          '<div class="bi-path" title="' + escapeAttr(it.path) + '">' + escapeAttr(it.path.split(/[\\/]/).pop()) + '</div>' +
          '<select class="li-plat" data-idx="' + idx + '">' +
            IMPORT_PLATFORM_OPTIONS.map(([id, label]) =>
              '<option value="' + id + '"' + (id === it.platformId ? ' selected' : '') + '>' + escapeAttr(label) + '</option>').join('') +
          '</select>' +
          '<button type="button" class="li-del" data-idx="' + idx + '" title="' + escapeAttr(t('移除')) + '">×</button>' +
        '</div>'
      ).join('');
    $$('#bi-list .bi-name').forEach(inp => {
      inp.oninput = () => { pending[Number(inp.dataset.idx)].name = inp.value; };
    });
    $$('#bi-list .li-plat').forEach(sel => {
      sel.onchange = () => { pending[Number(sel.dataset.idx)].platformId = sel.value; };
    });
    $$('#bi-list .li-del').forEach(btn => {
      btn.onclick = () => { pending.splice(Number(btn.dataset.idx), 1); renderList(); };
    });
  };
  const addFiles = (list) => {
    for (const p of list || []) {
      const lower = String(p).toLowerCase();
      if (pending.some(x => x.path.toLowerCase() === lower)) continue;
      const base = String(p).split(/[\\/]/).pop();
      pending.push({ path: p, name: base.replace(/\.[^.]+$/, ''), platformId: importPlatformOf(p) });
    }
    renderList();
    if (pending.length) setFocus($('#bi-save'));
  };
  openModal(t('批量导入游戏'), `
    <h2 style="font-size:14px;margin-bottom:10px">${escapeAttr(t('选择游戏文件或文件夹，导入前可逐个修改游戏名称'))}</h2>
    <div class="modal-actions" style="justify-content:flex-start">
      <button class="btn" id="bi-files" type="button">${escapeAttr(t('选择游戏文件'))}</button>
      <button class="btn" id="bi-folder" type="button">${escapeAttr(t('选择文件夹'))}</button>
    </div>
    <div id="bi-list" class="scan-list"></div>
    <div class="modal-actions">
      <button class="btn" id="bi-cancel" type="button">${escapeAttr(t('取消'))}</button>
      <button class="btn primary" id="bi-save" type="button">${escapeAttr(t('导入'))}</button>
    </div>
  `);
  $('#bi-files').onclick = async () => {
    let r;
    try { r = await api.pickImport('files'); }
    catch (e) { toast(t('导入失败：') + (e.message || t('未知错误'))); return; }
    if (r && r.ok) addFiles(r.files);
  };
  $('#bi-folder').onclick = async () => {
    let r;
    try { r = await api.pickImport('folder'); }
    catch (e) { toast(t('导入失败：') + (e.message || t('未知错误'))); return; }
    if (r && r.ok) {
      if (!r.files.length) toast(t('未找到可导入的游戏文件'));
      else addFiles(r.files);
    }
  };
  $('#bi-cancel').onclick = closeModal;
  $('#bi-save').onclick = async () => {
    if (!pending.length) { toast(t('未找到可导入的游戏文件')); return; }
    const btn = $('#bi-save');
    setBtnLoading(btn, true);
    try { await commitImportedGames(pending); }
    finally { setBtnLoading(btn, false); }
  };
  renderList();
  setFocus($('#bi-files'));
}

// 手柄 X 键入口统一走「手动添加游戏」弹窗
function openImport() {
  openLocalImport();
}

function openPlatformScan() {
  openModal(t('扫描平台游戏'), `
    <h2 style="font-size:14px;margin-bottom:10px">选择扫描平台</h2>
    <div class="scan-platform-opts">
      <label class="check"><input type="checkbox" id="sp-steam" checked> Steam</label>
      <label class="check"><input type="checkbox" id="sp-epic" checked> Epic</label>
    </div>
    <div class="modal-actions" style="justify-content:flex-start">
      <button class="btn" id="sp-scan"><span class="btn-ico">⌕</span>扫描已安装的游戏</button>
    </div>
    <div class="scan-list hidden" id="sp-list"></div>
    <div class="modal-actions"><button class="btn primary" id="sp-add">添加选中并下载资料</button></div>
  `);

  $('#sp-scan').onclick = async () => {
    const platforms = [];
    if ($('#sp-steam').checked) platforms.push('steam');
    if ($('#sp-epic').checked) platforms.push('epic');
    if (!platforms.length) { toast(t('请至少勾选一个平台')); return; }
    const btn = $('#sp-scan');
    const names = platforms.map(p => p === 'steam' ? 'Steam' : 'Epic').join(' / ');
    setBtnLoading(btn, true);
    toast(t('正在扫描 ') + names + '…');
    let r;
    try { r = await api.scanPlatforms({ platforms }); } catch (e) { r = null; }
    setBtnLoading(btn, false);
    const list = $('#sp-list');
    list.innerHTML = '';
    list._found = [];
    list.classList.add('hidden');
    if (!r || !r.games || !r.games.length) {
      const parts = [];
      if ($('#sp-steam').checked && r && r.steam && !r.steam.ok && r.steam.error) parts.push('Steam：' + r.steam.error);
      if ($('#sp-epic').checked && r && r.epic && !r.epic.ok && r.epic.error) parts.push('Epic：' + r.epic.error);
      toast(parts.length ? t('未找到游戏（') + parts.join('；') + '）' : t('未找到已安装的游戏'));
      setFocus(btn);
      return;
    }
    list.classList.remove('hidden');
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
        '<span style="color:#98a1b0;margin-left:auto">' + (isDup ? t('已存在') : (g.appId ? 'AppID ' + escapeAttr(g.appId) : escapeAttr(g.source || ''))) + '</span>';
      list.appendChild(row);
    });
    list._found = r.games;
    toast(t('找到 ') + r.games.length + t(' 款') + (skipped ? '，' + skipped + t(' 款已在库中') : '') + t('，默认勾选未添加的'));
    setFocus(list.querySelector('input:not([disabled])') ? list.querySelector('.scan-row') : btn);
  };

  $('#sp-add').onclick = async () => {
    const list = $('#sp-list');
    const found = list._found || [];
    const checked = Array.from(list.querySelectorAll('input:checked:not([disabled])'));
    if (!checked.length) { toast(t('请先勾选游戏')); return; }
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
    toast(t('已添加 ') + added.length + t(' 款游戏，开始下载资料…'));

    let totalOk = 0, totalDesc = 0;
    for (let i = 0; i < added.length; i++) {
      toast(t('下载资料 ') + (i + 1) + '/' + added.length + '：' + added[i].name);
      const res = await downloadMediaSilent(added[i]);
      totalOk += res.okCount;
      if (res.descOk) totalDesc++;
    }
    await api.saveGames(games);
    render();
    toast(t('资料下载完成：') + totalOk + t(' 项素材') + (totalDesc ? '，' + totalDesc + t(' 篇简介') : ''));
  };
}

async function exportGames() {
  const r = await api.exportGames(games);
  toast(r.ok ? t('已导出到 ') + r.path : (r.error ? t('导出失败：') + r.error : t('已取消导出')));
}

async function importGames() {
  const r = await api.importGames();
  if (!r.ok) { if (r.error) toast(r.error || t('导入失败')); return; }
  const existing = new Set(games.map(g => g.exePath));
  let added = 0;
  for (const g of r.games) {
    if (!g.id || existing.has(g.exePath)) continue;
    games.push(g);
    added++;
  }
  await api.saveGames(games);
  render();
  toast(t('已导入 ') + added + t(' 款游戏'));
}

// 数据管理：扫描本机已下载的 Steam / Epic / 怀旧游戏并一键入库
async function scanAndImportDownloaded() {
  const btn = $('#btn-scan-import');
  const box = $('#scan-import-result');
  if (btn) { btn.disabled = true; btn.classList.add('is-loading'); }
  if (box) { box.textContent = t('正在扫描本机已下载的游戏…'); box.classList.remove('hidden'); }
  let r;
  try { r = await api.pcImportDownloaded(); }
  catch (e) { r = { ok: false, error: (e && e.message) || t('未知错误') }; }
  if (btn) { btn.disabled = false; btn.classList.remove('is-loading'); }
  if (!r || !r.ok) {
    const msg = t('扫描失败：') + ((r && r.error) || t('未知错误'));
    if (box) box.textContent = msg;
    toast(msg);
    return;
  }
  try { games = await api.getGames(); render(); } catch (e) { /* ignore */ }
  // 批量补素材任务纳入下载管理轮询，完成后自动刷新封面与本地化名称
  if (r.mediaJob) {
    try {
      const mj = await api.pcProgress(r.mediaJob);
      if (mj) { mj.id = r.mediaJob; dlAddJob('pc', mj); }
    } catch (e) { /* ignore */ }
  }
  const s = r.scanned || {};
  let msg = t('已扫描 Steam {steam} 款、Epic {epic} 款、怀旧 {retro} 款，新增入库 {added} 款，已存在 {skipped} 款', {
    steam: s.steam || 0, epic: s.epic || 0, retro: s.retro || 0, added: r.added || 0, skipped: r.skipped || 0
  });
  if (r.mediaJob) {
    msg += ' ' + t('正在按 {lang} 补充新增游戏的封面与资料，可在下载管理查看进度', { lang: r.lang || '' });
  }
  if (box) box.textContent = msg;
  toast(msg);
}

// 数据管理：下载位置
async function loadDownloadPanel() {
  const el = $('#s-download-dir');
  let dir = '';
  try {
    const info = await api.pathsInfo();
    if (info && info.dir) dir = info.dir;
  } catch (e) {
    dir = settings.downloadDir || '';
  }
  if (el) { el.textContent = dir || t('默认目录'); el.title = dir || ''; }
}

async function applyDownloadDir(dir) {
  settings.downloadDir = String(dir || '').trim();
  await api.saveSettings(settings);
  await api.pathsReset();
  toast(settings.downloadDir ? t('下载目录已应用，旧文件会自动复制过去') : t('已恢复默认下载目录'));
  await loadDownloadPanel();
}

// 通用页主题：NebulaX（默认星云）/ 黑色主题（黑底白字）/ 白色主题（白底黑字）
function applyTheme(name) {
  const theme = ['nebula', 'dark', 'light'].includes(name) ? name : 'nebula';
  document.documentElement.dataset.theme = theme;
  const sel = $('#s-theme');
  if (sel && sel.value !== theme) sel.value = theme;
}

async function renderSettings() {
  applyTheme(settings.theme || 'nebula');
  $('#s-clock').checked = !!settings.showClock;
  $('#s-battery').checked = !!settings.showBattery;
  $('#s-intro').checked = settings.showIntro !== false;
  $('#s-controller').checked = !!settings.controller;
  $('#s-sort').value = settings.sortBy || 'name';
  $('#s-padtype').value = settings.padType || 'xbox';
  const vib = $('#s-vibration');
  if (vib) vib.value = settings.vibration || 'high';
  const gyro = $('#s-gyro');
  if (gyro) gyro.checked = !!settings.gyro;
  applyPowerModeUI(settings.tdp != null ? settings.tdp : 28);
  $('#s-language').value = settings.language || 'zh-CN';
  $('#s-timezone').value = settings.timeZone || 'auto';
  $('#s-clock24').value = settings.clock24 === false ? '12' : '24';
  $('#s-battery-pct').value = settings.batteryPercent || 'outside';
  $('#s-autostart').value = settings.autostart || 'none';
  const nxAuto = $('#nx-autostart-toggle');
  if (nxAuto) nxAuto.checked = (settings.autostart || 'none') !== 'none';
  const nxHints = $('#nx-hints-toggle');
  if (nxHints) nxHints.checked = settings.showHints !== false;
  const foot = $('#bottombar .bar-foot');
  if (foot) foot.classList.toggle('hidden', settings.showHints === false);
  syncStoreSourceInput();
  renderKeyBindings();
}

// 07~15 设计图控件的交互绑定（保留原设置项与业务逻辑）
function bindDesignSettingsControls() {
  // 更多设置展开/收起
  $$('.nx-extra-toggle').forEach(btn => {
    btn.onclick = () => {
      const box = $('#nx-extra-' + btn.dataset.extra);
      if (!box) return;
      const show = box.classList.toggle('hidden');
      btn.textContent = t(show ? '更多设置' : '收起更多');
    };
  });
  // 开机自启开关与原有下拉联动
  const autoT = $('#nx-autostart-toggle');
  if (autoT) autoT.onchange = () => {
    const sel = $('#s-autostart');
    if (!sel) return;
    sel.value = autoT.checked ? 'run' : 'none';
    applyGeneralChange('s-autostart');
  };
  const hintsT = $('#nx-hints-toggle');
  if (hintsT) hintsT.onchange = () => {
    settings.showHints = hintsT.checked;
    const foot = $('#bottombar .bar-foot');
    if (foot) foot.classList.toggle('hidden', !hintsT.checked);
    api.saveSettings ? api.saveSettings(settings) : null;
  };
  // 通用胶囊组 / 电源档位 / TDP 滑块
  $$('.nx-pill-row .nx-pill').forEach(p => {
    p.onclick = () => {
      p.parentElement.querySelectorAll('.nx-pill').forEach(x => x.classList.remove('active'));
      p.classList.add('active');
    };
  });
  // 显示页：色彩模式 / 护眼 / HDR / 界面缩放 / 动态刷新率
  const colorMode = $('#nx-color-mode');
  if (colorMode) colorMode.onchange = async () => {
    settings.colorMode = colorMode.value;
    try { await api.saveSettings(settings); } catch (e) { /* ignore */ }
    const r = await applyDisplayColor();
    if (r && r.ok === false) toast(t('色彩模式设置失败：') + ((r.error && r.error.indexOf('Gamma') >= 0) ? t('当前显示设备不支持软件色彩调节') : (r.error || t('设备不支持'))));
    else toast(t('色彩模式已切换'));
  };
  const eyeCare = $('#nx-eye-care');
  if (eyeCare) eyeCare.onchange = async () => {
    settings.eyeCare = eyeCare.checked;
    try { await api.saveSettings(settings); } catch (e) { /* ignore */ }
    const r = await applyDisplayColor();
    if (r && r.ok === false) toast(t('护眼模式设置失败：') + ((r.error && r.error.indexOf('Gamma') >= 0) ? t('当前显示设备不支持软件色彩调节') : (r.error || t('设备不支持'))));
    else toast(t('护眼模式已切换'));
  };
  const hdrToggle = $('#nx-hdr-toggle');
  if (hdrToggle) hdrToggle.onchange = async () => {
    try {
      const r = await api.displayHdr(hdrToggle.checked);
      if (r && r.ok) {
        settings.hdr = hdrToggle.checked;
        await api.saveSettings(settings);
        toast(t('HDR 已切换'));
      } else {
        hdrToggle.checked = !hdrToggle.checked;
        toast(t('HDR 设置失败：') + ((r && r.error) || t('当前显示器不支持')));
      }
    } catch (e) { hdrToggle.checked = !hdrToggle.checked; toast(t('HDR 设置失败：') + e.message); }
  };
  const vrrToggle = $('#nx-vrr-toggle');
  if (vrrToggle) vrrToggle.onchange = async () => {
    try {
      let r = await api.displayVrr(vrrToggle.checked, false);
      if (r && r.elevated) r = await api.displayVrr(vrrToggle.checked, true);
      if (r && r.ok) {
        settings.vrr = vrrToggle.checked;
        await api.saveSettings(settings);
        toast(t('动态刷新率已更新（重启后生效）'));
      } else {
        vrrToggle.checked = !vrrToggle.checked;
        toast(t('动态刷新率设置失败：') + ((r && r.error) || t('不支持')));
      }
    } catch (e) { vrrToggle.checked = !vrrToggle.checked; toast(t('动态刷新率设置失败：') + e.message); }
  };
  const uiScale = $('#nx-ui-scale');
  if (uiScale) uiScale.onchange = async () => {
    settings.uiScale = Number(uiScale.value) || 100;
    try { await api.saveSettings(settings); } catch (e) { /* ignore */ }
    fitScreen();
    toast(t('界面缩放已更新'));
  };
  // 休眠
  const hib = $('#btn-hibernate');
  if (hib) hib.onclick = () => { if (api.hibernate) api.hibernate(); };
}

// 原地切换界面语言：重译静态节点与当前视图的动态文案，不重载页面
function applyLanguageLive() {
  window.I18N.setLang(settings.language || 'zh-CN');
  window.I18N.applyI18n();
  applyPadLabels();
  tick();
  if (currentView === 'home' || currentView === 'recent' || currentView === 'favorites') {
    render();
  } else if (currentView === 'settings') {
    const tab = $('.set-tab.active');
    const name = tab && tab.dataset.tab;
    if (name === 'about') renderAboutPanel();
    else if (name === 'cores') loadCoresPanel();
    else if (name === 'data') { syncStoreSourceInput(); loadDownloadPanel(); loadPcStatus(); }
    else if (name === 'display') refreshDisplayInfo();
    else if (name === 'audio') refreshAudioInfo();
    else if (name === 'controller') renderKeyBindings();
    else if (name === 'storage') refreshStorageInfo();
    else if (name === 'power') refreshPowerPanel();
  } else if (currentView === 'store') {
    renderStore();
  } else if (currentView === 'apps') {
    renderApps();
  }
  toast(t('语言已切换'));
}

// 通用页五项配置：选择后立即保存并生效
const GENERAL_AUTO_KEYS = ['s-theme', 's-language', 's-battery-pct', 's-timezone', 's-clock24', 's-autostart'];
async function applyGeneralChange(id) {
  if (id === 's-theme') {
    settings.theme = $('#s-theme').value || 'nebula';
  } else if (id === 's-language') {
    const v = $('#s-language').value || 'zh-CN';
    settings.language = DOWNLOAD_LANG_LABELS[v] ? v : 'zh-CN';
  } else if (id === 's-battery-pct') {
    settings.batteryPercent = $('#s-battery-pct').value || 'outside';
  } else if (id === 's-timezone') {
    settings.timeZone = $('#s-timezone').value || 'auto';
  } else if (id === 's-clock24') {
    settings.clock24 = $('#s-clock24').value !== '12';
  } else if (id === 's-autostart') {
    settings.autostart = $('#s-autostart').value || 'none';
  } else return;
  try {
    await api.saveSettings(settings);
  } catch (e) {
    toast(t('设置保存失败：') + (e && e.message ? e.message : t('未知错误')));
    return;
  }
  if (id === 's-theme') {
    applyTheme(settings.theme);
    toast(t('主题已切换'));
    return;
  } else if (id === 's-language') {
    // 原地切换语言：不重载渲染进程，避免缩放/画面跳变与焦点丢失
    applyLanguageLive();
    return;
  } else if (id === 's-battery-pct') {
    tick();
    toast(t('电池百分比显示已更新'));
  } else if (id === 's-timezone') {
    tick();
    toast(t('时区已更新'));
  } else if (id === 's-clock24') {
    tick();
    toast(t('时间格式已更新'));
  } else if (id === 's-autostart') {
    if (await applyAutostart(settings.autostart)) toast(t('启动方式已提交（注销并重新登录后生效）'));
  }
}

// ===== 关于与在线增量更新 =====
let updateResult = null;       // 最近一次检查结果（有值时按钮变为下载更新并重启生效）
let updateDownloading = false;

function setUText(sel, text) { const el = $(sel); if (el) el.textContent = text; }
function setAboutUpdateButton(label, disabled) {
  const el = $('#about-check-update');
  if (el) {
    el.disabled = !!disabled;
    el.classList.toggle('is-loading', !!disabled);
  }
  const lbl = $('#about-update-label');
  if (lbl) lbl.textContent = label;
}
function setAboutUpdateNote(text) {
  const el = $('#about-update-note');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}
function resetAboutUpdate() {
  updateResult = null;
  updateDownloading = false;
  setAboutUpdateButton(t('检查更新'), false);
  setAboutUpdateNote('');
}

async function renderAboutPanel() {
  resetAboutUpdate();
  if (!appInfo.version && api.appInfo) {
    try { appInfo = await api.appInfo(); } catch (e) { /* 保留占位 */ }
  }
  const appTag = appInfo.version ? 'NebulaX UI V' + String(appInfo.version).replace(/^v/i, '') : 'NebulaX UI V—';
  setUText('#a-version', appTag);
  setUText('#a-client', appInfo.clientVersion ? 'v' + appInfo.clientVersion : '—');
  await Promise.all([
    (async () => {
      try {
        const info = await api.updateGetConfig ? await api.updateGetConfig() : await api.updateGetUrl();
        const channel = info.channel || 'gitee';
        const ch = (info.channels || {})[channel];
        setUText('#a-channel', ch ? ch.label + (channel === 'gitee' ? t('（默认）') : '') : channel);
      } catch (e) { setUText('#a-channel', '—'); }
    })(),
    (async () => {
      try {
        const d = await api.deviceInfo ? await api.deviceInfo() : null;
        if (!d || !d.ok) return;
        setUText('#a-cpu', d.cpu || '—');
        setUText('#a-gpu', d.gpu || '—');
        setUText('#a-memory', d.memory || '—');
        setUText('#a-storage', d.storage || '—');
        setUText('#a-screen', d.screen || '—');
        setUText('#about-device-name', d.model || 'NEBULA-X 掌机');
        const sn = (d.sn || '').trim();
        const genericSn = /^(default string|to be filled|none|null|0+|—|-)$/i.test(sn);
        setUText('#about-device-sn', 'SN ' + (sn && !genericSn ? sn : '—'));
      } catch (e) { /* 保留占位符 */ }
    })()
  ]);
}

function openOpenSourceModal() {
  const tpl = $('#open-source-tpl');
  if (!tpl) return;
  openModal(t('开源许可'), tpl.innerHTML);
  const box = $('#modal .modal-box');
  if (box) box.classList.add('disclaimer-modal');
  setUText('#oss-version', appInfo.version ? 'v' + appInfo.version : '');
  const btn = $('#oss-close');
  if (btn) btn.onclick = closeModal;
}

function openDisclaimerModal() {
  const tpl = $('#disclaimer-tpl');
  if (!tpl) return;
  openModal(t('免责协议'), tpl.innerHTML);
  const box = $('#modal .modal-box');
  if (box) box.classList.add('disclaimer-modal');
  const btn = $('#disclaimer-close');
  if (btn) btn.onclick = closeModal;
}

function openResetConfirmModal() {
  const tpl = $('#reset-confirm-tpl');
  if (!tpl) return;
  clearResetCountdown();
  openModal(t('恢复初始设置'), tpl.innerHTML);
  const cancel = $('#reset-cancel');
  if (cancel) cancel.onclick = closeModal;
  const confirm = $('#reset-confirm');
  if (confirm) {
    // 危险操作保护：确认按钮需倒计时 5 秒后才可点击/手柄确认
    let left = 5;
    confirm.disabled = true;
    confirm.textContent = t('确定恢复') + '（' + left + 's）';
    resetCountdownTimer = setInterval(() => {
      if (!confirm.isConnected || $('#modal').classList.contains('hidden')) {
        clearResetCountdown();
        return;
      }
      left -= 1;
      if (left > 0) {
        confirm.textContent = t('确定恢复') + '（' + left + 's）';
      } else {
        clearResetCountdown();
        confirm.disabled = false;
        confirm.textContent = t('确定恢复');
      }
    }, 1000);
    confirm.onclick = async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      confirm.textContent = t('正在恢复…');
      let r;
      try { r = await api.resetAll(); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r || !r.ok) {
        confirm.disabled = false;
        confirm.textContent = t('确定恢复');
        toast(t('恢复初始设置失败：') + ((r && r.error) || t('未知错误')));
        return;
      }
      closeModal();
      try { sessionStorage.setItem('nx_after_reset', '1'); } catch (e) {}
      location.reload();
    };
  }
}

function openUpdateSettingsModal() {
  const tpl = $('#update-settings-tpl');
  if (!tpl) return;
  openModal(t('更新设置'), tpl.innerHTML);
  const close = $('#us-close');
  if (close) close.onclick = closeModal;
  const save = $('#us-save-url');
  if (save) save.onclick = saveUpdateUrl;
  $$('#modal .u-channel-btn').forEach(b => { b.onclick = () => setUpdateChannel(b.dataset.channel); });
  renderUpdateSettings();
}

async function renderUpdateSettings() {
  try {
    const info = await api.updateGetConfig ? await api.updateGetConfig() : await api.updateGetUrl();
    const urlInput = $('#us-url');
    if (urlInput) urlInput.value = info.url || '';
    const channel = info.channel || 'gitee';
    $$('#modal .u-channel-btn').forEach(b => b.classList.toggle('on', b.dataset.channel === channel));
    const note = $('#us-channel-note');
    const ch = (info.channels || {})[channel];
    if (note) note.textContent = ch ? (t('当前：') + ch.label + (ch.note ? ' · ' + ch.note : '')) : '';
  } catch (e) { /* ignore */ }
}

async function setUpdateChannel(channel) {
  try {
    const r = await api.updateSetChannel(channel);
    if (!r || !r.ok) { toast(t('切换渠道失败')); return; }
    const label = channel === 'gitee' ? 'Gitee' : channel === 'custom' ? t('自定义') : 'GitHub';
    toast(t('已切换更新渠道：') + label);
    resetAboutUpdate();
    setUText('#a-channel', label + (channel === 'gitee' ? t('（默认）') : ''));
    await renderUpdateSettings();
  } catch (e) { toast(t('切换渠道失败：') + e.message); }
}

async function aboutCheckUpdate() {
  if (updateResult) { await aboutDownloadUpdate(); return; }
  if (updateDownloading) return;
  setAboutUpdateNote('');
  setAboutUpdateButton(t('正在检查'), true);
  let r;
  try { r = await api.updateCheck(); }
  catch (e) {
    setAboutUpdateButton(t('检查更新'), false);
    toast(t('检查更新失败：') + e.message);
    return;
  }
  if (!r || !r.ok) {
    const msg = (r && r.error) || t('检查失败');
    setAboutUpdateButton(t('检查更新'), false);
    toast(t('检查更新失败：') + msg);
    return;
  }
  if (!r.hasUpdate) {
    setAboutUpdateButton(t('检查更新'), false);
    setAboutUpdateNote(t('当前已是最新版本！'));
    toast(t('当前已是最新版本！'));
    return;
  }
  updateResult = r;
  setAboutUpdateButton(t('下载更新并重启生效'), false);
  setAboutUpdateNote(r.versionChanged
    ? (t('发现新版本！版本号：') + (r.remoteVersion || '—'))
    : (t('检测到本地文件与云端不一致，点击修复') + (r.remoteVersion ? '（v' + r.remoteVersion + '）' : '')));
}

async function aboutDownloadUpdate() {
  if (!updateResult || updateDownloading) return;
  const isFull = !!updateResult.clientUpdate;
  if (!isFull && !updateResult.changes.length) { resetAboutUpdate(); return; }
  updateDownloading = true;
  setAboutUpdateButton(t('正在下载更新'), true);
  let r;
  try {
    r = isFull ? await api.updateDownloadPackage(updateResult.clientUpdate) : await api.updateDownload(updateResult.changes);
  } catch (e) {
    updateDownloading = false;
    setAboutUpdateButton(t('下载更新并重启生效'), false);
    toast(t('下载失败：') + e.message);
    return;
  }
  if (!r || !r.ok) {
    updateDownloading = false;
    setAboutUpdateButton(t('下载更新并重启生效'), false);
    toast(t('下载失败：') + ((r && r.error) || t('未知错误')));
    return;
  }
  await applyUpdate();
}

async function applyUpdate() {
  if (!updateResult) { toast(t('没有可安装的更新')); return; }
  const isFull = !!updateResult.clientUpdate;
  const version = isFull ? updateResult.clientUpdate.version : updateResult.remoteVersion;
  confirmDialog(t('安装更新'), t('将安装') + (isFull ? t('完整客户端包') : t('更新')) + t('并重启应用，请确保已保存当前工作。确定继续？'), async () => {
    toast(t('正在安装更新并重启…'));
    const r = isFull ? await api.updateApplyFull(version) : await api.updateApply(version, updateResult.changes.map(c => c.path));
    if (r && r.elevated) {
      toast(t('已请求管理员权限安装更新，请在 UAC 弹窗点击「是」'));
      return;
    }
    if (!r || !r.ok) {
      updateDownloading = false;
      setAboutUpdateButton(t('下载更新并重启生效'), false);
      toast(t('安装失败：') + ((r && r.error) || t('未知错误')));
    }
  }, () => {
    updateDownloading = false;
    setAboutUpdateButton(t('下载更新并重启生效'), false);
  });
}

async function saveUpdateUrl() {
  const el = $('#us-url');
  const url = el ? el.value.trim() : '';
  const r = await api.updateSetUrl(url);
  if (r && r.ok) await api.updateSetChannel('custom');
  toast(r && r.ok ? t('自定义地址已保存并启用') : t('保存失败'));
  if (r && r.ok) {
    resetAboutUpdate();
    setUText('#a-channel', t('自定义'));
    await renderUpdateSettings();
  }
}

// 把当前下拉框所选启动方式写入系统
async function applyAutostart(mode) {
  toast(t('请在弹出的 UAC 窗口点击“是”，等待启动设置完成…'));
  let r;
  try {
    r = await api.autostartApply(mode);
  } catch (e) {
    r = { ok: false, error: (e && e.message) || t('调用失败') };
  }
  if (!r || r.ok === false) {
    const why = (r && r.error) ? ('：' + r.error) : '';
    toast(t('启动设置失败') + why);
    return false;
  }
  return true;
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

function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

// ===== 手柄数字键盘式日期/时间调整：方向键选键、A 输入，自动跳到下一字段 =====
let timePad = null;
let timeApplying = false;

function timePadLoadNow() {
  const info = timePad.now;
  timePad.ampm = info.hour >= 12 ? 'PM' : 'AM';
  timePad.buffer = '';
  timePad.idx = 0;
  if (timePad.mode === 'date') {
    timePad.slots = [
      { key: 'year', label: t('年'), len: 4, value: String(info.year) },
      { key: 'month', label: t('月'), len: 2, value: pad2(info.month) },
      { key: 'day', label: t('日'), len: 2, value: pad2(info.day) }
    ];
  } else {
    timePad.slots = [
      { key: 'hour', label: t('时'), len: 2, value: pad2(timePad.use24 ? info.hour : (info.hour % 12 || 12)) },
      { key: 'minute', label: t('分'), len: 2, value: pad2(info.minute) },
      { key: 'second', label: t('秒'), len: 2, value: pad2(info.second) }
    ];
  }
}

function timePadCommitBuffer() {
  if (!timePad || !timePad.buffer) return;
  const s = timePad.slots[timePad.idx];
  s.value = timePad.buffer.padStart(s.len, '0');
  timePad.buffer = '';
}

function timePadInput(k) {
  if (!timePad) return;
  if (k === 'RESET') { timePadLoadNow(); renderTimePad(); return; }
  if (k === 'AMPM') { timePad.ampm = timePad.ampm === 'AM' ? 'PM' : 'AM'; renderTimePad(); return; }
  if (k === 'NEXT') {
    timePadCommitBuffer();
    timePad.idx = (timePad.idx + 1) % timePad.slots.length;
    renderTimePad();
    return;
  }
  if (k === 'BACK') {
    const s = timePad.slots[timePad.idx];
    if (timePad.buffer) {
      timePad.buffer = timePad.buffer.slice(0, -1);
      if (!timePad.buffer) s.value = s.value.slice(0, -1);
    } else {
      s.value = s.value.slice(0, -1);
      timePad.buffer = s.value;
    }
    renderTimePad();
    return;
  }
  if (!/^[0-9]$/.test(k)) return;
  const s = timePad.slots[timePad.idx];
  if (timePad.buffer.length >= s.len) timePadCommitBuffer();
  timePad.buffer += k;
  if (timePad.buffer.length >= s.len) {
    timePadCommitBuffer();
    timePad.idx = Math.min(timePad.idx + 1, timePad.slots.length - 1);
  }
  renderTimePad();
}

function renderTimePad() {
  const disp = $('#time-pad-display');
  if (!disp || !timePad) return;
  const isDate = timePad.mode === 'date';
  disp.innerHTML = timePad.slots.map((s, i) => {
    const shown = (i === timePad.idx && timePad.buffer) ? timePad.buffer : s.value;
    return '<div class="tp-slot' + (i === timePad.idx ? ' active' : '') + '" data-tp-slot="' + i + '">' +
      '<span class="tp-slot-label">' + escapeAttr(s.label) + '</span>' +
      '<span class="tp-slot-val">' + escapeAttr(shown.padStart(s.len, '0')) + '</span>' +
      '</div>';
  }).join('<span class="tp-sep">' + (isDate ? '/' : ':') + '</span>');
  const ampmBtn = $('#btn-time-ampm');
  if (ampmBtn) ampmBtn.textContent = timePad.ampm === 'PM' ? t('下午') : t('上午');
}

function timePadKeyHtml() {
  return ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'RESET', '0', 'BACK'].map(k => {
    const label = k === 'RESET' ? t('重置') : k === 'BACK' ? '⌫ ' + t('退格') : k;
    const cls = k === 'RESET' || k === 'BACK' ? 'tv-key fn' : 'tv-key';
    return '<button class="' + cls + '" data-tp="' + k + '">' + escapeAttr(label) + '</button>';
  }).join('');
}

function timePadHintHtml() {
  const key = (action, label) => '<span><span class="pad-key">' + escapeAttr(padComboLabel(action)) + '</span>' + escapeAttr(t(label)) + '</span>';
  return '<div class="time-pad-hint">' +
    '<span><span class="pad-key">' + escapeAttr(padComboLabel('up') + padComboLabel('down') + padComboLabel('left') + padComboLabel('right')) + '</span>' + escapeAttr(t('选择')) + '</span>' +
    key('confirm', '确认') + key('cancel', '返回') +
    '</div>';
}

async function openTimeAdjustModal(mode) {
  let info = null;
  try { info = await api.systemTimeInfo(); } catch (e) { /* 读取失败用本地时间兜底 */ }
  if (!info) {
    const d = new Date();
    info = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }
  const isDate = mode === 'date';
  timePad = { mode, now: info, use24: settings.clock24 !== false, slots: [], idx: 0, buffer: '', ampm: 'AM' };
  timePadLoadNow();
  const actions =
    (!isDate && !timePad.use24 ? '<button class="btn" id="btn-time-ampm" data-tp="AMPM">' + escapeAttr(timePad.ampm === 'PM' ? t('下午') : t('上午')) + '</button>' : '') +
    '<button class="btn" data-tp="NEXT">' + escapeAttr(t('切换字段')) + '</button>' +
    '<button class="btn primary" id="btn-apply-time">' + escapeAttr(t(isDate ? '设置日期' : '设置时间')) + '</button>' +
    '<button class="btn" id="btn-cancel-time">' + escapeAttr(t('取消')) + '</button>';
  openModal(t(isDate ? '调整日期' : '调整时间'),
    '<div class="time-pad">' +
      '<div class="time-pad-display" id="time-pad-display"></div>' +
      '<div class="time-pad-keypad">' + timePadKeyHtml() + '</div>' +
      '<div class="time-pad-actions">' + actions + '</div>' +
      timePadHintHtml() +
    '</div>');
  renderTimePad();
}

async function applyManualTime() {
  if (timeApplying || !timePad) return;
  timePadCommitBuffer();
  const isDate = timePad.mode === 'date';
  const vals = Object.fromEntries(timePad.slots.map(s => [s.key, parseInt(s.value, 10)]));
  if (isDate) {
    const { year, month, day } = vals;
    if (![year, month, day].every(Number.isFinite) || year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      toast(t('请选择有效的日期与时间')); return;
    }
  } else {
    const { hour, minute, second } = vals;
    if (![hour, minute, second].every(Number.isFinite) || hour < (timePad.use24 ? 0 : 1) || hour > (timePad.use24 ? 23 : 12) || minute < 0 || minute > 59 || second < 0 || second > 59) {
      toast(t('请选择有效的日期与时间')); return;
    }
  }
  let current = null;
  try { current = await api.systemTimeInfo(); } catch (e) { /* 失败则用弹框打开时的系统时间兜底 */ }
  const base = current || timePad.now;
  const parts = { year: base.year, month: base.month, day: base.day, hour: base.hour, minute: base.minute, second: base.second };
  if (isDate) {
    parts.year = vals.year; parts.month = vals.month; parts.day = vals.day;
  } else {
    parts.hour = timePad.use24 ? vals.hour : (vals.hour % 12) + (timePad.ampm === 'PM' ? 12 : 0);
    parts.minute = vals.minute; parts.second = vals.second;
  }
  const btn = $('#btn-apply-time');
  if (btn) { btn.disabled = true; btn.textContent = t('正在等待 UAC 确认…'); }
  timeApplying = true;
  toast(t('请在弹出的 UAC 窗口点击“是”，等待系统时间更新…'));
  let r;
  try {
    r = await api.systemTimeSet(parts, settings.timeZone || 'auto');
  } catch (e) {
    r = { ok: false, error: (e && e.message) || t('调用失败') };
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t(isDate ? '设置日期' : '设置时间'); }
    timeApplying = false;
  }
  if (r && r.ok) {
    toast(t('Windows 系统时间已更新'));
    closeModal();
    tick();
  } else {
    toast(t('修改系统时间失败') + (r && r.error ? '：' + r.error : t('，请确认已批准 UAC 提权')));
    tick();
  }
}

// ===== 显示 / 音频 / 网络 / 存储 =====
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}

let brightnessTimer = null;
let brightnessSeq = 0;
let brightnessInFlight = false;
let brightnessQueued = null;
let brightnessToastAt = 0;

function updateBrightnessBar(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const track = $('#s-brightness-track');
  if (track) track.style.setProperty('--pct', String(v / 100));
  const fill = $('#s-brightness-fill');
  if (fill && !track) fill.style.width = v + '%';
  const label = $('#s-brightness-val');
  if (label) label.textContent = v + '%';
  const slider = $('#s-brightness');
  if (slider && String(slider.value) !== String(v)) slider.value = String(v);
}

let displayBrightnessMethod = '';
let displayModesCache = null;
let displayCapsBusy = false;

function setDisplayRowVisible(id, visible) {
  const el = $(id);
  if (el) el.classList.toggle('hidden', !visible);
}

async function applyDisplayColor() {
  if (!api.displaySetColor) return null;
  const slider = $('#s-brightness');
  const bright = displayBrightnessMethod === 'gamma' ? (Number(slider && slider.value) || 100) : 100;
  return api.displaySetColor({
    preset: settings.colorMode || 'standard',
    eyeCare: !!settings.eyeCare,
    brightness: bright
  });
}

// 显示模式切换串行化：手柄连续左右切换时只执行最新目标，避免并发导致失败或焦点丢失
let displayModeBusy = false;
let displayModePending = null;
let displayCurrentMode = null;

function chooseDisplayMode(mode, onOk, errPrefix) {
  if (!mode || !api.displaySetMode) return;
  const cur = displayCurrentMode || {};
  if (cur.w === mode.w && cur.h === mode.h && cur.hz === mode.hz) return;
  if (displayModeBusy) { displayModePending = { mode, onOk, errPrefix }; return; }
  displayModeBusy = true;
  api.displaySetMode(mode.w, mode.h, mode.hz).then(res => {
    if (res && res.ok) {
      displayCurrentMode = { w: mode.w, h: mode.h, hz: mode.hz };
      if (onOk) onOk(mode);
      setTimeout(refreshDisplayInfo, 1200);
    } else toast(t(errPrefix || '切换失败：') + ((res && res.error) || t('当前显示器不支持')));
  }).catch(e => toast(t(errPrefix || '切换失败：') + e.message))
    .finally(() => {
      displayModeBusy = false;
      const p = displayModePending;
      displayModePending = null;
      if (p) chooseDisplayMode(p.mode, p.onOk, p.errPrefix);
    });
}

function refreshModeForHz(hz) {
  const modes = displayModesCache || [];
  const cur = displayCurrentMode || {};
  return modes.find(m => m.hz === hz && m.w === cur.w && m.h === cur.h) || modes.find(m => m.hz === hz);
}

function bindDisplayModes(r) {
  displayModesCache = r.modes || [];
  const cur = displayCurrentMode = r.current || {};
  const hzSet = [], resSet = [];
  r.modes.forEach(m => {
    if (!hzSet.includes(m.hz)) hzSet.push(m.hz);
    const key = m.w + 'x' + m.h;
    if (!resSet.includes(key)) resSet.push(key);
  });
  hzSet.sort((a, b) => a - b);
  const pills = $('#nx-refresh-pills');
  if (pills) {
    // 重建胶囊时保留手柄焦点所在的刷新率档位，避免焦点脱节后左右键失效
    const focusedHz = focusEl && focusEl.dataset && focusEl.dataset.hz;
    const hadPillFocus = !!(focusEl && pills.contains(focusEl));
    pills.innerHTML = hzSet.map(hz => '<button class="nx-pill' + (hz === cur.hz ? ' active' : '') + '" type="button" data-hz="' + hz + '">' + hz + ' Hz</button>').join('');
    if (hadPillFocus) {
      const keep = pills.querySelector('.nx-pill[data-hz="' + focusedHz + '"]') || pills.querySelector('.nx-pill.active') || pills.querySelector('.nx-pill');
      if (keep && keep !== focusEl) setFocus(keep);
    }
    pills.querySelectorAll('.nx-pill').forEach(b => {
      b.onclick = () => {
        const mode = refreshModeForHz(Number(b.dataset.hz));
        chooseDisplayMode(mode, () => {
          pills.querySelectorAll('.nx-pill').forEach(x => x.classList.toggle('active', x === b));
          toast(t('刷新率已切换'));
        }, '切换失败：');
      };
    });
  }
  const resSel = $('#nx-resolution');
  if (resSel) {
    resSel.innerHTML = resSet.map(k => '<option value="' + k + '">' + k + '</option>').join('');
    resSel.value = cur.w + 'x' + cur.h;
    resSel.onchange = () => {
      const parts = resSel.value.split('x').map(Number);
      const mode = r.modes.find(m => m.w === parts[0] && m.h === parts[1] && m.hz === cur.hz) || r.modes.find(m => m.w === parts[0] && m.h === parts[1]);
      chooseDisplayMode(mode, () => toast(t('分辨率已切换')), '切换失败：');
    };
  }
}

async function refreshDisplayInfo() {
  const slider = $('#s-brightness');
  if (!slider || displayCapsBusy) return;
  displayCapsBusy = true;
  try {
    // 一次汇总当前屏幕能力：不支持的选项直接隐藏，不显示灰掉的占位项
    let caps = api.displayCaps ? await api.displayCaps() : null;
    if (caps && caps.ok) {
      displayBrightnessMethod = caps.brightnessMethod || '';
      const modes = Array.isArray(caps.modes) ? caps.modes : [];
      const hzSet = [...new Set(modes.map(m => m.hz))];
      const resSet = [...new Set(modes.map(m => m.w + 'x' + m.h))];
      const hasRefresh = hzSet.length > 1;
      const hasResolution = resSet.length > 1;
      const hasGamma = !!caps.gamma;
      const hasHdr = !!caps.hdr;
      const hasVrr = (Number(caps.maxHz) || 0) >= 120;

      slider.disabled = !caps.brightness;
      if (caps.brightness && caps.brightnessValue !== undefined && !brightnessInFlight) updateBrightnessBar(caps.brightnessValue);

      setDisplayRowVisible('#nx-row-brightness', !!caps.brightness);
      setDisplayRowVisible('#nx-row-refresh', hasRefresh);
      setDisplayRowVisible('#nx-row-resolution', hasResolution);
      setDisplayRowVisible('#nx-row-color-mode', hasGamma);
      setDisplayRowVisible('#nx-row-eye-care', hasGamma);
      setDisplayRowVisible('#nx-row-hdr', hasHdr);
      setDisplayRowVisible('#nx-row-vrr', hasVrr);

      if (hasRefresh || hasResolution) bindDisplayModes({ modes, current: caps.current });

      const hdr = $('#nx-hdr-toggle');
      if (hdr) hdr.checked = !!caps.hdrEnabled;
      settings.hdr = !!caps.hdrEnabled;
      const vrr = $('#nx-vrr-toggle');
      if (vrr) vrr.checked = Number(caps.vrrState) > 0;
      settings.vrr = Number(caps.vrrState) > 0;
    } else {
      // 旧后端回退：逐项查询
      const info = api.displayInfo ? await api.displayInfo() : null;
      const supported = !!(info && info.ok && info.supported);
      slider.disabled = !supported;
      displayBrightnessMethod = supported ? (info.method || '') : '';
      if (supported) updateBrightnessBar(info.brightness);
      setDisplayRowVisible('#nx-row-brightness', supported);
      setDisplayRowVisible('#nx-row-refresh', false);
      setDisplayRowVisible('#nx-row-resolution', false);
      setDisplayRowVisible('#nx-row-color-mode', false);
      setDisplayRowVisible('#nx-row-eye-care', false);
      setDisplayRowVisible('#nx-row-hdr', false);
      setDisplayRowVisible('#nx-row-vrr', false);
    }
    const color = $('#nx-color-mode');
    if (color) color.value = settings.colorMode || 'standard';
    const eye = $('#nx-eye-care');
    if (eye) eye.checked = !!settings.eyeCare;
    const scale = $('#nx-ui-scale');
    if (scale) scale.value = String(settings.uiScale || 100);
    // 隐藏不支持的选项后，若手柄焦点恰好落在已隐藏控件上，移到显示页首个可见项
    const panel = $('.set-panel[data-panel="display"]');
    if (panel && focusEl && panel.contains(focusEl) && !isShown(focusEl)) {
      const first = settingsContentFocusables().find(el => panel.contains(el));
      if (first) setFocus(first);
    }
  } catch (e) { /* ignore */ }
  finally { displayCapsBusy = false; }
}

async function toastBrightnessError(msg) {
  const now = Date.now();
  if (now - brightnessToastAt < 2000) return;
  brightnessToastAt = now;
  toast(t('亮度调节失败：') + msg);
}

async function setBrightness(value) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  if (brightnessInFlight) {
    // 拖动过程中只保留最新目标值，避免并发 PowerShell 与过期读回导致数字来回跳
    brightnessQueued = v;
    return;
  }
  const seq = ++brightnessSeq;
  brightnessInFlight = true;
  updateBrightnessBar(v);
  try {
    const r = await api.displaySetBrightness(v);
    if (seq !== brightnessSeq) return; // 已有更新的目标值在等待，忽略本次读回
    if (r && r.ok) {
      // 以硬件最终读回值为准（自适应亮度等策略可能钳制设定值）
      if (r.brightness !== undefined && r.brightness !== null) updateBrightnessBar(r.brightness);
      if (displayBrightnessMethod === 'gamma') await applyDisplayColor();
    } else {
      await toastBrightnessError((r && r.error) || t('设备不支持'));
    }
  } catch (e) {
    if (seq === brightnessSeq) await toastBrightnessError(e.message);
  } finally {
    brightnessInFlight = false;
    if (brightnessQueued !== null) {
      const next = brightnessQueued;
      brightnessQueued = null;
      setBrightness(next);
    }
  }
}

async function applyDisplayChange(id) {
  if (id === 's-clock') settings.showClock = $('#s-clock').checked;
  else if (id === 's-battery') settings.showBattery = $('#s-battery').checked;
  else if (id === 's-intro') {
    settings.showIntro = $('#s-intro').checked;
    try { localStorage.setItem('nx_show_intro', settings.showIntro ? '1' : '0'); } catch (e) { /* ignore */ }
  }
  else if (id === 's-sort') settings.sortBy = $('#s-sort').value || 'name';
  else return;
  try {
    await api.saveSettings(settings);
  } catch (e) {
    toast(t('设置保存失败：') + (e && e.message ? e.message : t('未知错误')));
    return;
  }
  tick();
  if (id === 's-sort') render();
  toast(t('设置已实时应用'));
}

// 控制器页配置：选择后立即保存并生效，无需再点「保存设置」
async function applyControllerChange(id) {
  if (id === 's-controller') settings.controller = $('#s-controller').checked;
  else if (id === 's-padtype') settings.padType = $('#s-padtype').value || 'xbox';
  else if (id === 's-vibration') settings.vibration = $('#s-vibration').value || 'high';
  else if (id === 's-gyro') settings.gyro = $('#s-gyro').checked;
  else return;
  try {
    await api.saveSettings(settings);
  } catch (e) {
    toast(t('设置保存失败：') + (e && e.message ? e.message : t('未知错误')));
    return;
  }
  applyPadLabels();
  render();
  toast(t('设置已实时应用'));
}

let volumeTimer = null;
let micTimer = null;
let audioMuted = false;
let audioVolumeBusy = false;
let audioVolumePending = null;
let audioUserInteractingUntil = 0;
let micVolumeBusy = false;
let micVolumePending = null;

function updateAudioBar(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const track = $('#a-volume-track');
  if (track) track.style.setProperty('--pct', String(v / 100));
  const fill = $('#a-volume-fill');
  if (fill && !track) fill.style.width = v + '%';
  const label = $('#a-volume-val');
  if (label) label.textContent = v + '%';
  const slider = $('#a-volume');
  if (slider && String(slider.value) !== String(v)) slider.value = String(v);
}
function updateMicBar(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const track = $('#a-mic-track');
  if (track) track.style.setProperty('--pct', String(v / 100));
  const fill = $('#a-mic-fill');
  if (fill && !track) fill.style.width = v + '%';
  const label = $('#a-mic-val');
  if (label) label.textContent = v + '%';
  const slider = $('#a-mic');
  if (slider && String(slider.value) !== String(v)) slider.value = String(v);
}
function setAudioMutedUI(muted) {
  audioMuted = !!muted;
  const btn = $('#a-mute-btn');
  if (btn) btn.classList.toggle('muted', audioMuted);
  const bar = $('#a-volume-track') && $('#a-volume-track').closest('.brightness-bar');
  if (bar) bar.classList.toggle('muted', audioMuted);
}

// 输出设备胶囊按真实端点生成，没有对应设备的类别直接不显示
function audioDevicePillLabel(name, used) {
  const s = String(name || '');
  const low = s.toLowerCase();
  let cat = '';
  if (/headphone|headset|earbud|耳机/.test(low)) cat = '耳机';
  else if (/hdmi|displayport|显示器/.test(low)) cat = 'HDMI';
  else if (/bluetooth|蓝牙/.test(low)) cat = '蓝牙';
  else if (/speaker|扬声器|音箱|output|输出|realtek|remote|远程|audio/.test(low)) cat = '扬声器';
  if (!cat) return s.length > 14 ? s.slice(0, 14) + '…' : s;
  const n = (used[cat] || 0) + 1;
  used[cat] = n;
  // 同类多设备时用真实名称区分，避免出现「扬声器 2」这类含糊标签
  if (n > 1) return s.length > 14 ? s.slice(0, 14) + '…' : s;
  return cat;
}

function renderAudioDevicePills(devices, defaultId) {
  const pills = $('#nx-audio-pills');
  const row = $('#nx-row-audio-devices');
  if (!pills) return;
  const active = devices.filter(d => d.state === undefined || Number(d.state) === 1);
  const list = active.length ? active : devices;
  if (row) row.classList.toggle('hidden', list.length === 0);
  const focusedId = focusEl && focusEl.dataset && focusEl.dataset.deviceId;
  const hadFocus = !!(focusEl && pills.contains(focusEl));
  const used = {};
  pills.innerHTML = list.map(d => {
    const label = audioDevicePillLabel(d.name, used);
    const on = !!(d.isDefault || (defaultId && d.id === defaultId));
    return '<button class="nx-pill' + (on ? ' active' : '') + '" type="button" data-device-id="' + escapeAttr(d.id) + '" title="' + escapeAttr(d.name || '') + '">' + escapeAttr(label) + '</button>';
  }).join('');
  pills.querySelectorAll('.nx-pill').forEach(b => {
    b.onclick = () => {
      pills.querySelectorAll('.nx-pill').forEach(x => x.classList.toggle('active', x === b));
      setAudioDevice(b.dataset.deviceId);
    };
  });
  if (hadFocus) {
    const keep = Array.from(pills.querySelectorAll('.nx-pill')).find(b => b.dataset.deviceId === focusedId)
      || pills.querySelector('.nx-pill.active') || pills.querySelector('.nx-pill');
    if (keep && keep !== focusEl) setFocus(keep);
  }
}

async function refreshAudioInfo() {
  const sel = $('#a-device');
  const slider = $('#a-volume');
  if (!sel || !slider) return;
  try {
    const r = await api.audioInfo();
    if (!r || !r.ok) {
      toast(t('读取音频设备失败：') + ((r && r.error) || t('未知错误')));
      return;
    }
    const devices = Array.isArray(r.devices) ? r.devices : [];
    sel.innerHTML = devices.length
      ? devices.map(d => '<option value="' + escapeAttr(d.id) + '">' + escapeAttr(d.name || (t('输出设备 ') + String(d.id || '').slice(0, 8))) + '</option>').join('')
      : '<option value="">未检测到声音输出设备</option>';
    if (r.defaultId) sel.value = r.defaultId;
    const hasAudio = devices.length > 0 || !!r.defaultId;
    sel.disabled = devices.length === 0;
    slider.disabled = !hasAudio;
    const muteBtn = $('#a-mute-btn');
    if (muteBtn) muteBtn.disabled = !hasAudio;
    setAudioMutedUI(!!r.muted);
    if (!audioVolumeBusy) updateAudioBar(r.volume || 0);
    renderAudioDevicePills(devices, r.defaultId);
    const micPresent = r.micPresent !== undefined ? !!r.micPresent : Number(r.micVolume) >= 0;
    const micRow = $('#nx-row-mic');
    const mic = $('#a-mic');
    if (micRow) micRow.classList.toggle('hidden', !micPresent);
    if (mic) mic.disabled = !micPresent;
    if (micPresent && !micVolumeBusy) updateMicBar(Number(r.micVolume) || 0);
  } catch (e) { toast(t('读取音频设备失败：') + e.message); }
}

async function setAudioVolume(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  audioUserInteractingUntil = Date.now() + 600;
  updateAudioBar(v);
  if (v > 0) setAudioMutedUI(false);
  if (audioVolumeBusy) { audioVolumePending = v; return; }
  audioVolumeBusy = true;
  try {
    const r = await api.audioSetVolume(v);
    if (r && r.ok) {
      if (r.volume !== undefined && r.volume !== null && audioVolumePending === null) updateAudioBar(r.volume);
      setAudioMutedUI(!!r.muted);
    } else {
      toast(t('音量设置失败：') + ((r && r.error) || t('未知错误')));
      await refreshAudioInfo();
    }
  } catch (e) { toast(t('音量设置失败：') + e.message); }
  finally {
    audioVolumeBusy = false;
    const next = audioVolumePending;
    audioVolumePending = null;
    if (next !== null) setAudioVolume(next);
  }
}

async function setAudioMicVolume(value) {
  const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  updateMicBar(v);
  if (micVolumeBusy) { micVolumePending = v; return; }
  micVolumeBusy = true;
  try {
    const r = await api.audioSetMicVolume(v);
    if (r && r.ok) {
      if (r.micVolume !== undefined && r.micVolume !== null && micVolumePending === null) updateMicBar(r.micVolume);
    } else {
      toast(t('麦克风音量设置失败：') + ((r && r.error) || t('未知错误')));
      await refreshAudioInfo();
    }
  } catch (e) { toast(t('麦克风音量设置失败：') + e.message); }
  finally {
    micVolumeBusy = false;
    const next = micVolumePending;
    micVolumePending = null;
    if (next !== null) setAudioMicVolume(next);
  }
}

async function toggleAudioMute() {
  audioUserInteractingUntil = Date.now() + 600;
  try {
    const r = await api.audioSetMute(!audioMuted);
    if (r && r.ok) setAudioMutedUI(!!r.muted);
    else toast(t('静音设置失败：') + ((r && r.error) || t('未知错误')));
  } catch (e) { toast(t('静音设置失败：') + e.message); }
}

let audioDeviceBusy = false;
let audioDevicePending = null;
async function setAudioDevice(id) {
  if (!id) return;
  if (audioDeviceBusy) { audioDevicePending = id; return; }
  audioDeviceBusy = true;
  try {
    const r = await api.audioSetDevice(id);
    if (r && r.ok) { toast(t('设置已实时应用')); await refreshAudioInfo(); }
    else {
      toast(t('切换输出设备失败：') + ((r && r.error) || t('未知错误')));
      await refreshAudioInfo();
    }
  } catch (e) { toast(t('切换输出设备失败：') + e.message); }
  finally {
    audioDeviceBusy = false;
    const next = audioDevicePending;
    audioDevicePending = null;
    if (next) setAudioDevice(next);
  }
}

const NET_LOCK_SVG = '<svg class="net-lock" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '<rect x="3" y="7" width="10" height="7" rx="1.5"/></svg>';
let netScannedAt = 0;
let netInfoCache = null;
let netScanCache = null;
let netPage = 1;
const NET_PAGE_SIZE = 5;

/* ---------- 网络实时速率（真实性能计数器采样，动态刻度与曲线） ---------- */
const NET_SPEED_POINTS = 40;   // 每 3s 采样一次，覆盖 120s
const NET_SPEED_INTERVAL = 3000;
let netSpeedTimer = null;
let netSpeedBusy = false;
let netSpeedDown = [];
let netSpeedUp = [];

function netNiceMax(v) {
  if (!(v > 0)) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const m = v / base;
  const nice = m <= 1 ? 1 : m <= 2 ? 2 : m <= 3 ? 3 : m <= 5 ? 5 : 10;
  return nice * base;
}

function fmtNetSpeed(mb) {
  if (mb >= 10) return mb.toFixed(1);
  if (mb >= 0.1) return mb.toFixed(2);
  return mb.toFixed(3);
}

function fmtNetTick(v) {
  if (v <= 0) return '0';
  if (v >= 10) return String(Math.round(v));
  if (v >= 1) return v.toFixed(v % 1 ? 1 : 0);
  if (v >= 0.1) return v.toFixed(2);
  return v.toFixed(3);
}

function renderNetSpeed() {
  const downEl = $('#nx-net-line-down'), upEl = $('#nx-net-line-up'), valEl = $('#nx-net-speed-val');
  if (!downEl || !upEl || !valEl || !netSpeedDown.length) return;
  const peak = Math.max(...netSpeedDown, ...netSpeedUp, 0.001);
  const max = netNiceMax(peak * 1.15);
  // 采样初期用首点补齐左侧，避免曲线只占右半边
  const pad = NET_SPEED_POINTS - netSpeedDown.length;
  const ds = Array(pad).fill(netSpeedDown[0]).concat(netSpeedDown);
  const us = Array(pad).fill(netSpeedUp[0]).concat(netSpeedUp);
  const x1 = 292, yTop = 8, yBot = 72;
  const toPath = arr => arr.map((v, i) => {
    const x = x1 * i / (NET_SPEED_POINTS - 1);
    const y = yBot - Math.min(1, Math.max(0, v / max)) * (yBot - yTop);
    return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
  }).join(' ');
  downEl.setAttribute('d', toPath(ds));
  upEl.setAttribute('d', toPath(us));
  [['nx-net-y2', max], ['nx-net-y1', max / 2], ['nx-net-y0', 0]].forEach(([id, v]) => {
    const el = $('#' + id);
    if (el) el.textContent = fmtNetTick(v);
  });
  const downNow = netSpeedDown[netSpeedDown.length - 1];
  const upNow = netSpeedUp[netSpeedUp.length - 1];
  valEl.textContent = fmtNetSpeed(downNow) + ' MB/s';
  valEl.title = t('下载') + ' ' + fmtNetSpeed(downNow) + ' MB/s · ' + t('上传') + ' ' + fmtNetSpeed(upNow) + ' MB/s';
}

async function sampleNetSpeed() {
  if (!netSpeedTimer || netSpeedBusy || typeof api.networkSpeed !== 'function') return;
  netSpeedBusy = true;
  try {
    const r = await api.networkSpeed();
    if (r && r.ok) {
      const down = Math.max(0, Number(r.down) || 0) / (1024 * 1024);
      const up = Math.max(0, Number(r.up) || 0) / (1024 * 1024);
      netSpeedDown.push(down);
      netSpeedUp.push(up);
      if (netSpeedDown.length > NET_SPEED_POINTS) { netSpeedDown.shift(); netSpeedUp.shift(); }
      renderNetSpeed();
    }
  } catch (e) { /* 采样异常时保留占位，不编造读数 */ }
  finally { netSpeedBusy = false; }
}

function netSpeedStart() {
  if (netSpeedTimer || typeof api.networkSpeed !== 'function') return;
  netSpeedDown = [];
  netSpeedUp = [];
  netSpeedTimer = setInterval(sampleNetSpeed, NET_SPEED_INTERVAL);
  sampleNetSpeed();
  // 进入页面时快速预热 3 个真实采样点，避免曲线长时间是一条水平线
  for (let i = 1; i <= 3; i++) setTimeout(sampleNetSpeed, i * 450);
}

function netSpeedStop() {
  if (netSpeedTimer) { clearInterval(netSpeedTimer); netSpeedTimer = null; }
}

function isOpenWifi(n) {
  const a = String((n && n.auth) || '').toLowerCase();
  return !a || /open|none|开放|无加密|未加密/.test(a);
}

function netSignalSvg(signal) {
  const s = Math.max(0, Math.min(100, Number(signal) || 0));
  const levels = s >= 75 ? 4 : s >= 50 ? 3 : s >= 25 ? 2 : s > 0 ? 1 : 0;
  return '<svg class="net-sig-ico" viewBox="0 0 22 18" aria-hidden="true">' +
    [0, 1, 2, 3].map(i =>
      '<rect class="' + (i < levels ? 'on' : 'off') + '" x="' + (2 + i * 5) + '" y="' + (14 - (i + 1) * 3) +
      '" width="3" height="' + ((i + 1) * 3) + '" rx="1"/>'
    ).join('') + '</svg>';
}

function netDetailRows(pairs) {
  return pairs.filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => '<div class="nd-row"><span>' + escapeAttr(k) + '</span><b>' + escapeAttr(String(v)) + '</b></div>')
    .join('');
}

function netCard(title, state, rowsHtml, emptyText) {
  return '<div class="net-block">' +
    '<div class="net-block-head"><b>' + escapeAttr(title) + '</b>' +
    '<span class="net-state ' + (state ? 'on' : 'off') + '">' + (state ? t('已连接') : t('未连接')) + '</span></div>' +
    (state ? rowsHtml : '<div class="net-empty">' + escapeAttr(emptyText) + '</div>') +
    '</div>';
}

async function refreshNetworkInfo() {
  const box = $('#net-info');
  if (!box) return null;
  try {
    const r = await api.networkInfo();
    if (!r || !r.ok) {
      box.innerHTML = '<div class="status-box">' + escapeAttr(t('读取网络信息失败：') + ((r && r.error) || t('未知错误'))) + '</div>';
      return null;
    }
    netInfoCache = r;
    const w = r.wifi || {};
    const e = r.ethernet || {};
    const sw = $('#btn-net-toggle');
    if (sw) {
      const on = !!r.wifiEnabled;
      sw.classList.toggle('off', !on);
      sw.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    const connEl = $('#nx-net-conn');
    if (connEl) {
      connEl.textContent = w.connected
        ? t('已连接') + ' ' + (w.ssid || '')
        : (e.connected ? t('已连接') + ' ' + t('有线网络') : t('未连接'));
    }
    const active = w.connected ? w : (e.connected ? e : null);
    const rows = active
      ? netDetailRows([
          ['IP', active.ip || '--'],
          [t('网关'), active.gateway || '--'],
          [t('信号强度'), w.connected ? (w.signal ? w.signal + '%' : '--') : (e.speed || '--')]
        ])
      : netDetailRows([['IP', '--'], [t('网关'), '--'], [t('信号强度'), '--']]);
    box.innerHTML = rows;
    return r;
  } catch (err) {
    box.innerHTML = '<div class="status-box">' + escapeAttr(t('读取网络信息失败：') + err.message) + '</div>';
    return null;
  }
}

async function scanNetworks(force = false) {
  const btn = $('#btn-net-scan');
  const list = $('#net-list');
  if (!btn || !list) return;
  if (!force && netScannedAt && Date.now() - netScannedAt < 15000 && list.querySelector('[data-ssid]')) return;
  setBtnLoading(btn, true);
  list.innerHTML = '<div class="status-box">' + escapeAttr(t('正在扫描附近 Wi-Fi…')) + '</div>';
  try {
    const r = await api.networkScan();
    const raw = (r && r.networks) || [];
    const curSsid = (r && r.ssid) || '';
    // 同一 SSID 可能有多个 BSSID，只保留信号最强的一个
    const bySsid = new Map();
    raw.forEach(n => {
      const key = String(n.ssid || '').trim();
      if (!key) return;
      const prev = bySsid.get(key);
      if (!prev || (Number(n.signal) || 0) > (Number(prev.signal) || 0)) bySsid.set(key, n);
    });
    const nets = Array.from(bySsid.values()).sort((a, b) => {
      const ca = a.ssid === curSsid && r.connected ? 1 : 0;
      const cb = b.ssid === curSsid && r.connected ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return (Number(b.signal) || 0) - (Number(a.signal) || 0);
    });
    netScannedAt = Date.now();
    netScanCache = { nets, curSsid, connected: !!r.connected };
    netPage = 1;
    renderNetList();
    await refreshNetworkInfo();
  } catch (e) {
    netScanCache = null;
    list.innerHTML = '<div class="status-box">' + escapeAttr(t('扫描失败：') + e.message) + '</div>';
    const pager = $('#net-pager');
    if (pager) pager.classList.add('hidden');
  } finally { setBtnLoading(btn, false); }
}

function renderNetList() {
  const list = $('#net-list'), pager = $('#net-pager'), countEl = $('#nx-net-count'), card = pager && pager.closest('.nx-net-card');
  if (!list) return;
  const cache = netScanCache;
  const nets = cache ? cache.nets : [];
  if (countEl) countEl.textContent = nets.length ? nets.length + ' ' + t('个网络') : '';
  if (!nets.length) {
    list.innerHTML = '<div class="status-box">' + escapeAttr(t('未扫描到可用 Wi-Fi')) + '</div>';
    if (pager) pager.classList.add('hidden');
    if (card) card.classList.remove('has-pager');
    return;
  }
  const pages = Math.max(1, Math.ceil(nets.length / NET_PAGE_SIZE));
  if (netPage > pages) netPage = pages;
  if (netPage < 1) netPage = 1;
  const start = (netPage - 1) * NET_PAGE_SIZE;
  const slice = nets.slice(start, start + NET_PAGE_SIZE);
  list.innerHTML = slice.map(n => {
    const connected = n.ssid === cache.curSsid && cache.connected;
    const meta = [n.auth, n.band, n.channel].filter(Boolean).join(' · ');
    return '<button type="button" class="net-row' + (connected ? ' connected' : '') +
      '" data-ssid="' + escapeAttr(n.ssid) + '" data-auth="' + escapeAttr(n.auth || '') + '">' +
      netSignalSvg(n.signal) +
      '<span class="net-row-main"><span class="net-row-name"><span>' + escapeAttr(n.ssid) + '</span></span>' +
      (meta ? '<span class="net-row-meta">' + escapeAttr(meta) + '</span>' : '') + '</span>' +
      (connected ? '<span class="net-badge">' + t('已连接') + '</span>' : '') +
      (isOpenWifi(n) ? '' : NET_LOCK_SVG) +
      '</button>';
  }).join('');
  $$('#net-list [data-ssid]').forEach(b => {
    b.onclick = () => {
      if (b.classList.contains('connected')) { toast(t('已连接到 ') + b.dataset.ssid); return; }
      connectNetwork(b.dataset.ssid, b.dataset.auth);
    };
  });
  if (pager) {
    if (pages > 1) {
      pager.classList.remove('hidden');
      if (card) card.classList.add('has-pager');
      pager.innerHTML =
        '<button type="button" data-net-page="prev"' + (netPage <= 1 ? ' disabled' : '') + '>‹</button>' +
        '<span class="nx-net-page-txt">' + netPage + ' / ' + pages + '</span>' +
        '<button type="button" data-net-page="next"' + (netPage >= pages ? ' disabled' : '') + '>›</button>';
      $$('#net-pager [data-net-page]').forEach(b => {
        b.onclick = () => {
          const np = netPage + (b.dataset.netPage === 'next' ? 1 : -1);
          if (np < 1 || np > pages) return;
          netPage = np;
          renderNetList();
          const target = $('#net-pager [data-net-page="' + b.dataset.netPage + '"]');
          if (target && !target.disabled) setFocus(target);
        };
      });
    } else {
      pager.classList.add('hidden');
      pager.innerHTML = '';
      if (card) card.classList.remove('has-pager');
    }
  }
}

// ===== 手柄 Wi-Fi 密码虚拟键盘 =====
// 所有字符均为可聚焦按钮，沿用 gp-focus 与方向键/A/B/X/Y 体系，无需离开掌机界面唤起系统键盘；
// 「系统键盘」按钮仍可作为复杂密码的兜底入口。
const VK_LETTER_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
  ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'BKSP'],
  ['SHIFT', 'z', 'x', 'c', 'v', 'b', 'n', 'm', '-', '.']
];
const VK_SYMBOL_ROWS = [
  ['!', '#', '$', '%', '^', '&', '*', '(', ')', '_'],
  ['+', '=', '[', ']', '{', '}', '<', '>', ':', ';'],
  [',', '?', '/', '|', '\\', '~', "'", '"', '@', 'BKSP'],
  ['ABC', '1', '2', '3', '4', '5', '6', '7', '8', '9']
];

function vkKeyLabel(code) {
  if (code === 'BKSP') return '⌫';
  if (code === 'SHIFT') return vkState && vkState.upper ? '⇧ ' + t('大写') : '⇧ ' + t('小写');
  if (code === 'ABC') return t('字母');
  if (vkState && vkState.upper && /^[a-z]$/.test(code)) return code.toUpperCase();
  return code;
}

function renderVk() {
  const s = vkState;
  if (!s || !modalOpen()) return;
  const rows = s.page === 'letter' ? VK_LETTER_ROWS : VK_SYMBOL_ROWS;
  const keys = $$('#vk-grid .vk-key');
  rows.flat().forEach((code, i) => {
    const el = keys[i];
    if (!el) return;
    el.dataset.vk = code;
    el.textContent = vkKeyLabel(code);
    el.classList.toggle('fn', code === 'BKSP' || code === 'SHIFT' || code === 'ABC');
  });
  const val = $('#vk-display-val');
  if (val) {
    val.textContent = s.value ? (s.reveal ? s.value : '●'.repeat(s.value.length)) : t('输入 Wi-Fi 密码');
    val.classList.toggle('placeholder', !s.value);
  }
  const cnt = $('#vk-display-count');
  if (cnt) cnt.textContent = s.value.length + ' / 64';
  const sym = $('#vk-fn [data-vk="SYM"]');
  if (sym) sym.textContent = s.page === 'letter' ? t('符号') : t('字母');
  const rev = $('#vk-fn [data-vk="REVEAL"]');
  if (rev) rev.textContent = s.reveal ? t('隐藏密码') : t('显示密码');
}

function vkNavigate(dir) {
  const keys = $$('#modal .vk-key, #modal .vk-fn-key').filter(isShown);
  if (!keys.length) return;
  if (!focusEl || !keys.includes(focusEl)) { setFocus(keys[0]); return; }
  const r = focusEl.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  let best = null, bestScore = Infinity;
  for (const el of keys) {
    if (el === focusEl) continue;
    const k = el.getBoundingClientRect();
    const dx = (k.left + k.width / 2) - cx;
    const dy = (k.top + k.height / 2) - cy;
    let primary, secondary;
    if (dir === 'left') { if (dx >= -4) continue; primary = -dx; secondary = Math.abs(dy); }
    else if (dir === 'right') { if (dx <= 4) continue; primary = dx; secondary = Math.abs(dy); }
    else if (dir === 'up') { if (dy >= -4) continue; primary = -dy; secondary = Math.abs(dx); }
    else { if (dy <= 4) continue; primary = dy; secondary = Math.abs(dx); }
    const score = primary + secondary * 3;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) setFocus(best);
}

async function finishWifiConnect(ssid) {
  toast(t('已连接 Wi-Fi：') + ssid);
  netScannedAt = 0;
  await refreshNetworkInfo();
  await scanNetworks(true);
}

async function vkConnect() {
  const s = vkState;
  if (!s || s.busy) return;
  if (!s.value) { toast(t('请输入 Wi-Fi 密码')); return; }
  const btn = $('#vk-go');
  s.busy = true;
  if (btn) { btn.disabled = true; btn.textContent = t('连接中…'); }
  let r;
  try { r = await api.networkConnect(s.ssid, s.value); }
  catch (e) { r = { ok: false, error: e.message }; }
  if (btn && vkState === s) { btn.disabled = false; btn.textContent = t('连接'); }
  if (r && r.ok) {
    closeModal();
    await finishWifiConnect(s.ssid);
  } else {
    s.busy = false;
    toast(t('连接失败：') + ((r && r.error) || t('未知错误')));
  }
}

function vkPress(code) {
  const s = vkState;
  if (!s || !modalOpen() || s.busy) return;
  if (code === 'BKSP') s.value = s.value.slice(0, -1);
  else if (code === 'SHIFT') s.upper = !s.upper;
  else if (code === 'ABC') s.page = 'letter';
  else if (code === 'SYM') s.page = s.page === 'letter' ? 'symbol' : 'letter';
  else if (code === 'SPACE') { if (s.value.length < 64) s.value += ' '; }
  else if (code === 'CLEAR') s.value = '';
  else if (code === 'REVEAL') s.reveal = !s.reveal;
  else if (code === 'GO') { vkConnect(); return; }
  else if (code === 'CANCEL') { closeModal(); return; }
  else if (code === 'NATIVE') { openWifiNativeModal(s.ssid); return; }
  else if (code.length === 1 && s.value.length < 64) {
    s.value += (/^[a-z]$/.test(code) && s.upper) ? code.toUpperCase() : code;
  }
  renderVk();
}

function openWifiKeyboardModal(ssid) {
  const gridHtml = VK_LETTER_ROWS.flat().map((code, i) =>
    '<button type="button" class="vk-key' + (['BKSP', 'SHIFT', 'ABC'].includes(code) ? ' fn' : '') +
    '" data-vk-idx="' + i + '" data-vk="' + escapeAttr(code) + '"></button>').join('');
  const fnHtml = [
    ['SYM', t('符号')], ['SPACE', t('空格')], ['REVEAL', t('显示密码')],
    ['CLEAR', t('清空')], ['NATIVE', t('系统键盘')], ['GO', t('连接')], ['CANCEL', t('取消')]
  ].map(([code, label]) =>
    '<button type="button" class="vk-fn-key' + (code === 'GO' ? ' primary' : '') +
    '" id="' + (code === 'GO' ? 'vk-go' : '') + '" data-vk="' + code + '">' + escapeAttr(label) + '</button>').join('');
  const key = (act, label) => '<span><span class="pad-key">' + escapeAttr(padComboLabel(act)) + '</span>' + escapeAttr(t(label)) + '</span>';
  openModal(t('连接 Wi-Fi · ') + ssid,
    '<div class="vk-box">' +
      '<p class="vk-hint">' + escapeAttr(t('手柄直接输入密码，无需外接键盘')) + '</p>' +
      '<div class="vk-display"><span id="vk-display-val" class="vk-display-val placeholder"></span>' +
        '<span id="vk-display-count" class="vk-display-count">0 / 64</span></div>' +
      '<div id="vk-grid" class="vk-grid">' + gridHtml + '</div>' +
      '<div id="vk-fn" class="vk-fn">' + fnHtml + '</div>' +
      '<div class="vk-hint-bar">' +
        '<span><span class="pad-key">' + escapeAttr(padComboLabel('up') + padComboLabel('down') + padComboLabel('left') + padComboLabel('right')) + '</span>' + escapeAttr(t('选择')) + '</span>' +
        key('confirm', '输入') + key('favorite', '退格') + key('media', '符号页') + key('cancel', '关闭') +
      '</div>' +
    '</div>', true);
  vkState = { ssid, value: '', upper: false, page: 'letter', reveal: false, busy: false };
  renderVk();
  $$('#modal .vk-key, #modal .vk-fn-key').forEach(el => {
    el.onclick = () => vkPress(el.dataset.vk);
  });
  const first = $('#vk-grid .vk-key');
  if (first) setFocus(first);
}

function openWifiNativeModal(ssid) {
  vkState = null;
  openModal(t('连接 Wi-Fi · ') + ssid, `
    <p class="hint">${escapeAttr(t('请输入「' + ssid + '」的 Wi-Fi 密码。'))}</p>
    <label class="u-url-label">${escapeAttr(t('Wi-Fi 密码'))}<input id="wifi-pass" type="password" data-input="text" placeholder="${escapeAttr(t('输入密码'))}"></label>
    <div class="settings-actions">
      <button class="btn" id="wifi-cancel">${escapeAttr(t('取消'))}</button>
      <button class="btn primary" id="wifi-go">${escapeAttr(t('连接'))}</button>
    </div>
  `);
  const pass = $('#wifi-pass');
  if (pass) pass.onkeydown = (e) => { if (e.key === 'Enter') $('#wifi-go').click(); };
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
      await finishWifiConnect(ssid);
    } else toast(t('连接失败：') + ((r && r.error) || t('未知错误')));
  };
}

async function connectNetwork(ssid, auth) {
  if (!ssid) return;
  if (isOpenWifi({ auth })) {
    let r;
    try { r = await api.networkConnect(ssid, ''); }
    catch (e) { r = { ok: false, error: e.message }; }
    if (r && r.ok) await finishWifiConnect(ssid);
    else toast(t('连接失败：') + ((r && r.error) || t('未知错误')));
    return;
  }
  openWifiKeyboardModal(ssid);
}

async function refreshStorageInfo() {
  const box = $('#storage-groups');
  if (!box) return;
  box.innerHTML = '<div class="status-box">正在读取存储信息…</div>';
  try {
    const r = await api.storageInfo();
    if (!r || !r.ok) {
      box.innerHTML = '<div class="status-box">读取存储失败：' + escapeAttr((r && r.error) || t('未知错误')) + '</div>';
      return;
    }
    const disks = (r.disks || []).slice();
    const total = disks.reduce((s, d) => s + (Number(d.size) || 0), 0);
    const used = disks.reduce((s, d) => s + (Number(d.used) || 0), 0);
    const pct = total > 0 ? Math.round(used / total * 100) : 0;
    const C = 2 * Math.PI * 62;
    const dash = Math.round(C * pct / 100);
    const catName = { internal: t('内部存储'), sd: t('SD 卡'), external: t('外置存储') };
    const colors = ['grad-pink', 'grad-blue', 'grad-green'];
    const cards = disks.slice(0, 3).map((d, i) => {
      const name = d.letter + (d.label ? ' ' + d.label : '') + ' · ' + (catName[d.category] || t('存储'));
      return '<div class="nx-stor-card"><div class="nx-stor-card-top"><b>' + escapeAttr(name) +
        '</b><span>' + Math.round(d.percent || 0) + '%</span></div>' +
        '<div class="nx-stor-bar ' + colors[i % colors.length] + '"><i style="width:' +
        Math.min(100, Math.max(0, d.percent || 0)) + '%"></i></div>' +
        '<div class="nx-stor-card-foot"><span>' + fmtBytes(d.used) + ' / ' + fmtBytes(d.size) +
        '</span><span>' + t('剩余') + ' ' + fmtBytes(d.free) + '</span></div></div>';
    }).join('') || '<div class="nx-stor-card"><div class="storage-empty">' + t('未检测到磁盘') + '</div></div>';
    box.innerHTML =
      '<div class="nx-stor-donut"><svg viewBox="0 0 160 160" aria-hidden="true">' +
      '<circle class="nx-stor-ring-bg" cx="80" cy="80" r="62"/>' +
      '<circle class="nx-stor-ring-fg" cx="80" cy="80" r="62" stroke-dasharray="' + dash + ' ' + C + '"/>' +
      '</svg><div class="nx-stor-donut-txt"><b>' + pct + '%</b><span>' + t('已用') + '</span><small>' +
      fmtBytes(used) + ' / ' + fmtBytes(total) + '</small></div></div>' +
      '<div class="nx-stor-cards">' + cards + '</div>';
  } catch (e) { box.innerHTML = '<div class="status-box">读取存储失败：' + escapeAttr(e.message) + '</div>'; }
}

async function refreshPowerPanel() {
  const btn = $('#btn-exit');
  if (!btn) return;
  try {
    const st = await api.autostartStatus();
    const hide = !!(st && st.shellReplaced);
    btn.classList.toggle('hidden', hide);
    if (hide && focusEl === btn) { clearFocus(); setFocus(defaultFocus()); }
  } catch (e) { btn.classList.remove('hidden'); }
}

function openVibrateTest() {
  openModal(t('震动检测'), `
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

// 顶部状态栏图标（nebula-x statusbar 套图）：按真实状态切换变体
const SB_ICON_DIR = 'assets/nx-icons/statusbar/';
function setStatusBarIcon(id, name, hidden, dir) {
  const img = $('#' + id);
  if (!img) return;
  if (hidden) { img.classList.add('is-hidden'); return; }
  img.classList.remove('is-hidden');
  const src = (dir || SB_ICON_DIR) + name + '.png';
  if (img.getAttribute('src') !== src) img.setAttribute('src', src);
}

// TDP 档位仅保留设置项的兼容计算，不再显示状态栏模式徽章或性能模式 UI
function powerModeOfWatts(watts) {
  const w = Math.max(8, Math.min(28, Math.round(Number(watts) || 28)));
  return w <= 12 ? 'quiet' : (w <= 22 ? 'balanced' : 'beast');
}
function applyPowerModeUI(watts) {
  return powerModeOfWatts(watts);
}
async function setTdp(watts, notify = true) {
  const w = Math.max(8, Math.min(28, Math.round(Number(watts) || 28)));
  const mode = applyPowerModeUI(w);
  settings.tdp = w;
  settings.powerMode = mode;
  try { await api.saveSettings(settings); } catch (e) { /* ignore */ }
  let r = null;
  try { if (api.powerSetTdp) r = await api.powerSetTdp(w); } catch (e) { r = { ok: false }; }
  if (notify) toast(r && r.applied ? t('TDP 档位已保存') : t('TDP 档位已保存') + '（' + t('当前设备未提供硬件 TDP 接口') + '）');
}

async function refreshStatusBarIcons() {
  // 网络：Wi-Fi 强/弱/断开，有线时显示有线图标
  try {
    const r = netInfoCache || (window.api && api.networkInfo ? await api.networkInfo() : null);
    if (r && r.ok) {
      const w = r.wifi || {};
      const e = r.ethernet || {};
      if (w.connected) {
        setStatusBarIcon('sb-wifi', (Number(w.signal) || 0) >= 60 ? 'wifi-strong' : 'wifi-weak');
      } else if (e.connected) {
        setStatusBarIcon('sb-wifi', 'ethernet');
      } else {
        setStatusBarIcon('sb-wifi', 'wifi-off');
      }
      const wifiEl = $('#sb-wifi');
      if (wifiEl) wifiEl.title = w.connected ? (w.ssid + ' (' + (w.signal || 0) + '%)') : (e.connected ? '有线网络' : 'Wi-Fi 未连接');
    }
  } catch (_) {}

  // 手柄：已连接 / 带电量
  try {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
    const pad = pads[0];
    const padEl = $('#sb-pad');
    if (pad) {
      const hasBattery = typeof pad.batteryLevel === 'number' && pad.batteryLevel >= 0;
      setStatusBarIcon('sb-pad', hasBattery ? 'pad-battery' : 'pad-connected');
      if (padEl) { padEl.classList.remove('is-idle'); padEl.title = hasBattery ? ('手柄电量 ' + Math.round(pad.batteryLevel * 100) + '%') : (pad.id || '手柄已连接'); }
    } else {
      setStatusBarIcon('sb-pad', 'pad-connected');
      if (padEl) { padEl.classList.add('is-idle'); padEl.title = '手柄未连接'; }
    }
  } catch (_) {}

  // CPU 温度：与 UI 设计图保持一致，始终显示 "CPU XX°C"；读不到真实温度时显示 "--°C"，不伪造数值
  const chip = $('.nx-cpu-chip');
  if (chip) {
    let c = null;
    try {
      if (window.api && api.systemTemp) {
        const r = await api.systemTemp();
        if (r && r.ok && Number(r.celsius) >= 0) c = Math.round(Number(r.celsius));
      }
    } catch (_) {}
    const txt = chip.querySelector('.chip-text');
    if (txt) txt.textContent = c === null ? '--°C' : c + '°C';
    chip.classList.add('has-temp');
    chip.classList.toggle('is-warm', c !== null && c >= 50 && c <= 70);
    chip.classList.toggle('is-hot', c !== null && c > 70);
  }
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
  const innerTxt = unknown ? '--' : String(Math.round(level * 100));
  const outer = el.querySelector('.chip-text');
  const inner = el.querySelector('.battery-in-text');
  if (outer) outer.textContent = txt;
  if (inner) inner.textContent = innerTxt;
  el.classList.toggle('is-charging', !!charging);
  el.classList.toggle('is-low', !charging && !unknown && level <= 0.2);
  setStatusBarIcon('sb-battery', unknown ? 'battery-full' : (charging ? 'battery-charging' : (level <= 0.2 ? 'battery-low' : 'battery-full')));
  if (unknown) {
    if (fill) fill.setAttribute('width', '0');
    return;
  }
  if (fill) fill.setAttribute('width', Math.max(0.01, 17.5 * Math.min(1, Math.max(0, level))).toFixed(1));
}

function back() {
  // 当前在文本输入域：第一次按 B 只退出输入状态（手柄焦点仍停在该输入域，按 A 可重新进入）；
  // 再按 B 才执行关闭弹窗/返回等原有逻辑
  if (editingText()) {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    return;
  }
  if (lightboxOpen()) { closeShotLightbox(); return; }
  if (modalOpen()) { closeModal(); return; }
  const layer = focusLayer();
  // 第三层（设置各页）B 回第二层设置分类
  if (layer === 3) {
    setFocus($('.set-tab.active'));
    return;
  }
  // 学习园地：B 键优先执行内嵌网页后退，无历史时返回第一层左侧菜单
  if (currentView === 'study' && !overlayOpen()) {
    const wv = $('#study-webview');
    try {
      if (wv && wv.dataset.ready === '1' && wv.canGoBack && wv.canGoBack()) {
        wv.goBack();
        return;
      }
    } catch (e) { /* webview 尚未就绪 */ }
  }
  // 第二层（含商品详情页）B 回第一层左侧菜单
  if (layer === 2 || currentView === 'detail') {
    if (currentView === 'detail') {
      const target = ['home', 'recent', 'favorites'].includes(detailReturnView) ? detailReturnView : 'home';
      switchView(target);
      const cards = $$('#grid .game-card');
      if (cards.length) {
        const idx = Math.min(detailReturnSelected, cards.length - 1);
        setSelected(idx, false);
      }
    }
    setFocus($('#bottombar .nav-item.active'));
    return;
  }
  // 第一层按 B 停留在本层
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
  toast(target.favorite ? t('收藏成功') : t('取消收藏'));
}

function refocusGameCard() {
  const cards = $$('#grid .game-card');
  clearFocus();
  if (cards.length) setFocus(cards[Math.min(selected, cards.length - 1)]);
}

// 最近游玩页 Y：从最近游玩中移除当前焦点所在游戏（保留游戏本体在全部游戏库）
function removeRecentGame() {
  if (overlayOpen()) return;
  const list = visibleGames();
  const cards = $$('#grid .game-card');
  const cardIdx = focusEl && focusEl.classList && focusEl.classList.contains('game-card')
    ? cards.indexOf(focusEl) : -1;
  const idx = cardIdx >= 0 ? cardIdx : selected;
  const g = list[idx];
  if (!g) { toast(t('暂无最近游玩')); return; }
  confirmDialog(t('从最近游玩中移除'), t('确定将「{name}」从最近游玩中移除？游戏仍保留在全部游戏库中。', { name: g.name || '' }), async () => {
    const target = games.find(x => x.id === g.id);
    if (!target) return;
    target.lastPlayed = null;
    await api.saveGames(games);
    render();
    const nextCards = $$('#grid .game-card');
    clearFocus();
    if (nextCards.length) setFocus(nextCards[Math.min(idx, nextCards.length - 1)]);
    toast(t('已从最近游玩中移除'));
  });
}

// 游戏收藏页 Y：取消收藏
function unfavoriteGame() {
  if (overlayOpen()) return;
  const g = visibleGames()[selected];
  if (!g) { toast(t('暂无收藏游戏')); return; }
  confirmDialog(t('取消收藏'), t('确定取消收藏「{name}」？', { name: g.name || '' }), async () => {
    const target = games.find(x => x.id === g.id);
    if (!target) return;
    target.favorite = false;
    await api.saveGames(games);
    render();
    refocusGameCard();
    toast(t('已取消收藏'));
  });
}

// X 键：全部游戏手动导入、我的应用导入应用、商店打开电视式首字母搜索；最近游玩/收藏页无 X 功能；详情页仍为收藏
function quickFavorite() {
  if (overlayOpen()) return;
  if (currentView === 'detail') { detailFavorite(); return; }
  if (currentView === 'apps') { importApps(); return; }
  if (currentView === 'store') { openTvSearch(); return; }
  if (currentView !== 'home') return;
  openImport();
}

// Y 键：全部游戏扫描平台游戏、最近游玩移除记录、游戏收藏取消收藏、我的应用删除应用、商店更新游戏库；详情页仍为更新素材
function quickDownload() {
  if (overlayOpen()) return;
  if (currentView === 'detail') {
    const btn = $('#detail-download');
    if (currentGame && !(btn && btn.disabled)) downloadMediaFor(currentGame, 'all', btn);
    return;
  }
  if (currentView === 'apps') { deleteFocusedApp(); return; }
  if (currentView === 'recent') { removeRecentGame(); return; }
  if (currentView === 'favorites') { unfavoriteGame(); return; }
  if (currentView === 'store') {
    if (storeUI.tab === 'retro') rebuildStoreIndex();
    else if (storeUI.tab === 'pc') pcSyncLibrary();
    return;
  }
  if (currentView !== 'home') return;
  openPlatformScan();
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

// 检测面板状态：已测按键集合、摇杆峰值/回中偏移、多玩家、设备识别
let padSeen = new Set();
let padPlayer = 0;
let padPeak = { ls: 0, rs: 0 };
let padDrift = { ls: 0, rs: 0 };
let padRaw = { buttons: [], axes: [] };
let padDetect = null;
let padLayoutOverride = 'auto';
let padDiscovered = new Set();
let padLastSig = '';
let padKnownIdx = new Set();
let padTestBHoldStart = 0; // 按键检测页长按 B 退出的起始时间戳
const PAD_TEST_B_HOLD_MS = 1500; // 长按 B 退出所需时长

function padCurrentGamepad() {
  const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
  const p = pads.find(x => x && x.connected !== false);
  return (pads[padPlayer] || p) || null;
}

function padActiveProfile() {
  const pid = padLayoutOverride !== 'auto' ? padLayoutOverride : (padDetect ? padDetect.profileId : 'xbox');
  return PAD_PROFILES[pid] || PAD_PROFILES.xbox;
}

function openPadTest() {
  padTestOpen = true;
  padTestBHoldStart = 0;
  padSeen = new Set();
  padPlayer = 0;
  padPeak = { ls: 0, rs: 0 };
  padDrift = { ls: 0, rs: 0 };
  padDetect = detectPadProfile(null, settings.padType);
  padDiscovered = new Set();
  padLastSig = '';
  openModal(t('手柄按键检测'), `
    <p class="hint">${escapeAttr(t('按下手柄任意按键后自动识别型号，并按该手柄的真实按键布局标红。检测期间手柄按键仅用于检测，不会操作其它界面；完成后点击「关闭检测」或长按 B 键退出。'))}</p>
    <div class="pad-top">
      <div class="pad-slots" id="pad-slots"></div>
      <span class="pad-dev" id="pad-name">${escapeAttr(t('等待手柄 · 按任意键识别'))}</span>
      <select id="pad-layout" class="pad-layout" aria-label="${escapeAttr(t('手柄布局'))}"></select>
      <button class="btn sm" id="pad-reset">${escapeAttr(t('重置'))}</button>
    </div>
    <div class="pad-detect" id="pad-detect"></div>
    <div id="pad-visual" class="pad-visual"></div>
    <div class="pad-tested">${escapeAttr(t('按键'))} <b id="pad-tested">0</b> / <span id="pad-total">17</span> ${escapeAttr(t('已测'))}</div>
    <div id="pad-extra" class="pad-extra hidden"></div>
    <div class="pad-panels">
      <div class="pad-panel">
        <h3>${escapeAttr(t('摇杆'))} <small>${escapeAttr(t('圆度与漂移'))}</small></h3>
        <div class="pad-row"><span>${escapeAttr(t('左摇杆'))}</span><b id="pad-ls">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('圆度误差'))}</span><b id="pad-ls-round">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('松手偏移'))}</span><b id="pad-ls-drift">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('右摇杆'))}</span><b id="pad-rs">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('圆度误差'))}</span><b id="pad-rs-round">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('松手偏移'))}</span><b id="pad-rs-drift">—</b></div>
      </div>
      <div class="pad-panel">
        <h3>${escapeAttr(t('扳机'))} <small>${escapeAttr(t('压感与行程'))}</small></h3>
        <div class="pad-row"><span id="pad-lt-label">${escapeAttr(t('左扳机'))}</span><b id="pad-lt">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('最大 / 静止'))}</span><b id="pad-lt-range">—</b></div>
        <div class="pad-row"><span id="pad-rt-label">${escapeAttr(t('右扳机'))}</span><b id="pad-rt">—</b></div>
        <div class="pad-row"><span>${escapeAttr(t('最大 / 静止'))}</span><b id="pad-rt-range">—</b></div>
      </div>
    </div>
    <div class="pad-raw"><div class="pad-raw-title">${escapeAttr(t('原始数据'))} <span id="pad-raw-range">B0–B16 · A0–A3</span></div><div id="pad-raw-data">${escapeAttr(t('等待手柄…'))}</div></div>
    <div class="modal-actions"><button class="btn primary" id="pad-test-close">${escapeAttr(t('关闭检测'))}</button></div>
  `, true);
  renderPadTest();
  $('#pad-test-close').onclick = closeModal;
  $('#pad-reset').onclick = () => { padSeen = new Set(); padDiscovered = new Set(); padPeak = { ls: 0, rs: 0 }; padDrift = { ls: 0, rs: 0 }; renderPadTest(); toast(t('检测数据已重置')); };
  $$('#pad-slots button').forEach(b => b.onclick = () => {
    padPlayer = Number(b.dataset.player);
    padSeen = new Set(); padDiscovered = new Set(); padLastSig = '';
    const p = padCurrentGamepad();
    padDetect = detectPadProfile(p, settings.padType);
    renderPadTest();
  });
  const layout = $('#pad-layout');
  if (layout) {
    layout.innerHTML = PAD_PROFILE_LIST.map(x =>
      '<option value="' + x.id + '">' + escapeAttr(x.label()) + '</option>'
    ).join('');
    layout.value = padLayoutOverride;
    layout.onchange = () => {
      padLayoutOverride = layout.value || 'auto';
      padSeen = new Set(); padDiscovered = new Set(); padLastSig = '';
      const p = padCurrentGamepad();
      padDetect = detectPadProfile(p, settings.padType);
      renderPadTest();
    };
  }
}

function renderPadSlots() {
  const box = $('#pad-slots');
  if (!box) return;
  box.innerHTML = [0, 1, 2, 3].map(i =>
    '<button class="' + (i === padPlayer ? 'on' : '') + '" data-player="' + i + '">P' + (i + 1) + '</button>'
  ).join('');
}

function padMarkSeen(idx) {
  const key = 'B' + idx;
  if (!padSeen.has(key)) { padSeen.add(key); updateTestedCount(); }
}

function updateTestedCount() {
  const el = $('#pad-tested');
  if (el) el.textContent = padSeen.size;
  const total = $('#pad-total');
  if (total) total.textContent = padKnownIdx.size || 17;
}

function renderPadDetectInfo() {
  const box = $('#pad-detect');
  if (!box) return;
  const d = padDetect;
  const prof = padActiveProfile();
  const p = padCurrentGamepad();
  const havePad = !!p;
  const badge = d && d.standard
    ? '<span class="pad-badge ok">' + escapeAttr(t('标准映射')) + '</span>'
    : '<span class="pad-badge warn">' + escapeAttr(t('非标准映射')) + '</span>';
  const parts = [];
  if (d && havePad) {
    parts.push('<b>' + escapeAttr(d.model) + '</b>');
    parts.push(escapeAttr(d.vendor));
    if (d.vid && d.pid) parts.push('VID ' + d.vid + ' · PID ' + d.pid);
    parts.push((d.buttonCount || 0) + ' ' + escapeAttr(t('键')) + ' / ' + (d.axisCount || 0) + ' ' + escapeAttr(t('轴')));
    if (!/^VID [0-9a-f]{4}$/i.test(d.reason)) parts.push(escapeAttr(d.reason));
  } else {
    parts.push('<b>' + escapeAttr(t('等待手柄 · 按任意键识别')) + '</b>');
  }
  box.innerHTML = badge + '<span class="pad-detect-text">' + parts.join('<i>·</i>') + '</span>' +
    '<span class="pad-detect-layout">' + escapeAttr(t('当前布局')) + '：' + escapeAttr(prof.name()) + '</span>';
}

function renderPadTest() {
  const box = $('#pad-visual');
  if (!box) return;
  const p = padCurrentGamepad();
  const btnCount = p && p.buttons ? p.buttons.length : 17;
  const prof = padActiveProfile();
  const isGeneric = prof.id === 'generic';
  box.innerHTML = PAD_ART_SVG;
  padKnownIdx = new Set();

  // 按识别出的手柄布局，把每个 SVG 按键位置绑定到该型号的真实物理索引
  $$('#pad-visual .pzi-k[data-p]').forEach(g => {
    const pos = g.dataset.p;
    const txt = g.querySelector('text.pzi-l');
    let idx = null, label = '';
    if (g.dataset.pos && prof.facePos) {
      idx = prof.facePos[g.dataset.pos];
      label = prof.faceLabel[g.dataset.pos] || '';
    } else if (!g.dataset.pos && prof.map) {
      const key = PAD_ART_ALIAS[pos] || pos;
      idx = prof.map[pos];
      label = padLabelText(prof, key);
    }
    g.removeAttribute('data-idx');
    g.classList.toggle('pad-na', isGeneric || idx == null || idx >= btnCount);
    if (isGeneric || idx == null || idx >= btnCount) {
      if (txt) txt.textContent = '—';
    } else {
      g.setAttribute('data-idx', String(idx));
      padKnownIdx.add(idx);
      if (txt) txt.textContent = label;
    }
  });
  const clt = $('#pad-visual [data-c="lt"] .pzi-cn');
  if (clt) clt.textContent = padLabelText(prof, 'lt');
  const crt = $('#pad-visual [data-c="rt"] .pzi-cn');
  if (crt) crt.textContent = padLabelText(prof, 'rt');
  // 左右扳机由下方行程面板检测，不重复列入扩展按键区
  if (!isGeneric && prof.map) {
    ['lt', 'rt'].forEach(k => {
      const idx = prof.map[k];
      if (idx != null && idx < btnCount) padKnownIdx.add(idx);
    });
  }
  const ltLabel = $('#pad-lt-label'), rtLabel = $('#pad-rt-label');
  if (ltLabel) ltLabel.textContent = padLabelText(prof, 'lt') + ' ' + t('左扳机');
  if (rtLabel) rtLabel.textContent = padLabelText(prof, 'rt') + ' ' + t('右扳机');
  const rawRange = $('#pad-raw-range');
  if (rawRange) rawRange.textContent = 'B0–B' + Math.max(0, btnCount - 1) + ' · A0–A' + Math.max(0, (p && p.axes ? p.axes.length : 4) - 1);

  renderPadExtra(btnCount);
  renderPadSlots();
  renderPadDetectInfo();
  updateTestedCount();
}

function renderPadExtra(btnCount) {
  const box = $('#pad-extra');
  if (!box) return;
  const prof = padActiveProfile();
  const isGeneric = prof.id === 'generic';
  const items = [];
  if (isGeneric) {
    for (let i = 0; i < btnCount; i++) items.push({ idx: i, label: 'B' + i });
  } else {
    // 该型号已知的 B17+ 扩展键（仅显示浏览器实际暴露的编号）
    const used = new Set();
    (prof.extra || []).forEach(e => {
      if (e.idx < btnCount && !used.has(e.idx)) { items.push({ idx: e.idx, label: padResolveExtraLabel(e) }); used.add(e.idx); }
    });
    // 其余未映射到图形的按键自动列出，避免「数据有反应但不标红」
    for (let i = 0; i < btnCount; i++) {
      if (!padKnownIdx.has(i) && !used.has(i)) { items.push({ idx: i, label: 'B' + i }); used.add(i); }
    }
    padDiscovered.forEach(i => {
      if (i < btnCount && !used.has(i)) { items.push({ idx: i, label: 'B' + i }); used.add(i); }
    });
  }
  items.sort((a, b) => a.idx - b.idx);
  items.forEach(it => padKnownIdx.add(it.idx));
  if (!items.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  const title = isGeneric
    ? t('非标准映射：按设备原始编号显示，按下任意键都会在此标红')
    : t('扩展按键（标准 17 键以外）');
  box.innerHTML = '<div class="pad-extra-title">' + escapeAttr(title) + '</div><div class="pad-extra-keys">' +
    items.map(it => '<span class="pad-extra-key" data-idx="' + it.idx + '"><b>B' + it.idx + '</b><span>' + escapeAttr(it.label) + '</span></span>').join('') +
    '</div>';
}

function setNum(id, val) {
  const el = $('#' + id);
  if (el) el.textContent = val;
}

function updatePadTest(p) {
  if (!padTestOpen || !p) return;
  const btnCount = p.buttons ? p.buttons.length : 0;
  const sig = String(p.id || '') + '|' + String(p.mapping || '') + '|' + btnCount + '|' + padLayoutOverride + '|' + padPlayer;
  if (sig !== padLastSig) {
    padLastSig = sig;
    padDetect = detectPadProfile(p, settings.padType);
    padSeen = new Set();
    padDiscovered = new Set();
    renderPadTest();
  }
  padRaw = { buttons: p.buttons.map(b => b.value || (b.pressed ? 1 : 0)), axes: (p.axes || []).slice() };
  const d = padDetect;
  const name = $('#pad-name');
  if (name && d) name.textContent = d.model + ' · ' + d.vendor + (d.standard ? '' : ' · ' + t('非标准映射'));

  // 按识别出的手柄型号，把每个按下的物理索引点亮到对应图形位置
  $$('#pad-visual .pzi-k[data-idx]').forEach(el => {
    const idx = Number(el.dataset.idx);
    const btn = p.buttons[idx];
    const on = !!(btn && (btn.pressed || btn.value > 0.5));
    el.classList.toggle('on', on);
    if (on) { padMarkSeen(idx); el.classList.add('ok'); }
  });

  // 发现图形与已知扩展键之外的按键：立即追加编号格并标红，保证数据有反应就一定可见
  let added = false;
  padRaw.buttons.forEach((v, i) => {
    if (v > 0.5 && !padKnownIdx.has(i)) { padDiscovered.add(i); added = true; }
  });
  if (added) { renderPadExtra(btnCount); updateTestedCount(); }

  $$('#pad-extra .pad-extra-key[data-idx]').forEach(el => {
    const idx = Number(el.dataset.idx);
    const btn = p.buttons[idx];
    const on = !!(btn && (btn.pressed || btn.value > 0.5));
    el.classList.toggle('on', on);
    if (on) { padMarkSeen(idx); el.classList.add('ok'); }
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
    setNum('pad-' + tag + '-drift', padDrift[tag] >= 0.1 ? padDrift[tag].toFixed(2) + t(' 漂移?') : (padDrift[tag] > 0.02 ? padDrift[tag].toFixed(2) : '—'));
    const call = $('#pad-visual [data-c="' + tag + '"]');
    if (call) call.classList.toggle('on', mag > 0.1);
    const cv = $('#pad-visual [data-v="' + tag + '"]');
    if (cv) cv.textContent = x.toFixed(2) + ', ' + y.toFixed(2);
  });

  // 扳机：压感行程填充 + 最大/静止；非标准映射只显示原始数值，不套用位置图形
  const prof = padActiveProfile();
  const trigOk = prof.id !== 'generic' && prof.map.lt === 6 && prof.map.rt === 7;
  const trig = parseFloat($('#pad-visual svg')?.getAttribute('data-trig')) || 28.2;
  [['lt', 6], ['rt', 7]].forEach(([tag, idx]) => {
    const raw = p.buttons[idx] ? (p.buttons[idx].value || 0) : 0;
    const tf = trigOk ? $('#pad-visual [data-t="' + tag + '"]') : null;
    if (tf) tf.style.transform = 'translateY(' + (-raw * trig).toFixed(2) + 'px)';
    const pct = Math.round(raw * 100);
    setNum('pad-' + tag, pct + '%');
    const call = trigOk ? $('#pad-visual [data-c="' + tag + '"]') : null;
    if (call) call.classList.toggle('on', raw > 0.05);
    if (trigOk && raw > 0.05 && padKnownIdx.has(idx)) padMarkSeen(idx);
    const cv = $('#pad-visual [data-v="' + tag + '"]');
    if (cv) cv.textContent = pct + '%';
  });
  const ltIdle = padRaw.buttons[6] == null ? '—' : Math.round(padRaw.buttons[6] * 100) + '%';
  setNum('pad-lt-range', ltIdle);
  setNum('pad-rt-range', padRaw.buttons[7] == null ? '—' : Math.round(padRaw.buttons[7] * 100) + '%');

  // 原始数据：当前按下的索引同步标红
  const rawBox = $('#pad-raw-data');
  if (rawBox) {
    const bs = padRaw.buttons.map((v, i) =>
      '<span class="' + (v > 0.5 ? 'on' : '') + '">B' + i + ' <b>' + Math.round(v * 100) + '</b></span>'
    ).join('');
    const as = padRaw.axes.map((v, i) => '<span>A' + i + ' <b>' + v.toFixed(2) + '</b></span>').join('');
    rawBox.innerHTML = '<div class="pad-raw-line">' + bs + '</div><div class="pad-raw-line">' + as + '</div>';
  }
}

function vibrate(kind) {
  const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
  const p = pads[padPlayer] && pads[padPlayer].connected ? pads[padPlayer] : pads.find(x => x && x.connected);
  if (!p) { toast(t('未检测到手柄')); return; }
  const act = p.vibrationActuator || (p.hapticActuators && p.hapticActuators[0]);
  if (!act || !act.playEffect) { toast(t('此手柄不支持震动')); return; }
  try {
    const cfg = kind === 'light' ? { duration: 200, strongMagnitude: 0.15, weakMagnitude: 0.35 }
      : kind === 'pulse' ? { duration: 600, strongMagnitude: 0.8, weakMagnitude: 0.4, startDelay: 0 }
        : { duration: 500, strongMagnitude: 1, weakMagnitude: 1 };
    if (act.playEffect.length !== undefined && kind !== 'pulse') act.playEffect('dual-rumble', cfg).catch(() => {});
    else if (act.playEffect) act.playEffect('dual-rumble', cfg).catch(() => {});
    toast(kind === 'light' ? t('轻震') : kind === 'pulse' ? t('脉冲震动') : t('重震'));
  } catch (e) { toast(t('震动调用失败')); }
}

// 手柄轮询永不因单次界面异常中断：把每次轮询逻辑包在 gamepadTick 中，由本函数兜底
// 使用独立 16ms 定时器而非 requestAnimationFrame，避免商店加载/渲染卡顿导致肩键按下边沿漏采
function gamepadLoop(ts) {
  try {
    gamepadTick(ts);
  } catch (e) {
    console.error('[NebulaX UI] gamepadTick error', e);
    gpPrevMatch = {};
    gpPrevPressed = new Set();
  }
}

function gamepadTick(ts) {
  const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : [];
  const p = pads.find(x => x && x.connected);
  const pressedSet = pressedPadSet(p);
  const pressedKey = Array.from(pressedSet).sort().join('+');
  // 启动动画或商店搜索进行中屏蔽全部手柄操作，转圈期间无法点击任何页面
  if (introActive || storeSearching) {
    gpPrevMatch = {};
    gpPrevPressed = new Set(pressedSet);
    syncShoulderLatch(pressedSet);
    return;
  }
  // 检测面板打开时独占手柄：按键只用于检测图点亮与原始数据展示，
  // 不驱动主界面导航/确认/返回，也不触发收藏/素材/切标签/系统快捷键等任何动作。
  // 同步按键状态，避免关闭检测后残留按键被当作"新按下"误触发；关闭后自动恢复正常。
  if (padTestOpen) {
    const target = padCurrentGamepad();
    if (target) updatePadTest(target);
    else {
      const nm = $('#pad-name');
      if (nm) nm.textContent = t('等待手柄 · 按任意键识别');
    }
    // 长按 B 键 1.5 秒退出检测；短按 B 只作为普通检测按键点亮图形
    const closeBtn = $('#pad-test-close');
    if (pressedSet.has('b')) {
      if (!padTestBHoldStart) padTestBHoldStart = ts;
      const held = ts - padTestBHoldStart;
      if (closeBtn) {
        closeBtn.classList.add('holding');
        closeBtn.style.setProperty('--pad-hold-pct', Math.min(100, held / PAD_TEST_B_HOLD_MS * 100) + '%');
        closeBtn.textContent = t('长按 B 退出') + ' · ' + Math.max(0, (PAD_TEST_B_HOLD_MS - held) / 1000).toFixed(1) + 's';
      }
      if (held >= PAD_TEST_B_HOLD_MS) {
        padTestBHoldStart = 0;
        closeModal();
        gpPrevMatch = {};
        gpPrevPressed = new Set(pressedSet);
        return;
      }
    } else if (padTestBHoldStart) {
      padTestBHoldStart = 0;
      if (closeBtn) {
        closeBtn.classList.remove('holding');
        closeBtn.style.removeProperty('--pad-hold-pct');
        closeBtn.textContent = t('关闭检测');
      }
    }
    gpPrevMatch = {};
    gpPrevPressed = new Set(pressedSet);
    syncShoulderLatch(pressedSet);
    return;
  }
  if (currentView === 'settings') {
    const conn = $('#pad-connected');
    if (conn) {
      const name = p ? t('已连接：') + (p.id || t('未知手柄')) : t('未检测到手柄');
      conn.textContent = name;
      conn.title = name;
    }
  }

  // 捕获模式：实时展示按键，按住不变持续 1 秒即锁定；锁定后手柄可在「取消 / 确定」间选择
  if (keyCapture) {
    if (!keyCapture.confirmed) {
      if (pressedKey && pressedKey !== keyCapture.lastKey) {
        keyCapture.lastKey = pressedKey;
        keyCapture.holdStart = ts;
      } else if (!pressedKey) {
        keyCapture.lastKey = '';
        keyCapture.holdStart = 0;
      } else if (keyCapture.holdStart && ts - keyCapture.holdStart >= 1000) {
        keyCapture.confirmed = true;
        showCaptureConfirmed(keyCapture.lastKey.split('+'));
      }
    } else {
      // 只响应新按下的键，避免锁定瞬间仍按住的捕获组合误触确定
      const fresh = new Set([...pressedSet].filter(id => !gpPrevPressed.has(id)));
      const navDir = bindingMatches('left', fresh) ? 'left'
        : bindingMatches('right', fresh) ? 'right'
        : bindingMatches('up', fresh) ? 'up'
        : bindingMatches('down', fresh) ? 'down' : null;
      if (navDir) { smNavigate(navDir); gpCool = ts + 170; }
      if (bindingMatches('confirm', fresh)) activate();
      else if (bindingMatches('cancel', fresh)) {
        keyCapture = null;
        if (activeMapDraft()) renderMapModal();
        else closeModal();
      }
    }
    updateCaptureDisplay(pressedSet);
    gpPrevMatch = {};
    gpPrevPressed = new Set(pressedSet);
    syncShoulderLatch(pressedSet);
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
    // 截图放大期间：仅支持页面提示的按键（LB/RB 翻页、B 关闭），方向键不翻页
    if (lightboxOpen()) {
      pollShoulder(pressedSet, ts);
      if (fire('cancel')) back();
      gpPrevMatch = {};
      gpPrevPressed = new Set(pressedSet);
      return;
    }

    // Windows 系统键盘已抬起：仅保留 B/返回与 A 重新唤起键盘，其余按键交给系统键盘，避免误触前端
    if (editingText()) {
      if (fire('cancel')) back();
      if (fire('confirm')) api.openSystemKeyboard();
      fire('favorite'); fire('media'); fire('prevTab'); fire('nextTab');
      fire('settings'); fire('home'); fire('taskmgr'); fire('showFrontend');
      gpPrevPressed = new Set(pressedSet);
      syncShoulderLatch(pressedSet);
      return;
    }

    const nav = dir => { if (ts > gpCool) { navigate(dir); gpCool = ts + 170; } };

    // 方向键：持续匹配 + 冷却，推住摇杆可连续导航
    if (bindingMatches('up', pressedSet)) nav('up');
    else if (bindingMatches('down', pressedSet)) nav('down');
    else if (bindingMatches('left', pressedSet)) nav('left');
    else if (bindingMatches('right', pressedSet)) nav('right');

    // SteamOS 按键配置弹窗：X 移除命令、B 逐级返回、A 选择、Start 跳到「完成配置」
    if (smModalOpen()) {
      if (fire('favorite')) smRemoveCommand();
      if (fire('settings')) { const apply = $('#sm-apply'); if (apply) setFocus(apply); }
      if (fire('cancel')) smBack();
      if (fire('confirm')) activate();
      gpPrevPressed = new Set(pressedSet);
      syncShoulderLatch(pressedSet);
      return;
    }

    if (fire('confirm')) activate();
    if (fire('cancel')) back();

    if (fire('favorite')) { if (vkState && modalOpen()) vkPress('BKSP'); else if (currentView === 'home' && !overlayOpen()) openHomeSort(); else quickFavorite(); }
    if (fire('media')) { if (vkState && modalOpen()) vkPress('SYM'); else if (currentView === 'home' && !overlayOpen()) openTvSearch(); else quickDownload(); }
    // LB/RB 不再切换主菜单：详情页切换上/下一个游戏，商店页对当前游戏库翻页
    pollShoulder(pressedSet, ts);
    if (fire('prevStoreTab') && currentView === 'store' && !overlayOpen()) cycleStoreTab(-1);
    if (fire('nextStoreTab') && currentView === 'store' && !overlayOpen()) cycleStoreTab(1);
    if (fire('settings') && !overlayOpen()) switchView('settings');
    if (fire('home') && !overlayOpen()) switchView('home');
    if (fire('taskmgr')) api.openTaskManager();
    if (fire('showFrontend')) api.showFrontend();

    gpPrevPressed = new Set(pressedSet);
  } else {
    gpPrevMatch = {};
    gpPrevPressed = new Set();
  }
}

// 全屏自适应：以 1280×720 为最小设计画布，按视口比例等比缩放，并动态扩展逻辑画布铺满任意分辨率。
// - X/Y 缩放始终一致，头像、图标、字体、封面在任何宽高比下都不会被拉伸变形；
// - 逻辑画布 = 视口尺寸 / 缩放倍率（恒 >= 1280×720），等比放大后精确铺满屏幕，无黑边、无裁切；
// - 16:10 掌机（1280×800、2560×1600）、4:3、3:2、21:9 等主流比例由弹性布局吸收多出的宽/高。
//   例如 1280×800 → 1.0 倍、逻辑 1280×800；3440×1440 → 2.0 倍、逻辑 1720×720。
function fitScreen() {
  const DESIGN_W = 1280;
  const DESIGN_H = 720;
  const w = window.innerWidth || DESIGN_W;
  const h = window.innerHeight || DESIGN_H;
  const uiScale = Math.max(75, Math.min(150, Number(settings && settings.uiScale) || 100)) / 100;
  const s = Math.min(w / DESIGN_W, h / DESIGN_H) * uiScale;
  const app = document.getElementById('app');
  const root = document.documentElement.style;

  // 逻辑画布尺寸用精确浮点值，避免取整后等比放大产生边缘缝隙
  if (app) {
    app.style.width = (w / s) + 'px';
    app.style.height = (h / s) + 'px';
  }
  root.setProperty('--ui-scale', s);
}
fitScreen();

function bind() {
  fitScreen();
  window.addEventListener('resize', fitScreen);

  $('#btn-export2').onclick = exportGames;
  $('#btn-import2').onclick = importGames;
  $('#btn-scan-import').onclick = scanAndImportDownloaded;
  $('#btn-pick-download').onclick = async () => {
    const pick = await api.openFolder();
    if (pick) await applyDownloadDir(pick);
  };

  document.querySelectorAll('.nav-item').forEach(b => {
    b.onclick = () => switchView(b.dataset.view);
  });
  document.querySelectorAll('.nx-sub-item').forEach(b => {
    b.onclick = () => { switchView('settings'); switchSettingsTab(b.dataset.jumpTab, true); };
  });

  // 我的应用：点击图标直接启动；导入与删除由手柄 X/Y 触发
  $('#apps-grid').onclick = (e) => {
    const card = e.target.closest('.app-card');
    if (card) startApp(card.dataset.appId);
  };

  // 商店交互（怀旧游戏商店 / PC 游戏商店）
  $$('.store-tab').forEach(b => { b.onclick = () => switchStoreTab(b.dataset.storeTab); });
  // 游戏商店数据管理入口（设置 → 数据管理）
  $('#btn-retro-rebuild').onclick = () => rebuildStoreIndex();
  $('#btn-retro-delete').onclick = () => deleteStoreLibrary(false);
  $('#btn-pc-rebuild').onclick = () => pcSyncLibrary();
  $('#btn-pc-delete').onclick = () => deleteStoreLibrary(true);
  $('#btn-edit-source').onclick = openStoreSourceModal;
  $('#store-pager').onclick = (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    const n = Number(b.dataset.pg);
    if (!n || n < 1 || n > storeUI.pages || n === storeUI.page) return;
    storeUI.page = n;
    storeUI.pendingEnter = true;
    loadStoreList(true);
  };
  $('#store-grid').onclick = (e) => {
    const card = e.target.closest('.store-card');
    if (card) openStoreDetail(Number(card.dataset.idx));
  };
  $('#data-pc-accounts').onclick = (e) => {
    const keyBtn = e.target.closest('[data-pc-steam-key]');
    if (keyBtn) { openSteamKeyModal(); return; }
    const login = e.target.closest('[data-pc-login]');
    if (login) { openPcLogin(login.dataset.pcLogin); return; }
    const out = e.target.closest('[data-pc-logout]');
    if (out) {
      const label = out.dataset.pcLogout === 'steam' ? 'Steam' : 'Epic';
      confirmDialog(t('退出 ') + label + t(' 账号'), t('退出后将清除本机保存的 ') + label + t(' 登录状态') +
        (out.dataset.pcLogout === 'steam' ? t('与 Web API Key') : '') + t('，已同步的游戏列表仍会保留，是否继续？'), async () => {
        await api.pcLogout(out.dataset.pcLogout);
        toast(t('已退出 ') + label + t(' 账号'));
        await loadPcStatus();
        loadPcList();
      });
    }
  };
  $('#pc-pager').onclick = (e) => {
    const b = e.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    const n = Number(b.dataset.pg);
    if (!n || n < 1 || n > storeUI.pc.pages || n === storeUI.pc.page) return;
    storeUI.pc.page = n;
    storeUI.pendingEnter = true;
    loadPcList(true);
  };
  $('#pc-grid').onclick = (e) => {
    const card = e.target.closest('.store-card');
    if (card) openPcDetail(Number(card.dataset.idx));
  };
  // 点击商店页的下载进度条，打开与「查看下载队列」一致的下载管理弹框
  $('#dl-queue-card').onclick = openDownloads;

  $('#modal').onclick = (e) => {
    if (e.target === $('#modal')) { closeModal(); return; }
    const tv = e.target.closest('[data-tv]');
    if (tv) { tvSearchKey(tv.dataset.tv); return; }
    const c = e.target.closest('[data-dl-cancel]');
    if (c) pcCancelJob(c.dataset.dlCancel);
  };

  $('#detail-play').onclick = () => launchGame(currentGame);
  $('#detail-download').onclick = (e) => downloadMediaFor(currentGame, 'all', e.currentTarget);
  $('#detail-config').onclick = openConfig;
  $('#detail-fav').onclick = detailFavorite;
  $('#detail-delete').onclick = () => {
    if (!currentGame) return;
    const name = currentGame.name;
    confirmDialog(t('删除游戏'), t('确定删除「') + name + t('」？素材文件不会被删除。'), async () => {
      games = games.filter(g => g.id !== currentGame.id);
      await api.saveGames(games);
      currentGame = null;
      switchView('home');
      toast(t('已删除游戏'));
    });
  };
  $('#shot-lightbox-img').onclick = closeShotLightbox;
  $('#shot-lightbox').onclick = (e) => { if (e.target.id === 'shot-lightbox') closeShotLightbox(); };
  GENERAL_AUTO_KEYS.forEach(id => {
    const el = $('#' + id);
    if (el) el.onchange = () => applyGeneralChange(id);
  });
  bindDesignSettingsControls();
  $$('.set-tab').forEach(t => { t.onclick = () => switchSettingsTab(t.dataset.tab); });
  $('#btn-adjust-date').onclick = () => openTimeAdjustModal('date');
  $('#btn-adjust-time').onclick = () => openTimeAdjustModal('time');
  $('#modal-body').onclick = (e) => {
    if (e.target.closest('#btn-apply-time')) { applyManualTime(); return; }
    if (e.target.closest('#btn-cancel-time')) { closeModal(); return; }
    const tp = e.target.closest('[data-tp]');
    if (tp) { timePadInput(tp.dataset.tp); return; }
  };
  $('#about-check-update').onclick = aboutCheckUpdate;
  $('#about-reset-btn').onclick = openResetConfirmModal;
  $('#about-disclaimer-btn').onclick = openDisclaimerModal;
  $('#about-license-link').onclick = openOpenSourceModal;
  $('#about-agreement-link').onclick = openDisclaimerModal;
  $('#about-update-settings').onclick = openUpdateSettingsModal;
  $('#btn-pad-test').onclick = openPadTest;
  $('#btn-vibe-test').onclick = openVibrateTest;
  $('#btn-key-map').onclick = openKeyMapping;
  $('#s-brightness').addEventListener('input', (e) => {
    updateBrightnessBar(e.target.value);
    clearTimeout(brightnessTimer);
    brightnessTimer = setTimeout(() => setBrightness(e.target.value), 180);
  });
  $('#s-brightness').addEventListener('change', (e) => {
    clearTimeout(brightnessTimer);
    setBrightness(e.target.value);
  });
  ['s-clock', 's-battery', 's-intro', 's-sort'].forEach(id => {
    const el = $('#' + id);
    if (el) el.onchange = () => applyDisplayChange(id);
  });
  ['s-controller', 's-padtype', 's-vibration', 's-gyro'].forEach(id => {
    const el = $('#' + id);
    if (el) el.onchange = () => applyControllerChange(id);
  });
  $('#a-volume').addEventListener('input', (e) => {
    audioUserInteractingUntil = Date.now() + 1000;
    updateAudioBar(e.target.value);
    clearTimeout(volumeTimer);
    volumeTimer = setTimeout(() => setAudioVolume(e.target.value), 180);
  });
  $('#a-volume').addEventListener('change', (e) => {
    audioUserInteractingUntil = Date.now() + 1000;
    clearTimeout(volumeTimer);
    setAudioVolume(e.target.value);
  });
  $('#a-mic').addEventListener('input', (e) => {
    updateMicBar(e.target.value);
    clearTimeout(micTimer);
    micTimer = setTimeout(() => setAudioMicVolume(e.target.value), 180);
  });
  $('#a-mic').addEventListener('change', (e) => {
    clearTimeout(micTimer);
    setAudioMicVolume(e.target.value);
  });
  $('#a-device').onchange = (e) => setAudioDevice(e.target.value);
  const muteBtn = $('#a-mute-btn');
  if (muteBtn) muteBtn.onclick = toggleAudioMute;
  $('#btn-net-refresh').onclick = refreshNetworkInfo;
  $('#btn-net-scan').onclick = () => scanNetworks(true);
  const netToggle = $('#btn-net-toggle');
  if (netToggle) netToggle.onclick = async () => {
    const on = !netToggle.classList.contains('off');
    try {
      const r = await api.networkSetWifi(!on);
      if (r && r.ok) { toast(!on ? t('Wi-Fi 已开启') : t('Wi-Fi 已关闭')); await refreshNetworkInfo(); if (!on) scanNetworks(true); }
      else toast(t('切换 Wi-Fi 失败：') + ((r && r.error) || t('未知错误')));
    } catch (e) { toast(t('切换 Wi-Fi 失败：') + e.message); }
  };
  $('#btn-minimize').onclick = () => {
    api.minimizeApp();
    toast(t('已最小化，点击任务栏图标或按 Ctrl+Alt+F 回到前端'));
  };
  $('#btn-exit').onclick = () => api.exitApp();
  $('#btn-logoff').onclick = () => {
    confirmDialog(t('注销'), t('确定注销当前 Windows 会话吗？请先保存好游戏进度。'), async () => {
      const r = await api.logoff();
      if (!(r && r.ok)) toast(t('注销指令发送失败：') + ((r && r.error) || t('未知错误')));
    });
  };
  $('#btn-restart').onclick = () => {
    confirmDialog(t('重启'), t('确定重启掌机吗？系统将在 5 秒后重启，请先保存游戏进度。'), async () => {
      const r = await api.restart();
      toast(r && r.ok ? t('系统将在 5 秒后重启，请保存游戏进度') : t('重启指令发送失败：') + ((r && r.error) || t('未知错误')));
    });
  };
  $('#btn-shutdown').onclick = () => {
    confirmDialog(t('关机'), t('确定关闭掌机吗？系统将在 5 秒后关机，请先保存游戏进度。'), async () => {
      const r = await api.shutdown();
      toast(r && r.ok ? t('系统将在 5 秒后关机，请保存游戏进度') : t('关机指令发送失败：') + ((r && r.error) || t('未知错误')));
    });
  };

  // 启动动画或商店搜索期间屏蔽所有键盘/鼠标操作
  window.addEventListener('keydown', (e) => {
    if (introActive || storeSearching) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener('click', (e) => {
    if (storeSearching) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  document.addEventListener('click', (e) => {
    if (introActive || storeSearching) return;
    const el = e.target.closest(FOCUS_SEL);
    const scope = focusScope();
    if (el && scope.contains(el) && !el.classList.contains('nav-item') && isShown(el) && el !== focusEl) setFocus(el);
  });

  window.addEventListener('keydown', (e) => {
    if (lightboxOpen()) {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') { closeShotLightbox(); e.preventDefault(); }
      return;
    }
    const tag = e.target.tagName;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) {
      if (e.key === 'Escape') { e.target.blur(); e.preventDefault(); }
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
  // 用户设置里关闭了片头则直接跳过（并确保遮罩隐藏，避免黑屏）
  if (settings && settings.showIntro === false) {
    const intro = $('#intro');
    if (intro) intro.classList.add('hidden');
    return;
  }
  const intro = $('#intro');
  const video = $('#intro-video');
  if (!intro || !video) return;
  introActive = true;
  intro.classList.remove('hidden', 'fade-out');

  try { video.src = 'assets/intro.mp4'; } catch (e) {}

  // 播完自动进入
  video.addEventListener('ended', finishIntro);
  // 视频出错/无法解码时兜底进入，避免卡死
  video.addEventListener('error', finishIntro);
  video.addEventListener('stalled', () => setTimeout(finishIntro, 400));

  // 超时兜底：无论如何最多 20 秒后进入主界面
  setTimeout(finishIntro, 20000);

  // 尝试播放（自动播放策略下 muted 通常允许）
  const p = video.play();
  if (p && p.catch) p.catch(() => {});
}

async function init() {
  settings = await api.getSettings();
  applyTheme(settings.theme || 'nebula');
  applyPowerModeUI(settings.tdp != null ? settings.tdp : 28);
  // 全局界面语言：按所选语言应用所有静态文案与动态模板
  window.I18N.setLang(settings.language || 'zh-CN');
  window.I18N.applyI18n();
  let restore = null;
  let afterReset = false;
  try {
    restore = JSON.parse(sessionStorage.getItem('nx_locale_restore') || 'null');
    sessionStorage.removeItem('nx_locale_restore');
    afterReset = sessionStorage.getItem('nx_after_reset') === '1';
    sessionStorage.removeItem('nx_after_reset');
  } catch (e) { /* ignore */ }
  // 片头遮罩在 HTML 首帧已铺满；关闭片头、语言切换或恢复初始设置时，
  // 在渲染游戏列表之前先隐藏，避免闪现主界面或长时间黑屏。
  try { localStorage.setItem('nx_show_intro', settings.showIntro === false ? '0' : '1'); } catch (e) { /* ignore */ }
  const intro = $('#intro');
  if ((restore && restore.view) || afterReset || settings.showIntro === false) {
    if (intro) intro.classList.add('hidden');
  }
  games = await api.getGames();
  appInfo = await api.appInfo();
  // 左上角版本号跟随实际 package.json 版本（与「关于」页应用版本一致）
  const brandVer = $('#brand-ver');
  if (brandVer) brandVer.textContent = appInfo.version ? 'v' + appInfo.version : '';
  applyPadLabels();
  bind();
  switchView('home');
  if (restore && restore.view) {
    await switchView(restore.view);
    if (restore.tab) {
      const tabBtn = $('.set-tab[data-tab="' + restore.tab + '"]');
      if (tabBtn) tabBtn.click();
    }
    toast(t('语言已切换'));
  }
  clearFocus();
  setFocus(defaultFocus());
  // 语言切换或恢复初始设置重载时不重播片头，明确保持启动遮罩隐藏，避免黑屏卡死
  if (!restore && !afterReset) playIntro();
  else if (intro) intro.classList.add('hidden');
  if (afterReset) toast(t('已恢复初始设置'));
  tick();
  setInterval(tick, 1000);
  refreshStatusBarIcons();
  setTimeout(refreshStatusBarIcons, 1500);
  setInterval(refreshStatusBarIcons, 30000);
  window.addEventListener('gamepadconnected', refreshStatusBarIcons);
  window.addEventListener('gamepaddisconnected', refreshStatusBarIcons);
  // 支持 Gamepad Button Events 时作为肩键硬件事件补充，避免轮询漏采短按；
  // 与轮询共用独立锁存与 60ms 去抖，不会重复翻页
  if ('ongamepadbuttondown' in window) {
    window.addEventListener('gamepadbuttondown', e => {
      if (e.button !== 4 && e.button !== 5) return;
      const k = e.button === 4 ? 'lb' : 'rb';
      gpShoulderLatch[k] = true;
      shoulderAction(e.button === 4 ? -1 : 1, performance.now());
    });
    window.addEventListener('gamepadbuttonup', e => {
      if (e.button === 4 || e.button === 5) gpShoulderLatch[e.button === 4 ? 'lb' : 'rb'] = false;
    });
  }
  api.onToast(p => toast(p.message));
  // 主进程后台补齐游戏库里 PlayRetroHub 旧条目的封面/截图/中文资料后，刷新界面显示最新素材
  if (api.onLibraryUpdated) api.onLibraryUpdated(payload => {
    // 商店索引里的封面地址被修正（按 slug 拼接 404 的换成了源站真实封面）：清旧缓存并重载当前商店列表
    if (payload && payload.coverFixed) {
      storeUI.coverCache = {};
      if (currentView === 'store') { try { loadStoreList(true); } catch (e) { /* ignore */ } }
    }
    if (libraryRefreshTimer) return;
    libraryRefreshTimer = setTimeout(async () => {
      libraryRefreshTimer = null;
      try {
        const prevVer = currentGame && currentGame.id ? (currentGame.mediaVersion || 0) : -1;
        const prevId = currentGame && currentGame.id;
        games = await api.getGames();
        if (currentView === 'detail' && prevId) {
          const cur = games.find(x => x.id === prevId);
          if (cur && (cur.mediaVersion || 0) !== prevVer) { currentGame = cur; openDetail(cur); }
        } else if (currentView === 'home' || currentView === 'recent' || currentView === 'favorites') {
          render();
        }
      } catch (e) { /* ignore */ }
    }, 600);
  });
  // 硬件音量键 / 系统混音器改动音量时实时同步主音量显示与静音图标
  if (api.onAudioChanged) api.onAudioChanged(e => {
    if (!e || audioVolumeBusy || Date.now() < audioUserInteractingUntil) return;
    updateAudioBar(e.volume);
    setAudioMutedUI(!!e.muted);
  });
  if (api.onAudioDeviceChanged) api.onAudioDeviceChanged(() => {
    if (currentView === 'settings' && !$('#view-settings .set-panel[data-panel="audio"]').classList.contains('hidden')) {
      refreshAudioInfo();
    }
  });
  // 首次安装 RetroArch / 下载核心期间，把常驻提示更新为明确进度，避免误判为卡死
  if (api.onLaunchStatus) api.onLaunchStatus(text => {
    if (launchingGame && text) toast(text, true);
  });
  // 游戏库首次启动时自动下载 RetroArch 本体/核心：登记 jobId，切到任意页面都能看到进度并持续下载至完成
  if (api.onLaunchJobs) api.onLaunchJobs((p) => {
    if (!p) return;
    if (p.runtimeJob) globalDlRegister(p.runtimeJob, 'RetroArch 运行环境');
    if (p.coreJob) globalDlRegister(p.coreJob, '游戏核心「' + (p.core || '') + '」');
  });
  // 游戏进程真正启动后：停止开始游戏按钮转圈、关闭常驻提示，并把 UI 前端隐藏让出屏幕
  if (api.onGameStarted) api.onGameStarted(() => {
    clearLaunchingUI();
    api.showDesktop();
  });
  api.onGameExited(async (p) => {
    clearLaunchingUI();
    // 先把前端恢复并抢到前台，再刷新游戏数据，避免资料读取延迟导致主界面迟迟不弹回
    await api.showFrontend();
    games = await api.getGames();
    render();
    toast(p.error ? t('游戏启动异常：') + p.error : t('游戏已关闭，本次游玩约 ') + p.minutes + t(' 分钟'));
  });
  if (api.onEmuBindingsUpdated) api.onEmuBindingsUpdated(ekb => {
    if (!ekb) return;
    settings.emuBindings = Object.assign({}, DEFAULT_EMU_BINDINGS, ekb);
    if (emuMapDraft) emuMapDraft = cloneBindings(emuBindings());
    if (smModalOpen()) renderMapModal();
    toast(t('模拟器手柄映射已同步'));
  });
  setInterval(() => gamepadLoop(performance.now()), 16);
}

init().catch(err => {
  console.error('[NebulaX UI] init failed', err);
  const intro = document.querySelector('#intro');
  if (intro) intro.classList.add('hidden');
});
