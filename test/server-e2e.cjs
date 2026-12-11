// test/server-e2e.cjs —— 模拟 main.cjs 的 HTTP 服务，验证 /api/ 走 PHP
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { PhpBackend } = require('../electron/php.cjs');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function check(label, ok, detail = '') {
  results.push([label, !!ok, detail]);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
}

const php = new PhpBackend({
  root: ROOT,
  phpDir: path.join(ROOT, 'vendor', 'php'),
  siteDir: path.join(ROOT, 'site'),
});

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = decodeURIComponent(u.pathname);

      if (p.startsWith('/api/') || p === '/api') {
        if (!php.available) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: 'PHP 未就绪' }));
        }
        const r = await php.request(u.searchParams.toString());
        res.writeHead(r.status, { ...r.headers, 'Access-Control-Allow-Origin': '*' });
        return res.end(r.body);
      }

      const roots = [path.join(ROOT, 'dist'), path.join(ROOT, 'site')];
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      for (const root of roots) {
        const fp = path.resolve(root, rel);
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          const mime = {
            '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
            '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
            '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
          }[ext] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime });
          return fs.createReadStream(fp).pipe(res);
        }
      }
      const idx = path.join(ROOT, 'dist', 'index.html');
      if (fs.existsSync(idx)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return fs.createReadStream(idx).pipe(res);
      }
      res.writeHead(404).end('404');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${p}`, r => {
      let body = '';
      r.on('data', c => body += c);
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
    }).on('error', reject);
  });
}

(async () => {
  console.log('='.repeat(66));
  console.log('HTTP 服务 · 端到端验证');
  console.log('='.repeat(66));

  const { server, port } = await startServer();
  console.log(`\n服务已启动: http://127.0.0.1:${port}\n`);

  console.log('[1] 前端首页');
  const home = await get(port, '/');
  check('GET / 返回 200', home.status === 200);
  check('Content-Type 是 HTML', String(home.headers['content-type']).includes('html'));
  check('不是 PHP 源码', !home.body.trimStart().startsWith('<?php'));
  check('含 Vue 挂载点', home.body.includes('id="app"'), home.body.length + ' bytes');
  const jsMatch = /src="([^"]+\.js)"/.exec(home.body);
  check('引用了打包 JS', !!jsMatch, jsMatch?.[1] || '');

  console.log('\n[2] 前端 JS/CSS 资源');
  const norm = (p) => p.replace(/^\.\//, '/');
  if (jsMatch) {
    const js = await get(port, norm(jsMatch[1]));
    check('GET JS 返回 200', js.status === 200, `${(js.body.length / 1024).toFixed(0)} KB`);
    check('JS 含 Vue 特征', js.body.includes('createElement') || js.body.includes('__vue'), '');
  }
  const cssMatch = /href="([^"]+\.css)"/.exec(home.body);
  if (cssMatch) {
    const css = await get(port, norm(cssMatch[1]));
    check('GET CSS 返回 200', css.status === 200, `${(css.body.length / 1024).toFixed(1)} KB`);
  }

  console.log('\n[3] /api/index.php?action=ping');
  const ping = await get(port, '/api/index.php?action=ping');
  check('HTTP 200', ping.status === 200);
  check('是 JSON', String(ping.headers['content-type']).includes('json'));
  check('不是 PHP 源码', !ping.body.trimStart().startsWith('<?php'), ping.body.slice(0, 60));
  let pj = null; try { pj = JSON.parse(ping.body); } catch {}
  check('JSON 可解析', !!pj, pj ? JSON.stringify(pj) : '');

  console.log('\n[4] /api/index.php?action=list');
  const list = await get(port, '/api/index.php?action=list&limit=8&page=1');
  check('HTTP 200', list.status === 200);
  let lj = null; try { lj = JSON.parse(list.body); } catch {}
  check('JSON 可解析', !!lj);
  if (lj) {
    check('返回番剧数组', Array.isArray(lj.list), `total=${lj.total} 本页=${lj.list?.length}`);
    check('条目有封面 URL', /^https?:/.test(lj.list?.[0]?.pic || ''), (lj.list?.[0]?.pic || '').slice(0, 55));
  } else {
    console.log('    原文:', list.body.slice(0, 300));
  }

  console.log('\n[5] /api/index.php?action=detail');
  const vid = lj?.list?.[0]?.id;
  if (vid) {
    const det = await get(port, `/api/index.php?action=detail&id=${vid}`);
    check('HTTP 200', det.status === 200);
    let dj = null; try { dj = JSON.parse(det.body); } catch {}
    check('详情 JSON', !!dj);
    if (dj?.vod) {
      check('线路数', Array.isArray(dj.vod.lines), `${dj.vod.lines?.length} 条`);
      const ep = dj.vod.lines?.[0]?.episodes?.[0];
      check('首集有 m3u8', /^https?:.*m3u8/.test(ep?.url || ''), (ep?.name || '') + ' ' + (ep?.url || '').slice(0, 50));
    }
  }

  console.log('\n[6] 南瓜站点静态资源');
  const css2 = await get(port, '/assets/theme-minimal.css');
  check('site/assets 可访问', css2.status === 200, `${(css2.body.length / 1024).toFixed(1)} KB`);

  console.log('\n[7] SPA fallback');
  const spa = await get(port, '/some/random/route');
  check('未知路由回落到 index.html', spa.status === 200 && spa.body.includes('id="app"'));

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
