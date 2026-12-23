const fs = require('fs');
const path = require('path');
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

async function downloadSgdb(game, settings, type) {
  if (!settings.steamGridKey) return { type, ok: false, error: '未填写 SteamGridDB API Key' };
  try {
    const gid = await resolveSgdbId(game, settings.steamGridKey);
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

async function fetchIgdbMetadata(game) {
  const payload = {
    Name: game.name || '',
    ReleaseYear: 0,
    LibraryId: '00000000-0000-0000-0000-000000000000',
    GameId: String(game.id || '')
  };
  const res = await fetchJson(PLAYNITE_BACKEND + 'igdb/metadata', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  if (res && res.data && res.data.id) return res.data;

  // 兜底：先搜索，再按 ID 取完整元数据
  const search = await fetchJson(PLAYNITE_BACKEND + 'igdb/search', {
    method: 'POST',
    body: JSON.stringify({ SearchTerm: game.name || '' })
  });
  const first = search && search.data && search.data[0];
  if (!first) throw new Error('IGDB 未找到匹配游戏');
  const full = await fetchJson(PLAYNITE_BACKEND + 'igdb/game/' + first.id, { method: 'GET' });
  if (!full || !full.data) throw new Error('IGDB 元数据请求失败');
  return full.data;
}

function igdbImageUrl(raw, size, png) {
  if (!raw) return null;
  let url = raw.startsWith('//') ? 'https:' + raw : raw;
  url = url.replace(/\/t_[^/]+/, '/t_' + size);
  if (png) url = url.replace(/\.jpe?g(?=\?|$)/i, '.png');
  return url;
}

async function downloadIgdb(game, type, info) {
  try {
    const data = info || await fetchIgdbMetadata(game);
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

// 免费翻译：B站 Index-Translate 公网接口（OpenAI 兼容，无需 Key、无配额、国内直连）
// 官方 API：https://index-translate.bilibili.com/v1 ，模型 Index-Translate-35B-A3B
const TRANSLATE_API = 'https://index-translate.bilibili.com/v1/chat/completions';
const TRANSLATE_MODEL = 'Index-Translate-35B-A3B';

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

// 调用翻译模型，只取译文正文；失败抛错由调用方兜底。
async function translateOnce(q, to) {
  const target = LANG_NAME[normalizeLanguage(to)] || 'Simplified Chinese';
  const prompt = 'Translate the following text into ' + target + '. Output only the translation, preserve line breaks, no explanation:\n' + q;
  const json = await fetchJson(TRANSLATE_API, {
    method: 'POST',
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0
    })
  }, 60000);
  const out = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!out) throw new Error('翻译返回为空');
  return String(out).trim();
}

// 批量翻译短文本（游戏名）：一次请求译多条，显著减少索引更新时的请求数。
// 返回与输入等长的数组；若译文行数与输入不一致则抛错，由调用方逐条兜底。
async function translateNames(texts, to) {
  const list = (texts || []).map(x => String(x || '').trim());
  if (!list.length) return [];
  const target = LANG_NAME[normalizeLanguage(to)] || 'Simplified Chinese';
  const prompt = 'Translate each line below into ' + target + '. Output ONLY the translations, one per line, in the SAME order and SAME count as input. No numbering and no explanation.\n' + list.join('\n');
  const json = await fetchJson(TRANSLATE_API, {
    method: 'POST',
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0
    })
  }, 60000);
  const out = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!out) throw new Error('翻译返回为空');
  const lines = String(out).split('\n').map(x => x.trim()).filter(x => x);
  if (lines.length !== list.length) throw new Error('译文行数不匹配');
  return lines;
}

// 长文本简介翻译：按句分段，非目标语言段译为所选语言，失败重试一次，仍失败才保留原文。
async function translateTo(text, lang) {
  if (!text) return '';
  const target = normalizeLanguage(lang);
  const chunks = splitForTranslate(text, 450);
  const parts = [];
  for (const chunk of chunks) {
    if (textMatchesLanguage(chunk, target)) { parts.push(chunk); continue; }
    let translated = '';
    for (let attempt = 0; attempt < 2 && !translated; attempt++) {
      try { translated = cleanDescription(await translateOnce(chunk, target)); }
      catch (e) { /* 重试一次 */ }
    }
    parts.push(translated || chunk);
  }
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
async function fetchSteamAppDetails(appId, lang) {
  const lc = languageConfig(lang);
  const url = 'https://store.steampowered.com/api/appdetails?appids=' + encodeURIComponent(appId) +
    '&l=' + lc.steam + '&cc=' + lc.cc;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const json = await res.json();
    const node = json && json[String(appId)];
    return (node && node.success && node.data) ? node.data : null;
  } finally {
    clearTimeout(timer);
  }
}

// 获取游戏简介并按所选语言返回：Steam 商店按 l=<语言> 请求，缺失时翻译；否则 IGDB 英文 + 翻译
async function fetchDescription(game, lang) {
  const lc = languageConfig(lang);
  const target = lc.code;

  // 1) Steam 商店：直接请求所选语言简介
  if (game.appId) {
    try {
      const data = await fetchSteamAppDetails(game.appId, lc);
      if (data) {
        const raw = data.short_description || data.about_the_game || data.detailed_description;
        const text = cleanDescription(raw);
        // Steam 缺失所选语言时会回退英文：必须先译成所选语言再存储
        if (text && textMatchesLanguage(text, target)) {
          return { ok: true, text, source: 'Steam 商店（' + lc.label + '）' };
        }
        if (text) {
          const translated = await translateTo(text, target);
          if (textMatchesLanguage(translated, target)) {
            return { ok: true, text: translated, source: 'Steam 商店（已翻译为' + lc.label + '）' };
          }
        }
      }
    } catch (e) {
      // 继续走 IGDB 兜底
    }
  }

  // 2) IGDB：英文 summary → 翻译为所选语言后再返回存储
  try {
    const data = await fetchIgdbMetadata(game);
    const raw = cleanDescription(data.summary || data.description);
    if (!raw) return { ok: false, error: '该游戏无简介信息' };
    const text = await translateTo(raw, target);
    if (textMatchesLanguage(text, target)) {
      return { ok: true, text, source: 'IGDB（已翻译为' + lc.label + '）' };
    }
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

// 获取 Playnite 风格的游戏详情元数据：发行日期、开发商/发行商、类型、模式、分级、评分、链接与截图。
// 文本类字段按所选语言翻译后存储；截图保存到本地 media/<id>/shot1..3.jpg（已有则跳过）。
async function fetchGameDetails(game, lang) {
  const lc = languageConfig(lang);
  const target = lc.code;
  const out = {
    ok: false, source: '', releaseDate: '', developers: [], publishers: [],
    genres: [], modes: [], ageRating: '', rating: 0, ratingSource: '',
    criticScore: 0, links: [], shots: 0
  };

  let igdb = null;
  let steam = null;
  try { igdb = await fetchIgdbMetadata(game); } catch (e) { /* 继续用 Steam */ }
  if (game.appId) {
    try { steam = await fetchSteamAppDetails(game.appId, lc); } catch (e) { /* 继续用 IGDB */ }
  }
  if (!igdb && !steam) return out;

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

  // 短文本批量翻译为所选语言（一次请求）
  const terms = uniqueStrings([...out.developers, ...out.publishers, ...out.genres, ...out.modes]
    .filter(s => !textMatchesLanguage(s, target)));
  if (terms.length) {
    let translated = null;
    try { translated = await translateNames(terms, target); } catch (e) { /* 翻译失败保留原文 */ }
    if (translated && translated.length === terms.length) {
      const map = new Map(terms.map((s, i) => [s, translated[i] || s]));
      const rep = arr => arr.map(s => map.get(s) || s);
      out.developers = rep(out.developers);
      out.publishers = rep(out.publishers);
      out.genres = rep(out.genres);
      out.modes = rep(out.modes);
    }
  }

  // 截图：下载前 3 张到本地 media/<id>/shot1..3.jpg，已存在则不重复下载
  const shots = (igdb && Array.isArray(igdb.screenshots_expanded)) ? igdb.screenshots_expanded : [];
  let shotCount = 0;
  for (const s of shots.slice(0, 3)) {
    const url = igdbImageUrl(s && s.url, '720p');
    if (!url) continue;
    const type = 'shot' + (shotCount + 1);
    if (!store.mediaExists(game.id, type)) {
      try {
        const buf = await fetchBuffer(url, {}, 12000);
        await saveBuffer(game.id, type, '.jpg', buf);
      } catch (e) { continue; }
    }
    shotCount++;
  }
  out.shots = shotCount;
  out.ok = true;
  out.source = [steam ? 'Steam' : '', igdb ? 'IGDB' : ''].filter(Boolean).join(' + ');
  return out;
}

async function downloadFor(game, settings, source, types) {
  const targets = types && types.length ? types : ['cover', 'background', 'icon', 'logo'];
  const results = [];

  if (source === 'all') {
    const sources = ['steam'];
    if (settings && settings.steamGridKey) sources.push('sgdb');
    sources.push('igdb');
    for (const s of sources) {
      const part = await downloadFor(game, settings, s, targets);
      results.push(...part);
    }
    return results;
  }

  if (source === 'igdb') {
    let info = null;
    let lookupError = null;
    try {
      info = await fetchIgdbMetadata(game);
    } catch (e) {
      lookupError = e.message;
    }
    for (const type of targets) {
      if (lookupError) results.push({ type, ok: false, error: lookupError });
      else results.push(await downloadIgdb(game, type, info));
    }
    return results;
  }

  for (const type of targets) {
    if (source === 'steam') results.push(await downloadSteam(game, type));
    else if (source === 'sgdb') results.push(await downloadSgdb(game, settings, type));
  }
  return results;
}

module.exports = {
  LANGUAGES, normalizeLanguage, languageConfig, languageLabel, readLanguage, textMatchesLanguage,
  downloadFor, downloadSteam, downloadSgdb, downloadIgdb, fetchIgdbMetadata, fetchSteamAppDetails,
  fetchDescription, fetchGameDetails, translateName, translateNames, translateTo, translateToChinese
};
