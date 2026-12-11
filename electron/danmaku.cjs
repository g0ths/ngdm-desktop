// electron/danmaku.cjs —— 弹弹play 开放平台弹幕 + 本地 XML/ASS 弹幕解析
const https = require('node:https');
const fs = require('node:fs');

function httpsGetJson(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'NGDM-Desktop/1.5',
      },
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('JSON 解析失败: ' + e.message)); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.on('error', reject);
  });
}

function cleanAnimeTitle(title) {
  return String(title || '')
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/第[一二三四五六七八九十\d]+[季期部]/g, ' ')
    .replace(/(HD|BD|1080P|4K|国语|日语|中字|未删减|全集)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractEpNumber(epName, fallbackIdx = 1) {
  const m = String(epName || '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : fallbackIdx;
}

function intColorToHex(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '#ffffff';
  return '#' + (v & 0xffffff).toString(16).padStart(6, '0');
}

async function searchDandanEpisodes(animeTitle, epName, epIndex = 1) {
  const keyword = cleanAnimeTitle(animeTitle);
  if (!keyword) return { ok: false, error: '番剧名为空', list: [] };
  const epNum = extractEpNumber(epName, epIndex);
  const url = `https://api.dandanplay.net/api/v2/search/episodes?anime=${encodeURIComponent(keyword)}`;
  const data = await httpsGetJson(url);
  const animes = Array.isArray(data?.animes) ? data.animes : [];
  if (!animes.length) return { ok: false, error: '未匹配到弹弹play 剧集', list: [], candidates: [] };

  let picked = null;
  for (const a of animes) {
    const eps = Array.isArray(a.episodes) ? a.episodes : [];
    const hit = eps.find((e) => extractEpNumber(e.episodeTitle, -1) === epNum) || eps[epNum - 1];
    if (hit) {
      picked = { animeTitle: a.animeTitle, episodeId: hit.episodeId, episodeTitle: hit.episodeTitle };
      break;
    }
  }
  if (!picked && animes[0]?.episodes?.[0]) {
    const e0 = animes[0].episodes[0];
    picked = { animeTitle: animes[0].animeTitle, episodeId: e0.episodeId, episodeTitle: e0.episodeTitle };
  }
  return { ok: !!picked, picked, candidates: animes.slice(0, 6) };
}

async function fetchDandanComments(episodeId) {
  const url = `https://api.dandanplay.net/api/v2/comment/${encodeURIComponent(episodeId)}?withRelated=true&chConvert=1`;
  const data = await httpsGetJson(url, 12000);
  const raw = Array.isArray(data?.comments) ? data.comments : [];
  const items = [];
  for (const c of raw) {
    const p = String(c.p || '').split(',');
    const time = parseFloat(p[0]);
    const mode = parseInt(p[1], 10) || 1;
    const color = intColorToHex(p[2]);
    const text = String(c.m || '').trim();
    if (Number.isFinite(time) && text) items.push({ time, mode, color, text });
  }
  items.sort((a, b) => a.time - b.time);
  return items;
}

function parseLocalDanmakuFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const items = [];
  if (/\.xml$/i.test(filePath) || raw.includes('<d p=')) {
    const re = /<d\s+p="([^"]+)">([^<]*)<\/d>/g;
    let m;
    while ((m = re.exec(raw))) {
      const p = m[1].split(',');
      const time = parseFloat(p[0]);
      const mode = parseInt(p[1], 10) || 1;
      const color = intColorToHex(p[3]);
      const text = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
      if (Number.isFinite(time) && text) items.push({ time, mode, color, text });
    }
  } else {
    const lines = raw.split(/\r?\n/);
    for (const L of lines) {
      if (!L.startsWith('Dialogue:')) continue;
      const parts = L.slice(9).split(',');
      if (parts.length < 10) continue;
      const t = parts[1].trim().split(':');
      const time = (parseFloat(t[0]) || 0) * 3600 + (parseFloat(t[1]) || 0) * 60 + (parseFloat(t[2]) || 0);
      const text = parts.slice(9).join(',').replace(/\{[^}]*\}/g, '').replace(/\\N/g, ' ').trim();
      if (text) items.push({ time, mode: 1, color: '#ffffff', text });
    }
  }
  items.sort((a, b) => a.time - b.time);
  return items;
}

module.exports = { searchDandanEpisodes, fetchDandanComments, parseLocalDanmakuFile };
