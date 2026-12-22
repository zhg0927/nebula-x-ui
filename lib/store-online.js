// 在线游戏商店（移植自 8 位牛 FPK 的 online.py）
// 设计：这是「下载区」而非游戏库——用户在设置里配置源站后抓取 Next.js 在线库索引，
// 以紧凑行（小图标 + 游戏名 + 描述）展示，点击下载后落盘入库并补资料。
// 下载完成后在主进程里：落盘 -> 加入游戏库 -> 自动下载封面/背景/图标/Logo + 中文简介。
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
function resetDirs() { DIRS = null; }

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
  let data = null;
  try { data = JSON.parse(fs.readFileSync(d.index, 'utf8')); } catch (e) { /* ignore */ }
  const source = String((data && data.source) || '').trim();
  const builtAt = Number((data && data.builtAt) || 0);
  const items = Array.isArray(data && data.items) ? data.items : [];
  return { source, builtAt, count: items.length, items,
           pages: (data && data.pages) || 0, warnings: (data && data.warnings) || [] };
}

function saveIndex(data) {
  const d = dirs();
  const tmp = d.index + '.part';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, d.index);
}

// ---------------------------------------------------------------- 抓取工具
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const FETCH_TIMEOUT = 30000;
const MAX_PAGES = 200;
const WORKERS = 6;
const PAGE_GAP = 0.25;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------------------------------------------------------- 游戏名简体中文化
// 建索引时把源站标题（英文或繁体中文）译成简体中文，存到 titleZh；
// 原文 title 仍保留，供下载/素材搜索与去重使用。翻译失败或非简体结果一律保留原文。
let translateQuotaDone = false;
const CJK_RE = /[\u3400-\u9fff]/;

async function translateTitle(text) {
  const q = String(text || '').trim();
  if (!q || translateQuotaDone) return '';
  // 源站是 zh-TW 页面：含汉字时按繁体转简体，否则按英文转简体。
  const pair = encodeURIComponent((CJK_RE.test(q) ? 'zh-TW' : 'en') + '|zh-CN');
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=' + pair;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, { signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (json && json.quotaFinished) { translateQuotaDone = true; return ''; }
    const out = String((json && json.responseData && json.responseData.translatedText) || '').trim();
    if (!out || (json && json.responseStatus && json.responseStatus >= 400)) return '';
    return out === q ? '' : out;
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// 复用旧索引里已译好的名字，只翻译新增/变化的条目；并发受限，避免触发免费接口限流。
async function translateTitles(items, oldItems) {
  const oldMap = new Map();
  for (const it of oldItems || []) {
    if (it && it.slug) oldMap.set(it.slug + '|' + (it.platform || ''), it);
  }
  const todo = [];
  for (const it of items) {
    const prev = oldMap.get(it.slug + '|' + (it.platform || ''));
    if (prev && prev.titleZh) { it.titleZh = prev.titleZh; continue; }
    if (it.titleZh) continue;
    todo.push(it);
  }
  const total = todo.length;
  if (!total) return 0;
  let cursor = 0, done = 0;
  const worker = async () => {
    while (cursor < total && !translateQuotaDone) {
      const it = todo[cursor++];
      const zh = await translateTitle(it.title);
      if (zh) it.titleZh = zh;
      done++;
      state.progress = '翻译游戏名 ' + done + ' / ' + total + '…';
      await sleep(120);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return done;
}

async function fetchText(url, timeout = FETCH_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let last = null;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW,zh;q=0.9',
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
  const idx = loadIndex();
  return {
    source: idx.source, builtAt: idx.builtAt, count: idx.count,
    building: state.building, progress: state.progress, error: state.error,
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
  translateQuotaDone = false;
  // 旧索引里已译好的名字先留着，重建时只补译新增条目
  const oldIndex = loadIndex();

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
    // 先把游戏名统一成简体中文再落索引，页面展示直接读 titleZh。
    state.progress = '翻译游戏名为简体中文…';
    await translateTitles(items, oldIndex.items);
    const warnings = failed.length ? ['有 ' + failed.length + ' 页没抓到'] : [];
    if (translateQuotaDone) warnings.push('翻译接口配额已用完，部分游戏名保留原文');
    saveIndex({ source: base, builtAt: Math.floor(Date.now() / 1000), count: items.length,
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
  const idx = loadIndex();
  const query = String(q || '').trim().toLowerCase();
  const list = idx.items.filter(it => {
    if (UNSUPPORTED.has(String(it.console || '').toLowerCase())) return false;
    if (platform && it.platform !== platform) return false;
    const hay = [it.title, it.titleZh, it.slug].map(x => String(x || '').toLowerCase()).join(' ');
    if (query && !hay.includes(query)) return false;
    return true;
  });
  const displayTitle = it => String(it.titleZh || it.title || '');
  list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || displayTitle(a).localeCompare(displayTitle(b), 'zh-CN'));
  return list;
}

function categoryCounts() {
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
    year: it.year, rating: it.rating, cover: !!it.cover,
    have: haveLocal(it)
  }));
  return { items, total, pages, page: p, pageSize: size };
}

function getItem(slug, platform) {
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

function haveLocal(item) {
  const name = safeName(item.title);
  // 新目录 + 旧下载目录都检查，避免切换目录后旧游戏被误判为未下载
  const dirs = [downloadDir(item.platform), path.join(paths.legacySub('games'),
    safeName(PLATFORM_BY_ID[item.platform] ? PLATFORM_BY_ID[item.platform].name : (item.platform || '其他')))];
  for (const dir of dirs) {
    try {
      if (fs.readdirSync(dir).some(n => n.startsWith(name) && !n.startsWith('.'))) return true;
    } catch (e) { /* ignore */ }
  }
  return false;
}

function sourceOf(settings) {
  const src = String((settings && settings.storeSource) || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(src)) throw new Error('请先在商店里配置源站地址（http/https）');
  return src;
}

function resolveUrl(item, src) {
  const files = item.files || {};
  const order = ['zh', 'zh-TW', 'zh-CN', ...Object.keys(files).filter(k => !['zh', 'zh-TW', 'zh-CN'].includes(k))];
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
    const dir = downloadDir(item.platform);
    const src = sourceOf(settings);
    const url = resolveUrl(item, src);
    if (!url) throw new Error('这条没有可下载的文件');
    if (!hostAllowed(url, src)) throw new Error('下载地址不在源站范围内');
    const ext = path.extname(url) || '.bin';
    const dest = path.join(dir, safeName(item.title) + ext);
    await streamDownload(url, dest, job);
    finalPath = dest;

    job.phase = 'media'; job.step = '加入游戏库';
    const games = store.getGames();
    // 入库起点必须是列表上显示的简体中文名：v0.3.4 起索引里已有 titleZh，
    // 老索引没译过则退回源站标题。源文件落盘名仍用原始 title，避免重复下载。
    const zhName = String(item.titleZh || item.title || '').trim() || String(item.title || '');
    // 去重按 storeSlug / 落盘路径，不按名称（名称会在下载后被翻译成简体中文而发生变化）
    const dup = games.find(g => (g.storeSlug && g.storeSlug === item.slug) || g.exePath === finalPath);
    let game = dup;
    if (!game) {
      game = {
        id: 'g' + Date.now() + Math.floor(Math.random() * 10000),
        name: zhName, exePath: finalPath, args: '', appId: '', cwd: '',
        platformId: item.platform || 'pc',
        platform: PLATFORM_BY_ID[item.platform] ? PLATFORM_BY_ID[item.platform].name : (item.platform || 'PC'),
        favorite: false, lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
        addedAt: Date.now(), description: '', storeSlug: item.slug,
        storeYear: item.year || ''
      };
      games.push(game);
    }

    // 1) 下载资料前：把简体中文名译成英文，用英文名搜 IGDB/Steam 命中率更高。
    //    已经是英文（无汉字）时无需再译；素材按 game.id 存盘，用同 id 的副本去搜索。
    job.step = '翻译游戏名为英文';
    let searchName = zhName;
    try {
      if (/[\u3400-\u9fff]/.test(zhName)) {
        const en = await media.translateName(zhName, 'zh-CN', 'en');
        if (en) searchName = en;
      }
    } catch (e) { /* 翻译失败沿用简体中文名 */ }
    const searchGame = Object.assign({}, game, { name: searchName });

    job.step = '下载封面/背景/图标/Logo';
    let okCount = 0;
    try {
      const results = await media.downloadFor(searchGame, settings, 'all', ['cover', 'background', 'icon', 'logo']);
      if (results && results.ok) for (const r of results.results) if (r.ok) okCount++;
    } catch (e) { /* 素材失败不影响入库 */ }

    job.step = '获取中文简介';
    let descOk = false;
    try {
      const desc = await media.fetchDescription(searchGame);
      if (desc && desc.ok && desc.text) {
        game.descriptionZh = desc.text;
        game.descriptionSource = desc.source || '';
        descOk = true;
      }
    } catch (e) { /* 简介失败不影响入库 */ }

    // 2) 下载资料后：把英文名译回简体中文，填入显示名称。翻译失败则保留列表上的简体中文名。
    job.step = '翻译游戏名为简体中文';
    game.name = zhName;
    try {
      const zh = await media.translateName(searchName, 'en', 'zh-CN');
      if (zh) game.name = zh;
    } catch (e) { /* 保留简体中文名 */ }

    if (okCount || descOk) game.mediaVersion = (game.mediaVersion || 0) + 1;
    store.saveGames(games);
    job.phase = 'done';
    job.gameId = game.id;
    job.name = game.name;
    job.okCount = okCount;
    job.descOk = descOk;
    job.warn = okCount === 0 && !descOk ? '素材站未找到匹配资料，可在详情页手动补' : '';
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
  resolveUrl, downloadDir, haveLocal, resetDirs
};
