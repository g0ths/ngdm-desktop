// electron/ecosystem.cjs —— Bangumi 每日放送 API + trace.moe 截屏识番（去重 + 自动转中文名）
const https = require('node:https');

let bgmCalCache = { ts: 0, data: null };
const bgmZhCache = new Map();

function fetchJson(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: { 'User-Agent': 'NGDM-Desktop/1.5 (https://github.com/ngdm)', ...(opts.headers || {}) },
      timeout: opts.timeout || 15000,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('响应解析失败: ' + e.message)); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function getBangumiCalendar() {
  if (bgmCalCache.data && Date.now() - bgmCalCache.ts < 6 * 3600 * 1000) {
    return { ok: true, data: bgmCalCache.data, cached: true };
  }
  const data = await fetchJson('https://api.bgm.tv/calendar');
  bgmCalCache = { ts: Date.now(), data };
  return { ok: true, data };
}

function isPureChineseTitle(str) {
  const s = String(str || '').trim();
  if (!s) return false;
  return /[\u4e00-\u9fff]/.test(s) && !/[\u3040-\u30ff]/.test(s);
}

function cleanSearchTitle(title) {
  return String(title || '')
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, ' ')
    .replace(/\s*(第\s*[一二三四五六七八九十\d]+\s*[季期部篇话集]|Season\s*\d+|Part\s*\d+|Cour\s*\d+|Semifinal|Final|OVA\d*|OAD\d*|SP\d*).*/iu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveChineseTitleViaBgm(nativeTitle, romajiTitle) {
  const q = String(nativeTitle || romajiTitle || '').trim();
  if (!q) return '';
  if (bgmZhCache.has(q)) return bgmZhCache.get(q);
  try {
    const url = `https://api.bgm.tv/search/subject/${encodeURIComponent(q)}?type=2&responseGroup=small`;
    const data = await fetchJson(url, { timeout: 4500 });
    const list = Array.isArray(data?.list) ? data.list : [];
    const hit = list.find((it) => it && isPureChineseTitle(it.name_cn))
      || list.find((it) => it && String(it.name_cn || '').trim());
    const zh = String(hit?.name_cn || '').trim();
    bgmZhCache.set(q, zh);
    return zh;
  } catch {
    return '';
  }
}

async function searchTraceMoe(base64DataUrl) {
  const b64 = String(base64DataUrl || '').replace(/^data:image\/\w+;base64,/, '');
  if (!b64) throw new Error('截图数据为空');
  const buf = Buffer.from(b64, 'base64');
  const res = await fetchJson('https://api.trace.moe/search?anilistInfo', {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length },
    body: buf,
    timeout: 20000,
  });

  // 按 anilist.id / 番剧名去重，保留每部番相似度最高的一条
  const rawList = Array.isArray(res?.result) ? res.result : [];
  const seen = new Set();
  const deduped = [];
  for (const r of rawList) {
    const key = String(r.anilist?.id || r.anilist?.title?.native || r.filename || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
    if (deduped.length >= 5) break;
  }

  // 并行补全中文番名（优先 Bangumi 官方中文译名，其次 AniList synonyms 中文别名）
  const list = await Promise.all(deduped.map(async (r) => {
    const titleNative = r.anilist?.title?.native || r.filename || '';
    const titleRomaji = r.anilist?.title?.romaji || '';
    const titleEnglish = r.anilist?.title?.english || '';
    const synonyms = Array.isArray(r.anilist?.synonyms) ? r.anilist.synonyms : [];
    const synZh = synonyms.find((s) => isPureChineseTitle(s)) || '';

    let titleZh = await resolveChineseTitleViaBgm(titleNative, titleRomaji);
    if (!titleZh && synZh) titleZh = synZh;
    if (!titleZh && isPureChineseTitle(titleNative)) titleZh = titleNative;

    const searchKw = cleanSearchTitle(titleZh || titleNative || titleRomaji || titleEnglish)
      || titleZh || titleNative || titleRomaji || titleEnglish;

    return {
      titleZh,
      titleNative,
      titleRomaji,
      titleEnglish,
      searchKw,
      episode: r.episode,
      from: Math.round(r.from || 0),
      similarity: Math.round((r.similarity || 0) * 1000) / 10,
      image: r.image || '',
    };
  }));

  return { ok: true, results: list };
}

module.exports = { getBangumiCalendar, searchTraceMoe };
