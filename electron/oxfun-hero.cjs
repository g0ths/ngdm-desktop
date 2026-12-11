/**
 * electron/oxfun-hero.cjs —— OXFUN Hero 素材补全
 *
 * 数据来源：OXFUN 私有 API（DoH 引导 + RSA-OAEP 握手 + AES-256-GCM）
 * 提供：image（16:9 无字背景）/ foreground（透明立绘）/ titleImage（透明标题艺术字）
 *
 * 约束：OXFUN 只在 5 个 banner 上有完整三层素材，其余番剧只有 3:4 封面。
 * 支持直连与 HTTP CONNECT 代理（通过 opts.proxy 或 NGDM_PROXY / HTTPS_PROXY 环境变量）。
 *
 * 缓存：userData/ngdm-oxfun-hero-cache.json，7 天有效
 */
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const fs = require('node:fs');

const HEADERS = {
  protocol: 'X-NF-Protocol',
  appId: 'X-NF-App-Id',
  appVersion: 'X-NF-App-Version',
  keyId: 'X-NF-Key-Id',
  timestamp: 'X-NF-Timestamp',
  nonce: 'X-NF-Nonce',
  requestId: 'X-Request-ID',
  sessionId: 'X-NF-Session-Id',
  sessionToken: 'X-NF-Session-Token',
  transport: 'X-NF-Transport',
};
const TRANSPORT = 'aes-256-gcm-v1';

const PRIMARY_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwvcwbmY6dqy6XTXpPDC9
YhJbnrHxIDiPN0ZKqTU0yBNm2a6womaVU4d35TE0gXAJZWK17jsrq+bXRQG4aEBf
p2dBN6UehuDdL1GgJZsev02eyceV422e5Sy7KNNF8WWo4O8ArD6CnCFEZ00Xsn4h
9zWE0McaP2bWtjVX9CRtpzwNrSpucK9brk7NW43m6HshJ1HbWieakzoINpS6FhXV
tm1XOVJWd0FlxBDRTQNoIJeysu6Xf6AJJLRCdrTirpjKFFkuErl+HbNbU6kHg6CM
jlaWqyBgKkXVAazhH5e+eIAIktkSSJRTO6rAQYpkUEfDCUA/X5nsZ9q+Zr1mZQbF
VQIDAQAB
-----END PUBLIC KEY-----`;

const BASE = 'https://dohx.oxfun.net';
const CACHE_TTL = 7 * 86400 * 1000;

// ---------------- 加密工具 ----------------
const b64u = (b) => Buffer.from(b).toString('base64url');

function canonicalAAD(meta) {
  return Buffer.from([
    'NFAPI1', meta.direction, String(meta.method).toUpperCase(),
    meta.requestTarget, meta.protocol, meta.appId, meta.appVersion,
    meta.keyId, String(meta.timestamp), meta.nonce,
    meta.requestId, meta.sessionId,
  ].join('\n'), 'utf8');
}

function canonicalRequestTarget(url) {
  const u = url instanceof URL ? url : new URL(String(url));
  const map = new Map();
  for (const [k, v] of u.searchParams.entries()) {
    const arr = map.get(k) || [];
    arr.push(v);
    map.set(k, arr);
  }
  const parts = [];
  for (const k of [...map.keys()].sort()) {
    for (const v of map.get(k).sort()) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    }
  }
  return parts.length ? (u.pathname || '/') + '?' + parts.join('&') : (u.pathname || '/');
}

function encryptGCM(key, iv, aad, plaintext) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad);
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

function decryptGCM(key, iv, aad, env) {
  if (env.length < 16) throw new Error('ENVELOPE_INVALID');
  const split = env.length - 16;
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(aad);
  d.setAuthTag(env.subarray(split));
  return Buffer.concat([d.update(env.subarray(0, split)), d.final()]);
}

function readHeader(headers, name, required = true) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== lower) continue;
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === 'string' && val) return val;
  }
  if (required) throw new Error('HEADER_MISSING:' + name);
  return '';
}

function resolveProxyUrl(explicit) {
  const raw = String(
    explicit
    || process.env.NGDM_PROXY
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || ''
  ).trim();
  if (!raw || /^socks/i.test(raw)) return '';
  return /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (p.username || p.password) {
      const auth = Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64');
      headers['Proxy-Authorization'] = 'Basic ' + auth;
    }
    const req = http.request({
      host: p.hostname,
      port: Number(p.port) || 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error('PROXY_CONNECT_' + res.statusCode));
      }
    });
    req.on('timeout', () => { req.destroy(new Error('PROXY_TIMEOUT')); });
    req.on('error', reject);
    req.end();
  });
}

async function httpsRequestWithProxy({ method = 'GET', url, headers = {}, body = null, timeout = 12000, proxy = '' }) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const data = body ? Buffer.from(body) : Buffer.alloc(0);
  const reqHeaders = {
    ...headers,
    ...(data.length ? { 'Content-Length': data.length } : {}),
  };

  if (proxy) {
    if (isHttps) {
      const port = Number(u.port) || 443;
      const tunnelSock = await openConnectTunnel(proxy, u.hostname, port, timeout);
      const tlsSock = tls.connect({
        socket: tunnelSock,
        servername: u.hostname,
        rejectUnauthorized: false,
      });
      return new Promise((resolve, reject) => {
        const req = https.request({
          hostname: u.hostname,
          port,
          path: u.pathname + u.search,
          method,
          headers: reqHeaders,
          createConnection: () => tlsSock,
          agent: false,
          timeout,
        }, (res) => {
          const ch = [];
          res.on('data', (c) => ch.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch) }));
        });
        req.on('error', (e) => { try { tlsSock.destroy(); } catch {} reject(e); });
        req.on('timeout', () => { req.destroy(new Error('TIMEOUT')); });
        if (data.length) req.write(data);
        req.end();
      });
    } else {
      const p = new URL(proxy);
      const pHeaders = { ...reqHeaders, Host: u.host };
      if (p.username || p.password) {
        const auth = Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64');
        pHeaders['Proxy-Authorization'] = 'Basic ' + auth;
      }
      return new Promise((resolve, reject) => {
        const req = http.request({
          hostname: p.hostname,
          port: Number(p.port) || 80,
          path: u.toString(),
          method,
          headers: pHeaders,
          timeout,
        }, (res) => {
          const ch = [];
          res.on('data', (c) => ch.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch) }));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('TIMEOUT')); });
        if (data.length) req.write(data);
        req.end();
      });
    }
  }

  const mod = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method,
      headers: reqHeaders,
      timeout,
      ...(isHttps ? { rejectUnauthorized: false } : {}),
    }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch) }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('TIMEOUT')); });
    if (data.length) req.write(data);
    req.end();
  });
}

// ---------------- 客户端 ----------------
class OxfunApi {
  constructor(opts = {}) {
    this.appId = opts.appId || 'pc.oxfun.app';
    this.appVersion = opts.appVersion || '1.0.2';
    this.protocol = opts.protocol || '1';
    this.deviceId = opts.deviceId || crypto.randomUUID();
    this.session = null;
    this.timeout = opts.timeout || 12000;
    this.proxy = resolveProxyUrl(opts.proxy);
  }

  request({ method, url, headers, body }) {
    return httpsRequestWithProxy({
      method,
      url,
      headers: {
        'User-Agent': `OXFUN/${this.appVersion}`,
        'X-OXFUN-Device-Type': 'desktop',
        'X-OXFUN-Device-ID': this.deviceId,
        ...headers,
      },
      body,
      timeout: this.timeout,
      proxy: this.proxy,
    });
  }

  metadata({ direction, method, url, keyId, sessionId }) {
    const nonceBytes = crypto.randomBytes(12);
    const hex = crypto.randomBytes(16).toString('hex');
    const meta = {
      direction,
      method: String(method).toUpperCase(),
      requestTarget: canonicalRequestTarget(url),
      protocol: this.protocol,
      appId: this.appId,
      appVersion: this.appVersion,
      keyId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      nonce: b64u(nonceBytes),
      nonceBytes,
      requestId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
      sessionId,
    };
    meta.headers = {
      [HEADERS.protocol]: meta.protocol,
      [HEADERS.appId]: meta.appId,
      [HEADERS.appVersion]: meta.appVersion,
      [HEADERS.keyId]: meta.keyId,
      ...(meta.sessionId ? { [HEADERS.sessionId]: meta.sessionId } : {}),
      [HEADERS.timestamp]: meta.timestamp,
      [HEADERS.nonce]: meta.nonce,
      [HEADERS.requestId]: meta.requestId,
    };
    return meta;
  }

  async handshake() {
    const key = crypto.randomBytes(32);
    const url = new URL('/v1/security/handshake', BASE).toString();
    const meta = this.metadata({ direction: 'request', method: 'POST', url, keyId: 'primary', sessionId: '' });

    const enc = crypto.publicEncrypt({
      key: PRIMARY_PUBKEY,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: canonicalAAD(meta),
    }, key);

    const res = await this.request({
      method: 'POST',
      url,
      headers: { ...meta.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ encrypted_key: b64u(enc) }),
    });
    if (res.status < 200 || res.status >= 300) throw new Error('HANDSHAKE_HTTP_' + res.status);

    const sid = readHeader(res.headers, HEADERS.sessionId);
    const payload = JSON.parse(this.decryptResponse(res, meta, key, sid).toString('utf8'));
    if (payload.session_id !== sid) throw new Error('SESSION_MISMATCH');

    this.session = { id: sid, token: payload.session_token, keyId: 'primary', key, expiresAt: Number(payload.expires_at) * 1000 };
    return this.session;
  }

  decryptResponse(res, reqMeta, key, sid) {
    const ts = readHeader(res.headers, HEADERS.timestamp);
    const nonce = readHeader(res.headers, HEADERS.nonce);
    const nonceBytes = Buffer.from(nonce, 'base64url');
    const env = JSON.parse(res.body.toString('utf8'));
    const ct = Buffer.from(env.ciphertext, 'base64url');
    const respMeta = {
      direction: 'response',
      method: reqMeta.method,
      requestTarget: reqMeta.requestTarget,
      protocol: reqMeta.protocol,
      appId: reqMeta.appId,
      appVersion: reqMeta.appVersion,
      keyId: reqMeta.keyId,
      timestamp: ts,
      nonce,
      requestId: reqMeta.requestId,
      sessionId: sid,
    };
    return decryptGCM(key, nonceBytes, canonicalAAD(respMeta), ct);
  }

  async api(method, apiPath) {
    if (!this.session || Date.now() > this.session.expiresAt - 30000) {
      await this.handshake();
    }
    const url = new URL(apiPath, BASE).toString();
    const meta = this.metadata({
      direction: 'request', method, url,
      keyId: this.session.keyId, sessionId: this.session.id,
    });
    const aad = canonicalAAD(meta);
    const enc = encryptGCM(this.session.key, meta.nonceBytes, aad, Buffer.alloc(0));
    const res = await this.request({
      method,
      url,
      headers: {
        ...meta.headers,
        [HEADERS.sessionToken]: this.session.token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ ciphertext: b64u(enc) }),
    });
    if (res.status < 200 || res.status >= 300) throw new Error('API_HTTP_' + res.status);
    if (!readHeader(res.headers, HEADERS.transport, false)) {
      return JSON.parse(res.body.toString('utf8'));
    }
    return JSON.parse(this.decryptResponse(res, meta, this.session.key, this.session.id).toString('utf8'));
  }
}

// ---------------- 素材补全 ----------------
function normalizeName(s) {
  return String(s || '')
    .replace(/第[一二三四五六七八九十0-9]+[季部期篇]/g, '')
    .replace(/Season\s*\d+/gi, '')
    .replace(/[（(].*?[）)]/g, '')
    .replace(/[\s·・:：\-—_/\\]+/g, '')
    .replace(/[「」『』【】\[\]""'']/g, '')
    .trim()
    .toLowerCase();
}

class OxfunHero {
  constructor(opts = {}) {
    this.api = new OxfunApi({ proxy: opts.proxy, timeout: opts.timeout });
    this.cacheFile = opts.cacheFile || null;
    this.cache = null;
    this.banners = null;
    this.bannerTs = 0;
    this.enabled = opts.enabled !== false;
  }

  loadCache() {
    if (this.cache) return this.cache;
    if (!this.cacheFile) { this.cache = {}; return this.cache; }
    try { this.cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); }
    catch { this.cache = {}; }
    return this.cache;
  }

  saveCache() {
    if (!this.cache || !this.cacheFile) return;
    try { fs.writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 2)); } catch {}
  }

  /** 拉取 banner 列表（含三层素材），1 小时内存缓存 */
  async fetchBanners() {
    if (this.banners && Date.now() - this.bannerTs < 3600 * 1000) return this.banners;
    const home = await this.api.api('GET', '/v1/pc/home');
    const list = home?.data?.banners || [];
    this.banners = list
      .filter((b) => b && (b.image || b.foreground || b.titleImage))
      .map((b) => ({
        oxId: b.target ? Number(b.target) : null,
        title: b.title || '',
        animeName: b.anime?.name || '',
        description: b.description || '',
        pic_bg: b.image || '',
        pic_fg: b.foreground || '',
        pic_logo: b.titleImage || '',
        norm: normalizeName(b.anime?.name || b.title || ''),
        raw: b,
      }));
    this.bannerTs = Date.now();
    return this.banners;
  }

  /** 按番剧名匹配 Hero 素材 */
  async resolveHero(name) {
    if (!this.enabled || !name) return { ok: false, reason: 'disabled' };

    const cache = this.loadCache();
    const key = normalizeName(name);
    const cached = cache[key];
    if (cached && Date.now() - (cached.ts || 0) < CACHE_TTL) {
      return cached.pic_bg || cached.pic_logo
        ? { ok: true, ...cached, cached: true }
        : { ok: false, reason: 'no-match', cached: true };
    }

    let banners;
    try {
      banners = await this.fetchBanners();
    } catch (e) {
      return { ok: false, reason: 'api-error:' + e.message };
    }

    // 匹配策略：精确 → 包含 → 反向包含
    let hit = banners.find((b) => b.norm === key);
    if (!hit) hit = banners.find((b) => key && b.norm && (b.norm.includes(key) || key.includes(b.norm)));
    if (!hit) {
      // 退化：OXFUN 搜索 → 拿官方名 → 再比
      try {
        const sr = await this.api.api('GET', `/v1/anime?page=1&limit=5&keyword=${encodeURIComponent(name)}`);
        const items = sr?.data?.items || [];
        for (const it of items) {
          const nk = normalizeName(it.name);
          const found = banners.find((b) => b.norm === nk || b.norm.includes(nk) || nk.includes(b.norm));
          if (found) { hit = found; break; }
        }
      } catch {}
    }

    const result = hit
      ? { pic_bg: hit.pic_bg, pic_fg: hit.pic_fg, pic_logo: hit.pic_logo, oxId: hit.oxId, title: hit.title, ts: Date.now() }
      : { pic_bg: '', pic_fg: '', pic_logo: '', ts: Date.now() };

    cache[key] = result;
    this.saveCache();
    return result.pic_bg || result.pic_logo
      ? { ok: true, ...result }
      : { ok: false, reason: 'no-match' };
  }

  /** 一次性拿到全部 banner 素材（供前端预热） */
  async listAll() {
    try {
      const banners = await this.fetchBanners();
      return { ok: true, items: banners.map(({ raw, ...rest }) => rest) };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }
}

module.exports = { OxfunHero, OxfunApi, normalizeName, httpsRequestWithProxy };
