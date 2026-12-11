/**
 * test/oxfun-client.cjs —— OXFUN 安全协议独立实现
 *
 * 逆向来源：
 *   - API 地址：DoH TXT (doh.oxfun.org) → JWT → https://dohx.oxfun.net
 *   - 协议：aes-256-gcm-v1
 *   - 握手：RSA-2048 OAEP-SHA256 加密 32 字节会话密钥
 *
 * 完整流程：
 *   1. randomBytes(32)           会话密钥
 *   2. metadata()                生成 nonce(12) / requestId(16) / timestamp
 *   3. canonicalAAD(meta)        11 字段 \n 拼接 → OAEP label
 *   4. publicEncrypt(OAEP)       加密会话密钥
 *   5. POST /v1/security/handshake  body: {encrypted_key}
 *   6. 从响应头 X-NF-Session-Id 取 24 字节 session_id
 *   7. 用 AES-256-GCM 解密响应（AAD 用 response 方向的 metadata）
 *   8. 得到 session_token（43 字符 base64url）
 *
 * 后续业务请求：
 *   - body 用 encryptGCM(sessionKey, nonce, AAD, plaintext) 加密
 *   - 末尾追加 16 字节 authTag
 *   - 响应同样 AES-GCM 解密
 */
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');

// ============ 常量 ============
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

// RSA 公钥（primary，从 app.asar 提取）
const PRIMARY_PUBKEY = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwvcwbmY6dqy6XTXpPDC9\nYhJbnrHxIDiPN0ZKqTU0yBNm2a6womaVU4d35TE0gXAJZWK17jsrq+bXRQG4aEBf\np2dBN6UehuDdL1GgJZsev02eyceV422e5Sy7KNNF8WWo4O8ArD6CnCFEZ00Xsn4h\n9zWE0McaP2bWtjVX9CRtpzwNrSpucK9brk7NW43m6HshJ1HbWieakzoINpS6FhXV\ntm1XOVJWd0FlxBDRTQNoIJeysu6Xf6AJJLRCdrTirpjKFFkuErl+HbNbU6kHg6CM\njlaWqyBgKkXVAazhH5e+eIAIktkSSJRTO6rAQYpkUEfDCUA/X5nsZ9q+Zr1mZQbF\nVQIDAQAB\n-----END PUBLIC KEY-----\n";

// ============ 工具函数 ============
function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}
function base64UrlDecode(str, { length, minimumLength } = {}) {
  if (typeof str !== 'string' || !str) throw new Error('SECURITY_RESPONSE_MISMATCH: 缺少 base64url');
  const buf = Buffer.from(str, 'base64url');
  if (length !== undefined && buf.length !== length) {
    throw new Error(`SECURITY_RESPONSE_MISMATCH: 长度应为 ${length}，实际 ${buf.length}`);
  }
  if (minimumLength !== undefined && buf.length < minimumLength) {
    throw new Error(`SECURITY_RESPONSE_MISMATCH: 长度应 ≥ ${minimumLength}，实际 ${buf.length}`);
  }
  return buf;
}

/** 路径 + 规范化查询串（按 key 排序，重复 key 保留多值） */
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
    const vals = map.get(k).sort();
    if (!vals.length) parts.push(encodeURIComponent(k) + '=');
    else for (const v of vals) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  }
  const pathname = u.pathname || '/';
  return parts.length ? pathname + '?' + parts.join('&') : pathname;
}

/** OAEP label / AES-GCM AAD：11 字段换行拼接 */
function canonicalAAD(meta) {
  return Buffer.from([
    'NFAPI1',
    meta.direction,
    String(meta.method).toUpperCase(),
    meta.requestTarget,
    meta.protocol,
    meta.appId,
    meta.appVersion,
    meta.keyId,
    String(meta.timestamp),
    meta.nonce,
    meta.requestId,
    meta.sessionId,
  ].join('\n'), 'utf8');
}

/** AES-256-GCM 加密（返回 ciphertext || authTag） */
function encryptGCM(key, iv, aad, plaintext) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad);
  const enc = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([enc, c.getAuthTag()]);
}

/** AES-256-GCM 解密（输入末尾 16 字节为 authTag） */
function decryptGCM(key, iv, aad, envelope) {
  if (envelope.length < 16) throw new Error('SECURITY_ENVELOPE_INVALID: 信封过短');
  try {
    const split = envelope.length - 16;
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAAD(aad);
    d.setAuthTag(envelope.subarray(split));
    return Buffer.concat([d.update(envelope.subarray(0, split)), d.final()]);
  } catch (e) {
    throw new Error('SECURITY_AUTHENTICATION_FAILED: ' + e.message);
  }
}

/** 从响应头取字段（大小写不敏感） */
function readHeader(headers, name, required = true) {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== lower) continue;
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === 'string' && val) return val;
  }
  if (required) throw new Error(`SECURITY_HEADER_MISSING: ${name}`);
  return '';
}

// ============ 客户端 ============
class OxfunClient {
  constructor(opts = {}) {
    this.baseUrl = opts.baseUrl || 'https://dohx.oxfun.net';
    this.appId = opts.appId || 'pc.oxfun.app';
    this.appVersion = opts.appVersion || '1.0.2';
    this.protocol = opts.protocol || '1';
    this.deviceId = opts.deviceId || crypto.randomUUID();
    this.deviceName = opts.deviceName || 'Windows PC';
    this.session = null;
    this.accessToken = opts.accessToken || '';   // login Bearer token
    this.verbose = opts.verbose !== false;
  }

  log(...a) { if (this.verbose) console.log('   ', ...a); }

  /** 生成请求元数据 */
  metadata({ direction, method, url, keyId, sessionId }) {
    const nonceBytes = crypto.randomBytes(12);
    const idBytes = crypto.randomBytes(16);
    const hex = idBytes.toString('hex');
    const requestId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

    const meta = {
      direction,
      method: String(method).toUpperCase(),
      requestTarget: canonicalRequestTarget(url),
      protocol: this.protocol,
      appId: this.appId,
      appVersion: this.appVersion,
      keyId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      nonce: base64UrlEncode(nonceBytes),
      nonceBytes,
      requestId,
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

  /** 底层 HTTP 请求 */
  rawRequest({ method, url, headers, body, timeoutMs = 20000 }) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const isHttps = u.protocol === 'https:';
      const lib = isHttps ? https : http;
      const data = body ? Buffer.from(body) : Buffer.alloc(0);
      const req = lib.request(u, {
        method,
        headers: {
          'User-Agent': `OXFUN/${this.appVersion}`,
          'X-OXFUN-Device-Type': 'desktop',
          'X-OXFUN-Device-ID': this.deviceId,
          'X-OXFUN-Device-Name': this.deviceName,
          ...headers,
          ...(data.length ? { 'Content-Length': data.length } : {}),
        },
        timeout: timeoutMs,
        rejectUnauthorized: isHttps ? false : undefined,
      }, (res) => {
        const ch = [];
        res.on('data', (c) => ch.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(ch),
        }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('TIMEOUT')); });
      if (data.length) req.write(data);
      req.end();
    });
  }

  /** 握手 */
  async handshake() {
    const sessionKey = crypto.randomBytes(32);
    this.log('会话密钥:', sessionKey.length, '字节');

    const url = new URL('/v1/security/handshake', this.baseUrl).toString();
    const meta = this.metadata({
      direction: 'request',
      method: 'POST',
      url,
      keyId: 'primary',
      sessionId: '',
    });
    this.log('timestamp:', meta.timestamp, '| nonce:', meta.nonce, '| reqId:', meta.requestId);

    const aad = canonicalAAD(meta);
    this.log('AAD:', JSON.stringify(aad.toString('utf8')));

    const encryptedKey = crypto.publicEncrypt({
      key: PRIMARY_PUBKEY,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: aad,
    }, sessionKey);
    this.log('RSA 密文:', encryptedKey.length, '字节');

    const body = JSON.stringify({ encrypted_key: base64UrlEncode(encryptedKey) });
    const res = await this.rawRequest({
      method: 'POST',
      url,
      headers: { ...meta.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
    });

    this.log('HTTP', res.status, '| 响应头:', Object.keys(res.headers).filter(k => /x-|content-type/i.test(k)).join(', '));

    if (res.status < 200 || res.status >= 300) {
      let code = '';
      try {
        const g = JSON.parse(res.body.toString('utf8'));
        if (g && typeof g.code === 'string') code = g.code;
      } catch {}
      return { ok: false, status: res.status, errorCode: code, body: res.body.toString('utf8').slice(0, 300) };
    }

    // 取 session_id（24 字节）
    const sessionId = readHeader(res.headers, HEADERS.sessionId);
    const sidBuf = base64UrlDecode(sessionId, { length: 24 });
    this.log('session_id:', sessionId, '(', sidBuf.length, '字节 )');

    // 解密响应
    const decrypted = this.decryptResponse(res, meta, sessionKey, sessionId);
    const payload = JSON.parse(decrypted.toString('utf8'));
    this.log('解密后:', JSON.stringify(payload).slice(0, 300));

    if (payload.session_id !== sessionId) {
      return { ok: false, errorCode: 'SECURITY_SESSION_MISMATCH', body: JSON.stringify(payload) };
    }
    if (typeof payload.session_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(payload.session_token)) {
      return { ok: false, errorCode: 'SECURITY_HANDSHAKE_INVALID', body: 'session_token 格式不对' };
    }
    const exp = Number(payload.expires_at);
    const expiresAt = exp > 1e11 ? exp : exp * 1000;

    this.session = {
      id: sessionId,
      token: payload.session_token,
      keyId: 'primary',
      key: sessionKey,
      expiresAt,
    };
    return { ok: true, session: this.session };
  }

  /** 解密响应 */
  decryptResponse(res, reqMeta, sessionKey, sessionId) {
    const checks = [
      [HEADERS.transport, TRANSPORT],
      [HEADERS.protocol, reqMeta.protocol],
      [HEADERS.appId, reqMeta.appId],
      [HEADERS.appVersion, reqMeta.appVersion],
      [HEADERS.keyId, reqMeta.keyId],
      [HEADERS.requestId, reqMeta.requestId],
      [HEADERS.sessionId, sessionId],
    ];
    for (const [name, expect] of checks) {
      const got = readHeader(res.headers, name, false);
      if (got !== expect) {
        throw new Error(`SECURITY_RESPONSE_MISMATCH: ${name} 期望 ${JSON.stringify(expect)} 实际 ${JSON.stringify(got)}`);
      }
    }

    const ts = readHeader(res.headers, HEADERS.timestamp);
    const nonce = readHeader(res.headers, HEADERS.nonce);
    const nonceBytes = base64UrlDecode(nonce, { length: 12 });

    const envelope = JSON.parse(res.body.toString('utf8'));
    const ciphertext = base64UrlDecode(envelope.ciphertext, { minimumLength: 16 });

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
      nonceBytes,
      requestId: reqMeta.requestId,
      sessionId,
    };
    return decryptGCM(sessionKey, nonceBytes, canonicalAAD(respMeta), ciphertext);
  }

  /** 业务请求（自动加密 + 解密） */
  async api(method, path, payload = null) {
    if (!this.session) throw new Error('先握手');
    const url = new URL(path, this.baseUrl).toString();
    const meta = this.metadata({
      direction: 'request',
      method,
      url,
      keyId: this.session.keyId,
      sessionId: this.session.id,
    });

    const plain = payload ? Buffer.from(JSON.stringify(payload), 'utf8') : Buffer.alloc(0);
    const aad = canonicalAAD(meta);
    const enc = encryptGCM(this.session.key, meta.nonceBytes, aad, plain);
    const body = JSON.stringify({ ciphertext: base64UrlEncode(enc) });

    const res = await this.rawRequest({
      method,
      url,
      headers: {
        ...meta.headers,
        [HEADERS.sessionToken]: this.session.token,
        ...(this.accessToken ? { Authorization: 'Bearer ' + this.accessToken } : {}),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
    });

    if (res.status < 200 || res.status >= 300) {
      return { ok: false, status: res.status, body: res.body.toString('utf8').slice(0, 300) };
    }
    const isEncrypted = !!readHeader(res.headers, HEADERS.transport, false);
    if (!isEncrypted) {
      return { ok: true, raw: res.body.toString('utf8') };
    }
    const dec = this.decryptResponse(res, meta, this.session.key, this.session.id);
    try {
      return { ok: true, data: JSON.parse(dec.toString('utf8')) };
    } catch {
      return { ok: true, raw: dec.toString('utf8') };
    }
  }
}

module.exports = { OxfunClient, canonicalAAD, canonicalRequestTarget, encryptGCM, decryptGCM, HEADERS, TRANSPORT, PRIMARY_PUBKEY };

// ============ 直接运行 ============
if (require.main === module) {
  (async () => {
    console.log('='.repeat(68));
    console.log('OXFUN 安全协议握手测试');
    console.log('='.repeat(68));

    const c = new OxfunClient({ verbose: true });
    console.log('\n[1] 握手 POST /v1/security/handshake');
    let r;
    try {
      r = await c.handshake();
    } catch (e) {
      console.log('  ✗ 异常:', e.message);
      process.exit(1);
    }
    console.log('  结果:', JSON.stringify(r).slice(0, 400));

    if (!r.ok) {
      console.log('\n握手失败，停止。');
      process.exit(1);
    }

    console.log('\n[2] 业务接口 GET /v1/pc/home');
    const home = await c.api('GET', '/v1/pc/home');
    console.log('  结果:', JSON.stringify(home).slice(0, 600));

    if (home.ok) {
      console.log('\n[3] 探测图床字段');
      const txt = JSON.stringify(home);
      const urls = [...txt.matchAll(/https?:\/\/[^"\\\s]+?\.(?:jpg|jpeg|png|webp|avif)[^"\\\s]*/gi)].map(m => m[0]);
      console.log('  找到图片 URL:', urls.length);
      urls.slice(0, 5).forEach(u => console.log('    ' + u));
      const domains = [...new Set(urls.map(u => new URL(u).hostname))];
      console.log('  图床域名:', domains.join(', ') || '(无)');
    }
  })();
}
