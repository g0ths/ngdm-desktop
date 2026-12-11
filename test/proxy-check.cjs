// test/proxy-check.cjs —— 验证 /proxy 能否拉取并重写 m3u8
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function check(label, ok, detail = '') {
  results.push([label, !!ok, detail]);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
}

// 直接从 main.cjs 复制的代理逻辑（保持一致）
function createProxyHandler() {
  return (req, res, u) => {
    const target = u.searchParams.get('url');
    if (!target || !/^https?:\/\//i.test(target)) {
      res.writeHead(400).end('bad url');
      return;
    }
    const upstream = new URL(target);
    const referer = u.searchParams.get('ref') || (upstream.origin + '/');
    const mod = upstream.protocol === 'https:' ? https : http;

    const opts = {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': referer,
        'Origin': new URL(referer).origin,
        'Accept': '*/*',
      },
      timeout: 30000,
    };

    const up = mod.request(upstream, opts, (ur) => {
      const isM3u8 = /\.m3u8(\?|$)/i.test(upstream.pathname)
        || String(ur.headers['content-type'] || '').includes('mpegurl');

      if (isM3u8) {
        const chunks = [];
        ur.on('data', c => chunks.push(c));
        ur.on('end', () => {
          let text = Buffer.concat(chunks).toString('utf8');
          const base = upstream.href.replace(/[^/]*$/, '');
          text = text.replace(/^(?!#)(.+)$/gm, (line) => {
            const t = line.trim();
            if (!t) return line;
            if (/^https?:\/\//i.test(t)) {
              return '/proxy?url=' + encodeURIComponent(t) + '&ref=' + encodeURIComponent(referer);
            }
            if (t.startsWith('/')) {
              return '/proxy?url=' + encodeURIComponent(upstream.origin + t) + '&ref=' + encodeURIComponent(referer);
            }
            return '/proxy?url=' + encodeURIComponent(base + t) + '&ref=' + encodeURIComponent(referer);
          });
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(text);
        });
        return;
      }

      res.writeHead(ur.statusCode || 200, {
        'Content-Type': ur.headers['content-type'] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
      });
      ur.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502);
      res.end('proxy error: ' + e.message);
    });
    up.end();
  };
}

const proxy = createProxyHandler();

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/proxy') return proxy(req, res, u);
      res.writeHead(404).end('404');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function get(port, p, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${p}`, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => { req.destroy(); reject(new Error('超时')); });
  });
}

(async () => {
  console.log('='.repeat(66));
  console.log('HLS 代理验证');
  console.log('='.repeat(66));

  // 先取真实播放地址
  const { PhpBackend } = require('../electron/php.cjs');
  const php = new PhpBackend({
    root: ROOT,
    phpDir: path.join(ROOT, 'vendor', 'php'),
    siteDir: path.join(ROOT, 'site'),
  });

  console.log('\n[1] 取真实 m3u8 地址');
  const det = await php.request('action=detail&id=27176');
  const dj = JSON.parse(det.body);
  const ep = dj?.vod?.lines?.[0]?.episodes?.[0];
  check('拿到播放地址', !!ep?.url, ep?.url ? ep.url.slice(0, 80) : '');
  if (!ep?.url) process.exit(1);

  const { server, port } = await startServer();
  console.log(`\n代理服务: http://127.0.0.1:${port}\n`);

  console.log('[2] 通过代理拉 m3u8');
  const ref = new URL(ep.url).origin + '/';
  const proxyUrl = `/proxy?url=${encodeURIComponent(ep.url)}&ref=${encodeURIComponent(ref)}`;
  const r = await get(port, proxyUrl);
  check('代理返回 200', r.status === 200, `status=${r.status}`);
  check('Content-Type 是 m3u8',
        String(r.headers['content-type']).includes('mpegurl'), r.headers['content-type']);

  const text = r.body.toString('utf8');
  check('是 m3u8 内容', text.includes('#EXTM3U'), `${text.length} 字节`);
  check('不是 PHP 源码', !text.trimStart().startsWith('<?php'));

  console.log('\n[3] 检查 m3u8 地址重写');
  const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));
  check('有分片/子清单行', lines.length > 0, `${lines.length} 行`);
  const allProxied = lines.every(l => l.includes('/proxy?url='));
  check('全部重写为 /proxy', allProxied, allProxied ? '' : '存在未重写的行: ' + lines.find(l => !l.includes('/proxy'))?.slice(0, 80));

  console.log('\n[4] 通过代理拉第一个分片');
  if (lines.length) {
    const seg = await get(port, lines[0], 90000);
    check('分片返回 200', seg.status === 200, `status=${seg.status}`);
    check('分片有内容', seg.body.length > 1000, `${(seg.body.length / 1024).toFixed(0)} KB`);
    const ct = String(seg.headers['content-type']);
    check('分片类型合理', /video|octet-stream|mp2t/i.test(ct) || seg.body.length > 10000, ct);
    // TS 同步字节 0x47
    const isTs = seg.body[0] === 0x47;
    check('看起来是 TS 分片', isTs || seg.body.length > 10000, isTs ? '0x47 同步字节' : `首字节 0x${seg.body[0].toString(16)}`);
  }

  console.log('\n[5] 预览 m3u8 前 400 字符');
  console.log('  ' + text.slice(0, 400).replace(/\n/g, '\n  '));

  server.close();

  const pass = results.filter(x => x[1]).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(66));
  console.log(`结果：${pass} 通过 / ${fail} 失败 / 共 ${results.length}`);
  if (fail) {
    console.log('\n失败项：');
    for (const [l, ok, d] of results.filter(x => !x[1])) console.log(`  ✗ ${l}   ${d}`);
  }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('致命:', e); process.exit(2); });
