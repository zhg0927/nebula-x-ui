const fs = require('fs');
const path = require('path');
const https = require('https');
const store = require('./store');

const STEAM_HOSTS = [
  'https://cdn.akamai.steamstatic.com/steam/apps/',
  'https://cdn.cloudflare.steamstatic.com/steam/apps/'
];

const STEAM_FILES = {
  cover: ['library_600x900_2x.jpg', 'library_600x900.jpg', 'header.jpg'],
  background: ['library_hero.jpg', 'header.jpg'],
  icon: ['capsule_231x87.jpg', 'icon.jpg', 'header.jpg'],
  logo: ['logo.png']
};

const SGDB_ENDPOINT = {
  cover: 'grids',
  background: 'heroes',
  icon: 'icons',
  logo: 'logos'
};

// Playnite 自带的 IGDB 插件并不直接访问 IGDB，而是走 Playnite 的公开后端，
// 凭据由后端持有，因此客户端无需填写 Client ID / Secret。
const PLAYNITE_BACKEND = 'https://api2.playnite.link/api/';

async function fetchBuffer(url, headers = {}, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 512) throw new Error('响应内容过小');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options = {}, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    const res = await fetch(url, Object.assign({}, options, { headers, signal: controller.signal }));
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error('HTTP ' + res.status + (json && json.error ? '：' + json.error : ''));
    if (json && json.error) throw new Error(json.error);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// 同一轮资料下载可能同时需要 IGDB/Steam 数据用于素材、简介与详情，
// 用短期缓存避免对同一个游戏重复发起三次相同查询（406 等错误不缓存）。
const QUERY_CACHE = new Map();
const QUERY_TTL = 10 * 60 * 1000;
function cacheGet(key) {
  const hit = QUERY_CACHE.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > QUERY_TTL) { QUERY_CACHE.delete(key); return undefined; }
  return hit.value;
}
function cacheSet(key, value) {
  if (QUERY_CACHE.size > 300) QUERY_CACHE.clear();
  QUERY_CACHE.set(key, { at: Date.now(), value });
}

async function saveBuffer(id, type, ext, buf) {
  const dest = store.mediaSavePath(id, type, ext);
  fs.writeFileSync(dest, buf);
  return dest;
}

function extFromUrl(url) {
  const clean = url.split('?')[0];
  const ext = path.extname(clean).toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.jpg';
}

async function downloadSteam(game, type) {
  if (!game.appId) return { type, ok: false, error: '未填写 Steam AppID' };
  const files = STEAM_FILES[type] || [];
  for (const host of STEAM_HOSTS) {
    for (const file of files) {
      try {
        const buf = await fetchBuffer(host + game.appId + '/' + file);
        await saveBuffer(game.id, type, extFromUrl(file), buf);
        return { type, ok: true, source: 'Steam', url: host + game.appId + '/' + file };
      } catch (e) {
        // 尝试下一个候选
      }
    }
  }
  return { type, ok: false, error: 'Steam CDN 无可用素材' };
}

async function sgdbRequest(url, key) {
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
  const json = await res.json();
  if (!res.ok || !json.success) throw new Error('SteamGridDB 请求失败: ' + (json.error || res.status));
  return json.data;
}

async function resolveSgdbId(game, key) {
  if (game.sgdbId) return game.sgdbId;
  const term = encodeURIComponent(game.name);
  const list = await sgdbRequest('https://www.steamgriddb.com/api/v2/search/autocomplete/' + term, key);
  if (!list || !list.length) throw new Error('SteamGridDB 未找到匹配游戏');
  return String(list[0].id);
}

async function downloadSgdb(game, settings, type, ctx) {
  if (!settings.steamGridKey) return { type, ok: false, error: '未填写 SteamGridDB API Key' };
  if (ctx && ctx.sgdbError) return { type, ok: false, error: ctx.sgdbError };
  try {
    const gid = (ctx && ctx.sgdbId) || await resolveSgdbId(game, settings.steamGridKey);
    if (ctx) ctx.sgdbId = gid;
    const endpoint = SGDB_ENDPOINT[type];
    let url = 'https://www.steamgriddb.com/api/v2/' + endpoint + '/game/' + gid;
    if (type === 'cover') url += '?dimensions=600x900';
    const list = await sgdbRequest(url, settings.steamGridKey);
    if (!list || !list.length) return { type, ok: false, error: '该来源无素材' };
    const item = list.find(x => x.url) || list[0];
    const buf = await fetchBuffer(item.url);
    await saveBuffer(game.id, type, extFromUrl(item.url), buf);
    return { type, ok: true, source: 'SteamGridDB', sgdbId: gid, url: item.url };
  } catch (e) {
    return { type, ok: false, error: e.message };
  }
}

async function fetchIgdbMetadata(game, ctx) {
  const name = String((game && game.name) || '').trim();
  const key = 'igdb:' + name.toLowerCase();
  if (ctx && ctx.igdb !== undefined) {
    if (ctx.igdbError) throw new Error(ctx.igdbError);
    return ctx.igdb;
  }
  const cached = cacheGet(key);
  if (cached) {
    if (ctx) ctx.igdb = cached;
    return cached;
  }
  const payload = {
    Name: name,
    ReleaseYear: 0,
    LibraryId: '00000000-0000-0000-0000-000000000000',
    GameId: String(game.id || '')
  };
  const searchOnce = () => fetchJson(PLAYNITE_BACKEND + 'igdb/search', {
    method: 'POST',
    body: JSON.stringify({ SearchTerm: name })
  }).then(s => (s && s.data && s.data[0]) || null).catch(() => null);
  const finish = data => {
    if (ctx) { ctx.igdb = data; ctx.igdbError = ''; }
    cacheSet(key, data);
    return data;
  };

  // 中文/日文名在 metadata 接口通常直接失败，与 search 并行发起可省掉一次完整等待
  const nonAscii = /[^\x00-\x7f]/.test(name);
  let meta = null;
  const metaP = fetchJson(PLAYNITE_BACKEND + 'igdb/metadata', {
    method: 'POST', body: JSON.stringify(payload)
  }).then(r => (r && r.data && r.data.id) ? r.data : null).catch(() => null);
  let first = null;
  if (nonAscii) {
    [meta, first] = await Promise.all([metaP, searchOnce()]);
  } else {
    meta = await metaP;
    if (!meta) first = await searchOnce();
  }
  if (meta) return finish(meta);
  if (!first) {
    const err = new Error('IGDB 未找到匹配游戏');
    if (ctx) { ctx.igdb = null; ctx.igdbError = err.message; }
    throw err;
  }
  const full = await fetchJson(PLAYNITE_BACKEND + 'igdb/game/' + first.id, { method: 'GET' });
  if (!full || !full.data) throw new Error('IGDB 元数据请求失败');
  return finish(full.data);
}

function igdbImageUrl(raw, size, png) {
  if (!raw) return null;
  let url = raw.startsWith('//') ? 'https:' + raw : raw;
  url = url.replace(/\/t_[^/]+/, '/t_' + size);
  if (png) url = url.replace(/\.jpe?g(?=\?|$)/i, '.png');
  return url;
}

async function downloadIgdb(game, type, info, ctx) {
  try {
    if (ctx && ctx.igdbError) return { type, ok: false, error: ctx.igdbError };
    const data = info || (ctx && ctx.igdb) || await fetchIgdbMetadata(game, ctx);
    let raw = null;
    let size = '1080p';
    let png = false;

    if (type === 'cover' || type === 'icon') {
      raw = data.cover_expanded && data.cover_expanded.url;
      size = type === 'icon' ? 'thumb_2x' : '1080p';
    } else if (type === 'background') {
      const artworks = data.artworks_expanded || [];
      const shots = data.screenshots_expanded || [];
      raw = (artworks.find(a => a.url) || shots.find(a => a.url) || {}).url;
    } else if (type === 'logo') {
      const artworks = data.artworks_expanded || [];
      const logo = artworks.find(a => a.alpha_channel && (a.artwork_type === 6 || a.artwork_type === 7)) ||
        artworks.find(a => a.alpha_channel);
      raw = logo && logo.url;
      size = 'logo_med';
      png = true;
    }

    const url = igdbImageUrl(raw, size, png);
    if (!url) return { type, ok: false, error: 'IGDB 该游戏无' + type + '素材' };
    const buf = await fetchBuffer(url);
    await saveBuffer(game.id, type, extFromUrl(url), buf);
    game.igdbId = data.id;
    return { type, ok: true, source: 'IGDB', url, igdbId: data.id };
  } catch (e) {
    return { type, ok: false, error: e.message };
  }
}

// 把可能含 HTML 标签的简介清洗成纯文本
function cleanDescription(html) {
  if (!html) return '';
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 按长度切分为多段，尽量在句子/换行处断开（MyMemory 单次上限约 500 字符）
function splitForTranslate(text, maxLen) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (const line of String(text).split('\n')) {
    let sentenceBuf = '';
    const sentences = line.match(/[^.!?。！？]+[.!?。！？]*\s*/g) || [line];
    for (const s of sentences) {
      if ((buf + sentenceBuf + s).length > maxLen) {
        if (sentenceBuf) { buf += sentenceBuf; sentenceBuf = ''; }
        flush();
      }
      if (s.length > maxLen) {
        flush();
        for (let i = 0; i < s.length; i += maxLen) out.push(s.slice(i, i + maxLen).trim());
      } else {
        sentenceBuf += s;
      }
    }
    buf += sentenceBuf + '\n';
    if (buf.length > maxLen) flush();
  }
  flush();
  return out.filter(Boolean);
}

// 免费免 Key 翻译通道池（自动换线，不依赖单一接口，避免某家限流导致整库翻译失败）
// 1) Google 网页公开接口 client=at：质量高、支持全部目标语言，带节流防止 429
// 2) 有道网页公开接口：国内直连、免费不限流，仅支持简体中文/英文
// 3) MyMemory 官方匿名接口：免费、支持全部目标语言，匿名 5000 字符/天
const TRANSLATE_API = 'https://translate.google.com/translate_a/single?client=at&dt=t&sl=auto';
const YOUDAO_API = 'https://dict.youdao.com/jsonapi_s?doctype=json&jsonversion=4';
const MYMEMORY_API = 'https://api.mymemory.translated.net/get';

// 统一语言配置：下载/翻译的所有内容都跟随「设置 → 通用 → 语言」。
// 图片类素材（封面/背景/图标/Logo）与内核、更新文件不含语言，无需转换。
const LANGUAGES = {
  'zh-CN': { code: 'zh-CN', label: '简体中文', translate: 'Simplified Chinese', steam: 'schinese', cc: 'cn', accept: 'zh-CN,zh;q=0.9', collator: 'zh-CN' },
  'en':    { code: 'en',    label: 'English',   translate: 'English',           steam: 'english',  cc: 'us', accept: 'en-US,en;q=0.9',  collator: 'en' },
  'ja':    { code: 'ja',    label: '日本語',     translate: 'Japanese',          steam: 'japanese', cc: 'jp', accept: 'ja-JP,ja;q=0.9',  collator: 'ja' },
  'zh-TW': { code: 'zh-TW', label: '繁體中文',   translate: 'Traditional Chinese', steam: 'tchinese', cc: 'tw', accept: 'zh-TW,zh;q=0.9', collator: 'zh-TW' }
};
const LANG_NAME = Object.fromEntries(Object.entries(LANGUAGES).map(([k, v]) => [k, v.translate]));
LANG_NAME.auto = 'Simplified Chinese'; // 兼容旧调用，仅用于 from='auto'

function normalizeLanguage(lang) {
  return Object.prototype.hasOwnProperty.call(LANGUAGES, lang) ? lang : 'zh-CN';
}
function languageConfig(lang) {
  return LANGUAGES[normalizeLanguage(lang)];
}
function languageLabel(lang) {
  return languageConfig(lang).label;
}
function readLanguage(settings) {
  const s = settings && settings.language ? settings.language : store.getSettings().language;
  return normalizeLanguage(s);
}

// 高频简繁对照字，用于判断中文文本是否已属于目标简/繁体，避免把繁体源站标题当成简体跳过翻译。
const SIMPLE_TRAD_PAIRS = [
  '这這','国國','学學','会會','发發','时時','动動','说說','对對','设設','过過','进進','还還','样樣',
  '长長','门門','问問','间間','题題','体體','实實','产產','电電','画畫','声聲','报報','华華','车車',
  '马馬','鸟鳥','龙龍','云雲','气氣','开開','关關','后後','里裡','表錶','规規','划劃','运運','试試',
  '听聽','读讀','写寫','书書','岁歲','万萬','与與','专專','业業','药藥','丽麗','沪滬','爷爺','们們',
  '个個','为為','从從','众眾','传傳','宝寶','梦夢','园園','图圖','灵靈','镜鏡','战戰','将將','军軍',
  '团團','队隊','竞競','场場','机機','极極','无無','敌敵','险險','谜謎','拟擬','经經','怀懷','旧舊',
  '汉漢','简簡','级級','欧歐','玛瑪','罗羅','兰蘭','卢盧','赛賽','尔爾','达達','奥奧','鲁魯','劳勞',
  '贝貝','维維','纳納','兹茲','历歷','师師','枪槍','东東','风風','飞飛','鱼魚','岛島','龟龜','异異',
  '宫宮','楼樓','阁閣','墙牆','灯燈','钟鐘','节節','庆慶','贺賀','礼禮','价價','钱錢','币幣','银銀',
  '铜銅','铁鐵','钢鋼','钻鑽','钥鑰','锁鎖','链鏈','环環','轮輪','齿齒','轴軸','帅帥','骑騎','猎獵',
  '钓釣','农農','矿礦','陆陸','桥橋','镇鎮','庙廟','馆館','兽獸','装裝','备備','弹彈','护護','卫衛',
  '击擊','坏壞','灭滅','杀殺','剑劍','舰艦','复復','苏蘇','杰傑','烟煙',
  '脏髒','晒曬','尝嚐','偿償','储儲','触觸','宠寵','冲沖','绣繡','锈鏽','迁遷','签簽'
];
const SIMPLE_HINTS = new Set(SIMPLE_TRAD_PAIRS.map(p => p[0]));
const TRAD_HINTS = new Set(SIMPLE_TRAD_PAIRS.map(p => p[1]));

function isHan(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

// 判断文本是否已经属于目标语言，避免重复翻译已符合要求的段落。
function textMatchesLanguage(text, lang) {
  const s = String(text || '').trim();
  if (!s) return false;
  const code = normalizeLanguage(lang);
  const han = isHan(s);
  const kana = /[\u3040-\u30ff]/.test(s);
  if (code === 'ja') return kana;
  if (code === 'en') return /[a-z]{3,}/i.test(s) && !han && !kana;
  if (han && !kana) {
    let simp = 0, trad = 0;
    for (const ch of s) {
      if (SIMPLE_HINTS.has(ch)) simp++;
      if (TRAD_HINTS.has(ch)) trad++;
    }
    if (code === 'zh-TW') return trad >= simp;
    return simp >= trad;
  }
  return false;
}

// 带 TLS 证书兜底的文本请求（加速器/代理做 HTTPS 中间人时 fetch 会因自签证书失败）
function httpsFallback(url, opts, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? require('http') : https;
    const body = opts.body || '';
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
    }, opts.headers || {});
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = mod.request({
      hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search,
      method: opts.method || 'GET', headers, rejectUnauthorized: false
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpsFallback(new URL(res.headers.location, url).toString(), opts, timeout).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode));
        resolve(text);
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function httpText(url, opts = {}, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
    }, opts.headers || {});
    const res = await fetch(url, Object.assign({}, opts, { headers, signal: controller.signal }));
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return text;
  } catch (e) {
    const cause = (e && e.cause && (e.cause.code || e.cause.message)) || '';
    const cert = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|DEPTH_ZERO|CERT_HAS_EXPIRED|ERR_TLS_CERT|ERR_CERT/i.test(cause + ' ' + (e && e.message || ''));
    if (cert) return httpsFallback(url, opts, timeout);
    throw e;
  } finally { clearTimeout(timer); }
}

function parseGoogleResult(raw) {
  let json;
  try { json = JSON.parse(raw); } catch (e) { return ''; }
  const segs = json && Array.isArray(json[0]) ? json[0] : null;
  if (!segs || !segs.length) return '';
  return segs.map(s => (Array.isArray(s) && typeof s[0] === 'string') ? s[0] : '').join('').trim();
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function trimBookTitle(s) {
  const t = String(s || '').trim();
  return t.startsWith('《') && t.endsWith('》') && t.length > 2 ? t.slice(1, -1).trim() : t;
}

// 免费通道节流与冷却：避免单通道被打限流，失败后自动切换到其他免费通道
const TRANSLATE_CHANNELS = {
  google: { cooldownUntil: 0, lastAt: 0, active: 0, gap: 220, maxActive: 2 },
  youdao: { cooldownUntil: 0, lastAt: 0, active: 0, gap: 120, maxActive: 3 },
  mymemory: { cooldownUntil: 0, lastAt: 0, active: 0, gap: 250, maxActive: 2 }
};
const YOUDAO_LANGS = { 'zh-CN': 'zh-CHS', 'en': 'en' };
const MYMEMORY_LANGS = { 'zh-CN': 'zh-CN', 'en': 'en', 'ja': 'ja', 'zh-TW': 'zh-TW' };
const TRANSLATE_CACHE = new Map();

function channelCoolDown(name, ms) {
  const st = TRANSLATE_CHANNELS[name];
  st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + ms);
}

async function throttledTranslate(name, fn) {
  const st = TRANSLATE_CHANNELS[name];
  while (st.active >= st.maxActive || Date.now() - st.lastAt < st.gap) {
    await new Promise(r => setTimeout(r, 80));
  }
  st.active++;
  st.lastAt = Date.now();
  try { return await fn(); }
  finally { st.active--; }
}

async function googleTranslate(text, target) {
  return throttledTranslate('google', async () => {
    const raw = await httpText(TRANSLATE_API + '&tl=' + encodeURIComponent(target), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: 'q=' + encodeURIComponent(text)
    }, 12000);
    const out = parseGoogleResult(raw);
    if (!out) throw new Error('翻译返回为空');
    return out;
  });
}

async function youdaoTranslate(text, target) {
  const to = YOUDAO_LANGS[target];
  if (!to) throw new Error('有道不支持该语言');
  return throttledTranslate('youdao', async () => {
    const raw = await httpText(YOUDAO_API + '&from=auto&to=' + encodeURIComponent(to) + '&q=' + encodeURIComponent(text.slice(0, 480)), {}, 12000);
    let json;
    try { json = JSON.parse(raw); } catch (e) { throw new Error('有道返回异常'); }
    let out = json && json.fanyi && json.fanyi.tran;
    if (!out && json && json.web_trans) {
      const wt = json.web_trans['web-translation'];
      if (Array.isArray(wt) && wt.length && wt[0].trans && wt[0].trans[0]) out = wt[0].trans[0].value;
    }
    if (!out) throw new Error('有道未返回译文');
    return String(out).replace(/<[^>]+>/g, '').trim();
  });
}

async function mymemoryTranslate(text, target) {
  const to = MYMEMORY_LANGS[target];
  if (!to) throw new Error('MyMemory 不支持该语言');
  return throttledTranslate('mymemory', async () => {
    const raw = await httpText(MYMEMORY_API + '?q=' + encodeURIComponent(text.slice(0, 480)) + '&langpair=autodetect|' + encodeURIComponent(to), {}, 12000);
    let json;
    try { json = JSON.parse(raw); } catch (e) { throw new Error('MyMemory 返回异常'); }
    const out = json && json.responseData && json.responseData.translatedText;
    if (!out || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID LANGUAGE/i.test(out)) throw new Error('MyMemory 不可用');
    return decodeEntities(out);
  });
}

// 单条翻译：按可用性与语言支持自动选择免费通道，全部不可用时抛错由调用方兜底。
async function translateLine(q, target) {
  const text = String(q || '').trim();
  if (!text) return '';
  const key = target + '\u0000' + text;
  if (TRANSLATE_CACHE.has(key)) return TRANSLATE_CACHE.get(key);
  const channels = (target === 'zh-CN' || target === 'en')
    ? ['google', 'youdao', 'mymemory']
    : ['google', 'mymemory'];
  const handlers = {
    google: () => googleTranslate(text, target),
    youdao: () => youdaoTranslate(text, target),
    mymemory: () => mymemoryTranslate(text, target)
  };
  let lastErr = null;
  for (const name of channels) {
    if (Date.now() < TRANSLATE_CHANNELS[name].cooldownUntil) continue;
    try {
      const out = trimBookTitle(await handlers[name]());
      if (out) {
        if (TRANSLATE_CACHE.size > 2000) TRANSLATE_CACHE.clear();
        TRANSLATE_CACHE.set(key, out);
        return out;
      }
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || '');
      channelCoolDown(name, /429|too many|limit/i.test(msg) ? 180000 : 15000);
    }
  }
  throw lastErr || new Error('翻译服务暂不可用');
}

// 调用翻译接口，只取译文正文；失败抛错由调用方兜底。
async function translateOnce(q, to) {
  return translateLine(q, normalizeLanguage(to));
}

// 批量翻译短文本（游戏名）：并发逐条翻译，严格保持与输入等长同序；
// 单条失败保留原文，全部失败时抛错由调用方兜底。
async function translateNames(texts, to) {
  const list = (texts || []).map(x => String(x || '').trim());
  if (!list.length || !list.some(Boolean)) return list;
  const target = normalizeLanguage(to);
  const out = new Array(list.length);
  let ok = 0;
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const i = cursor++;
      try {
        const v = await translateLine(list[i], target);
        out[i] = v || list[i];
        if (v) ok++;
      } catch (e) { out[i] = list[i]; }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  if (!ok) throw new Error('翻译服务暂不可用');
  return out;
}

// 多条短文本批量翻译为所选语言：只提交非目标语言项，一次请求译完全部资料字段；
// 批量失败或行数不符时并发逐条兜底，返回 Map（原文 -> 译文）。
async function translateTexts(texts, lang) {
  const list = uniqueStrings(texts);
  const map = new Map(list.map(s => [s, s]));
  const target = normalizeLanguage(lang);
  const todo = list.filter(s => !textMatchesLanguage(s, target));
  if (!todo.length) return map;
  try {
    const out = await translateNames(todo, target);
    if (out.length === todo.length) {
      todo.forEach((s, i) => { if (out[i]) map.set(s, out[i]); });
      return map;
    }
  } catch (e) { /* 走逐条兜底 */ }
  let cursor = 0;
  const worker = async () => {
    while (cursor < todo.length) {
      const s = todo[cursor++];
      let zh = '';
      for (let attempt = 0; attempt < 2 && !zh; attempt++) {
        try { zh = await translateOnce(s, target); } catch (e) { /* 重试一次 */ }
      }
      if (zh) map.set(s, zh);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return map;
}

// 长文本简介翻译：按句分段，并发翻译非目标语言段，失败重试一次，仍失败才保留原文。
async function translateTo(text, lang) {
  if (!text) return '';
  const target = normalizeLanguage(lang);
  const chunks = splitForTranslate(text, 450);
  const parts = await Promise.all(chunks.map(async chunk => {
    if (textMatchesLanguage(chunk, target)) return chunk;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = cleanDescription(await translateOnce(chunk, target));
        if (out) return out;
      } catch (e) { /* 重试一次 */ }
    }
    return chunk;
  }));
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// 兼容旧调用名（默认简体中文）
async function translateToChinese(text) {
  return translateTo(text, 'zh-CN');
}

// 游戏名短文本翻译：失败时返回空串，由调用方用原文兜底，避免翻译问题阻断下载。
async function translateName(text, from, to) {
  const q = String(text || '').trim();
  if (!q) return '';
  try {
    return await translateOnce(q, to) || '';
  } catch (e) {
    return '';
  }
}

// Steam 商店详情（按所选语言请求），供简介与元数据共用
async function fetchSteamAppDetails(appId, lang, ctx) {
  const lc = languageConfig(lang);
  const key = 'steam:' + appId + ':' + lc.code;
  if (ctx && ctx.steam !== undefined) return ctx.steam;
  const cached = cacheGet(key);
  if (cached) { if (ctx) ctx.steam = cached; return cached; }
  const url = 'https://store.steampowered.com/api/appdetails?appids=' + encodeURIComponent(appId) +
    '&l=' + lc.steam + '&cc=' + lc.cc;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const json = await res.json();
    const node = json && json[String(appId)];
    const data = (node && node.success && node.data) ? node.data : null;
    if (data) {
      if (ctx) ctx.steam = data;
      cacheSet(key, data);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// 从已取到的 Steam / IGDB 数据中提取原始简介，不翻译
function extractDescription(game, igdb, steam, lc) {
  if (steam) {
    const raw = cleanDescription(steam.short_description || steam.about_the_game || steam.detailed_description);
    if (raw) return { raw, source: 'Steam 商店', fromSteam: true };
  }
  if (igdb) {
    const raw = cleanDescription(igdb.summary || igdb.description);
    if (raw) return { raw, source: 'IGDB', fromSteam: false };
  }
  return { raw: '', source: '', fromSteam: false };
}

// 预取一轮 Steam / IGDB 原始数据，供素材、简介、详情共用，避免重复请求
async function prefetchSources(game, lc, ctx) {
  const jobs = [];
  jobs.push(fetchIgdbMetadata(game, ctx).then(d => { ctx.igdb = d; }).catch(e => { ctx.igdbError = e.message; }));
  if (game.appId) {
    jobs.push(fetchSteamAppDetails(game.appId, lc, ctx).then(d => { ctx.steam = d; })
      .catch(() => { ctx.steam = ctx.steam || null; }));
  }
  await Promise.all(jobs);
  return ctx;
}

// 获取游戏简介并按所选语言返回：Steam 商店按 l=<语言> 请求，缺失时翻译；否则 IGDB 英文 + 翻译
async function fetchDescription(game, lang) {
  const lc = languageConfig(lang);
  const target = lc.code;
  const ctx = {};
  try {
    await prefetchSources(game, lc, ctx);
    const desc = extractDescription(game, ctx.igdb, ctx.steam, lc);
    if (!desc.raw) return { ok: false, error: '该游戏无简介信息' };
    const text = await translateTo(desc.raw, target);
    if (text) return { ok: true, text, source: desc.source + '（' + lc.label + '）' };
    return { ok: false, error: '简介翻译为' + lc.label + '失败' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 链接标签按界面常用中文显示（链接本身保持原样，不翻译 URL）
function linkLabelFromUrl(url, rawType) {
  const s = String(url || '').toLowerCase();
  const t = String(rawType || '').toLowerCase();
  if (s.includes('steampowered.com') || t === 'steam') return 'Steam 商店';
  if (s.includes('store.epicgames.com') || t === 'epic games') return 'Epic 商店';
  if (s.includes('wikipedia.org') || t === 'wikipedia') return '维基百科';
  if (s.includes('igdb.com') || t === 'igdb') return 'IGDB';
  if (s.includes('youtube.com') || t === 'youtube') return 'YouTube';
  if (s.includes('twitter.com') || s.includes('x.com') || t === 'twitter') return 'Twitter';
  if (s.includes('discord.gg') || t === 'discord') return 'Discord';
  if (t === 'official' || t === 'website') return '官方网站';
  if (t === 'facebook') return 'Facebook';
  if (t === 'instagram') return 'Instagram';
  if (t === 'twitch') return 'Twitch';
  if (t === 'forum') return '论坛';
  if (t === 'news') return '新闻';
  if (t === 'wiki') return 'Wiki';
  if (t === 'manual') return '说明书';
  if (t === 'reddit') return 'Reddit';
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return rawType || '相关链接'; }
}

function uniqueStrings(list) {
  return [...new Set((list || []).map(x => String(x || '').trim()).filter(Boolean))];
}

// 从 Steam / IGDB 原始数据提取 Playnite 风格详情字段（未翻译，不含截图）
function extractFacts(game, igdb, steam, lc) {
  const out = {
    ok: false, found: false, source: '', releaseDate: '', developers: [], publishers: [],
    genres: [], modes: [], ageRating: '', rating: 0, ratingSource: '',
    criticScore: 0, links: [], shots: 0
  };
  if (!igdb && !steam) return out;
  out.found = true;

  // 发行日期（IGDB Unix 秒优先，Steam 文本兜底）
  if (igdb && igdb.first_release_date) {
    const d = new Date(Number(igdb.first_release_date) * 1000);
    if (!isNaN(d.getTime())) out.releaseDate = d.toISOString().slice(0, 10);
  }
  if (!out.releaseDate && steam && steam.release_date && steam.release_date.date) {
    out.releaseDate = String(steam.release_date.date).trim();
  }

  // 开发商 / 发行商：IGDB involved_companies_expanded 优先，Steam 补充
  if (igdb && Array.isArray(igdb.involved_companies_expanded)) {
    for (const c of igdb.involved_companies_expanded) {
      const name = c && c.company_expanded && c.company_expanded.name;
      if (!name) continue;
      if (c.developer) out.developers.push(name);
      if (c.publisher) out.publishers.push(name);
    }
  }
  if (steam) {
    if (!out.developers.length && Array.isArray(steam.developers)) out.developers.push(...steam.developers);
    if (!out.publishers.length && Array.isArray(steam.publishers)) out.publishers.push(...steam.publishers);
  }
  out.developers = uniqueStrings(out.developers);
  out.publishers = uniqueStrings(out.publishers);

  // 类型 / 模式
  if (igdb && Array.isArray(igdb.genres_expanded)) {
    out.genres.push(...igdb.genres_expanded.map(g => g && g.name));
  }
  if (!out.genres.length && steam && Array.isArray(steam.genres)) {
    out.genres.push(...steam.genres.map(g => g && g.description));
  }
  if (igdb && Array.isArray(igdb.game_modes_expanded)) {
    out.modes.push(...igdb.game_modes_expanded.map(m => m && m.name));
  }
  out.genres = uniqueStrings(out.genres);
  out.modes = uniqueStrings(out.modes);

  // 分级（ESRB / PEGI 等）
  if (igdb && Array.isArray(igdb.age_ratings_expanded)) {
    const r = igdb.age_ratings_expanded[0];
    const org = r && r.organization_expanded && r.organization_expanded.name;
    const cat = r && r.rating_category_expanded && r.rating_category_expanded.rating;
    if (org && cat) out.ageRating = org + ' ' + cat;
  }

  // 评分：IGDB 社区评分优先，Steam Metacritic 媒体分补充
  if (igdb) {
    const score = Number(igdb.total_rating || igdb.aggregated_rating || igdb.rating || 0);
    if (score > 0) {
      out.rating = Math.round(score);
      out.ratingSource = 'IGDB 社区评分';
    }
  }
  if (steam && steam.metacritic && Number(steam.metacritic.score) > 0) {
    out.criticScore = Number(steam.metacritic.score);
    if (!out.rating) { out.rating = out.criticScore; out.ratingSource = 'Metacritic 媒体评分'; }
  }

  // 相关链接（官网 / 商店 / Wiki 等）
  const links = [];
  const seenLinks = new Set();
  const addLink = (url, rawType) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u) || seenLinks.has(u)) return;
    seenLinks.add(u);
    links.push({ label: linkLabelFromUrl(u, rawType), url: u });
  };
  if (igdb && Array.isArray(igdb.websites_expanded)) {
    for (const w of igdb.websites_expanded) {
      if (!w || !w.url) continue;
      const type = w.type_expanded && w.type_expanded.type;
      if (w.trusted || /official|steam|wikipedia|wiki|news|forum/i.test(String(type || ''))) {
        addLink(w.url, type);
      }
    }
  }
  if (steam) {
    if (steam.website) addLink(steam.website, 'Official');
    if (game.appId) addLink('https://store.steampowered.com/app/' + encodeURIComponent(game.appId), 'Steam');
  }
  out.links = links.slice(0, 6);

  return out;
}

// 详情中的全部文本字段一次性批量翻译为所选语言（一次请求）
async function translateFacts(facts, target) {
  const map = await translateTexts([
    ...facts.developers, ...facts.publishers, ...facts.genres, ...facts.modes, facts.ageRating
  ], target);
  const rep = arr => arr.map(s => map.get(s) || s);
  facts.developers = rep(facts.developers);
  facts.publishers = rep(facts.publishers);
  facts.genres = rep(facts.genres);
  facts.modes = rep(facts.modes);
  if (facts.ageRating) facts.ageRating = map.get(facts.ageRating) || facts.ageRating;
  return facts;
}

// 截图：并行下载前 3 张并按顺序连续编号为 shot1..3.jpg，已存在则不重复下载
async function downloadShots(game, igdb) {
  const shots = (igdb && Array.isArray(igdb.screenshots_expanded)) ? igdb.screenshots_expanded : [];
  const urls = shots.slice(0, 3).map(s => igdbImageUrl(s && s.url, '720p')).filter(Boolean);
  const bufs = await Promise.all(urls.map(async url => {
    try { return await fetchBuffer(url, {}, 12000); } catch (e) { return null; }
  }));
  let shotCount = 0;
  for (const buf of bufs) {
    if (!buf) continue;
    const type = 'shot' + (shotCount + 1);
    if (!store.mediaExists(game.id, type)) {
      try { await saveBuffer(game.id, type, '.jpg', buf); } catch (e) { continue; }
    }
    shotCount++;
  }
  return shotCount;
}

// 兼容旧调用：获取 Playnite 风格的游戏详情元数据并翻译为所选语言
async function fetchGameDetails(game, lang) {
  const lc = languageConfig(lang);
  const ctx = {};
  try {
    await prefetchSources(game, lc, ctx);
    const facts = extractFacts(game, ctx.igdb, ctx.steam, lc);
    if (!facts.found) return facts;
    const [translated, shotCount] = await Promise.all([
      translateFacts(facts, lc.code),
      downloadShots(game, ctx.igdb)
    ]);
    translated.shots = shotCount;
    translated.ok = true;
    translated.source = [ctx.steam ? 'Steam' : '', ctx.igdb ? 'IGDB' : ''].filter(Boolean).join(' + ');
    return translated;
  } catch (e) {
    return { ok: false, found: false, source: '', releaseDate: '', developers: [], publishers: [],
             genres: [], modes: [], ageRating: '', rating: 0, ratingSource: '',
             criticScore: 0, links: [], shots: 0 };
  }
}

// 按类型并行下载素材，每种类型按来源优先级依次兜底；同一轮共享 IGDB/SGDB 查询，避免重复请求。
async function downloadFor(game, settings, source, types, ctx, onlySource) {
  const targets = types && types.length ? types : ['cover', 'background', 'icon', 'logo'];
  const context = ctx || {};
  const sources = onlySource ? [onlySource] : (source === 'all'
    ? ['steam'].concat(settings && settings.steamGridKey ? ['sgdb'] : []).concat(['igdb'])
    : [source]);

  if (sources.includes('igdb') && context.igdb === undefined && !context.igdbError) {
    try { context.igdb = await fetchIgdbMetadata(game, context); }
    catch (e) { context.igdbError = e.message; }
  }
  if (sources.includes('sgdb') && settings && settings.steamGridKey && !context.sgdbId && !context.sgdbError) {
    try { context.sgdbId = await resolveSgdbId(game, settings.steamGridKey); }
    catch (e) { context.sgdbError = e.message; }
  }

  return Promise.all(targets.map(async type => {
    let last = { type, ok: false, error: '无可用素材' };
    for (const s of sources) {
      let r;
      if (s === 'steam') r = await downloadSteam(game, type);
      else if (s === 'sgdb') r = await downloadSgdb(game, settings, type, context);
      else if (s === 'igdb') r = await downloadIgdb(game, type, context.igdb, context);
      if (r && r.ok) return r;
      last = r || last;
    }
    return last;
  }));
}

// 统一资料下载入口：
// 1) 先用当前游戏名搜索；搜不到才把游戏名译为英文再搜一轮；
// 2) 一轮内素材、简介、详情、截图并行且复用同一次 Steam/IGDB 查询；
// 3) 下载成功后把所有文本资料统一翻译为设置语言后再返回（由调用方保存）。
async function fetchGameBundle(game, settings, lang, onStep, opts = {}) {
  const lc = languageConfig(lang);
  const step = s => { if (typeof onStep === 'function') onStep(s); };
  const initialName = String((game && game.name) || '').trim();
  let searchName = initialName;
  let englishName = initialName;
  let triedEnglish = false;
  let round = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    step('正在搜索「' + searchName + '」的资料…');
    const searchGame = Object.assign({}, game, { name: searchName });
    const ctx = {};
    await prefetchSources(searchGame, lc, ctx);
    const desc = extractDescription(searchGame, ctx.igdb, ctx.steam, lc);
    const facts = extractFacts(searchGame, ctx.igdb, ctx.steam, lc);
    const found = !!(ctx.igdb || ctx.steam) || !!desc.raw;
    if (found) {
      step('正在下载素材与截图…');
      const [mediaResults, shotCount] = await Promise.all([
        downloadFor(searchGame, settings, opts.source || 'all', ['cover', 'background', 'icon', 'logo'], ctx),
        downloadShots(searchGame, ctx.igdb)
      ]);
      round = {
        ctx, desc, facts, shotCount, mediaResults, searchName,
        okCount: mediaResults.filter(r => r && r.ok).length,
        source: [ctx.steam ? 'Steam' : '', ctx.igdb ? 'IGDB' : ''].filter(Boolean).join(' + ')
      };
      break;
    }
    round = { ctx, desc, facts, shotCount: 0, mediaResults: [], okCount: 0, source: '', searchName };
    if (attempt === 0 && initialName && !textMatchesLanguage(initialName, 'en')) {
      step('「' + initialName + '」未找到资料，改用英文名搜索…');
      const en = await translateName(initialName, 'auto', 'en');
      if (en && en.toLowerCase() !== initialName.toLowerCase()) {
        englishName = en;
        searchName = en;
        triedEnglish = true;
        continue;
      }
    }
    break;
  }

  step('正在把资料翻译为' + lc.label + '…');
  const [description, translatedFacts, localizedName] = await Promise.all([
    round.desc.raw ? translateTo(round.desc.raw, lc.code) : Promise.resolve(''),
    translateFacts(round.facts, lc.code),
    opts.rename ? (async () => {
      const name = round.searchName || initialName;
      if (textMatchesLanguage(name, lc.code)) return name;
      return await translateName(name, 'auto', lc.code) || name;
    })() : Promise.resolve('')
  ]);

  return {
    ok: !!(round.okCount || description || translatedFacts.found),
    okCount: round.okCount,
    descOk: !!description,
    detailsOk: !!translatedFacts.found,
    description,
    descriptionSource: description ? round.desc.source + '（' + lc.label + '）' : '',
    releaseDate: translatedFacts.releaseDate,
    developers: translatedFacts.developers,
    publishers: translatedFacts.publishers,
    genres: translatedFacts.genres,
    modes: translatedFacts.modes,
    ageRating: translatedFacts.ageRating,
    rating: translatedFacts.rating,
    ratingSource: translatedFacts.ratingSource,
    criticScore: translatedFacts.criticScore,
    links: translatedFacts.links,
    shots: round.shotCount,
    source: round.source,
    searchName: round.searchName,
    englishName,
    localizedName,
    triedEnglish,
    lang: lc.code
  };
}

module.exports = {
  LANGUAGES, normalizeLanguage, languageConfig, languageLabel, readLanguage, textMatchesLanguage,
  downloadFor, downloadSteam, downloadSgdb, downloadIgdb, fetchIgdbMetadata, fetchSteamAppDetails,
  fetchDescription, fetchGameDetails, fetchGameBundle, translateName, translateNames,
  translateTexts, translateTo, translateToChinese
};
