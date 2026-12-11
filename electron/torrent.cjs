// electron/torrent.cjs —— BT 种子在线播放（TorrServer 本地托管 + animes.garden 搜索）
//
// 为什么用 TorrServer 而不是 webtorrent：
//   实测同一种子 TorrServer 能连 175 个 peer，webtorrent 只有 9 个；
//   元数据 2 秒就能拿到，webtorrent 经常 90 秒超时。
//
// 注意 TorrServer 的真实接口路径（和官方文档不一致，以实测为准）：
//   POST /torrents  {action:'add', link, save_to_db:false} → {hash}
//   POST /torrents  {action:'get', hash}                   → {file_stats:[{id,path,length}], stat_string}
//   GET  /play/{hash}/{fileId}                             → 支持 Range 的原始文件流
//   POST /torrents  {action:'drop', hash}
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');

const DEFAULT_PORT = 8090;
const SEARCH_BASE = 'https://api.animes.garden/resources';
const VIDEO_EXT = /\.(mp4|mkv|webm|avi|mov|flv|ts|m2ts|m4v|wmv|mpg|mpeg|rmvb)$/i;

function httpJson(url, { method = 'GET', body = null, timeout = 12000, headers = {} } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, error: e.message }); }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: {
        'User-Agent': 'ngdm-desktop/1.7 (+torrent)',
        'Accept': 'application/json, text/plain, */*',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(timeout, () => { try { req.destroy(new Error('请求超时')); } catch {} });
    if (payload) req.write(payload);
    req.end();
  });
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x >= 100 ? x.toFixed(0) : x.toFixed(x >= 10 ? 1 : 2)} ${units[i]}`;
}

function baseName(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const n = s.slice(s.lastIndexOf('/') + 1);
  return n.replace(/\.[^.]+$/, '') || n;
}

class TorrentService {
  constructor({ vendorDir, userDataDir, port = DEFAULT_PORT, log = console.log } = {}) {
    this.vendorDir = vendorDir;
    this.userDataDir = userDataDir;
    this.port = port;
    this.log = log;
    this.child = null;
    this.starting = null;
    this.lastError = '';
    // 运行时目录放在 vendor/torrserver/runtime 下，不要放 %APPDATA%：
    // 实测 %APPDATA%\Electron\torrserver 会被安全策略拒绝写（Access is denied），
    // TorrServer 的 bbolt 打不开 config.db 会立即退出 code=1。
    const runtimeDir = path.join(this.vendorDir || __dirname, 'torrserver', 'runtime');
    this.dataDir = path.join(runtimeDir, 'data');
    this.logPath = path.join(runtimeDir, 'torrserver.log');
    // 保留 userDataDir 供 future 迁移使用
    this.userDataDir = userDataDir;
  }

  exeCandidates() {
    const list = [];
    if (process.env.TORRSERVER_PATH) list.push(process.env.TORRSERVER_PATH);
    const dir = path.join(this.vendorDir || '', 'torrserver');
    if (process.platform === 'win32') {
      list.push(path.join(dir, 'TorrServer.exe'), path.join(dir, 'torrserver.exe'));
    } else {
      list.push(path.join(dir, 'TorrServer'), path.join(dir, 'torrserver'));
    }
    return list.filter(Boolean);
  }

  findExe() {
    for (const p of this.exeCandidates()) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    return '';
  }

  baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  status() {
    const exe = this.findExe();
    return {
      ok: !!exe,
      exe,
      expected: this.exeCandidates()[0] || '',
      running: !!this.child || !!this.reachable,
      reachable: !!this.reachable,
      port: this.port,
      baseUrl: this.baseUrl(),
      dataDir: this.dataDir,
      error: exe ? this.lastError : '未找到 TorrServer.exe，请放到 vendor/torrserver/ 下',
      version: this.version || '',
    };
  }

  async ping(timeout = 800) {
    const r = await httpJson(this.baseUrl() + '/', { timeout });
    return r.ok || r.status === 302 || r.status === 401;
  }

  async ensureStarted() {
    if (this.reachable) return { ok: true, port: this.port, baseUrl: this.baseUrl() };
    if (this.starting) return this.starting;

    this.starting = (async () => {
      // 已有外部 TorrServer 在跑就直接复用
      if (await this.ping()) {
        this.reachable = true;
        this.log('[torrent] 复用已运行的 TorrServer');
        return { ok: true, port: this.port, baseUrl: this.baseUrl(), reused: true };
      }

      const exe = this.findExe();
      if (!exe) {
        this.lastError = '未找到 TorrServer.exe（vendor/torrserver/TorrServer.exe）';
        return { ok: false, error: this.lastError };
      }

      // --path 目录必须提前建好，否则 bbolt 打不开会直接退出
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      } catch (e) {
        this.lastError = '创建数据目录失败: ' + e.message;
        return { ok: false, error: this.lastError };
      }

      this.log('[torrent] 启动 TorrServer:', exe);
      try {
        this.child = spawn(exe, [
          '--port', String(this.port),
          '--ip', '127.0.0.1',
          '--path', this.dataDir,
          '--logpath', this.logPath,
        ], { windowsHide: true, stdio: 'ignore' });
      } catch (e) {
        this.lastError = '启动 TorrServer 失败: ' + e.message;
        return { ok: false, error: this.lastError };
      }
      this.child.on('exit', (code) => {
        this.log('[torrent] TorrServer 退出, code=', code);
        this.child = null;
        this.reachable = false;
      });
      this.child.on('error', (e) => {
        this.lastError = 'TorrServer 进程错误: ' + e.message;
        this.log('[torrent]', this.lastError);
      });

      // 等端口起来（首次启动约 1-3 秒）
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (await this.ping()) {
          this.reachable = true;
          this.lastError = '';
          this.log('[torrent] TorrServer 就绪:', this.baseUrl());
          return { ok: true, port: this.port, baseUrl: this.baseUrl() };
        }
        if (!this.child) break;
        await new Promise((r) => setTimeout(r, 350));
      }
      this.lastError = this.lastError || 'TorrServer 启动超时';
      return { ok: false, error: this.lastError };
    })();

    try { return await this.starting; }
    finally { this.starting = null; }
  }

  async postTorrents(body, timeout = 15000) {
    const r = await httpJson(this.baseUrl() + '/torrents', { method: 'POST', body, timeout });
    if (!r.ok) {
      return { ok: false, error: r.error || r.json?.error || `TorrServer 返回 ${r.status || '错误'}` };
    }
    return { ok: true, data: r.json || {}, text: r.text || '' };
  }

  async add(magnet) {
    const link = String(magnet || '').trim();
    if (!link) return { ok: false, error: '磁力链接为空' };
    if (!/^magnet:\?/i.test(link) && !/^https?:\/\//i.test(link)) {
      return { ok: false, error: '不是有效的磁力链接' };
    }

    const up = await this.ensureStarted();
    if (!up.ok) return up;

    let r = await this.postTorrents({ action: 'add', link, save_to_db: false });
    // 少数版本不接受 save_to_db，去掉再试一次
    if (!r.ok) r = await this.postTorrents({ action: 'add', link });
    if (!r.ok) return r;

    const hash = String(r.data.hash || r.data.info_hash || '').toLowerCase()
      || (String(r.text || '').match(/[a-f0-9]{40}/i) || [''])[0].toLowerCase();
    if (!hash) return { ok: false, error: r.data.error || 'TorrServer 未返回 hash' };
    return { ok: true, hash, statString: r.data.stat_string || '', baseUrl: this.baseUrl(), port: this.port };
  }

  async statusOf(hash) {
    if (!hash) return { ok: false, error: '缺少 hash' };
    const up = await this.ensureStarted();
    if (!up.ok) return up;

    const r = await this.postTorrents({ action: 'get', hash });
    if (!r.ok) return r;
    const j = r.data || {};

    const rawFiles = Array.isArray(j.file_stats) ? j.file_stats
      : (Array.isArray(j.files) ? j.files : []);
    const files = rawFiles.map((f, idx) => ({
      id: Number(f.id) || idx + 1,
      path: String(f.path || ''),
      length: Number(f.length ?? f.size) || 0,
      name: baseName(f.path),
    })).filter((f) => VIDEO_EXT.test(f.path) && f.length > 1024 * 200)
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN', { numeric: true }));

    const total = Number(j.torrent_size) || 0;
    const loaded = Number(j.loaded_size) || 0;
    const progress = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    const peers = Number(j.active_peers ?? j.peers ?? j.connected_peers) || 0;

    return {
      ok: true,
      hash,
      title: String(j.title || ''),
      statString: String(j.stat_string || ''),
      stat: j.stat,
      progress,
      peers,
      speed: Number(j.download_speed) || 0,
      totalSize: total,
      loadedSize: loaded,
      totalText: fmtBytes(total),
      files,
      baseUrl: this.baseUrl(),
      port: this.port,
    };
  }

  async drop(hash) {
    if (!hash) return { ok: true };
    const r = await this.postTorrents({ action: 'drop', hash });
    return { ok: r.ok, error: r.error };
  }

  async search({ search = '', keywords = '', type = '', page = 1, pageSize = 30 } = {}) {
    const kw = String(search || keywords || '').trim();
    const q = new URLSearchParams();
    if (kw) q.set('search', kw);
    if (type) q.set('type', type);
    q.set('page', String(Math.max(1, Number(page) || 1)));
    q.set('pageSize', String(Math.min(60, Math.max(1, Number(pageSize) || 30))));
    q.set('tracker', 'true');

    const r = await httpJson(SEARCH_BASE + '?' + q.toString(), { timeout: 20000 });
    if (!r.ok) return { ok: false, error: r.error || r.json?.message || `种子接口返回 ${r.status || '错误'}` };
    const list = Array.isArray(r.json?.resources) ? r.json.resources : [];
    const items = list.map((it) => {
      const tracker = String(it.tracker || '');
      const magnet = String(it.magnet || '');
      return {
        id: it.id,
        title: String(it.title || ''),
        magnet: magnet && tracker && !/&tr=/.test(magnet) ? magnet + tracker : magnet,
        size: Number(it.size) || 0,
        sizeText: fmtBytes(it.size),
        type: String(it.type || ''),
        provider: String(it.provider || ''),
        fansub: String(it.fansub?.name || it.publisher?.name || ''),
        createdAt: it.createdAt || '',
        href: it.href || '',
      };
    }).filter((x) => x.magnet);
    const pg = r.json?.pagination || {};
    return {
      ok: true,
      items,
      page: Number(pg.page) || Number(page) || 1,
      pageSize: Number(pg.pageSize) || Number(pageSize) || 30,
      hasMore: pg.complete === false,
    };
  }

  stop() {
    if (!this.child) return;
    try { this.child.kill(); } catch {}
    this.child = null;
    this.reachable = false;
  }
}

module.exports = { TorrentService, fmtBytes };
