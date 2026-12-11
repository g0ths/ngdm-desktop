// electron/downloader.cjs —— 离线缓存下载器（多线路自动兜底 + PNG伪装头剥离 + 同步缓存弹幕）
const fs = require('node:fs');
const path = require('node:path');
const { searchDandanEpisodes, fetchDandanComments } = require('./danmaku.cjs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function absUrl(base, rel) {
  try { return new URL(rel, base).toString(); } catch { return rel; }
}

function stripPngHeader(buf) {
  if (!buf || buf.length < 24) return buf;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    const iend = buf.indexOf(Buffer.from('IEND'));
    if (iend !== -1 && iend + 8 < buf.length && buf[iend + 8] === 0x47) {
      return buf.subarray(iend + 8);
    }
  }
  return buf;
}

async function fetchBuffer(url, referer = '', timeoutMs = 15000, signal = null) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); throw new Error('已取消'); }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const headers = { 'User-Agent': UA };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { headers, redirect: 'follow', signal: ac.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ab = await res.arrayBuffer();
    return { buf: Buffer.from(ab), finalUrl: res.url || url, contentType: res.headers.get('content-type') || '' };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

class OfflineDownloader {
  constructor({ userDataDir, resolveUrlFn, onUpdate = () => {} }) {
    this.baseDir = path.join(userDataDir, 'ngdm-downloads');
    this.indexFile = path.join(this.baseDir, 'index.json');
    this.resolveUrlFn = resolveUrlFn;
    this.onUpdate = onUpdate;
    this.tasks = new Map();
    this.aborts = new Map();
    fs.mkdirSync(this.baseDir, { recursive: true });
    this._loadIndex();
  }

  _loadIndex() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (Array.isArray(arr)) {
        for (const t of arr) {
          if (!t?.id) continue;
          if (t.status === 'downloading' || t.status === 'queued') t.status = 'failed', t.error = '上次下载未完成';
          this.tasks.set(t.id, t);
        }
      }
    } catch {}
  }

  _saveIndex() {
    try {
      const arr = [...this.tasks.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      fs.writeFileSync(this.indexFile, JSON.stringify(arr, null, 2), 'utf8');
    } catch {}
  }

  _emit(task) {
    this._saveIndex();
    try { this.onUpdate({ ...task }); } catch {}
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  getTaskDir(id) {
    return path.join(this.baseDir, String(id).replace(/[^a-zA-Z0-9_-]/g, ''));
  }

  cancel(id) {
    const ac = this.aborts.get(id);
    if (ac) { try { ac.abort(); } catch {} this.aborts.delete(id); }
    const t = this.tasks.get(id);
    if (t && t.status === 'downloading') {
      t.status = 'canceled';
      t.error = '用户取消';
      this._emit(t);
    }
    return { ok: true };
  }

  remove(id) {
    this.cancel(id);
    const dir = this.getTaskDir(id);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    this.tasks.delete(id);
    this._saveIndex();
    return { ok: true, list: this.list() };
  }

  start(opts) {
    const id = 'dl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const task = {
      id,
      vodId: String(opts.vodId || ''),
      vodName: String(opts.vodName || '未命名番剧'),
      vodPic: String(opts.vodPic || ''),
      epIdx: Number(opts.epIdx || 0),
      epName: String(opts.epName || '第1集'),
      status: 'downloading',
      percent: 0,
      doneSegs: 0,
      totalSegs: 0,
      bytes: 0,
      lineName: '',
      triedLines: [],
      fileName: '',
      danmakuCount: 0,
      error: '',
      createdAt: Date.now(),
    };
    this.tasks.set(id, task);
    const ac = new AbortController();
    this.aborts.set(id, ac);
    this._emit(task);

    void this._runTask(task, opts.candidates || [], ac.signal);
    return { ok: true, task };
  }

  async _cacheDanmaku(task, dir) {
    try {
      const s = await searchDandanEpisodes(task.vodName, task.epName, task.epIdx + 1);
      if (s?.ok && s.picked?.episodeId) {
        const list = await fetchDandanComments(s.picked.episodeId);
        if (list.length) {
          fs.writeFileSync(path.join(dir, 'danmaku.json'), JSON.stringify({
            picked: s.picked,
            list,
          }), 'utf8');
          task.danmakuCount = list.length;
          this._emit(task);
        }
      }
    } catch {}
  }

  async _runTask(task, candidates, signal) {
    const dir = this.getTaskDir(task.id);
    fs.mkdirSync(dir, { recursive: true });

    // 并行同步缓存弹幕，不阻塞主下载
    const dmPromise = this._cacheDanmaku(task, dir);

    let succeeded = false;
    let lastErr = '无可用线路';

    for (const cand of candidates) {
      if (signal.aborted) break;
      const lineName = cand.lineName || '默认线路';
      task.lineName = lineName;
      task.triedLines.push(lineName);
      task.error = '';
      this._emit(task);

      try {
        let realUrl = cand.url;
        if (!/^https?:\/\//i.test(realUrl) && this.resolveUrlFn) {
          realUrl = await this.resolveUrlFn(realUrl);
        }
        if (!realUrl || !/^https?:\/\//i.test(realUrl)) {
          throw new Error('地址解析为空');
        }
        const ref = cand.referer || (new URL(realUrl).origin + '/');
        const isHls = /\.m3u8(\?|$)/i.test(realUrl) || realUrl.includes('type=hls') || /\.m3u8/i.test(realUrl);

        if (isHls) {
          await this._downloadHls(task, dir, realUrl, ref, signal);
          task.fileName = 'index.m3u8';
        } else {
          await this._downloadDirect(task, dir, realUrl, ref, signal);
          task.fileName = 'video.mp4';
        }
        succeeded = true;
        break;
      } catch (e) {
        lastErr = `${lineName}: ${e.message}`;
        // 清理失败的残留分片再切下一条线
        try {
          for (const fn of fs.readdirSync(dir)) {
            if (fn !== 'danmaku.json') fs.rmSync(path.join(dir, fn), { force: true });
          }
        } catch {}
        task.doneSegs = 0;
        task.totalSegs = 0;
        task.bytes = 0;
        task.percent = 0;
      }
    }

    await dmPromise;
    this.aborts.delete(task.id);

    if (signal.aborted) {
      task.status = 'canceled';
      task.error = '已取消';
    } else if (succeeded) {
      task.status = 'done';
      task.percent = 100;
      task.error = '';
    } else {
      task.status = 'failed';
      task.error = lastErr;
    }
    this._emit(task);
  }

  async _downloadHls(task, dir, m3u8Url, referer, signal) {
    let res = await fetchBuffer(m3u8Url, referer, 15000, signal);
    let text = res.buf.toString('utf8');
    let baseUrl = res.finalUrl;

    if (!text.includes('#EXTM3U')) throw new Error('非有效 m3u8 清单');

    // 如果是主清单（master playlist），自动下钻第一个变体流
    const lines0 = text.split(/\r?\n/).map((s) => s.trim());
    for (let i = 0; i < lines0.length; i++) {
      if (lines0[i].startsWith('#EXT-X-STREAM-INF')) {
        const next = lines0[i + 1];
        if (next && !next.startsWith('#')) {
          const subUrl = absUrl(baseUrl, next);
          res = await fetchBuffer(subUrl, referer, 15000, signal);
          text = res.buf.toString('utf8');
          baseUrl = res.finalUrl;
          break;
        }
      }
    }

    const rawLines = text.split(/\r?\n/);
    const segJobs = [];
    const keyMap = new Map();
    const outLines = [];

    for (const raw of rawLines) {
      const L = raw.trim();
      if (!L) { outLines.push(raw); continue; }
      if (L.startsWith('#EXT-X-KEY')) {
        const m = /URI="([^"]+)"/i.exec(L);
        if (m) {
          const kUrl = absUrl(baseUrl, m[1]);
          let localKey = keyMap.get(kUrl);
          if (!localKey) {
            localKey = `key_${keyMap.size}.bin`;
            keyMap.set(kUrl, localKey);
          }
          outLines.push(L.replace(m[1], localKey));
        } else {
          outLines.push(L);
        }
        continue;
      }
      if (L.startsWith('#')) { outLines.push(L); continue; }
      const segUrl = absUrl(baseUrl, L);
      const localName = `seg_${String(segJobs.length).padStart(5, '0')}.ts`;
      segJobs.push({ url: segUrl, localName });
      outLines.push(localName);
    }

    if (!segJobs.length) throw new Error('清单中无分片');
    task.totalSegs = segJobs.length;
    this._emit(task);

    // 下载密钥
    for (const [kUrl, localKey] of keyMap.entries()) {
      const kr = await fetchBuffer(kUrl, referer, 12000, signal);
      fs.writeFileSync(path.join(dir, localKey), kr.buf);
    }

    // 4 并发下载分片，带 2 次重试
    let nextIdx = 0;
    let failCount = 0;
    let lastEmit = Date.now();
    const CONC = 4;

    const worker = async () => {
      while (nextIdx < segJobs.length && !signal.aborted) {
        const i = nextIdx++;
        const job = segJobs[i];
        let ok = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const sr = await fetchBuffer(job.url, referer, 18000, signal);
            const clean = stripPngHeader(sr.buf);
            fs.writeFileSync(path.join(dir, job.localName), clean);
            task.doneSegs++;
            task.bytes += clean.length;
            task.percent = Math.min(99, Math.round((task.doneSegs / task.totalSegs) * 100));
            ok = true;
            break;
          } catch {
            if (signal.aborted) return;
          }
        }
        if (!ok) failCount++;
        if (failCount > Math.max(5, Math.floor(segJobs.length * 0.25))) {
          throw new Error('分片失败过多，切换备用线路');
        }
        const now = Date.now();
        if (now - lastEmit > 400) {
          lastEmit = now;
          this._emit(task);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONC, segJobs.length) }, () => worker()));
    if (signal.aborted) throw new Error('已取消');
    if (task.doneSegs === 0) throw new Error('未能下载任何有效分片');

    fs.writeFileSync(path.join(dir, 'index.m3u8'), outLines.join('\n'), 'utf8');
  }

  async _downloadDirect(task, dir, url, referer, signal) {
    const headers = { 'User-Agent': UA };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { headers, redirect: 'follow', signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length') || 0);
    task.totalSegs = 1;
    const outPath = path.join(dir, 'video.mp4');
    const ws = fs.createWriteStream(outPath);
    const reader = res.body?.getReader?.();
    if (!reader) {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      ws.end(buf);
      task.bytes = buf.length;
      task.doneSegs = 1;
      task.percent = 100;
      return;
    }
    let lastEmit = Date.now();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted) throw new Error('已取消');
        ws.write(Buffer.from(value));
        task.bytes += value.byteLength;
        if (total > 0) task.percent = Math.min(99, Math.round((task.bytes / total) * 100));
        const now = Date.now();
        if (now - lastEmit > 450) {
          lastEmit = now;
          this._emit(task);
        }
      }
      await new Promise((r, j) => { ws.on('finish', r); ws.on('error', j); ws.end(); });
      task.doneSegs = 1;
    } catch (e) {
      try { ws.destroy(); } catch {}
      throw e;
    }
  }
}

module.exports = { OfflineDownloader };
