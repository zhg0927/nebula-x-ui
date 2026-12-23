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
let DIRS = null;
function dirs() {
  if (DIRS) return DIRS;
  const root = paths.userDataDir();
  DIRS = {
    root,
    index: path.join(root, 'store-index.json'),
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
  const result = { source, builtAt, count: items.length, items,
                   lang: (data && data.lang) || '',
                   pages: (data && data.pages) || 0, failedPages: (data && data.failedPages) || [],
                   warnings: (data && data.warnings) || [] };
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
const FETCH_TIMEOUT = 30000;
const MAX_PAGES = 200;
const WORKERS = 6;
const PAGE_GAP = 0.25;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------------------------------------------------------- 游戏名按所选语言本地化
// 建索引时把源站标题译成设置中所选语言，存到 titleZh；
// 原文 title 仍保留，供下载/落盘文件名/素材搜索与去重使用。翻译失败保留原文。
// 仅当旧索引语言与目标语言一致时复用旧译文，否则整批重新本地化。
async function translateTitles(items, oldIndex, lang) {
  const target = media.normalizeLanguage(lang);
  const label = media.languageLabel(target);
  const oldMap = new Map();
  if (oldIndex && oldIndex.lang === target) {
    for (const it of oldIndex.items || []) {
      if (it && it.slug) oldMap.set(it.slug + '|' + (it.platform || ''), it);
    }
  }
  const todo = [];
  for (const it of items) {
    const prev = oldMap.get(it.slug + '|' + (it.platform || ''));
    // 标题没变且旧索引已有译文则直接复用；标题变了需要重译
    if (prev && prev.title === it.title && prev.titleZh) { it.titleZh = prev.titleZh; continue; }
    if (media.textMatchesLanguage(it.title, target)) { it.titleZh = it.title; continue; }
    todo.push(it);
  }
  const total = todo.length;
  if (!total) return { total: 0, done: 0, failed: 0 };
  // 批量翻译：一次请求译多条，请求数降到原来的 1/BATCH；批次间并发 4。
  // 译文行数与输入不一致时该批逐条兜底，保证不会被错位写坏。
  const BATCH = 25;
  const batches = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  let cursor = 0, done = 0, failed = 0;
  const apply = (it, zh) => {
    if (zh && zh !== it.title) it.titleZh = zh; else failed++;
    done++;
    state.progress = '翻译游戏名为' + label + ' ' + done + ' / ' + total + '…';
  };
  const worker = async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      let out = null;
      try { out = await media.translateNames(batch.map(it => it.title), target); } catch (e) { /* 走逐条兜底 */ }
      if (out && out.length === batch.length) {
        batch.forEach((it, i) => apply(it, out[i]));
      } else {
        // 批量失败或行数不符：逐条翻译，保持与旧版一致的结果
        for (const it of batch) {
          let zh = '';
          try { zh = await media.translateName(it.title, 'auto', target); } catch (e) { /* 保留原文 */ }
          apply(it, zh);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return { total, done, failed };
}

// 设置语言改变后，把已有商店索引的标题后台重新本地化，避免商店仍显示旧语言
const LANG_SYNC = { running: false };
function ensureIndexLanguage() {
  const target = media.readLanguage();
  const idx = loadIndex();
  if (!idx.items.length || idx.lang === target || state.building || LANG_SYNC.running) return;
  LANG_SYNC.running = true;
  state.progress = '正在按' + media.languageLabel(target) + '更新商店标题…';
  setImmediate(async () => {
    try {
      const items = idx.items.map(it => Object.assign({}, it, { titleZh: '' }));
      await translateTitles(items, null, target);
      if (state.building) return;
      const cur = loadIndex();
      if (cur.lang === target) return;
      saveIndex({
        source: cur.source, builtAt: cur.builtAt, count: cur.count, lang: target,
        items, pages: cur.pages, failedPages: cur.failedPages, warnings: cur.warnings
      });
      state.progress = '完成：商店标题已切换为' + media.languageLabel(target);
    } catch (e) {
      state.progress = '';
    } finally {
      LANG_SYNC.running = false;
    }
  });
}

async function fetchText(url, timeout = FETCH_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let last = null;
  for (let i = 0; i < 3; i++) {
    try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': media.languageConfig(media.readLanguage()).accept,
                 Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'gzip, deflate' }
    });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      let buf = Buffer.from(await res.arrayBuffer());
      const enc = (res.headers.get('content-encoding') || '').toLowerCase();
      if (enc === 'gzip') { try { buf = zlib.gunzipSync(buf); } catch (e) { /* ignore */ } }
      else if (enc === 'deflate') { try { buf = zlib.inflateRawSync(buf); } catch (e) { /* ignore */ } }
      clearTimeout(timer);
      return buf.toString('utf8');
    } catch (e) {
      last = e;
      if (i < 2) await sleep((2, 5, 10)[i] * 1000);
    }
  }
  clearTimeout(timer);
  throw last;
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
      rating: Number(o.rating || 0),
      cover: o.thumbnail || '',
      files: Object.fromEntries(Object.entries(files).filter(([, v]) => typeof v === 'string' && v))
    });
  }
  return games;
}

// ---------------------------------------------------------------- 建索引
const state = { building: false, progress: '', done: 0, total: 0, error: '', failed: 0 };
function status() {
  ensureIndexLanguage();
  const idx = loadIndex();
  return {
    source: idx.source, builtAt: idx.builtAt, count: idx.count, lang: idx.lang,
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
  // 旧索引里已译好的名字先留着，重建时只补译新增/改名的条目
  const oldIndex = loadIndex();
  const lang = media.readLanguage();

  const d = dirs();
  if (mode === 'full') {
    try { fs.rmSync(d.pages, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.mkdirSync(d.pages, { recursive: true }); } catch (e) { /* ignore */ }
  }
  const cache = readCache();
  const all = new Map();
  const absorb = list => {
    for (const it of list || []) {
      if (!it || !it.slug) continue;
      const key = it.slug + '|' + (it.platform || '');
      if (!all.has(key)) all.set(key, it);
    }
  };
  for (const pg of Object.keys(cache).sort((a, b) => a - b)) absorb(cache[pg]);

  let boundary = null;
  for (const pg of Object.keys(cache)) if (!cache[pg].length && (boundary === null || Number(pg) < boundary)) boundary = Number(pg);
  let page = 1;
  let okPages = 0;
  const failed = [];
  let workers = WORKERS;

  try {
    while (page <= MAX_PAGES && (boundary === null || page < boundary)) {
      if (cache[page]) { page++; continue; }
      const pages = [];
      for (let p = page; p <= Math.min(page + workers * 3, MAX_PAGES) && (boundary === null || p < boundary); p++) {
        if (!cache[p]) pages.push(p);
      }
      if (!pages.length) { page++; continue; }
      page = pages[pages.length - 1] + 1;
      state.progress = '正在抓第 ' + pages[0] + '–' + pages[pages.length - 1] + ' 页…';

      // 小并发抓一页：复用 fetchText，按页串行波次推进
      let idx = 0;
      const wave = [];
      while (idx < pages.length) {
        const batch = pages.slice(idx, idx + workers);
        idx += workers;
        const results = await Promise.all(batch.map(async pg => {
          await sleep(Math.random() * PAGE_GAP * 1000);
          try { return { pg, items: parsePage(await fetchText(base + '/zh-TW/games?page=' + pg)), err: '' }; }
          catch (e) { return { pg, items: null, err: String(e.message || e).slice(0, 100) }; }
        }));
        for (const r of results) {
          if (r.err) { failed.push(r.pg); continue; }
          cache[r.pg] = r.items || [];
          writeCache(r.pg, cache[r.pg]);
          if (!r.items || !r.items.length) {
            if (boundary === null || r.pg < boundary) boundary = r.pg;
            continue;
          }
          okPages++;
          absorb(r.items);
          state.done = r.pg;
          state.total = all.size;
          state.progress = '已抓 ' + r.pg + ' 页 / ' + all.size + ' 款';
        }
      }
      if (failed.length > 12 && workers > 1) workers = Math.max(1, Math.floor(workers / 2));
    }

    // 补抓失败页（串行、慢一点）
    if (failed.length) {
      state.progress = '补抓失败的 ' + failed.length + ' 页…';
      const still = [];
      for (const pg of failed) {
        await sleep(1800);
        try {
          const items = parsePage(await fetchText(base + '/zh-TW/games?page=' + pg));
          cache[pg] = items || []; writeCache(pg, cache[pg]);
          if (items && items.length) { okPages++; absorb(items); }
        } catch (e) { still.push(pg); }
      }
      failed.length = 0; failed.push(...still);
    }

    const items = [...all.values()];
    if (!items.length) {
      state.error = '一页都没抓下来，请检查源站地址和网络';
      state.progress = '失败：' + state.error;
      return status();
    }
    // 先把游戏名统一成设置中所选语言再落索引，页面展示直接读 titleZh
    state.progress = '翻译游戏名为' + media.languageLabel(lang) + '…';
    const tr = await translateTitles(items, oldIndex, lang);
    const warnings = failed.length ? ['有 ' + failed.length + ' 页没抓到'] : [];
    if (tr.failed) warnings.push('有 ' + tr.failed + ' 个游戏名翻译失败，已保留原文');
    saveIndex({ source: base, builtAt: Math.floor(Date.now() / 1000), count: items.length, lang,
                items, pages: okPages, failedPages: failed, warnings });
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

// ---------------------------------------------------------------- 查询
function normalize(u) { return String(u || '').trim().replace(/\/+$/, '').toLowerCase(); }

function filtered(platform, q) {
  ensureIndexLanguage();
  // 同一 (语言,平台,关键词) 的过滤+排序结果缓存复用；索引写入或语言变化时清空。
  const query = String(q || '').trim().toLowerCase();
  const lang = media.readLanguage();
  const key = lang + '\u0000' + (platform || '') + '\u0000' + query;
  const hit = FILTER_CACHE.get(key);
  if (hit) return hit;
  const idx = loadIndex();
  const list = idx.items.filter(it => {
    if (UNSUPPORTED.has(String(it.console || '').toLowerCase())) return false;
    if (platform && it.platform !== platform) return false;
    const hay = [it.title, it.titleZh, it.slug].map(x => String(x || '').toLowerCase()).join(' ');
    if (query && !hay.includes(query)) return false;
    return true;
  });
  const displayTitle = it => String(it.titleZh || it.title || '');
  // Intl.Collator 复用实例，比每次 localeCompare 创建排序器快很多
  const collator = collatorFor(lang);
  list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || collator.compare(displayTitle(a), displayTitle(b)));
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

function listItems(platform, q, page, pageSize) {
  const all = filtered(platform, q);
  const total = all.length;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(1, Math.min(pages, Number(page) || 1));
  const items = all.slice((p - 1) * size, p * size).map(it => ({
    slug: it.slug, title: it.titleZh || it.title, titleOriginal: it.title,
    console: it.console, platform: it.platform,
    year: it.year, rating: it.rating, cover: it.cover || '',
    have: haveLocal(it)
  }));
  return { items, total, pages, page: p, pageSize: size };
}

function getItem(slug, platform) {
  ensureIndexLanguage();
  return loadIndex().items.find(it => it.slug === slug && it.platform === platform) || null;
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

function sourceOf(settings) {
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(src)) throw new Error('请先在商店里配置源站地址（http/https）');
  return src;
}

function resolveUrl(item, src, lang) {
  const files = item.files || {};
  const preferred = {
    'zh-CN': ['zh-CN', 'zh', 'zh-TW'],
    'zh-TW': ['zh-TW', 'zh', 'zh-CN'],
    'en': ['en', 'zh', 'zh-TW', 'zh-CN'],
    'ja': ['ja', 'zh', 'zh-TW', 'zh-CN']
  }[media.normalizeLanguage(lang)] || ['zh', 'zh-TW', 'zh-CN'];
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
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(full, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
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

async function streamDownload(url, dest, job) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15 * 60 * 1000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': UA, Referer: '' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length') || 0);
    const tmp = dest + '.part';
    job.total = total;
    let got = 0;
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (reader) {
      const out = fs.createWriteStream(tmp);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        out.write(Buffer.from(value));
        job.got = got;
      }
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

async function downloadAndAdd(jobId, item, settings) {
  const job = jobs[jobId];
  const store = require('./store');
  const media = require('./media');
  let finalPath = '';
  try {
    job.phase = 'downloading'; job.got = 0; job.total = 0;
    // 本地已有对应游戏文件：跳过下载，直接复用该文件更新资料，避免重复下载。
    const existing = localFile(item);
    if (existing) {
      finalPath = existing;
      job.skipped = true;
    } else {
      const dir = downloadDir(item.platform);
      const src = sourceOf(settings);
      const url = resolveUrl(item, src, media.readLanguage(settings));
      if (!url) throw new Error('这条没有可下载的文件');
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
    const label = media.languageLabel(lang);

    // 1) 下载资料前：把标题译成英文，用英文名搜 IGDB/Steam 命中率更高。
    //    素材按 game.id 存盘，因此用同 id 的副本去搜索，不影响最终入库对象。
    job.step = '翻译游戏名为英文';
    let searchName = item.title;
    if (!media.textMatchesLanguage(item.title, 'en')) {
      try {
        const en = await media.translateName(item.title, 'auto', 'en');
        if (en) searchName = en;
      } catch (e) { /* 翻译失败沿用原标题 */ }
    }
    const searchGame = Object.assign({}, game, { name: searchName });

    job.step = '下载封面/背景/图标/Logo';
    let okCount = 0;
    try {
      const results = await media.downloadFor(searchGame, settings, 'all', ['cover', 'background', 'icon', 'logo']);
      if (results && results.ok) for (const r of results.results) if (r.ok) okCount++;
    } catch (e) { /* 素材失败不影响入库 */ }

    job.step = '获取' + label + '简介';
    let descOk = false;
    try {
      const desc = await media.fetchDescription(searchGame, lang);
      if (desc && desc.ok && desc.text) {
        game.descriptionZh = desc.text;
        game.descriptionSource = desc.source || '';
        descOk = true;
      }
    } catch (e) { /* 简介失败不影响入库 */ }

    job.step = '获取游戏详情资料';
    let detailsOk = false;
    try {
      const info = await media.fetchGameDetails(searchGame, lang);
      if (info && info.ok) {
        if (info.releaseDate) game.releaseDate = info.releaseDate;
        if (info.developers && info.developers.length) game.developers = info.developers;
        if (info.publishers && info.publishers.length) game.publishers = info.publishers;
        if (info.genres && info.genres.length) game.genres = info.genres;
        if (info.modes && info.modes.length) game.modes = info.modes;
        if (info.ageRating) game.ageRating = info.ageRating;
        if (info.rating) { game.rating = info.rating; game.ratingSource = info.ratingSource || ''; }
        if (info.criticScore) game.criticScore = info.criticScore;
        if (info.links && info.links.length) game.links = info.links;
        if (info.shots) game.shots = info.shots;
        detailsOk = true;
      }
    } catch (e) { /* 详情资料失败不影响入库 */ }

    // 2) 下载资料后：把游戏名译为设置中所选语言，填入显示名称。翻译失败则保留原标题。
    job.step = '翻译游戏名为' + label;
    if (lang === 'en') {
      game.name = searchName;
    } else {
      try {
        const localized = await media.translateName(searchName, 'en', lang);
        if (localized) game.name = localized;
      } catch (e) { /* 翻译失败沿用原名称 */ }
    }

    if (okCount || descOk || detailsOk) game.mediaVersion = (game.mediaVersion || 0) + 1;
    store.saveGames(games);
    job.phase = 'done';
    job.gameId = game.id;
    job.name = game.name;
    job.okCount = okCount;
    job.descOk = descOk;
    job.skipped = !!job.skipped;
    job.warn = job.skipped ? '本地已有游戏文件，已跳过下载仅更新资料'
      : (okCount === 0 && !descOk && !detailsOk ? '素材站未找到匹配资料，可在详情页手动补' : '');
  } catch (e) {
    job.phase = 'error';
    job.error = String(e.message || e).slice(0, 200);
  }
}

function startDownload(slug, platform, settings) {
  const item = getItem(slug, platform);
  if (!item) throw new Error('商店里没有这一条');
  const jobId = Math.random().toString(36).slice(2, 10);
  jobs[jobId] = { phase: 'queued', got: 0, total: 0, title: item.title };
  setImmediate(() => { downloadAndAdd(jobId, item, settings || {}).catch(e => {
    jobs[jobId].phase = 'error'; jobs[jobId].error = String(e.message || e).slice(0, 200);
  }); });
  return { job: jobId };
}

module.exports = {
  PLATFORMS, PLATFORM_BY_ID,
  status, build, categoryCounts, listItems, getItem,
  proxyCover, coverPath, startDownload, progress,
  resolveUrl, downloadDir, localFile, haveLocal, resetDirs
};
