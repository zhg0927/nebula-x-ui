// PC 游戏商店：Steam / Epic 账号登录、游戏库同步合并、安装唤起与落库
// 设计：
//   - Steam 通过官方 OpenID 2.0 浏览器授权取得 steamid64；游戏库优先用 Web API Key，
//     未填 Key 时尝试读取公开社区游戏库 XML（隐私设置为公开时可用）。
//   - Epic 通过 Epic 官方 OAuth 授权码流程（启动器公开客户端 ID）取得 access/refresh token，
//     用 library-service / catalog-public-service 读取账号下全部游戏与封面。
//   - 两平台游戏按规范化名称合并去重，统一展示；已安装游戏直接入库，未安装游戏唤起
//     Steam / Epic 官方客户端下载，后台检测安装完成后自动落库并补资料。
//   - 账号凭据仅保存在本机 userData/pc-accounts.json，不进入更新清单。

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { shell } = require('electron');

const store = require('./store');
const paths = require('./paths');
const media = require('./media');
const scanPlatforms = require('./scan-platforms');
const pcDownloader = require('./pc-downloader');

// ---------------------------------------------------------------- 常量
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const EPIC_UA = 'UELauncher/11.0.1-14907503+++Portal+Release-Live Windows/10.0.19041.1.256.64bit';
const EPIC_CLIENT_ID = '34a02cf8f4414e29b15921876da36f9a';
const EPIC_CLIENT_SECRET = 'daafbccc737745039dffe53d94fc76cf';
const EPIC_OAUTH = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token';
const EPIC_LIBRARY = 'https://library-service.live.use1a.on.epicgames.com/library/api/public/items';
const EPIC_CATALOG = 'https://catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/namespace';
const STEAM_OPENID = 'https://steamcommunity.com/openid/login';
const STEAM_OWNED_URLS = [
  'https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/',
  'https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/'
];
const STEAM_SUMMARIES = 'https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/';
const FETCH_TIMEOUT = 15000;

function dataFile(name) { return path.join(store.dataDir(), name); }
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.part';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function accountsFile() { return dataFile('pc-accounts.json'); }
function loginLogFile() { return dataFile('pc-login.log'); }
function loginLog(msg) {
  try {
    const line = '[' + new Date().toISOString() + '] ' + String(msg).replace(/[\r\n]+/g, ' ') + '\n';
    const f = loginLogFile();
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { /* ignore */ }
    const lines = (txt + line).split('\n').filter(Boolean).slice(-80);
    fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  } catch (e) { /* ignore */ }
}
function libraryFile() { return dataFile('pc-library.json'); }
function epicMetaFile() { return dataFile('epic-meta.json'); }
function loadEpicMeta() {
  const d = readJson(epicMetaFile(), {});
  return { updatedAt: (d && d.updatedAt) || 0, items: (d && d.items && typeof d.items === 'object') ? d.items : {} };
}
function saveEpicMeta(meta) {
  writeJson(epicMetaFile(), { updatedAt: Date.now(), items: meta.items || {} });
}
function slimEpicMeta(m) {
  if (!m || typeof m !== 'object') return null;
  return {
    title: m.title || '', displayName: m.displayName || '', productSlug: m.productSlug || m.slug || '',
    url: m.url || '', categories: m.categories || [], entitlementTypes: m.entitlementTypes || [],
    mainGameItem: m.mainGameItem || null,
    keyImages: Array.isArray(m.keyImages) ? m.keyImages.filter(i => i && i.url).map(i => ({ type: i.type || '', url: i.url })) : []
  };
}
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  const queue = list.map((v, i) => ({ v, i }));
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (queue.length) {
      const task = queue.shift();
      try { out[task.i] = await fn(task.v); } catch (e) { out[task.i] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}
function accounts() {
  const a = readJson(accountsFile(), {});
  return (a && typeof a === 'object') ? a : {};
}
function saveAccounts(a) { writeJson(accountsFile(), a || {}); }
function loadLibrary() {
  const d = readJson(libraryFile(), {});
  return { updatedAt: (d && d.updatedAt) || 0, items: Array.isArray(d && d.items) ? d.items : [], errors: (d && d.errors) || [] };
}
function saveLibrary(items, errors) {
  writeJson(libraryFile(), { updatedAt: Date.now(), items, errors: errors || [] });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function normName(s) {
  return String(s || '').toLowerCase().replace(/[®™©]/g, '').replace(/[\s\-_:;,.!?'"()\[\]{}]/g, '').trim();
}
function safeName(s) {
  return String(s || 'game').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 120) || 'game';
}
function xmlDecode(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// 证书链校验失败（加速器/代理做 HTTPS 中间人、系统自定义根证书）时的兜底请求：
// Node 内置 fetch 不读取 Windows 证书存储，这里改用 Node https 模块并放宽 CA 校验重试。
function requestRaw(urlStr, opts = {}, rejectUnauthorized = true, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const mod = u.protocol === 'http:' ? http : https;
    const headers = Object.assign({ 'User-Agent': opts.ua || UA }, opts.headers || {});
    if (opts.body != null && !headers['Content-Length']) headers['Content-Length'] = Buffer.byteLength(opts.body);
    const req = mod.request(u, {
      method: opts.method || 'GET',
      headers,
      rejectUnauthorized: u.protocol === 'https:' ? rejectUnauthorized : undefined
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects >= 5) return reject(new Error('重定向次数过多'));
        return resolve(requestRaw(new URL(res.headers.location, u).toString(), opts, rejectUnauthorized, redirects + 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = (json && (json.errorMessage || json.error_description || json.error || json.message)) || ('HTTP ' + res.statusCode);
          const err = new Error(String(msg).slice(0, 200));
          err.status = res.statusCode;
          err.data = json;
          return reject(err);
        }
        resolve({ text, json, status: res.statusCode, headers: res.headers });
      });
    });
    req.setTimeout(opts.timeout || FETCH_TIMEOUT, () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
    if (opts.body != null) req.write(opts.body);
    req.end();
  });
}

const TLS_ERR_RE = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT|unable to verify the first certificate/i;

async function request(url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout || FETCH_TIMEOUT);
  try {
    const headers = Object.assign({ 'User-Agent': opts.ua || UA }, opts.headers || {});
    const res = await fetch(url, {
      method: opts.method || 'GET',
      signal: controller.signal,
      headers,
      body: opts.body
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    if (!res.ok) {
      const msg = (json && (json.errorMessage || json.error_description || json.error || json.message)) || ('HTTP ' + res.status);
      const err = new Error(String(msg).slice(0, 200));
      err.status = res.status;
      err.data = json;
      throw err;
    }
    return { text, json, status: res.status, headers: res.headers };
  } catch (e) {
    const cause = e && e.cause ? ((e.cause.code || e.cause.message || String(e.cause)).slice(0, 120)) : '';
    if (TLS_ERR_RE.test(cause + ' ' + ((e && e.message) || ''))) {
      loginLog('TLS verify failed, fallback to system-trust request: ' + String(url).replace(/([?&]key=)[^&]+/i, '$1***').slice(0, 140) + ' (' + cause + ')');
      try {
        const r = await requestRaw(url, opts, false);
        if (r.status >= 200 && r.status < 300) return r;
      } catch (e2) { /* 继续走常规错误处理 */ }
    }
    const aborted = /abort/i.test((e && e.name) || '');
    const msg = aborted ? '连接超时'
      : (/fetch failed/i.test((e && e.message) || '')
        ? ('网络连接失败' + (cause ? '（' + cause + '）' : ''))
        : ((e && e.message) || '网络请求失败'));
    loginLog('request failed ' + String(url).replace(/([?&]key=)[^&]+/i, '$1***').slice(0, 140) + ' : ' + msg);
    const err = new Error(msg);
    err.cause = cause;
    throw err;
  } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------- 内置登录窗口（主进程）
let loginWin = null;
function openLoginWindow(url, title, onUrl, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    const { BrowserWindow } = require('electron');
    let settled = false;
    let timer = null;
    let poll = null;
    let checking = false;
    let w = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      try { if (w && !w.isDestroyed()) w.close(); } catch (e) { /* ignore */ }
      w = null;
      loginWin = null;
      resolve(result);
    };
    try {
      w = new BrowserWindow({
        width: 940, height: 720, center: true, frame: true, resizable: true,
        title, backgroundColor: '#1b2838', show: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true }
      });
      loginWin = w;
    } catch (e) { return finish({ ok: false, error: '无法打开登录窗口：' + e.message }); }
    w.on('closed', () => finish({ ok: false, canceled: true }));
    w.webContents.on('render-process-gone', (_, d) => finish({ ok: false, error: '登录页面异常退出：' + (d && d.reason || '') }));
    timer = setTimeout(() => finish({ ok: false, error: '登录超时，请重试' }), timeoutMs);
    const check = async (u) => {
      if (settled || checking || !w || w.isDestroyed()) return;
      checking = true;
      try {
        const r = await onUrl(u, w);
        if (r && r.done) finish(r);
      } catch (e) { /* 等待下一次 */ }
      finally { checking = false; }
    };
    const safeCheckUrl = () => {
      if (settled || !w || w.isDestroyed()) return;
      try { check(w.getURL()); } catch (e) { /* ignore */ }
    };
    w.webContents.on('did-navigate', (_, u) => check(u));
    w.webContents.on('did-navigate-in-page', (_, u) => check(u));
    w.webContents.on('did-finish-load', safeCheckUrl);
    poll = setInterval(safeCheckUrl, 900);
    w.loadURL(url).catch(e => finish({ ok: false, error: '打开登录页失败：' + e.message }));
  });
}

// ---------------------------------------------------------------- Steam
function steamRoot() {
  const candidates = [];
  if (process.env.NEBULA_STEAM_ROOT) candidates.push(process.env.NEBULA_STEAM_ROOT);
  for (const base of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
    if (base) candidates.push(path.join(base, 'Steam'));
  }
  for (let c = 65; c <= 90; c++) {
    const d = String.fromCharCode(c) + ':';
    candidates.push(path.join(d, 'Program Files (x86)', 'Steam'), path.join(d, 'Program Files', 'Steam'), path.join(d, 'Steam'));
  }
  for (const p of candidates) {
    try { if (fs.statSync(path.join(p, 'steamapps')).isDirectory()) return p; } catch (e) { /* ignore */ }
  }
  return '';
}

// 读取 Steam 客户端已登录账号（loginusers.vdf），用于一键免输 SteamID
function localSteamAccount() {
  const root = steamRoot();
  if (!root) return null;
  const file = path.join(root, 'config', 'loginusers.vdf');
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  const blocks = txt.match(/"\d{15,20}"\s*\{[^}]*\}/g) || [];
  let best = null;
  for (const b of blocks) {
    const id = (b.match(/"(\d{15,20})"/) || [])[1];
    const name = (b.match(/"personaname"\s+"([^"]*)"/i) || [])[1] || '';
    const mostRecent = /"mostrecent"\s+"1"/i.test(b);
    if (!id) continue;
    if (!best || mostRecent) best = { steamid: id, name: name || ('Steam ' + id.slice(-4)), local: true };
  }
  return best;
}

async function resolveSteamName(steamid, apiKey) {
  if (apiKey) {
    try {
      const r = await request('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=' +
        encodeURIComponent(apiKey) + '&steamids=' + encodeURIComponent(steamid));
      const p = r.json && r.json.response && r.json.response.players && r.json.response.players[0];
      if (p && p.personaname) return p.personaname;
    } catch (e) { /* 退回 XML */ }
  }
  try {
    const r = await request('https://steamcommunity.com/profiles/' + encodeURIComponent(steamid) + '/?xml=1');
    const m = r.text.match(/<steamID><!\[CDATA\[([\s\S]*?)\]\]><\/steamID>/i) || r.text.match(/<steamID>([^<]+)<\/steamID>/i);
    if (m) return xmlDecode(m[1]).trim();
  } catch (e) { /* ignore */ }
  return '';
}

function steamOpenIdUrl(returnTo, realm) {
  const q = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': returnTo,
    'openid.realm': realm,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select'
  });
  return STEAM_OPENID + '?' + q.toString();
}

async function verifySteamOpenId(params) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (k.startsWith('openid.')) form.set(k, v);
  }
  form.set('openid.mode', 'check_authentication');
  const r = await request(STEAM_OPENID, {
    method: 'POST',
    body: form.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  return /is_valid\s*:\s*true/i.test(r.text);
}

// 处理 Steam OpenID 回调：先立即落库账号，再后台校验并补全昵称，
// 避免 check_authentication 偶发失败/超时导致前端明明登录成功却显示未登录。
function applySteamCallback(params, apiKey) {
  const claimed = params['openid.claimed_id'] || params['openid.identity'] || '';
  const steamid = (String(claimed).match(/\/openid\/id\/(\d{15,20})/) || [])[1] || '';
  loginLog('Steam callback claimed=' + claimed + ' steamid=' + steamid);
  if (!steamid) return { ok: false, error: 'Steam 回调信息不完整，请复制浏览器地址栏链接粘贴到客户端' };
  const a = accounts();
  // 换账号时不沿用上一个账号的 Web API Key
  const sameAccount = a.steam && String(a.steam.steamid) === String(steamid);
  const prev = sameAccount ? a.steam : {};
  const key = String(apiKey || '').trim() || prev.apiKey || '';
  a.steam = { steamid, name: prev.name || '', apiKey: key, updatedAt: Date.now() };
  saveAccounts(a);
  loginLog('Steam account saved steamid=' + steamid + ' hasApiKey=' + !!key + (sameAccount ? '' : ' (switched account, old key cleared)'));
  // 后台校验与昵称补全，不阻塞登录结果
  Promise.resolve().then(() => verifySteamOpenId(params)).then(valid => {
    loginLog('Steam check_authentication valid=' + valid);
    if (!valid) return;
    return resolveSteamName(steamid, key).then(name => {
      loginLog('Steam name=' + (name || '(empty)'));
      if (name) {
        const cur = accounts();
        if (cur.steam && String(cur.steam.steamid) === String(steamid)) { cur.steam.name = name; saveAccounts(cur); }
      }
    });
  }).catch(e => loginLog('Steam verify error: ' + (e && e.message || e)));
  return { ok: true, steamid, name: prev.name || ('Steam ' + steamid.slice(-4)), hasApiKey: !!key };
}

function submitSteamCallbackUrl(rawUrl, apiKey) {
  try {
    const u = new URL(String(rawUrl || '').trim(), 'http://127.0.0.1');
    const params = Object.fromEntries(u.searchParams.entries());
    return applySteamCallback(params, apiKey);
  } catch (e) { return { ok: false, error: '回调链接格式不正确：' + e.message }; }
}

function startSteamLogin(apiKey) {
  return new Promise((resolveOuter) => {
    let settled = false;
    let server = null;
    let timer = null;
    const resolve = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (server) server.close(); } catch (e) { /* ignore */ }
      loginLog('Steam login settled: ' + JSON.stringify(v));
      resolveOuter(v);
    };
    server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/steam-callback') { res.writeHead(404); res.end('Not found'); return; }
      const params = Object.fromEntries(u.searchParams.entries());
      const r = applySteamCallback(params, apiKey);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><body style="background:#1b2838;color:#fff;font:16px sans-serif;text-align:center;padding:80px">' +
        (r.ok ? '<h2>Steam 登录成功</h2><p>可以关闭此页面返回 NebulaX UI</p>'
          : '<h2>登录未完成</h2><p>请复制此页面地址栏链接，粘贴到 NebulaX UI 的 Steam 登录弹窗中</p>') + '</body>');
      resolve(r);
    });
    server.on('error', e => resolve({ ok: false, error: '本地回调端口启动失败：' + e.message }));
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const returnTo = 'http://127.0.0.1:' + port + '/steam-callback';
      const realm = 'http://127.0.0.1:' + port;
      const url = steamOpenIdUrl(returnTo, realm);
      loginLog('Steam login start returnTo=' + returnTo);
      // 用系统浏览器完成 Steam 官方授权，避免内嵌窗口加载 Steam 页面导致客户端闪退
      timer = setTimeout(() => resolve({ ok: false, error: 'Steam 登录超时，请重试' }), 5 * 60 * 1000);
      shell.openExternal(url).catch(e => {
        resolve({ ok: false, error: '无法打开系统浏览器：' + e.message });
      });
    });
  });
}

function saveSteamAccount(steamid, apiKey) {
  const id = String(steamid || '').trim();
  if (!/^\d{15,20}$/.test(id)) throw new Error('SteamID64 应为 15–20 位数字');
  const a = accounts();
  // 换账号时不沿用上一个账号的 Web API Key
  const sameAccount = a.steam && String(a.steam.steamid) === String(id);
  const prev = sameAccount ? a.steam : {};
  const key = String(apiKey || '').trim() || prev.apiKey || '';
  a.steam = { steamid: id, name: prev.name || '', apiKey: key, updatedAt: Date.now() };
  saveAccounts(a);
  loginLog('Steam account saved steamid=' + id + ' hasApiKey=' + !!key + (sameAccount ? '' : ' (switched account, old key cleared)'));
  return { ok: true, steamid: id, apiKey: a.steam.apiKey };
}

function steamErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// 校验 Web API Key 是否属于指定 SteamID（Steam 要求 Key 与目标账号绑定才能读私有游戏库）
async function verifySteamKey(apiKey, steamid) {
  const key = String(apiKey || '').trim();
  const id = String(steamid || '').trim();
  if (!key || !/^\d{15,20}$/.test(id)) {
    return { ok: false, valid: false, name: '', reason: '请先填写有效的 Web API Key 与 SteamID64' };
  }
  const q = new URLSearchParams({ key, steamids: id, format: 'json' });
  try {
    const r = await request(STEAM_SUMMARIES + '?' + q.toString(), { headers: { 'x-webapi-key': key }, timeout: 20000 });
    const players = (r.json && r.json.response && r.json.response.players) || [];
    if (players.length) return { ok: true, valid: true, name: players[0].personaname || '', reason: '' };
    return { ok: true, valid: false, name: '', reason: 'Web API Key 与当前 Steam 账号不匹配（Key 属于另一个 Steam 账号）' };
  } catch (e) {
    if (e.status === 401 || e.status === 403 || /401|403|Access is denied|invalid key|Forbidden/i.test(e.message)) {
      return { ok: true, valid: false, name: '', reason: 'Web API Key 无效、已被撤销或绑定了域名，请在 steamcommunity.com/dev/apikey 重新生成（域名留空）' };
    }
    return { ok: true, valid: false, name: '', reason: '校验 Web API Key 失败：' + e.message };
  }
}

// 用 Web API Key 读取完整游戏库（含私密库）；Steam 偶发返回空 response，做多轮重试
async function steamOwnedGames(apiKey, steamid) {
  const q = new URLSearchParams({
    key: apiKey, steamid, include_appinfo: '1',
    include_played_free_games: '1', format: 'json'
  }).toString();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const base of STEAM_OWNED_URLS) {
      try {
        const r = await request(base + '?' + q, { headers: { 'x-webapi-key': apiKey }, timeout: 20000 });
        const resp = (r.json && r.json.response) || {};
        const list = resp.games || [];
        if (list.length) return list;
        if (Number(resp.game_count) === 0) return [];
        lastErr = steamErr('STEAM_EMPTY', 'Steam 接口暂未返回游戏列表');
      } catch (e) {
        lastErr = e;
        if (e.status === 401 || e.status === 403 || /401|403|Access is denied|invalid key|Forbidden/i.test(e.message)) {
          throw steamErr('STEAM_KEY_INVALID', 'Steam Web API Key 无效、被限制或绑定了域名，请在 steamcommunity.com/dev/apikey 重新生成（域名留空）并填入');
        }
      }
    }
    if (attempt < 2) await sleep(600 * (attempt + 1));
  }
  const check = await verifySteamKey(apiKey, steamid);
  if (!check.valid) throw steamErr('STEAM_KEY_INVALID', check.reason);
  throw steamErr('STEAM_EMPTY', 'Steam 暂未返回游戏列表：可在 Steam 隐私设置中把「游戏详情」设为公开，或稍后重试');
}

async function fetchSteamGames() {
  const a = accounts();
  const st = a.steam || {};
  if (!st.steamid) return { items: [], error: '' };
  if (st.apiKey) {
    try {
      const list = await steamOwnedGames(st.apiKey, st.steamid);
      return {
        items: list.filter(g => g && g.appid && g.name).map(g => steamGameItem(g.appid, g.name, g.playtime_forever)),
        error: '', code: ''
      };
    } catch (e) {
      loginLog('Steam library fetch failed: ' + e.message);
      return { items: [], error: e.message, code: e.code || 'STEAM_API_ERROR' };
    }
  }
  return fetchSteamXml(st.steamid);
}

function steamGameItem(appId, name, playtime) {
  return {
    source: 'steam', appId: String(appId), name: String(name),
    cover: 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/' + appId + '/header.jpg',
    coverAlt: 'https://cdn.cloudflare.steamstatic.com/steam/apps/' + appId + '/header.jpg',
    playtime: Number(playtime || 0)
  };
}
async function fetchSteamXml(steamid) {
  const id = encodeURIComponent(steamid);
  const urls = [
    'https://steamcommunity.com/profiles/' + id + '/games/?xml=1&tab=all',
    'https://steamcommunity.com/profiles/' + id + '/games/?xml=1'
  ];
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const u of urls) {
      try {
        const r = await request(u);
        const games = [];
        const re = /<game>\s*<appID>(\d+)<\/appID>\s*<name>([\s\S]*?)<\/name>/gi;
        let m;
        while ((m = re.exec(r.text))) {
          const name = xmlDecode(m[2]).trim();
          if (name) games.push(steamGameItem(m[1], name, 0));
        }
        // Steam 有时返回 HTML 而非 XML，尝试从页面内嵌 rgGames 解析
        if (!games.length) {
          const hm = r.text.match(/var\s+rgGames\s*=\s*(\[[\s\S]*?\]);/);
          if (hm) {
            try {
              const arr = JSON.parse(hm[1]);
              if (Array.isArray(arr)) {
                for (const g of arr) if (g && g.appid && g.name) games.push(steamGameItem(g.appid, g.name, g.playtime_forever));
              }
            } catch (e) { /* ignore */ }
          }
        }
        if (!games.length) {
          const privateLib = /login\/\?redir|sign in/i.test(r.text);
          return {
            items: [],
            error: privateLib
              ? 'Steam 已限制匿名读取游戏库页面（即使隐私设为公开也会跳转登录），请在登录弹窗点「获取 Web API Key」申请并填入后同步'
              : 'Steam 游戏库暂不可读，请填写 Steam Web API Key 后重试'
          };
        }
        return { items: games, error: '' };
      } catch (e) { lastErr = e.message; }
    }
    if (attempt === 0) await sleep(700);
  }
  loginLog('Steam library fetch failed: ' + lastErr);
  return {
    items: [],
    error: 'Steam 游戏库读取失败：' + lastErr + '。请检查网络，或在 steamcommunity.com/dev/apikey 免费申请 Web API Key 后重试'
  };
}

// ---------------------------------------------------------------- Epic
function epicAuthHeader() {
  return 'Basic ' + Buffer.from(EPIC_CLIENT_ID + ':' + EPIC_CLIENT_SECRET).toString('base64');
}
async function epicToken(params) {
  const body = new URLSearchParams(Object.assign({ token_type: 'eg1' }, params));
  const r = await request(EPIC_OAUTH, {
    method: 'POST', body: body.toString(),
    headers: { Authorization: epicAuthHeader(), 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  if (!r.json || !r.json.access_token) throw new Error('Epic 登录未返回 access_token');
  return r.json;
}
// Epic 启动器客户端 ID 不接受自定义 redirect_uri，使用官方 /id/api/redirect 页面输出 authorizationCode
function epicLoginUrl() {
  const redirect = 'https://www.epicgames.com/id/api/redirect?clientId=' + EPIC_CLIENT_ID + '&responseType=code';
  return 'https://www.epicgames.com/id/login?redirectUrl=' + encodeURIComponent(redirect);
}
function extractEpicCode(raw, bodyText) {
  const tryText = (s) => {
    const t = String(s || '');
    let m = t.match(/[?&](?:code|authorizationCode)=([^&"'\s]+)/i);
    if (m) return decodeURIComponent(m[1]);
    m = t.match(/"authorizationCode"\s*:\s*"([^"]+)"/i);
    return m ? m[1] : '';
  };
  return tryText(raw) || tryText(bodyText);
}
async function finishEpicLogin(code) {
  const tok = await epicToken({ grant_type: 'authorization_code', code });
  const a = accounts();
  const prev = a.epic || {};
  a.epic = {
    accountId: tok.account_id || '',
    displayName: prev.displayName || '',
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || '',
    expiresAt: Date.now() + (Number(tok.expires_in) || 7200) * 1000,
    updatedAt: Date.now()
  };
  saveAccounts(a);
  let displayName = '';
  if (tok.account_id) {
    try {
      const r = await request('https://account-public-service-prod03.ol.epicgames.com/account/api/public/account/' +
        encodeURIComponent(tok.account_id), { headers: { Authorization: 'bearer ' + tok.access_token, 'User-Agent': EPIC_UA } });
      displayName = (r.json && r.json.displayName) || '';
    } catch (e) { /* ignore */ }
  }
  if (displayName) { const cur = accounts(); if (cur.epic) { cur.epic.displayName = displayName; saveAccounts(cur); } }
  return { ok: true, accountId: tok.account_id || '', displayName: displayName || 'Epic 账号' };
}
async function submitEpicCallbackUrl(rawUrl) {
  const code = extractEpicCode(rawUrl);
  if (!code) return { ok: false, error: '回调链接中没有授权码，请复制完整地址栏链接' };
  try { return await finishEpicLogin(code); }
  catch (e) { return { ok: false, error: 'Epic 授权码换取失败：' + e.message }; }
}

// Epic 使用内置浏览器窗口完成官方授权，自动读取 authorizationCode 换取 token，无需手动复制
function startEpicLogin() {
  const url = epicLoginUrl();
  loginLog('Epic login start (embedded browser)');
  return openLoginWindow(url, '登录 Epic 账号', async (u, win) => {
    if (!/epicgames\.com\/id\/api\/redirect/i.test(u) && !/authorizationCode/i.test(u)) return { done: false };
    let bodyText = '';
    try { bodyText = await win.webContents.executeJavaScript('document.body ? document.body.innerText : ""'); }
    catch (e) { /* ignore */ }
    const code = extractEpicCode(u, bodyText);
    if (!code) return { done: false };
    loginLog('Epic authorizationCode detected in embedded browser');
    try { return Object.assign({ done: true }, await finishEpicLogin(code)); }
    catch (e) { return { done: true, ok: false, error: 'Epic 授权码换取失败：' + e.message }; }
  });
}
async function loginEpicCode(code) {
  const c = extractEpicCode(code) || String(code || '').trim();
  if (!c) throw new Error('请粘贴 Epic 授权码，或包含 authorizationCode 的页面内容');
  return finishEpicLogin(c);
}
async function ensureEpicToken() {
  const a = accounts();
  const ep = a.epic || {};
  if (!ep.accessToken) throw new Error('请先登录 Epic 账号');
  if (ep.refreshToken && ep.expiresAt && Date.now() > ep.expiresAt - 5 * 60 * 1000) {
    try {
      const tok = await epicToken({ grant_type: 'refresh_token', refresh_token: ep.refreshToken });
      ep.accessToken = tok.access_token;
      if (tok.refresh_token) ep.refreshToken = tok.refresh_token;
      ep.expiresAt = Date.now() + (Number(tok.expires_in) || 7200) * 1000;
      ep.accountId = tok.account_id || ep.accountId;
      a.epic = ep;
      saveAccounts(a);
    } catch (e) {
      loginLog('Epic refresh_token failed: ' + (e && e.message || e));
      // 旧 accessToken 已过期时不能再拿去喂 legendary，否则只会在下载引擎里报 401
      if (ep.expiresAt && Date.now() > ep.expiresAt) {
        throw new Error('Epic 登录已过期，请重新登录 Epic 账号：' + (e && e.message || '刷新令牌失败'));
      }
    }
  }
  return ep.accessToken;
}
function epicHeaders(token) {
  return { Authorization: 'bearer ' + token, 'User-Agent': EPIC_UA };
}

async function fetchEpicCatalog(namespace, ids, token) {
  if (!ids.length) return {};
  const q = ids.slice(0, 40).map(id => 'id=' + encodeURIComponent(id)).join('&');
  try {
    const r = await request(EPIC_CATALOG + '/' + encodeURIComponent(namespace) + '/bulk/items?' +
      q + '&includeDLCDetails=true&includeMainGameDetails=true&country=CN&locale=' +
      encodeURIComponent(media.readLanguage()), { headers: epicHeaders(token), timeout: 8000 });
    return (r.json && typeof r.json === 'object') ? r.json : {};
  } catch (e) { return {}; }
}

function epicCoverOf(meta) {
  const imgs = (meta && Array.isArray(meta.keyImages)) ? meta.keyImages : [];
  const order = ['DieselGameBoxTall', 'DieselGameBox', 'DieselGameBoxWide', 'OfferImageWide', 'OfferImageTall', 'Thumbnail'];
  for (const t of order) {
    const hit = imgs.find(i => i && i.type === t && i.url);
    if (hit) return hit.url;
  }
  return (imgs.find(i => i && i.url) || {}).url || '';
}

function epicCursorOffset(cursor) {
  try {
    const o = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
    return (o && Number.isInteger(o.offset) && o.offset > 0) ? o.offset : null;
  } catch (e) { return null; }
}

async function fetchEpicGames() {
  const token = await ensureEpicToken();
  const headers = epicHeaders(token);
  const first = await request(EPIC_LIBRARY + '?includeMetadata=true', { headers });
  const firstJson = first.json || {};
  const records = Array.isArray(firstJson.records) ? firstJson.records.slice() : [];
  const firstCursor = (firstJson.responseMetadata && firstJson.responseMetadata.nextCursor) || '';
  const step = epicCursorOffset(firstCursor);
  if (step !== null) {
    // Epic 游标为 {"offset":N}，按批并行拉取分页，遇到末页即停止，无需逐页串行等待
    let pagesDone = 1;
    let stop = false;
    for (let batch = 0; batch < 4 && !stop; batch++) {
      const offsets = [];
      for (let k = 0; k < 10; k++) offsets.push((batch * 10 + k + 1) * step);
      const pages = await mapLimit(offsets, 10, async (off) => {
        const c = Buffer.from(JSON.stringify({ offset: off }), 'utf8').toString('base64');
        const r = await request(EPIC_LIBRARY + '?includeMetadata=true&cursor=' + encodeURIComponent(c), { headers });
        pagesDone++;
        state.progress = '正在获取 Epic 游戏库…（' + pagesDone + ' 页）';
        return (r.json && Array.isArray(r.json.records)) ? r.json.records : [];
      });
      let any = false;
      for (const p of pages) {
        const list = p || [];
        if (list.length) { records.push(...list); any = true; }
        if (list.length < 40) stop = true;
      }
      if (!any) stop = true;
    }
  } else {
    let cursor = firstCursor;
    for (let i = 0; i < 30 && cursor; i++) {
      const r = await request(EPIC_LIBRARY + '?includeMetadata=true&cursor=' + encodeURIComponent(cursor), { headers });
      const j = r.json || {};
      for (const rec of (Array.isArray(j.records) ? j.records : [])) records.push(rec);
      cursor = (j.responseMetadata && j.responseMetadata.nextCursor) || '';
      state.progress = '正在获取 Epic 游戏库…（' + (i + 2) + ' 页）';
    }
  }
  // 目录元数据磁盘缓存：仅首次或新游戏请求 catalog，后续同步秒级完成
  const cache = loadEpicMeta();
  const byNs = new Map();
  const valid = [];
  const seen = new Set();
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.namespace === 'ue' || rec.sandboxType === 'PRIVATE') continue;
    const id = rec.catalogItemId || rec.offerId || '';
    const ns = rec.namespace || '';
    if (!id || !ns) continue;
    const key = id + '|' + (rec.appName || '');
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(rec);
    if (cache.items[id]) continue;
    if (!byNs.has(ns)) byNs.set(ns, new Set());
    byNs.get(ns).add(id);
  }
  const tasks = [];
  for (const [ns, set] of byNs.entries()) {
    const ids = [...set];
    for (let i = 0; i < ids.length; i += 40) tasks.push({ ns, ids: ids.slice(i, i + 40) });
  }
  let done = 0;
  await mapLimit(tasks, 16, async (t) => {
    const part = await fetchEpicCatalog(t.ns, t.ids, token);
    for (const [id, m] of Object.entries(part)) {
      const slim = slimEpicMeta(m);
      if (slim) cache.items[id] = slim;
    }
    done++;
    if (done % 8 === 0 || done === tasks.length) {
      state.progress = '正在补齐 Epic 游戏资料…（' + done + '/' + tasks.length + '）';
    }
  });
  if (tasks.length) saveEpicMeta(cache);
  const items = [];
  for (const rec of valid) {
    const id = rec.catalogItemId || rec.offerId || '';
    const ns = rec.namespace || '';
    const meta = Object.assign({}, cache.items[id] || {}, rec.metadata || {});
    const title = String(meta.title || meta.displayName || rec.sandboxName || rec.appName || '').trim();
    if (!title) continue;
    // 过滤 DLC / Mod / 非游戏条目
    const cats = Array.isArray(meta.categories) ? meta.categories.map(c => String(c && c.path || '').toLowerCase()) : [];
    if (meta.mainGameItem && meta.mainGameItem.id) continue;
    if (cats.includes('mods') || cats.includes('dlc')) continue;
    if (Array.isArray(meta.entitlementTypes) && meta.entitlementTypes.includes('DLC')) continue;
    items.push({
      source: 'epic', appId: id, appName: rec.appName || '', namespace: ns,
      name: title, cover: epicCoverOf(meta), coverAlt: '',
      productSlug: meta.productSlug || meta.slug || (String(meta.url || '').match(/\/p\/([^/?#]+)/) || [])[1] || '', playtime: 0
    });
  }
  return { items, error: '' };
}

// ---------------------------------------------------------------- 合并、封面、查询
function mergeItems(steam, epic) {
  const map = new Map();
  const add = (it) => {
    const key = normName(it.name) || (it.source + ':' + it.appId);
    const hit = map.get(key);
    if (hit) {
      hit.sources = [...new Set(hit.sources.concat([it.source]))];
      hit.apps.push({ source: it.source, appId: it.appId, appName: it.appName || '', namespace: it.namespace || '', productSlug: it.productSlug || '' });
      if (!hit.cover && it.cover) { hit.cover = it.cover; hit.coverAlt = it.coverAlt || ''; }
      hit.playtime = Math.max(hit.playtime || 0, it.playtime || 0);
    } else {
      map.set(key, {
        id: it.source + ':' + it.appId,
        name: it.name,
        origName: it.origName || it.name,
        lang: it.lang || '',
        cover: it.cover || '',
        coverAlt: it.coverAlt || '',
        sources: [it.source],
        apps: [{ source: it.source, appId: it.appId, appName: it.appName || '', namespace: it.namespace || '', productSlug: it.productSlug || '' }],
        playtime: it.playtime || 0
      });
    }
  };
  steam.forEach(add);
  epic.forEach(add);
  return [...map.values()];
}

// 内置引擎下载后的游戏目录（与怀旧商店 localFile / Epic legendary 一致，识别「已下载未入库」）
let localMapCache = { at: 0, map: null };
function localDownloadedMap() {
  if (localMapCache.map && Date.now() - localMapCache.at < 2000) return localMapCache.map;
  const out = new Map();
  const roots = [path.join(paths.root(), 'Games')];
  try {
    const d = (store.getSettings() && store.getSettings().downloadDir || '').trim();
    if (d) roots.push(path.join(d, 'Games'));
  } catch (e) { /* ignore */ }
  const seen = new Set();
  for (const root of roots) {
    if (!root || seen.has(root.toLowerCase()) || !fs.existsSync(root)) continue;
    seen.add(root.toLowerCase());
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory()); }
    catch (e) { continue; }
    for (const d of dirs) {
      const full = path.join(root, d.name);
      const exe = pcDownloader.findGameExe(full, d.name);
      if (!exe) continue;
      const g = { name: d.name, exePath: exe, cwd: path.dirname(exe), args: '', appId: '',
        source: '', platform: 'PC', foundPath: full };
      out.set(normName(d.name), g);
    }
  }
  localMapCache = { at: Date.now(), map: out };
  return out;
}

function installedMap() {
  const out = { steam: new Map(), epic: new Map(), local: localDownloadedMap() };
  try {
    const r = scanPlatforms.scanAll({ platforms: ['steam', 'epic'] });
    for (const g of (r.games || [])) {
      if (g.source === 'steam' && g.appId) out.steam.set(String(g.appId), g);
      if (g.source === 'epic') {
        out.epic.set(normName(g.name), g);
        if (g.foundPath) out.epic.set(String(g.foundPath).toLowerCase(), g);
      }
    }
  } catch (e) { /* ignore */ }
  return out;
}

function findInstalled(item, inst) {
  const names = [...new Set([item.origName, item.name].filter(Boolean).map(normName))];
  for (const app of (item.apps || [])) {
    if (app.source === 'steam') {
      const hit = inst.steam.get(String(app.appId));
      if (hit) return hit;
    } else if (app.source === 'epic') {
      for (const n of names) {
        const hit = inst.epic.get(n);
        if (hit) return hit;
      }
    }
  }
  // 内置下载目录按名称匹配（怀旧与 Epic 均已支持，Steam 内置下载同样按此识别）
  for (const n of names) {
    const hit = inst.local.get(n);
    if (hit) return hit;
  }
  return null;
}

function coverCacheFile(url) {
  const key = crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 20);
  return paths.firstExisting('covers', key + '.webp') || paths.firstExisting('covers', key + '.png') ||
    paths.firstExisting('covers', key + '.jpg') || path.join(paths.covers(), key + '.jpg');
}
async function proxyCover(url) {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) throw new Error('封面地址无效');
  const cached = coverCacheFile(raw);
  if (cached && fs.existsSync(cached)) return { url: 'storecover://' + encodeURIComponent(path.basename(cached)), cached: true };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(raw, { signal: controller.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024 || buf.length < 64) throw new Error('封面大小异常');
    let ext = '.jpg';
    if (buf.slice(0, 4).toString('ascii') === 'RIFF') ext = '.webp';
    else if (buf[0] === 0x89 && buf.slice(1, 4).toString('ascii') === 'PNG') ext = '.png';
    const key = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20);
    const dir = paths.covers();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, key + ext);
    fs.writeFileSync(dest, buf);
    return { url: 'storecover://' + encodeURIComponent(key + ext), cached: false };
  } finally { clearTimeout(timer); }
}

function status() {
  const a = accounts();
  const lib = loadLibrary();
  return {
    steam: {
      loggedIn: !!(a.steam && a.steam.steamid),
      name: (a.steam && a.steam.name) || '',
      steamid: (a.steam && a.steam.steamid) || '',
      hasApiKey: !!(a.steam && a.steam.apiKey),
      apiKey: (a.steam && a.steam.apiKey) || '',
      local: localSteamAccount()
    },
    epic: {
      loggedIn: !!(a.epic && a.epic.accessToken),
      name: (a.epic && a.epic.displayName) || '',
      accountId: (a.epic && a.epic.accountId) || ''
    },
    count: lib.items.length,
    updatedAt: lib.updatedAt,
    errors: lib.errors || [],
    syncing: !!state.syncing,
    progress: state.progress || ''
  };
}

// 批量把 PC 游戏名本地化为当前所选语言；保留 origName 以便切换语言时重译。
// 简体中文优先查免密钥中文数据库（Steam 官方简中商店 + Bangumi），
// 未命中或查询失败时再走现有翻译流程打底，保证译文不错位。
async function translateLibraryNames(items, onDone) {
  const target = media.readLanguage();
  const label = media.languageLabel(target);
  const seen = new Set();
  const todo = [];
  const appIdOf = new Map();
  for (const it of items) {
    const raw = String(it.origName || it.name || '').trim();
    const appId = (it.apps || []).find(a => a.source === 'steam' && a.appId)?.appId || '';
    if (raw && appId && !appIdOf.has(raw)) appIdOf.set(raw, appId);
    if (!raw || seen.has(raw)) continue;
    if (it.lang === target && it.name) continue;
    if (media.textMatchesLanguage(raw, target)) continue;
    seen.add(raw);
    todo.push(raw);
  }
  const map = new Map();
  let dbMatched = 0;
  let done = 0;

  // 第一阶段：中文数据库优先（仅简体中文）；命中则直接采用官方/条目中文名，不调用机翻
  const dbTodo = target === 'zh-CN' ? todo : [];
  let dbCursor = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (dbCursor < dbTodo.length) {
      const raw = dbTodo[dbCursor++];
      let cn = '';
      try { cn = await media.lookupChineseGameName({ name: raw, appId: appIdOf.get(raw) || '' }, target); }
      catch (e) { /* 查询失败由现有流程打底 */ }
      if (cn && cn !== raw) { map.set(raw, cn); dbMatched++; }
      done++;
      if (onDone) onDone(done, todo.length, label, 'db');
    }
  }));

  // 第二阶段：中文库没有或失败的游戏，走现有翻译流程打底
  const rest = todo.filter(raw => !map.has(raw));
  const BATCH = 40;
  const batches = [];
  for (let i = 0; i < rest.length; i += BATCH) batches.push(rest.slice(i, i + BATCH));
  let cursor = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (cursor < batches.length) {
      const batch = batches[cursor++];
      let out = null;
      try { out = await media.translateNames(batch, target); } catch (e) { /* 逐条兜底 */ }
      if (out && out.length === batch.length) {
        batch.forEach((raw, i) => { if (out[i] && out[i] !== raw) map.set(raw, out[i]); });
      } else {
        await Promise.all(batch.map(async raw => {
          let zh = '';
          for (let attempt = 0; attempt < 2 && !zh; attempt++) {
            try { zh = await media.translateName(raw, 'auto', target); } catch (e) { /* 保留原文 */ }
          }
          if (zh && zh !== raw) map.set(raw, zh);
        }));
      }
      done += batch.length;
      if (onDone) onDone(done, todo.length, label, 'translate');
    }
  }));
  for (const it of items) {
    const raw = String(it.origName || it.name || '').trim();
    if (!it.origName && raw) it.origName = raw;
    const zh = map.get(raw);
    if (zh) { it.name = zh; it.lang = target; }
    else if (media.textMatchesLanguage(raw, target)) { it.name = raw; it.lang = target; }
    else if (!it.lang) it.lang = 'unknown';
  }
  return { total: todo.length, done, translated: map.size, dbMatched };
}

// 切换界面语言后，仅重译已同步的 PC 游戏名，不重新拉取账号数据
async function relocalizeLibrary() {
  const target = media.readLanguage();
  const d = loadLibrary();
  if (!d.items.length) return { ok: true, total: 0 };
  if (d.items.every(it => it.lang === target)) return { ok: true, total: 0, skipped: true };
  const r = await translateLibraryNames(d.items);
  saveLibrary(d.items, d.errors);
  return { ok: true, ...r };
}

const state = { syncing: false, progress: '' };
async function syncLibrary() {
  if (state.syncing) return status();
  const a = accounts();
  if (!(a.steam && a.steam.steamid) && !(a.epic && a.epic.accessToken)) {
    return { ok: false, error: '请先登录 Steam 或 Epic 账号', ...status() };
  }
  state.syncing = true; state.progress = '正在同步游戏库…';
  const errors = [];
  const prev = loadLibrary().items;
  let steam = [], epic = [];
  try {
    const jobs = [];
    if (a.steam && a.steam.steamid) {
      jobs.push(fetchSteamGames().then(r => {
        steam = r.items;
        if (r.error) {
          if (!steam.length) {
            const cached = prev.filter(it => Array.isArray(it.sources) && it.sources.includes('steam'));
            if (cached.length) { steam = cached; errors.push(r.error + '（已保留上次同步的 Steam 游戏）'); }
            else errors.push(r.error);
          } else errors.push(r.error);
        }
      }).catch(e => {
        const cached = prev.filter(it => Array.isArray(it.sources) && it.sources.includes('steam'));
        steam = cached;
        errors.push('Steam 游戏库读取失败：' + e.message + (cached.length ? '（已保留上次同步的 Steam 游戏）' : ''));
      }));
    }
    if (a.epic && a.epic.accessToken) {
      jobs.push(fetchEpicGames().then(r => {
        epic = r.items;
        if (!epic.length) epic = prev.filter(it => Array.isArray(it.sources) && it.sources.includes('epic'));
      }).catch(e => {
        epic = prev.filter(it => Array.isArray(it.sources) && it.sources.includes('epic'));
        errors.push('Epic 游戏库读取失败：' + e.message);
        if (/401|403|token|expired/i.test(e.message)) {
          const cur = accounts(); if (cur.epic) { delete cur.epic.accessToken; saveAccounts(cur); }
          errors[errors.length - 1] += '（请重新登录 Epic）';
        }
      }));
    }
    await Promise.all(jobs);
    if (steam.length && a.steam && a.steam.steamid && !a.steam.name) {
      const name = await resolveSteamName(a.steam.steamid, a.steam.apiKey);
      if (name) { const cur = accounts(); if (cur.steam) { cur.steam.name = name; saveAccounts(cur); } }
    }
    const merged = mergeItems(steam, epic);
    state.progress = '正在按' + media.languageLabel(media.readLanguage()) + '本地化游戏名…';
    await translateLibraryNames(merged, (done, total, label, phase) => {
      state.progress = phase === 'db'
        ? '正在从中文游戏库匹配游戏名… ' + done + ' / ' + total
        : '正在翻译游戏名为' + label + ' ' + done + ' / ' + total + '…';
    });
    saveLibrary(merged, errors);
    state.progress = '同步完成：' + merged.length + ' 款游戏';
    return { ok: true, count: merged.length, errors, ...status() };
  } catch (e) {
    state.progress = '';
    return { ok: false, error: e.message, ...status() };
  } finally { state.syncing = false; }
}

async function listItems(platform, q, installedOnly, page, pageSize, sort) {
  const lib = loadLibrary();
  const inst = installedMap();
  const games = store.getGames();
  const query = String(q || '').trim().toLowerCase();
  const collator = new Intl.Collator(media.languageConfig(media.readLanguage()).collator || 'zh-CN');
  let list = lib.items.map(it => {
    const local = findInstalled(it, inst);
    const inLib = games.some(g => g.pcStoreId === it.id ||
      (local && (g.exePath === local.exePath || (g.appId && g.appId === it.apps.find(a => a.source === 'steam')?.appId))));
    return {
      id: it.id, name: it.name, cover: it.cover || '', coverAlt: it.coverAlt || '',
      sources: it.sources, apps: it.apps, playtime: it.playtime || 0,
      installed: !!local, exePath: local ? local.exePath : '',
      inLibrary: !!inLib, platformLabel: it.sources.map(s => s === 'steam' ? 'Steam' : 'Epic').join(' + ')
    };
  });
  if (platform === 'steam' || platform === 'epic') list = list.filter(it => it.sources.includes(platform));
  if (installedOnly) list = list.filter(it => it.installed);
  if (query) {
    const isInitials = /^[a-z]+$/.test(query);
    list = list.filter(it => String(it.name || '').toLowerCase().includes(query) ||
      (isInitials && media.matchesInitialsQuery(it.name, query)));
  }
  // 排序只作用于当前 PC 商店查询结果，不影响我的游戏库排序
  if (sort === 'name') list.sort((a, b) => collator.compare(a.name, b.name));
  else if (sort === 'playtime') list.sort((a, b) => (Number(b.playtime) || 0) - (Number(a.playtime) || 0) || collator.compare(a.name, b.name));
  else list.sort((a, b) => (Number(b.installed) - Number(a.installed)) || collator.compare(a.name, b.name));
  const total = list.length;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 12));
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(1, Math.min(pages, Number(page) || 1));
  return { items: list.slice((p - 1) * size, p * size), total, pages, page: p, pageSize: size };
}

function getItem(id) {
  return loadLibrary().items.find(it => it.id === id) || null;
}

// ---------------------------------------------------------------- 下载 / 安装 / 落库
const jobs = Object.create(null);
function progress(jobId) { return jobs[jobId] ? Object.assign({}, jobs[jobId]) : { phase: 'unknown' }; }

function addToLibrary(item, local, settings) {
  const games = store.getGames();
  const steamApp = (item.apps || []).find(a => a.source === 'steam');
  const dup = games.find(g => g.pcStoreId === item.id || g.exePath === local.exePath ||
    (steamApp && g.appId && g.appId === steamApp.appId));
  let game = dup;
  if (!game) {
    const source = local.source || (item.sources && item.sources[0]) || 'pc';
    game = {
      id: 'g' + Date.now() + Math.floor(Math.random() * 10000),
      name: item.name || local.name,
      exePath: local.exePath,
      args: local.args || '',
      appId: local.appId || (steamApp ? steamApp.appId : ''),
      cwd: local.cwd || path.dirname(local.exePath),
      platform: source === 'steam' ? 'Steam' : 'Epic',
      platformId: source === 'steam' ? 'steam' : 'epic',
      favorite: false, lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
      addedAt: Date.now(), description: '', pcStoreId: item.id
    };
    games.push(game);
    store.saveGames(games);
  }
  return game;
}

// 本地导入：按用户手动输入的游戏名解析官方英文名与 Steam appId，
// 让 PC 手动导入与 PC 商店入库使用完全一致的素材/截图/简介链路。
// 依次尝试：Steam 官方简中库 → 中文译英文 → IGDB 规范英文名与其 Steam 链接。
async function resolveImportMediaName(name, lang) {
  const q = String(name || '').trim();
  if (!q) return { searchName: '', appId: '' };
  const lc = media.languageConfig(lang || media.readLanguage());
  const cnHit = lc.code === 'zh-CN' ? await media.fetchSteamChineseLibrary({ name: q }, lc) : null;
  let en = '';
  if (media.textMatchesLanguage(q, 'zh-CN')) en = await media.translateName(q, 'auto', 'en');
  if (cnHit) {
    return { searchName: String(cnHit.enHint || en || cnHit.chineseName || q).trim(), appId: String(cnHit.appId || '') };
  }
  const tryName = en || q;
  let meta = null;
  try { meta = await media.fetchIgdbMetadata({ name: tryName, id: 'import-resolve' }, {}); }
  catch (e) { /* IGDB 未命中时保持译名继续走商店流程 */ }
  if (meta && media.looksRelatedName(tryName, meta.name)) {
    let appId = '';
    for (const w of (Array.isArray(meta.websites_expanded) ? meta.websites_expanded : [])) {
      const m = /store\.steampowered\.com\/app\/(\d+)/i.exec(String(w && w.url || ''));
      if (m) { appId = m[1]; break; }
    }
    return { searchName: String(meta.name || tryName), appId };
  }
  return { searchName: tryName, appId: '' };
}

async function fetchAndApplyMedia(game, job, settings, explicitLang, opts = {}) {
  job.phase = 'media'; job.step = '正在下载封面与游戏资料…';
  const lang = explicitLang || media.readLanguage(settings);
  job.step = '正在按' + media.languageLabel(lang) + '下载封面与游戏资料…';
  try {
    // 用同 id 的搜索副本传入官方英文名/appId，写回仍按 game.id 定位，不改动用户名称
    const searchGame = Object.assign({}, game, {
      name: opts.searchName || game.name,
      appId: opts.appId || game.appId || ''
    });
    // PC 游戏资料先查中文库（Steam 官方简中按 appId/名称 → Bangumi），
    // 命中直接用中文简介并用官方英文名对齐 IGDB/Steam 素材；未命中才走 IGDB 搜索 + 翻译
    const lc = media.languageConfig(lang);
    let localized = null, searchName = '', appId = searchGame.appId;
    if (lc.code === 'zh-CN') {
      job.step = '正在查询中文游戏资料库…';
      const cn = await media.fetchPcChineseLibrary(searchGame, lc);
      if (cn && cn.description) {
        localized = cn;
        searchName = String(cn.enHint || '').trim();
        if (!searchName && !media.textMatchesLanguage(searchGame.name, 'zh-CN')) searchName = searchGame.name;
        appId = String(cn.appId || appId);
      }
    }
    const b = await media.fetchGameBundle(Object.assign({}, searchGame, { appId }), settings, lang,
      step => { job.step = step; },
      { rename: !opts.keepName, localized, searchName });
    if (b && !b.error) {
      const games = store.getGames();
      const g = games.find(x => x.id === game.id);
      if (g) {
        if (b.description) { g.descriptionZh = b.description; g.descriptionSource = b.descriptionSource || ''; }
        if (b.releaseDate) g.releaseDate = b.releaseDate;
        if (b.developers && b.developers.length) g.developers = b.developers;
        if (b.publishers && b.publishers.length) g.publishers = b.publishers;
        if (b.genres && b.genres.length) g.genres = b.genres;
        if (b.modes && b.modes.length) g.modes = b.modes;
        if (b.ageRating) g.ageRating = b.ageRating;
        if (b.rating) { g.rating = b.rating; g.ratingSource = b.ratingSource || ''; }
        if (b.criticScore) g.criticScore = b.criticScore;
        if (b.links && b.links.length) g.links = b.links;
        if (b.shots) g.shots = b.shots;
        if (!opts.keepName && b.localizedName) g.name = b.localizedName;
        g.mediaVersion = (g.mediaVersion || 0) + 1;
        store.saveGames(games);
        job.name = g.name;
      }
      job.okCount = b.okCount || 0;
    }
  } catch (e) { job.warn = '资料获取失败：' + String(e.message || e).slice(0, 120); }
}

function safeDir(name) {
  return String(name || 'PC Game').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60) || 'PC Game';
}
function steamLang() {
  const lang = String(media.readLanguage() || 'zh-CN').toLowerCase();
  if (lang.startsWith('zh-tw') || lang.startsWith('zh-hk')) return 'tchinese';
  if (lang.startsWith('zh')) return 'schinese';
  const map = { en: 'english', ja: 'japanese', ko: 'koreana', ru: 'russian', de: 'german',
    fr: 'french', es: 'spanish', pt: 'portuguese', it: 'italian', pl: 'polish', tr: 'turkish' };
  return map[lang.slice(0, 2)] || 'english';
}
// ---------------------------------------------------------------- 本机 Steam 客户端登录态复用
function steamClientExe() {
  if (process.env.NEBULA_STEAM_ROOT) {
    const custom = path.join(process.env.NEBULA_STEAM_ROOT, 'steam.exe');
    if (fs.existsSync(custom)) return custom;
  }
  const roots = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Steam'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Steam'),
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam'
  ].filter(Boolean);
  for (const dir of roots) {
    const exe = path.join(dir, 'steam.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return '';
}

function steamClientStatus() {
  const exe = steamClientExe();
  if (!exe) return { installed: false, loggedIn: false, account: '' };
  const dir = path.dirname(exe);
  let loggedIn = false, account = '';
  try {
    const vdf = fs.readFileSync(path.join(dir, 'config', 'loginusers.vdf'), 'utf8');
    // loginusers.vdf 里每个账号块含 "RememberPassword" "1" / "AllowAutoLogin" "1" 与 "AccountName" "xxx"
    const blocks = vdf.split(/"\d{16,20}"/).slice(1);
    for (const b of blocks) {
      if (!/"(?:RememberPassword|AllowAutoLogin|MostRecent)"\s+"1"/i.test(b)) continue;
      const m = b.match(/"AccountName"\s+"([^"]+)"/i);
      loggedIn = true;
      account = m ? m[1] : '';
      break;
    }
  } catch (e) { /* ignore */ }
  if (!loggedIn) {
    try {
      const ud = path.join(dir, 'userdata');
      if (fs.existsSync(ud) && fs.readdirSync(ud).some(n => /^\d{5,20}$/.test(n))) loggedIn = true;
    } catch (e) { /* ignore */ }
  }
  return { installed: true, loggedIn, account, exe };
}

// Steam 下载进行中的状态位（Steam4NET EAppState）：
// UpdateRunning 0x100 / UpdateStarted 0x400 / Preallocating 0x80000 /
// Downloading 0x100000 / Staging 0x200000 / Committing 0x400000 / UpdateStopping 0x800000
// 注意：Steam 更新已安装游戏时 0x4（FullyInstalled）可能仍保留，必须结合字节与状态位判断，
// 不能仅凭 0x4 就认为下载完成，否则会只跳一次进度就直接置 100% 并入库。
const STEAM_ACTIVE_FLAGS = 0x100 | 0x400 | 0x80000 | 0x100000 | 0x200000 | 0x400000 | 0x800000;

// Steam 下载期间 appmanifest 的 BytesDownloaded 可能长时间不刷新（实测一个多小时不写一次），
// 只按 1 秒读 ACF 会出现进度长时间不动。Steam 每 60 秒会在 logs/content_log.txt 写一行
// "Current download rate: xx.xx Mbps"（十进制 Mbit/s），以 ACF 字节数为锚点、速率逐秒推算
// 即可实现平滑进度，ACF 一旦写入新值就立刻校准，避免误差累积。
function steamLogRateRows(root) {
  const file = path.join(root, 'logs', 'content_log.txt');
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const take = Math.min(size, 512 * 1024);
      buf = Buffer.alloc(take);
      fs.readSync(fd, buf, 0, take, size - take);
    } finally { fs.closeSync(fd); }
  } catch (e) { return []; }
  const text = buf.toString('utf8');
  const re = /\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]\s+Current download rate:\s+([\d.]+)\s+Mbps/g;
  const rows = [];
  let m;
  while ((m = re.exec(text))) {
    const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    const mbps = Number(m[7]);
    if (Number.isFinite(ts) && Number.isFinite(mbps)) rows.push({ ts, bps: mbps * 1_000_000 / 8 });
  }
  return rows;
}
function steamLogRate(root) {
  const rows = steamLogRateRows(root);
  const last = rows[rows.length - 1];
  return rows.length ? { bps: last.bps, fresh: Date.now() - last.ts <= 120000, rows } : { bps: 0, fresh: false, rows };
}
// 把 [sinceMs, untilMs] 区间内日志速率积分，补回 ACF 写入之后已下载的字节数
function steamLogBytesBetween(root, sinceMs, untilMs, rows) {
  if (!sinceMs || untilMs <= sinceMs) return 0;
  const all = rows || steamLogRateRows(root);
  if (all.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < all.length; i++) {
    const from = all[i].ts;
    const to = i + 1 < all.length ? all[i + 1].ts : untilMs;
    const a = from > sinceMs ? from : sinceMs;
    const b = to < untilMs ? to : untilMs;
    if (b <= a || b - a > 300000) continue; // 断档超过 5 分钟（Steam 关过）不积分
    total += all[i].bps * (b - a) / 1000;
  }
  return Math.round(total);
}

// 从本机 Steam 客户端的 appmanifest 读取下载进度与状态（Steam Web API 不提供下载进度）
function steamClientDownloadStatus(appId) {
  const exe = steamClientExe();
  if (!exe) return { found: false };
  const root = path.dirname(exe);
  const libs = [root];
  try {
    const txt = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    const re = /"path"\s+"([^"]+)"/g;
    let m;
    while ((m = re.exec(txt))) {
      const p = String(m[1]).replace(/\\\\/g, '\\').trim();
      if (p && !libs.includes(p)) libs.push(p);
    }
  } catch (e) { /* ignore */ }
  for (const lib of libs) {
    const acfPath = path.join(lib, 'steamapps', 'appmanifest_' + appId + '.acf');
    let txt = '', acfMtimeMs = 0;
    try {
      txt = fs.readFileSync(acfPath, 'utf8');
      acfMtimeMs = fs.statSync(acfPath).mtimeMs;
    } catch (e) { continue; }
    const acf = {};
    const re = /"([^"]+)"\s+"([^"]*)"/g;
    let m;
    while ((m = re.exec(txt))) acf[m[1]] = m[2];
    const got = Number(acf.BytesDownloaded || 0), total = Number(acf.BytesToDownload || 0);
    const staged = Number(acf.BytesStaged || 0), toStage = Number(acf.BytesToStage || 0);
    const flags = Number(acf.StateFlags || 0);
    const common = path.join(lib, 'steamapps', 'common', acf.installdir || '');
    const foundExe = acf.installdir ? pcDownloader.findGameExe(common, acf.name) : '';
    // 下载字节允许 1MB / 0.1% 误差；安装暂存同理
    const bytesComplete = total > 0 && got >= total - Math.min(1048576, Math.ceil(total * 0.001));
    const stageComplete = toStage <= 0 || staged >= toStage - Math.min(1048576, Math.ceil(toStage * 0.001));
    const active = (flags & STEAM_ACTIVE_FLAGS) !== 0;
    // 进度只按 ACF 的 BytesDownloaded/BytesToDownload 计算：
    // steamapps/downloading/<appid> 里 Steam 会预分配整块文件，目录体积会瞬间接近总大小，
    // 用它估算会不管实际进度直接跳到 99.9%，因此不能作为进度依据。
    let phase;
    if (total > 0 && !bytesComplete) phase = 'downloading';
    else if (total === 0 && !(flags & 0x4) && active) phase = 'downloading';
    else if (active || !stageComplete) phase = 'installing';
    else if (foundExe || (flags & 0x4)) phase = 'done';
    else phase = 'installing';
    return { found: true, name: acf.name || '', got, total, staged, toStage,
      flags, phase, exePath: foundExe, installDir: common, root, acfMtimeMs };
  }
  return { found: false };
}

const clientWatchers = new Map();
function stopClientWatch(jobId) {
  const t = clientWatchers.get(jobId);
  if (t) { clearInterval(t); clientWatchers.delete(jobId); }
}
function fmtBytes(n) {
  return (Math.round(Number(n || 0) / 1048576 * 10) / 10) + ' MB';
}
// 生成可轮询的 Steam 客户端下载任务，近实时展示进度；下载完成后按所选语言补素材再置 done
function trackSteamClientDownload(appId, name) {
  const jobId = Math.random().toString(36).slice(2, 10);
  const job = jobs[jobId] = {
    phase: 'queued', name: name || ('Steam ' + appId), step: '已唤起 Steam 客户端，等待下载开始…',
    progress: 0, platform: 'steam-client', steamAppId: String(appId), startedAt: Date.now()
  };
  const finishDone = async (st) => {
    if (job.phase === 'done' || job.phase === 'media') return;
    stopClientWatch(jobId);
    job.phase = 'media';
    job.progress = 100;
    if (st.total) job.downloaded = fmtBytes(st.total) + ' / ' + fmtBytes(st.total);
    job.step = '下载完成，正在加入游戏库…';
    let exePath = st.exePath || '';
    if (!exePath) {
      try {
        const hit = (scanPlatforms.scanSteam().games || []).find(g => String(g.appId) === String(appId));
        if (hit) exePath = hit.exePath;
      } catch (e) { /* ignore */ }
    }
    // 未同步 PC 商店索引时也能按 AppID 入库，不依赖 getItem 命中
    const item = getItem('steam:' + appId) || {
      id: 'steam:' + appId, name: st.name || job.name, origName: st.name || '',
      sources: ['steam'], apps: [{ source: 'steam', appId: String(appId) }]
    };
    if (!exePath) {
      job.phase = 'done';
      job.step = '下载完成，但未找到游戏主程序，请到商店点「加入游戏库」';
      return;
    }
    let game;
    try {
      const local = { source: 'steam', exePath, cwd: path.dirname(exePath), args: '',
        appId: String(appId), name: item.name };
      game = addToLibrary(item, local, store.getSettings());
      job.gameId = game.id; job.installed = true;
    } catch (e) {
      job.phase = 'done';
      job.step = '下载完成，请到商店点「加入游戏库」';
      return;
    }
    // 与怀旧 / Epic 一致：素材下载完成后再置 done，前端在 done 时统一刷新库与封面，
    // 并按当前所选语言请求 Steam 商店资料、翻译名称/简介/详情。
    const cfg = store.getSettings();
    const lang = media.readLanguage(cfg);
    const mediaJob = { phase: 'media', okCount: 0, warn: '' };
    await fetchAndApplyMedia(game, mediaJob, cfg, lang);
    if (job.phase === 'canceled') return;
    job.warn = mediaJob.warn || '';
    job.okCount = mediaJob.okCount || 0;
    job.phase = 'done';
    job.step = mediaJob.warn
      ? ('下载完成，已加入游戏库（' + mediaJob.warn + '）')
      : ('下载完成，已按' + media.languageLabel(lang) + '更新素材并加入游戏库');
  };
  const timer = setInterval(async () => {
    const j = jobs[jobId];
    if (!j || ['done', 'error', 'canceled', 'media'].includes(j.phase)) { stopClientWatch(jobId); return; }
    const st = steamClientDownloadStatus(appId);
    if (st.found) {
      if (st.phase === 'done') { await finishDone(st); return; }
      if (st.phase === 'downloading' || st.phase === 'installing') {
        j.phase = st.phase === 'installing' ? 'installing' : 'downloading';
        const now = Date.now();
        const rate = steamLogRate(st.root);
        // 以 ACF 的 BytesDownloaded 为锚点、content_log 的真实速率逐秒推算；
        // ACF 一旦写入新字节就立刻校准，避免长时间不刷新的 ACF 让进度停在原地。
        if (j.steamAnchorAt !== st.acfMtimeMs) {
          if (st.got > (j.steamAnchorBytes || 0) || (st.got > 0 && st.got < (j.steamAnchorBytes || 0))) {
            j.steamAnchorBytes = st.got;
            j.steamExtraBytes = 0;
          } else if (j.steamAnchorBytes === undefined) {
            j.steamAnchorBytes = st.got;
            j.steamExtraBytes = steamLogBytesBetween(st.root, st.acfMtimeMs, now, rate.rows);
          }
          j.steamAnchorAt = st.acfMtimeMs;
          j.steamAccrualAt = now;
        }
        if (st.phase === 'downloading' && rate.fresh && rate.bps > 0 && j.steamAccrualAt) {
          const dt = (now - j.steamAccrualAt) / 1000;
          if (dt > 0 && dt < 10) j.steamExtraBytes = (j.steamExtraBytes || 0) + rate.bps * dt;
        }
        j.steamAccrualAt = now;
        let gotNow = (j.steamAnchorBytes || 0) + (j.steamExtraBytes || 0);
        if (st.total > 0) gotNow = Math.min(st.total, gotNow);
        gotNow = Math.max(gotNow, st.got || 0);
        if (st.total > 0) gotNow = Math.min(st.total, gotNow);
        const pct = st.total > 0
          ? Math.min(99.9, Math.round(gotNow / st.total * 1000) / 10)
          : (st.phase === 'installing' && st.toStage > 0
            ? Math.min(99.9, 95 + Math.round(st.staged / st.toStage * 49) / 10)
            : 0);
        j.progress = Math.max(j.progress || 0, pct);
        j.downloaded = st.total > 0 ? (fmtBytes(gotNow) + ' / ' + fmtBytes(st.total)) : '';
        j.speed = rate.fresh && rate.bps > 0
          ? ((Math.round(rate.bps / 1048576 * 10) / 10) + ' MB/s') : '';
        j.step = st.phase === 'installing'
          ? (st.toStage > 0 && st.staged > 0
            ? ('Steam 客户端正在安装游戏…（' + fmtBytes(st.staged) + ' / ' + fmtBytes(st.toStage) + '）')
            : 'Steam 客户端正在安装游戏…')
          : (st.total > 0 ? 'Steam 客户端下载中…' : 'Steam 客户端正在准备下载…');
      }
    } else if (Date.now() - j.startedAt > 120000) {
      j.phase = 'error'; j.error = 'Steam 客户端未开始下载，请确认客户端已登录并重试';
      j.step = j.error;
      stopClientWatch(jobId);
    }
  }, 1000); // 每 1 秒读取一次 Steam 客户端 ACF 进度
  if (timer.unref) timer.unref();
  clientWatchers.set(jobId, timer);
  return jobId;
}

// 复用本机 Steam 客户端已登录状态直接下载，无需在本应用填写账号密码
async function steamClientInstall(appId, name) {
  const st = steamClientStatus();
  if (!st.installed) return { ok: false, error: '未检测到本机 Steam 客户端，请安装并登录 Steam 后再试，或填写 Steam 账号密码使用内置下载' };
  if (!st.loggedIn) return { ok: false, needLogin: true, error: '本机 Steam 客户端尚未登录，请先登录 Steam 客户端一次，之后即可免填账号密码下载' };
  const id = String(appId || '').trim();
  if (!/^\d+$/.test(id)) return { ok: false, error: '无效的 Steam AppID' };
  const url = 'steam://install/' + id;
  try { await shell.openExternal(url); }
  catch (e) { return { ok: false, error: '唤起 Steam 客户端失败：' + (e && e.message || e) }; }
  loginLog('steam client install appId=' + id + ' account=' + st.account);
  return { ok: true, via: 'steam-client', job: trackSteamClientDownload(id, name), url, account: st.account };
}

// ---------------------------------------------------------------- Epic 官方客户端下载（不再使用内置下载引擎）
// 新版 eglv2 客户端的原生登录态（用户在 Epic 启动器内直接登录时，本应用无需再登录一次）
function epicNativeAccount() {
  if (!process.env.LOCALAPPDATA) return { loggedIn: false, account: '' };
  const root = path.join(process.env.LOCALAPPDATA, 'com.epicgames.eglv2');
  const token = path.join(root, 'auth', 'access-token-prod.dpapi');
  const info = path.join(root, 'auth', 'auth.json');
  let account = '';
  try {
    const d = JSON.parse(fs.readFileSync(info, 'utf8'));
    const p = d && (d.prod || d);
    account = String((p && p.account_info && (p.account_info.display_name || p.account_info.email)) || '').trim();
  } catch (e) { /* ignore */ }
  let hasToken = false;
  try { hasToken = fs.statSync(token).size > 0; } catch (e) { /* ignore */ }
  return { loggedIn: hasToken || !!account, account };
}

function epicClientStatus() {
  const exe = scanPlatforms.epicClientExe();
  const a = accounts().epic || {};
  const native = epicNativeAccount();
  return { installed: !!exe, loggedIn: !!(a.accessToken || native.loggedIn),
    account: a.displayName || native.account || '', exe };
}

async function epicClientOpen() {
  const exe = scanPlatforms.epicClientExe();
  if (!exe) return { ok: false, error: '未检测到本机 Epic 客户端，请先安装 Epic Games Launcher' };
  try { await shell.openExternal('com.epicgames.launcher://'); return { ok: true }; }
  catch (e) {
    try {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
      if (child.unref) child.unref();
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  }
}

// 收集 Epic 启动器日志文件：同时兼容经典版（EpicGamesLauncher\Saved\Logs）与
// 新版 eglv2（com.epicgames.eglv2\logs\EpicGamesLauncher_YYYY-MM-DD_*.log）
function epicLogFiles() {
  const files = [];
  const add = p => { if (p && !files.includes(p)) files.push(p); };
  if (process.env.NEBULA_EPIC_LOG) add(process.env.NEBULA_EPIC_LOG);
  if (process.env.LOCALAPPDATA) {
    const v2 = path.join(process.env.LOCALAPPDATA, 'com.epicgames.eglv2', 'logs');
    try {
      for (const e of fs.readdirSync(v2, { withFileTypes: true })) {
        if (e.isFile() && /^EpicGamesLauncher.*\.log$/i.test(e.name)) add(path.join(v2, e.name));
      }
    } catch (e) { /* ignore */ }
    add(path.join(process.env.LOCALAPPDATA, 'EpicGamesLauncher', 'Saved', 'Logs', 'EpicGamesLauncher.log'));
    add(path.join(process.env.LOCALAPPDATA, 'Epic Games', 'Launcher', 'Saved', 'Logs', 'EpicGamesLauncher.log'));
  }
  return files.map(f => {
    try { return { file: f, mtimeMs: fs.statSync(f).mtimeMs }; }
    catch (e) { return null; }
  }).filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 2).map(x => x.file);
}

// 新版 eglv2 的 download/activity.json 记录安装完成事件（key = namespace:itemId:artifactId）
function epicActivitySignal(key) {
  const k = String(key || '').trim().toLowerCase();
  if (!k) return { active: false, installedAt: 0 };
  const files = [];
  if (process.env.NEBULA_EPIC_ACTIVITY) files.push(process.env.NEBULA_EPIC_ACTIVITY);
  if (process.env.LOCALAPPDATA) {
    files.push(path.join(process.env.LOCALAPPDATA, 'com.epicgames.eglv2', 'download', 'activity.json'));
  }
  let active = false, installedAt = 0;
  for (const f of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    if (!data || typeof data !== 'object') continue;
    for (const rows of Object.values(data)) {
      if (!Array.isArray(rows)) continue;
      for (const r of rows) {
        if (!r || !String(r.key || '').toLowerCase().includes(k)) continue;
        const kind = String(r.kind || '').toLowerCase();
        if (kind === 'installed') installedAt = Math.max(installedAt, Number(r.at) || 0);
        else if (/install|download|queue|patch/i.test(kind)) active = true;
      }
    }
  }
  return { active, installedAt };
}

// 解析 Epic 启动器日志中的下载信号（新老客户端格式通用）：
//  新版：category=Download.ManifestSizesComputed / event Download.Started /
//        category=Download.ThroughputPeakRaised peak_bytes_per_sec= / event Download.Ended outcome="completed"
//  经典：百分比、MB/s、bytes 进度行
function epicParseLogFile(file, key) {
  const k = String(key || '').trim().toLowerCase();
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const take = Math.min(size, 256 * 1024);
      buf = Buffer.alloc(take);
      fs.readSync(fd, buf, 0, take, size - take);
    } finally { fs.closeSync(fd); }
  } catch (e) { return null; }
  const lines = buf.toString('utf8').split(/\r?\n/).slice(-400);
  const sig = { pct: 0, speedBps: 0, totalBytes: 0, downloadBytes: 0, gotBytes: 0,
    active: false, doneAt: 0, startedAt: 0 };
  for (const line of lines) {
    const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/);
    const lineTs = tsMatch ? Date.parse(tsMatch[1]) || 0 : 0;
    const appNamed = k && line.toLowerCase().includes(k);
    const isDownloadLine = /download|install|chunk|progress|bytes|throughput/i.test(line);
    if (!isDownloadLine) continue;
    // 新版 eglv2 事件：仅对当前游戏的事件采信完成/开始信号
    if (/event Download\.Ended\b/.test(line) && appNamed && /outcome="completed"/.test(line)) {
      sig.doneAt = Math.max(sig.doneAt, lineTs || Date.now());
    }
    if (/category=Download\.QueueOperationFinished\b/.test(line) && appNamed && /result=success/.test(line)) {
      sig.doneAt = Math.max(sig.doneAt, lineTs || Date.now());
    }
    if ((/event Download\.Started\b/.test(line) || /category=Download\.QueueOperationStarted\b/.test(line)) && appNamed) {
      sig.active = true;
      sig.startedAt = Math.max(sig.startedAt, lineTs);
    }
    const peak = line.match(/peak_bytes_per_sec=([\d.]+)/);
    if (peak) sig.speedBps = Math.max(sig.speedBps, Number(peak[1]));
    const avg = line.match(/avg_transfer_bps=([\d.]+)/);
    if (avg && appNamed) sig.speedBps = Math.max(sig.speedBps, Number(avg[1]));
    const totalInstall = line.match(/total_install_bytes=([\d.]+)/);
    if (totalInstall && appNamed) sig.totalBytes = Math.max(sig.totalBytes, Number(totalInstall[1]));
    const totalDl = line.match(/total_download_bytes=([\d.]+)/);
    if (totalDl && appNamed) sig.downloadBytes = Math.max(sig.downloadBytes, Number(totalDl[1]));
    // ManifestSizesComputed 会被多个游戏触发，只采信当前游戏的 app_id
    const sizes = line.match(/category=Download\.ManifestSizesComputed\b.*?\bbytes=(\d+)\s+total_bytes=(\d+)/);
    if (sizes && (!k || line.toLowerCase().includes(k))) {
      sig.downloadBytes = Math.max(sig.downloadBytes, Number(sizes[1]));
      sig.totalBytes = Math.max(sig.totalBytes, Number(sizes[2]));
    }
    const pm = line.match(/(?:^|[\s:([])(\d{1,3}(?:\.\d+)?)\s*%/);
    if (pm) { const v = Number(pm[1]); if (v > 0 && v <= 100) sig.pct = Math.max(sig.pct, v / 100); }
    const sm = line.match(/([\d.]+)\s*(GB|MB|KB)\s*\/\s*s\b/i);
    if (sm) {
      const u = sm[2].toUpperCase();
      sig.speedBps = Math.max(sig.speedBps, Number(sm[1]) * (u === 'GB' ? 1e9 : u === 'MB' ? 1e6 : 1e3));
    } else {
      const mm = line.match(/([\d.]+)\s*Mbps\b/i);
      if (mm) sig.speedBps = Math.max(sig.speedBps, Number(mm[1]) * 1e6 / 8);
    }
    const bm = line.match(/([\d,]+)\s*(?:\/|\s+of\s+)\s*([\d,]+)\s*(?:bytes|Bytes|B\b)/);
    if (bm) {
      sig.gotBytes = Math.max(sig.gotBytes, Number(bm[1].replace(/,/g, '')));
      sig.totalBytes = Math.max(sig.totalBytes, Number(bm[2].replace(/,/g, '')));
    }
  }
  return sig;
}

function epicClientLogProgress(key) {
  const out = { pct: 0, speedBps: 0, totalBytes: 0, downloadBytes: 0, gotBytes: 0,
    active: false, doneAt: 0, startedAt: 0 };
  for (const file of epicLogFiles()) {
    const s = epicParseLogFile(file, key);
    if (!s) continue;
    out.pct = Math.max(out.pct, s.pct);
    out.speedBps = Math.max(out.speedBps, s.speedBps);
    out.totalBytes = Math.max(out.totalBytes, s.totalBytes);
    out.downloadBytes = Math.max(out.downloadBytes, s.downloadBytes);
    out.gotBytes = Math.max(out.gotBytes, s.gotBytes);
    out.active = out.active || s.active;
    out.doneAt = Math.max(out.doneAt, s.doneAt);
    out.startedAt = Math.max(out.startedAt, s.startedAt);
  }
  return out;
}

// 统计 Epic 安装目录实际落盘字节（Epic 边下边写，不做整块预分配）
function epicInstallDirBytes(dir) {
  if (!dir) return 0;
  let total = 0, count = 0;
  const stack = [dir];
  while (stack.length && count < 3000) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (++count > 3000) break;
      const p = path.join(cur, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += fs.statSync(p).size;
      } catch (err) { /* ignore */ }
    }
  }
  return total;
}

function epicClientDownloadStatus(appName, name, opt) {
  const key = String(appName || '').trim().toLowerCase();
  const ms = scanPlatforms.epicManifestState(key, opt);
  const log = epicClientLogProgress(key);
  const act = epicActivitySignal(key);
  const bytes = epicInstallDirBytes(ms.installDir);
  // 清单标记完成并定位到主程序；日志/activity 回报完成时等清单落定再入库，避免竞态漏主程序
  const manifestDone = ms.found && !ms.incomplete && !!ms.exePath;
  const signalDone = (!!log.doneAt && log.doneAt >= (opt && opt.startedAt ? opt.startedAt - 5000 : 0)) ||
    (!!act.installedAt && act.installedAt >= (opt && opt.startedAt ? opt.startedAt - 5000 : 0));
  const done = manifestDone || (signalDone && !!ms.exePath);
  return {
    found: ms.found || log.active || log.pct > 0 || bytes > 0 || act.active,
    phase: done ? 'done' : (signalDone ? 'installing' : 'downloading'),
    name: ms.name || name || '', exePath: ms.exePath, installDir: ms.installDir,
    got: Math.max(bytes, log.gotBytes || 0),
    total: log.totalBytes || log.downloadBytes || 0,
    pct: log.pct, speedBps: log.speedBps, mtimeMs: ms.mtimeMs || 0,
    source: ms.source || '', incomplete: !!ms.incomplete, done
  };
}

// 生成 Epic 官方协议激活 URI（打开应用的安装选项界面，由 Epic 客户端完成下载）
function epicInstallUri(app) {
  const id = String((app && (app.appName || app.appId)) || '').trim();
  const ns = String((app && app.namespace) || '').trim();
  const catalog = String((app && app.appId) || '').trim();
  if (ns && catalog && id) {
    return 'com.epicgames.launcher://apps/' + encodeURIComponent(ns + ':' + catalog + ':' + id) + '?action=installer';
  }
  if (id) return 'com.epicgames.launcher://apps/' + encodeURIComponent(id) + '?action=installer';
  const slug = String((app && app.productSlug) || '').trim();
  return slug ? ('com.epicgames.launcher://store/product/' + encodeURIComponent(slug)) : '';
}

// 每 1 秒跟踪 Epic 客户端安装进度，完成后自动入库并按所选语言补素材（与 Steam 流程一致）
function trackEpicClientDownload(appName, name, meta) {
  const jobId = Math.random().toString(36).slice(2, 10);
  const key = String(appName || '').trim().toLowerCase();
  const job = jobs[jobId] = {
    phase: 'queued', name: name || key, step: '已唤起 Epic 客户端，正在读取安装进度…',
    progress: 0, platform: 'epic-client', epicAppName: key, startedAt: Date.now()
  };
  const stateOpt = {
    appId: meta && meta.appId, namespace: meta && meta.namespace,
    itemId: meta && meta.appId, startedAt: job.startedAt
  };
  const finishDone = async (st) => {
    if (job.phase === 'done' || job.phase === 'media') return;
    stopClientWatch(jobId);
    job.phase = 'media';
    job.progress = 100;
    if (st.got) job.downloaded = fmtBytes(st.got) + (st.total ? ' / ' + fmtBytes(st.total) : '');
    job.step = '下载完成，正在加入游戏库…';
    let exePath = st.exePath || '';
    if (!exePath) {
      try {
        const hit = (scanPlatforms.scanEpic().games || []).find(g => String(g.appName || '').toLowerCase() === key);
        if (hit) exePath = hit.exePath;
      } catch (e) { /* ignore */ }
    }
    const lib = loadLibrary().items;
    const item = lib.find(it => (it.apps || []).some(a => a.source === 'epic' &&
      (String(a.appName || '').toLowerCase() === key || String(a.appId || '').toLowerCase() === key))) ||
      (meta && meta.item) || {
        id: 'epic:' + key, name: st.name || job.name, origName: st.name || '',
        sources: ['epic'], apps: [{ source: 'epic', appName: key, appId: '' }]
      };
    if (!exePath) {
      job.phase = 'done';
      job.step = '下载完成，但未找到游戏主程序，请到商店点「加入游戏库」';
      return;
    }
    let game;
    try {
      const local = { source: 'epic', exePath, cwd: path.dirname(exePath), args: '',
        appId: '', appName: key, name: item.name };
      game = addToLibrary(item, local, store.getSettings());
      job.gameId = game.id; job.installed = true;
    } catch (e) {
      job.phase = 'done';
      job.step = '下载完成，请到商店点「加入游戏库」';
      return;
    }
    const cfg = store.getSettings();
    const lang = media.readLanguage(cfg);
    const mediaJob = { phase: 'media', okCount: 0, warn: '' };
    await fetchAndApplyMedia(game, mediaJob, cfg, lang);
    if (job.phase === 'canceled') return;
    job.warn = mediaJob.warn || '';
    job.okCount = mediaJob.okCount || 0;
    job.phase = 'done';
    job.step = mediaJob.warn
      ? ('下载完成，已加入游戏库（' + mediaJob.warn + '）')
      : ('下载完成，已按' + media.languageLabel(lang) + '更新素材并加入游戏库');
  };
  const timer = setInterval(async () => {
    const j = jobs[jobId];
    if (!j || ['done', 'error', 'canceled', 'media'].includes(j.phase)) { stopClientWatch(jobId); return; }
    const st = epicClientDownloadStatus(key, job.name, stateOpt);
    // 新客户端可能先写 complete=false 的清单再落盘文件；此时按已落盘字节推进，
    // 主程序由 scanEpic 兜底查找，避免日志事件漏采时卡在完成前。
    if (st.phase === 'done') { await finishDone(st); return; }
    if (st.phase === 'installing') {
      j.phase = 'installing';
      j.progress = Math.max(j.progress || 0, 99.9);
      j.step = 'Epic 客户端正在完成安装…';
      return;
    }
    if (st.found) {
      const now = Date.now();
      const dt = (now - (j.lastEpicAt || now)) / 1000;
      const logBps = st.speedBps || 0;
      const dirBps = j.lastEpicBytes != null && dt >= 0.5 && st.got >= j.lastEpicBytes
        ? (st.got - j.lastEpicBytes) / dt : 0;
      const bps = Math.max(logBps, dirBps);
      j.lastEpicAt = now;
      j.lastEpicBytes = st.got;
      // 优先按安装目录实际落盘字节 / 日志给出的总安装体积计算真实进度；
      // 总量未知时退回日志百分比，再退回字节对数平滑估算。
      let pct = 0;
      if (st.total > 0 && st.got > 0) pct = Math.min(0.999, st.got / st.total);
      else if (st.pct > 0) pct = Math.min(0.999, st.pct);
      else if (st.got > 0) pct = Math.min(0.999, (5 + Math.log10(1 + st.got / 1048576) * 18) / 100);
      j.phase = 'downloading';
      j.progress = Math.max(j.progress || 0, Math.round(pct * 1000) / 10);
      j.downloaded = st.got ? (fmtBytes(st.got) + (st.total ? ' / ' + fmtBytes(st.total) : '')) : '';
      j.speed = bps > 0 ? ((Math.round(bps / 1048576 * 10) / 10) + ' MB/s') : '';
      j.step = st.got > 0
        ? ('Epic 客户端下载中…（已下载 ' + fmtBytes(st.got) + '）')
        : 'Epic 客户端正在准备安装…';
    } else if (Date.now() - j.startedAt > 600000) {
      j.phase = 'error'; j.error = 'Epic 客户端未开始下载，请确认客户端已登录并点击安装';
      j.step = j.error;
      stopClientWatch(jobId);
    }
  }, 1000);
  if (timer.unref) timer.unref();
  clientWatchers.set(jobId, timer);
  return jobId;
}

async function epicClientInstall(app, name) {
  const st = epicClientStatus();
  if (!st.installed) return { ok: false, error: '未检测到本机 Epic 客户端，请安装并登录 Epic Games Launcher 后再试' };
  if (!st.loggedIn) return { ok: false, needLogin: true, error: '尚未登录 Epic 账号，请先在 Epic 客户端或设置 - 数据管理中登录' };
  const url = epicInstallUri(app);
  if (!url) return { ok: false, error: '未找到 Epic 安装条目' };
  try { await shell.openExternal(url); }
  catch (e) { return { ok: false, error: '唤起 Epic 客户端失败：' + (e && e.message || e) }; }
  const key = String((app && (app.appName || app.appId)) || '').trim();
  loginLog('epic client install appName=' + key + ' account=' + st.account);
  return { ok: true, via: 'epic-client', job: trackEpicClientDownload(key, name, app), url, account: st.account };
}

function chooseDownloadTarget(item, opt) {
  const apps = item.apps || [];
  const want = opt && opt.platform;
  if (want) {
    const a = apps.find(x => x.source === want);
    if (a && a.appId) return { platform: want, app: a };
  }
  const epic = apps.find(a => a.source === 'epic' && (a.appName || a.appId));
  if (epic && ((accounts().epic && accounts().epic.accessToken) || epicNativeAccount().loggedIn)) {
    return { platform: 'epic', app: epic };
  }
  const steam = apps.find(a => a.source === 'steam' && a.appId);
  if (steam) return { platform: 'steam', app: steam };
  if (epic) return { platform: 'epic', app: epic };
  return null;
}
async function epicTokenData() {
  const token = await ensureEpicToken();
  const a = accounts().epic || {};
  return { accessToken: token, refreshToken: a.refreshToken || '', accountId: a.accountId || '', expiresAt: a.expiresAt || 0 };
}

function startDownload(id, settings, opt) {
  const item = getItem(id);
  if (!item) throw new Error('PC 商店里没有这一条');
  const target = chooseDownloadTarget(item, opt);
  if (target && target.platform === 'epic') {
    // Epic 不再使用内置下载引擎，直接唤起本机 Epic 客户端下载
    const r = epicClientInstall(target.app, item.name);
    if (!r.ok) throw new Error(r.error || '唤起 Epic 客户端失败');
    return { job: r.job, platform: 'epic-client', ok: true };
  }
  const jobId = Math.random().toString(36).slice(2, 10);
  const job = jobs[jobId] = {
    phase: 'queued', name: item.name, step: '正在检查本地安装…',
    progress: 0, speed: '', eta: '', downloaded: '', okCount: 0, warn: ''
  };
  setImmediate(async () => {
    try {
      const inst = installedMap();
      let local = findInstalled(item, inst);
      if (local) {
        job.skipped = true;
        job.step = '已安装，正在加入游戏库…';
      } else {
        if (!target) throw new Error('未找到可下载的平台条目');
        if (target.platform === 'steam' && !(opt && opt.username)) {
          job.phase = 'need_steam_auth';
          job.platform = 'steam';
          job.step = 'Steam 游戏需要 Steam 账号凭据或本机已登录的 Steam 客户端';
          loginLog('download need_steam_auth ' + (item.name || '') + ' appId=' + target.app.appId);
          return;
        }
        const baseDir = (opt && opt.baseDir) || path.join(paths.root(), 'Games', safeDir(item.name));
        const onProgress = (phase, step, info) => {
          job.phase = phase;
          job.step = step;
          if (info) Object.assign(job, info);
        };
        let dl;
        job.platform = 'steam';
        job.step = '正在准备 Steam 下载引擎…';
        dl = await pcDownloader.startSteamDownload({
          appId: target.app.appId, baseDir, name: item.name, language: steamLang(),
          username: opt.username, password: opt.password, guardCode: opt.guardCode,
          onProgress,
          onNeedGuard: () => {
            job.phase = 'need_guard';
            job.step = '请输入 Steam Guard 验证码（或留意手机 Steam 应用确认）';
          }
        });
        if (dl.canceled) { job.phase = 'canceled'; job.step = '已取消下载'; return; }
        if (!dl.exePath) throw new Error('下载完成但未找到游戏主程序，请检查目录：' + dl.installDir);
        local = {
          source: target.platform, exePath: dl.exePath, cwd: path.dirname(dl.exePath),
          args: '', name: item.name, appId: target.platform === 'steam' ? String(target.app.appId) : ''
        };
      }
      const game = addToLibrary(item, local, settings);
      job.gameId = game.id;
      job.installed = true;
      await fetchAndApplyMedia(game, job, settings || store.getSettings());
      job.phase = 'done';
      job.step = job.skipped ? '本地已安装，已加入游戏库' : '下载完成，已加入游戏库';
    } catch (e) {
      const msg = String(e && e.message || e || '未知错误');
      job.phase = 'error';
      job.error = msg.slice(0, 220);
      job.step = '失败原因：' + job.error;
      loginLog('download failed ' + (item.name || '') + ' [' + (job.platform || '?') + '] : ' + msg);
    }
  });
  return { job: jobId, platform: job.platform || '' };
}

function cancelDownload(jobId) {
  const job = jobs[jobId];
  if (!job) return false;
  if (job.platform === 'steam-client' || job.platform === 'epic-client') {
    stopClientWatch(jobId);
    job.phase = 'canceled'; job.step = '已取消下载跟踪';
    return true;
  }
  const stopped = pcDownloader.cancel(job.platform || 'steam');
  if (stopped || job.phase === 'need_steam_auth' || job.phase === 'need_guard') {
    job.phase = 'canceled'; job.step = '已取消下载';
    if (job.guardWait) pcDownloader.submitGuard('');
    return true;
  }
  if (job.phase === 'queued' || job.phase === 'preparing') {
    job.phase = 'canceled'; job.step = '已取消下载';
    return true;
  }
  return false;
}

// 恢复初始设置时中止所有下载与同步，避免清理后仍写回文件
function cancelAll() {
  let n = 0;
  for (const id of Array.from(clientWatchers.keys())) stopClientWatch(id);
  for (const platform of ['epic', 'steam']) {
    if (pcDownloader.cancel(platform)) n++;
  }
  for (const id of Object.keys(jobs)) {
    const j = jobs[id];
    if (j && !['done', 'error', 'canceled'].includes(j.phase)) {
      j.phase = 'canceled'; j.step = '已取消下载'; n++;
    }
  }
  state.syncing = false;
  state.progress = '';
  return n;
}

function submitGuard(jobId, code) {
  const job = jobs[jobId];
  if (job && job.phase === 'need_guard') job.phase = 'downloading';
  return pcDownloader.submitGuard(code);
}

function downloaderStatus() {
  return pcDownloader.toolStatus();
}

async function importInstalled(id, settings) {
  const item = getItem(id);
  if (!item) throw new Error('PC 商店里没有这一条');
  const local = findInstalled(item, installedMap());
  if (!local) throw new Error('还没有检测到本地安装，请先通过 Steam/Epic 客户端安装该游戏');
  const game = addToLibrary(item, local, settings);
  const jobId = Math.random().toString(36).slice(2, 10);
  const job = jobs[jobId] = { phase: 'queued', name: item.name, gameId: game.id, okCount: 0, warn: '' };
  fetchAndApplyMedia(game, job, settings || store.getSettings()).then(() => {
    job.phase = 'done'; job.step = '已加入游戏库';
  }).catch(e => { job.phase = 'error'; job.error = e.message; });
  return { ok: true, gameId: game.id, job: jobId };
}

// 一键入库后按当前所选语言批量补素材：作为可轮询任务展示在下载管理中，
// 完成后前端刷新游戏列表，立即显示本地化名称与封面。
function startImportMediaJob(ids, cfg) {
  const jobId = Math.random().toString(36).slice(2, 10);
  const lang = media.readLanguage(cfg);
  const label = media.languageLabel(lang);
  jobs[jobId] = {
    phase: 'media', name: '批量补充游戏素材', progress: 0, platform: 'import-media',
    total: ids.length, doneCount: 0,
    step: '正在按' + label + '补充 ' + ids.length + ' 款游戏的封面与资料…'
  };
  setImmediate(async () => {
    for (let i = 0; i < ids.length; i++) {
      const j = jobs[jobId];
      if (!j || j.phase === 'canceled') return;
      const g = store.getGames().find(x => x.id === ids[i]);
      if (!g) continue;
      const m = { phase: 'media', okCount: 0, warn: '' };
      j.step = '(' + (i + 1) + '/' + ids.length + ') 正在按' + label + '下载「' + g.name + '」的素材…';
      await fetchAndApplyMedia(g, m, cfg, lang);
      j.doneCount = i + 1;
      j.progress = Math.round((i + 1) / ids.length * 1000) / 10;
    }
    const cur = jobs[jobId];
    if (!cur || cur.phase === 'canceled') return;
    cur.phase = 'done';
    cur.progress = 100;
    cur.step = '已按' + label + '补充 ' + ids.length + ' 款游戏的封面与资料';
  });
  return jobId;
}

// 一键扫描本机已下载的 Steam / Epic / 怀旧 / 内置下载游戏并批量入库（纯本地扫描，无需登录，自动去重）
async function importDownloadedGames() {
  const storeOnline = require('./store-online');
  const scanned = { steam: 0, epic: 0, retro: 0, local: 0 };
  const candidates = [];
  const lib = loadLibrary().items;
  try {
    const r = scanPlatforms.scanAll({ platforms: ['steam', 'epic'] });
    for (const g of (r.games || [])) {
      if (!g || !g.exePath) continue;
      const src = g.source === 'steam' ? 'steam' : 'epic';
      scanned[src]++;
      const libItem = src === 'steam'
        ? lib.find(it => (it.apps || []).some(a => a.source === 'steam' && String(a.appId) === String(g.appId)))
        : lib.find(it => it.sources.includes('epic') &&
            [it.name, it.origName].some(n => normName(n) === normName(g.name)));
      candidates.push({
        name: (libItem && libItem.name) || g.name,
        exePath: g.exePath, args: g.args || '', appId: g.appId || '',
        cwd: g.cwd || path.dirname(g.exePath),
        platformId: src, platform: src === 'steam' ? 'Steam' : 'Epic',
        pcStoreId: libItem ? libItem.id : ''
      });
    }
  } catch (e) { /* ignore */ }
  // 内置下载引擎装到 Games/ 的 PC 游戏不写 Steam/Epic 官方清单，单独扫描补全
  try {
    for (const g of localDownloadedMap().values()) {
      if (!g || !g.exePath) continue;
      scanned.local++;
      const libItem = lib.find(it => [it.name, it.origName].some(n => normName(n) === normName(g.name)));
      candidates.push({
        name: (libItem && libItem.name) || g.name,
        exePath: g.exePath, args: '', appId: '', cwd: g.cwd || path.dirname(g.exePath),
        platformId: 'pc', platform: 'PC', pcStoreId: libItem ? libItem.id : ''
      });
    }
  } catch (e) { /* ignore */ }
  try {
    for (const it of storeOnline.downloadedItems()) {
      scanned.retro++;
      const pl = storeOnline.PLATFORM_BY_ID[it.platform];
      candidates.push({
        name: it.title, exePath: it.exePath, args: '', appId: '', cwd: '',
        platformId: it.platform || '', platform: pl ? pl.name : '怀旧游戏',
        storeSlug: it.slug || '', storeYear: it.year || '', description: ''
      });
    }
  } catch (e) { /* ignore */ }
  const games = store.getGames();
  const seenPath = new Set(games.map(g => String(g.exePath || '').toLowerCase()).filter(Boolean));
  const seenApp = new Set(games.map(g => String(g.appId || '')).filter(Boolean));
  const seenSlug = new Set(games.map(g => String(g.storeSlug || '')).filter(Boolean));
  const seenStoreId = new Set(games.map(g => String(g.pcStoreId || '')).filter(Boolean));
  let added = 0, skipped = 0;
  const addedGames = [];
  for (const c of candidates) {
    const key = String(c.exePath || '').toLowerCase();
    if (!key || seenPath.has(key) || (c.appId && seenApp.has(c.appId)) ||
        (c.storeSlug && seenSlug.has(c.storeSlug)) || (c.pcStoreId && seenStoreId.has(c.pcStoreId))) {
      skipped++; continue;
    }
    seenPath.add(key);
    if (c.appId) seenApp.add(c.appId);
    if (c.storeSlug) seenSlug.add(c.storeSlug);
    if (c.pcStoreId) seenStoreId.add(c.pcStoreId);
    const game = Object.assign({
      id: 'g' + Date.now() + Math.floor(Math.random() * 10000),
      favorite: false, lastPlayed: null, playtimeMinutes: 0, launchCount: 0,
      addedAt: Date.now(), description: ''
    }, c);
    games.push(game);
    addedGames.push(game);
    added++;
  }
  const cfg = store.getSettings();
  if (added) store.saveGames(games);
  const mediaJob = added ? startImportMediaJob(addedGames.map(g => g.id), cfg) : '';
  return { ok: true, scanned, found: candidates.length, added, skipped, total: games.length,
    mediaJob, lang: media.languageLabel(media.readLanguage(cfg)) };
}

function removeLibraryItem(id) {
  const d = loadLibrary();
  const before = d.items.length;
  const items = d.items.filter(it => it.id !== id);
  if (items.length === before) return { ok: false, error: 'PC 游戏库索引中没有找到这一条' };
  saveLibrary(items, d.errors);
  return { ok: true, removed: before - items.length, count: items.length };
}

// 清空 PC 游戏库索引（保留账号登录状态，不动已下载的游戏文件与本地游戏库）
function clearLibrary() {
  if (state.syncing) return { ok: false, error: '正在同步游戏库，请稍后再删除' };
  const before = loadLibrary().items.length;
  saveLibrary([], []);
  return { ok: true, removed: before, count: 0 };
}

function logout(platform) {
  const a = accounts();
  if (platform === 'steam') { delete a.steam; loginLog('Steam logout: account and Web API Key cleared'); }
  else if (platform === 'epic') delete a.epic;
  else { delete a.steam; delete a.epic; }
  saveAccounts(a);
  return status();
}

module.exports = {
  status, syncLibrary, listItems, getItem, removeLibraryItem, clearLibrary, proxyCover,
  localSteamAccount, startSteamLogin, submitSteamCallbackUrl, saveSteamAccount, verifySteamKey,
  startEpicLogin, submitEpicCallbackUrl, loginEpicCode, logout, relocalizeLibrary, cancelAll,
  startDownload, importInstalled, importDownloadedGames, fetchAndApplyMedia, resolveImportMediaName, progress, cancelDownload, submitGuard, downloaderStatus,
  steamClientStatus, steamClientInstall, steamClientDownloadStatus,
  epicClientStatus, epicClientOpen, epicClientInstall, epicClientDownloadStatus, epicInstallUri
};
