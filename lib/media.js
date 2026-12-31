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
    const ct = String(res.headers.get('content-type') || '');
    if (ct && !/^image\//i.test(ct)) throw new Error('非图片响应：' + ct);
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

// 优先使用 appdetails 返回的官方图片 URL（含所选语言版本的 header / capsule），
// 全部锚定同一个 appId，绝不跨游戏错配；固定 CDN 文件名仅作为同 appId 内的补充。
async function downloadSteamFromDetails(game, data, type) {
  const id = String((game && game.appId) || '').trim();
  if (!/^\d+$/.test(id) || !data) return { type, ok: false, error: '无 Steam 官方数据' };
  const cdn = STEAM_HOSTS[0] + id + '/';
  const files = STEAM_FILES[type] || [];
  const urls = [];
  const add = u => { const s = String(u || '').trim(); if (s && !urls.includes(s)) urls.push(s); };
  if (type === 'cover') {
    for (const f of files) add(cdn + f);
    add(data.header_image);
  } else if (type === 'background') {
    add(data.background_raw);
    for (const f of files) add(cdn + f);
    add(data.header_image);
  } else if (type === 'icon') {
    add(data.capsule_image);
    add(data.capsule_imagev5);
    for (const f of files) add(cdn + f);
    add(data.header_image);
  } else if (type === 'logo') {
    for (const f of files) add(cdn + f);
  }
  for (const url of urls) {
    try {
      const buf = await fetchBuffer(url);
      await saveBuffer(game.id, type, extFromUrl(url), buf);
      return { type, ok: true, source: 'Steam', url };
    } catch (e) { /* 尝试同一游戏的下一个官方 URL */ }
  }
  return { type, ok: false, error: 'Steam 官方素材不可用' };
}

// 官方截图直接来自同一 appId 的 appdetails.screenshots，不依赖 IGDB 名称匹配
async function downloadSteamShots(game, data) {
  const list = (data && Array.isArray(data.screenshots)) ? data.screenshots : [];
  const urls = list.slice(0, 3).map(s => String((s && (s.path_full || s.path_thumbnail)) || '')).filter(Boolean);
  const bufs = await Promise.all(urls.map(url => fetchBuffer(url, {}, 12000).catch(() => null)));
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
    // SGDB 素材带 language 字段时优先选与所选语言一致的，其次无语言标记的通用素材
    const wantLang = ctx && ctx.lc && ctx.lc.steam;
    const item = (wantLang && list.find(x => x.url && x.language === wantLang))
      || list.find(x => x.url && !x.language)
      || list.find(x => x.url)
      || list[0];
    const buf = await fetchBuffer(item.url);
    await saveBuffer(game.id, type, extFromUrl(item.url), buf);
    return { type, ok: true, source: 'SteamGridDB', sgdbId: gid, url: item.url };
  } catch (e) {
    return { type, ok: false, error: e.message };
  }
}

// 判断 IGDB 候选名与输入名是否确实指向同一款游戏，避免搜索兜底抓取无关第一名
function looksRelatedName(a, b) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '');
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const stop = new Set(['the', 'of', 'and', 'in', 'game', 'games', 'edition', 'remake']);
  const toks = s => new Set(String(s || '').toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/)
    .filter(w => w.length >= 2 && !stop.has(w)));
  const A = toks(a), B = toks(b);
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  if (common >= 2) return true;
  if (common === 1 && Math.min(na.length, nb.length) >= Math.max(na.length, nb.length) * 0.55) return true;
  if (/[\u3400-\u9fff]/.test(na + nb) && Math.min(na.length, nb.length) >= 4 &&
      (nb.includes(na) || na.includes(nb))) return true;
  // 缩写/罗马数字别名：GTA5 ↔ Grand Theft Auto V
  const initials = s => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    .map(w => /^\d+$/.test(w) ? w : w[0]).join('');
  return na.length <= 8 && (nb.startsWith(na) || initials(b).replace(/v$/, '5') === na);
}

// IGDB metadata 接口对模糊输入会返回近似条目，比 search 更需严格守卫：
// 只接受精确同名、短缩写别名，或至少两个显著词共同，避免「不存在的游戏」误配到无关作品
function metadataNameMatches(a, b) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '');
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (/^[\u3400-\u9fff]+$/.test(na)) return false; // 中文名不走 metadata 近似匹配
  if (na.length <= 8 && looksRelatedName(a, b)) return true;
  const stop = new Set(['the', 'of', 'and', 'in', 'on', 'to', 'a', 'an', 'game', 'games', 'edition', 'remake', 'non']);
  const toks = s => new Set(String(s || '').toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/)
    .filter(w => w.length >= 2 && !stop.has(w)));
  const A = toks(a), B = toks(b);
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common >= 2;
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
  // 搜索接口返回按热度排序，直接取 data[0] 容易把同名/近似名匹配到别的游戏；
  // 优先选名称精确一致或互相包含的候选，避免封面与简介错配。
  const normName = v => String(v || '').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '').trim();
  const searchOnce = () => fetchJson(PLAYNITE_BACKEND + 'igdb/search', {
    method: 'POST',
    body: JSON.stringify({ SearchTerm: name })
  }).then(s => {
    const list = (s && Array.isArray(s.data)) ? s.data : [];
    const target = normName(name);
    const related = (a, b) => /[\u3400-\u9fff]/.test(String(a || ''))
      ? looksRelatedName(a, b) : metadataNameMatches(a, b);
    const hit = list.find(x => normName(x.name) === target) ||
      (ctx && ctx.strictMatch ? null : list.find(x => {
        const n = normName(x.name);
        return n && target && (n.includes(target) || target.includes(n)) && related(name, x.name);
      }) || list.find(x => related(name, x.name)));
    return hit || null;
  }).catch(() => null);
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
  }).then(r => {
    const d = (r && r.data && r.data.id) ? r.data : null;
    // metadata 接口会返回近似条目，英文名须与输入严格相关，避免中文库未命中时误配无关游戏
    if (d && !metadataNameMatches(name, d.name)) return null;
    return d;
  }).catch(() => null);
  let first = null;
  if (nonAscii) {
    [meta, first] = await Promise.all([metaP, searchOnce()]);
  } else {
    meta = await metaP;
    if (!meta) first = await searchOnce();
  }
  // 本地导入：英文名必须精确命中 IGDB 条目，不接受 metadata 接口的模糊近似结果
  if (meta && ctx && ctx.strictMatch && !/[\u3400-\u9fff]/.test(name)) {
    const t = normName(name), n = normName(meta.name);
    if (!t || !n || n !== t) meta = null;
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
  'zh-CN': { code: 'zh-CN', label: '简体中文', translate: 'Simplified Chinese', steam: 'schinese', epic: 'zh-CN', cc: 'cn', accept: 'zh-CN,zh;q=0.9', collator: 'zh-CN' },
  'en':    { code: 'en',    label: 'English',   translate: 'English',           steam: 'english',  epic: 'en-US', cc: 'us', accept: 'en-US,en;q=0.9',  collator: 'en' },
  'ja':    { code: 'ja',    label: '日本語',     translate: 'Japanese',          steam: 'japanese', epic: 'ja',    cc: 'jp', accept: 'ja-JP,ja;q=0.9',  collator: 'ja' },
  'zh-TW': { code: 'zh-TW', label: '繁體中文',   translate: 'Traditional Chinese', steam: 'tchinese', epic: 'zh-TW', cc: 'tw', accept: 'zh-TW,zh;q=0.9', collator: 'zh-TW' }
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
  '脏髒','晒曬','尝嚐','偿償','储儲','触觸','宠寵','冲沖','绣繡','锈鏽','迁遷','签簽',
  '斩斬','横橫','游遊','戏戲','断斷','残殘','类類','难難','尽盡','纠糾','态態','魉魎','乱亂','拦攔',
  '挥揮','损損','换換','据據','扩擴','扫掃','扬揚','扰擾','抚撫','抛拋','抢搶','护護',
  '拟擬','挡擋','挣掙','挤擠','拨撥','择擇','挂掛','挚摯','挛攣','拣揀','拥擁','拧擰',
  '话話','语語','词詞','诗詩','义義','艺藝','头頭','点點','应應','当當','办辦','变變',
  '标標','称稱','处處','单單','担擔','档檔','费費','观觀','广廣','归歸','号號','几幾',
  '见見','讲講','觉覺','来來','联聯','两兩','录錄','买買','满滿','盘盤','齐齊','潜潛',
  '浅淺','亲親','轻輕','倾傾','区區','权權','劝勸','热熱','认認','让讓','审審','胜勝',
  '势勢','视視','适適','释釋','数數','双雙','谁誰','顺順','诉訴','坛壇','汤湯','贴貼',
  '厅廳','稳穩','务務','细細','显顯','线線','响響','项項','兴興','须須','选選','压壓',
  '页頁','议議','阴陰','隐隱','营營','优優','邮郵','余餘','驾駕','准準','浊濁',
  '员員','计計','册冊','决決','际際','纪紀','终終','荣榮','誉譽','萨薩','泽澤','娅婭',
  '勋勳','选選','竞競','夺奪','奖獎','归歸','录錄','传傳','记記','忆憶','梦夢','爱愛'
];
const SIMPLE_HINTS = new Set(SIMPLE_TRAD_PAIRS.map(p => p[0]));
const TRAD_HINTS = new Set(SIMPLE_TRAD_PAIRS.map(p => p[1]));
const SIMPLE_TO_TRAD = new Map(SIMPLE_TRAD_PAIRS.map(p => [p[0], p[1]]));
// 翻译通道限流时的本地简转繁兜底，保证繁体中文仍有对应语言简介
function traditionalize(s) {
  return String(s || '').split('').map(ch => SIMPLE_TO_TRAD.get(ch) || ch).join('');
}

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
  for (let round = 0; round < 2; round++) {
    for (const name of channels) {
      const wait = TRANSLATE_CHANNELS[name].cooldownUntil - Date.now();
      if (wait > 0) {
        // 全部通道都在短暂冷却时等一轮再试，避免并发下载中一名游戏失败拖垮后续所有翻译
        if (round === 0 && wait <= 4000) await new Promise(r => setTimeout(r, wait + 30));
        continue;
      }
      try {
        const out = trimBookTitle(await handlers[name]());
        if (out) {
          // 译文必须与目标语言一致：免费通道偶尔因限流/拦截原样返回英文，
          // 这种结果不能缓存、更不能当作中文资料写入游戏库。
          if (target !== 'en' && !textMatchesLanguage(out, target) && !textMatchesLanguage(text, target)) {
            throw new Error('译文未切换到目标语言');
          }
          if (TRANSLATE_CACHE.size > 2000) TRANSLATE_CACHE.clear();
          TRANSLATE_CACHE.set(key, out);
          return out;
        }
      } catch (e) {
        lastErr = e;
        const msg = String((e && e.message) || '');
        channelCoolDown(name, /429|too many|limit/i.test(msg) ? 60000 : 3000);
      }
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
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const out = cleanDescription(await translateOnce(chunk, target));
        // 长段被译成极短且无标点的异常结果不采用，避免污染简介
        if (!out || (chunk.length >= 30 && out.length < 6 && !/[。！？.!?]/.test(out))) continue;
        if (target !== 'en' && !textMatchesLanguage(out, target) && !textMatchesLanguage(chunk, target)) continue;
        return out;
      } catch (e) { /* 换通道重试 */ }
    }
    // 翻译失败时不把英文原文当成中文简介写回；仅极短专有名词保留原文
    return (target !== 'en' && chunk.length >= 12 && !textMatchesLanguage(chunk, target)) ? '' : chunk;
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
  const lc = (lang && typeof lang === 'object' && lang.code) ? lang : languageConfig(lang);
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

// ---------------------------------------------------------------- Bangumi（番组计划）中文游戏库
// 免密钥的中文游戏条目库，覆盖大量主机、掌机、街机与 ACG 游戏。
// 仅在本地没有中文资料时尝试；短超时 + 连续失败熔断，网络不可达时自动回退原 IGDB 流程。
let BANGUMI_FAIL = { count: 0, until: 0 };
const BANGUMI_UA = 'NebulaX-UI/0.6 (https://github.com/zhg0927/nebula-x-ui)';

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[\s·•:：\-_—！!？?（）()《》【】\[\]'".,，。]/g, '');
}
async function bangumiFetchJson(url, opts = {}, timeout = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, Object.assign({ signal: controller.signal,
      headers: { 'User-Agent': BANGUMI_UA, 'Content-Type': 'application/json' } }, opts));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function fetchBangumiChinese(game, lc) {
  if (!lc || lc.code !== 'zh-CN' || Date.now() < BANGUMI_FAIL.until) return null;
  const name = String((game && game.name) || '').trim();
  const target = normTitle(name);
  if (!target) return null;
  const hasHan = /[\u3400-\u9fff]/.test(name);
  const key = 'bangumi:' + name.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || null;
  try {
    const search = await bangumiFetchJson('https://api.bgm.tv/v0/search/subjects?limit=8&offset=0', {
      method: 'POST', body: JSON.stringify({ keyword: name, filter: { type: [4] } })
    });
    const list = (search && Array.isArray(search.data)) ? search.data : [];
    // 必须有简体中文条目名：中文输入按中文名严格匹配，英文输入按原文名严格匹配，避免误配近似作品
    const cand = list.filter(s => s && cnNameUsable(s.name_cn));
    const hit = cand.find(s => normTitle(s.name_cn) === target) ||
      (hasHan
        ? (target.length >= 3 ? cand.find(s => normTitle(s.name_cn).includes(target)) : null)
        : cand.find(s => normTitle(s.name) === target));
    if (!hit) { cacheSet(key, null); BANGUMI_FAIL.count = 0; return null; }
    const detail = await bangumiFetchJson('https://api.bgm.tv/v0/subjects/' + encodeURIComponent(hit.id));
    const summary = String((detail && detail.summary) || '').trim();
    if (!summary || !textMatchesLanguage(summary, 'zh-CN')) { cacheSet(key, null); BANGUMI_FAIL.count = 0; return null; }
    let developers = [];
    if (Array.isArray(detail.infobox)) {
      for (const row of detail.infobox) {
        if (!row || !/^(开发|开发商|developer)$/i.test(String(row.key || ''))) continue;
        const vals = Array.isArray(row.value) ? row.value : [row.value];
        developers = vals.map(v => (v && typeof v === 'object' ? (v.name || v.text) : v))
          .map(x => String(x || '').trim()).filter(Boolean);
        break;
      }
    }
    const imgs = (detail && detail.images) || {};
    const result = {
      description: summary,
      descriptionSource: 'Bangumi 番组计划（简体中文）',
      developers,
      releaseDate: String((detail && detail.date) || '').trim(),
      genres: [],
      cover: String(imgs.large || imgs.common || imgs.medium || ''),
      titleCn: String((detail && detail.name_cn) || hit.name_cn || '').trim(),
      chineseName: String((detail && detail.name_cn) || hit.name_cn || '').trim(),
      originalName: String((detail && detail.name) || hit.name || '').trim()
    };
    cacheSet(key, result);
    BANGUMI_FAIL.count = 0;
    return result;
  } catch (e) {
    BANGUMI_FAIL.count++;
    if (BANGUMI_FAIL.count >= 3) BANGUMI_FAIL.until = Date.now() + 10 * 60 * 1000;
    return null;
  }
}

// ---------------------------------------------------------------- Steam 官方多语言资料库
// 名称、简介、开发商、类型与发行日期全部直接取所选语言对应的 Steam 官方字段，
// 不再用机翻名称替代官方译名；Steam 无该语言本地化时明确回退，不把其他语言当成目标语言。
function descriptionMatchesLang(desc, code) {
  if (!desc) return false;
  if (code === 'zh-TW') {
    // Steam 指定 l=tchinese 时若无繁中本地化会回退英文，若误用简体中文简介也须拦下；
    // 真正繁中简介必有繁体字且繁体字不少于简体字（允许夹杂个别简体字）
    if (!isHan(desc) || /[\u3040-\u30ff]/.test(desc)) return false;
    let simp = 0, trad = 0;
    for (const ch of desc) {
      if (SIMPLE_HINTS.has(ch)) simp++;
      if (TRAD_HINTS.has(ch)) trad++;
    }
    return trad >= 2 && trad >= simp;
  }
  return textMatchesLanguage(desc, code);
}
function nameMatchesLang(s, code) {
  const t = String(s || '').trim();
  if (!t) return false;
  if (code === 'zh-CN') return isHan(t) && !/[\u3040-\u30ff]/.test(t);
  if (code === 'zh-TW') {
    if (!isHan(t) || /[\u3040-\u30ff]/.test(t)) return false;
    let simp = 0, trad = 0;
    for (const ch of t) {
      if (SIMPLE_HINTS.has(ch)) simp++;
      if (TRAD_HINTS.has(ch)) trad++;
    }
    return trad >= 1 && trad >= simp;
  }
  if (code === 'ja') return isHan(t) || /[\u3040-\u30ff]/.test(t);
  return textMatchesLanguage(t, 'en');
}

async function fetchSteamLocalizedById(appId, lc, inputName) {
  const lang = lc || languageConfig('zh-CN');
  const data = await fetchSteamAppDetails(appId, lang);
  // Steam 商店搜索常把 DLC / 原声集排在正文游戏前面，只接受正式游戏本体
  const appType = String((data && data.type) || '').toLowerCase();
  if (appType && appType !== 'game') return null;
  const desc = data && cleanDescription(data.short_description || data.about_the_game || data.detailed_description);
  const officialName = String((data && data.name) || '').trim();
  const target = normTitle(inputName || '');
  const dn = normTitle(officialName);
  // 输入名称必须确实对应同一条目，且官方简介必须是所选语言（Steam 无本地化时回退英文不得误用）。
  // 注意：Steam 大量游戏即便有官方简体中文简介，data.name 仍是英文（如 Hollow Knight / Stardew Valley），
  // 因此不能用名称语种否决已命中的官方语言简介，名称仅用于同一条目校验。
  // 名称校验需兼容「潜水员戴夫 DAVE THE DIVER」这类中英双语官方名：用主体变体匹配，不靠长度差硬卡。
  const nameOk = !target || identityMatchesName(inputName, [officialName], false);
  if (!desc || !descriptionMatchesLang(desc, lang.code) || !nameOk) return null;
  let enHint = textMatchesLanguage(officialName, 'en') ? officialName : '';
  if (!enHint) {
    try {
      const ej = await fetchJson('https://store.steampowered.com/api/appdetails?appids=' +
        encodeURIComponent(appId) + '&l=english&cc=US&filters=basic', {}, 5000);
      const ed = ej && ej[String(appId)] && ej[String(appId)].data;
      enHint = String((ed && ed.name) || '').trim();
    } catch (e) { /* 英文名为可选补充，失败不影响所选语言资料 */ }
  }
  if (!enHint && textMatchesLanguage(officialName, 'en')) enHint = officialName;
  return {
    description: desc,
    descriptionSource: 'Steam 商店（' + lang.label + '）',
    developers: Array.isArray(data.developers) ? data.developers : [],
    publishers: Array.isArray(data.publishers) ? data.publishers : [],
    releaseDate: String((data.release_date && data.release_date.date) || '').trim(),
    genres: (Array.isArray(data.genres) ? data.genres : []).map(x => x && x.description).filter(Boolean),
    appId: String(appId),
    officialName,
    chineseName: lang.code === 'zh-CN' && cnNameUsable(officialName) ? officialName : '',
    enHint
  };
}

// ---------------------------------------------------------------- 唯一身份锚定（避免机翻名搜错游戏）
// IGDB 后端自带中文别名库：中文名可直接映射到官方英文条目，远比免费机翻稳定。
async function igdbLookupByName(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;
  const key = 'igdblookup:' + name.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || null;
  try {
    const json = await fetchJson(PLAYNITE_BACKEND + 'igdb/search', {
      method: 'POST', body: JSON.stringify({ SearchTerm: name })
    }, 8000);
    const list = (json && Array.isArray(json.data)) ? json.data : [];
    const hit = list.find(x => normTitle(x && x.name) === normTitle(name)) || list[0] || null;
    if (hit && hit.id) {
      let steamAppId = '';
      try {
        const full = await fetchJson(PLAYNITE_BACKEND + 'igdb/game/' + encodeURIComponent(hit.id), { method: 'GET' }, 8000);
        const ws = (full && full.data && Array.isArray(full.data.websites_expanded)) ? full.data.websites_expanded : [];
        for (const w of ws) {
          const m = /store\.steampowered\.com\/app\/(\d+)/i.exec(String(w && w.url || ''));
          if (m) { steamAppId = m[1]; break; }
        }
      } catch (e) { /* 官网链接为可选补充 */ }
      const out = { id: String(hit.id), name: String(hit.name || '').trim(), steamAppId };
      cacheSet(key, out);
      return out;
    }
  } catch (e) { /* 网络异常不缓存 */ }
  return null;
}

// 附加内容/续作/版本后缀：候选与输入后缀不一致时视为不同游戏，杜绝「哈迪斯」命中「哈迪斯-计划」
const EXTRA_TITLE = /(artbook|ost|soundtrack|originalscore|dlc|bundle|seasonpass|season pass|content pack|expansion|starter pack|remake|remastered|deluxe|upgrade|电子美术集|電子美術集|原声|原聲|音乐集|音樂集|捆绑|捆綁|内容包|內容包|扩展包|擴展包|季票|豪华|豪華|升级包|升級包|黑夜君临|黑夜君臨|天幕心帷|皇家版|战略版|戰略版|计划|計畫|計劃|計画|资料片|資料片)/i;
// 搜索候选过滤：DLC/原声/捆绑包/内容包等附加商品绝不能顶替游戏本体
const ADDON_TITLE = /(artbook|art book|ost|soundtrack|original score|dlc|bundle|season pass|content pack|expansion|starter pack|原声|原聲|音乐集|音樂集|美术集|美術集|捆绑|捆綁|内容包|內容包|扩展包|擴展包|季票|升级包|升級包|资料片|資料片)/i;
// 官方名常带双语后缀（如「潜水员戴夫 DAVE THE DIVER」），拆出中文段与英文段参与匹配，
// 避免仅因追加英文副标题就判定为不同游戏，导致命中失败后回退机翻错名。
function titleVariants(s) {
  const raw = String(s || '').trim();
  if (!raw) return [];
  const out = [raw];
  if (isHan(raw) && /[A-Za-z]{3,}/.test(raw)) {
    const han = raw.match(/[\u3400-\u9fff\u3040-\u30ff][\u3400-\u9fff\u3040-\u30ff0-9：:·・\-—\s]*/);
    if (han) {
      const hp = han[0].replace(/[\s\-—:：·・]+$/g, '').trim();
      if (hp.length >= 2) out.push(hp);
    }
    const lat = raw.replace(/[\u3400-\u9fff\u3040-\u30ff]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (lat && /[A-Za-z]{3,}/.test(lat)) out.push(lat);
  }
  return [...new Set(out)];
}
function identityKey(s) {
  return normTitle(s).split('').map(ch => SIMPLE_TO_TRAD.get(ch) || ch).join('');
}
function isExtraTitle(...texts) {
  return texts.some(s => EXTRA_TITLE.test(String(s || '')) ||
    EXTRA_TITLE.test(identityKey(String(s || ''))));
}
function identityMatchesName(input, officialNames, allowSuffix) {
  const ins = titleVariants(input).map(v => ({ key: identityKey(v), raw: v })).filter(x => x.key);
  if (!ins.length) return false;
  const outs = (officialNames || []).flatMap(n => titleVariants(n))
    .map(v => ({ key: identityKey(v), raw: v })).filter(x => x.key);
  if (!outs.length) return false;
  for (const iv of ins) {
    if (outs.some(o => o.key === iv.key)) return true;
    const inExtra = isExtraTitle(iv.raw, iv.key);
    for (const ov of outs) {
      // IGDB 别名库直连时可接受官方后来追加副标题（如「太吾绘卷」→「太吾绘卷：天幕心帷」）
      if (allowSuffix && ov.key.startsWith(iv.key) && iv.key.length >= 2) return true;
      // 用原文判断附加内容/版本后缀，避免简繁映射混合（「哈迪斯-计划」）导致过滤漏判
      if (isExtraTitle(ov.raw, ov.key) !== inExtra) continue;
      if (iv.key.length >= 3 && ov.key.length >= 3 && (iv.key.includes(ov.key) || ov.key.includes(iv.key)) &&
          Math.abs(iv.key.length - ov.key.length) <= 2) return true;
    }
  }
  return false;
}
// 清洗官方名里的双语冗余英文后缀（「潜水员戴夫 DAVE THE DIVER」→「潜水员戴夫」）；
// 仅在中文/日文段起头且英文段有空格分隔或足够长时生效，避免误删「席德·梅尔的文明VII」这类罗马数字。
function stripBilingualSuffix(name, input) {
  const raw = String(name || '').trim();
  if (!raw) return raw;
  if (!isHan(raw) || !/[A-Za-z]{3,}/.test(raw)) return raw;
  const m = raw.match(/^([\u3400-\u9fff\u3040-\u30ff][\u3400-\u9fff\u3040-\u30ff0-9：:·・\-—\s]*)/);
  if (!m) return raw;
  const rawHan = m[1];
  const hanPart = rawHan.replace(/[\s\-—:：·・]+$/g, '').trim();
  if (hanPart.length < 2) return raw;
  const tail = raw.slice(rawHan.length).trim();
  const separated = rawHan.length > hanPart.length && tail.length >= 3;
  if (separated || (tail.length >= 4 && /[A-Za-z]/.test(tail))) return hanPart;
  return raw;
}

async function fetchSteamAppDetailsBasic(appId, lang) {
  const lc = languageConfig(lang);
  const key = 'steambasic:' + appId + ':' + lc.code;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || null;
  try {
    const url = 'https://store.steampowered.com/api/appdetails?appids=' + encodeURIComponent(appId) +
      '&l=' + lc.steam + '&cc=' + lc.cc + '&filters=basic';
    const json = await fetchJson(url, {}, 6000);
    const node = json && json[String(appId)];
    const data = (node && node.success && node.data) ? node.data : null;
    if (data) cacheSet(key, data);
    return data;
  } catch (e) { return null; }
}

// ---------------------------------------------------------------- Epic Games 官方资料链路
// Epic 商店网页有 Cloudflare 防护，但启动器公开 GraphQL 无需登录即可按 namespace / keywords 查询
// 官方多语言标题、简介、发行日期、发行商与全套图片（封面/背景/图标/Logo/截图），与平台身份严格绑定。
const EPIC_GRAPHQL = 'https://launcher.store.epicgames.com/graphql';
const EPIC_UA = 'EpicGamesLauncher/16.0.0';
const EPIC_FIELDS = 'id title productSlug namespace offerType description releaseDate seller { name } categories { path } keyImages { type url width height }';
const EPIC_FILES = {
  cover: ['OfferImageTall', 'DieselStoreFrontTall', 'Thumbnail', 'OfferImageWide', 'DieselStoreFrontWide'],
  background: ['OfferImageWide', 'DieselStoreFrontWide', 'OfferImageTall'],
  icon: ['Thumbnail', 'OfferImageTall', 'ProductLogo'],
  logo: ['ProductLogo', 'DieselGameBoxTall', 'OfferImageTall']
};

function epicCleanTitle(s) {
  return String(s || '').trim()
    .replace(/\s*《?(Standard|Deluxe|Ultimate|Complete|Collector'?s)\s*Edition》?\s*$/i, '')
    .replace(/^[《『「"'\s]+|[》』」"'\s]+$/g, '')
    .replace(/^[《『「"'\s]+|[》』」"'\s]+$/g, '')
    .trim();
}
function epicIsBaseGame(e) {
  if (!e || e.offerType !== 'BASE_GAME') return false;
  const cats = (Array.isArray(e.categories) ? e.categories : []).map(c => String(c && c.path || ''));
  return cats.some(c => c === 'games/edition/base' || c === 'games');
}
function epicPickImage(list, types) {
  const arr = (Array.isArray(list) ? list : []).filter(x =>
    x && /^https?:\/\//i.test(String(x.url || '')));
  for (const t of types) {
    const hit = arr.find(x => x.type === t);
    if (hit) return hit.url;
  }
  return '';
}
function epicGallery(list) {
  return (Array.isArray(list) ? list : [])
    .filter(x => x && x.type === 'GalleryImage' && /^https?:\/\//i.test(String(x.url || '')))
    .map(x => x.url);
}
async function epicGraphql(query, variables) {
  const json = await fetchJson(EPIC_GRAPHQL, {
    method: 'POST',
    headers: { 'User-Agent': EPIC_UA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables })
  }, 10000);
  if (json && json.errors && json.errors.length) {
    throw new Error(String(json.errors[0].message || 'Epic 查询失败'));
  }
  const els = json && json.data && json.data.Catalog && json.data.Catalog.searchStore &&
    json.data.Catalog.searchStore.elements;
  return Array.isArray(els) ? els : [];
}
async function epicSearch(keywords, locale, count = 60) {
  const qName = String(keywords || '').trim();
  const key = 'epicsearch:' + locale + ':' + count + ':' + qName.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || [];
  const q = 'query($kw: String, $locale: String, $count: Int) { Catalog { searchStore(' +
    'keywords: $kw, locale: $locale, count: $count) { elements { ' + EPIC_FIELDS + ' } } } }';
  const list = await epicGraphql(q, { kw: qName, locale, count });
  if (list.length) cacheSet(key, list);
  return list;
}
async function epicByNamespace(namespace, locale, count = 80) {
  const ns = String(namespace || '').trim();
  const key = 'epicns:' + ns + ':' + locale + ':' + count;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || [];
  const q = 'query($ns: String, $locale: String, $count: Int) { Catalog { searchStore(' +
    'namespace: $ns, locale: $locale, count: $count) { elements { ' + EPIC_FIELDS + ' } } } }';
  const list = await epicGraphql(q, { ns, locale, count });
  if (list.length) cacheSet(key, list);
  return list;
}
function epicPickBase(list, preferTitle) {
  const bases = list.filter(epicIsBaseGame);
  if (!bases.length) return null;
  const target = preferTitle ? identityKey(epicCleanTitle(preferTitle)) : '';
  if (target) {
    const exact = bases.find(e => identityKey(epicCleanTitle(e.title)) === target);
    if (exact) return exact;
    const near = bases.find(e => identityMatchesName(epicCleanTitle(preferTitle), [epicCleanTitle(e.title)], false));
    if (near) return near;
  }
  return bases.find(e => e.productSlug && !e.productSlug.includes('/')) || bases[0];
}
function isEpicGame(game) {
  const s = [game && game.platform, game && game.platformId, game && game.source, game && game.storeUrl]
    .map(x => String(x || '').toLowerCase()).join(' ');
  return /epic/.test(s) || !!(game && game.epicNamespace);
}

// 官方中文名与英文原名差异较大、免费机翻经常错译的常见 Epic 独占/同步作品；
// 仅作为身份锚定候选，最终名称与简介仍以 Epic 官方对应语言返回为准。
const EPIC_TITLE_ALIASES = {
  '底特律变人': 'Detroit: Become Human',
  '底特律成为人类': 'Detroit: Become Human',
  '地铁离去': 'Metro Exodus',
  '地铁最后的曙光': 'Metro: Last Light',
  '地铁2033': 'Metro 2033',
  '控制': 'Control',
  '艾伦威克2': 'Alan Wake 2',
  '心灵杀手2': 'Alan Wake 2',
  '艾伦威克': 'Alan Wake',
  '心灵杀手': 'Alan Wake',
  '糖豆人': 'Fall Guys',
  '无主之地3': 'Borderlands 3',
  '无主之地4': 'Borderlands 4',
  '堡垒之夜': 'Fortnite',
  '火箭联盟': 'Rocket League',
  '天外世界': 'The Outer Worlds',
  '外圈之境': 'The Outer Worlds',
  '死亡搁浅': 'Death Stranding',
  '霍格沃茨之遗': 'Hogwarts Legacy',
  '星球大战绝地幸存者': 'Star Wars Jedi: Survivor',
  '奇异人生本色': 'Life is Strange: True Colors',
  '迪士尼梦幻星谷': 'Disney Dreamlight Valley',
  '双人成行': 'It Takes Two',
  '黑神话悟空': 'Black Myth: Wukong'
};

// 先锁定 Epic 唯一身份（namespace），再按所选语言取同一条官方记录。
// 候选名优先官方别名表 / IGDB 中文别名库，机翻仅作补充；所有命中必须精确或近似反向校验，
// 禁止「Control」被「CONTROL Resonant」这类后缀不同的作品误配。
async function resolveEpicIdentity(game, lc, opts = {}, steamIdentity = null) {
  const lang = lc || languageConfig('zh-CN');
  const rawName = String((game && game.name) || '').trim();
  const givenNs = String(game && (game.epicNamespace || (isEpicGame(game) ? game.namespace : '')) || '').trim();
  const candidates = [];
  const addC = s => {
    const t = epicCleanTitle(s);
    if (t && !candidates.some(x => identityKey(x) === identityKey(t))) candidates.push(t);
  };
  const alias = EPIC_TITLE_ALIASES[normTitle(rawName)];
  if (alias) addC(alias);
  addC(rawName);
  addC(opts.searchName);
  if (opts.localized) { addC(opts.localized.enHint); addC(opts.localized.officialName); }
  if (steamIdentity) { addC(steamIdentity.enHint); addC(steamIdentity.cnName); }
  if (!textMatchesLanguage(rawName, 'en')) {
    try { const ig = await igdbLookupByName(rawName); if (ig && ig.name) addC(ig.name); }
    catch (e) { /* IGDB 别名可选 */ }
    try { addC(await translateName(rawName, 'auto', 'en')); }
    catch (e) { /* 机翻仅作补充 */ }
  }
  if (givenNs) {
    try {
      const locList = await epicByNamespace(givenNs, lang.epic);
      const enList = await epicByNamespace(givenNs, 'en-US');
      const enBase = epicPickBase(enList, candidates[0]);
      const base = epicPickBase(locList, enBase && enBase.title);
      const names = [epicCleanTitle(base && base.title), epicCleanTitle(enBase && enBase.title)].filter(Boolean);
      if (base && (!candidates.length || candidates.some(c => identityMatchesName(c, names, false)))) {
        return { namespace: givenNs, data: base, enTitle: epicCleanTitle(enBase && enBase.title), enList, locList };
      }
    } catch (e) { /* 给定 namespace 失败时继续按名称搜索 */ }
  }
  if (!candidates.length) return null;
  const cacheKey = 'epicid:' + lang.code + ':' + candidates.map(identityKey).join('|');
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached || null;

  let out = null;
  for (const qName of candidates.slice(0, 5)) {
    for (const loc of [lang.epic, 'en-US', 'zh-CN']) {
      let list = [];
      try { list = await epicSearch(qName, loc); } catch (e) { continue; }
      const scored = [];
      for (const e of list.filter(epicIsBaseGame)) {
        if (!e.namespace) continue;
        let enList = [];
        try { enList = await epicByNamespace(e.namespace, 'en-US'); } catch (err) { continue; }
        const enBase = epicPickBase(enList, qName);
        const names = [epicCleanTitle(e.title), epicCleanTitle(enBase && enBase.title),
          epicCleanTitle(String(e.productSlug || '').replace(/\//g, ' '))].filter(Boolean);
        let score = 0;
        for (const c of candidates) {
          for (const n of names) {
            if (identityKey(c) === identityKey(n)) score = Math.max(score, 3);
            else if (identityMatchesName(c, [n], false)) score = Math.max(score, 2);
          }
        }
        // 同名工具/应用常没有商店 pageSlug，而正规游戏本体有；用 slug 与图片数做同分优先
        const slugKey = String(e.productSlug || '').split('/')[0].replace(/[-_]/g, ' ');
        if (slugKey && candidates.some(c => identityKey(slugKey) === identityKey(c))) score += 2;
        else if (!e.productSlug) score -= 1;
        if (Array.isArray(e.keyImages) && e.keyImages.length >= 12) score += 1;
        if (score > 0) scored.push({ e, enList, enBase, score });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const cand of scored) {
        const e = cand.e, enBase = cand.enBase;
        let locList = list.filter(x => x.namespace === e.namespace);
        if (loc !== lang.epic || !locList.some(epicIsBaseGame)) {
          try { locList = await epicByNamespace(e.namespace, lang.epic); } catch (err) { continue; }
        }
        const picked = epicPickBase(locList, enBase && enBase.title) || epicPickBase(cand.enList, qName);
        if (!picked) continue;
        out = { namespace: e.namespace, data: picked,
                enTitle: epicCleanTitle((enBase || {}).title || picked.title), enList: cand.enList, locList };
        break;
      }
      if (out) break;
    }
    if (out) break;
  }
  if (out) cacheSet(cacheKey, out);
  return out;
}

// 按所选语言整理 Epic 官方简介与名称；无该语言官方本地化时由官方英文/简中翻译，绝不混入 IGDB 机翻。
async function fetchEpicLocalized(identity, lc) {
  const lang = lc || languageConfig('zh-CN');
  const data = identity.data;
  const enBase = epicPickBase(identity.enList || [], identity.enTitle) ||
    epicPickBase(await epicByNamespace(identity.namespace, 'en-US'), identity.enTitle);
  const clean = s => cleanDescription(String(s || ''));
  let desc = clean(data && data.description);
  let descSource = 'Epic 商店（' + lang.label + '）';
  const rawEnglish = clean((enBase && enBase.description) || (data && data.description));
  if (!desc || !descriptionMatchesLang(desc, lang.code)) {
    if (lang.code === 'zh-TW') {
      const cnBase = epicPickBase(await epicByNamespace(identity.namespace, 'zh-CN'), identity.enTitle);
      const cnDesc = clean(cnBase && cnBase.description);
      if (cnDesc && descriptionMatchesLang(cnDesc, 'zh-CN')) {
        const tw = await translateTo(cnDesc, 'zh-TW');
        desc = (tw && descriptionMatchesLang(tw, 'zh-TW')) ? tw : traditionalize(cnDesc);
        descSource = 'Epic 商店（简体中文，译为繁體中文）';
      }
    }
    if (!desc || !descriptionMatchesLang(desc, lang.code)) {
      const tr = rawEnglish ? await translateTo(rawEnglish, lang.code) : '';
      desc = (tr && descriptionMatchesLang(tr, lang.code)) ? tr : '';
      descSource = desc ? 'Epic 商店（官方英文，译为' + lang.label + '）' : '';
    }
  }
  let cnTitle = '';
  if (lang.code !== 'zh-CN') {
    try {
      const cnBase = epicPickBase(await epicByNamespace(identity.namespace, 'zh-CN'), identity.enTitle);
      cnTitle = epicCleanTitle(cnBase && cnBase.title);
    } catch (e) { /* 简中标题为可选补充 */ }
  }
  return {
    description: desc,
    descriptionSource: descSource,
    officialName: epicCleanTitle(data && data.title),
    chineseName: cnTitle,
    enHint: epicCleanTitle((enBase && enBase.title) || identity.enTitle || ''),
    releaseDate: String((data && data.releaseDate) || '').slice(0, 10),
    developers: [],
    publishers: (data && data.seller && data.seller.name) ? [String(data.seller.name).trim()] : [],
    genres: [],
    appId: '',
    epicNamespace: identity.namespace,
    epicData: data,
    epicEnData: enBase
  };
}

async function downloadEpicFromDetails(game, data, type) {
  const url = epicPickImage(data && data.keyImages, EPIC_FILES[type] || EPIC_FILES.cover);
  if (!url) return { type, ok: false, error: 'Epic 官方无可用 ' + type };
  try {
    const buf = await fetchBuffer(url, {}, 15000);
    await saveBuffer(game.id, type, extFromUrl(url), buf);
    return { type, ok: true, source: 'Epic 商店', url };
  } catch (e) {
    return { type, ok: false, error: 'Epic 图片下载失败：' + e.message };
  }
}

async function downloadEpicShots(game, data) {
  const urls = epicGallery(data && data.keyImages).slice(0, 3);
  const bufs = await Promise.all(urls.map(url => fetchBuffer(url, {}, 12000).catch(() => null)));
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

// 先确定游戏唯一身份（Steam appId），再让简介/名称/封面/背景/图标/截图全部来自同一条官方记录。
// 顺序：给定 appId → 原名精确搜索 → IGDB 中文别名 → 机翻译名（仅作最后候选，且必须反向校验）
async function resolveSteamIdentity(game, lc, opts) {
  const lang = lc || languageConfig('zh-CN');
  const rawName = String((game && game.name) || '').trim();
  const givenId = String((game && game.appId) || '').trim();
  let givenIdentity = null;
  if (/^\d+$/.test(givenId)) {
    const data = await fetchSteamAppDetails(givenId, lang);
    if (data && String(data.type || 'game').toLowerCase() === 'game') {
      const [en, cn] = await Promise.all([
        fetchSteamAppDetailsBasic(givenId, 'en'), fetchSteamAppDetailsBasic(givenId, 'zh-CN')
      ]);
      givenIdentity = { appId: givenId, data, enHint: String((en && en.name) || '').trim(),
                        cnName: String((cn && cn.name) || '').trim(), exact: true };
      // 给定 appId 与名称一致时直接采信；不一致时继续按名称解析，避免上游模糊搜索传错 appId
      if (!rawName || identityMatchesName(rawName, [cn && cn.name, en && en.name, data.name], true)) {
        return givenIdentity;
      }
    }
  }
  if (!rawName) return givenIdentity;
  const key = 'identity:' + lang.code + ':' + rawName.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || null;

  const queries = [rawName];
  const addQ = s => {
    const t = String(s || '').trim();
    if (t && !queries.some(q => normTitle(q) === normTitle(t))) queries.push(t);
  };
  let ig = null;
  if (!textMatchesLanguage(rawName, 'en')) {
    ig = await igdbLookupByName(rawName);
    if (ig && ig.name) addQ(ig.name);
  }
  // IGDB 中文别名条目自带 Steam 官方链接，优先按 appId 精确锚定，彻底绕开名称猜测
  if (ig && ig.steamAppId) {
    const data = await fetchSteamAppDetails(ig.steamAppId, lang);
    if (data && String(data.type || 'game').toLowerCase() === 'game') {
      const [en, cn] = await Promise.all([
        fetchSteamAppDetailsBasic(ig.steamAppId, 'en'),
        fetchSteamAppDetailsBasic(ig.steamAppId, 'zh-CN')
      ]);
      const names = [cn && cn.name, en && en.name, ig.name].filter(Boolean);
      if (identityMatchesName(rawName, names, true)) {
        const hit = { appId: ig.steamAppId, data, enHint: String((en && en.name) || ig.name).trim(),
                      cnName: String((cn && cn.name) || '').trim(), exact: true };
        cacheSet(key, hit);
        return hit;
      }
    }
  }
  const queryLocales = [[lang.steam, lang.cc], ['schinese', 'cn'], ['english', 'US']];
  const tried = new Set();
  const isExtra = s => ADDON_TITLE.test(String(s || ''));
  let out = null;
  for (let qi = 0; qi < queries.length && !out; qi++) {
    const q = queries[qi];
    const isEn = textMatchesLanguage(q, 'en');
    for (const [l, cc] of queryLocales) {
      let json;
      try {
        json = await fetchJson('https://store.steampowered.com/api/storesearch/?term=' +
          encodeURIComponent(q) + '&l=' + l + '&cc=' + cc, {}, 6000);
      } catch (e) { continue; }
      const arr = (json && Array.isArray(json.items)) ? json.items : [];
      const target = normTitle(q);
      // 候选按匹配强度排序：全等 > 双语主体变体匹配（潜水员戴夫 DAVE THE DIVER）> 英文近似包含；
      // 附加内容/DLC/原声等若名称不完全相同直接过滤，避免顶替游戏本体。
      const scored = [];
      for (const it of arr) {
        if (!it || it.type !== 'app' || !it.id) continue;
        const n = String(it.name || '');
        if (isExtra(n) && normTitle(n) !== target) continue;
        let rank = 0;
        if (normTitle(n) === target) rank = 4;
        else if (identityMatchesName(q, [n], false)) rank = 3;
        else if (isEn && target.length >= 4) {
          const nk = normTitle(n);
          if (nk.includes(target) && Math.abs(nk.length - target.length) <= 4) rank = 2;
        }
        if (rank) scored.push({ it, rank });
      }
      scored.sort((a, b) => b.rank - a.rank);
      const cands = scored.slice(0, 4).map(x => x.it);
      for (const hit of cands) {
        const id = String(hit.id || '');
        if (!/^\d+$/.test(id) || tried.has(id)) continue;
        tried.add(id);
        const [cn, en] = await Promise.all([
          fetchSteamAppDetailsBasic(id, 'zh-CN'), fetchSteamAppDetailsBasic(id, 'en')
        ]);
        if (cn && cn.type && String(cn.type).toLowerCase() !== 'game') continue;
        const names = [cn && cn.name, en && en.name, hit.name].filter(Boolean);
        if (!identityMatchesName(rawName, names)) continue;
        // 中文输入且官方名均无汉字时，把英文官方名回译中文做二次校验，避免近义错配
        if (isHan(rawName) && !names.some(n => isHan(n))) {
          try {
            const back = await translateName(String((en && en.name) || hit.name || ''), 'en', 'zh-CN');
            if (!back || !identityMatchesName(rawName, [back])) continue;
          } catch (e) { continue; }
        }
        const data = await fetchSteamAppDetails(id, lang);
        if (!data) continue;
        out = { appId: id, data, enHint: String((en && en.name) || (isEn ? q : '')).trim(),
                cnName: String((cn && cn.name) || '').trim(), exact: true };
        break;
      }
      if (out) break;
    }
    if (!out && qi === 0 && !textMatchesLanguage(rawName, 'en') && queries.length === 1) {
      try { addQ(await translateName(rawName, 'auto', 'en')); } catch (e) { /* 机翻可选 */ }
    }
  }
  if (out) cacheSet(key, out);
  return out || givenIdentity;
}

async function fetchSteamLocalized(game, lc) {
  const lang = lc || languageConfig('zh-CN');
  const name = String((game && game.name) || '').trim();
  if (!name) return null;
  const key = 'stloc:' + lang.code + ':' + name.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || null;
  const matchItem = (list, qName, allowLoose) => {
    const arr = (list && Array.isArray(list.items)) ? list.items : [];
    const qTarget = normTitle(qName);
    // 排除原声集/DLC/捆绑包/内容包，避免「太吾绘卷」命中 "Scroll Of Taiwu - OST" 这类附加内容
    const primary = arr.filter(it => it && it.type === 'app' &&
      (!ADDON_TITLE.test(String(it.name || '')) || normTitle(it.name) === qTarget));
    const exact = primary.find(it => normTitle(it.name) === qTarget) ||
      arr.find(it => it && it.type === 'app' && normTitle(it.name) === qTarget);
    if (exact) return exact;
    // 中文/日文名与双语官方名（潜水员戴夫 DAVE THE DIVER）按主体变体匹配，不再直接判失败
    const looseByAlias = primary.find(it => identityMatchesName(qName, [it.name], false));
    if (looseByAlias) return looseByAlias;
    if (allowLoose && qTarget.length >= 3) return primary.find(it => {
      const n = normTitle(it && it.name);
      return n && n.includes(qTarget) && Math.abs(n.length - qTarget.length) <= 6;
    }) || null;
    return null;
  };
  // 中文/日文名先翻成规范英文名再查 Steam（storesearch 对中文词常返回空或限流），
  // 原名称一并保留用于「斩妖行」这类中文商店精确命中
  const queryNames = [name];
  const addQueryName = s => {
    const t = String(s || '').trim();
    if (t && textMatchesLanguage(t, 'en') && !queryNames.some(q => normTitle(q) === normTitle(t))) {
      queryNames.push(t);
    }
  };
  if (!textMatchesLanguage(name, 'en')) {
    // 优先用 IGDB 中文别名库得到规范英文名，机翻仅作补充
    const ig = await igdbLookupByName(name);
    if (ig && ig.name) addQueryName(ig.name);
    try { addQueryName(await translateName(name, 'auto', 'en')); }
    catch (e) { /* 英文别名可选，失败仍用原名查询 */ }
  }
  // 先按所选语言商店搜索，再依次用简中/英文商店反查 appId，覆盖中英日文互查
  const queries = [];
  const seen = new Set();
  for (const [l, cc] of [[lang.steam, lang.cc], ['schinese', 'cn'], ['english', 'US']]) {
    if (seen.has(l)) continue;
    seen.add(l);
    queries.push([l, cc]);
  }
  let out = null;
  for (const qName of queryNames) {
    const qTarget = normTitle(qName);
    for (const [l, cc] of queries) {
      try {
        const json = await fetchJson('https://store.steampowered.com/api/storesearch/?term=' +
          encodeURIComponent(qName) + '&l=' + l + '&cc=' + cc, {}, 6000);
        const hit = matchItem(json, qName, textMatchesLanguage(qName, 'en') || l === 'english');
        if (hit && hit.id) {
          // storesearch 已按输入名精确命中 appId，所选语言的官方名可能与输入名不同语言
          // （如「斩妖行」→ Eastern Exorcist），不再拿官方名与输入名做二次比对
          out = await fetchSteamLocalizedById(hit.id, lang, '');
          if (out) break;
        }
      } catch (e) { /* 单次查询失败继续下一组合，绝不缓存网络异常产生的空结果 */ }
    }
    if (out) break;
  }
  // 只缓存明确命中的官方资料；Steam 偶发限流/超时产生的 null 缓存会毁掉整轮下载
  if (out) cacheSet(key, out);
  return out;
}

// 兼容旧调用：仅返回简体中文官方资料
async function fetchSteamChineseLibrary(game, lc) {
  return await fetchSteamLocalized(game, languageConfig('zh-CN'));
}

async function fetchChineseLibraryForImport(game, lc, kind) {
  const lang = lc || languageConfig('zh-CN');
  if (kind === 'pc') {
    const s = await fetchSteamLocalized(game, lang);
    if (s) return s;
  }
  return lang.code === 'zh-CN' ? await fetchBangumiChinese(game, lang) : null;
}

// PC 商店入库专用：按所选语言取 Steam 官方资料（按 appId/名称 → Bangumi 仅简中），
// 命中直接返回对应语言简介、官方名称与元数据，未命中返回 null 由 fetchGameBundle 回退翻译。
async function fetchPcLocalized(game, lc) {
  const lang = lc || languageConfig('zh-CN');
  // Epic 平台游戏优先锁定 Epic 官方身份，避免被同名 Steam 条目的简介/名称污染
  if (isEpicGame(game)) {
    try {
      const epicId = await resolveEpicIdentity(game, lang, {});
      if (epicId) {
        const el = await fetchEpicLocalized(epicId, lang);
        if (validLocalized(el, lang)) return el;
      }
    } catch (e) { /* Epic 不可用时继续走 Steam 链路 */ }
  }
  const appId = String((game && game.appId) || '').trim();
  if (/^\d+$/.test(appId)) {
    try {
      const byId = await fetchSteamLocalizedById(appId, lang, '');
      if (byId) return byId;
    } catch (e) { /* 按 appId 未命中时继续按名称查询 */ }
  }
  const s = await fetchSteamLocalized(game, lang);
  if (s) return s;
  if (lang.code === 'zh-CN') {
    const bgm = await fetchBangumiChinese(game, lang);
    return bgm ? Object.assign({}, bgm, { enHint: bgm.enHint || bgm.originalName || '' }) : null;
  }
  return null;
}
async function fetchPcChineseLibrary(game, lc) {
  return await fetchPcLocalized(game, lc || languageConfig('zh-CN'));
}

// ---------------------------------------------------------------- PC 游戏库中文名优先查询
// 免密钥中文数据库：Steam 官方简体中文商店（按 appId 精确匹配，其次按原名严格匹配）
// + Bangumi 中文游戏库；任何一步未命中或失败都返回空串，由调用方回退现有翻译流程。
let CN_NAME_FAIL = { count: 0, until: 0 };
function cnNameHasHan(s) { return /[\u3400-\u9fff]/.test(String(s || '')); }
function cnNameUsable(s) {
  const v = String(s || '').trim();
  return cnNameHasHan(v) && v.length >= 2 && !/^(unknown|null|none)$/i.test(v);
}

async function steamChineseNameByAppId(appId) {
  const id = String(appId || '').trim();
  if (!/^\d+$/.test(id)) return '';
  const key = 'cnname:steam-app:' + id;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || '';
  const json = await fetchJson('https://store.steampowered.com/api/appdetails?appids=' +
    encodeURIComponent(id) + '&l=schinese&cc=cn&filters=basic', {}, 5000);
  const entry = json && json[id];
  const name = entry && entry.success && entry.data && entry.data.name;
  const out = cnNameUsable(name) ? String(name).trim() : '';
  cacheSet(key, out);
  return out;
}

async function steamChineseNameBySearch(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return '';
  const key = 'cnname:steam-q:' + name.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || '';
  // 先用英文商店按原名精确定位 appId，再取该 appId 的官方简中名，避免中文名与英文名无法比对
  const json = await fetchJson('https://store.steampowered.com/api/storesearch/?term=' +
    encodeURIComponent(name) + '&l=english&cc=US', {}, 5000);
  const list = (json && Array.isArray(json.items)) ? json.items : [];
  const target = normTitle(name);
  const exact = list.find(it => it && it.type === 'app' && normTitle(it.name) === target);
  const loose = target.length >= 4 ? list.find(it => it && it.type === 'app' &&
    normTitle(it.name).includes(target)) : null;
  const hit = exact || loose;
  const out = hit && hit.id ? await steamChineseNameByAppId(hit.id) : '';
  cacheSet(key, out);
  return out;
}

async function bangumiChineseTitle(rawName) {
  const name = String(rawName || '').trim();
  if (!name || Date.now() < BANGUMI_FAIL.until) return '';
  const key = 'cnname:bgm:' + name.toLowerCase();
  const cached = cacheGet(key);
  if (cached !== undefined) return cached || '';
  try {
    const search = await bangumiFetchJson('https://api.bgm.tv/v0/search/subjects?limit=8&offset=0', {
      method: 'POST', body: JSON.stringify({ keyword: name, filter: { type: [4] } })
    }, 4000);
    const list = (search && Array.isArray(search.data)) ? search.data : [];
    const target = normTitle(name);
    const hit = list.find(s => normTitle(s.name) === target && cnNameUsable(s.name_cn)) ||
      list.find(s => cnNameUsable(s.name_cn) && normTitle(s.name_cn) === target) ||
      (target.length >= 4 ? list.find(s => cnNameUsable(s.name_cn) && normTitle(s.name_cn).includes(target)) : null);
    const out = hit ? String(hit.name_cn).trim() : '';
    cacheSet(key, out);
    BANGUMI_FAIL.count = 0;
    return out;
  } catch (e) {
    BANGUMI_FAIL.count++;
    if (BANGUMI_FAIL.count >= 3) BANGUMI_FAIL.until = Date.now() + 10 * 60 * 1000;
    return '';
  }
}

// 常见英文名 → 官方常用中文名（机翻常给出音译偏差，如 Hades →「哈得斯」，这里固定为广泛通用的中文名）
const CN_TITLE_ALIASES = {
  'hades': '哈迪斯',
  'hadesii': '哈迪斯2',
  'hades2': '哈迪斯2'
};
// item: { name, appId }，lang: 目标语言；仅简体中文走中文数据库，其余语言返回空串
async function lookupChineseGameName(item, lang) {
  if (normalizeLanguage(lang) !== 'zh-CN') return '';
  const raw = String((item && item.name) || '').trim();
  if (!raw || cnNameHasHan(raw) || Date.now() < CN_NAME_FAIL.until) return '';
  const alias = CN_TITLE_ALIASES[normTitle(raw)];
  if (alias) return alias;
  const appId = item && item.appId;
  try {
    if (appId) {
      const byId = await steamChineseNameByAppId(appId);
      if (byId) { CN_NAME_FAIL.count = 0; return byId; }
    }
    const bySearch = await steamChineseNameBySearch(raw);
    if (bySearch) { CN_NAME_FAIL.count = 0; return bySearch; }
    const byBgm = await bangumiChineseTitle(raw);
    if (byBgm) { CN_NAME_FAIL.count = 0; return byBgm; }
    // 官方中文名与中文库都拿不到时，用回译校验过的中文译名兜底，避免中文模式仍显示英文名
    const tr = await translateName(raw, 'auto', 'zh-CN');
    if (tr && cnNameUsable(tr)) {
      let back = '';
      try { back = await translateName(tr, 'auto', 'en'); } catch (e) { /* 回译为可选校验 */ }
      if (!back || identityMatchesName(raw, [back], true)) {
        CN_NAME_FAIL.count = 0;
        return tr;
      }
    }
    CN_NAME_FAIL.count = 0;
    return '';
  } catch (e) {
    CN_NAME_FAIL.count++;
    if (CN_NAME_FAIL.count >= 4) CN_NAME_FAIL.until = Date.now() + 3 * 60 * 1000;
    return '';
  }
}

// 从已取到的 Steam / IGDB 数据中提取原始简介，不翻译
function extractDescription(game, igdb, steam, lc, epic) {
  if (epic) {
    const raw = cleanDescription(epic.description);
    if (raw) return { raw, source: 'Epic 商店', fromSteam: false };
  }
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

// 预取一轮 Epic / Steam / IGDB 原始数据，供素材、简介、详情共用，避免重复请求
async function prefetchSources(game, lc, ctx) {
  ctx.lc = lc;
  if (ctx.epic) return ctx;
  const jobs = [];
  if (!ctx.igdbError) {
    jobs.push(fetchIgdbMetadata(game, ctx).then(d => { ctx.igdb = d; }).catch(e => { ctx.igdbError = e.message; }));
  }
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
    const desc = extractDescription(game, ctx.igdb, ctx.steam, lc, ctx.epic);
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
function extractFacts(game, igdb, steam, lc, epic) {
  const out = {
    ok: false, found: false, source: '', releaseDate: '', developers: [], publishers: [],
    genres: [], modes: [], ageRating: '', rating: 0, ratingSource: '',
    criticScore: 0, links: [], shots: 0
  };
  if (!igdb && !steam && !epic) return out;
  out.found = true;
  if (epic) {
    if (epic.releaseDate) out.releaseDate = String(epic.releaseDate).slice(0, 10);
    if (epic.seller && epic.seller.name) out.publishers.push(String(epic.seller.name).trim());
    if (epic.productSlug) {
      const slug = String(epic.productSlug).split('/')[0].trim();
      if (slug) out.links.push({ label: 'Epic 商店', url: 'https://store.epicgames.com/' + (lc && lc.epic || 'zh-CN') + '/p/' + encodeURIComponent(slug) });
    }
    return out;
  }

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

// 截图：优先同一官方身份的 Epic / Steam 截图，其次 IGDB；并行下载前 3 张连续编号，已存在则不重复下载
async function downloadShots(game, igdb, steam, epic) {
  if (epic) return await downloadEpicShots(game, epic);
  if (steam && Array.isArray(steam.screenshots) && steam.screenshots.length) {
    return await downloadSteamShots(game, steam);
  }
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
    const facts = extractFacts(game, ctx.igdb, ctx.steam, lc, ctx.epic);
    if (!facts.found) return facts;
    const [translated, shotCount] = await Promise.all([
      translateFacts(facts, lc.code),
      downloadShots(game, ctx.igdb, ctx.steam, ctx.epic)
    ]);
    translated.shots = shotCount;
    translated.ok = true;
    translated.source = [ctx.epic ? 'Epic' : '', ctx.steam ? 'Steam' : '', ctx.igdb ? 'IGDB' : ''].filter(Boolean).join(' + ');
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
    ? (context.epic ? ['epic'] : ['steam'].concat(settings && settings.steamGridKey ? ['sgdb'] : []).concat(['igdb']))
    : [source]);

  if (context.epic && !sources.includes('epic')) sources.unshift('epic');
  if (!context.epic && game && /^\d+$/.test(String(game.appId || '')) && context.steam === undefined) {
    try { context.steam = await fetchSteamAppDetails(game.appId, context.lc || readLanguage(settings)); }
    catch (e) { context.steam = null; }
  }
  if (sources.includes('igdb') && context.igdb === undefined && !context.igdbError) {
    try { context.igdb = await fetchIgdbMetadata(game, context); }
    catch (e) { context.igdbError = e.message; }
  }
  if (sources.includes('sgdb') && settings && settings.steamGridKey && !context.sgdbId && !context.sgdbError) {
    try {
      // 有 Steam appId 时按 appId 精确定位 SteamGridDB 条目，避免按名称猜错游戏
      const id = String(game && game.appId || '').trim();
      if (/^\d+$/.test(id)) {
        const bySteam = await sgdbRequest('https://www.steamgriddb.com/api/v2/games/steam/' + id, settings.steamGridKey);
        context.sgdbId = bySteam && bySteam.id ? String(bySteam.id) : await resolveSgdbId(game, settings.steamGridKey);
      } else {
        context.sgdbId = await resolveSgdbId(game, settings.steamGridKey);
      }
    } catch (e) { context.sgdbError = e.message; }
  }

  return Promise.all(targets.map(async type => {
    let last = { type, ok: false, error: '无可用素材' };
    for (const s of sources) {
      let r;
      if (s === 'epic') r = await downloadEpicFromDetails(game, context.epic, type);
      else if (s === 'steam') {
        r = (context.steam && /^\d+$/.test(String(game && game.appId || '')))
          ? await downloadSteamFromDetails(game, context.steam, type)
          : await downloadSteam(game, type);
      }
      else if (s === 'sgdb') r = await downloadSgdb(game, settings, type, context);
      else if (s === 'igdb') r = await downloadIgdb(game, type, context.igdb, context);
      if (r && r.ok) return r;
      last = r || last;
    }
    return last;
  }));
}

// 所选语言的资料校验：简介必须是目标语言，Steam 无本地化回退英文不得误用
function isChineseText(s) {
  return textMatchesLanguage(s, 'zh-CN');
}
function validLocalized(loc, lc) {
  if (!loc || !loc.description) return false;
  const code = (lc && lc.code) || 'zh-CN';
  return descriptionMatchesLang(loc.description, code);
}

// 从官方资料中取所选语言对应的官方名称（而不是机翻名称）
function officialNameOf(loc, lc) {
  if (!loc) return '';
  const code = (lc && lc.code) || 'zh-CN';
  const list = [
    loc.officialName,
    code === 'zh-CN' ? (loc.chineseName || loc.titleCn) : '',
    code === 'en' ? loc.enHint : ''
  ];
  return list.map(s => String(s || '').trim()).find(s => s && nameMatchesLang(s, code)) || '';
}

// 统一按所选语言解析官方资料（所有入口：商店入库 / 手动导入 / 详情页补资料）：
// 调用方给出的同语言资料 → Steam 官方所选语言（按 appId/名称，含官方名称与规范英文名）
// → 简体中文时再补 Bangumi 与怀旧商店中文简介；均未命中才走 IGDB 英文 + 翻译。
async function resolveLocalized(game, lc, opts, step) {
  const given = opts.localized;
  if (validLocalized(given, lc)) return given;
  step('正在查询' + lc.label + '官方资料库…');
  const name = String((game && game.name) || '').trim();
  try {
    const off = await fetchPcLocalized(game, lc);
    if (validLocalized(off, lc)) return off;
  } catch (e) { /* 继续下一资料源 */ }
  // Steam 多数游戏没有繁中本地化：用官方简中简介翻译为繁体，保留官方名称/元数据与英文名
  if (lc.code === 'zh-TW') {
    try {
      const cn = await fetchSteamLocalized(game, languageConfig('zh-CN'));
      if (cn && cn.description) {
        const tw = await translateTo(cn.description, 'zh-TW');
        const finalTw = (tw && descriptionMatchesLang(tw, 'zh-TW')) ? tw : traditionalize(cn.description);
        if (descriptionMatchesLang(finalTw, 'zh-TW')) {
          return Object.assign({}, cn, {
            description: finalTw,
            descriptionSource: 'Steam 商店（简体中文，译为繁體中文）'
          });
        }
      }
    } catch (e) { /* 继续回退 */ }
  }
  // 本地导入/详情页补资料：简体中文下按名称回查怀旧商店索引，复用源站中文简介
  if (lc.code === 'zh-CN' && name) {
    try {
      const storeOnline = require('./store-online');
      const item = await storeOnline.findStoreItemByName(name, lc.code);
      if (item) {
        const fromStore = storeOnline.retroMediaOpts(item, lc.code);
        if (validLocalized(fromStore.localized, lc)) {
          return Object.assign({}, fromStore.localized, { storeSlug: item.slug, enHint: fromStore.searchName });
        }
      }
    } catch (e) { /* 商店索引未就绪时忽略 */ }
  }
  return null;
}
async function resolveChineseLocalized(game, lc, opts, step) {
  return await resolveLocalized(game, lc || languageConfig('zh-CN'), opts, step);
}

// 统一资料下载入口：
// 全部链路先查中文资料库（Steam 简中 / Bangumi / 怀旧商店中文简介），命中直接用中文简介与官方素材；
// 未命中时只以规范英文名搜索 IGDB/Steam，再把简介与详情字段全部翻译为目标语言并校验中文结果。
// 绝不用中文名直接搜 IGDB 猜条目，避免封面/简介错配。
async function fetchGameBundle(game, settings, lang, onStep, opts = {}) {
  const lc = languageConfig(lang);
  const step = s => { if (typeof onStep === 'function') onStep(s); };
  const initialName = String((game && game.name) || '').trim();
  const localImport = !!opts.localImport;
  const importKind = opts.kind || 'pc';
  let englishName = initialName;
  let triedEnglish = false;

  // 怀旧商店（PlayRetroHub）自带官方中文资料与正确封面：资料已经权威且相对源站版本唯一，
  // 不能再让按名称匹配的 Steam/Epic 身份覆盖（例如「Contra」会被 Epic 误配成 2019 年的 Control），
  // 也不能继续沿用该错误身份下的素材与简介。
  const preferLocalized = !!(opts.localizedFromStore && validLocalized(opts.localized, lc));

  // 第一优先：先锁定唯一身份（Steam appId / Epic namespace）。简介、名称、官方图片与截图全部来自同一条官方记录，
  // 不再靠机翻译名去 IGDB 模糊搜索，从根上杜绝名称/简介/封面错配。
  let identity = null;
  let epic = null;
  if (!preferLocalized && !opts.skipIdentity) {
    step('正在匹配「' + (initialName || '游戏') + '」的官方资料…');
    try { identity = await resolveSteamIdentity(game, lc, opts); } catch (e) { /* 降级继续 */ }
    // Steam 未命中，或明确来自 Epic 平台：锚定 Epic 官方身份（Epic 独占游戏在 Steam 上不存在）
    if (!identity || isEpicGame(game)) {
      try { epic = await resolveEpicIdentity(game, lc, opts, identity); } catch (e) { /* 降级继续 */ }
    }
    if (epic && (!identity || isEpicGame(game))) identity = null;
  }

  let localized = null;
  if (preferLocalized) {
    localized = opts.localized;
  } else if (epic) {
    localized = await fetchEpicLocalized(epic, lc);
  } else if (identity && identity.data) {
    const data = identity.data;
    const rawDesc = cleanDescription(data.short_description || data.about_the_game || data.detailed_description);
    let desc = rawDesc;
    let descSource = 'Steam 商店（' + lc.label + '）';
    if (desc && !descriptionMatchesLang(desc, lc.code)) {
      // Steam 无该语言本地化时回退英文：繁体优先用官方简中译繁，其余用官方英文原文翻译
      if (lc.code === 'zh-TW') {
        const cn = await fetchSteamAppDetails(identity.appId, languageConfig('zh-CN'));
        const cnDesc = cn && cleanDescription(cn.short_description || cn.about_the_game || cn.detailed_description);
        if (cnDesc && descriptionMatchesLang(cnDesc, 'zh-CN')) {
          const tw = await translateTo(cnDesc, 'zh-TW');
          desc = (tw && descriptionMatchesLang(tw, 'zh-TW')) ? tw : traditionalize(cnDesc);
          descSource = 'Steam 商店（简体中文，译为繁體中文）';
        }
      }
      if (desc && !descriptionMatchesLang(desc, lc.code)) {
        const tr = rawDesc ? await translateTo(rawDesc, lc.code) : '';
        desc = (tr && descriptionMatchesLang(tr, lc.code)) ? tr : '';
        descSource = desc ? 'Steam 商店（官方英文，译为' + lc.label + '）' : '';
      }
    }
    localized = {
      description: desc,
      descriptionSource: descSource,
      developers: Array.isArray(data.developers) ? data.developers : [],
      publishers: Array.isArray(data.publishers) ? data.publishers : [],
      releaseDate: String((data.release_date && data.release_date.date) || '').trim(),
      genres: (Array.isArray(data.genres) ? data.genres : []).map(x => x && x.description).filter(Boolean),
      appId: identity.appId,
      officialName: String(data.name || '').trim(),
      chineseName: identity.cnName || '',
      enHint: identity.enHint,
      steamData: data
    };
  }
  let useLocalized = preferLocalized || !!(epic ? localized && localized.description : identity && identity.data);
  if (!useLocalized) {
    localized = await resolveLocalized(game, lc,
      Object.assign({}, opts, { kind: localImport ? importKind : opts.kind }), step);
    useLocalized = validLocalized(localized, lc);
  }
  // 素材与 IGDB 一律用官方英文名匹配，绝不拿中文/日文名搜索，更不直接采用机翻译名
  let officialEnName = useLocalized ? String(localized.enHint || '').trim()
    : (textMatchesLanguage(initialName, 'en') ? initialName : '');
  let searchName = '';
  if (useLocalized) {
    searchName = officialEnName ||
      (textMatchesLanguage(String(opts.searchName || ''), 'en') ? String(opts.searchName).trim() : '');
  } else if (textMatchesLanguage(initialName, 'en')) {
    searchName = initialName;
  } else {
    // 身份未命中时先查 IGDB 中文别名库取规范英文名，避免机翻错配
    const ig = await igdbLookupByName(initialName);
    if (ig && ig.name) officialEnName = ig.name;
    try {
      const enOff = await fetchSteamLocalized(game, languageConfig('en'));
      if (enOff && enOff.enHint && !officialEnName) officialEnName = String(enOff.enHint).trim();
    } catch (e) { /* 英文官方名可选 */ }
    searchName = officialEnName;
  }
  if (!searchName && opts.searchName && textMatchesLanguage(String(opts.searchName), 'en')) {
    searchName = String(opts.searchName).trim();
  }
  if (!searchName && initialName && !textMatchesLanguage(initialName, 'en')) {
    step('正在按规范英文名匹配游戏资料…');
    const ig = await igdbLookupByName(initialName);
    const enHint = (ig && ig.name) || await translateName(initialName, 'auto', 'en');
    if (enHint && enHint.toLowerCase() !== initialName.toLowerCase()) {
      searchName = enHint;
      englishName = enHint;
      triedEnglish = true;
    } else if (localImport) searchName = '';
  }
  if (useLocalized && !searchName && initialName) {
    if (textMatchesLanguage(initialName, 'en')) {
      searchName = initialName;
    } else {
      const ig = await igdbLookupByName(initialName);
      const enHint = (ig && ig.name) || await translateName(initialName, 'auto', 'en');
      if (enHint) { searchName = enHint; englishName = enHint; triedEnglish = true; }
    }
  }
  // 中文模式下绝不拿中文名直接搜 IGDB/Steam：一律先取规范英文名
  if (searchName && lc.code === 'zh-CN' && !textMatchesLanguage(searchName, 'en')) {
    const ig = await igdbLookupByName(searchName);
    const en = (ig && ig.name) || await translateName(searchName, 'auto', 'en');
    if (en && en.toLowerCase() !== searchName.toLowerCase()) {
      searchName = en;
      englishName = en;
      triedEnglish = true;
    } else if (localImport) searchName = '';
  }
  if (searchName && textMatchesLanguage(searchName, 'en')) englishName = searchName;
  // 规范英文名不可得时最后用原始名兜底搜索，绝不因 searchName 为空导致 round=null 崩溃
  if (!searchName && initialName) searchName = initialName;
  // round 始终是非空对象：任何一步失败都只降级，不抛异常中断整条资料下载
  let round = { ctx: {}, desc: { raw: '', source: '' }, facts: {}, shotCount: 0, mediaResults: [], okCount: 0, source: '', searchName };

  for (let attempt = 0; attempt < 2; attempt++) {
    if (!searchName && !identity && !epic) break;
    step('正在搜索「' + (searchName || initialName) + '」的资料…');
    const searchGame = Object.assign({}, game, { name: searchName || initialName });
    if (identity) searchGame.appId = identity.appId;
    else if (useLocalized && localized.appId) searchGame.appId = localized.appId;
    const ctx = { strictMatch: localImport || !!identity || !!epic };
    // 身份已锚定时直接复用官方数据，避免重复请求与二次匹配
    if (epic) {
      ctx.epic = epic.data;
      ctx.igdbError = 'Epic 官方身份已锚定，跳过 IGDB 模糊匹配';
    } else if (identity && identity.data) ctx.steam = identity.data;
    // 没有规范英文名时禁止 IGDB 模糊匹配，避免中文/乱码名抓到无关游戏的封面与简介
    if (lc.code === 'zh-CN' && !textMatchesLanguage(searchName, 'en')) {
      ctx.igdbError = '缺少规范英文名，跳过 IGDB 匹配';
    }
    await prefetchSources(searchGame, lc, ctx);
    const desc = extractDescription(searchGame, ctx.igdb, ctx.steam, lc, ctx.epic);
    const facts = extractFacts(searchGame, ctx.igdb, ctx.steam, lc, ctx.epic);
    const found = !!(ctx.epic || ctx.igdb || ctx.steam) || !!desc.raw;
    if (found) {
      step('正在下载素材与截图…');
      const types = Array.isArray(opts.mediaTypes) ? opts.mediaTypes : ['cover', 'background', 'icon', 'logo'];
      let mediaResults = [];
      let shotCount = 0;
      if (types.length) {
        [mediaResults, shotCount] = await Promise.all([
          downloadFor(searchGame, settings, opts.source || 'all', types, ctx),
          downloadShots(searchGame, ctx.igdb, ctx.steam, ctx.epic)
        ]);
      } else {
        shotCount = await downloadShots(searchGame, ctx.igdb, ctx.steam, ctx.epic);
      }
      round = {
        ctx, desc, facts, shotCount, mediaResults, searchName,
        okCount: mediaResults.filter(r => r && r.ok).length,
        source: [ctx.epic ? 'Epic' : '', ctx.steam ? 'Steam' : '', ctx.igdb ? 'IGDB' : ''].filter(Boolean).join(' + ')
      };
      break;
    }
    round = { ctx, desc, facts, shotCount: 0, mediaResults: [], okCount: 0, source: '', searchName };
    if (!localImport && attempt === 0 && initialName && !textMatchesLanguage(initialName, 'en') && !useLocalized) {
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

  let description = '', translatedFacts = { found: false }, localizedName = '';
  if (useLocalized) {
    step('正在整理' + lc.label + '官方资料…');
    description = String(localized.description).trim();
    // 官方资料已有类型时不再混入 IGDB 英文类型（否则会被机翻成「站台/硬地」等错译），
    // 仅对官方资料缺失的其余详情字段（模式/分级/开发商等）做翻译
    const hasOfficialGenres = !!(localized.genres && localized.genres.length);
    const merged = Object.assign({}, round.facts, {
      found: true,
      releaseDate: localized.releaseDate || round.facts.releaseDate || '',
      developers: (localized.developers && localized.developers.length) ? localized.developers : round.facts.developers,
      publishers: (localized.publishers && localized.publishers.length) ? localized.publishers : round.facts.publishers,
      genres: hasOfficialGenres ? localized.genres : round.facts.genres,
      modes: (localized.modes && localized.modes.length) ? localized.modes : round.facts.modes
    });
    if (hasOfficialGenres) merged.modes = localized.modes && localized.modes.length ? localized.modes : [];
    translatedFacts = await translateFacts(merged, lc.code);
    if (hasOfficialGenres && !(localized.modes && localized.modes.length)) translatedFacts.modes = [];
    // 官方已给出中文的类型/开发商/发行商/人数（如 PlayRetroHub 官网属性「平台跳跃」「Nintendo EAD」）保持原样，
    // 不再被机翻成怪词（如把 Nintendo EAD 译成「任天堂筒子」）
    if (localized.rawGenres && localized.genres && localized.genres.length) translatedFacts.genres = localized.genres.slice();
    if (localized.rawDevelopers && localized.developers && localized.developers.length) translatedFacts.developers = localized.developers.slice();
    if (localized.rawPublishers && localized.publishers && localized.publishers.length) translatedFacts.publishers = localized.publishers.slice();
    if (localized.rawModes && localized.modes && localized.modes.length) translatedFacts.modes = localized.modes.slice();
  } else {
    step('正在把资料翻译为' + lc.label + '…');
    [description, translatedFacts, localizedName] = await Promise.all([
      round.desc.raw ? translateTo(round.desc.raw, lc.code) : Promise.resolve(''),
      translateFacts(round.facts, lc.code),
      opts.rename ? (async () => {
        // 名称优先用所选语言的官方名，绝不拿机翻名覆盖官方译名或已匹配的输入名
        const official = officialNameOf(localized, lc);
        if (official) return stripBilingualSuffix(official, initialName);
        if (lc.code === 'en' && officialEnName && textMatchesLanguage(officialEnName, 'en')) return officialEnName;
        // 没有官方资料时：输入名本就是所选语言，直接保留，绝不把「潜水员戴夫」改成机翻「Diver Dave」
        if (initialName && textMatchesLanguage(initialName, lc.code)) return initialName;
        const name = round.searchName || initialName;
        if (name && textMatchesLanguage(name, lc.code)) return name;
        const cn = await lookupChineseGameName({ name, appId: game && game.appId }, lc.code);
        return cn || name || initialName;
      })() : Promise.resolve('')
    ]);
  }
  // 所选语言最终防线：绝不把未翻译/回退的英文简介写进非英文简介。
  // 官方资料已按所选语言校验过简介，不再用简繁字频二次误杀（如繁中简介夹杂个别简体字）
  if (description && !useLocalized && !descriptionMatchesLang(description, lc.code)) {
    description = round.desc.raw ? await translateTo(round.desc.raw, lc.code) : '';
    if (!descriptionMatchesLang(description, lc.code)) description = '';
  }
  let officialName = '';
  if (epic && localized) {
    officialName = localized.officialName;
    if (lc.code === 'zh-CN' && !isChineseText(officialName)) {
      officialName = (isChineseText(localized.chineseName) ? localized.chineseName : '') ||
        (isChineseText(initialName) ? initialName : '') || officialName;
    } else if (lc.code === 'zh-TW' && !isHan(officialName)) {
      officialName = (isChineseText(localized.chineseName) ? traditionalize(localized.chineseName) : '') || officialName;
    } else if (lc.code === 'en' && !textMatchesLanguage(officialName, 'en')) {
      officialName = localized.enHint || officialName;
    }
  }
  if (!officialName && identity && identity.data) {
    const dName = String(identity.data.name || '').trim();
    if (lc.code === 'en') officialName = identity.enHint || dName;
    else if (lc.code === 'zh-CN') {
      // 官方简中名 > 已校验为同一游戏的输入中文名 > 官方原名；不拿机翻覆盖官方译名
      officialName = (isChineseText(identity.cnName) ? identity.cnName : '') ||
        (isChineseText(initialName) ? initialName : '') ||
        (isChineseText(dName) ? dName : '');
    } else if (lc.code === 'zh-TW') {
      // Steam 官方繁中名直接沿用（如「黑神話：悟空」）；若仍是简体名则用官方简中名转繁
      const hasSimp = [...SIMPLE_HINTS].some(ch => dName.includes(ch));
      officialName = (isHan(dName) && !hasSimp) ? dName :
        (isChineseText(identity.cnName) ? traditionalize(identity.cnName) : (isHan(dName) ? dName : ''));
    } else if (lc.code === 'ja') {
      officialName = nameMatchesLang(dName, 'ja') ? dName : '';
    }
  }
  if (!officialName) {
    officialName = officialNameOf(localized, lc) ||
      (useLocalized && lc.code === 'zh-CN' && isChineseText(initialName) ? initialName : '') ||
      (useLocalized && localized.officialName ? String(localized.officialName).trim() : '');
  }
  // 中文模式下最终名称必须是中文：官方简中名 > 已校验的输入中文名 > 中文资料库/回译校验译名；
  // 绝不把中文/日文输入改成英文机翻名（如「潜水员戴夫」→「Diver Dave」）。
  if (!epic && lc.code === 'zh-CN' && officialName && !isChineseText(officialName)) {
    if (isChineseText(initialName)) officialName = initialName;
    else {
      try {
        const cn = await lookupChineseGameName({ name: officialEnName || officialName, appId: identity && identity.appId }, 'zh-CN');
        if (cn && isChineseText(cn)) officialName = cn;
      } catch (e) { /* 中文资料库不可用则保留官方原名 */ }
    }
  }
  // 繁体模式同理：官方繁中名缺失且仍为英文时，借官方简中名/中文译名转为繁体
  if (!epic && lc.code === 'zh-TW' && officialName && !isHan(officialName)) {
    if (isChineseText(initialName)) officialName = traditionalize(initialName);
    else {
      try {
        const cn = await lookupChineseGameName({ name: officialEnName || officialName, appId: identity && identity.appId }, 'zh-CN');
        if (cn && isChineseText(cn)) officialName = traditionalize(cn);
      } catch (e) { /* 中文资料库不可用则保留官方原名 */ }
    }
  }
  // 最终兜底：没有任何官方名时，输入名若已是所选语言就直接沿用（绝不退回机翻英文名）
  if (!officialName && initialName && textMatchesLanguage(initialName, lc.code)) {
    officialName = initialName;
  }
  // 清掉官方名里的双语英文后缀（「潜水员戴夫 DAVE THE DIVER」→「潜水员戴夫」）
  if (officialName) officialName = stripBilingualSuffix(officialName, initialName);
  if (localizedName) localizedName = stripBilingualSuffix(localizedName, initialName);
  const displayName = officialName || localizedName ||
    ((lc.code === 'zh-CN' && isChineseText(initialName)) ? initialName : '');

  return {
    ok: !!(round.okCount || description || translatedFacts.found),
    okCount: round.okCount,
    descOk: !!description,
    detailsOk: !!translatedFacts.found,
    description,
    descriptionSource: description
      ? (useLocalized ? (localized.descriptionSource || '游戏资料库（' + lc.label + '）') : round.desc.source + '（' + lc.label + '）')
      : '',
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
    localizedName: displayName,
    triedEnglish,
    lang: lc.code
  };
}

module.exports = {
  LANGUAGES, normalizeLanguage, languageConfig, languageLabel, readLanguage, textMatchesLanguage,
  downloadFor, downloadSteam, downloadSgdb, downloadIgdb, fetchIgdbMetadata, fetchSteamAppDetails,
  fetchSteamLocalized, fetchSteamChineseLibrary, fetchChineseLibraryForImport, fetchPcLocalized, fetchPcChineseLibrary,
  resolveSteamIdentity, resolveEpicIdentity, fetchEpicLocalized, epicSearch, epicByNamespace, looksRelatedName,
  fetchDescription, fetchGameDetails, fetchGameBundle, translateName, translateNames,
  translateTexts, translateTo, translateToChinese, lookupChineseGameName, initialsOf, matchesInitialsQuery
};

/* 汉字拼音首字母搜索：内置 CJK 基本区首字母映射，无第三方运行时依赖 */
const PINYIN_INITIAL_GROUPS = {"a":"伌侒俺傲僾儑凒凹卬厫叆哀哎唉唵啀啊啽嗄嗌嗳嗷嗸嘊噯坳垇垵埃埯堓塧墺壒奡奥奧娭娾婩媕媪媼嫒嫯嬡安岇岙岰岸峖嶅嶴庵廒愛慠懊懓懝扷抝拗按挨捱揞摮擙敖敱敳昂昹昻晻暗暧曖枊柪案桉梎欸毐氨洝溰溾滶澚澳濭熬爊爱犴獒獓玵瑷璈璦痷癌皑皚皧盎盦盫瞹矮砹硋碍磝礙罯翱翶翺聱肮胺腤艾芺荌菴萻葊蓭蔜蔼薆藹螯袄襖誝諳謷謸譪譺谙豻貋躷軪遨醠銨銰錌錒鎄鏊鏖鑀铵锕锿镺閡闇阿隌隘隞隩雸霭靄靉鞌鞍韽餲馣馤騃驁骜骯鮟鰲鱫鳌鴱鵪鶕鷔鹌黯鼇鿫鿷","b":"不丙並丷亳仈仌仒仢伯伴伻佈佊佖佨佰併侼便保俵俻俾倂倍倴偋偝偪偹傍備傡傧傰僃僠僰儐儤儦八兵冫冰別别剝剥办勃勏勹勽包匕北匾半卑博卜卞卟叐变叭吡吥吧呗咇咘哔哱哵哺唄啚啵喸嗶嘣嚗坂坋坌坒坝坢坺垪垹垻埄埗埠埲堛堡堢報塝塴墂墢壁壩备変夶夿奔奙奟奰妣妭妼姅婊婢媬嫑嬖嬶孛孢孹宝宲宾寎寚寳寶屄岅岜峅峇峬崩嵭嶓巴巼币布帗帛帮幇幖幚幣幤幫并幷庇庍庯庰庳廍廦弁弊弝弻弼彃彆彪彬彼徧徶忁必忭怉怑怖怭怲怶悑悖悲惫惼愂愊愎愽憊憋懪扁扒扮扳抃把抜报抦抪抱拌拔拜拝拨挀挬捌捕捗捠捭捹掤掰揙揹揼搏搒搬摆摈摒摽撥撪播擘擯擺攽敗敝斃斌斑斒昁昄昞昪昺晡暴曓本朳朼杓杯板枈枹柀柄柈柏柨柭柲标栟栢栤桮桳梆梐梖梹棅棒棓椑椕楅楍榌榜槟標檗檦檳欂欛步歨歩殡殯比毕毖毙毴氷汃汳汴沘泍波泵浜浡淲淿渀渤湢湴溊滗滨滭滮潷濒濞濱濵瀌瀕灞灬炞炦炳焙煏煲煸煿熚熛爂爆爸版牑牓牔牬犇犕犦犮犻狈狛狴狽猈猋猵猼獖獘獙獱玐玢玣玤玻珌珤班珼琣琫琲瑸璧璸瓝瓟瓣瓪瓸瓿甂甏甭畀畁畚畢疕疤疪病痭痹痺瘢瘪瘭癍癟癶癷癹白百皕盃盋眪睤矲砏砭砵碆碑碚碥碧磅磦礡礴祊禀禆禙秉秕秚秡稖稗稟稨穮窆窇窉竝竡笆笓笔笣笨笾筆筚箄箅箆箔箥箯篦篰篳簙簸簿籩粃粄粊粑粨粺糄糒糪紴絆絔絣綁綳綼緥編緶縍縪繃繴繽绊绑绷缏编缤缽罢罷罼羓翉耙聛肑胈胉背胞脖脿腷膀膊膑膘臂臏臕舨般舭舶艊艑艕芭苄苝苞苩苪苯苾茇荜荸荹莂菝菠菢菶萆萞萡萹葆葧蒡蓓蓖蓽蔀蔈蔔蔽蕔薄薜薭藊藣藨藵蘗虌虣虨蚆蚌蚫蛂蛃蛽蜌蜯蝂蝙螌螕蟞补表袌袐袚被袯袰袹補裨裱褊褒褓褙褩褾襃襅襏襒襞襣襬襮覇覍觱詖詙誁誖誧諘謗謤譒變诐谤豍豝豩豰豳豹貏貝貱貶賁賓賔賲贁贆贔贝败贬贲赑趵跁跋跛跸踄踣蹕蹦蹩蹳躃躄軰軷輩輽轐辈辡辦辧辨辩辫辬辮辯边辺迸逋逩逬逼遍避邉邊邠邦邫邲邴邶郣郥部郶鄁鄙鄨鄪醭釆釛釟鈀鈈鈑鈵鈸鈽鉋鉍鉑鉡鉢鉳鉼鋇鋍鋲錛錶錻鍽鎊鎛鎞鏎鏢鏰鐴鐾鑌鑣鑤鑮钚钡钣钯钵钸钹铂铇铋锛镈镑镔镖镚镳閇閉閍閞閟闁闆闭阪陂陃陛雹霦霸靌靐靤靶靽鞁鞆鞛鞞鞤鞭鞴鞸韛韠頒顮颁颩颮颰颷飆飇飈飊飑飙飚飶飹飽餅餑餔餠餢餺饆饱饼饽馎馛馝馞駁駂駜駮驃驆驋驫驳骉骠骲骳髀髆髈髉髌髕髟髩髱髲鬂鬓鬢魃魓魞魬鮁鮅鮊鮑鮩鯾鯿鰏鰾鱉鱍鲃鲅鲌鲍鲾鳊鳔鳖鳪鳵鳻鴇鴘鵏鵓鵖鵯鷝鷩鸔鸨鹁鹎鼈鼊鼥鼻齙龅龞鿱鿻","c":"丑丒丛丞串丳乗乘亍产仇从仓仦仧仩仯仺伜传伡伥伧伬伺佌佽侈侘侙侟侧侪侱侴促俥俦俶倀倅倉倕倡倸偁偆偖偛偢偨偲側偿傖傗储傪催傳傸傺僘僜僝僢儃儊儏儔儕償儭儲儳充兏冁冊册冲凑凔凗処出刅刌刍创初刬刱刺刾剉剏剒剗剙創剶剷劖勅勑勦勶匆卶厂厕厝厠厨厰参參叄叅叉叢叱叺吃吋吜吵吹呈呎呲哧唇唓唱啋啐啛啜啴啻喍喘喫喰嗏嗔嗤嘃嘈嘗嘬嘲嘼嘽噄噇噈噌嚋嚐嚓嚫嚵嚽囃囅囆囪囱圌场坻坼垂垐垑垞埀城埕埫埰埱堘堲場堾塍塖塲塵墀墄墋墔壥处夎夦奼妛姹娍娕娖娼婃婇婤婥婵婼媋媨媰媸嫦嬋嬠嬦嬨存孮孱宠宬宸寀察寵寸尘尝尺层層屮岀岑岔岻峸崇崈崔嵖嵢嵯嵳嵼嵾嶆嶉嶒巉巐巑巛川巢巣差帱常幝幢幨幬幮床庛庱廁廚廛廠弛弨彨彩彲彳彻徂徎従徔徖徜從徸徹忏忖忡忩忰忱怅怆怊怞怱怵恜恥恻悜悤悰悴悵惆惙惝惨惩惭惷惻愁愖愴愺慈慒慗慘慙慚慛憁憃憆憏憕憡憧憯憱憷懆懘懤懲懴懺成戳才扠扯承抄抶抻抽拀拆拵拺持挫挰挿捵捶掁採掣措掺插揣揨揰揷搀搊搋搐搓搥搽摌摏摐摚摛摤摧摲摴摻撐撑撡撤撦撮撺擉操擦攃攙攛攡敇敊敐敕敞斥斮斶斺旵旾昌春昶晁晟晨晿暙暢暰暷曟曹曺曽曾朁朝朾朿杈材村杘杵杶杻杽枞枨柌查柴柷柽栦栨梣梴棇棌棎棖棤棦棰椆椉椎椘椙椽椿楚楮榇榋榱槆槌槎槯槽樄樅樔樗樬樷橁橕橙橱橻檉檙檚檫櫄櫉櫕櫥櫬欃欉欌欑次欩欪欻欼歂歘歜歠此歭歯殂残殘殠殩毚毝毳氅氚汆汊汌池沉沖沧泚泟洆测浐浱浺浾涔涰淐淙淬淳測湁湊湌湹湻溗滀滁滄滣滻漅漎漕漗漘漦漼潀潨潮潹潺澂澄澈澊澯澶濋濢濨濸瀍瀓瀺灇灛灻灿炊炒炽烢烾焠焣焧焯焻煁煘煼熜熶熾燀燦燽爘爜爞爡爨爯牀牊牎牕牚犉犓犨犫犲猖猜猝猭猹獊獑獕玔玚玼珁珫珵珹珿琛琡琤琩琮瑃瑏瑒瑳瑺瑽璀璁璨璴瓷瓺瓻甆甞產産畅畜畟畴畻畼疀疇疢疩疮疵痓痤痴痸瘁瘄瘈瘎瘛瘡瘥瘯瘳癡皉皗皠皴眧眵睈睉睬睶瞅瞋瞛瞝瞠瞮矁矗矬砗础硟硨硩硳硶碀碜碴磁磋磛磢磣磪磭礎礠礤礸祠祡禅禪秅秤称程稠稱穇穪穳穿窓窗窚窜窲窻竀竁竄竌竐竲竴竾笒笞笧筂策筞筬筴筹箎箠箣箺篅篘篡篨篪篵篸簅簇簎簒籌籿粋粗粚粣粲粹糍糙紁純紣紬絀絒絘絺絾綝綢綵綷綽緟緫緽緾縒縗縝縩縬繛繟繱纏纒纔纯绌绰绸缞缠罉罺罿羼翀翄翅翆翠翤翨耖耡耻聅聡聦聪聰肏肔肞肠胣胵脀脃脆脞脣脨脭脺腄腏腟腠腸膓膗膥膪膬膵臅臎臣臭臰臿舂舛舡舩舱船艖艙艚艟艬艸艹芆芻苁苌苍茈茌茐茝茞茦茨茬茶茺荈草荎荝荿莀莐莗莝莡莼莿菖菗菙菜萃萅萇萗萴萶葱蒇蒓蒢蒫蒭蒼蓌蓛蓫蓯蓴蓸蔖蔟蔡蔥蔯蕆蕏薋薒薵薼藂藏藸處虘虫虿蚇蚕蚩蚳蛏蛓蛼蜍蝅蝉蝩蝽螆螥螬螭螴蟌蟐蟬蟲蟵蟶蟾蠀蠆蠢蠶蠺衝衩衬袃袲袳裁裎裧裭裮裯褈褚褫褿襊襙襜襯覘觇觕觘触觸訍訦訬訵詞詧詫誎誗誠誯誴誺諂諃諔諶謓謘謥謲謿譂讇讎讐讒讖词诚诧谄谌谗谶豖豠豺貙財貾賗賜賝賨賩賰賶贂财赐赤赪赬赿趀趁趂超趍趎趗趠趡趩趻跐跮跴踀踆踌踔踟踧踩踳踸踹蹅蹉蹖蹙蹭蹰蹴蹵蹿躇躊躔躕躥躦車軙輟輲輳輴轈车辍辏辝辞辤辭辰辴辵辶辿迟迠迧逞逪逴遄遅遚遟遪遫遲遳邨郕郴鄐鄛鄵鄽酁酂酢酧酫酬酲醇醋醕醜醝醦醻采釧釵鈂鈔鉆鉏鉓鉹銃銐銟銼鋋鋑鋓鋤鋮鋹鋿錘錞錩錯鍖鍤鍯鎚鏙鏛鏟鏦鏪鏳鏿鐣鑔鑡鑱鑶鑹钏钗钞铖铲铳锄锉错锠锤锸镡镩镲镵镸閦閳閶闖闡闯阊阐阷陈陙除陲陳隀雌雏雔雛雠雴霃靗靫韂韔頙頳顀顇顣顫颤飡飭飺餈餐餷饎饓饞饬馇馋馳騁騘騬騲驂驄驓驰骋骖骢骣骴髊鬯魑魗鮆鯎鯙鯧鰆鱨鲳鲿鴜鴟鵄鶉鶒鶞鶨鶬鶵鶿鷀鷐鷘鸀鸧鸱鹑鹚鹺鹾麁麄麎麤麨麶黐黜黪黲鼀鼂鼌鼚齒齓齔齜齝齣齪齭齹齼齿龀龊龡","d":"丁东丟丢丹乧亣亶亸仃代仾伄伅伔佃但低侗侢俤倒倲偙偳傎傣僀働僤儅儋兊兌兑党兜兠典冬冻凋凍凙凟凳凼刀刁刂刐刟到刴剁剟剢剫剬剳动動勯匒匰匵单単厎厧厾叇叠叨叮叼吊吨吺呆呔呧呾咄咑咚哆哋哒哚唗唙唞啇啖啗啲啶啿喋喥單嗒嗲嘀嘚嘟嘾噉噔噠噵噸噹嚁嚉嚪嚲嚸囤地圵坔坘坫垈垌垖垛垜垤垫垯垱埊埞埬埭埵堆堕堞堤堵塅塠墊墑墥墩墪墬墮墯墱墶壂壋壔多夛大夺奃奌奝奠奪奲奵妉妒妬妲姛娣娻婝婰婸媂媅媏嫡嬁嬞嬻宕定对导対對導尮屌岛岱岽峌峒島崜崠崬嵟嵣嵮嵽嵿嶋嶌嶝嶞嶳嶹巅巓巔帄帎帒帝带帯帶帾幉庉底店度廗廸弔弟弤弴弹弾彈当彫彽待得徚徳德忉忊怛怟怠怼恎恫恴悳悼惇惦惪惮惰惵愓慸憚憜憝憞憺懂懛懟戙戜戥戴扂打扚扥扽抌抖抵担拞挅挆挏挕挡捣捯掂掇掉掋掸揲搗搭摕撉撘撢撣撴擋擔擣攧攩敁敌敓敚敟敠敦敪敵斗斣断斷旦旳昳昸曃曡朩朵朶朷杕杜東枓枤柁柋柢柦柮栋桗档梊梑梪棏棟棣椗椟椡椣椯椴楯槇槙槝樀橂橔橝橷檔檤櫈櫝欓歹殆殚殜殦殫殬殰段殿毈毒毭毲氎氐氘氡氭氮氹汈汏沊沌沓泹洞浢涜涤涷淀淂淡渎渡渧湩滇滌滴潒潡澢澱澸澹濎濧瀆瀩瀻灙灯炖炟点焍焘煅燈燉燵燾爹牃牍牒牘牴犊犜犢狄狚独猠獃獤獨玎玓玬玳玷珰珶琔琱琽瑇瑖璒璗璫瓄瓙瓞瓭瓽甋甔甙电甸畓畗畣畳當疂疉疊疍疔疸痘痥痽瘅瘨瘩瘹癉癚癜癫癲登的皾盗盜盪盯盹盾眈眔眣眰眱睇督睹瞊瞗瞪短矴砀砃砘砥硐碇碉碓碘碟碠碡碫碭碲碷磓磴磸磾礅礑祋祶祷禂禘禫禱秺稲稻窎窞窦窵竇竨端竳笃笗笚笛笪第等答筜箌箪箽篤篴篼簓簖簜簞簟簤簦簹籪籴糴紞紿絧絰綐綞緞締緿繨繵纛绐绖缍缎缔羍羝翟翢翿耊耋耑耵耷耼耽聃聜聢聸肚胅胆胨胴脰腅腖腚腣腶膽臷舠舵艓艔艜艠艡芏苖苳苵荅荙荡荰荳荻菂菄菧菪菿萏萣董葮蒂蒧蓞蓧蔋蔐蔕蔸蕇蕩蕫薘薡薱藋藡蘯虭虰蚪蚮蛁蛋蜑蜔蜨蜳蝀蝃蝊蝳蝶螙螩螮蟷蟽蠧蠹衜衟衴袋袛裆裰裻褋褍褝褡褺襌襠襨襶覩覴覿觌觛觝訂訋詄詆詚誕読調諌諜諦譈譡譵讀讜讟订诋诞读调谍谛谠豄豆豋豴貂貸賭贉贕贷赌赕趃趆趓趤趸跌跕跢跥跶跺踮踱踲踶蹀蹈蹎蹛蹢蹬蹲蹾躂躉躖躭躱躲軃軇軑軚軧軩轪达迏迖迚迨迪迭迵逇递逓逗逮逹逿遁道達遞遯遰邓邸郖郸都鄧鄲酊酘醏釖釘釣釱鈄鈍鈟鈬鉪銩銱鋌鋽錖錠鍀鍉鍍鍛鍴鎉鎝鏑鐓鐙鐜鐤鐸鐺鐽鑃鑟钉钓钝钿铎铛铞铤铥铫锝锭锻镀镝镦镫镻閗闍闘闣阇阘队阧阺阽陊陏陡陦陮隄隊隝隥隯雕電雼雿霘霮霴靆靛靪靮靯靼鞑鞮韃韇韣韥頂頓頔頕頧顁顚顛顶顿颠飣飿餖饏饤饳饾馰馾駧駳騳驐驔骀骶髑髢髧鬄鬥鬦鬪鬬鬭魛魡鮉鮗鮘鮵鯛鯟鯳鰈鱽鲷鲽鳭鴏鴠鴭鵰鵽鶇鶫鸐鸫黕黛點黨黩黮黱黷鼎鼑鼕鼦齻龖龘鿕鿴","e":"二佴侕俄偔僫儿児兒刵匎卾厄厼吪呃呝咡咢咹唲噁噩囮垩堊堮奀妸妿姶娥娿婀尒尓尔屙屵岋峉峎峏峨峩崿廅弍弐恩恶悪惡愕戹扼搤搹摁擜枙栭栮樲櫮歞歺毦洏洱涐湂煾爾珥珴琧痾皒睋砈砐砨硆磀礘粫而耳聏胹腭苊荋莪萼蒽蕚薾蚅蛾蝁衈袻覨訛詻誀誐誒諤譌讍讹诶谔豟貮貳贰趰軛軶輀轜轭迗迩遌遏遻邇鄂鈋鈪鉺鋨鍔鑩铒锇锷閼阏阨阸陑隭鞥頋頞頟額顎颚额餌餓餩饵饿駬騀髵魤魥鮞鰐鰪鱷鲕鳄鴯鵈鵝鵞鶚鸸鹅鹗齃齶","f":"丰乀乏乶仏付仮仹份仿伏伐伕佛佱俌俘俛俯俷俸倣偑偩偾傅傠僨僼兝兺冨冯冹凡凢凣凤凨凫凬凮分刜剕副勫匐匚匥匪厞反发吠否吩呋咈咐哛哹唪啡嘸噃坊坟坲坿垘垡垺埅堏堸墦墳夆复夫奉奋奜奮奿妃妇妋妚妢妦妨姂姇娐婏婓婔婦媍嬎嬏嬔孚孵富寷封尃屝岎岪峊峯峰崶巿帆帉幅幞幡幩府废廃廢弅弗弣彂彿復忛忿怤怫悱愤憣憤懯房扉払扶抚拂拊捀捬摓撨撫放敷斐斧方旉旊旙旛昉昐昘昲暃曊朆朌服朏杋杮枋枌枎枫柉柎柫栰栿桴桻梤梵梻棐棥棴棻棼椨椱楓榑榧樊橃橎橨檒櫠殕氛氟氾汎汸汾沣沨沷沸法泛泭洑浌浮浲涪淓淝渄渢湗溄滏滼漨澓濆濷瀪瀵瀿灃灋炃炥烦烰烽焚焤焨煈煩燌燓燔父牥犎犯狒猆猦玞玸珐琈琒琺璠瓬甫甮甶畈畉畐番疯疺疿痡痱瘋癁癈発發盕盙盽眆瞂瞓矾砆砜砝砩碸礬祓祔福禣秎秿稃稪竎竕符笩笰笲笵筏筟箙範篈篚簠籓籵粉粪粰糐糞紑紛紡紨紱紼絥綍綒綘緋緐緮縛縫繁繙纷纺绂绋绯缚缝缶缹缻罘罚罦罰罸羒羳羵翂翇翡翻肤肥肦肪肺胇胐胕腐腑腓腹膚膰膹舤舧舫艀艂艴芙芣芬芳芾苻茀范茯茷荂荴莩菔菲萉萯葍葑蒶蕃蕜蕟蕡蕧薠藅藩蘩蘴虙蚄蚠蚡蚥蚨蚹蛗蜂蜅蜉蜚蜰蝜蝠蝮蟦蠜蠭衭衯袝袱裦裶複褔襆襎襥覂覄覅覆訃訉訜訪詂誹諨諷讣讽访诽豐豧豮豶負販費賦賵賻负贩费赋赗赙赴趺趽跗踾蹯躮軓軬輔輹輻轒轓辅辐返逢邞邡郙郛鄜鄷酆酚酜醱釜釡釩鈁鈇鈖鉘鉜鋒錺鍅鍑鍢鎽鏠鐇鐢鐨鐼钒钫锋镄閥闏阀阜阝防附陚陫隫雬雰霏霻靅靊非靟韍韨頫風颫颿飌风飛飜飝飞飯飰餥餴饙饭馚馡馥馩馮駙騑騛驸髣髪髮髴鬴魴魵鮄鮒鮲鯡鰒鰟鱕鱝鲂鲋鲱鲼鳆鳧鳬鳯鳳鳺鴀鴋鴌鴔鵩鶝鶭鷭麩麬麱麷麸黂黺黻黼鼖鼢鼣","g":"丐丨个丱乖乢乹亀亁亇亘亙仠仡估伽佝佮佹侅侊供俇個倌倝傀傦僙僱光公共关冈冎冓冠冮凅凎凲刚刮刯刽刿剐剛剮割劀劊劌功勂勾匃匄匌匑匔匦匭匱卦厬厷叏古叧各吿呄告呙呱呷咁咕咣咯咼哏哥哽哿唂唃唝啒啩啯嗝嗰嘎嘏嘓嘠噶囯囶固囻国圀國圪圭坩坬坸垓垙垝垢埂埚堈堌堝堩堽塥塨墎夃够夠夬夰妫姑姟姤姯姽媯媾嫢嫴嬀孤宄官宫宮寡尕尜尬尲尳尴尶尷岗岡岣峐峺峼崓崗崞崮嶡巂工巩巬巭帰帼幊幗干幹广広庋庚庪廆廣廾弓彀彁彉彍归忋忓怪恑恠恭悹悺惃惈惯愅感愩愲慐慖慣戅戆戈戓戤戨扞扢拐拱拲挂挌挭掆掛掴掼揯搁搄搆搞搿摑摜摡摫撀撌撗擀擱攰攱改攻攼故敋敢旮旰昋晐晷暅暠更朹杆杚杛杠杲构果枴枸柑柜柧柺栝栱根格桂桄桧桿梏梗棍棝棡棺椁椝椢椩概榖榦榾槀槁槅構槓槔槨槩槪槶槹槻槼樌橄橭橰檊檜檺櫃櫊櫜櫷欟歄歌歸毂毌氿汞汩汵沟沽泒泔泴洸浭涫淈淉淦港湀溉溝滆滒滚滜滾漍漑漧潅澉濄濲瀔灌灨灮炗炚炛烡焵焹焿煱煹熕爟牨牫牯牱牿犅犵犷狗猓猤獦獷玍玕玽珖珙珪琯瑰璝璭瓂瓌瓘瓜甘畊畡疘疙疳痯痼瘑瘝癏癐癸皈皋皐皯皷皼盖盥盬盰睔睴睾瞡瞶瞽矔矸矼硅硌碽磙礶祪祮祰祴祻祼禞禬秆稁稈稒稾稿穀窐窤竿笟笱笴筀筦筶筸筻箇箉箍箛管篐篙篝簂簋簳簼粓粿糓糕糼紺絓絚絠給絯綆綱綶緄緪緱緺縆縎縞纥纲绀给绠绲缑缟缸罁罆罐罓罛罟罡罣罫羔羖羙羮羹羾耇耈耉耕耿聒聝肐肛肝股肱胍胱胳胿脵腘膈膏膕膭臌臦臩臯臵舘舸艮芉芶苟苷苽茖茛茥茩茪荄莄莞莻菇菒菓菮菰葛葢蒄蓇蓋蓕蓘蔉蔮薣藁藳虢虼蚣蚼蛄蛊蛌蛒蛫蜾蝈螝蟈蟡蠱衦衮袞袧袼袿裓裹褁褂褠襘覌規覯観觀观规觏觚觡觤觥觵訽詁詌詬詭該詿誥諽謌謴诂诖诟诡该诰谷豥豿貢貫貴賅賌賡購贑贛贡购贯贵赅赓赣赶趏趕跟跪踻躀躬躳軌軱軲輁輄輠輥輨輵轂轕轨轱辊辜迀过逛逧過遘遦邽郂郌郜郠郭酐酤釓釭鈎鈛鈣鈲鈷鉤鉻銧銽鋯鋼錁錧錮錷鍋鎠鎶鏆鐹鑵钆钙钢钩钴铬锅锆锢镉镐関閣閤閨闗關闺阁阣陒陔隑隔雇雊雚革鞈鞏鞲鞷鞼韐韚韝韟顧顾颪颳餎餜館餶餻馃馆馉馘騔騧騩骨骭骼骾高髙髸鬲鬶鬹鬼魀魐鮌鮕鮭鮯鯀鯁鯝鰔鰥鱖鱞鱤鱥鱹鲑鲠鲧鲴鳏鳜鳡鳤鳱鴐鴚鴣鴰鴿鶊鶻鷎鷱鸛鸪鸹鸽鹄鹒鹘鹳黆鼓鼔鼛龏龔龚龜龟鿍鿔","h":"丆乎乕乥乯互亥亨仜伙会佄何佪佫佷佸侯俒俰俿候倱偟傐傼僡儫儶兤兯冱冴凰函凾划剨劃劐劾化匢匫匯卉华厈厚号叿合后吙含吰吼吽呍呵呼咊和咍咟咴咶哄哈哕哗哠哬哻哼唅唤唬唿啈啝喉喊喖喙喚喛喝喤嗀嗃嗊嗐嗥嗨嗬嘑嘒嘝嘩嘷嘿噅噑噕嚄嚆嚎嚖嚛嚝嚡嚯嚾嚿囘回囫囬圂圅圚圜坏垀垎垕垬垳垾埖堚堠堭堼塃塰墴壊壑壕壞壶壷壺夥夯夻奂奐奛奤奯好妅妎姀姡姮娂娢婎婚婟婲婳媈媓媩嫨嫭嫮嫿嬅嬒嬛孈孩宏宖宦害宺寉寏寒寣寭寰屶屷屽岵岾峆峘崋崡崲嵅嵈巟帍帿幌幑幠幻廻廽弖弘弧彋彗彙彚很徊後徨徻徽忶忽怀怘怙怳恆恍恏恒恗恚恛恢恨恵悍悎悔悙患惑惒惚惛惠惶愌愰慁慌慧憓憨憾懐懳懷懽或戯戶户戸戽扈抇护抲拫拻挥捇捍换掍掝揈換揮搰搳摢摦撔撖撝撶撼擐攉攌敆斛斻旤旱昈昊昏昒昦昬晃晄晎晖晗晘晦晧暉暤暭暳暵曂曍曤曶曷會朚杭杹枑枠柇核桁桓桦梒梙梡棔椃椛楁楇楎楛楜楻榥槐槥槬槲槴槵横樺橞橫檅檓檴櫎櫘櫰欢欱歑歓歛歡殙殨毀毁毇毜毫毼氦汇汉汗汯汻沆沍沎沪河泋泓泘洃洄洉洪洹活浍浑浒浛浣浤浩浫海涆涣涥涵涸涽淏淮淴混渙渮渱渹渾湏湖湟湱溷滈滉滑滙滬滸滹漢漶漷潂潓潢潶澅澋澏澒澔澕澣澮澴濊濠濩瀈瀖瀚瀤瀫灏灝火灰灳灴炾烀烆烉烘烠烣烩烸焀焃焊焓焕焝焢煂煇煌煥煳煷熀熆熇熩熯熿燬燴燺爀爳犼犿狐狟狠狢猂猢猴猾獆獋獔獚獩獲獾玒玜环珩珲琀琥琿瑍瑚瑝璜璤璯環瓛瓠瓳甝画畫畵痐痕痪瘊瘓瘣癀癋癨皇皓皔皜皝皞皡皥皩皬盇盉盍盒眓睅睆睧睯睳睺瞺矆矐矦砉硔硘硡硴碋磆磺礉祜祸禈禍禾秏秮秳秴秽穒穔穢穫竑竓竤笏笐筕筨箶篁篊篌篕篲簄簧籇籺粐粠粭糀糇糊糫紅紇紘紦紭絎絗絙絵綄綋綔緩縠縨繉繢繣繪繯红纮绗绘缋缓缳罕羦翃翙翚翝翬翭翮翯翰翵翽耗耠耯耲耾聕肒肓肣胡胲胻脝膴臛舙航艎艧芐芔花芲苀苰苸茠茴荁荒荟荤荭荷莟获菏菡華萀萂萈萑葒葓葔葟葫葷蒊蒦蒿蔊蔛蔧蔰蕐蕙蕻薃薅薈薉薧薨藧藱藿蘅蘤蘫蘳蘹蘾虍虎虖虝號虷虹虺蚘蚝蚢蚵蚶蛔蛕蛤蛿蜖蜬蜭蝗蝴螒螖螛螜蟥蟪蠔蠖蠚衁衚衡袆袔裄褐褘褢褱覈觟觨觳訇訌訶訸詤詥詪詯話詼誨誮諕諙諢諣諱諻謊謋謞謼譀譁譓譭譮護譹譿讙讧讳诃诙话诨诲谎谹谼谽谾豁豃豗豞豢豪豲貆貈貉貛貥貨賀賄货贺贿赫趪踝軣軤輝輷轋轘轟轰轷辉迒还迴逅逥逭遑還邗邩邯郃郇郈郝鄇鄗鄠酄酣酼醐醢釪釫釬鈜鈥鉌鉮鉷銲銾鋎鋐鋘鋡錵錿鍃鍙鍠鍧鍭鍰鍸鎤鎬鏵鏸鐄鐬鐶鑅鑉鑊钬铧铪锪锽锾镬镮閄閈閎閧閽闀闂闔闠闤闬闳阂阍阓阖阚阛隍隓隳隺雈雐雗雽霍霐霟靃靍靎靏靧鞃鞎鞨韄韓韩韹頀頇頏頜頦頮頶頷顄顥顪顸颃颌颒颔颢餀餛餬餭餯餱饚饸馄馠馯駭駴駻騜騞驊驩骅骇骸骺鬍鬟鬨鬫魂魟魧魱魺魽鮜鮰鯇鯱鯶鯸鰀鰉鰗鰝鰴鱑鱟鱯鲄鲎鲘鲩鳇鳠鳸鴅鴴鴻鵆鵍鵠鶘鶡鶦鶮鶴鶾鷨鷬鸌鸖鸻鸿鹕鹖鹤鹮鹱麧麾黃黄黉黊黌黑黒鼲鼾齁齕龁龢鿰","i":"","j":"丌丩丮丯丼举久乆九乣乩乫乬亅井亟交京亰亼亽仅今介件价伋伎伒佳佶佼侥侭侰侷俊俓俭俱俴倃倔倞借倢倦倨倶倹假偈健偮偼傋傑傕傢傹僅僒僟僥僦僪僬僭僵僸價儁儆儉儌儘兓兢具兼兾冀冂冋冏军冣决冿净凈减凚几凥击刉刏刔刦刧刭刼剂剄剑剞剣剤剧剪剱剿劂劇劋劍劎劑劒劔劗加劤劫劲劵劼勁勌勣勥勪勬勮勼匊匓匛匞匠匶匷卙卩卪即卷卺卽厥厩厪及叚叝句叫叽吉君吤呁呌呟咀咎咭哜唊唧唫啹啾喈喞喼嗘嗟嘂嘄嘉嘦嘰噍噘噤噭噱嚌嚍嚼囏囝囧圾圿均坓坕坖坙坚坰垍埈埉埍埐埛埧基埾堅堇堦堺堻堿塈塉境墐墹墼壃壉壗夅夹夾奆奖奨奬奸奺妀妌妓妗姐姖姜姞姢姣姦姧姫姬姰娇娟娵婅婕婙婛婧婮婽媎媘媫嫁嫅嫉嫤嬌嬓嬧孂孑孒孓季宑家寂寄寋寖寠寯将將尐尖就尽局居屆届屐屦屨屩屫岊岌岕岠岬峜峤峧峻崌崛崨嵆嵇嵥嵴嵹嶕嶜嶠嶣嶥嶯嶻巀巈巠巨巪己巹巻巾帣幏幜幯幵幾庎庴廄廏廐廑廭建弆弜弡弪弳弶弿彅彊彏彐彑彶径徑徛徣徤徦徺徼忌忣忦怇怐怚急恔恝悈悸惊惍惎惤惧愱愳慦慻憍憠憬憰憼憿懅懏懻懼戄戋戒戔戛戞戟戢戩截戬扃扴技抅抉抸拁拒拘拠拣拮挍挗挙挢挤挶挸捁捃捄捐捔捡据捲捷掎掘接掬掲掶揀揂揃揤揪揫揭搅搛搢摎摪摷摾撃撅撟撠撧撹撿擊擑據擠擧擮擶攈攟攪攫敎救教敧敫敬敽敿斍斚斝斠斤旌旍旔旡既旣旧昅昛晈晉晋晙景晶暕暞暨暩暻曁曒曔朞机朻杢杦杰极枃枅枧架枷柩柬柾栫桀桊桔桕桝桨桱桷桾梘梜梞梮梷检棘棞椄椇椈椐椒検椵椷椾楐楗楫楬極楶榉榎榗榘榢榤槉槚槣槳槿樛樫樭橘橛橜機橶橸橿檋檕檝檞檟檢檵櫅櫤櫭櫸櫼欅欍欔欮歏歫歼殌殛殣殧殭殱殲毄毑毠毩毱毽氒江汣汫汬汮汲決沮泂泃泇泦泬泲泾洁洊洎洚津洰浃浄浆浇济浕浚浸浹浻涇涓涧涺淃淗淨済渐減湒湔湕湝湨湫湬溅溍滐滘滰漃漈漌漖漸漿潐潔潗澃澆澗澽激濅濈濜濟濬濺瀐瀞瀱瀳瀸瀽灍灚灸炅炬炯烄烥烬烱焆焌焏焗焦焳煍煎煚煛煡煯熞熦熲熸燇燋燛燞燼爑爝爴爵牋牞牮犄犋犌犍犑犗犟犱狊狙狡狤狷猄猏猳獍獎獗獥獧玃玑玖玠玦玨玪玾珈珏珒珓珔珺琎琚琻琾瑊瑐瑨瑴瑾璄璟璡璣璥璬璶瓹甲界畍畕畯畸畺畿疅疆疌疖疚疥疦疽疾痀痂痉痎痙痵瘕瘚瘠癠癤癪皀皆皍皎皦皭皲皸皹监盡監眗眷睊睑睛睠睫睷瞷瞼矍矜矝矡矩矫矯矶砄砎砛砠硷碅碊碣碱磯磵礀礁礆礍礓礛祭祲禁禝禨秔秬积秸稉稘稩稭稷稼稽穄穊積穖穚穧究穽窌窖窘窭窶竞竟竣竧竫竭競竸笄笅笈笕笳笺筋筓筥筧简箋箕箘箟箭箿節篯簊簡簥簴籍籛粔粳粷精糋糘糡糨糺糾紀紒級紟紤紧絅経結絕絜絞絭絳絶絸絹經綗継緊緘緝縉縑縳績繋繝繭繮繳繼纐纠级纪经结绛绝绞绢继绩缄缉缙缣缰缴罝罥罽羁羂羇羈羯翞翦耞耟耤耩耭聙聚聥肌肩肼胛胫胶脊脚脛脧脻腈腒腱腳腵膌膙膠膲臄臇臫臮臶臼舅舉舊舏舰艍艥艦艰艱艽芁节芥芨芰芵苣苴茄茍茎茤茧茭茮茳荆荊荐荕荚荠荩莒莖莙莢莭菁菅菊菌菤菨菫菹菺萛葁葌葏葥葪葭蒋蒟蒹蒺蓟蓳蓵蔇蔣蔨蔪蕀蕉蕑蕝蕨蕳蕺薊薑薦薺藆藉藎藠蘎蘏蘔蘜蘮蘻虀虃虠虡虮虳蚐蚗蚧蚷蛟蛱蛶蛺蜐蜛蜠蝍蝔螀螏螹螿蟜蟣蟨蟩蟭蟼蠒蠘蠞蠲蠽街衱衸衿袀袈袓袶袷袸袺裌裐裚裥裾褧褯襀襇襉襋襟襷襺覉覊見覐覚覠覬覲覵覸覺见觉觊觐角觔觖觙解觧觭觼訆計訐記訣詃詎詰誋誡誩誱諅諊諓諫謇講謭謯謹謽譎譏譑譤譥警譼譾计讥讦记讲讵诀诘诫谏谨谫谲谻豇豜豣豦豭貑貗貜賈賋賎賤賫賮賷贐贱贾赆赍赳赽趄趉趌趜趝趭趹趼跏跔跙距跡跤跲践跻跼跽踁踋踐踕踖踘踞踺踽蹇蹐蹟蹫蹶蹷蹻躆躋躤躩躸躹軍輂較輯轇轎轚轞轿较辑近进迥迦迳迹迼逈逕逫進遽邭郆郊郏郟郡郹鄄鄿酒酱酵醤醬醮醵釂金釒釼釿鈌鈞鉀鉅鉣鉫鉴鉸鉿銁銈銞銡鋏鋦鋸鋻錈錤錦鍓鍕鍳鍵鍻鎅鎆鎵鎸鏡鏩鏱鏶鐍鐎鐖鐗鐝鐧鐫鐱鐻鑇鑑鑒鑙鑬鑯鑳钁钅钜钧钾铗铰锏锔锦锩键锯镌镓镜镢镹間閰间阄阱阶际降陖陱階際隦隮隽集雋雎雞雦雧霁霵霽靓靖静靚靜靳鞂鞊鞠鞫鞬鞯鞿韀韁韉韭韮韲頚頬頰頸顜颈颉颊颎颶飓飢飬飷餃餄餋餕餞餰饉饑饥饯饺馂馑馢駃駉駏駒駕駫駶駿驕驚驥驧驹驾骄骏骥骱髻鬋鬏鬮鬾魕魝魢魪鮈鮔鮚鮫鮶鯚鯦鯨鰎鰶鰹鰿鱀鱂鱎鱭鱾鲒鲚鲛鲣鲪鲫鲸鳉鳒鳩鳮鳽鴂鴃鴡鴶鵁鵊鵋鵑鵔鵕鵘鵙鵛鵳鵴鶁鶄鶋鶌鶏鶛鶪鶺鶼鷄鷑鷢鷦鷮鷲鸄鸠鸡鹃鹡鹣鹪鹫鹶鹸鹻鹼麂麇麉麏麔麕麖麚麠黅鼰鼱鼳齌齎齏齑齟齨齽龃龣鿼","k":"丂亏亢伉佧侃侉侩俈倥偘儈儣克冚冦况凯凱凷刊刲刳刻剀剋剴剾劥劶劻勀勊勓勘匟匡匩匮匼卝卡口叩可吭咔咖咳咵哐哙哭啃喀喟喹喾嗑嘅嘳噲嚳囥困圐圦圹坎坑块坤坷垦垮垰垲埪埳堀堁堃堒堪塊塏塪墈墤墾壙壳壸壼夔夸夼奎奒妔姱娔婫媿嫝嬇孔客宼宽寇寛寬尅尡尯尻岢岲岿崁崆崐崑崫嵁嵑嵙嵦嵻嶱巋巙巜库庫康廓廤廥开彄快忹忼忾恇恐恪恳恺悃悝悾惂愒愙愦愧愷愾慨慷憒懇懖懬懭戡戣扛扝扣扩抂抗抠拡括拷挄挎挳捆控掯揆揢揩搕摃摳摼擓擖擴攷敂敤旝旷昆昿晆晜暌暟曠枯柯栞栲框桍桰梱棵楏楑楷榼槛槺樖樻檻櫆欬欳欵款欿歀歁殼氪況洘洭涃涳渇渴溃溘滱漮潉潰濶炌炏炕炣烗烤焅焜煃熴爌牁牼犐犒犪犺狂狅狜狯猑獪珂琨瑻疴瘔盔看眍眖眶睏睽瞆瞉瞌瞘瞰矌矙矻矿砊砍砢砿硁硄硜硱硻硿碦磕磡礊礚礦祵科秙稇稛稞穅穬空窛窟窠窥窺窽窾竷筈筐筘筷筺箜篑簆簣籄粇糠糩絋絖絝綑緙纊纩绔缂翗考聧聩聭聵肎肯肻胢胩胯脍腃膾臗舿艐芤苛苦莰菎萪萿葀葵蒈蒉蒯蔲蔻蕢薖藈蘬蘷虁虧蛞蜫蝌蝰衉衎袴裃裈裉裍裤裩褃褌褲誆誇誑誙課謉诓诳课豤貇貺贶趶趷跍跨跬蹞躨躻躿軖軠軦軭軻輆輡轗轲逵邝邟邼郀郐鄈鄶鄺酷醌醘釦鈧鈳鉱鉲銙銬銵鋛錓錕錹鍇鍞鍨鍷鎎鎧鏗鏮鐀鐦鑎鑛鑧钪钶铐铠铿锎锞锟锴開閌閫閸闊闓闚闞闶闿阃阔阬隗霩靠鞚鞟鞹韕頄頍頢頯顆顑顝颏颗颽餽饋馈馗騉騍騤骒骙骷骻髁髋髖髛髠髡髨髺鬠魁鮬鮳鯌鯤鱇鱠鲓鲙鲲鵟鵼鵾鶤鷇鹍黋齦龈龕龛","l":"両两临丽乐乱亂亃了亮亷仂仑令伦伶佬來例侓侖侣侶俍俐俚俩俪俫倆倈倫倮倰偻傈傫僂僆僇僗僚僯儖儠儡儢儮儱儷儸儽兣兩六兰冧冷冽凉凌凓凛凜刕列刘刢利剅剆剌剓剹剺劆劉劙力劣励劳労劽勆勎勒勞勠勴勵匲匳卢卤卵历厉厘厤厯厱厲厸厽另叻叾吏吕吝呂呖呤咙咧咾哢哩哰哴哷唎唠唡唥唳唻啉啢啦啰啷喇喨喱喽嗠嗹嘍嘞嘮嘹噒噜嚂嚕嚟嚠嚦嚧嚨嚹囄囇囉囒囕囖囵囹圇圙圝圞圥坜坴坽垃垄垅垆垏垒埌埒埓埨堎堜塁塄塛塯塱塶塷塿墚壈壘壚壟壠壢壣壨夌奁奩奱姈姥姴娄娈娌娳娽婁婈婡婨婪婯媡媹嫏嫘嫠嫪嫽嫾嬚嬼嬾孁孄孋孌孏孪孷孿寥寮寽尞尥尦屚屡屢履屪屴屸岚岦岭岺峈峍峛峢峦峲崀崂崃崊崍崘崙崚嵂嵐嵝嵧嵺嶁嶐嶗嶙嶚嶛嶺巁巃巄巒巤帘幱庐庲廇廉廊廔廖廘廩廪廫廬廲彔录彾律徕徠徿忇怜恅恋恡悋悡悢悧悷惀惏愣慄慩慮慺憀憐憥憦憭懍懒懔懢懰懶戀戮戾扐抡拉拎拢拦挒挔挘挛捋捛捞捩掄掕掚掠掳揦揧揽搂搚搮摙摝摞摟撂撈撛撩撸擂擄擥擸擼擽攂攊攋攎攏攔攞攣攦攬攭敛敹斂斄斏斓斕料斴旅旈旒旯昤昽晽晾暦暸暽曆曞曢曥曨曪曫朎朖朗朤朥朧朸李杝来林枥枦柃柆柳栁栃栊栌栎栏栗栛栳栵栾桞桹桺梁梇梠梨梩梸梾梿棂棃棆棙棱棶椂椋椤楋楝楞楼楽榄榈榔榴槞槤樂樃樆樏樐樑樓樚橉橊橑橮橯橹檁檑檩檪櫐櫑櫓櫔櫖櫚櫟櫣櫨櫪櫳櫴櫺欄欏欐欒欖欗欙欚欞欴歴歷殓殮毟氀氇氌氯氻沠沥沦沴泐泠泪泷泸泺洌洛洜洡流浏浖浨浪浬浰浶涖涙涝涞涟涼淋淕淚淥淩淪淶渌湅湰湸溂溇溓溜溣溧滝滤滥滦滷漉漊漋漏漓漣漤漯漻潋潞潦潾澇澑澛澜澟澧澪澰濂濑濓濫濼濾濿瀂瀏瀘瀝瀧瀨瀬瀮瀲瀶瀾灅灆灓灕灠灡灤灵炉炓炩炼烂烈烙烮烺焒焛煉煭熑熘熝熡熮燎燐燗燣燫燯燷爁爄爈爉爎爏爐爒爖爛爤爦爧牢犁犂犖犡犣狑狫狸狼猁猍猎猟猡獜獠獵獹玀率玈玏玲珋珑珕珞珯琅理琉琌琍琏琜琭琳瑓瑠瑬瑮瑯璃璉璐璘璙璢璷璼瓃瓅瓈瓎瓏瓐瓑瓓瓥瓴甊甐甪畂畄留略畧畱畾疁疄疗疠疬痢痨痳瘌瘘瘤瘰瘺瘻療癃癅癆癗癘癛癝癞癧癩癳癴癵皊皪盝盠盧盭眬睐睖睙睝睞睩瞜瞭瞵矋矑矓砅砬砱砳砺砻砾硉硓硠硦硫硵碄碌碐碖磂磊磏磖磟磠磥磮磱磷磿礌礧礨礪礫礰礱礲礷礼祣祾祿禄禮禲禷离秝秢稂稆稐稑稜稤穋穞穭穲窂窷窿竂竉立竛竜竰竻笠笭笼笿筙筣筤箂箓箖箩箻篓篢篥篭篮篱簍簏簕簝簩簬簵簶簾籁籃籙籚籟籠籢籣籨籬籮类粒粝粦粩粮粱粴粶粼糎糧糲糷累紷絡絫絽綟綠綡綸綹綾緉緑練縭縲縷縺繂繗繚繿纇纍纑纙纚纜纝纞纶练络绫绺绿缆缕缡缧缭罍罏罖罗罱罶罹羀羅羉羚羷羸翋翎翏翴翷老耂耒耢耣耧耬耮聆聊聋联聗聨聫聮聯聾肋胧胪脔脟脶脷脸脼腀腂腊腡膂膋膐膔膟膢膦膫臁臈臉臘臚臝臠臨舮舲舻艃艆艛艣艪艫良艻芦苈苓苙茏茘茢荔荖荦荲莅莉莨莱莲菈菉菕菞菱菻萊萝萰落葎葻蒌蒗蒚蒞蒥蓅蓈蓏蓝蓠蓢蓤蓮蓼蓾蔂蔆蔍蔞蔹蔺蔾蕌蕗蕯蕶蕾薐薕藍藔藘藜藞藟藰藶藺藾蘆蘝蘞蘢蘦蘭蘱蘲蘺蘽蘿虂虆虊虏虑虜蚸蛉蛎蛚蛠蛯蜊蜋蜡蜦蜧蜽蝋蝲蝷蝼螂螊螰螺螻蟉蟍蟟蟧蟸蠃蠇蠊蠝蠟蠡蠣蠦蠪蠫蠬衑袊裂裏裗裡裢裣裬裲裸褛褳褴褵褸襕襝襤襰襱襴襽覙覝覧覶覼覽览觮觻詅詈誄誏諒論謢謧謰謱譋讄讈讕论诔谅谰豂豅豊貍賂賃賚賴賿贚赁赂赉赖赲趔趢跉跞路踉踚踛踜蹓蹗蹘蹥蹸蹽躏躐躒躘躙躝躪躴躶躼軁軂軨輅輌輘輛輪輬轆轑轔轠轢轣轤轥轮轳轹辂辆辌辘辚辢辣辽连迾連逦逨逯逻遛遱遴遼邋邌邏邐邻郎郒郘郞郦郲鄝鄰鄻酃酈酪酹醁醂醨醪醴醽里量釐釕釠鈩鈴鉝銇銠銮鋁鋃鋝鋢鋫鋰鋶錀錂錄錅錑錬録錴錸鍄鍊鎌鎏鎘鎦鎯鏀鏈鏍鏐鏕鏤鏧鏫鏴鏻鐂鐐鐒鐪鐮鐳鑗鑘鑞鑢鑥鑨鑪鑭鑸鑼鑾钄钌铃铑铝铹铼链锂锊锍锒锣镂镏镙镠镣镥镧镭镰镴镽閝閬閭閵闌闾阆阑阞阾陆陇陋陯陵陸隆隣隴隶隷隸雒雡離雳零雷霊霖霗霛霝霤露霳靁靂靇靈靋鞡鞻韊韷領頛頪頱頼顂類顟顱顲颅领颣颲飀飂飅飉飗餾饠饹馏馿駖駠駱駵駺騄騋騮騼騾驎驑驘驡驢驪驴骆骊骝骡髅髎髏髗髝鬁鬎鬑鬛鬣鬸魉魎魯魲魿鮤鮥鮱鯉鯏鯠鯥鯩鯪鯬鯻鰊鰡鰱鰳鱗鱧鱩鱱鱲鱳鱸鱺鲁鲈鲡鲢鲤鲮鳓鳞鳢鳨鴒鴗鴷鴼鵅鵉鵣鵦鵱鵹鶆鶹鷅鷚鷜鷯鷺鸁鸓鸕鸗鸝鸞鸬鸰鸾鹂鹠鹨鹩鹭鹵鹷鹿麍麐麓麗麜麟麢麳黎黧黸鼺齡齢龄龍龒龓龗龙龻鿄鿌鿲鿶鿾","m":"丏么乜乮买亩仫们佅佲侎侔們偭傌僈僶儚免兞冃冇冐冒冕冖冞冡冥冪冺凂凕凩刡劘劢劰劺勄勉勐勔募勱卖卯吀吂名吗呅呣命咩咪哞哤哶唛唜喕喵嗎嗼嘛嘜嘧嘪嚒嚜嚤嚩嚰圽坆坶垊埋堥堳塓塺塻墁墓墨墲売壾夘夢夣妈妙妹妺姄姆姏姳娏娒娩婂媄媌媒媔媚媢媺媽嫇嫚嫫嫲嫹嫼嬍嬤嬵嬷孊孖孟孭宀宓宻密寐寞尛尨屘岷峁峔峚崏嵄嵋帓帞帽幂幎幔幕幙幦幪幭庅庙庬庿廟弥弭彌徾忙忞怋怽恈恾悗悯悶惽愍愐愗慏慔慕慜慢慲憫懋懑懜懞懡懣懱懵戂戼扪抹抺抿拇挴捪捫掵掹描搣摩摱摸摹擝擟擵攗攠敃敉敏敯旀旄旻旼明昧昩昴暋暓暝暪暮暯曚曼朙朦木末朰杗杣杧杩杪枆枚枺某柕栂梅梦棉椚椧楘楙楣楳榓榠榪槑槾樒樠模橅橗檬檰櫁櫋櫗歾歿殁母毎每毛毣毪毷氁氂氋民氓汅汒汨沐沒沔沕没沫沬沵泌泖泯洠洣洺浝浼淧淼渑渳渵渺渼湄湈湎湐湣満溕溟溤滅满滵滿漞漠漫漭潣澠澷濔濗濛濹瀎瀰灖灭炑烕焖煝煤熐熳燘燜爅爢牟牡牤牦牧牳牻犘犛犸狇狵猕猛猫猸猽獁獌獏獴獼玅玛玧玫珉珻琘琝瑁瑂瑉瑪璊瓕瓾甍甿畆畒畝畞畮痗痝痲痻瘼癦皃皌皿盟目盲盿眀眄眇眉眊眛眜眠眫眯眳眸眽眿睂睌睦睰睸瞀瞄瞇瞐瞑瞒瞙瞞瞢瞴矀矇矈矊矏矒矕矛码砇砞砪硥硭碈碼磨礞礣礳祃祕祙祢禖禡禰秒秘秣穆穈竗笀笢笷笽篃篎篾簚簢米粎粖糆糜糢糸絈絻綿緍緜緡緢緬緲縵縸縻繆纆绵缅缈缗缦缪罞罠罵羃羋美耄耱胟脄脈脉脒脢腜腼膜臱艋艒艨芇芈芒芼苗苜苠苺茂茅茆茉茗茫茻荬莈莓莔莫莯莽莾菛萌萺葂葞葿蒙蒾蓂蓦蓩蔄蔑蔓蔝蔤蔴蕄蕒薎薶藌藐藦蘉蘑蘪蘰蘼虋虻蚂蚞蛑蛖蛨蛮蜜蜢蝐蝒蝞蝥蝱螞螟螨蟆蟇蟊蟎蟒蟔蠎蠓蠛蠠蠻衇衊袂袤袮襔覒覓覔覕覛覭觅詸詺謀謎謐謨謩謬謾谋谜谟谧谩谬貃貊貌貓貘買貿賣贸跊踇踎躾軞迈迷遤邁邈邙郿鄍鄚鄤鄮鄳鄸酕酩酶醚醾醿釄釯鈱鉚鉧鉬鉾銆銘銤鋂鋩錉錨錳鍆鍪鍲鎂鎇鎷鏋鏌鏝鑖钔钼铆铓铭锚锰镁镅镆镘镾門閁閅閔閩门闵闷闽陌雮霂霉霡霢霥霾霿靀靡面靣靺鞔鞪韎顢顭颟饃饅饛饝馍馒馬駡駹驀马骂髍髦髳鬕鬗鬘鬽魅魔魩魹鮸鯍鯭鰢鰵鰻鱙鱴鳗鳘鳴鴓鴖鴾鶓鶜鶥鷌鷶鸍鸏鸣鹋鹛鹲麊麋麛麥麦麪麫麰麵麺麻麼麽麿默黙黣黴黽黾鼆鼏鿏鿹鿺","n":"乃乪乸伮伱伲佞你侫侬侽倪倷倿傉傩儂儗儜儞儺儾內内农凝努匘匿卄南吶呐呢呶咛哖哝哪唸啂啮喃喏喦嗫嗯嗱噛噥嚀嚙嚢囁囊囓囔囜囡圼坭垴埝埿堄堖夒奈女奴奶奻妞妠妮妳姩娘娚娜娞婗婻嫋嫐嫟嫩嫰嬝嬢嬣嬭嬲嬺孃孥孬孴孻孼孽宁寍寕寗寜寧尼尿屔屰峱嵲嶩嶭巎巕帇年廼廿弄弩念忸怒怓怩恁恧恼您悩惄惗惱愞愵憹懦懧戁扭抐抩抳拈拏拟拧拰拿挊挐挠挪挵捏捺捻掿揇揑搙搦搻摨摰撓撚撵擃擬擰攆攮敜旎昵晲暔暖暱曩朒枏枿柅柟柠柰梛棿楠榒槈槷樢橠橣檂檷檸檽櫱欁欜氖氝氞氼汼沑泞泥浓涅涊淖淣淰渜渿湳湼溺澝濃濘灢炄焾煖煗煵熋燶牛牜狃狔狞猊猱獰獳獶獿瑙甯男畘疒疓疟痆瘧癑眤眲睨矃砮硇硸碙碯碾禯秊秜秥秾稬穠穤笝笯篞簐籋籹籾糑糥糯糱糵納紐縌繷纳纽羺耏耐耨聂聍聣聶聹聻肭胒胬能脌脑脓脮脲脳腇腉腝腦腩腻膩膿臑臡臬臲艌艿苧苨苶茑莥莮菍萘萳蒳蔦蔫蕽薴薿蘖虐蚭蛲蜺蝻螚蟯蠥蠰衂衄衲袅袦裊褦褭襛觬訥詉誽諵諾譊譨譳讘讷诺豽貀貎赧跈跜踂踗踙蹃蹍蹑蹨躎躡軜輗輦辇辗農辳迡迺逆逽遖那郍郳酿醲醸釀釢釹鈉鈕鈮錗錜錼鎒鎳鎿鐃鐞鑈鑏鑷钀钕钠钮铌铙锘镊镍镎閙闑闹陧隉隬难難雫霓靵靹顳颞餒餪饢馁馕馜駑驽鬞鬡鬧魶鮎鮾鯘鯢鯰鲇鲵鲶鳥鵇鸋鸟麑黁黏鼐齈齉齧齯鿭","o":"偶吘呕哦喔嘔噢塸怄慪櫙欧歐殴毆沤漚熰瓯甌筽耦腢膒蕅藕藲謳讴鏂鴎鷗鸥齵","p":"丕丿乒乓仆仳伂伓伾佩俖俜俳倗偏僄僕僻冸凭凴判刨剖剻剽劈勡匉匍匏匹厐厖叛叵呠呯呸咅咆品哌哣啤啪喯喷嗙嘌嘙嘭噗噴噼噽嚊嚬嚭囨圃圑圤圮坡坪坯垉埔埤培堋塀塳墣壀奅妑姘姵娉娝娦婄婆媥媲媻嫎嫓嫔嫖嫳嬪尀屁屏屛岥岯岶岼崥嶏帊帔帕帡帲幈幋平庀庖庞廹弸彭彯彷徘徬徱怌怕怦恲悂慓慿憉憑憵扑批抔抙抛抨披抷拋拍拚拼挷捊捧掊排掱掽揊搫撆撇撲擈擗攀攴攵敀斾旁旆旇旚昢普暜暼曝朇朋朴杷枇枰柸桲梈棑棚椖椪楄楩榀槃槰樥樸檏檘櫇歕殍毗毘毞毰氆氕汖沗沛沜泊泙泡泮泼洀洦洴派浦浿涄淎淜淠渒湃湓溌溥溿滂漂漰潎潑潖潘潽澎澼濮瀊瀑炇炋炍炐炮炰烞烳烹焩焷熢爬爮爿片牉牌牝犃犏犤犥狉狍狓猅獛玭玶珀珮琕琵琶璞瓢瓫瓶甁甓甹畔畨疈疋疱疲痞癖皅皏皤皫皮皰盆盘盤盼眅睥瞟瞥瞨矉砒砯砰砲破砶硑硼碰磇磐磞磻礔礕礗礟礮票秛秠稝稫穙穦竮竼笸筢箁箳篇篣篷篺篻簈簰簲粕紕縏縹纀纄纰缥缾罴羆翍翩翲翸耚耪聁聘聠肧肨肶胓胖胚胮胼脬脯脴脾腁腗膍膖膨舖舗舥舽艵芃芘苉苤苹荓莆莑菐菩萍萠萢葐葡葩蒎蒪蒰蒱蒲蓜蓬蓱蔢薲薸蘋蘕蚍蚲蚽蚾蛢蜱螃螵螷蟚蟛蟠蠙蠯衃袍袙袢裒裴裵褜襻覑覫詊評諀諚諞諩謈譜譬评谝谱豼豾貔貧貵賆賠贌贫赔趴跑跘跰踫蹁蹒蹣蹼軯軳軿輣輧輫轡辔辟迫逄邳郫郱鄱配酦酺醅醗醥釙釽鈚鈹鉕鉟銔銢鋪鋬錃錇錋錍鍂鎃鎜鏷鏺鐅鐠鑝鑻钋钷铍铺锫镤镨閛闝闢阫阰陠陪陴雱霈霶霹鞄鞶韸韼頖頗頩頻顠顰颇频颦飃飄飘馪馷駊駍駓駢騈騗騙騯驞骈骗骿髬髼鬅鬔魄魒魮魸魾鮃鮍鯆鲆鲏鳑鴄鵥鵧鵬鶣鷿鸊鹏麃麅麭鼙龎龐","q":"七且丘丠丬乔乞乾亓亝亲仟仱企伣伹佉佢佥佺侨侵俅俏俔俟倛倩倾偂傔傾僉僑僛僺儙儝儬兛全其冾凄凊凵切刋刞券前剘剠劁劝劬勍勤勧勸匤匧区區千卭却卻卿厒厺去取叴吢吣启呇呚呛呮呿咠唒唘唚唟唭唴啓啔啟啳喬嗆嗛嗪嗴嘁嘺噐噙器囚囷圈圊圏圱圲圶圻坅坥坵埁埆埢埥埼堑塙塹墏墘墙墝墧墻墽壍夋夝夡奇奍契奷妻妾姾娶娸婍婘婜媇媊媝嫀嫱嫶嬙嬱孅孉孯宆宭寈寑寝寢寴屈屺岂岍岐岒岓岖岨岴峑峠峭峮崅崎崷嵌嵚嵜嵪嵰嶇嶈嶔巏巧巯巰帢帩帬帺幧庆庈庼廎廧弃弮強强忂忔忯忴怯恘恮恰恷悄悏悓悛悫悭悽情惓惬惸愀愆愘愜愨愭慊慤慬慳慶慼慽憇憈憌憔憩懃懄懠戕戗戚戧戵扏扦扲抋抢抾拑拤拪拳挈捦捿掅掐掑掔掮揵揿搇搉搝搴搶搼摖撁撬撳撽擎擏擒攐攑攓攲敲敺斉斊斨斪斳旂旗昑晴晵暒暣曲朅朐期权杄杞枪柒栔栖桏桤桥桼梂梫棄棈棊棋棨棬棲棾椌椠椦楸楾榩榷榿槍槏槗槧槭樈権樯樵橇橋橩橬檎檠檣檱檶檾櫀櫏櫦櫵權欋欠欦欫欺欽歉歧歬殎殏殑殸殻毃毬氍气気氢氣氫氰求汓汔汘汧汱汽沁沏泅泉泣洤洯洽浀浅浗淁淇淒淭淸淺清渞渠湆湇湭湶溬溱漀漆漒潛潜澿濝濪濳瀙灈灊炁炔炝烇焪焭煀煢煪熍熗燆燩爠牄牆牵牶牷牽犈犞犬犭犰猉猐獇玂玌玘玱珡球琦琪琴琷琹琼瑔瑲璂璆璖璚璩瓊瓗瓩甈甠畎畦疧痊瘸瘽癄癯癿皘皳皵盀盚盵睘瞏瞧瞿矵砌硂硈硗硚硞确碁碃碏碕碛碶確碻磜磧磩磬磲磽礄礐礭祁祇祈祛祺禥禽秋秌秦穐穕穷穹窃窍窮竅竆竊竏竒竘竬笉笡笻筁筇筌签箐箝箞箧篋篍篏篟篬簯簱簽籏籖籡籤籧粁粬粸糗紌紪紶絇絟絿綅綣綥綦綨綪綮綺緀緁緧縓縴繈繑繦繾纃绮绻缱缲缺缼罄罊羌羗羟羣群羥羫羬羻翑翘翹耆耝耹聺肍肵肷胊胠脐脥腔膁臍臞臤舼艢艩芊芎芑芞芡芩芪芹苆苘茕茜茾荃荍荞莍菃菣菦菬菳萁萋萕萩葋葜葝葲葺蒛蒨蓲蔃蔳蔷蕁蕎蕖蕲薔藄藑藒藭藮藽蘄蘒蘠蘧虇虔虬虯蚈蚑蚔蚙蚚蚯蛆蛐蛣蛩蛪蛬蛴蛷蜝蜞蜣蜷蜸蜻蝤蝵蝺螓螧螶螼蟗蟝蟿蠄蠐蠤蠷蠸蠼衐衢衾袪裘裙裠褀褄褰襁親覰覷覻觑觓觠觩訄訅訖詓詘詮誚誛誳諆請諐諬諿謒謙謦譙譴讫诎诠诮请谦谯谴谸豈賕赇起赹赾趋趞趣趥趨趫趬跂跄跒跧跫跷踍踑踡踥蹊蹌蹡蹺躈躣躯軀軝軡軥輇輕輤轻辁迁迄迉迲逎逑逡遒遣遷邔邛邱郄郪郬郻鄡鄥酋酠醔醛釚釥釮釺釻鈆鈐鈙鈫鉗鉛銎銓銭銶鋟錆錡錢鍥鍫鍬鎗鏘鏚鏲鏹鐈鐉鐑鐰鑋鑓鑺钎钤钦钱钳铅铨锓锖锜锲锵锹镪镼閴闃闋闎闕闙阒阕阙阡阹陗雀雂雃霋靑青靘靬靲鞐鞒鞘鞦鞧鞩鞽韆韏韒頃頎頝顅顉顦顴顷颀颧駆駈駩駸騎騏騚騝騡騫騹驅驱骎骐骑骞骹髂髚髜髷鬈鬐鬜鬝鬵鬿魌魼鮂鮼鯄鯕鯜鰁鰌鰍鰜鰬鰭鰸鰽鱋鲭鲯鳅鳈鳍鳹鴝鵭鵮鵲鵸鶀鶈鶖鸜鸲鹊鹐鹙麒麡麮麯麴麹黔黚黢黥鼁鼜鼩鼽齊齐齤齲龋龝","r":"乳人亻仁仍仞仭任侞偄偌傇儒儴入冄冉冗刃刄勷厹叒叡呥嗕嘫嚅嚷囸坈堧壌壖壡壤壬如妊姌姙娆婑媃媆媣媶媷嫆嬈嬫嬬孺宂宍容屻岃峵嵘嵤嵶嶸嶿巆帤弱忈忍忎惹懹戎扔扖扨扰挼捼揉搈搑撋擩擾攘日曘曧朊朲杁杒枘染柔栄栠栣桇桡桵梕棯楉楺榕榮榵橈橍橤橪毧氄汝汭洳润渃渘渪溶溽潤濡瀜瀼热烿焫然煣熔熱燃燸爃爇爙牣狨獽珃瑈瑌瑞瑢瓀瓇瓤甤睿瞤碝礝礽祍禳禸秂秹稔穁穃穣穰筎箬篛粈糅紉紝絍絨綛緌緛縙縟繎繞繠纕纫纴绒绕缛羢耎肉肕肗肜肰腍腬膶芢芮芿苒若茙茸茹荏荛荣荵葇葚蒅蒘蒻蓉蓐蕊蕋蕘蕠蕤薷蘂蘃蘘蚋蚦蚺蜹蝚蝡蝾融螎蠑蠕衻衽袇袡袵袽褣褥襓襦訒認譲讓认让讱蹂躟躵軔軟軵輭輮轫软辱辸遶邚鄀鄏醹釰鈓鈤銋銣銳鋭鍒鎔铷锐镕閏閠闰阮陾隢靭靱鞣韌韖韧顬颥飪餁饒饪饶馹駥騥驲髥髯髶鬤魜鰇鰙鰯鱬鳰鴑鴽鵀鶔鶸","s":"丄三上世丗丝丧书乨乭乷乺亊事亖亗什仐仕仨伞伤伸似佀佘使侁侍価侸侺俕俗俬倏倐倠倯倽偗傁傃傓傘傞傱傷傻僐僧僳僿儍儩儵兕兘兟兽冟凁凇凘删刪刷刹剎剡剩剰剼劭势勝勢勺匙匴十卅升卋卛卲厁厍厙厦厮厶叁双収叓叔受叜叟史司吮呏呞呩呻咝咰哂哨哸哾唆唢唦售唰唼商啑啥啬善喢喪嗇嗉嗍嗓嗖嗜嗣嗦嗩嗮嗽嗾嘇嘥嘶噝噬噻囌四圣圸垧垨埏埘埣埽堔塐塑塒塞塽塾墅墒墠墡墭士壭声壽夀夊夙失奢奭妁妽始姍姒姗姝姺姼娀娋娑娠娰婌婶媞媤嫂嫊嬕嬗嬘嬸孀孇孙孠孫孰守宋实実审室宩宷宿寔實審寺寿射尌少尗尙尚尸屍屎属屬山屾岁峕峷崧崼嵊嵗嵩嵵嵷巳市帅师帥帨師帴帹幓庶庺庻廀廈廋廝弎式弑弒弞弰弽彡徥忕忪怂思怷恀恃恕恖恦悚惢愢愫愬愯愼慅慎慑慡慫慯慴憟憴憽懎懾戍戺所扄扇手扌扟扫抒拭拴拾挱挲挻捎捒捜损捨掃授掓掞掻揌揓損搎搔搜搠搡搧摂摄摅摉摋摍摔摗摵撒撕擅擌擞擻攄攝收敒散数數敾斘斯施旓旞时旹昇昚是昰時晌晒晠晱暏暑暛曋曑曙曬書曻朔朮术杀杉束杫杸松枀枡枢枩枾柖柗柛柵柶柹柿栍树栓栜栻桑桒桫桬梀梢梥梭梳森棽椫椮椹楒楤榁榊榝榡榫榯榹榺槂槊槡槮樉樎樕樞樧樹樿橓橚橳橾檆檖檧檨櫒櫢櫯欆欇欶歃歙歚歮歰歲歳死殅殇殊殐殤殳殺毢毮毵毶毸毹毺毿氉氏氠水氵氺汕汜沈沙沭泀泗泝泤泧泩洍洒洓洬浉浽涁涉涑涗涘涚涩涭涮涻淑淞深渉渋渖渗渻湜湤湦湿溑溞溡溮溯溲溸溹溼滖滠滲滳漡漱漺潄潚潥潬潲潵潸潻澀澁澌澍澘澨澻濇濉濍濏濕濖瀃瀋瀒瀡瀭灀灄灑灗炶炻烁烒烧焂焺焼煔煞煫煶煽熌熟熣熵燊燍燒燧爍爽牭牲犙狌狦狩狮狲狻猀猞猻獀獅獡獣獸玊玿珄珅珊珟琐琑琗琞瑟瑡瑣瑹璅璛璱璲璹瓍甚生甡甥甦甧甩申畬畲疎疏疝痁痠痧痩瘆瘙瘦瘮瘶瘷癙盛省眂眎眒眘眚眡眭睃睄睒睗睟睡睢瞍瞚瞫瞬矂矟矢矤矧石砂砕砷硕硰硹碎碩碿磃磉磰礵示礻社祀祏祘神祟祱祳禗禠禩禭私秫稅稍税稣穂穌穑穗穟穡穯穼窣竍竔竖竢竦竪笇笋笘笙笥笶笹筍筛筭筮筲箑算箰箾篩簁簌簑簔簛簨簭簺籂籔籭籶籸粆粛粟糁糂糝糣糤糬糹紓紗素索紳紹絁絉絲綀綏綤綬緔緦縄縔縤縮縿繀繅繐繕繖繩繬繸繺纟纱纾绅绍绥绱绳绶缌缩缫缮罙罧署罳羧羴羶翜翣耍耜耸聖聲聳肂肃肅肆肾胂胜脎脠脤脽腎腧腨腮膄膆膳膸膻臊舌舍舎舐舒舓舜舢艄艏艘艭色芍芕芟苏苕苫苼荗荪荽荾莎莏莘莤莦莳菘菽萐萨葠葰葹蒁蒐蒒蒔蒜蒴蓀蓃蓍蓑蓡蔌蔎蔏蔘蔬蔱蕂蕣蕬蕱蕵蕼薓薞薥薩薮薯藗藪藷蘇蘓虄虒虪虱虵虽蚀蛇蛥蛳蛸蜀蜃蜄蜙蜤蜶蝕蝨螄螋螦螪螫蟀蟖蟮蟴蟺蠂蠴術衫衰袑裋裑裞裟裳褨褬褷襂襚襡襩襫襹視覗覢覾视觞觢觫觴訕訟訠設訯訴訷試詩詵誓誜誦說説誰誶諗諟諡謆謖謚謪譅識譝譢譱讅讪讼设识诉试诗诜说诵谁谂谇谉谡谥豉豎豕貄貰貹賒賖賞賥賸賽贍贖贘贳赊赎赏赛赡赦赸趖趚跚跾踈蹜躠身軕軗軾輋輎輸轖轼输辻述送适逝速逤遀遂遈遡適遬遾邃邖邥邵邿鄃鄋鄯酥酸酾醙釃釈释釋釤釲釶鈒鈰鈶鈻鉂鉃鉇鉈鉎鉐鉥鉰鉽銏銫銯銴鋉鋖鋠錰鍟鍦鍶鎈鎍鎖鎙鎟鎨鎩鎪鎹鎻鏁鏉鏒鏣鏯鏼鏾鐁鐆鐥鐩鑜鑠钐钑铄铈铩铯锁锶锼閂閃閊閐閖閪閯閷闩闪阩陎陕陝陞陹隃隋随隡隧隨隼雖雙雭霎霜靸鞖鞝韘韢韶順頌頣顋顙顺颂颡颯颵颸颼颾飋飒飔飕食飠飤飧飱飼飾餗餙餝餸餿饊饍饣饰饲馊馓首馺駛駟駪駷騇騒騦騪騷騸騻驌驦驶驷骕骚骟骦髄髓髞髾髿鬆鬊鬖鬙鬺魦魫鮖鮛鮹鮻鯂鯅鯊鯋鯓鯴鯵鰓鰘鰠鰣鰤鰰鰺鱐鱓鱔鱢鱪鱰鲥鲨鲹鲺鳃鳋鳝鳲鳾鵢鵨鵿鶐鶳鶽鷞鷥鷫鸘鸤鸶鹔鹴麝黍鼠鼡鼪鼫鼭鼶龵鿃","t":"乇亠亭他仛仝伖体佗佟佻侂侤侹侻俀倎倓倘倜偍偒停偷偸傏傝傥僋僓僣僮儓儯儻兎兔兲冭凃凸剃剔剸劏勭匋厅厗厛台叹同吐吞听呑呫咃咜咷哃唋唐唺唾啍啕啺啼嗁嗵嗿嘆嘡噋嚃嚏嚔嚺团団囲図囼图圕圖圗團土圡圢坉坍坛坣坦坨坮埮堂堍堗堶塌塔塗塘塡填墖墰墵壇壜天太夲夳头套她妥妵娗娧婒婖婷婾媠媮嫍嫷嬥嬯孡它宊宨尵屇屉屜屠屯岧岮岹峂峝峹崉崹嵉嵞嶀帑帖幍幐庁庝庣庩庭庹廜廰廳廷弚弢彖彤彵徒徲忐忑忒忝忲忳态怗怢怹恌恬恸悇悌悐悿惔惕惖惿慆態慝慟慱憅憛憳憻戃戻托扡投抟抬拓拕拖挑挞挩挮挺捅捈捝捸掏探掦推掭提揥揬搨搪搯搷摊摥摶撻擡擹擿攤敨斢旫旲旽昙晀晍晪暺暾曇曈曭替朑朓朜朣杔条枱柝桃桐桯桶梃梌條梯梼棠椭楕楟楴榃榙榳榶榻槄槖槫樋樘樤橐橖橢橦橽檀檮檯檲歎歒殄殢毤毯毻毾氃氽汀汑汢汤汰沰沱沲沺泰洟洮浵涂涋涏涒涕涛涶涾淌淘淟添渟湉湍湠湥湪湯溏溙溚溻滔滕滩漙漛漟漽潭潳潼澾濌濤灘炭炱炲炵烃烔烫烴烶焞煓煺煻熥燂燑燙燤爣牠特犝狏狧狪猯獞獭獺珽琠瑅瑫瑭璮璳瓋瓲甛甜田町甼畋畑畠畽疃疼痋痌痑痛痜痰痶瘏瘫癱盷眮眺睓睼瞳矘砣砤砼碢碮碳碵磄磌磹祂祒祧祹禟禢禵禿秃秱稊稌穨突窕窱窴童笤筒筡筩筳箈箨篖篿籉籊籐籘籜粏粜粡糃糖糛糰糶紏紽絛絩統綂綈綉綎綯緂緰緹縚縢縧统绦绨绹缇罈罎罤羰耓耥聎聑聤聴聼聽肽胋胎脁脡脦脫脱腆腯腾腿膅膛膧膯臀臋臺舑舔舕舚舦艇艼芀芚苐苔茼荑荼莌莛莵菟菭菼菾萄萔萚萜葖葶蒤蓎蓚蓨蓪蓷蕛薙薚薹藤藫藬蘀蘈蘣虅蚒蛈蛻蜓蜕蜩蜪蝏蝪蝭螁螗螣螳蟘衕袉袒袥裪裼褅褆褖褟褪襢覃覜覥觍討託詜詷誂誊誔誻談諪謄謕謟譚譠譶讨讬谈谭豘豚貒貚貣貪貼賟賧贪贴赨赯趒趟趧趯趿跅跆跎跳跿踏踢踼蹄蹆蹋蹏蹚蹪蹹躢躰躺軆軘轁迌迢迯迱退逃透途逖通逷遆遝遢邆邒邰郯鄌酞酟酡酮酴醄醈醍醓醣醰釷鈦鈯鈿鉄鉖鉭鉵銅銕銻鋀鋚鋱鋵鋾錔錟錪錭鍎鍗鍩鍮鎕鎥鎲鏄鏜鐋鐡鐵钂钍钛钭钽铁铊铜铴铽锑锬镋镗閮闐闒闛闥闧闼阗陀陁陶隚隤霆霕霯靔靝靦鞀鞉鞓鞗鞜鞱鞳鞺韜韬頭頲頹頺頽顃題颋颓题颱飥飩飳飸飻餂餇餤餮餳餹饀饄饕饦饧饨馟馱駄駘駝駞駣駦駼駾騊騠騨騰驒驖驝驣驮驼骰骵骽體髫髰鬀鬌魋魠魨鮀鮐鮙鮦鮧鮷鯈鯷鰖鰧鰨鰷鲀鲐鲖鲦鳀鳎鴕鴩鴫鴺鵌鵎鵚鵜鵵鶗鶙鶟鶶鷆鷈鷉鷋鷏鷒鷤鷵鷻鸵鹈黇黈黗鼉鼍鼗鼞鼟鼧鼮鼵齠龆鿎鿬鿳鿸","u":"","v":"","w":"万丸为乄乌五亡亹亾仴仵仼伆伍伟伪位佤侮俉倇倭倵偉偎偓偽僞儛儰兀兦刎刓剜剭务劸務勜勿匁午卍卐卧卫危卼厃叞吳吴吻吾呉呒呜呡味咓哇唍唔唩唯啎問喂喎喡喴嗗嗚嗡嗢囗围圍圩圬坞埦塆塕塢塭墛壝壪外夞奣奦妄妏妧妩委威娃娓娪娬娲婉婐婠婺媁媉媙媦媧嫵完宛寤寪尉尣尩尪尫尾屋屗屲屼岉岏峗峞崣崴嵍嵔嵡嵨嵬嶶巍巫帏帵帷幃幄庑廡弙弯彎彣彺往徃徍徫微忘忟忢忤忨怃悞悟悮惋惘惟愄愇慰憮懀戊我扤抆抏挖挝挽捂捖捤捥捰捾揋握揻揾搲搵摀撱撾擭攚攨敄文斖斡无旺旿昷晚晤晥晩晼暀暐暡望朢未杇杌杤枂枉桅桽梚梧梶棢椀椲椳楃楲榅榲橆欈歍武歪殟毋汍汙汚污汪汶沃沩洈洖洧洼洿浘浯涠涡涴涹渂渥渦渨温渭湋湾溈溛溦溩溫滃漥潍潕潙潫潿澫濣濰濻瀇瀢灣炆炜為烏烓烷焐無焥煒煟煨熃熓熭燰爲物牾犚犩猥猧猬王玝玟玩玮珳珷珸琓琟琬瑋瑥瑦璏璑璺瓁瓦瓮甒甕畏畖畹痏痦痿瘒瘟癓皖盌盳睕瞃瞈瞣矹砙硊硙硪碔碗碨磈磑祦禑稳穏穩穵窊窏窝窩窪窹竵笂箼粅紈紊紋綩維綰網緭緯縅繧纨纬纹维绾罋网罒罔罻翁翫聉聞聬肟肳胃脕脗脘腕腛腲腽膃臒臥舞艉芄芛芜芠芴苇苿茣荱莁莣莬莴菀菋菵萎萖萬萵葦葨葳蒍蓊蓶蔚蔿蕪蕰蕹薇薍薳藯蘁蘶蚉蚊蚟蛙蛧蜈蜗蜲蜼蜿蝄蝛蝟蝸螉螐螡螱蟁蟃蟱衛衞袜褽襪覣覹詴誈誣誤誷諉謂譕讆讏诬误诿谓豌豱貦贃贎踒踓踠躌躗躛軎輐輓輞輼轀轊辋辒迋迕违逜逶違邬邷郚鄔鄬醀鋄鋈鋔錽鍏鍡鎓鎢鎫鎾鏏钨铻閺閿闅闈闦问闱闻阌阢隇隈隖雘雯雺雾霚霧霨霺靰鞰韈韋韑韙韡韤韦韪頑頠顐顡顽颹餧餵饂饖馼駇騖骛骩骪骫魍魏魰鮇鮠鮪鯃鰃鰄鰛鰞鰮鲔鳁鳂鳚鳼鴍鴮鵐鵡鶩鶲鷡鹀鹉鹜鹟鼃鼤鼯鼿齀齆齷龌龬","x":"丅下习乡乤乴些享亯亵仙仚伈休伨伩伭伳伵佡佭侀侐侚侠侾係俆俙俠信俢修俲俽倖偕偞偦偰偱傄傒傚僁僊像僖僩僲僴儇兄兇先兮兴冔写冩冼凞凶刑削劦効勋勖勗勛勨勰勲勳匂匈匣匸卂卌协協卥卨卸卹厀厢县叙吁吅向吓吷吸呬呴呺咞咥咲咸咺咻哅响哓哘哮哯唌唏唽啌啣啸喜喣喧喺嗅嗋嘋嘐嘕嘘嘨嘯嘵嘻噀噏噓噚噧噷噺嚇嚑嚣嚮嚱嚻囂囍囟圷坃坹型垥垶垷垿埙塂塇塤塮墍墟壆壎壏壐壦壻夏夐夑夓夕奊奚奞奾妡妶姁姓姠姭娊娎娙娨娴娹婋婞婱婿媗媟媭媳嫌嫙嫺嫻嬃嬆嬉嬐嬜嬹孝孞学學宣宪宯宵寫寻尋小尟尠屃屑屓屖屟屣屧屭屳岘岤岫峀峃峋峡峫峴峽崄崤嵠嶍嶑嶨嶮嶰嶲巇巡巷巺巽希席幁幰幸序庠庥庨廂廞廨廯廵弦弲彇形徆徇徐徙徢循徯忀心忄忚忥忷忺忻性怬怰怴怸恂恄恊恓恟恤息悉悕悬悻惁惜惞想惺愃愋愶愻慀慉憘憙憢憪憲憸懁懈懗懸戌戏戱戲扱扸拹挟挦挾掀揎揗揟揱揳搟携撊撏撷擕擤擷攇攕攜攳效敍敘敩敮敻斅斆斈斜新旋旪旬旭旴昍昔昕星昡昫显晅晇晑晓晛晞晰晳暁暄暇暊暬暶暹暿曉曏曐曛曦朂朽杊杏杴杺析枔枭枮枲枵柙栒栙校栩桖桪桸梋梟械梺椞椺楈楔楥楦楿榍榭榽槒槢樇樨樰樳橀橌橡橲橺檄檈櫶櫹欀欣欨欯欰欷歆歇歊歔歖歗殈殉殽殾毊毥毨氙氥汐汛汹汿沀泄泫泶泻洐洗洨洩洫洵洶浔浠涀消涍涎涬淅淆渓渫渲湑湘湺溆溪溴滊滎滫漇漝漩漵潃潇潊潝潟潠潯澖澙澥澩瀉瀗瀟瀣瀥灥灦灱灲灺炘炠炧炨炫烅烋烌烍烚烜烯烲烼焁焄焇焈焎焟焬焮焸焽煆煊煋煕煦熁熂熄熈熊熏熙熹熺熻熽燅燖燢燨燮燲燹燻爋爔爕牺犀犔犠犧狎狘狝狥狭狶狹猃猇猩献猲獝獢獫獬獮獯獻玁玄现玹玺珗珛珝珣珦珨珬現琁琄琇琋瑄瑆瑎瑕璇璓璕璽璿瓖瓨甉畃疜疞疨疶痃痚痟痫瘜癇癎癣癬皙皛皢皨盢盨盱相盺盻県眩眴睍睎睱睲睻瞁瞎瞦瞯瞲矄矎矖矽硍硎硒硖硝硣硤碬碹磍磎磶礂礥祄祆祥祫禊禒禤禧禼秀秈稀稄稥稧稰稴稸穘穴穸窙窢窨窸笑筅筊筪筱筿箫箮箱箲箵篂篠簘簫籼粞粯糈糏糔糦糮系紃細紲絃絏絢絤絬絮絴綃綇綊綌続綫緆緈緒緖緗線緤緳縀縃縇縖縘縣縰縼繊繍繏繡繥繫繲繻纁纈續纎纖纤线绁细绚绡绣绤绪续缃缐缬缷缿罅羞羡羨羲翈習翓翔翕翖翛翧翾聓聟肖肸肹胁胘胥胷胸脅脇脋脙脩脪腥腺膎膝膤膮膷臐臔臖臹臽舃舄興舋舝舷舺舾艝芗芧芯苋苬苮茓荀荇荥荨莃莕莧莶菥萧萫萱萲萷葈葙葸蒆蒠蒣蒵蓄蓆蓒蓰蓿蔒蔙蕈蕦蕭蕮蕸蕿薂薌薛薟薢薤薪薫薰藃藇藓藖藚藛藼蘍蘐蘚虈虓虗虚虛虩虲虾蚃蚬蚿蛝蛵蜁蜆蜥蝎蝑蝖蝢蝦螅螇螑蟂蟋蟏蟓蟢蟰蟳蟹蠁蠉蠍蠏蠨蠵血衅衋行衒衔衖衘衺袕袖袨袭裇褉褎褏褻褼襄襐襑襭襲襳西覀覡覤觋觪觲觷觹觽觿訊訏訓訙訢訤訩訫許訹詗詡詢詨詳詾誟誢誵誸諝諠諧諰諴諼謃謏謑謔謝謵譃譆譞譣讂讗训讯许讻诇询详诩谐谑谖谞谢谺谿豀豏象豨豯貅貕賉賐賢賯贒贙贤赥赩赮赻趇趐趘跣跭跹踃踅蹝蹮躚躞躧軐軒輱轄轌轩辖辛辥辪迅迿选逊逍遐遜選邂邜邢邤邪郉郋郗郤郩郷鄉鄊鄎鄕鄦鄩酅酗酰醎醑醒醯醺釁釳釸鈃鈊鈢鉉鉨鉩鉶銄銊銑銒銗銛銜銝銷銹鋅鋗鋞鋧錎錫鍁鍌鍜鍹鎀鎋鎴鎼鏅鏇鏥鏬鏭鏽鐌鐔鑂鑐鑦鑫鑲鑴钘铉铏铣铦销锈锌锡锨镟镶閑閒閕閜闟闲阋阠陉限陘陜陥险陷険陿隙隟險隰隵雄雟雤雪需霄霞霫霰霼靴鞋鞙鞢鞵鞾韅韯韰韱響項須頊頡顈顕顖顨顯项须顼颬颴飁飍飨餉餏餡餼饈饗饟饩饷饻馅馐香馦馨馫馴馸駨駽騂騢騱騽驉驍驤驨驯骁骍骧髇髐髤髹鬚鬩魆魈魖魣魻鮏鮝鮮鮴鯑鯗鯹鰕鰚鰼鱃鱈鱌鱏鱘鱚鱜鱮鱶鱻鲜鲞鲟鳕鳛鴞鴵鵂鵗鶱鶷鷍鷳鷴鷼鷽鸂鸮鸴鸺鹇鹹麘麙麲黖黠鼷鼸齂齅齘齛齥龤鿿","y":"一与业丣严丫乁乂义乊乑乙乚乛也乵乻亄予于亐云亚亜亞亦亪亱亴亿以仪仰仸伃伇伊优伛伝伢伿佁佑佒余佚佣佦佯佾侇侌侑依俁俋俑俞俣俨俹俼倄倚倻偀偃偊偐偠偣偤偯傆傊傛傜傟傭傴傿僌僷儀億儥優儼允元兖兗兪养兿円冘冝冤冶凐刈刖剈剦劓劜劮劷勇勈勚勩勻匀匇匜匬医匽卣印厊压厌厑厓原厡厣厭厳厴厵又友右叶吆吔吖吚吟吲呀呓员呦呭呹咉咏咦咬咽咿哊哑哟員唀唁唈唖唷唹啘啞啨啱喁喅喐喑喓喗喩喭喲営喻嗂嗈嘢嘤噊噎噖噞噟噦噫噮噰噳噾嚈嚘嚚嚥嚴嚶囈囙因囦囩园囿圁圄圆圉圎園圓圔圛圠圧圫圯坄坱垔垚垟垠垣垭垸垼垽埇埜域埡埶埸堉堐堙堣堨堬堯堰堷塋塎塩塬墉墕墷墿壄壅壓壛壧壱壹夁夗夜夤夭央夵夷夽奄奕奫妍妖妘妜妟妤妪妴姎姚姨姲姷姸姻娅娛娫娮娯娱婣婬婭婴婹媀媐媖媛媱媴媵嫄嫈嫕嫗嫛嫞嫣嬄嬊嬑嬟嬩嬮嬰嬳嬴嬽嬿孆孍孕孧孲孾宇宎宐宜宥宧宴寃寅寓寙寱寲尢尤尧尭尹屹屿岄岆岈岟岩岳峄峓峟峣峪峳峾峿崕崖崟崦崯崳崵崸崺崾嵃嵎嵒嵓嵛嵱嶎嶖嶢嶤嶧嶪嶫嶬嶷嶼嶽嶾巊巌巖巗巘巚已巸帟帠幆幺幼幽庌应庘庡庮庸庽庾廕廙廮廱廴延异弇弈弋弌引弬彛彜彝彞彟彠彥彦彧彮影役徉御徭忆応忧忬怈怏怡怣怨怮怺怿恙恞恱恹恽恿悀悁悅悆悒悘悠悥悦惌惐惥惲愈愉意愑愔愚愝愠愥愪愮愹愿慂慃慇慍慭慵慾憂憖憗憶應懌懕懙懚懨懩懮懿戉戫戭扅扆扊扜扬扵抁抈抎抑抣抭抰抴押拥拸挜挧挹捓捙捳掖掗掜掩掾揄揅揖揘揚揜揠援揶揺搖摇摬摿撄撎擁擛擨擪擫攁攍攖攸攺敔敡敥敭敼斁斔斞斦於斿旑旕旖旟旸昀易昖昜映昱晏晔晕晹暆暈暍暎暘暚暥曀曄曅曎曕曗曜曣曮曰曱曳曵朄月有朠杅杙杨杬杳枍枒枖枟枻枼枽柂柍柚柡柼栐栘栧栯栶样栺桋桙桜桠梄梬棛棜棩棪棫棭椅椏椬椰椸椻椼楀楆楊楌楡楢楧楪業楰楹榆榏榚榞榣榬様槦槱槸樣樮樱樾橒橼檃檍檐檥檭檹檼檿櫌櫞櫩櫲櫻櫽櫾櫿欎欕欝欤欥欭欲欹歅歈歋歝歟歶殀殃殒殔殗殞殥殪殷殹毅毉毓氜氤氧氩氬氱氲氳永沂沄沅沇沋沶油沿泆泑泱泳泿洂洇洋洕洢浂浟浥浧浳浴涌涢涯液淊淢淤淫淯淵淹淾渁渆渊渏渔渕渝渰渶渷游湙湚湡湧湮湲湵溁溋溎源溒溔溢溳溵滛滟滢滧滪滺滽漁漄演漜漪漹漾潁潆潏潩潱澐澞澦澭澲澺濙濚濥濦濴瀀瀁瀅瀛瀠瀯瀴瀷瀹灁灉灎灐灔灜灧灩灪炀炈炎炴烊烎烑烟烨烻焉焑焔焰焱焲焴煐煙煜煬煴熅熉熎熒熖熠熤熨熪熼燁燄燏燕燚營燠燡燱燿爓爗爚爩爰爷爺爻牅牏牖牗牙牪牰犹犽犾狁狋狕狖狱狳狺狿猌猒猗猚猨猰猶猷猺猿獂獄獈獟玉玗玙玡玥玴珆珚珜珢珧珱琂琊琙琰瑀瑗瑘瑛瑜瑤瑩瑶瑿璌璍璎璵瓔瓵甇甖甗用甬由畇畩畭異疑疡疣疫痈痍痒痖痬瘀瘂瘉瘍瘐瘖瘗瘞瘱瘾瘿癊癒癔癕癢癭癮癰皣盁盂盈益盐盓盶眃眏眑眙眢眻眼睚睪睮瞖瞱瞸矅矞矣矨矱砑研砚砡砽硏硛硢硧硬硯硲硽碒碞碤磒磘磤礇礏礒礖礜礢礯礹礿祅祎祐祤禉禋禐禓禕禜禦禴禹禺秇秐秗秞秧秵移稏稢稦稶穎穓穥穻穾窅窈窑窔窫窬窯窰窳竩竽笌笎笖筃筄筠筵筼箊箢箷箹篒篔篗篶篽簃簷籅籆籎籝籞籥籯籰籲粌粤粵糿約紆紜紻絪綖緎緓緣緷緸緼縁縈縊縕縜縯繄繇繘繶繹纅纋纓纡约纭绎绬缊缘缢缨罂罃罌罨罭羊羏羐羑羕羛羠義羪羭羱羽羿翊翌翳翼耀耘耛耰耴耶耺聈聐聿肀肄肊肙肬育肴胤胦胭胰脜腋腌腪腰腴膉膡膺臃臆臙臾舀舁舆與舣艅艈艗艞艤艳艶艷艺芅芋芌芫芸芽苂苃苅苑苚苡苢苭英茒茔茚茟茰茵荧荫药荶荺莚莜莠莸莹莺菸萒萓萟萤营萦萭萮萸萾葉葕葯葽葾蒀蒏蒑蒕蒝蒬蒮蒷蓔蓣蓥蓹蓺蔅蔩蔭蕍蕓蕕蕥蕴蕷薀薁薏薗薬藀藙藝藥藴蘊蘌蘙蘛蘟蘡蘥蘨虉虞虤虶蚁蚎蚏蚓蚖蚜蚰蚴蛍蛘蛜蛡蛦蛹蜎蜏蜒蜟蜮蜴蜵蝆蝇蝓蝘蝝蝣蝧蝯蝹蝿螈螔螘螠螢螸螾蟫蟻蠅蠮蠳衍衏衙衣衤衧衪衵袁袎袘袣袬裀裔裕裛裫裷裺裿褑褕褗褞褤褮褹襼襾要覎覞覦覮觃觎觺觾言訁訑訔訚訝訞訡訧訮訲訳詇詍詏詑詒詠詣詽誃誉誘語誼誾諛諭諲諹諺謁謍謜謠謡謣謻譍譩譯議譻譽讉讌讑讔讛讞讠议讶译诒诣语诱谀谊谒谕谚谣谳豓豔豙豛豫豷貁貐貖貟貤貽賏賱賹贀贇贋贏贗贠贻赝赟赢赺越趛跀跃跇跠踊踦踰踴躍躽軅軈軉軋軏軮軺軼輍輏輑輢輰輶輿轅轙轝轧轶轺辕辷込迂迃迆迎运迓远迤迶迻逌逘逰逳逸逺逾遃遇遊運遗遙遠遥遹遺邀邍邎邑邕邘邧邮邺郁郓郔郢郧郵郺郼郾鄅鄆鄓鄖鄘鄞鄢鄴鄾酀酉酏酑酓酛酝酭酳酽醃醖醞醟醧醫醳醶醷醼釅釉野釔釴釾鈅鈏鈗鈘鈝鈠鈨鈺鈾鉞鉠鉯銀銉銚銥銦銪鋆鋊鋙鋣鋺錏錥鍈鍚鍝鍱鎁鎐鎑鎣鎰鎱鏔鏞鐊鐚鐛鐭鐷鐿鑍鑰钇钖钥钰钺铀铔铕铘铟铱银锳镒镛镱閆閱閲閹閻閾闄闉闫阅阈阉阎阥阦阭阳阴陓院陨陭陰陻陽隁隂隅隐隒隕隠隱隿雁雅雍雓雝雨雩雲雵霒霙霠霣霪霬霱霷靥靨靷靾靿鞅鞇鞕韗韞韫音韵韺韻韾頁頉預頤頥頨頴頵顊顏顒顔顗願顤顩页预颍颐颕颖颙颜颺颻飏飖飫飮飲飴餆養餍餘餚餣餫饁饇饐饔饜饫饮饴馀馌馧馭馻駀駅駌駚駰騐験騕騟騴騵驈驗驛驜驠驭驿骃验骬骮髃鬰鬱鬳鬻魇魊魘魚魭魷鮋鮣鮨鮽鯒鯣鯲鰅鰋鰑鰩鰫鱅鱊鱦鱼鱿鲉鲬鳐鳙鳦鳫鳶鳿鴁鴈鴉鴛鴢鴥鴦鴧鴨鴪鴬鴳鴹鵒鵶鵷鵺鶂鶃鶍鶑鶠鶢鶧鶯鶰鷁鷂鷃鷊鷕鷖鷛鷠鷣鷧鷪鷰鷸鷹鷾鸃鸆鸈鸉鸎鸑鸒鸙鸚鸢鸦鸭鸯鸳鹆鹓鹝鹞鹢鹥鹦鹬鹰鹽麀麌麣黓黝黟黡黤黦黫黬黭黳黶黿鼋鼘鼝鼬鼴鼹鼼齖齗齞齩齫齬齮齳齴齸齾龂龉龑龠龥","z":"丈专中丵丶主之乍乲乼乽乿争仄仉仔仗仲伀众伫伷佂佇佋住佐佔作侄侏侜侦侲侳俎俧倁倊値倧倬倳债值偅做偡偧偫偬偵偺傂傤傮傯債傶傽僎僔僽儎儧儨儹兂兆兹再冑冢准凖凧凪凿则刣制則剚劄劅劕劚劧助劯匝匨卆卒卓占卮厇厏厔厜叀叕只召吇吒吱周呪呰咂咋咒咗咤咨咫咮咱哉哫哲哳唑唕唣唨唶啁啄啅啙啠啧啫啭喆喌喒喠喳喿嗞嗭嗺嗻嘖嘱嘴噂噆噡噣噪噿嚞囀囋囎囐囑在圳圴址坁坐坠坧坾垁垗埑埩埴執埻堟堫堹塚塜塟塣塦塼墆墇墌増墜增墫墸壮壯壴壵壿夂夈夨奏奓奘妆妐妕妝妯妰妱妷姃姉姊姕姪姿娡娤娷娺媑媜嫃嫜嫥嫧嫬嫸嬂孎子字孜孨孳孶宅宒宔宗宙宰宱寁寊寘寨専專尊尰屒展岝岞峙峥崒崝崢崪崭崰崱崻崽嵀嵏嵕嵫嵸嶂嶃嶄嶊嶘嶟嶦嶵州左巵巶帀帋帐帙帚帜帧帪帳帻幀幒幘幛幟幥庂庄庒庢庤座廌弉张弫張彘彰彴彸征徏徝徟徰徴徵志忠忮怍怎怔总怾恉恣悊惉惣惴惾愡愸慞慥慹憄憎懥懫戇战戝戠戦戰扎扗扙执扺扻找抍抓折択抧抮抯拃拄拙招择拯拶拽挃指挋挓挚挣振捉捑捘捚捴捽掌掙掟掫掷揁揍揔揕揝揸搃搌搘搩搱搸搾摘摠摣摭摯摺撍撙撜撞撯撰擆擇擢擲擳攅攒攢攥支政整敶斀斋斎斟斩斫斬斱斲斵斸旃族旐旘旜旨早昃昗昝昣昨昭昮昼晊晝晢晣晫晬晭晸智暂暫暲曌曯最朕朘朡札朱杂杍杖杼枕枛枝枣枬枳柊柘柞柣柤柱査栀栅栆栈栉栕栚栥株栬栴栽桌桎桘桚桟桢桩桭梉梍梓梔梲梽棁棕棗棧棳棷棸棹椊植椓椔椥椶楂楖楨楱榐榛榟榨榰榸槕槜槠樁樍樜樝樟樦樴樶樼樽橏橥橧橴橵檇檌檛檡櫂櫍櫛櫡櫧櫫欘止正歱歵歽殖殝殶毡氈氊氶汁汄汋汥汦汷沚沝沞沢沯治沼沾泈泎泏泜注泽洅洔洙洲洷浈浊浙浞涨涱涿淄淍淔淛淽渍渚渣渽湛湞湷湽準溠溨溭滋滍滓滞滯漐漬漲漳漴潈潌潧潪潴澡澤澬澵濁濐濯濽瀄瀦灂灒灟灶灷灹灼災灾炂炙炡炢炤炪炷炸炿烐烖烛烝烵焋煄煑煠照煮煰熧熫熷燝燥燪燭燳爥爪爫爭爼牂牐牸犆犳状狀狆狣狰狾猔猘猙猣猪獉獐玆珇珍珎珘珠琖琢琸瑑瑧瑱瑵瑼璋璔璪璻璾瓆瓉瓒瓚瓡甀甃甄甎甑甴甽甾畛畤畷疐疛疭疰疷疹疻痄症痔痣痮瘃瘇瘬瘲瘴瘵癥皁皂皟皱皶皺皻皽盄盅盏盞盩直眐眕眝眞真眥眦眨眹眾着睁睜睭睵瞔瞕瞩瞻瞾矚矠知矪矰矷矺砋砓砖砟砦砧砫砸硃硺硾碂碪磔磗磚磫磳磼礃礈礋礩祉祌祑祖祗祚祝祩祬祯祽禃禇禌禎禔禚禛禶秄种秓秖租秨秩秪秭秲秶秷秼稓稕稙稚稡種稯稵稹稺穉穛穜穝穱窀窄窋窒窡窧窼竃竈站竚章竱竹竺笁笊笍笜笫笮筑筗筝筫筯筰箃箏箒箚箤箦箴箸篆築篜篧篫篹簀簉簗簪簮簻籀籈籑籒籕籗籦籫籱籷籽粀粂粍粘粙粢粥粧粻粽糉糌糚糟糭糳糽紂紎紖紙紥紩紫紮紵紸紾終組絊絑絷絼綕綜綧綴綻緃緅緇総緕緵緻縂縋縐縡縥縦縱縶總繌繒繓織繜繤繰纂纉纗纘纣纵纸纻纼组织终绉综绽缀缁缒缜缯缵罀罇罜罩罪罬置罾羄羘羜翐翥翪者耔耫聀聄聇职職肁肇肈肘肢肫肿胀胄胏胑胔胗胙胝胾脂脏脹腙腞腫膇膞膣膱膼臓臜臟臢臧自至致臸臻舟舯舳舴艁芓芖芝芷苎苲茁茊茋茡茱茲茽茿荘荢荮莇莊莋菆菑菚菷萙葃葄葅著葘葤葬葴葼蒃蒖蒩蒸蓁蓗蓙蓻蔁蔗蔠蔵蔶蕞薝薻薽藢藻蘵蘸虥虦虴虸蚛蚤蚱蚻蛀蛅蛛蛭蛰蜇蜘蝫蝬螤螲螽蟄蟅蟑蟕蟙蟤蠈蠋蠌蠗蠩蠾蠿衆衠衳衶衷衹衼袏袗袟袠袩袾装裖裝製褶襈襍襗襧襵襸覟覱觗觜觯觰觶訨訰診註証訾訿詀詋詐詔詛詝詟詶詹誅誌誫諁諄諈諍諎諏諑諥諮諯諸謅謫謮謶謺譄譇證譐譔譖譗譛譟譧譫譸讁讃讋讚讝证诅诈诊诌诏诛诤诪诸诹诼谆谘谪谮谵豑豒豬豵豸貞責貭貯貲資賊賍賑賘賙賛質賬賳賺賾贄贅贈贊贓贜贞责账质贮贼贽赀赃资赈赒赘赚赜赞赠赭走赱赵赼趈趑趙趦趮趱趲足趾跓跖跦跩跱踤踨踪踬踭踯踵踷踿蹔蹠蹤蹧蹱躁躅躑躓躜軄転軫軴軸軹軽輈載輊輒輖輙輚輜輺輾轃轉轍轏轛转轴轵轸载轾辀辄辎辙辠迊迍这迣迬迮追逐這造週遉遧遭遮遵邅邹邾郅郑郮郰鄑鄒鄟鄣鄫鄭鄹鄼酇酌酎酔酖酙酨酯酻醆醉醊醡醩重釗針釞釨鈡鈭鈼鉁鉊鉒鉔鉙鉦銂銌銍銖銸銺銿鋕鋜鋥鋳鋴鋷錊錐錙錚錝錣錱錾鍐鍘鍣鍺鍼鍾鍿鎡鎭鎮鎺鏃鏓鏨鐏鐕鐘鐟鐯鐲鑁鑄鑆鑕鑚鑽鑿钃针钊钟钲钻铚铡铢铮铸锃锗锥锧锱锺镃镇镞镯長长閘閚闸阤阯阵阻阼陟陣陬陼障隲隹隻雉雑雜雥霅震霌霑霔靕靻韴頾頿顓颛颭飐飦飵餟餦饌饘饡馔馲馵馶馽駋駎駐駔駗駤駯駲騅騆騌騣騭騶騺騿驇驏驙驟驵驺驻骓骔骘骤髒髭髽鬃鬇鬉鬒鬷魙魳鮓鮡鮢鮺鮿鯐鯔鯖鯞鯫鯮鯯鯺鯼鯽鰂鰦鱁鱄鱆鱒鱛鱡鱣鱵鲊鲗鲝鲰鲻鳟鳣鳷鴆鴊鴙鴤鴲鴸鵃鵤鵫鵻鶅鶎鷓鷙鷟鷷鸅鸇鸩鸷鸼鹧鹯麆麈麞黀黰黵黹鼄鼅鼒鼨齄齇齋齍齚齰齱齺龇龪龰鿇鿵"};
const PINYIN_INITIAL_MAP = Object.create(null);
for (const letter of Object.keys(PINYIN_INITIAL_GROUPS)) {
  for (const ch of PINYIN_INITIAL_GROUPS[letter]) PINYIN_INITIAL_MAP[ch] = letter;
}
function initialsOf(text) {
  const s = String(text || '');
  let out = '';
  let inWord = false;
  for (const ch of s) {
    const ini = PINYIN_INITIAL_MAP[ch];
    if (ini) { out += ini; inWord = false; continue; }
    if (/[a-z]/i.test(ch)) {
      if (!inWord) { out += ch.toLowerCase(); inWord = true; }
      continue;
    }
    inWord = false;
  }
  return out;
}
function matchesInitialsQuery(text, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q || !/^[a-z]+$/.test(q)) return false;
  const s = String(text || '');
  if (s.toLowerCase().includes(q)) return true;
  const ini = initialsOf(s);
  if (ini.includes(q)) return true;
  if (q.length < 2) return false;
  let i = 0;
  for (const c of ini) { if (c === q[i]) i++; if (i >= q.length) break; }
  return i >= q.length;
}
