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
const LANG_NAME = {
  'zh-CN': 'Simplified Chinese', 'zh-TW': 'Simplified Chinese',
  'en': 'English', 'auto': 'Simplified Chinese'
};

// 调用翻译模型，只取译文正文；失败抛错由调用方兜底。
async function translateOnce(q, to) {
  const target = LANG_NAME[to] || 'Simplified Chinese';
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
// 返回与输入等长的数组；若译文行数与输入不一致则返回空数组，由调用方逐条兜底。
async function translateNames(texts, to) {
  const list = (texts || []).map(x => String(x || '').trim());
  if (!list.length) return [];
  const target = LANG_NAME[to] || 'Simplified Chinese';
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

// 长文本简介翻译：按句分段，逐段翻译并保留原文兜底。
async function translateToChinese(text) {
  if (!text) return '';
  const chunks = splitForTranslate(text, 450);
  const parts = [];
  for (const chunk of chunks) {
    try {
      parts.push(cleanDescription(await translateOnce(chunk, 'zh-CN')));
    } catch (e) {
      // 单段失败则保留原文，避免整段简介丢失
      parts.push(chunk);
    }
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// 游戏名短文本双向翻译：zh-CN <-> en。
// 失败时返回空串，由调用方用原文兜底，避免翻译问题阻断下载。
async function translateName(text, from, to) {
  const q = String(text || '').trim();
  if (!q) return '';
  try {
    return await translateOnce(q, to) || '';
  } catch (e) {
    return '';
  }
}

// 获取游戏简介并翻译成中文：Steam 商店（有 AppID，直接中文）优先，其次 IGDB 英文 + 翻译
async function fetchDescription(game) {
  // 1) Steam 商店：l=schinese 直接返回中文简介
  if (game.appId) {
    try {
      const url = 'https://store.steampowered.com/api/appdetails?appids=' + encodeURIComponent(game.appId) + '&l=schinese&cc=cn';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let json;
      try {
        const res = await fetch(url, { signal: controller.signal });
        json = await res.json();
      } finally {
        clearTimeout(timer);
      }
      const node = json && json[String(game.appId)];
      if (node && node.success && node.data) {
        const raw = node.data.short_description || node.data.about_the_game || node.data.detailed_description;
        const text = cleanDescription(raw);
        if (text) return { ok: true, text, source: 'Steam 商店（中文）' };
      }
    } catch (e) {
      // 继续走 IGDB 兜底
    }
  }

  // 2) IGDB：英文 summary → 翻译中文
  try {
    const data = await fetchIgdbMetadata(game);
    const raw = cleanDescription(data.summary || data.description);
    if (!raw) return { ok: false, error: '该游戏无简介信息' };
    const text = await translateToChinese(raw);
    return { ok: true, text, source: 'IGDB（已翻译为中文）' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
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

module.exports = { downloadFor, downloadSteam, downloadSgdb, downloadIgdb, fetchIgdbMetadata, fetchDescription, translateName, translateNames, translateToChinese };
