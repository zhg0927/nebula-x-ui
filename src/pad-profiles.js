/* 手柄识别与分型号按键配置
 * 浏览器 Gamepad API 的 W3C 标准映射按「实体位置」编号 B0–B16，
 * 不同厂商在同一位置上的按键名称不同（Switch 的 A 在右侧 = B1，Xbox 的 A 在下侧 = B0），
 * 此外各型号还有 B17 及以上的扩展键（触控板、截图、分享、背键等）。
 * 本模块负责：按设备 VID/PID 与名称识别型号 -> 给出该型号的位置/索引/标签 -> 列出全部真实按键。
 */

const PAD_PROFILE_LIST = [
  { id: 'auto', label: () => t('自动识别') },
  { id: 'xbox', label: () => t('Xbox 手柄') },
  { id: 'playstation', label: () => t('PlayStation 手柄') },
  { id: 'switch', label: () => t('Switch Pro 手柄') },
  { id: 'steamdeck', label: () => t('Steam Deck 手柄') },
  { id: 'generic', label: () => t('通用编号') }
];

// 各型号在标准映射下的位置->物理索引、位置->印字标签，以及 B17+ 常见扩展键
const PAD_PROFILES = {
  xbox: {
    id: 'xbox',
    name: () => t('Xbox / XInput 布局'),
    // 标准位置编号：上 B3、右 B1、下 B0、左 B2
    facePos: { top: 3, right: 1, bottom: 0, left: 2 },
    faceLabel: { top: 'Y', right: 'B', bottom: 'A', left: 'X' },
    map: {
      lb: 4, rb: 5, lt: 6, rt: 7,
      view: 8, menu: 9, ls: 10, rs: 11,
      up: 12, down: 13, left: 14, right: 15,
      home: 16, share: null
    },
    labels: {
      lb: 'LB', rb: 'RB', lt: 'LT', rt: 'RT',
      view: () => t('视图'), menu: () => t('菜单'), home: 'Xbox',
      l3: 'L3', r3: 'R3', share: () => t('分享')
    },
    extra: [{ idx: 17, label: () => t('分享键') }]
  },
  playstation: {
    id: 'playstation',
    name: () => t('PlayStation 布局'),
    facePos: { top: 3, right: 1, bottom: 0, left: 2 },
    faceLabel: { top: '△', right: '○', bottom: '×', left: '□' },
    map: {
      lb: 4, rb: 5, lt: 6, rt: 7,
      view: 8, menu: 9, ls: 10, rs: 11,
      up: 12, down: 13, left: 14, right: 15,
      home: 16, share: null // Share/Create 与 view 同为 B8，不重复占一个 SVG 位
    },
    labels: {
      lb: 'L1', rb: 'R1', lt: 'L2', rt: 'R2',
      view: () => t('创建 / 分享'), menu: () => t('选项'), home: 'PS',
      l3: 'L3', r3: 'R3', share: () => t('创建 / 分享')
    },
    extra: [
      { idx: 17, label: () => t('触控板按下') },
      { idx: 18, label: () => t('静音键') }
    ]
  },
  switch: {
    id: 'switch',
    name: () => t('Nintendo Switch 布局'),
    // Switch 的 A 在右侧（B1）、B 在下侧（B0）、X 在上侧（B3）、Y 在左侧（B2）
    facePos: { top: 3, right: 1, bottom: 0, left: 2 },
    faceLabel: { top: 'X', right: 'A', bottom: 'B', left: 'Y' },
    map: {
      lb: 4, rb: 5, lt: 6, rt: 7,
      view: 8, menu: 9, ls: 10, rs: 11,
      up: 12, down: 13, left: 14, right: 15,
      home: 16, share: null
    },
    labels: {
      lb: 'L', rb: 'R', lt: 'ZL', rt: 'ZR',
      view: '−', menu: '+', home: () => t('主页'),
      l3: 'L3', r3: 'R3', share: () => t('截图')
    },
    extra: [{ idx: 17, label: () => t('截图') }]
  },
  steamdeck: {
    id: 'steamdeck',
    name: () => t('Steam Deck 布局'),
    facePos: { top: 3, right: 1, bottom: 0, left: 2 },
    faceLabel: { top: 'Y', right: 'B', bottom: 'A', left: 'X' },
    map: {
      lb: 4, rb: 5, lt: 6, rt: 7,
      view: 8, menu: 9, ls: 10, rs: 11,
      up: 12, down: 13, left: 14, right: 15,
      home: 16, share: null
    },
    labels: {
      lb: 'L1', rb: 'R1', lt: 'L2', rt: 'R2',
      view: () => t('视图'), menu: () => t('菜单'), home: 'Steam',
      l3: 'L3', r3: 'R3', share: () => t('截图')
    },
    extra: [
      { idx: 17, label: () => t('背键 L4') },
      { idx: 18, label: () => t('背键 R4') },
      { idx: 19, label: () => t('背键 L5') },
      { idx: 20, label: () => t('背键 R5') }
    ]
  },
  generic: {
    id: 'generic',
    name: () => t('通用编号（非标准映射）'),
    facePos: null,
    faceLabel: null,
    map: {},
    labels: {},
    extra: []
  }
};

const PAD_VID_MODEL = {
  '054c:0ce6': 'DualSense',
  '054c:0ce7': 'DualSense Edge',
  '054c:09cc': 'DualShock 4',
  '054c:05c4': 'DualShock 4',
  '057e:2009': 'Switch Pro Controller',
  '057e:2006': 'Joy-Con (L)',
  '057e:2007': 'Joy-Con (R)',
  '045e:0b12': 'Xbox Series X|S',
  '045e:0b13': 'Xbox Series X|S',
  '045e:02ea': 'Xbox One',
  '045e:02fd': 'Xbox One',
  '045e:028e': 'Xbox 360',
  '28de:11ff': 'Steam Deck',
  '28de:1202': 'Steam Deck',
  '28de:1102': 'Steam Controller'
};

function padVidPid(id) {
  const lower = String(id || '').toLowerCase();
  const a = lower.match(/vendor:\s*([0-9a-f]{4})\s*product:\s*([0-9a-f]{4})/);
  const b = lower.match(/(?:^|[^0-9a-f])([0-9a-f]{4})-([0-9a-f]{4})(?:[^0-9a-f]|$)/);
  const m = a || b;
  return m ? { vid: m[1], pid: m[2] } : { vid: '', pid: '' };
}

function padModelName(id, vid, pid) {
  const key = vid + ':' + pid;
  if (PAD_VID_MODEL[key]) return PAD_VID_MODEL[key];
  const lower = String(id || '').toLowerCase();
  if (/dualsense edge/.test(lower)) return 'DualSense Edge';
  if (/dualsense/.test(lower)) return 'DualSense';
  if (/dualshock/.test(lower)) return 'DualShock 4';
  if (/pro controller/.test(lower)) return 'Switch Pro Controller';
  if (/joy-con/.test(lower)) return 'Joy-Con';
  if (/steam deck/.test(lower)) return 'Steam Deck';
  if (/steam controller/.test(lower)) return 'Steam Controller';
  if (/xbox series/.test(lower)) return 'Xbox Series X|S';
  if (/xbox one/.test(lower)) return 'Xbox One';
  if (/xbox 360/.test(lower)) return 'Xbox 360';
  if (/xbox/.test(lower)) return 'Xbox Controller';
  if (/switch/.test(lower)) return 'Nintendo Switch';
  const clean = String(id || '').split('(')[0].replace(/[0-9a-f]{4}-[0-9a-f]{4}-/i, '').trim();
  return clean.slice(0, 44) || t('未知手柄');
}

// 识别连接的设备：返回 { profileId, model, vendor, vid, pid, standard, buttonCount, axisCount, reason }
function detectPadProfile(p, fallbackId) {
  const id = String((p && p.id) || '');
  const lower = id.toLowerCase();
  const { vid, pid } = padVidPid(id);
  const standard = !!(p && p.mapping === 'standard');
  const buttonCount = p && p.buttons ? p.buttons.length : 0;
  const axisCount = p && p.axes ? p.axes.length : 0;
  let profileId = '';
  let vendor = t('未知厂商');
  let reason = t('按设备名称识别');

  // 优先按 USB/Bluetooth VID 精确识别，避免 "Wireless Controller" 这类通用名误判
  if (vid === '054c') { profileId = 'playstation'; vendor = 'Sony'; reason = 'VID 054c'; }
  else if (vid === '057e') { profileId = 'switch'; vendor = 'Nintendo'; reason = 'VID 057e'; }
  else if (vid === '28de') { profileId = 'steamdeck'; vendor = 'Valve'; reason = 'VID 28de'; }
  else if (vid === '045e') { profileId = 'xbox'; vendor = 'Microsoft / XInput'; reason = 'VID 045e'; }
  else if (/sony|dualsense|dualshock|playstation/.test(lower)) {
    profileId = 'playstation'; vendor = 'Sony';
  } else if (/nintendo|pro controller|joy-con|switch/.test(lower)) {
    profileId = 'switch'; vendor = 'Nintendo';
  } else if (/steam deck|steam controller/.test(lower)) {
    profileId = 'steamdeck'; vendor = 'Valve';
  } else if (/xbox|xinput|microsoft/.test(lower)) {
    profileId = 'xbox'; vendor = 'Microsoft / XInput';
  } else if (/8bitdo|gamesir|ayaneo|gpd|onexplayer|anbernic|powkiddy|handheld/i.test(lower)) {
    profileId = standard ? 'xbox' : 'generic';
    vendor = t('第三方手柄');
    reason = t('第三方 XInput 设备');
  } else if (/wireless controller/.test(lower)) {
    profileId = 'playstation'; vendor = 'Sony';
  }

  if (!profileId) {
    profileId = standard ? (fallbackId || 'xbox') : 'generic';
    reason = standard ? t('标准映射默认布局') : t('非标准映射');
  }
  // 浏览器未套用 W3C 标准映射时，编号按设备自身顺序，不能套用位置映射
  if (!standard) {
    profileId = 'generic';
    reason = t('非标准映射');
  }
  if (!PAD_PROFILES[profileId]) profileId = 'xbox';

  return {
    profileId,
    model: padModelName(id, vid, pid),
    vendor, vid, pid, standard, buttonCount, axisCount, reason
  };
}

function padLabelText(profile, key) {
  const v = profile && profile.labels && profile.labels[key];
  if (typeof v === 'function') return v();
  return v || key;
}

function padResolveExtraLabel(extra) {
  return typeof extra.label === 'function' ? extra.label() : (extra.label || ('B' + extra.idx));
}
