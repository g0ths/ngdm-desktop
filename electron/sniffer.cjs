// electron/sniffer.cjs —— Electron 原生无头 WebView 嗅探器 + Kazumi XPath 规则引擎
const { BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');

const MEDIA_RE = /\.(m3u8|mp4|flv|mpd|webm|mkv)(\?|$|#)/i;
const IGNORE_RE = /(google-analytics|doubleclick|googlesyndication|hm\.baidu\.com|cnzz\.com|adservice|umeng|beacon)/i;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const activeSniffWins = new Set();

function absUrl(base, rel) {
  const r = String(rel || '').trim();
  if (!r) return '';
  try { return new URL(r, base).toString(); } catch { return r; }
}

function fetchRawText(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(url, {
      headers: { 'User-Agent': DEFAULT_UA, 'Accept': 'application/json,text/plain,*/*' },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchRawText(absUrl(url, res.headers.location), timeoutMs).then(resolve, reject);
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.on('error', reject);
  });
}

function sniffMediaUrl(pageUrl, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const userAgent = opts.userAgent || DEFAULT_UA;
  const referer = opts.referer || '';

  return new Promise((resolve) => {
    const startTs = Date.now();
    let settled = false;
    const part = 'ngdm-sniff-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    const ses = session.fromPartition(part, { cache: false });

    const win = new BrowserWindow({
      width: 1280,
      height: 720,
      show: false,
      webPreferences: {
        session: ses,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        autoplayPolicy: 'no-user-gesture-required',
        backgroundThrottling: false,
      },
    });
    win.webContents.setAudioMuted(true);
    activeSniffWins.add(win);

    const reqHeadersMap = new Map();
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeSniffWins.delete(win);
      try { ses.webRequest.onBeforeRequest(null); } catch {}
      try { ses.webRequest.onBeforeSendHeaders(null); } catch {}
      try { ses.webRequest.onHeadersReceived(null); } catch {}
      try { if (!win.isDestroyed()) win.destroy(); } catch {}
      resolve({ ...result, elapsedMs: Date.now() - startTs });
    };

    const timer = setTimeout(() => {
      cleanup({ ok: false, error: '嗅探超时（15s 内未拦截到媒体流）' });
    }, timeoutMs);

    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
      const u = details.url || '';
      if (IGNORE_RE.test(u)) return cb({ cancel: true });
      if (details.resourceType === 'image' || details.resourceType === 'font') {
        return cb({ cancel: true });
      }
      if (MEDIA_RE.test(u) && !u.startsWith('blob:')) {
        const hdr = reqHeadersMap.get(details.id) || {};
        cleanup({
          ok: true,
          url: u,
          referer: hdr.Referer || hdr.referer || pageUrl,
          userAgent: hdr['User-Agent'] || userAgent,
          type: /\.m3u8/i.test(u) ? 'hls' : 'direct',
        });
      }
      cb({ cancel: false });
    });

    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, cb) => {
      const h = { ...details.requestHeaders, 'User-Agent': userAgent };
      if (referer && !h.Referer) h.Referer = referer;
      reqHeadersMap.set(details.id, h);
      cb({ requestHeaders: h });
    });

    ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, cb) => {
      const ct = String(
        details.responseHeaders?.['content-type']?.[0] ||
        details.responseHeaders?.['Content-Type']?.[0] || ''
      ).toLowerCase();
      if (
        (ct.includes('application/vnd.apple.mpegurl') ||
         ct.includes('application/x-mpegurl') ||
         ct.includes('video/mp4') ||
         ct.includes('video/x-flv')) &&
        !IGNORE_RE.test(details.url)
      ) {
        const hdr = reqHeadersMap.get(details.id) || {};
        cleanup({
          ok: true,
          url: details.url,
          referer: hdr.Referer || hdr.referer || pageUrl,
          userAgent: hdr['User-Agent'] || userAgent,
          type: ct.includes('mpegurl') ? 'hls' : 'direct',
        });
      }
      cb({ responseHeaders: details.responseHeaders });
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.loadURL(pageUrl, { userAgent, httpReferrer: referer || undefined }).catch((e) => {
      cleanup({ ok: false, error: '加载嗅探页失败: ' + e.message });
    });
  });
}

// ---------------- 隐藏页面执行原生 XPath (document.evaluate) ----------------
function runHiddenPageScript(pageUrl, jsCode, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const userAgent = opts.userAgent || DEFAULT_UA;
  const referer = opts.referer || '';

  return new Promise((resolve, reject) => {
    let settled = false;
    const part = 'ngdm-xpath-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    const ses = session.fromPartition(part, { cache: false });

    const win = new BrowserWindow({
      width: 1280,
      height: 800,
      show: false,
      webPreferences: {
        session: ses,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.setAudioMuted(true);
    activeSniffWins.add(win);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeSniffWins.delete(win);
      try { ses.webRequest.onBeforeRequest(null); } catch {}
      try { if (!win.isDestroyed()) win.destroy(); } catch {}
      err ? reject(err) : resolve(val);
    };

    const timer = setTimeout(() => finish(new Error('页面加载超时')), timeoutMs);

    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
      const u = details.url || '';
      if (IGNORE_RE.test(u) || details.resourceType === 'image' || details.resourceType === 'font' || details.resourceType === 'media') {
        return cb({ cancel: true });
      }
      cb({ cancel: false });
    });

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.once('dom-ready', async () => {
      // 给 SPA/JS 渲染站点一点缓冲时间
      await new Promise((r) => setTimeout(r, 450));
      if (settled || win.isDestroyed()) return;
      try {
        const res = await win.webContents.executeJavaScript(jsCode, true);
        finish(null, res);
      } catch (e) {
        finish(new Error('XPath 执行失败: ' + e.message));
      }
    });

    win.loadURL(pageUrl, { userAgent, httpReferrer: referer || undefined }).catch((e) => {
      finish(new Error('加载目标页失败: ' + e.message));
    });
  });
}

function normalizeKazumiXpath(xp, relative = false) {
  let s = String(xp || '').trim();
  if (!s) return '';
  if (relative && s.startsWith('//')) s = '.' + s;
  else if (relative && s.startsWith('/') && !s.startsWith('./')) s = '.' + s;
  return s;
}

async function ruleSearch(rule, keyword) {
  if (!rule || !rule.baseURL || !rule.searchURL) {
    return { ok: false, error: '规则缺少 baseURL 或 searchURL', items: [] };
  }
  const kw = String(keyword || '').trim();
  if (!kw) return { ok: false, error: '关键词为空', items: [] };

  let searchUrl = rule.searchURL.replace(/@keyword/g, encodeURIComponent(kw));
  if (!/^https?:\/\//i.test(searchUrl)) searchUrl = absUrl(rule.baseURL, searchUrl);

  const listXp = normalizeKazumiXpath(rule.searchList, false);
  const nameXp = normalizeKazumiXpath(rule.searchName, true);
  const resXp = normalizeKazumiXpath(rule.searchResult, true);

  const script = `(() => {
    const evalNodes = (xp, ctx) => {
      if (!xp) return [];
      const out = [];
      try {
        const snap = document.evaluate(xp, ctx || document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < snap.snapshotLength; i++) out.push(snap.snapshotItem(i));
      } catch {}
      return out;
    };
    const evalText = (xp, ctx) => {
      if (!xp) return '';
      try {
        const r = document.evaluate(xp, ctx, null, XPathResult.ANY_TYPE, null);
        if (r.resultType === XPathResult.STRING_TYPE) return (r.stringValue || '').trim();
        const n = r.iterateNext();
        if (!n) return '';
        if (n.nodeType === 2 || n.nodeType === 3) return (n.nodeValue || '').trim();
        return (n.getAttribute && (n.getAttribute('title') || n.textContent) || n.textContent || '').trim();
      } catch { return ''; }
    };
    const evalHref = (xp, ctx) => {
      if (!xp) return '';
      try {
        const r = document.evaluate(xp, ctx, null, XPathResult.ANY_TYPE, null);
        if (r.resultType === XPathResult.STRING_TYPE) return (r.stringValue || '').trim();
        const n = r.iterateNext();
        if (!n) return '';
        if (n.nodeType === 2 || n.nodeType === 3) return (n.nodeValue || '').trim();
        return (n.getAttribute && n.getAttribute('href')) || n.href || '';
      } catch { return ''; }
    };
    const rows = evalNodes(${JSON.stringify(listXp)}, document);
    const items = [];
    for (const el of rows) {
      const name = evalText(${JSON.stringify(nameXp)}, el) || (el.textContent || '').trim();
      let href = evalHref(${JSON.stringify(resXp)}, el);
      if (!href && el.getAttribute) href = el.getAttribute('href') || '';
      if (!href && el.querySelector) href = el.querySelector('a')?.getAttribute('href') || '';
      const img = el.querySelector ? (el.querySelector('img')?.getAttribute('data-original') || el.querySelector('img')?.getAttribute('src') || '') : '';
      if (name && href) items.push({ name: name.replace(/\\s+/g, ' ').slice(0, 120), url: href, pic: img });
      if (items.length >= 30) break;
    }
    return items;
  })()`;

  try {
    const raw = await runHiddenPageScript(searchUrl, script, {
      userAgent: rule.userAgent || DEFAULT_UA,
      referer: rule.referer || rule.baseURL,
      timeoutMs: 14000,
    });
    const items = (Array.isArray(raw) ? raw : []).map((it, idx) => ({
      id: `kazumi__${rule.name}__${idx}_${Buffer.from(absUrl(searchUrl, it.url)).toString('base64url').slice(0, 28)}`,
      name: it.name,
      url: absUrl(searchUrl, it.url),
      pic: it.pic ? absUrl(searchUrl, it.pic) : '',
      remarks: `规则 · ${rule.name}`,
      area: '自定义规则',
      year: '',
      __kazumiRule: rule.name,
      __kazumiUrl: absUrl(searchUrl, it.url),
    }));
    return { ok: true, ruleName: rule.name, items };
  } catch (e) {
    return { ok: false, ruleName: rule.name, error: e.message, items: [] };
  }
}

async function ruleChapters(rule, detailUrl) {
  if (!rule || !detailUrl) return { ok: false, error: '缺少规则或详情页地址', lines: [] };
  const roadsXp = normalizeKazumiXpath(rule.chapterRoads, false);
  const epXp = normalizeKazumiXpath(rule.chapterResult, true);

  const script = `(() => {
    const evalNodes = (xp, ctx) => {
      if (!xp) return [];
      const out = [];
      try {
        const snap = document.evaluate(xp, ctx || document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < snap.snapshotLength; i++) out.push(snap.snapshotItem(i));
      } catch {}
      return out;
    };
    const roads = evalNodes(${JSON.stringify(roadsXp)}, document);
    const out = [];
    roads.forEach((road, ri) => {
      const eps = [];
      const nodes = evalNodes(${JSON.stringify(epXp)}, road);
      for (const n of nodes) {
        let href = '';
        let name = '';
        if (n.nodeType === 2) {
          href = n.nodeValue || '';
          name = n.ownerElement ? (n.ownerElement.textContent || '').trim() : '';
        } else {
          href = (n.getAttribute && n.getAttribute('href')) || n.href || '';
          name = (n.textContent || n.getAttribute?.('title') || '').trim();
        }
        if (href) eps.push({ name: name || ('第' + (eps.length + 1) + '集'), url: href });
      }
      if (eps.length) out.push({ idx: ri, episodes: eps });
    });
    return out;
  })()`;

  try {
    const raw = await runHiddenPageScript(detailUrl, script, {
      userAgent: rule.userAgent || DEFAULT_UA,
      referer: rule.referer || rule.baseURL,
      timeoutMs: 14000,
    });
    const lines = (Array.isArray(raw) ? raw : []).map((rd, i) => ({
      from: `${rule.name} · 线路${i + 1}`,
      episodes: rd.episodes.map((ep) => ({
        name: ep.name,
        url: `kazumi|${rule.name}|${absUrl(detailUrl, ep.url)}`,
      })),
    }));
    return { ok: lines.length > 0, lines, error: lines.length ? '' : '未匹配到选集列表（请检查 chapterRoads / chapterResult）' };
  } catch (e) {
    return { ok: false, error: e.message, lines: [] };
  }
}

function closeAllSniffers() {
  for (const w of activeSniffWins) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  activeSniffWins.clear();
}

// ---------------- Kazumi 规则本地持久化 & 远程订阅 ----------------
function rulesFile(userDataDir) {
  return path.join(userDataDir, 'ngdm-kazumi-rules.json');
}

function loadRules(userDataDir) {
  try {
    const raw = fs.readFileSync(rulesFile(userDataDir), 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function normalizeRule(rule) {
  return {
    api: rule.api || '1',
    type: rule.type || 'anime',
    name: String(rule.name).trim(),
    version: String(rule.version || '1.0'),
    baseURL: String(rule.baseURL).trim(),
    searchURL: String(rule.searchURL || '').trim(),
    searchList: String(rule.searchList || '').trim(),
    searchName: String(rule.searchName || '').trim(),
    searchResult: String(rule.searchResult || '').trim(),
    chapterRoads: String(rule.chapterRoads || '').trim(),
    chapterResult: String(rule.chapterResult || '').trim(),
    useWebview: rule.useWebview !== false,
    userAgent: String(rule.userAgent || ''),
    referer: String(rule.referer || ''),
    updatedAt: Date.now(),
  };
}

function saveRule(userDataDir, rule) {
  if (!rule || !rule.name || !rule.baseURL) throw new Error('规则缺少 name 或 baseURL');
  const norm = normalizeRule(rule);
  const list = loadRules(userDataDir).filter((r) => r.name !== norm.name);
  list.unshift(norm);
  fs.writeFileSync(rulesFile(userDataDir), JSON.stringify(list, null, 2), 'utf8');
  return list;
}

function deleteRule(userDataDir, name) {
  const list = loadRules(userDataDir).filter((r) => r.name !== name);
  fs.writeFileSync(rulesFile(userDataDir), JSON.stringify(list, null, 2), 'utf8');
  return list;
}

async function importRulesFromUrl(userDataDir, repoUrl) {
  const txt = await fetchRawText(repoUrl, 15000);
  const parsed = JSON.parse(txt);
  const current = loadRules(userDataDir);
  const map = new Map(current.map((r) => [r.name, r]));
  let imported = 0;

  if (Array.isArray(parsed)) {
    // 情况 1：规则对象数组，或 Kazumi 官方仓库 index.json（含 { name, version } 列表）
    for (const item of parsed) {
      if (item && item.name && item.baseURL) {
        map.set(item.name, normalizeRule(item));
        imported++;
      } else if (item && item.name && !item.baseURL) {
        // 尝试按 Kazumi 规则仓库约定拉取同目录下 <name>.json
        try {
          const itemUrl = absUrl(repoUrl, encodeURIComponent(item.name) + '.json');
          const rTxt = await fetchRawText(itemUrl, 8000);
          const rObj = JSON.parse(rTxt);
          if (rObj && rObj.name && rObj.baseURL) {
            map.set(rObj.name, normalizeRule(rObj));
            imported++;
          }
        } catch {}
      }
      if (imported >= 25) break;
    }
  } else if (parsed && parsed.name && parsed.baseURL) {
    map.set(parsed.name, normalizeRule(parsed));
    imported = 1;
  } else {
    throw new Error('不支持的规则 JSON 格式');
  }

  const list = [...map.values()];
  fs.writeFileSync(rulesFile(userDataDir), JSON.stringify(list, null, 2), 'utf8');
  return { ok: true, imported, list };
}

async function resolveKazumiPlay(userDataDir, spec) {
  // spec: kazumi|<ruleName>|<pageUrl>
  const parts = String(spec || '').split('|');
  if (parts.length < 3 || parts[0] !== 'kazumi') {
    return { ok: false, error: '无效的 Kazumi 播放地址' };
  }
  const ruleName = parts[1];
  const pageUrl = parts.slice(2).join('|');
  const rule = loadRules(userDataDir).find((r) => r.name === ruleName) || null;
  return sniffMediaUrl(pageUrl, {
    userAgent: rule?.userAgent || DEFAULT_UA,
    referer: rule?.referer || rule?.baseURL || pageUrl,
    timeoutMs: 16000,
  });
}

module.exports = {
  sniffMediaUrl,
  closeAllSniffers,
  loadRules,
  saveRule,
  deleteRule,
  importRulesFromUrl,
  ruleSearch,
  ruleChapters,
  resolveKazumiPlay,
};
