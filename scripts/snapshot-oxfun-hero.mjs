// scripts/snapshot-oxfun-hero.mjs
// 一键握手 OXFUN 并固化官方原版三层轮播图到 src/public/hero-oxfun/ + src/public/hero-oxfun.json
// 用法：
//   npm run snapshot:hero
//   npm run snapshot:hero -- --proxy http://127.0.0.1:7897
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { OxfunHero, httpsRequestWithProxy } = require('../electron/oxfun-hero.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'src', 'public', 'hero-oxfun');
const OUT_JSON = path.join(ROOT, 'src', 'public', 'hero-oxfun.json');

function parseArgs(argv) {
  let proxy = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--proxy' && argv[i + 1]) {
      proxy = argv[++i];
    } else if (a.startsWith('--proxy=')) {
      proxy = a.slice('--proxy='.length);
    }
  }
  return { proxy };
}

function isPortOpen(port, host = '127.0.0.1', timeoutMs = 350) {
  return new Promise((resolve) => {
    const s = net.createConnection({ port, host });
    const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function detectLocalProxy() {
  for (const port of [7897, 7890, 10809, 10808, 7891]) {
    if (await isPortOpen(port)) return `http://127.0.0.1:${port}`;
  }
  return '';
}

function guessExt(url, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/avif')) return '.avif';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg';
  try {
    const m = /\.(webp|png|jpg|jpeg|avif)(?:$|\?)/i.exec(new URL(url).pathname);
    if (m) return '.' + m[1].toLowerCase().replace('jpeg', 'jpg');
  } catch {}
  return '.png';
}

async function downloadImage(url, proxy, hop = 0) {
  if (hop > 5) throw new Error('重定向次数过多');
  const res = await httpsRequestWithProxy({
    method: 'GET',
    url,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*',
    },
    timeout: 25000,
    proxy,
  });
  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
    const next = new URL(res.headers.location, url).toString();
    return downloadImage(next, proxy, hop + 1);
  }
  if (res.status < 200 || res.status >= 300 || !res.body || res.body.length < 100) {
    throw new Error(`HTTP ${res.status} (${res.body?.length || 0} bytes)`);
  }
  return {
    buf: res.body,
    ext: guessExt(url, res.headers['content-type'] || ''),
  };
}

async function main() {
  const { proxy: cliProxy } = parseArgs(process.argv.slice(2));
  let activeProxy = cliProxy
    || process.env.NGDM_PROXY
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || '';

  console.log('=== OXFUN 官方三层轮播快照固化工具 ===');
  console.log(activeProxy ? `使用代理: ${activeProxy}` : '连接方式: 直连（失败时自动探测本地代理端口）');

  let banners = null;
  try {
    const hero = new OxfunHero({ proxy: activeProxy, timeout: 12000 });
    console.log('[1/3] 正在与 dohx.oxfun.net 进行 RSA-OAEP 握手并拉取 /v1/pc/home ...');
    banners = await hero.fetchBanners();
  } catch (err) {
    if (!activeProxy) {
      const autoProxy = await detectLocalProxy();
      if (autoProxy) {
        console.log(`直连失败 (${err.message})，检测到本地代理 ${autoProxy}，正在自动重试...`);
        activeProxy = autoProxy;
        const hero2 = new OxfunHero({ proxy: activeProxy, timeout: 15000 });
        banners = await hero2.fetchBanners();
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (!Array.isArray(banners) || !banners.length) {
    throw new Error('OXFUN 返回的 banners 为空，无法固化');
  }
  console.log(`[2/3] 成功拿到 ${banners.length} 组官方三层轮播数据，开始下载原图...`);

  // 清理旧目录并重建，防止残留旧图
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const items = [];
  let totalBytes = 0;

  for (let i = 0; i < banners.length; i++) {
    const b = banners[i];
    const slug = `ox-${b.oxId || (i + 1)}`;
    const title = b.animeName || b.title || `Banner ${i + 1}`;
    console.log(`\n  (${i + 1}/${banners.length}) ${title}`);

    const saved = {
      oxId: b.oxId || null,
      title: b.title || title,
      animeName: b.animeName || title,
      description: b.description || '',
      pic_bg: '',
      pic_fg: '',
      pic_logo: '',
    };

    const layers = [
      ['pic_bg', 'bg', b.pic_bg],
      ['pic_fg', 'fg', b.pic_fg],
      ['pic_logo', 'logo', b.pic_logo],
    ];

    for (const [field, suffix, remoteUrl] of layers) {
      if (!remoteUrl) continue;
      try {
        const { buf, ext } = await downloadImage(remoteUrl, activeProxy);
        const filename = `${slug}-${suffix}${ext}`;
        fs.writeFileSync(path.join(OUT_DIR, filename), buf);
        saved[field] = `./hero-oxfun/${filename}`;
        totalBytes += buf.length;
        console.log(`    ✓ ${suffix.padEnd(4)} -> ${filename} (${(buf.length / 1024).toFixed(1)} KB)`);
      } catch (e) {
        console.warn(`    ✗ ${suffix.padEnd(4)} 下载失败 (${e.message})`);
      }
    }

    if (saved.pic_bg || saved.pic_fg || saved.pic_logo) {
      items.push(saved);
    }
  }

  if (!items.length) {
    throw new Error('所有图片均下载失败，未写入快照 JSON');
  }

  const payload = {
    _readme: '由 scripts/snapshot-oxfun-hero.mjs 固化的 OXFUN 官方原版三层轮播快照，完全离线可用。',
    updatedAt: new Date().toISOString(),
    source: 'oxfun-snapshot',
    items,
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  console.log(`\n[3/3] 固化完成！共 ${items.length} 组轮播，总计 ${(totalBytes / 1048576).toFixed(2)} MB`);
  console.log(`      索引文件: ${path.relative(ROOT, OUT_JSON)}`);
  console.log(`      素材目录: ${path.relative(ROOT, OUT_DIR)}`);
  console.log('\n接下来请执行重新构建以打进 dist/：');
  console.log('  rmdir /s /q dist && npx vite build && run.bat');
}

main().catch((e) => {
  console.error('\n[失败]', e.message);
  console.error('提示：如果本机开了代理软件（如 Clash Verge），请传入 HTTP 代理端口重试：');
  console.error('  npm run snapshot:hero -- --proxy http://127.0.0.1:7897');
  process.exit(1);
});
