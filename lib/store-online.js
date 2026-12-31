// 在线游戏商店（移植自 8 位牛 FPK 的 online.py）
// 设计：这是「下载区」而非游戏库——用户在设置里配置源站后抓取 Next.js 在线库索引，
// 以紧凑行（小图标 + 游戏名 + 描述）展示，点击下载后落盘入库并补资料。
// 下载完成后在主进程里：落盘 -> 加入游戏库 -> 自动下载封面/背景/图标/Logo + 所选语言简介与名称。
// 依赖：仅 Node 内置模块 + 同目录的 store.js / media.js。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

// ---------------------------------------------------------------- 平台表
// 与 8 位牛 platforms.py 的 id 对齐，方便源站 consoleType 直接映射。
const PLATFORMS = [
  { id: 'arcade', name: '街机', en: 'ARCADE', mono: '街', accent: '#ff5f3d' },
  { id: 'nes', name: '红白机', en: 'NES / FC', mono: 'FC', accent: '#e8443f' },
  { id: 'snes', name: '超级任天堂', en: 'SNES / SFC', mono: 'SFC', accent: '#7a5cf0' },
  { id: 'md', name: '世嘉 MD', en: 'MEGA DRIVE', mono: 'MD', accent: '#2f7de1' },
  { id: 'gb', name: 'Game Boy', en: 'GB / GBC', mono: 'GB', accent: '#3aa76d' },
  { id: 'gba', name: 'GBA', en: 'GAME BOY ADVANCE', mono: 'GBA', accent: '#8f5bd6' },
  { id: 'n64', name: '任天堂 64', en: 'NINTENDO 64', mono: 'N64', accent: '#f0a02a' },
  { id: 'nds', name: '任天堂 DS', en: 'NINTENDO DS', mono: 'NDS', accent: '#4fb3c8' },
  { id: 'psx', name: 'PlayStation', en: 'PLAYSTATION', mono: 'PS', accent: '#5b6ee1' },
  { id: 'psp', name: 'PSP', en: 'PLAYSTATION PORTABLE', mono: 'PSP', accent: '#3f8ee0' },
  { id: 'pce', name: 'PC Engine', en: 'PC ENGINE', mono: 'PCE', accent: '#d4567f' },
  { id: 'dos', name: 'DOS 电脑', en: 'MS-DOS', mono: 'DOS', accent: '#5f6b7a' }
];
const PLATFORM_BY_ID = Object.fromEntries(PLATFORMS.map(p => [p.id, p]));

// 源站 consoleType -> 本站平台 id（来自 8 位牛 online.py CONSOLE_MAP）
const CONSOLE_MAP = {
  nes: 'nes', famicom: 'nes', fds: 'nes',
  snes: 'snes', 'super-nintendo': 'snes', 'super-famicom': 'snes',
  sega: 'md', genesis: 'md', 'mega-drive': 'md', 'sega-genesis': 'md',
  'sega-mega-drive': 'md', 'sega-cd': 'md', 'sega-32x': 'md',
  gameboy: 'gb', gb: 'gb', 'gameboy-color': 'gb', gbc: 'gb',
  gba: 'gba', 'gameboy-advance': 'gba',
  n64: 'n64', 'nintendo-64': 'n64',
  nds: 'nds', 'nintendo-ds': 'nds', ds: 'nds',
  playstation: 'psx', ps1: 'psx', psx: 'psx',
  psp: 'psp', 'playstation-portable': 'psp',
  arcade: 'arcade', mame: 'arcade', neogeo: 'arcade', fbneo: 'arcade',
  'pc-engine': 'pce', 'pc-engine-cd': 'pce', 'turbografx-16': 'pce', pce: 'pce',
  dos: 'dos'
};
// 这两个不是同一台机器，源站混在 sega 分类里；不下发避免白下。
const UNSUPPORTED = new Set(['sega-32x', 'sega-cd']);

// ---------------------------------------------------------------- 目录
const paths = require('./paths');
const media = require('./media');

// 源站多语言路径：与「设置 → 通用 → 语言」一一对应。
// 简体中文直接抓源站 /zh 简体页，标题原生简体，无需再走机器翻译。
const SITE_LANGS = { 'zh-CN': 'zh', 'zh-TW': 'zh-TW', 'en': 'en', 'ja': 'ja' };
function siteLangFor(lang) { return SITE_LANGS[media.normalizeLanguage(lang)] || 'zh'; }

// ---------------------------------------------------------------- PlayRetroHub 适配
// 可选源站之一：https://playretrohub.com
// 站点是 Astro 静态站 + 清单目录体系（非 Next.js RSC），数据与下载方式都和原源站不同：
//   /games/manifest-index/library-index.json  按语言的目录/平台目录/排序索引
//   /games/manifest.json                      各平台清单文件列表（含 ROM 路径 file）
//   /games/manifest/catalog-<lang>-<platform>-<hash>.json  平台可玩游戏目录（标题/简介/封面等）
//   /games/roms/<slug>.<ext>                  ROM 文件（Node fetch 会被 Cloudflare 挑战拦截，需用 Electron net.fetch）
const PRH_HOST_RE = /(^|\.)playretrohub\.com$/i;
function isPlayRetroHub(source) {
  try { return PRH_HOST_RE.test(new URL(String(source || '')).hostname); } catch (e) { return false; }
}
// PlayRetroHub 平台键 -> 本站平台 id（与 CONSOLE_MAP 对齐：segaMD/genesis 归 MD，gb/gbc 归 GB）
const PRH_PLATFORM_MAP = {
  arcade: 'arcade', nes: 'nes', snes: 'snes',
  segaMD: 'md', genesis: 'md',
  gb: 'gb', gbc: 'gb',
  gba: 'gba', n64: 'n64', nds: 'nds', pce: 'pce'
};
// 本站界面语言 -> PlayRetroHub 目录语言键（无 zh-TW 目录，沿用 zh）
const PRH_LANG_KEY = { zh: 'zh', 'zh-TW': 'zh', en: 'en', ja: 'ja' };
// 平台目录缓存版本：v2 起封面优先用目录条目的 cover 字段（真实文件名常与 slug 不同，按 slug 拼接约 9% 会 404）
function PRH_CACHE_FILE(langKey, pkey) { return 'prh-v2-' + langKey + '-' + pkey + '.json'; }
// 索引封面映射修复版本：索引里的 coverRev 达到该值后不再重复拉目录修复
const PRH_COVER_REV = 1;

// 仅在 Electron 主进程运行时有 net.fetch（Chromium 网络栈）；普通 Node 环境退回全局 fetch。
function electronNetFetch() {
  try {
    const e = require('electron');
    if (e && e.net && typeof e.net.fetch === 'function') return e.net.fetch.bind(e.net);
  } catch (err) { /* 非 Electron 环境 */ }
  return null;
}

let DIRS = null;
function dirs() {
  if (DIRS) return DIRS;
  const root = paths.userDataDir();
  DIRS = {
    root,
    index: path.join(root, 'store-index.json'),
    titles: path.join(root, 'store-titles.json'),
    pages: paths.pages(),
    covers: paths.covers(),
    downloads: paths.games()
  };
  for (const key of ['pages', 'covers', 'downloads']) {
    try { fs.mkdirSync(DIRS[key], { recursive: true }); } catch (e) { /* ignore */ }
  }
  return DIRS;
}

// 设置变更使下载目录改变后，重建目录缓存
function resetDirs() {
  DIRS = null;
  IDX_CACHE = null;      // 索引文件路径可能变了
  TITLE_CACHE = null;
  FILTER_CACHE.clear();  // 过滤结果与目录/索引相关，一并失效
  LOCAL_LIST_CACHE.clear();
}

// 翻页性能：索引只在 build 成功时写入，按 mtime+size 缓存解析结果，避免每页重复读盘+JSON.parse。
let IDX_CACHE = null;   // { key, data }
let FILTER_CACHE = new Map();     // key -> 已过滤并排序的数组
let LOCAL_LIST_CACHE = new Map(); // 目录 -> { names:Set, mtimeMs }
const COLLATORS = Object.fromEntries(Object.entries(media.LANGUAGES).map(([k, v]) => [k, new Intl.Collator(v.collator)]));
function collatorFor(lang) {
  return COLLATORS[media.normalizeLanguage(lang)] || COLLATORS['zh-CN'];
}

function coverPath(key) {
  const d = dirs();
  for (const ext of ['.webp', '.png', '.jpg']) {
    const p = paths.firstExisting('covers', key + ext);
    if (p) return p;
  }
  return null;
}

// ---------------------------------------------------------------- 索引读写
function loadIndex() {
  const d = dirs();
  let stat = null;
  try { stat = fs.statSync(d.index); } catch (e) { /* 索引不存在 */ }
  // mtime + size 作为缓存键：文件内容没变就直接复用内存对象，翻页不再重复读盘解析
  const key = stat ? (stat.mtimeMs + '|' + stat.size) : 'none';
  if (IDX_CACHE && IDX_CACHE.key === key) return IDX_CACHE.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(d.index, 'utf8')); } catch (e) { /* ignore */ }
  const source = String((data && data.source) || '').trim();
  const builtAt = Number((data && data.builtAt) || 0);
  const items = Array.isArray(data && data.items) ? data.items : [];
  // 兼容 v0.6.78 旧索引：PlayRetroHub 条目当时只用了目录里少部分 cover/coverThumb，
  // 加载时就地改为官方封面路径，无需重建索引即可在商店里显示封面。
  if (isPlayRetroHub(source)) {
    for (const it of items) {
      if (it && it.slug && !String(it.cover || '').includes('/games/covers/real/')) {
        it.cover = '/games/covers/real/' + encodeURIComponent(it.slug) + '.webp';
      }
    }
  }
  const result = { source, builtAt, count: items.length, items,
                   lang: (data && data.lang) || '',
                   siteLang: (data && data.siteLang) || '',
                   pages: (data && data.pages) || 0, failedPages: (data && data.failedPages) || [],
                   warnings: (data && data.warnings) || [],
                   coverRev: Number((data && data.coverRev) || 0) };
  IDX_CACHE = { key, data: result };
  return result;
}

function saveIndex(data) {
  const d = dirs();
  const tmp = d.index + '.part';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, d.index);
  IDX_CACHE = null;       // 索引已变，下次 loadIndex 重新解析
  FILTER_CACHE.clear();   // 过滤/排序结果失效
}

// ---------------------------------------------------------------- 抓取工具
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const FETCH_TIMEOUT = 15000;
const MAX_PAGES = 400;
// 新版源站列表页为服务端渲染卡片（18 款/页，共 126 页），整页抓取无内置游戏对象。
// 32 并发一次性抓完实测约 6~9 秒（旧版 10 并发串行波次 + 随机间隔需 30 秒以上）。
const RGN_WORKERS = 32;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------------------------------------------------------- 标题按所选语言本地化
// 译文按「语言 -> 原文 -> 译文」持久化到 store-titles.json，与索引解耦：
// 切换语言无需整库重译，商店列表只翻译当前页即可立刻以所选语言展示。
let TITLE_CACHE = null;
let TITLE_SAVE_TIMER = null;
function titleCache() {
  if (TITLE_CACHE) return TITLE_CACHE;
  try { TITLE_CACHE = JSON.parse(fs.readFileSync(dirs().titles, 'utf8')) || {}; }
  catch (e) { TITLE_CACHE = {}; }
  return TITLE_CACHE;
}
function scheduleTitleSave() {
  if (TITLE_SAVE_TIMER) return;
  TITLE_SAVE_TIMER = setTimeout(() => {
    TITLE_SAVE_TIMER = null;
    try {
      const tmp = dirs().titles + '.part';
      fs.writeFileSync(tmp, JSON.stringify(titleCache()), 'utf8');
      fs.renameSync(tmp, dirs().titles);
    } catch (e) { /* ignore */ }
  }, 800);
}
function cachedTitle(title, lang) {
  const bucket = titleCache()[media.normalizeLanguage(lang)];
  return (bucket && bucket[String(title || '')]) || '';
}
function setCachedTitle(title, lang, value) {
  const key = media.normalizeLanguage(lang);
  const cache = titleCache();
  if (!cache[key]) cache[key] = {};
  cache[key][String(title || '')] = value;
  scheduleTitleSave();
}
// 返回当前语言应显示的标题；空串表示该条尚未翻译
function displayTitle(it, lang) {
  const raw = String((it && it.title) || '');
  if (!raw) return '';
  const target = media.normalizeLanguage(lang);
  // 源站已按抓取时的语言本地化标题（更新游戏库时写入 titleLang）：与当前界面语言一致时原样使用，
  // 避免把 "F-Zero" 这类专有名词送进机器翻译、也避免翻页/搜索时因翻译接口慢而卡住
  if (it && it.titleLang && media.normalizeLanguage(it.titleLang) === target) return raw;
  // 索引自带官方多语言标题（如 PlayRetroHub 清单的 zh/en/ja）时优先采用，避免机器翻译覆盖正确译名
  const officialKey = target === 'zh-CN' ? 'zh' : (target === 'en' ? 'en' : (target === 'ja' ? 'ja' : ''));
  if (officialKey && it && it.titles && typeof it.titles === 'object') {
    const off = String(it.titles[officialKey] || '').trim();
    if (off) return off;
  }
  // 索引自带官方中文名时优先采用，避免机器翻译缓存覆盖正确译名
  const titleZh = String((it && it.titleZh) || '').trim();
  if (target === 'zh-CN' && titleZh && media.textMatchesLanguage(titleZh, 'zh-CN')) return titleZh;
  if (media.textMatchesLanguage(raw, target)) return raw;
  return cachedTitle(raw, target);
}

// 批量本地化：只翻译当前语言缓存未命中的标题，一次请求译 40 条、8 批并发；
// 批量失败或行数不符时并发逐条兜底，保证译文不会错位写入。
async function localizeTitles(items, lang, onDone) {
  const target = media.normalizeLanguage(lang);
  const label = media.languageLabel(target);
  const seen = new Set();
  const todo = [];
  for (const it of items) {
    const raw = String((it && it.title) || '').trim();
    if (!raw || seen.has(raw)) continue;
    if (displayTitle(it, target)) continue;
    seen.add(raw);
    todo.push(raw);
  }
  if (!todo.length) return { total: 0, done: 0, failed: 0 };
  const BATCH = 40;
  const batches = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  let cursor = 0, done = 0, failed = 0;
  const apply = (raw, zh) => {
    if (zh && zh !== raw) setCachedTitle(raw, target, zh); else failed++;
    done++;
    if (onDone) onDone(done, todo.length, label);
  };
  const worker = async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      let out = null;
      try { out = await media.translateNames(batch, target); } catch (e) { /* 走逐条兜底 */ }
      if (out && out.length === batch.length) {
        batch.forEach((raw, i) => apply(raw, out[i]));
      } else {
        await Promise.all(batch.map(async raw => {
          let zh = '';
          for (let attempt = 0; attempt < 2 && !zh; attempt++) {
            try { zh = await media.translateName(raw, 'auto', target); } catch (e) { /* 保留原文 */ }
          }
          apply(raw, zh);
        }));
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (done) FILTER_CACHE.clear();
  return { total: todo.length, done, failed };
}

function translateTitles(items, lang) {
  return localizeTitles(items, lang, (done, total, label) => {
    state.progress = '翻译游戏名为' + label + ' ' + done + ' / ' + total + '…';
  });
}

// 切语言后后台预热全库译文到缓存；列表展示不依赖它（listItems 会按需翻译当前页）
const LANG_SYNC = { running: false };
function ensureIndexLanguage() {
  const target = media.readLanguage();
  const idx = loadIndex();
  if (!idx.items.length || idx.lang === target || state.building || LANG_SYNC.running) return;
  LANG_SYNC.running = true;
  state.progress = '正在按' + media.languageLabel(target) + '更新商店标题…';
  setImmediate(async () => {
    try {
      await localizeTitles(idx.items, target, (done, total, label) => {
        state.progress = '正在预热' + label + '商店标题 ' + done + ' / ' + total + '…';
      });
      if (!state.building) {
        const cur = loadIndex();
        if (cur.lang !== target) saveIndex(Object.assign({}, cur, { lang: target }));
        state.progress = '完成：商店标题已切换为' + media.languageLabel(target);
      }
    } catch (e) {
      state.progress = '';
    } finally {
      LANG_SYNC.running = false;
    }
  });
}

async function fetchText(url, timeout = FETCH_TIMEOUT, extraHeaders = null) {
  let last = null;
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: Object.assign({ 'User-Agent': UA, 'Accept-Language': media.languageConfig(media.readLanguage()).accept,
                   Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'gzip, deflate' }, extraHeaders || {})
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      let buf = Buffer.from(await res.arrayBuffer());
      const enc = (res.headers.get('content-encoding') || '').toLowerCase();
      if (enc === 'gzip') { try { buf = zlib.gunzipSync(buf); } catch (e) { /* ignore */ } }
      else if (enc === 'deflate') { try { buf = zlib.inflateRawSync(buf); } catch (e) { /* ignore */ } }
      return buf.toString('utf8');
    } catch (e) {
      last = e;
      if (i < 1) await sleep(1200);
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

// PlayRetroHub 的 ROM/部分资源受 Cloudflare 挑战保护：Node fetch 会拿到 403 challenge，
// 必须走 Electron net.fetch（Chromium 网络栈）才能拿到真实文件；其它源站保持 Node fetch。
async function fetchForDownload(url, init) {
  if (isPlayRetroHub(url)) {
    const nf = electronNetFetch();
    if (nf) {
      try { return await nf(url, init); }
      catch (e) {
        if (init && init.signal && init.signal.aborted) throw e;
        /* 退回 Node fetch 再试一次 */
      }
    }
  }
  return fetch(url, init);
}

// Next.js 把数据塞在 self.__next_f.push([1,"..."]) 里，逐段解出来拼成一段文本。
function rscText(html) {
  const out = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try { out.push(JSON.parse(m[1])); } catch (e) { /* ignore */ }
  }
  return out.join('');
}

function objectAt(s, i) {
  let depth = 0, inq = false, esc = false;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (inq) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inq = false;
    } else {
      if (c === '"') inq = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return s.slice(i, j + 1); }
    }
  }
  return null;
}

function parsePage(html) {
  const txt = rscText(html);
  if (!txt) return [];
  const games = [];
  const seen = new Set();
  const re = /\{"id":"\d+"/g;
  let m;
  while ((m = re.exec(txt))) {
    const raw = objectAt(txt, m.index);
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch (e) { continue; }
    const title = String(o.title || '').trim();
    const ctype = String(o.consoleType || '').trim();
    const files = o.fileName;
    if (!title || !ctype || !files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length) continue;
    const slug = o.slug || title;
    const key = slug + '|' + (CONSOLE_MAP[ctype] || '');
    if (seen.has(key)) continue;
    seen.add(key);
    games.push({
      slug,
      title,
      console: ctype,
      platform: CONSOLE_MAP[ctype] || '',
      year: String(o.releaseDate || '').slice(0, 4),
      releaseDate: String(o.releaseDate || '').trim(),
      rating: Number(o.rating || 0),
      cover: o.thumbnail || '',
      // 源站 /zh 页自带简体中文资料：直接随索引入库，无需再走机器翻译
      descZh: String(o.description || '').trim(),
      aboutZh: (o.about && Array.isArray(o.about.description))
        ? o.about.description.filter(x => typeof x === 'string' && x.trim()).join('\n\n').trim() : '',
      developerZh: (o.developer && typeof o.developer === 'object' && o.developer.name)
        ? String(o.developer.name).trim() : '',
      tagsZh: Array.isArray(o.tags) ? o.tags.filter(x => typeof x === 'string' && x.trim()) : [],
      files: Object.fromEntries(Object.entries(files).filter(([, v]) => typeof v === 'string' && v))
    });
  }
  return games;
}

// 新版列表页（服务端渲染卡片）解析：每页 18 款，每张卡片是 div.retro-card，
// 内含详情链接（/<locale>/games/<slug>）、标题、封面（/images/games/cover/<consoleType>/<file>）、
// 年份、类型标签与简介。不再内嵌游戏对象，因此 ROM 地址/评分在下载或打开详情时按需从详情页解析。
const HTML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeHtml(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      let n = NaN;
      try { n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); } catch (err) { /* ignore */ }
      try { return Number.isFinite(n) ? String.fromCodePoint(n) : m; } catch (err) { return m; }
    }
    const k = e.toLowerCase();
    return HTML_ENT[k] !== undefined ? HTML_ENT[k] : m;
  });
}
function htmlToText(s) {
  return decodeHtml(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseRgnCards(html) {
  const out = [];
  const chunks = String(html || '').split(/<div[^>]+class="[^"]*\bretro-card\b[^"]*"/i);
  for (let i = 1; i < chunks.length; i++) {
    const c = chunks[i];
    const link = /<a[^>]+href="([^"]+)"/i.exec(c);
    if (!link) continue;
    const sm = /\/games\/([^\/"?#]+)/.exec(link[1]);
    if (!sm) continue;
    const slug = decodeURIComponent(sm[1]);
    const imgM = /<img[^>]+src="([^"]+)"/i.exec(c);
    const cover = imgM ? decodeHtml(imgM[1]) : '';
    let consoleType = '';
    const cm = /\/images\/games\/cover\/([^\/"?#]+)\//.exec(cover);
    if (cm) consoleType = cm[1];
    const titleM = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(c) || /<span[^>]*class="[^"]*sr-only[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(c);
    const title = htmlToText(titleM ? titleM[1] : '');
    if (!title) continue;
    const yearM = /<span[^>]*>\s*((?:19|20)\d{2})\s*<\/span>/.exec(c);
    const year = yearM ? yearM[1] : '';
    const descM = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(c);
    const descZh = htmlToText(descM ? descM[1] : '');
    const tags = [];
    const tagRe = /<a[^>]+href="[^"]*\/game-genres\/[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
    let tm;
    while ((tm = tagRe.exec(c))) {
      const t = htmlToText(tm[1]);
      if (t && !tags.includes(t)) tags.push(t);
    }
    const platform = CONSOLE_MAP[consoleType.toLowerCase()] || '';
    out.push({
      slug, title, console: consoleType, platform,
      year, releaseDate: year, rating: 0, cover,
      descZh, aboutZh: '', developerZh: '',
      tagsZh: tags, files: {}
    });
  }
  return out;
}

// RSC 精简响应（请求头 RSC: 1）：卡片数据以 flight 文本下发，体积约为完整 HTML 的一半，
// 126 页从 ~28MB 降到 ~14MB，并发抓取更快；结构与 HTML 卡片一一对应。
function flightString(raw) {
  const s = String(raw || '');
  try { return JSON.parse('"' + s + '"'); } catch (e) { return s; }
}
function parseRgnFlight(text) {
  const out = [];
  const chunks = String(text || '').split('"className":"retro-card');
  for (let i = 1; i < chunks.length; i++) {
    const c = chunks[i];
    const sm = /"href":"[^"]*\/games\/([^"\/?#]+)"/.exec(c);
    if (!sm) continue;
    const slug = decodeURIComponent(sm[1]);
    const coverM = /"src":"(\/images\/games\/cover\/[^"]+)"/.exec(c);
    const cover = coverM ? coverM[1] : '';
    let consoleType = '';
    const cm = /\/images\/games\/cover\/([^\/"?#]+)\//.exec(cover);
    if (cm) consoleType = cm[1];
    const titleRaw = /"className":"sr-only","children":"((?:[^"\\]|\\.)*)"/.exec(c) ||
      /"className":"[^"]*line-clamp-2[^"]*","children":"((?:[^"\\]|\\.)*)"/.exec(c);
    const title = htmlToText(flightString(titleRaw ? titleRaw[1] : ''));
    if (!title) continue;
    const yearM = /"className":"[^"]*text-gray-500[^"]*text-xs","children":(\d{4})/.exec(c);
    const year = yearM ? yearM[1] : '';
    const descRaw = /"className":"[^"]*line-clamp-2[^"]*flex-1","children":"((?:[^"\\]|\\.)*)"/.exec(c);
    const descZh = htmlToText(flightString(descRaw ? descRaw[1] : ''));
    const tags = [];
    const tagRe = /"href":"[^"]*\/game-genres\/[^"]*"[^}]*?"children":"((?:[^"\\]|\\.)*)"/g;
    let tm;
    while ((tm = tagRe.exec(c))) {
      const t = htmlToText(flightString(tm[1]));
      if (t && !tags.includes(t)) tags.push(t);
    }
    const platform = CONSOLE_MAP[consoleType.toLowerCase()] || '';
    out.push({
      slug, title, console: consoleType, platform,
      year, releaseDate: year, rating: 0, cover,
      descZh, aboutZh: '', developerZh: '',
      tagsZh: tags, files: {}
    });
  }
  return out;
}

function parseRgnPage(html) {
  const s = String(html || '');
  let cards = [];
  if (s.includes('"className":"retro-card')) cards = parseRgnFlight(s);
  else if (/class="[^"]*\bretro-card\b/.test(s)) cards = parseRgnCards(s);
  return cards.length ? cards : parsePage(s);
}

// 从列表页文本中读出总条数与总页数（JSON-LD numberOfItems / "共 2253 款游戏 … 第 1 页，共 126"）
function parseRgnMeta(html) {
  const s = String(html || '');
  const flat = s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const numM = /"numberOfItems":(\d+)/.exec(s);
  const totalM = /共\s*(\d+)\s*款游戏/.exec(flat);
  const pagesM = /第\s*\d+\s*页[，,]\s*共\s*(\d+)/.exec(flat);
  const pagesRsc = /"页[，,]共"," ",(\d+)/.exec(s);
  return {
    total: (numM && Number(numM[1])) || (totalM && Number(totalM[1])) || 0,
    pages: (pagesM && Number(pagesM[1])) || (pagesRsc && Number(pagesRsc[1])) || 0
  };
}

// ---------------------------------------------------------------- 建索引
const state = { building: false, progress: '', done: 0, total: 0, error: '', failed: 0 };
function status() {
  ensureIndexLanguage();
  const idx = loadIndex();
  return {
    source: idx.source, builtAt: idx.builtAt, count: idx.count, lang: idx.lang, siteLang: idx.siteLang,
    building: state.building, langSync: LANG_SYNC.running, progress: state.progress, error: state.error,
    failed: state.failed, pages: idx.pages, warnings: idx.warnings
  };
}

function pcPath(pg) { return path.join(dirs().pages, 'p' + String(pg).padStart(5, '0') + '.json'); }

function readCache() {
  const out = {};
  try {
    for (const fn of fs.readdirSync(dirs().pages)) {
      const m = /^p(\d{5})\.json$/.exec(fn);
      if (!m) continue;
      try { out[Number(m[1])] = JSON.parse(fs.readFileSync(path.join(dirs().pages, fn), 'utf8')); }
      catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  return out;
}

function writeCache(pg, items) {
  const tmp = pcPath(pg) + '.part';
  fs.writeFileSync(tmp, JSON.stringify(items), 'utf8');
  fs.renameSync(tmp, pcPath(pg));
}

async function build(source, mode = 'resume') {
  if (state.building) return status();
  const base = String(source || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('源站地址必须是 http/https');
  state.building = true; state.error = ''; state.failed = 0; state.progress = '准备中';
  state.done = 0; state.total = 0;
  const lang = media.readLanguage();
  const siteLang = siteLangFor(lang);

  if (isPlayRetroHub(base)) {
    try {
      await buildPlayRetroHub(base, mode, lang, siteLang);
    } catch (e) {
      state.error = String(e.message || e).slice(0, 200);
      state.progress = '失败：' + state.error;
    } finally {
      state.building = false;
    }
    return status();
  }

  const d = dirs();
  // 切换界面语言时清空按页缓存，避免不同语言的页面混在同一份索引里
  const prev = loadIndex();
  const cachedLang = String(prev.siteLang || (prev.source ? 'zh-TW' : '')).trim();
  if (cachedLang && cachedLang !== siteLang) {
    try { fs.rmSync(d.pages, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.mkdirSync(d.pages, { recursive: true }); } catch (e) { /* ignore */ }
  }
  // 新版列表页不再内嵌 ROM 地址/评分：把旧索引按 slug|platform 建映射，合并时沿用旧值，
  // 避免每次更新都逐条抓详情页；没有旧值的条目在下载/打开详情时按需解析（仅 1 次请求）。
  const sameLang = !prev.lang || prev.lang === lang;
  const prevByKey = new Map();
  if (sameLang) for (const it of prev.items || []) if (it && it.slug) prevByKey.set(it.slug + '|' + (it.platform || ''), it);

  const all = new Map();
  const absorb = list => {
    for (const it of list || []) {
      if (!it || !it.slug) continue;
      const key = it.slug + '|' + (it.platform || '');
      if (all.has(key)) continue;
      const old = prevByKey.get(key);
      if (!it.titleLang) it.titleLang = lang;
      if (old) {
        if (!it.files) it.files = {};
        if (!Object.values(it.files).some(v => typeof v === 'string' && v) &&
            old.files && Object.values(old.files).some(v => typeof v === 'string' && v)) it.files = old.files;
        if (!(Number(it.rating) > 0) && Number(old.rating) > 0) it.rating = old.rating;
        if (old.releaseDate && String(old.releaseDate).length > String(it.releaseDate || '').length &&
            (!it.year || String(old.releaseDate).startsWith(String(it.year)))) it.releaseDate = old.releaseDate;
        if (!it.developerZh && old.developerZh) it.developerZh = old.developerZh;
        if ((!Array.isArray(it.tagsZh) || !it.tagsZh.length) && Array.isArray(old.tagsZh) && old.tagsZh.length) it.tagsZh = old.tagsZh;
        if (!it.year && old.year) it.year = old.year;
      }
      all.set(key, it);
    }
  };

  const pageUrl = pg => base + '/' + siteLang + '/games?page=' + pg;
  // RSC 请求头只取 flight 数据（约完整 HTML 一半体积），同为服务端渲染卡片，解析后字段一致
  const RSC_HEADERS = { RSC: '1', Accept: 'text/x-component' };
  const loadPage = async pg => {
    const html = await fetchText(pageUrl(pg), FETCH_TIMEOUT, RSC_HEADERS);
    return { html, items: parseRgnPage(html) };
  };
  const failed = [];
  let okPages = 0;
  let oldPagesUsed = 0;
  let meta = { total: 0, pages: 0 };

  try {
    state.progress = '正在抓取游戏列表…';
    let first = await loadPage(1);
    if (!first.items.length) { await sleep(300); first = await loadPage(1); }
    if (!first.items.length) throw new Error('源站列表页没有解析到游戏（可能源站改版或临时拦截，请稍后重试）');
    meta = parseRgnMeta(first.html);
    // 总页数优先取页面标注，缺失时按 总条数 / 每页条数 推算（RSC 精简响应下也能准确得出）
    const totalPages = meta.pages > 0 ? Math.min(meta.pages, MAX_PAGES)
      : (meta.total > 0 && first.items.length > 0 ? Math.min(Math.ceil(meta.total / first.items.length), MAX_PAGES) : 0);
    writeCache(1, first.items);
    absorb(first.items);
    okPages = 1;
    state.done = 1; state.total = totalPages || 1;
    state.progress = '已抓 1' + (totalPages ? '/' + totalPages : '') + ' 页 · ' + all.size + ' 款';

    // 所有页一次性并行抓取（不再串行等待波次里最慢的一页），每页完成立即更新进度
    if (totalPages > 1) {
      let cursor = 2, donePages = 1;
      const worker = async () => {
        while (cursor <= totalPages) {
          const pg = cursor++;
          try {
            const r = await loadPage(pg);
            writeCache(pg, r.items);
            absorb(r.items);
            okPages++; donePages++;
            state.done = donePages; state.total = totalPages;
            state.progress = '已抓 ' + donePages + '/' + totalPages + ' 页 · ' + all.size + ' 款';
          } catch (e) { failed.push(pg); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(RGN_WORKERS, totalPages - 1) }, worker));
    } else if (!totalPages) {
      // 读不出总页数时按批探测，遇到空页即视为最后一页
      let pg = 2, stop = false;
      while (!stop && pg <= MAX_PAGES) {
        const batch = [];
        for (let i = 0; i < RGN_WORKERS && pg + i <= MAX_PAGES; i++) batch.push(pg + i);
        const results = await Promise.all(batch.map(async p => {
          try { return { p, ...(await loadPage(p)) }; } catch (e) { return { p, items: null }; }
        }));
        // 源站越界页会重复返回最后一页，因此以「本页没有新增条目」作为结束条件
        let stopNow = false;
        for (const r of results) {
          if (r.items === null) { failed.push(r.p); continue; }
          if (!r.items.length) { stopNow = true; break; }
          const before = all.size;
          writeCache(r.p, r.items);
          absorb(r.items);
          if (all.size === before) { stopNow = true; break; }
          okPages++;
        }
        if (stopNow) { stop = true; break; }
        state.progress = '已抓 ' + okPages + ' 页 · ' + all.size + ' 款';
        pg += batch.length;
      }
    }

    // 失败页补抓一次；仍失败则沿用上次缓存页，尽量不丢条目
    if (failed.length) {
      state.progress = '补抓 ' + failed.length + ' 页…';
      const retry = failed.slice();
      failed.length = 0;
      for (let i = 0; i < retry.length; i += 8) {
        const wave = retry.slice(i, i + 8);
        await Promise.all(wave.map(async pg => {
          try {
            const r = await loadPage(pg);
            writeCache(pg, r.items);
            if (r.items.length) { absorb(r.items); okPages++; }
          } catch (e) { failed.push(pg); }
        }));
      }
      for (const pg of failed) {
        try {
          const oldItems = JSON.parse(fs.readFileSync(pcPath(pg), 'utf8'));
          if (Array.isArray(oldItems) && oldItems.length) { absorb(oldItems); oldPagesUsed++; }
        } catch (e) { /* 无旧缓存 */ }
      }
    }
    state.done = okPages; state.total = okPages + failed.length;

    const items = [...all.values()];
    if (!items.length) {
      state.error = '一页都没抓下来，请检查源站地址和网络';
      state.progress = '失败：' + state.error;
      return status();
    }
    // 源站已按所选语言下发本地化标题（/zh、/zh-TW、/en、/ja），条目带 titleLang，
    // displayTitle 直接采用原站标题，不再逐条走机器翻译（翻译接口慢时会拖住整个更新）
    const warnings = [];
    if (failed.length) warnings.push('有 ' + failed.length + ' 页没抓到' + (oldPagesUsed ? '（已沿用旧缓存）' : ''));
    if (meta.total && items.length < Math.floor(meta.total * 0.98)) warnings.push('本次抓到 ' + items.length + ' / ' + meta.total + ' 款');
    saveIndex({ source: base, builtAt: Math.floor(Date.now() / 1000), count: items.length, lang, siteLang,
                items, pages: okPages, failedPages: failed, warnings });
    state.failed = failed.length;
    state.progress = '完成：' + okPages + ' 页 / ' + items.length + ' 款';
    return status();
  } catch (e) {
    state.error = String(e.message || e).slice(0, 200);
    state.progress = '失败：' + state.error;
    return status();
  } finally {
    state.building = false;
  }
}

// ---------------------------------------------------------------- PlayRetroHub 建索引
function clearPrhCache() {
  try {
    const dir = dirs().pages;
    for (const fn of fs.readdirSync(dir)) {
      if (/^prh-.*\.json(\.part)?$/.test(fn)) {
        try { fs.unlinkSync(path.join(dir, fn)); } catch (e) { /* ignore */ }
      }
    }
  } catch (e) { /* ignore */ }
}

function prhStr(v) { return typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : ''); }

// 多语言字段取词：按目标语言 -> en -> zh 依次回退
function prhLoc(obj, langKey) {
  if (!obj) return '';
  if (typeof obj === 'string') return obj.trim();
  if (typeof obj !== 'object') return '';
  return prhStr(obj[langKey]) || prhStr(obj.en) || prhStr(obj.zh);
}

// 平台目录（展示字段：标题/简介/封面）与平台清单（ROM 文件 file + 更完整的多语言说明）按 slug 合并
function mapPrhPlatform(cat, man, pkey, langKey) {
  const mapped = PRH_PLATFORM_MAP[pkey] || '';
  if (!mapped) return [];
  const games = Array.isArray(cat && cat.games) ? cat.games : [];
  const manList = Array.isArray(man && man.games) ? man.games : [];
  const bySlug = new Map();
  for (const m of manList) {
    if (m && typeof m.slug === 'string' && typeof m.file === 'string' && m.file) bySlug.set(m.slug, m);
  }
  const out = [];
  const seen = new Set();
  for (const g of games) {
    if (!g || typeof g.slug !== 'string' || !g.slug) continue;
    const slug = g.slug;
    if (seen.has(slug)) continue;
    const m = bySlug.get(slug) || (typeof g.canonicalSlug === 'string' ? bySlug.get(g.canonicalSlug) : null);
    if (!m) continue; // 清单里没有 ROM 的条目无法下载，跳过
    seen.add(slug);
    // 优先用目录条目自带的 cover：同一游戏的多语言/地区版本共用一张封面，真实文件名常与 slug 不同
    // （NDS 约 40%、GBA 约 22% 的条目按 slug 拼 /games/covers/real/<slug>.webp 会 404 没封面）；
    // 只有少量条目没有 cover 字段，才回退按 slug 拼接（这些都能访问）。
    const rawCover = typeof g.cover === 'string' && g.cover.trim() ? g.cover.trim() : '';
    const cover = rawCover || ('/games/covers/real/' + encodeURIComponent(slug) + '.webp');
    const title = prhLoc(m.title, langKey) || prhLoc(g.title, langKey) || slug;
    const titleZh = prhLoc(m.title, 'zh') || prhLoc(g.title, 'zh') || title;
    const titleEn = (m.title && prhStr(m.title.en)) || (g.title && prhStr(g.title.en)) || slug.replace(/[-_]+/g, ' ');
    const titleJa = (m.title && prhStr(m.title.ja)) || (g.title && prhStr(g.title.ja)) || '';
    // 站内详情/简介统一取中文资料：下载中文资料时可直接落库，非中文界面则由媒体库按所选语言抓取
    const descZh = prhLoc(m.description, 'zh') || prhLoc(g.description, 'zh') || '';
    const article = (m.article && Array.isArray(m.article.zh))
      ? m.article.zh.filter(x => typeof x === 'string' && x.trim()).join('\n\n').trim() : '';
    const y = Number(m.year || g.year || 0);
    const year = y > 0 ? String(y) : '';
    const tagsSrc = (Array.isArray(m.tags) && m.tags.length) ? m.tags : (Array.isArray(g.tags) ? g.tags : []);
    const aliases = Array.isArray(g.aliases) ? g.aliases.filter(x => typeof x === 'string' && x.trim()).slice(0, 10) : [];
    out.push({
      slug, title, titleZh,
      titles: { zh: titleZh, en: titleEn, ja: titleJa },
      aliases,
      console: pkey, platform: mapped,
      year, releaseDate: year, rating: 0, cover,
      descZh, aboutZh: article || descZh,
      developerZh: prhStr(m.developer) || prhStr(g.developer) || prhStr(m.author) || prhStr(m.publisher) || '',
      tagsZh: tagsSrc.filter(x => typeof x === 'string' && x.trim()),
      files: { rom: prhStr(m.file) }
    });
  }
  return out;
}

// ---------------------------------------------------------------- PlayRetroHub 详情页中文资料
// 索引/平台清单里的中文简介只有一句话，清单的 article 只有极少数游戏带；官网详情页（Astro SSR）
// 里才有完整的「长简介 + 关于此游戏 + 常见问题 + 游戏属性」。详情页受 Cloudflare 保护，
// Node fetch 会被拦，需要走 Electron net.fetch；按（语言, slug）缓存到磁盘，打开/下载单个游戏时按需抓取。
const PRH_DETAIL_TTL = 30 * 24 * 3600 * 1000;

function prhDetailCacheFile(langKey, slug) {
  const h = crypto.createHash('sha1').update(String(slug)).digest('hex').slice(0, 16);
  return path.join(dirs().pages, 'prhdtl-' + langKey + '-' + h + '.json');
}

// 把详情页片段转成纯文本（保留段落换行），并解码常见 HTML 实体
function prhDecode(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d|tr|details|summary)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;|&#x27;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(Number(n)); } catch (e) { return m; } })
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function prhSection(html, cls) {
  const esc = cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('<section[^>]*class="[^"]*' + esc + '[^"]*"[^>]*>', 'i');
  const m = re.exec(html);
  if (!m) return '';
  const start = m.index + m[0].length;
  const end = html.indexOf('</section>', start);
  return end > start ? html.slice(start, end) : '';
}

function prhParseDetail(html) {
  const s = String(html || '');
  const out = { desc: '', about: '', faq: [], props: {} };
  const descSec = prhSection(s, 'detail-description');
  if (descSec) {
    const ps = descSec.match(/<p[^>]*>[\s\S]*?<\/p>/gi) || [];
    out.desc = ps.map(p => prhDecode(p)).filter(Boolean).join('\n\n');
  }
  const aboutSec = prhSection(s, 'game-about');
  if (aboutSec) {
    const inner = aboutSec.replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, '');
    const ps = inner.match(/<p[^>]*>[\s\S]*?<\/p>/gi) || [];
    out.about = ps.length ? ps.map(p => prhDecode(p)).filter(Boolean).join('\n\n') : prhDecode(inner);
  }
  const faqSec = prhSection(s, 'article faq') || prhSection(s, 'faq');
  if (faqSec) {
    const items = faqSec.match(/<details[^>]*>[\s\S]*?<\/details>/gi) || [];
    for (const d of items) {
      const qm = d.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
      const am = d.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const q = prhDecode(qm && qm[1]);
      const a = prhDecode(am && am[1]);
      if (q && a) out.faq.push({ q, a });
    }
  }
  const propSec = prhSection(s, 'game-properties');
  if (propSec) {
    const rows = propSec.match(/<dt[^>]*>[\s\S]*?<\/dt>\s*<dd[^>]*>[\s\S]*?<\/dd>/gi) || [];
    for (const row of rows) {
      const m = row.match(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/i);
      if (!m) continue;
      const k = prhDecode(m[1]).replace(/[:：]\s*$/, '');
      const v = prhDecode(m[2]);
      if (k && v) out.props[k] = v;
    }
  }
  return out;
}

async function fetchPrhDetail(base, slug, langKey) {
  const file = prhDetailCacheFile(langKey, slug);
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < PRH_DETAIL_TTL) {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cached && typeof cached === 'object') return cached;
    }
  } catch (e) { /* 无缓存或损坏，重新抓取 */ }
  const url = base + '/' + langKey + '/game/' + encodeURIComponent(slug) + '/';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let data = null;
  try {
    const res = await fetchForDownload(url, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (res.ok) data = prhParseDetail(await res.text());
  } catch (e) { /* 网络/挑战失败时退回索引原有资料 */ }
  finally { clearTimeout(timer); }
  if (!data) return null;
  try {
    const tmp = file + '.part';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { /* 缓存写失败不影响本次结果 */ }
  return data;
}

// 把详情页的中文资料合并进索引条目（只补空、不覆盖索引已有的官方结构字段）
// 返回合并后的条目；失败或没有详情内容时原样返回。
async function enrichPrhItem(item, base, lang) {
  if (!item || !item.slug || !isPlayRetroHub(base)) return item;
  const langKey = PRH_LANG_KEY[siteLangFor(lang)] || 'zh';
  // 目前只把中文详情写进中文资料字段；英文/日文界面仍按原流程从 IGDB/官网结构字段取
  if (langKey !== 'zh') return item;
  let d = null;
  try { d = await fetchPrhDetail(base, item.slug, 'zh'); } catch (e) { return item; }
  if (!d) return item;
  item.__prhDetailOk = true;

  const parts = [];
  if (d.desc) parts.push(d.desc);
  if (d.about && d.about !== d.desc) parts.push(d.about);
  if (Array.isArray(d.faq) && d.faq.length) {
    parts.push('常见问题\n' + d.faq.map(x => '问：' + x.q + '\n答：' + x.a).join('\n'));
  }
  if (parts.length) item.aboutZh = parts.join('\n\n');

  const props = d.props || {};
  if (props['开发商']) item.developerZh = props['开发商'];
  if (props['发行商']) item.publisherZh = props['发行商'];
  // 官网中文属性：类型（官方中文类型，避免把英文标签机翻成怪词）、系列、人数
  if (props['类型']) item.genreZh = props['类型'];
  if (props['游戏系列']) item.seriesZh = props['游戏系列'];
  if (props['游玩人数']) item.playersZh = props['游玩人数'];
  const ym = String(props['年份'] || '').match(/\d{4}/);
  if (ym && !item.year) { item.year = ym[0]; item.releaseDate = ym[0]; }
  // 索引里已有的标签更规整（数组），只在缺失时用详情页属性兜底
  if ((!Array.isArray(item.tagsZh) || !item.tagsZh.length) && props['类型']) {
    item.tagsZh = props['类型'].split(/[、，,／/]+/).map(x => x.trim()).filter(Boolean);
  }
  return item;
}

async function buildPlayRetroHub(base, mode, lang, siteLang) {
  const d = dirs();
  const langKey = PRH_LANG_KEY[siteLang] || 'zh';
  const prev = loadIndex();
  const prevSrc = normalize(prev.source);
  // 源站切换或全量重建时清掉旧的平台缓存，避免换源后残留另一源站/另一语言的数据
  if (mode === 'full' || (prevSrc && prevSrc !== normalize(base))) clearPrhCache();

  state.progress = '正在读取 PlayRetroHub 目录…';
  let lib, mf;
  try { lib = JSON.parse(await fetchText(base + '/games/manifest-index/library-index.json')); }
  catch (e) { throw new Error('读取目录索引失败：' + String(e.message || e).slice(0, 80)); }
  const platCats = (lib && lib.platformCatalogFiles && lib.platformCatalogFiles[langKey]) || {};
  const keys = Object.keys(PRH_PLATFORM_MAP).filter(k => platCats[k]);
  if (!keys.length) throw new Error('源站目录为空，无法建立索引');
  try { mf = JSON.parse(await fetchText(base + '/games/manifest.json')); }
  catch (e) { throw new Error('读取平台清单失败：' + String(e.message || e).slice(0, 80)); }
  const manUrls = {};
  for (const f of (mf && Array.isArray(mf.files) ? mf.files : [])) {
    const m = /\/manifest\/([A-Za-z0-9]+)-[0-9a-f]+\.json$/i.exec(String(f));
    if (m) manUrls[m[1]] = String(f);
  }

  const all = new Map();
  const absorb = list => {
    for (const it of list || []) {
      if (!it || !it.slug) continue;
      const key = it.slug + '|' + (it.platform || '');
      if (!all.has(key)) all.set(key, it);
    }
  };
  const failed = [];
  let okPlatforms = 0;

  const loadPlatform = async (pkey) => {
    const mapped = PRH_PLATFORM_MAP[pkey] || '';
    const cacheFile = path.join(d.pages, PRH_CACHE_FILE(langKey, pkey));
    if (mode !== 'full') {
      try {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        // 旧缓存（v0.6.78）只有目录里的 cover/coverThumb，缺封面；遇到这类缓存直接重抓平台
        if (Array.isArray(cached) && cached.length && String(cached[0].cover || '').includes('/games/covers/real/')) return cached;
      } catch (e) { /* 无缓存 */ }
    }
    if (!manUrls[pkey]) throw new Error('缺少平台清单');
    const [cat, man] = await Promise.all([
      fetchText(base + platCats[pkey]).then(t => JSON.parse(t)),
      fetchText(base + manUrls[pkey]).then(t => JSON.parse(t))
    ]);
    const items = mapPrhPlatform(cat, man, pkey, langKey);
    try {
      const tmp = cacheFile + '.part';
      fs.writeFileSync(tmp, JSON.stringify(items), 'utf8');
      fs.renameSync(tmp, cacheFile);
    } catch (e) { /* 缓存写失败不影响本次结果 */ }
    return items;
  };

  const runPlatform = async (pkey, idx) => {
    const mapped = PRH_PLATFORM_MAP[pkey] || '';
    const label = PLATFORM_BY_ID[mapped] ? PLATFORM_BY_ID[mapped].name : mapped;
    state.progress = '正在抓取 ' + label + '（' + (idx + 1) + '/' + keys.length + '）…';
    try {
      const items = await loadPlatform(pkey);
      absorb(items);
      okPlatforms++;
      state.done = okPlatforms; state.total = keys.length;
      state.progress = '已抓 ' + okPlatforms + ' / ' + keys.length + ' 个平台 / ' + all.size + ' 款游戏';
    } catch (e) {
      failed.push(pkey);
    }
  };

  for (let i = 0; i < keys.length; i++) await runPlatform(keys[i], i);

  // 失败平台小间隔重试一轮
  if (failed.length) {
    state.progress = '补抓失败的 ' + failed.length + ' 个平台…';
    const retry = failed.splice(0, failed.length);
    for (let i = 0; i < retry.length; i++) {
      await sleep(400);
      await runPlatform(retry[i], keys.indexOf(retry[i]));
    }
  }

  const items = [...all.values()];
  if (!items.length) throw new Error('一个平台都没抓下来，请检查网络后重试');
  state.progress = '正在整理' + media.languageLabel(lang) + '游戏名…';
  const tr = await translateTitles(items, lang);
  const warnings = failed.length ? ['有 ' + failed.length + ' 个平台没抓到'] : [];
  if (tr.failed) warnings.push('有 ' + tr.failed + ' 个游戏名翻译失败，已保留原文');
  saveIndex({ source: base, builtAt: Math.floor(Date.now() / 1000), count: items.length, lang, siteLang,
              items, pages: okPlatforms, failedPages: failed, warnings, coverRev: PRH_COVER_REV });
  state.progress = '完成：' + okPlatforms + ' 个平台 / ' + items.length + ' 款游戏';
  return status();
}

// 旧索引（按 slug 拼封面路径、约 9% 条目 404）的自动修复：启动后后台按源站目录的 cover 字段
// 重写索引里的封面地址。只拉平台目录 JSON（约 6MB，几秒完成），不重抓整库；成功后写入 coverRev 不再重复。
let PRH_COVER_PROMISE = null;
function repairPrhCovers(settings, onUpdate) {
  if (PRH_COVER_PROMISE) return PRH_COVER_PROMISE;
  PRH_COVER_PROMISE = (async () => {
    try {
      const src = sourceOf(settings);
      if (!isPlayRetroHub(src)) return { ok: false, updated: 0 };
      const idx0 = loadIndex();
      if (!idx0.items.length || normalize(idx0.source) !== normalize(src)) return { ok: false, updated: 0 };
      if (Number(idx0.coverRev || 0) >= PRH_COVER_REV) return { ok: true, updated: 0 };
      if (!idx0.items.some(it => it && it.slug && it.files && it.files.rom)) {
        // 非 PlayRetroHub 结构的索引不处理
        return { ok: true, updated: 0 };
      }
      const base = src;
      const siteLang = idx0.siteLang || siteLangFor(idx0.lang || media.readLanguage());
      const langKey = PRH_LANG_KEY[siteLang] || 'zh';
      let lib;
      try { lib = JSON.parse(await fetchText(base + '/games/manifest-index/library-index.json')); }
      catch (e) { return { ok: false, updated: 0, error: '读取目录失败' }; }
      const platCats = (lib && lib.platformCatalogFiles && lib.platformCatalogFiles[langKey]) || {};
      const keys = Object.keys(PRH_PLATFORM_MAP).filter(k => platCats[k]);
      const coverBySlug = new Map();
      await Promise.all(keys.map(async pkey => {
        try {
          const cat = JSON.parse(await fetchText(base + platCats[pkey]));
          for (const g of (cat && Array.isArray(cat.games) ? cat.games : [])) {
            if (g && typeof g.slug === 'string' && typeof g.cover === 'string' && g.cover.trim()) {
              coverBySlug.set(g.slug, g.cover.trim());
            }
          }
        } catch (e) { /* 单个平台失败不影响其它平台 */ }
      }));
      if (!coverBySlug.size) return { ok: false, updated: 0 };
      // 抓取期间用户可能重建索引/切源/清空，重新读取后再写回
      const idx = loadIndex();
      if (!idx.items.length || normalize(idx.source) !== normalize(src)) return { ok: false, updated: 0 };
      let updated = 0;
      for (const it of idx.items) {
        if (!it || !it.slug || !it.files || !it.files.rom) continue;
        const want = coverBySlug.get(it.slug);
        if (!want || it.cover === want) continue;
        it.cover = want;
        updated++;
      }
      // 即使没有条目变化也写入版本号，避免每次启动重复拉目录
      saveIndex(Object.assign({}, idx, { count: idx.items.length, coverRev: PRH_COVER_REV }));
      if (updated && typeof onUpdate === 'function') {
        try { onUpdate({ coverFixed: updated }); } catch (e) { /* ignore */ }
      }
      return { ok: true, updated };
    } catch (e) {
      return { ok: false, updated: 0, error: String((e && e.message) || e) };
    } finally {
      PRH_COVER_PROMISE = null;
    }
  })();
  return PRH_COVER_PROMISE;
}

// ---------------------------------------------------------------- 查询
function normalize(u) { return String(u || '').trim().replace(/\/+$/, '').toLowerCase(); }

async function filtered(platform, q) {
  ensureIndexLanguage();
  // 同一 (语言,平台,关键词) 的过滤+排序结果缓存复用；索引写入或语言变化时清空。
  const query = String(q || '').trim().toLowerCase();
  const isInitials = /^[a-z]+$/.test(query);
  const lang = media.readLanguage();
  const key = lang + '\u0000' + (platform || '') + '\u0000' + query;
  const hit = FILTER_CACHE.get(key);
  if (hit) return hit;
  const idx = loadIndex();
  // 按当前语言输入关键词搜索时，确保译文已缓存，避免搜不到源站外文原标题
  if (query && idx.items.length) await localizeTitles(idx.items, lang);
  const titleOf = it => displayTitle(it, lang) || String(it.titleZh || it.title || '');
  const list = idx.items.filter(it => {
    if (UNSUPPORTED.has(String(it.console || '').toLowerCase())) return false;
    if (platform && it.platform !== platform) return false;
    if (query) {
      const titles = [it.title, titleOf(it), it.slug, ...(Array.isArray(it.aliases) ? it.aliases : [])].filter(Boolean);
      const hay = titles.map(x => String(x).toLowerCase()).join(' ');
      if (!hay.includes(query) && !(isInitials && titles.some(x => media.matchesInitialsQuery(x, query)))) return false;
    }
    return true;
  });
  // Intl.Collator 复用实例，比每次 localeCompare 创建排序器快很多
  const collator = collatorFor(lang);
  list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || collator.compare(titleOf(a), titleOf(b)));
  FILTER_CACHE.set(key, list);
  return list;
}

function categoryCounts() {
  ensureIndexLanguage();
  const idx = loadIndex();
  const counts = {};
  for (const it of idx.items) {
    if (!it.platform) continue;
    counts[it.platform] = (counts[it.platform] || 0) + 1;
  }
  const cats = Object.keys(counts).map(id => {
    const p = PLATFORM_BY_ID[id];
    return p ? { id, name: p.name, mono: p.mono, accent: p.accent, count: counts[id] } : null;
  }).filter(Boolean);
  const order = Object.fromEntries(PLATFORMS.map((p, i) => [p.id, i]));
  cats.sort((a, b) => (order[a.id] ?? 999) - (order[b.id] ?? 999));
  return { platforms: cats, total: idx.items.length };
}

async function listItems(platform, q, page, pageSize, sort) {
  const lang = media.readLanguage();
  const all = (await filtered(platform, q)).slice();
  const collator = collatorFor(lang);
  const titleOf = it => displayTitle(it, lang) || String(it.titleZh || it.title || '');
  // 排序只作用于当前怀旧商店查询结果，不影响我的游戏库排序
  if (sort === 'name') {
    await localizeTitles(all, lang);
    all.sort((a, b) => collator.compare(titleOf(a), titleOf(b)));
  } else if (sort === 'rating') {
    all.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || collator.compare(titleOf(a), titleOf(b)));
  } else if (sort === 'year') {
    all.sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0) || collator.compare(titleOf(a), titleOf(b)));
  }
  const total = all.length;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(1, Math.min(pages, Number(page) || 1));
  const slice = all.slice((p - 1) * size, p * size);
  // 当前页始终按所选语言展示：未命中的标题当场批量翻译并写入缓存
  await localizeTitles(slice, lang);
  const games = require('./store').getGames();
  const items = slice.map(it => {
    const local = localFile(it);
    return {
      slug: it.slug, title: displayTitle(it, lang) || it.titleZh || it.title, titleOriginal: it.title,
      desc: it.descZh || '',
      console: it.console, platform: it.platform,
      year: it.year, rating: it.rating, cover: it.cover || '',
      have: !!local,
      inLibrary: games.some(g => (g.storeSlug && g.storeSlug === it.slug) || (local && g.exePath === local))
    };
  });
  return { items, total, pages, page: p, pageSize: size };
}

function getItem(slug, platform) {
  ensureIndexLanguage();
  return loadIndex().items.find(it => it.slug === slug && it.platform === platform) || null;
}

// 商店详情弹窗按需读取：PlayRetroHub 源站在此处抓取详情页的中文长资料，其它源站直接返回索引里的简介。
async function detailItem(slug, platform, settings) {
  ensureIndexLanguage();
  const item = loadIndex().items.find(it => it.slug === slug && it.platform === platform);
  if (!item) return { ok: false, error: '商店里没有这一条' };
  let src = '';
  try { src = sourceOf(settings); } catch (e) { /* 未配置源站 */ }
  if (src && isPlayRetroHub(src)) {
    try { await enrichPrhItem(item, src, media.readLanguage()); } catch (e) { /* 详情页失败时退回索引简介 */ }
  } else if (src && !isPlayRetroHub(src)) {
    // 新版源站列表页不再提供 ROM 地址/评分：打开商店详情时顺带按需解析并回写索引，下载时无需再等
    try { await ensureRgnDetail(item, src, media.readLanguage()); } catch (e) { /* 解析失败不影响查看简介 */ }
  }
  return { ok: true, descZh: item.descZh || '', aboutZh: item.aboutZh || '', developer: item.developerZh || '', year: item.year || '' };
}

// ---------------------------------------------------------------- 新版源站详情按需解析
// 新版列表页只渲染卡片（标题/封面/简介/标签/年份），ROM 地址（fileName）只在详情页的 RSC 数据里。
// 更新游戏库时不逐条抓 2253 个详情页（那样会慢到几分钟）；首次下载或打开详情时按需抓 1 次并回写索引。
const RGN_DETAIL_INFLIGHT = new Map();
function rgnHasFiles(item) {
  return !!(item && item.files && Object.values(item.files).some(v => typeof v === 'string' && v));
}
function parseRgnDetail(html) {
  const txt = rscText(html);
  const i = txt.indexOf('"game":');
  if (i < 0) return null;
  const b = txt.indexOf('{', i + 7);
  if (b < 0) return null;
  const raw = objectAt(txt, b);
  if (!raw) return null;
  try {
    const g = JSON.parse(raw);
    return g && typeof g === 'object' && g.slug ? g : null;
  } catch (e) { return null; }
}
function rgnFilesOf(game) {
  const out = {};
  const f = game && game.fileName;
  if (f && typeof f === 'object' && !Array.isArray(f)) {
    for (const [k, v] of Object.entries(f)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
  }
  return out;
}
// 返回带 files 的索引条目（失败返回 null）；成功后写回索引，后续下载直接命中
async function ensureRgnDetail(item, src, lang) {
  if (!item || !item.slug || !src || isPlayRetroHub(src) || rgnHasFiles(item)) return item || null;
  if (item.filesUnavailable) return null;
  const base = String(src).replace(/\/+$/, '');
  const useLang = lang || media.readLanguage();
  const siteLang = siteLangFor(useLang);
  const key = String(item.slug) + '|' + siteLang;
  if (RGN_DETAIL_INFLIGHT.has(key)) return RGN_DETAIL_INFLIGHT.get(key);
  const p = (async () => {
    let html = '';
    try { html = await fetchText(base + '/' + siteLang + '/games/' + encodeURIComponent(item.slug)); }
    catch (e) { return null; }
    const g = parseRgnDetail(html);
    if (!g) return null;
    const files = rgnFilesOf(g);
    const idx = loadIndex();
    const target = idx.items.find(x => String(x.slug) === String(item.slug) && (x.platform || '') === (item.platform || '')) || item;
    let changed = false;
    if (Object.keys(files).length) {
      if (JSON.stringify(target.files || {}) !== JSON.stringify(files)) { target.files = files; changed = true; }
      if (target !== item) item.files = files;
    } else {
      target.filesUnavailable = true;
      if (target !== item) item.filesUnavailable = true;
    }
    const rating = Number(g.rating || 0);
    if (rating > 0 && Number(target.rating) !== rating) { target.rating = rating; if (target !== item) item.rating = rating; changed = true; }
    const rd = String(g.releaseDate || '').trim();
    if (/^\d{4}/.test(rd)) {
      if (target.releaseDate !== rd) { target.releaseDate = rd; changed = true; }
      const y = rd.slice(0, 4);
      if (target.year !== y) { target.year = y; changed = true; }
      if (target !== item) { item.releaseDate = rd; item.year = y; }
    }
    const dev = g.developer && typeof g.developer === 'object' ? String(g.developer.name || '').trim() : '';
    if (dev && !target.developerZh) { target.developerZh = dev; changed = true; if (target !== item) item.developerZh = dev; }
    if (changed) saveIndex(Object.assign({}, idx, { count: idx.items.length }));
    return target;
  })().finally(() => RGN_DETAIL_INFLIGHT.delete(key));
  RGN_DETAIL_INFLIGHT.set(key, p);
  return p;
}

function removeIndexItem(slug, platform) {
  const idx = loadIndex();
  const before = idx.items.length;
  const items = idx.items.filter(it => !(String(it.slug) === String(slug) && String(it.platform) === String(platform)));
  if (items.length === before) return { ok: false, error: '索引中没有找到这款游戏' };
  saveIndex(Object.assign({}, idx, { items, count: items.length }));
  return { ok: true, removed: before - items.length, count: items.length };
}

// 清空怀旧游戏库索引（只删索引，不动已下载的游戏文件与本地游戏库）
function clearIndex() {
  if (state.building || LANG_SYNC.running) return { ok: false, error: '正在更新游戏库，请稍后再删除' };
  const before = loadIndex().items.length;
  saveIndex({ source: '', builtAt: 0, count: 0, items: [], lang: '', siteLang: '', pages: 0, failedPages: [], warnings: [] });
  return { ok: true, removed: before, count: 0 };
}

function safeName(name) {
  return String(name || 'game').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 120) || 'game';
}

function downloadDir(platform) {
  const p = safeName(PLATFORM_BY_ID[platform] ? PLATFORM_BY_ID[platform].name : (platform || '其他'));
  const dir = path.join(dirs().downloads, p);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
  return dir;
}

// 目录文件列表缓存：按目录 mtime 失效。翻页时同目录的多个游戏不再反复 readdirSync。
function listDirNames(dir) {
  let stat = null;
  try { stat = fs.statSync(dir); } catch (e) { return EMPTY_SET; }
  const hit = LOCAL_LIST_CACHE.get(dir);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.names;
  let names = new Set();
  try { names = new Set(fs.readdirSync(dir).filter(n => !n.startsWith('.'))); } catch (e) { /* ignore */ }
  LOCAL_LIST_CACHE.set(dir, { mtimeMs: stat.mtimeMs, names });
  return names;
}
const EMPTY_SET = new Set();

// 返回本地已有游戏文件的完整路径；新目录 + 旧下载目录都检查，没有则返回空串。
function localFile(item) {
  const name = safeName(item.title);
  const dirs = [downloadDir(item.platform), path.join(paths.legacySub('games'),
    safeName(PLATFORM_BY_ID[item.platform] ? PLATFORM_BY_ID[item.platform].name : (item.platform || '其他')))];
  for (const dir of dirs) {
    const names = listDirNames(dir);
    for (const n of names) {
      if (n.startsWith(name)) return path.join(dir, n);
    }
  }
  return '';
}

function haveLocal(item) {
  return !!localFile(item);
}

// 扫描怀旧商店已下载到本机的游戏文件；优先按商店索引补全 slug/平台/年份，
// 索引被删除或未更新时仍可从下载目录按文件名兜底识别。
function downloadedItems() {
  const out = [];
  const seen = new Set();
  const idx = loadIndex();
  for (const it of (idx && Array.isArray(idx.items) ? idx.items : [])) {
    if (!it || !it.title) continue;
    const p = localFile(it);
    if (!p || seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push({
      title: it.title, slug: it.slug || '', platform: it.platform || '',
      year: it.year || '', cover: it.cover || '', exePath: p
    });
  }
  const bases = [dirs().downloads];
  try {
    const legacy = path.join(paths.legacySub('games'));
    if (legacy !== bases[0]) bases.push(legacy);
  } catch (e) { /* ignore */ }
  const byName = Object.fromEntries(PLATFORMS.map(p => [p.name, p.id]));
  for (const base of bases) {
    let plats = [];
    try { plats = fs.readdirSync(base, { withFileTypes: true }).filter(x => x.isDirectory()); }
    catch (e) { continue; }
    for (const pd of plats) {
      const dir = path.join(base, pd.name);
      let files = [];
      try { files = fs.readdirSync(dir, { withFileTypes: true }).filter(x => x.isFile()); }
      catch (e) { continue; }
      for (const f of files) {
        const full = path.join(dir, f.name);
        if (seen.has(full.toLowerCase())) continue;
        seen.add(full.toLowerCase());
        out.push({
          title: path.basename(f.name, path.extname(f.name)), slug: '',
          platform: byName[pd.name] || '', year: '', cover: '', exePath: full
        });
      }
    }
  }
  return out;
}

function sourceOf(settings) {
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(src)) throw new Error('请先在商店里配置源站地址（http/https）');
  return src;
}

function resolveUrl(item, src, lang) {
  const files = item.files || {};
  const preferred = {
    'zh-CN': ['zh-CN', 'zh-cn', 'zh', 'zh-TW', 'zh-tw'],
    'zh-TW': ['zh-TW', 'zh-tw', 'zh-CN', 'zh-cn', 'zh'],
    'en': ['en', 'zh', 'zh-cn', 'zh-CN', 'zh-TW', 'zh-tw'],
    'ja': ['ja', 'zh', 'zh-cn', 'zh-CN', 'zh-TW', 'zh-tw']
  }[media.normalizeLanguage(lang)] || ['zh', 'zh-cn', 'zh-TW', 'zh-tw'];
  const order = [...preferred, ...Object.keys(files).filter(k => !preferred.includes(k))];
  for (const k of order) {
    let u = files[k];
    if (!u) continue;
    if (u.startsWith('//')) u = 'https:' + u;
    if (u.startsWith('/')) u = src + u;
    return u;
  }
  return '';
}

function hostAllowed(url, src) {
  const host = (new URL(url).hostname || '').toLowerCase();
  const srcHost = (new URL(src).hostname || '').toLowerCase();
  const root = srcHost.split('.').slice(-2).join('.');
  return host === srcHost || (root && host.endsWith('.' + root));
}

// ---------------------------------------------------------------- 封面代理
async function proxyCover(rawUrl, settings) {
  const raw = String(rawUrl || '').trim();
  if (!raw) throw new Error('缺少封面地址');
  let src = '';
  try { src = sourceOf(settings); } catch (e) { /* 源站未配置时允许绝对 URL */ }
  const full = /^https?:\/\//i.test(raw) ? raw : (src ? src + (raw.startsWith('/') ? raw : '/' + raw) : '');
  if (!full) throw new Error('封面地址无效');
  if (src && !hostAllowed(full, src)) throw new Error('不允许的封面地址');
  const key = crypto.createHash('sha1').update(full).digest('hex').slice(0, 20);
  const cached = coverPath(key);
  if (cached) return { url: 'storecover://' + encodeURIComponent(path.basename(cached)), cached: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetchForDownload(full, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('封面为空');
    if (buf.length > 4 * 1024 * 1024) throw new Error('封面过大');
    let ext = '.jpg';
    if (buf.slice(0, 4).toString('ascii') === 'RIFF') ext = '.webp';
    else if (buf[0] === 0x89 && buf.slice(1, 4).toString('ascii') === 'PNG') ext = '.png';
    const dest = path.join(dirs().covers, key + ext);
    fs.writeFileSync(dest, buf);
    return { url: 'storecover://' + encodeURIComponent(key + ext), cached: false };
  } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------- 下载 + 入库 + 补资料
const jobs = Object.create(null);
function progress(jobId) { return jobs[jobId] ? { ...jobs[jobId] } : { phase: 'unknown' }; }
// 恢复初始设置时中止所有进行中的下载任务，避免清理后仍写回文件
function cancelAll() {
  let n = 0;
  for (const id of Object.keys(jobs)) {
    const j = jobs[id];
    if (j && !['done', 'error', 'canceled'].includes(j.phase)) {
      j.canceled = true;
      j.phase = 'canceled';
      j.step = '已取消下载';
      n++;
    }
  }
  state.building = false;
  state.progress = '';
  return n;
}

async function streamDownload(url, dest, job) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15 * 60 * 1000);
  try {
    const res = await fetchForDownload(url, { signal: controller.signal, headers: { 'User-Agent': UA, Referer: '' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length') || 0);
    const tmp = dest + '.part';
    job.total = total;
    let got = 0;
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (reader) {
      const out = fs.createWriteStream(tmp);
      while (true) {
        if (job.canceled) { out.destroy(); try { fs.unlinkSync(tmp); } catch (e) {} throw new Error('canceled'); }
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        out.write(Buffer.from(value));
        job.got = got;
      }
      if (job.canceled) { out.destroy(); try { fs.unlinkSync(tmp); } catch (e) {} throw new Error('canceled'); }
      await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      got = buf.length; fs.writeFileSync(tmp, buf); job.got = got;
    }
    if (!got) throw new Error('下载到 0 字节');
    if (total && got < total) throw new Error('下载不完整（' + got + '/' + total + '），请重试');
    fs.renameSync(tmp, dest);
    return got;
  } finally { clearTimeout(timer); }
}

const byOriginalTitles = new Map();

// 是否为 PlayRetroHub 索引条目（files.rom + 官方 real 封面路径是它独有的结构）
function isPrhItem(item) {
  return !!(item && item.files && item.files.rom && String(item.cover || '').includes('/games/covers/real/'));
}

// 与商店「下载完毕入库」完全一致的资料参数：源站中文简介 + 英文 slug 对齐 IGDB/Steam 素材
function retroMediaOpts(item, lang) {
  const prh = isPrhItem(item);
  const siteDesc = String(item.aboutZh || item.descZh || '').trim();
  // 官网中文属性优先（类型/开发商/发行商/人数已是中文或专有名词，无需再机翻）；缺失时才回退索引里的标签
  const genreZh = item.genreZh
    ? String(item.genreZh).split(/[、，,／/]+/).map(s => s.trim()).filter(Boolean) : [];
  const localized = media.normalizeLanguage(lang) === 'zh-CN' && siteDesc && media.textMatchesLanguage(siteDesc, 'zh-CN') ? {
    description: siteDesc,
    descriptionSource: '游戏库（简体中文）',
    developers: item.developerZh ? [item.developerZh] : [],
    rawDevelopers: !!item.developerZh,
    publishers: item.publisherZh ? [item.publisherZh] : [],
    rawPublishers: !!item.publisherZh,
    modes: item.playersZh ? [item.playersZh] : [],
    rawModes: !!item.playersZh,
    releaseDate: item.releaseDate || '',
    genres: genreZh.length ? genreZh : (Array.isArray(item.tagsZh) ? item.tagsZh : []),
    rawGenres: genreZh.length > 0
  } : null;
  // PlayRetroHub 有官方英文标题时优先用它检索素材（比用 slug 拼词更准，如「Mogura de Pon!」）
  const enTitle = prh ? String((item.titles && item.titles.en) || '').trim() : '';
  const enHint = prh
    ? (enTitle || String(item.slug || '').replace(/[-_]+/g, ' ').trim())
    : (localized ? String(item.slug || '').replace(/[-_]+/g, ' ').trim() : '');
  return {
    initialName: displayTitle(item, lang) || String(item.titleZh || item.title),
    localized,
    searchName: enHint,
    // 怀旧源站条目按名称走 Steam/Epic 身份匹配会被同名现代游戏顶替（如 Contra → Control），必须禁用
    skipIdentity: prh,
    localizedFromStore: prh && !!localized,
    storeSlug: prh ? item.slug : '',
    // PlayRetroHub 封面/背景/图标统一用官网图兜底，IGDB 只用来找实机截图，避免按名称错配到复刻版素材
    mediaTypes: prh ? [] : undefined
  };
}

// ---------------------------------------------------------------- PlayRetroHub 本地素材兜底
// 官网封面统一在 /games/covers/real/<slug>.webp（600x800 官方盒装封面，部分改版/盗版条目为实机截图）。
// IGDB 按名称匹配怀旧游戏经常会命中复刻版/合集（例如超级马里奥兄弟3 会拿到 GBA 复刻版封面且没有截图），
// 因此 PlayRetroHub 条目的本地封面以官网图为准，截图在 IGDB 没有时用 libretro-thumbnails 的同平台实机截图兜底。
const PRH_REPAIR_V = 1;
const LIBRETRO_HOST = 'https://thumbnails.libretro.com';
const LR_SYSTEMS = {
  nes: 'Nintendo - Nintendo Entertainment System',
  snes: 'Nintendo - Super Nintendo Entertainment System',
  gb: 'Nintendo - Game Boy',
  gbc: 'Nintendo - Game Boy Color',
  gba: 'Nintendo - Game Boy Advance',
  n64: 'Nintendo - Nintendo 64',
  nds: 'Nintendo - Nintendo DS',
  pce: 'NEC - PC Engine - TurboGrafx 16',
  md: 'Sega - Mega Drive - Genesis',
  segaMD: 'Sega - Mega Drive - Genesis',
  genesis: 'Sega - Mega Drive - Genesis'
};
const LR_MEM = new Map();
const LR_TTL = 30 * 24 * 3600 * 1000;

function prhCoverUrl(item, src) {
  const raw = String((item && item.cover) || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw) return src + (raw.startsWith('/') ? raw : '/' + raw);
  if (item && item.slug) return src + '/games/covers/real/' + encodeURIComponent(item.slug) + '.webp';
  return '';
}

function imageExtOf(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('ascii') === 'PNG') return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  return '';
}

async function fetchImageBuffer(url, timeout = 15000, maxBytes = 5 * 1024 * 1024) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchForDownload(url, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > maxBytes) throw new Error('图片大小异常');
    if (!imageExtOf(buf)) throw new Error('不是有效图片');
    return buf;
  } finally { clearTimeout(timer); }
}

function removeMediaTypeFiles(gameId, type) {
  const storeMod = require('./store');
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    try {
      const p = storeMod.mediaSavePath(gameId, type, ext);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (e) { /* ignore */ }
  }
}

function saveMediaBuffer(gameId, type, buf) {
  const storeMod = require('./store');
  const ext = imageExtOf(buf) || '.jpg';
  const dest = storeMod.mediaSavePath(gameId, type, ext);
  fs.writeFileSync(dest, buf);
  // 删除同类型的其它扩展名旧文件，否则 mediaPath 可能仍命中更早优先级的旧图
  for (const e2 of ['.png', '.jpg', '.jpeg', '.webp']) {
    if (e2 === ext) continue;
    try {
      const p = storeMod.mediaSavePath(gameId, type, e2);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (e) { /* ignore */ }
  }
  return dest;
}

// 下载 PlayRetroHub 官方封面/背景/图标写入本地素材（强制替换，保证视觉素材与商店/官网一致）。
// 官网图同时用作背景与图标，避免 IGDB 按名称匹配到复刻版/合集带来的错版本封面、Logo；
// 旧的可能错配的 Logo 一并移除（详情页没有 Logo 时自动隐藏，不会露出别的游戏标志）。
async function ensurePrhArtwork(gameId, item, src, opts = {}) {
  const storeMod = require('./store');
  if (opts.force === false && storeMod.mediaExists(gameId, 'cover')) return false;
  const url = prhCoverUrl(item, src);
  if (!url) return false;
  try {
    const buf = await fetchImageBuffer(url, 15000, 6 * 1024 * 1024);
    saveMediaBuffer(gameId, 'cover', buf);
    saveMediaBuffer(gameId, 'background', buf);
    saveMediaBuffer(gameId, 'icon', buf);
    removeMediaTypeFiles(gameId, 'logo');
    return true;
  } catch (e) { return false; }
}

// ---- libretro-thumbnails 实机截图兜底（IGDB 没给截图或匹配到无截图条目时使用）
function lrNormTitle(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`]/g, '')
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, ' ')
    .trim().replace(/\s+/g, ' ');
}
function lrTokenKey(norm) {
  return norm.split(' ').filter(Boolean).sort().join(' ');
}

async function lrSnapList(system) {
  if (LR_MEM.has(system)) return LR_MEM.get(system);
  const key = crypto.createHash('sha1').update(system).digest('hex').slice(0, 12);
  const file = path.join(dirs().pages, 'libretro-' + key + '.json');
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < LR_TTL) {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (d && Array.isArray(d.names) && d.names.length) { LR_MEM.set(system, d.names); return d.names; }
    }
  } catch (e) { /* 重新抓取列表 */ }
  const url = LIBRETRO_HOST + '/' + encodeURIComponent(system) + '/Named_Snaps/';
  const html = await fetchText(url, 30000);
  const names = [];
  const seen = new Set();
  const re = /href="([^"]+\.png)"/gi;
  let m;
  while ((m = re.exec(html))) {
    let n = m[1];
    try { n = decodeURIComponent(n); } catch (e) { /* 保留原文 */ }
    n = n.replace(/^.*\//, '');
    if (!n || seen.has(n)) continue;
    seen.add(n); names.push(n);
  }
  if (!names.length) throw new Error('截图目录为空');
  try {
    const tmp = file + '.part';
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), names }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { /* 缓存写失败不影响使用 */ }
  LR_MEM.set(system, names);
  return names;
}

// 按官方英文标题匹配 libretro 文件（忽略地区/语言括号，优先干净版本与常见区）
function lrPickSnap(names, title) {
  const tn = lrNormTitle(title);
  if (!tn) return '';
  const tk = lrTokenKey(tn);
  let best = '', bestScore = -1e9;
  for (const full of names) {
    const noExt = full.replace(/\.png$/i, '');
    let base = noExt, tags = '';
    const cut = noExt.search(/\s[(\[]/);
    if (cut > 0) { base = noExt.slice(0, cut); tags = noExt.slice(cut); }
    const bn = lrNormTitle(base);
    if (!bn) continue;
    if (bn !== tn && lrTokenKey(bn) !== tk) continue;
    let score = 100;
    if (tags) {
      if (/\[(h\d*|p\d*|b\d*|t\d*|tr|i|f|x)[^\]]*\]/i.test(tags)) score -= 50;
      if (/\((Hack|Pirate|Bootleg|Proto|Prototype|Beta|Demo|Sample|Translation|Unl|Aftermarket|Test|Program|Alt|Virtual Console|Switch Online|e-Reader|Classic|Promo|Kiosk|Unlicensed|Collection|Anniversary)/i.test(tags)) score -= 40;
      if (/\[/.test(tags)) score -= 20;
    }
    if (/\((USA|World)\)/i.test(tags) || /\(USA, Europe\)|\(Europe, USA\)/i.test(tags)) score += 20;
    else if (/\(Japan, USA\)|\(USA, Japan\)/i.test(tags)) score += 18;
    else if (/\(Europe\)/i.test(tags)) score += 8;
    else if (/\(Japan\)/i.test(tags)) score += 6;
    else if (/\(Asia/i.test(tags)) score -= 5;
    else if (/\(Rev /i.test(tags)) score += 2;
    if (/\(Rev [A-Z0-9]+\)/i.test(tags)) score -= 2;
    // 只有地区/版本标记的干净 dump 最优先
    const clean = tags.replace(/\((USA|Europe|Japan|World|Asia|Korea|China|France|Germany|Spain|Italy|Brazil|Australia|Canada|En|Ja|Fr|De|Es|It|Pt|Ru|Zh|Ko|Rev [A-Za-z0-9]+|v[\d.]+)[^)]*\)/gi, '').replace(/\[[^\]]*\]/g, '').trim();
    if (!clean) score += 5;
    if (score > bestScore) { bestScore = score; best = full; }
  }
  return best;
}

// 尝试给游戏写入一张 libretro 实机截图（shot1）；成功返回 true
async function savePrhSnap(gameId, item, lang) {
  try {
    const sys = LR_SYSTEMS[String(item.console || '').trim()] || LR_SYSTEMS[String(item.platform || '').trim()] || '';
    if (!sys) return false;
    const names = await lrSnapList(sys);
    const title = String((item.titles && item.titles.en) || item.title || '').trim();
    const pick = lrPickSnap(names, title);
    if (!pick) return false;
    const url = LIBRETRO_HOST + '/' + encodeURIComponent(sys) + '/Named_Snaps/' + encodeURIComponent(pick);
    const buf = await fetchImageBuffer(url, 20000, 6 * 1024 * 1024);
    saveMediaBuffer(gameId, 'shot1', buf);
    return true;
  } catch (e) { return false; }
}

function prhLocalizedMeta(item, lang) {
  const opts = retroMediaOpts(item, lang);
  return opts.localized || null;
}

function arraysEqual(a, b) {
  const x = Array.isArray(a) ? a : [], y = Array.isArray(b) ? b : [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

// 下载/修复完成后的统一收尾：官网中文资料覆盖、官方封面、截图兜底、写回标记。
// 返回各步骤是否真的改动了内容，供任务状态/界面刷新使用。
async function finalizePrhLibraryGame(gameId, item, src, lang, opts = {}) {
  const storeMod = require('./store');
  const before = storeMod.getGames();
  const g0 = before.find(x => x.id === gameId);
  if (!g0) return { changed: false };
  const coverOk = await ensurePrhArtwork(gameId, item, src, { force: opts.forceCover !== false });
  let snapOk = false;
  const hasShot = !!storeMod.mediaPath(gameId, 'shot1');
  if (!hasShot) snapOk = await savePrhSnap(gameId, item, lang);

  const games = storeMod.getGames();
  const g = games.find(x => x.id === gameId);
  if (!g) return { changed: false };
  let changed = false, descChanged = false, factsChanged = false, shotsChanged = false;
  const meta = prhLocalizedMeta(item, lang);
  if (meta) {
    if (g.descriptionZh !== meta.description) { g.descriptionZh = meta.description; changed = true; descChanged = true; }
    if (g.descriptionSource !== meta.descriptionSource) { g.descriptionSource = meta.descriptionSource; changed = true; descChanged = true; }
    const setArr = (field, next) => {
      if (!next || !next.length) return;
      if (!arraysEqual(g[field], next)) { g[field] = next.slice(); changed = true; factsChanged = true; }
    };
    setArr('developers', meta.developers);
    setArr('publishers', meta.publishers);
    setArr('genres', meta.genres);
    setArr('modes', meta.modes);
    if (meta.releaseDate && g.releaseDate !== meta.releaseDate) { g.releaseDate = meta.releaseDate; changed = true; factsChanged = true; }
  }
  const curShots = Number(g.shots) || 0;
  let nextShots = curShots;
  if (snapOk) nextShots = Math.max(1, curShots || 1);
  else if (!hasShot && !storeMod.mediaPath(gameId, 'shot1')) nextShots = 0;
  else if (hasShot && curShots <= 0) nextShots = 1;
  if (nextShots !== curShots) { g.shots = nextShots; changed = true; shotsChanged = true; }
  if (coverOk) changed = true;
  if (changed) g.mediaVersion = (g.mediaVersion || 0) + 1;
  // 只有封面已落盘且（中文下）官网详情页确实拿到时才打修复标记；网络失败则留待下次启动重试
  const complete = !!storeMod.mediaPath(gameId, 'cover') && (!opts.requireDetail || !!item.__prhDetailOk);
  if (opts.markRepaired && complete) g.prhRepairV = PRH_REPAIR_V;
  if (changed || (opts.markRepaired && complete)) storeMod.saveGames(games);
  return { changed, descChanged, factsChanged, shotsChanged, coverOk, snapOk, shots: nextShots, name: g.name };
}

// 在库里按 storeSlug / 本地落盘路径定位对应的 PlayRetroHub 索引条目（只匹配确定的条目）
function matchPrhItemForGame(g, items) {
  if (!g || !items || !items.length) return null;
  if (g.storeSlug) {
    const p = String(g.platformId || '');
    const hit = items.find(it => it.slug === g.storeSlug && (!p || it.platform === p)) ||
      items.find(it => it.slug === g.storeSlug);
    if (hit) return hit;
  }
  const exe = String(g.exePath || '').trim();
  if (exe) {
    let full = '';
    try { full = path.resolve(exe).toLowerCase(); } catch (e) { /* ignore */ }
    const bases = [];
    try { bases.push(path.resolve(dirs().downloads).toLowerCase()); } catch (e) { /* ignore */ }
    try { bases.push(path.resolve(paths.legacySub('games')).toLowerCase()); } catch (e) { /* ignore */ }
    if (full && bases.some(b => full.startsWith(b + path.sep))) {
      const p = String(g.platformId || '');
      const pool = p ? items.filter(it => it.platform === p) : items;
      for (const it of pool) {
        try {
          const f = localFile(it);
          if (f && path.resolve(f).toLowerCase() === full) return it;
        } catch (e) { /* ignore */ }
      }
    }
  }
  return null;
}

// 旧版本下载的游戏库里没有封面/截图、简介仍是短句或曾被错误匹配：
// 按当前 PlayRetroHub 索引自动补全（官网中文资料 + 官方封面 + IGDB/libretro 截图），并写 prhRepairV 只做一次。
let REPAIR_PROMISE = null;
async function repairLibrary(settings, onUpdate) {
  if (REPAIR_PROMISE) return REPAIR_PROMISE;
  REPAIR_PROMISE = (async () => {
    const src = sourceOf(settings || {});
    if (!isPlayRetroHub(src) || state.building) return { ok: true, updated: 0, total: 0 };
    const idx = loadIndex();
    if (!idx.items.length || normalize(idx.source) !== normalize(src)) return { ok: true, updated: 0, total: 0 };
    const storeMod = require('./store');
    const lang = media.readLanguage(settings || {});
    const games = storeMod.getGames();
    const todo = [];
    for (const g of games) {
      if (!g || !g.id || g.prhRepairV === PRH_REPAIR_V) continue;
      const item = matchPrhItemForGame(g, idx.items);
      if (item) todo.push({ id: g.id, item });
    }
    let updated = 0;
    for (const t of todo) {
      try {
        const cur = storeMod.getGames().find(x => x.id === t.id);
        if (!cur) continue;
        const zh = media.normalizeLanguage(lang) === 'zh-CN';
        if (zh) { try { await enrichPrhItem(t.item, src, lang); } catch (e) { /* 用索引原有资料 */ } }
        const meta = zh ? prhLocalizedMeta(t.item, lang) : null;
        const curDesc = String(cur.descriptionZh || '').trim();
        const curSrc = String(cur.descriptionSource || '');
        // 旧数据来自 Epic/Steam 等非游戏库来源，说明之前按名称匹配错了游戏，需要清掉旧截图重找
        const suspect = !!(meta && curDesc && curDesc !== meta.description && !/游戏库/.test(curSrc));
        const hasShotFile = !!storeMod.mediaPath(t.id, 'shot1');
        const hasUsableShots = (Number(cur.shots) || 0) > 0 && hasShotFile;
        if (!hasUsableShots || suspect) {
          if (suspect) {
            for (let i = 1; i <= 6; i++) removeMediaTypeFiles(t.id, 'shot' + i);
            for (const type of ['background', 'icon', 'logo']) removeMediaTypeFiles(t.id, type);
          }
          const opts = Object.assign({}, retroMediaOpts(t.item, lang), {
            initialName: cur.name || t.item.title,
            keepName: true,
            // 封面/背景/图标由 finalizePrhLibraryGame 用官网图兜底，这里只让 IGDB 找实机截图
            mediaTypes: []
          });
          try { await fetchAndApplyRetroMedia(cur, settings, lang, null, opts); } catch (e) { /* 资料失败仍做封面/截图兜底 */ }
        }
        const res = await finalizePrhLibraryGame(t.id, t.item, src, lang, { forceCover: true, markRepaired: true, requireDetail: zh });
        if (res.changed) {
          updated++;
          if (typeof onUpdate === 'function') {
            try { onUpdate({ id: t.id, name: res.name, descChanged: res.descChanged, shots: res.shots }); } catch (e) { /* ignore */ }
          }
        }
      } catch (e) { /* 单个游戏失败不影响其余 */ }
    }
    return { ok: true, updated, total: todo.length };
  })().finally(() => { REPAIR_PROMISE = null; });
  return REPAIR_PROMISE;
}

// 游戏库详情页「下载素材」/统一媒体包入口：PlayRetroHub 来源的游戏复用商店同一套资料与兜底
async function retroOptsForGame(game, settings, lang) {
  try {
    const src = sourceOf(settings || {});
    if (!isPlayRetroHub(src) || !game) return null;
    const items = loadIndex().items || [];
    if (!items.length) return null;
    const useLang = lang || media.readLanguage(settings || {});
    let item = null;
    if (game.storeSlug) {
      item = items.find(it => it.slug === game.storeSlug && it.platform === game.platformId) ||
        items.find(it => it.slug === game.storeSlug) || null;
    }
    if (!item && game.name) {
      const byName = await findStoreItemByName(game.name, useLang);
      if (byName) item = byName;
    }
    if (!item) return null;
    try { await enrichPrhItem(item, src, useLang); } catch (e) { /* 用索引资料 */ }
    return retroMediaOpts(item, useLang);
  } catch (e) { return null; }
}

// 媒体包下载完成后（media:bundle）再做一次 PRH 官方封面/截图兜底与资料覆盖
async function afterPrhBundle(game, settings, lang, b) {
  try {
    if (!b || b.error || !game || !game.id) return b;
    const src = sourceOf(settings || {});
    if (!isPlayRetroHub(src)) return b;
    const items = loadIndex().items || [];
    if (!items.length) return b;
    const useLang = lang || media.readLanguage(settings || {});
    let item = null;
    if (game.storeSlug) {
      item = items.find(it => it.slug === game.storeSlug && it.platform === game.platformId) ||
        items.find(it => it.slug === game.storeSlug) || null;
    }
    if (!item && game.name) item = await findStoreItemByName(game.name, useLang);
    if (!item) return b;
    try { await enrichPrhItem(item, src, useLang); } catch (e) { /* 用索引资料 */ }
    const meta = prhLocalizedMeta(item, useLang);
    if (meta) {
      b.description = meta.description;
      b.descriptionSource = meta.descriptionSource;
      b.descOk = true;
      if (meta.developers && meta.developers.length) b.developers = meta.developers.slice();
      if (meta.publishers && meta.publishers.length) b.publishers = meta.publishers.slice();
      if (meta.genres && meta.genres.length) b.genres = meta.genres.slice();
      if (meta.modes && meta.modes.length) b.modes = meta.modes.slice();
      if (meta.releaseDate) b.releaseDate = meta.releaseDate;
    }
    const res = await finalizePrhLibraryGame(game.id, item, src, useLang, { forceCover: true });
    if (res.coverOk) b.okCount = Math.max(1, Number(b.okCount) || 0);
    if (res.snapOk) { b.shots = 1; if (!b.okCount) b.okCount = 1; }
    return b;
  } catch (e) { return b; }
}

// 本地导入：按用户手动输入的游戏名定位怀旧商店索引条目（严格匹配，不猜近似项）
// 匹配范围覆盖商店显示名（含已缓存的中文译名）、英文原名、slug；中文名未命中缓存时译英文再精确比对。
async function findStoreItemByName(name, lang) {
  const q = String(name || '').trim();
  if (!q) return null;
  const norm = s => String(s || '').toLowerCase().replace(/[\s·•:：\-_—！!？?（）()《》【】\[\]'".,，。]/g, '');
  const target = norm(q);
  if (!target) return null;
  const items = loadIndex().items || [];
  if (!items.length) return null;
  byOriginalTitles.clear();
  for (const bucket of Object.values(titleCache())) {
    for (const [orig, tr] of Object.entries(bucket || {})) {
      if (!tr) continue;
      if (!byOriginalTitles.has(orig)) byOriginalTitles.set(orig, new Set());
      byOriginalTitles.get(orig).add(String(tr));
    }
  }
  const titlesOf = it => {
    const out = [it.title, it.titleZh, String(it.slug || '').replace(/[-_]+/g, ' '), displayTitle(it, lang || 'zh-CN')];
    if (Array.isArray(it.aliases)) for (const a of it.aliases) out.push(a);
    if (it.titles && typeof it.titles === 'object') for (const t of Object.values(it.titles)) out.push(t);
    const cached = byOriginalTitles.get(String(it.title || ''));
    if (cached) for (const t of cached) out.push(t);
    return out.filter(Boolean);
  };
  const hit = items.find(it => titlesOf(it).some(t => norm(t) === target));
  if (hit) return hit;
  if (media.textMatchesLanguage(q, 'zh-CN')) {
    const en = await media.translateName(q, 'auto', 'en');
    if (en) {
      const enTarget = norm(en);
      if (enTarget && enTarget !== target) {
        const byEn = items.find(it => [it.title, String(it.slug || '').replace(/[-_]+/g, ' ')]
          .some(t => norm(t) === enTarget));
        if (byEn) return byEn;
      }
    }
  }
  return null;
}

// 兼容旧导出：按输入名找到商店条目后返回中文简介与英文搜索名
async function findChineseLocalized(name, lang) {
  const hit = await findStoreItemByName(name, lang || media.readLanguage());
  if (!hit) return null;
  const opts = retroMediaOpts(hit, lang || media.readLanguage());
  return opts.localized ? { localized: opts.localized, searchName: opts.searchName } : null;
}

// 怀旧游戏商店「下载完毕入库」所用的资料下载与写回逻辑；本地导入的模拟器游戏直接复用本函数
async function fetchAndApplyRetroMedia(game, settings, lang, onStep, opts = {}) {
  const store = require('./store');
  const media = require('./media');
  const step = s => { if (typeof onStep === 'function') onStep(s); };
  const initialName = opts.initialName || String((game && game.name) || '');
  // 素材按 game.id 存盘，因此用同 id 的副本搜索，不影响最终入库对象
  const searchGame = Object.assign({}, game, { name: initialName });
  let b = null;
  let mediaError = '';
  try {
    b = await media.fetchGameBundle(searchGame, settings, lang, step,
      { rename: !opts.localImport && !opts.keepName, localized: opts.localized || null, searchName: opts.searchName || '',
        localImport: !!opts.localImport, kind: opts.kind || '',
        skipIdentity: !!opts.skipIdentity, localizedFromStore: !!opts.localizedFromStore,
        mediaTypes: Array.isArray(opts.mediaTypes) ? opts.mediaTypes : undefined });
  } catch (e) { mediaError = String(e.message || e); }
  if (b && b.error) mediaError = String(b.error);

  // store.getGames() 每次返回新数组，按 id 定位到当前库中的对象再写回，确保落盘
  const games = store.getGames();
  let target = games.find(x => x.id === game.id);
  if (!target) { target = game; games.push(target); }
  let okCount = 0, descOk = false, detailsOk = false;
  if (b && !b.error) {
    okCount = b.okCount || 0;
    descOk = !!b.description;
    detailsOk = !!b.detailsOk;
    if (descOk) {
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
    if (!opts.localImport && !opts.keepName && b.localizedName) target.name = b.localizedName;
  }
  const mediaOk = !mediaError && !!(okCount || descOk || detailsOk);
  if (mediaOk) target.mediaVersion = (target.mediaVersion || 0) + 1;
  store.saveGames(games);
  return {
    okCount, descOk, detailsOk, mediaOk, mediaError,
    name: target.name, englishName: b && b.englishName, triedEnglish: !!(b && b.triedEnglish)
  };
}

async function downloadAndAdd(jobId, item, settings) {
  const job = jobs[jobId];
  const store = require('./store');
  const media = require('./media');
  let finalPath = '';
  try {
    job.phase = 'downloading'; job.got = 0; job.total = 0;
    const src = sourceOf(settings);
    // 本地已有对应游戏文件：跳过下载，直接复用该文件更新资料，避免重复下载。
    const existing = localFile(item);
    if (existing) {
      finalPath = existing;
      job.skipped = true;
    } else {
      // 新版源站列表页不含 ROM 地址：下载前按需解析详情页（1 次请求）并回写索引
      let useItem = item;
      if (!isPlayRetroHub(src) && !rgnHasFiles(item)) {
        job.step = '正在解析源站下载地址…';
        try { const resolved = await ensureRgnDetail(item, src, media.readLanguage(settings)); if (resolved) useItem = resolved; }
        catch (e) { /* 失败时按无文件给出明确提示 */ }
      }
      const dir = downloadDir(item.platform);
      const url = resolveUrl(useItem, src, media.readLanguage(settings));
      if (!url) throw new Error('这个游戏没有可下载的 ROM 文件（可能仅支持网页试玩）');
      if (!hostAllowed(url, src)) throw new Error('下载地址不在源站范围内');
      const ext = path.extname(url) || '.bin';
      const dest = path.join(dir, safeName(item.title) + ext);
      await streamDownload(url, dest, job);
      finalPath = dest;
    }

    job.phase = 'media'; job.step = job.skipped ? '已有文件，正在更新资料' : '加入游戏库';
    const games = store.getGames();
    // 去重按 storeSlug / 落盘路径，不按名称（名称会在下载后被翻译成所选语言而发生变化）
    const dup = games.find(g => (g.storeSlug && g.storeSlug === item.slug) || g.exePath === finalPath);
    let game = dup;
    if (!game) {
      game = {
        id: 'g' + Date.now() + Math.floor(Math.random() * 10000),
        name: item.title, exePath: finalPath, args: '', appId: '', cwd: '',
        platformId: item.platform || 'pc',
        platform: PLATFORM_BY_ID[item.platform] ? PLATFORM_BY_ID[item.platform].name : (item.platform || 'PC'),
        favorite: false, lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
        addedAt: Date.now(), description: '', storeSlug: item.slug,
        storeYear: item.year || ''
      };
      games.push(game);
    }

    const lang = media.readLanguage(settings);

    // PlayRetroHub 的中文资料（长简介/关于此游戏/常见问题）在官网详情页，下载前按需补齐，
    // 后面的 retroMediaOpts 会把它作为简体中文简介直接落库
    if (isPlayRetroHub(src) && siteLangFor(lang) === 'zh') {
      job.step = '正在读取游戏详情与中文资料…';
      try { await enrichPrhItem(item, src, lang); } catch (e) { /* 详情页失败不阻塞下载 */ }
    }

    // 修复旧数据：若库里这条之前被错误匹配到别的游戏（旧简介来自 Epic/Steam 且与官网不符），
    // 先清掉旧截图与错误素材，避免 downloadShots「已存在不覆盖」把错误图片留下来
    if (isPlayRetroHub(src) && dup && media.normalizeLanguage(lang) === 'zh-CN') {
      const meta0 = prhLocalizedMeta(item, lang);
      const curDesc0 = String(game.descriptionZh || '').trim();
      if (meta0 && curDesc0 && curDesc0 !== meta0.description && !/游戏库/.test(String(game.descriptionSource || ''))) {
        for (let i = 1; i <= 6; i++) removeMediaTypeFiles(game.id, 'shot' + i);
        for (const type of ['background', 'icon', 'logo']) removeMediaTypeFiles(game.id, type);
      }
    }

    // 统一资料下载：先用当前游戏名搜索，搜不到才译英文重试；全部资料翻译为所选语言后返回。
    // 素材按 game.id 存盘，因此用同 id 的副本搜索，不影响最终入库对象。
    const initialName = dup ? String(game.name || item.title)
      : (displayTitle(item, lang) || String(item.titleZh || item.title));

    // 与本地导入共用同一套资料参数，保证两条链路下载结果完全一致
    const r = await fetchAndApplyRetroMedia(game, settings, lang, step => { job.step = step; },
      Object.assign(retroMediaOpts(item, lang), { initialName }));
    const okCount = r.okCount, descOk = r.descOk, detailsOk = r.detailsOk;
    const mediaError = r.mediaError, mediaOk = r.mediaOk;
    if (r.triedEnglish) job.englishSearch = r.englishName;

    // PlayRetroHub：官网封面覆盖错误匹配的素材，IGDB 没有截图时用同平台实机截图兜底，并写入官网中文资料
    let finalOkCount = okCount, finalDescOk = descOk, finalOk = mediaOk;
    if (isPlayRetroHub(src)) {
      job.step = '正在整理官网封面与资料…';
      const fin = await finalizePrhLibraryGame(game.id, item, src, lang, { forceCover: true, markRepaired: true });
      if (fin.coverOk || fin.snapOk || fin.changed) finalOk = true;
      if (fin.coverOk || fin.snapOk) finalOkCount = Math.max(1, finalOkCount);
      if (fin.descChanged) finalDescOk = true;
      job.shots = fin.shots;
    }

    // 游戏文件已入库不代表资料成功：无任何素材/简介/详情或取资料异常时标为「资料未下载成功」，
    // 不能算「已完成」，便于用户在详情页重试补资料。
    job.phase = finalOk ? 'done' : 'partial';
    job.gameId = game.id;
    job.name = r.name;
    job.okCount = finalOkCount;
    job.descOk = finalDescOk;
    job.skipped = !!job.skipped;
    job.warn = finalOk
      ? (job.skipped ? '本地已有游戏文件，已跳过下载仅更新资料' : '')
      : (mediaError ? '资料获取失败：' + mediaError.slice(0, 120)
                    : '素材站未找到匹配资料，游戏文件已入库，可在详情页手动补');
    if (!finalOk) { job.error = job.warn; job.step = job.warn; }
  } catch (e) {
    job.phase = 'error';
    job.error = String(e.message || e).slice(0, 200);
  }
}

function startDownload(slug, platform, settings) {
  const item = getItem(slug, platform);
  if (!item) throw new Error('商店里没有这一条');
  // 同一游戏重复下载时只保留最新任务，避免下载管理里累计多条记录
  const key = String(item.slug) + '|' + String(item.platform || '');
  for (const [id, j] of Object.entries(jobs)) {
    if (String(j.slug) + '|' + String(j.platform || '') === key) delete jobs[id];
  }
  const jobId = Math.random().toString(36).slice(2, 10);
  jobs[jobId] = { phase: 'queued', got: 0, total: 0, title: item.title, slug: item.slug, platform: item.platform };
  setImmediate(() => { downloadAndAdd(jobId, item, settings || {}).catch(e => {
    jobs[jobId].phase = 'error'; jobs[jobId].error = String(e.message || e).slice(0, 200);
  }); });
  return { job: jobId };
}

module.exports = {
  PLATFORMS, PLATFORM_BY_ID,
  status, build, categoryCounts, listItems, getItem, detailItem, _enrichPrhItem: enrichPrhItem, removeIndexItem, clearIndex,
  proxyCover, coverPath, startDownload, progress, cancelAll,
  fetchAndApplyRetroMedia, findChineseLocalized, findStoreItemByName, retroMediaOpts,
  repairLibrary, repairPrhCovers, retroOptsForGame, afterPrhBundle,
  resolveUrl, downloadDir, localFile, haveLocal, downloadedItems, resetDirs
};
