// test/render-check.cjs —— 前端渲染验证（适配当前 UI 类名）
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { PhpBackend } = require('../electron/php.cjs');

const ROOT = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = path.join(ROOT, 'poc', 'out');
fs.mkdirSync(OUT, { recursive: true });

const php = new PhpBackend({
  root: ROOT,
  phpDir: path.join(ROOT, 'vendor', 'php'),
  siteDir: path.join(ROOT, 'site'),
});

const results = [];
function check(label, ok, detail = '') {
  results.push([label, !!ok, detail]);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
}

function startServer() {
  return new Promise(resolve => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = decodeURIComponent(u.pathname);
      if (p.startsWith('/api/') || p === '/api') {
        try {
          const r = await php.request(u.searchParams.toString());
          res.writeHead(r.status, { ...r.headers, 'Access-Control-Allow-Origin': '*' });
          return res.end(r.body);
        } catch (e) {
          res.writeHead(500).end(String(e.message));
          return;
        }
      }
      const roots = [path.join(ROOT, 'dist'), path.join(ROOT, 'site')];
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      for (const root of roots) {
        const fp = path.resolve(root, rel);
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          const mime = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png',
          }[ext] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' });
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

function dumpDom(url, budget) {
  return new Promise(resolve => {
    execFile(EDGE, [
      '--headless=new', '--no-sandbox', '--disable-gpu',
      `--virtual-time-budget=${budget}`, '--dump-dom', url,
    ], { timeout: 90000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => resolve({ stdout: stdout || '', stderr: stderr || '', err }));
  });
}

function screenshot(url, file, budget) {
  return new Promise(resolve => {
    execFile(EDGE, [
      '--headless=new', '--no-sandbox', '--disable-gpu',
      '--window-size=1440,900', `--virtual-time-budget=${budget}`,
      `--screenshot=${file}`, url,
    ], { timeout: 90000 }, () => resolve());
  });
}

(async () => {
  console.log('='.repeat(70));
  console.log('前端渲染验证（Edge headless）');
  console.log('='.repeat(70));

  const { server, port } = await startServer();
  const url = `http://127.0.0.1:${port}/`;
  console.log(`\n服务: ${url}\n`);

  console.log('[1] dump DOM');
  const dom = await dumpDom(url, 12000);
  if (!dom.stdout) {
    check('获取 DOM', false, dom.err ? dom.err.message : '无输出');
    server.close();
    process.exit(1);
  }
  const html = dom.stdout;
  check('获取 DOM 成功', html.length > 100, `${html.length} 字节`);

  console.log('\n[2] 骨架结构');
  check('不是空 #app', !/<div id="app"><\/div>/.test(html));
  check('含 nav-rail 侧边栏', html.includes('nav-rail'));
  check('含「南瓜动漫」', html.includes('南瓜动漫') || html.includes('NGDM'));
  check('含 hero-wrap', html.includes('hero-wrap'));
  check('含 hero-glow 光斑层', html.includes('hero-glow'));
  const hasLogo = html.includes('hero-logo');
  const hasTitle = html.includes('hero-title');
  console.log(`     · Hero 标题: ${hasLogo ? '图片 logo' : hasTitle ? '文字标题' : '无（异常）'}`);

  console.log('\n[3] 业务内容');
  const hasGrid = html.includes('poster-grid') || html.includes('poster-card');
  check('含卡牌网格', hasGrid);
  const names = [...html.matchAll(/class="poster-name"[^>]*>([^<]+)</g)].map(m => m[1].trim()).filter(Boolean);
  check('渲染出番剧卡片', names.length > 0,
    names.length ? `${names.length} 张，示例: ${names.slice(0, 3).join(' / ')}` : '0 张');

  const sections = ['正在热播', '猜你想看', '全部片库', '更新'];
  const foundSec = sections.filter(s => html.includes(s));
  check('有内容分区', foundSec.length > 0, foundSec.join(' / '));

  const navs = ['首页', '片库', '排期表', '排行榜', '追番'];
  const foundNav = navs.filter(s => html.includes(s));
  check('有侧边导航', foundNav.length >= 2, foundNav.join(' / '));

  // Hero 文字是否可见（检查是否卡在 leave 状态）
  const leaveOnly = /hero-meta-leave-active(?![\s\S]{0,200}hero-meta-enter-active)/.test(html) && !/hero-meta-enter-active/.test(html);
  check('Hero 未卡在退场态', !leaveOnly, leaveOnly ? '停在 leave（bug）' : '正常');

  console.log('\n[4] 错误检查');
  check('无「PHP 未就绪」警告', !html.includes('PHP 后端未就绪'));
  const bannerErr = /class="[^"]*banner[^"]*err[^"]*"[^>]*>([^<]{4,})</.exec(html);
  check('无错误横幅', !bannerErr, bannerErr ? bannerErr[1].slice(0, 60) : '');

  const appInner = /<div id="app"[^>]*>([\s\S]*?)<\/div>\s*<script/.exec(html)?.[1] || '';
  check('#app 有实质内容', appInner.length > 500, `${appInner.length} 字符`);
  check('未触发「前端未能渲染」', !appInner.includes('前端未能渲染'));
  check('未触发「运行时错误」', !appInner.includes('运行时错误'));

  console.log('\n[5] 截图');
  const shot = path.join(OUT, 'render-check.png');
  try { fs.unlinkSync(shot); } catch {}
  await screenshot(url, shot, 9000);
  const shotOk = fs.existsSync(shot) && fs.statSync(shot).size > 20000;
  check('截图生成', shotOk, shotOk ? `${(fs.statSync(shot).size / 1024).toFixed(0)} KB` : '失败');

  server.close();

  const pass = results.filter(x => x[1]).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(70));
  console.log(`结果：${pass} 通过 / ${fail} 失败 / 共 ${results.length}`);
  if (fail) {
    console.log('\n失败项：');
    for (const [l, ok, d] of results.filter(x => !x[1])) console.log(`  ✗ ${l}   ${d}`);
  }
  console.log('\n截图:', shot);
  process.exit(fail ? 1 : 0);
})();
