// electron/main.cjs —— NGDM 桌面版主进程（优化版）
// 特性：Keep-Alive 本地媒体代理（302跟随/AES-KEY重写/伪装PNG头剥离）+ hls.js / libmpv 双引擎共享纹理
// 防止父进程关闭管道或无控制台时 console.log 触发 EPIPE 导致主进程弹窗崩溃
for (const _s of [process.stdout, process.stderr]) {
  if (_s && typeof _s.on === 'function') {
    _s.on('error', (err) => { if (err && err.code === 'EPIPE') return; });
  }
}

const electron = require('electron');
const { app, BrowserWindow, ipcMain, dialog } = electron;

// ---- 启动自检：防止 ELECTRON_RUN_AS_NODE 导致 0x80000003 ----
if (!app || typeof app.isPackaged === 'undefined') {
  console.error('');
  console.error('==========================================================');
  console.error('  启动失败：Electron 以 Node 模式运行');
  console.error('');
  console.error('  原因：环境变量 ELECTRON_RUN_AS_NODE 被设置');
  console.error('        （当前值: ' + (process.env.ELECTRON_RUN_AS_NODE || '(空)') + '）');
  console.error('');
  console.error('  修复：在启动前清除该变量');
  console.error('        cmd:  set ELECTRON_RUN_AS_NODE=');
  console.error('        ps:   Remove-Item Env:ELECTRON_RUN_AS_NODE');
  console.error('==========================================================');
  console.error('');
  process.exit(1);
}
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');

const { detectLibmpvBackends, createMpvSession } = require('./mpv/adapter.cjs');
const { TextureSurface } = require('./mpv/surface.cjs');
const { EnhanceController } = require('./mpv/enhance.cjs');
const { PhpBackend } = require('./php.cjs');
const {
  sniffMediaUrl, closeAllSniffers, loadRules, saveRule, deleteRule,
  importRulesFromUrl, ruleSearch, ruleChapters, resolveKazumiPlay,
} = require('./sniffer.cjs');
const { getLanIp, discoverDlnaDevices, castToDlnaDevice, stopDlnaDevice } = require('./dlna.cjs');
const { detectExternalPlayers, launchExternalPlayer } = require('./external-player.cjs');
const { OfflineDownloader } = require('./downloader.cjs');
const { TorrentService } = require('./torrent.cjs');

let downloader = null;
let lanProxyServer = null;
let lanProxyPort = 0;
const { searchDandanEpisodes, fetchDandanComments, parseLocalDanmakuFile } = require('./danmaku.cjs');
const { getBangumiCalendar, searchTraceMoe } = require('./ecosystem.cjs');

const mpvConfig = {
  lowMemory: false,
  diskCache: true,
  hwdec: 'auto-safe', // 'auto-safe' | 'd3d11va' | 'd3d11va-copy' | 'auto-copy' | 'no'
  m3u8AdFilter: true,
  backend: 'auto', // 'auto' | 'electron-libmpv' | 'bridge'
};
const adFilterStats = { playlistsFiltered: 0, segmentsRemoved: 0 };

function getMpvCacheDir() {
  try {
    return path.join(app.getPath('userData'), 'ngdm-mpv-cache');
  } catch {
    return path.join(ROOT, '.ngdm-mpv-cache');
  }
}

function cleanMpvCacheDir() {
  try {
    const dir = getMpvCacheDir();
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function applyMpvCachePolicy(sess, cfg = mpvConfig) {
  if (!sess?.ready) return;
  const lowMem = typeof cfg === 'boolean' ? cfg : Boolean(cfg.lowMemory);
  const useDisk = !lowMem && Boolean(typeof cfg === 'object' ? cfg.diskCache : mpvConfig.diskCache);
  const pairs = lowMem
    ? [
        ['cache', 'yes'],
        ['cache-on-disk', 'no'],
        ['demuxer-max-bytes', '32MiB'],
        ['demuxer-max-back-bytes', '16MiB'],
        ['demuxer-readahead-secs', '10'],
      ]
    : [
        ['cache', 'yes'],
        ['cache-on-disk', useDisk ? 'yes' : 'no'],
        ['demuxer-max-bytes', '256MiB'],
        ['demuxer-max-back-bytes', '64MiB'],
        ['demuxer-readahead-secs', '90'],
      ];
  if (useDisk) {
    try {
      const cacheDir = getMpvCacheDir();
      fs.mkdirSync(cacheDir, { recursive: true });
      pairs.push(['demuxer-cache-dir', cacheDir.replaceAll('\\', '/')]);
    } catch {}
  }
  for (const [k, v] of pairs) {
    await sess.command(['set_property', k, v]).catch(() => {});
  }
}

async function applyMpvPlaybackTuning(sess, cfg = mpvConfig) {
  if (!sess?.ready) return;
  const hwdec = ['auto-safe', 'd3d11va', 'd3d11va-copy', 'auto-copy', 'no'].includes(cfg.hwdec)
    ? cfg.hwdec
    : 'auto-safe';
  const pairs = [
    ['hwdec', hwdec],
    ['hwdec-codecs', 'h264,hevc,mpeg4,mpeg2video,vp8,vp9,av1'],
    ['keep-open', 'yes'],
    ['idle', 'yes'],
    ['osc', 'no'],
    ['hls-bitrate', 'max'],
    ['demuxer-donate-buffer', 'yes'],
    ['stream-buffer-size', '4MiB'],
    ['cache-pause', 'yes'],
    ['cache-pause-initial', 'yes'],
    ['cache-pause-wait', '2'],
    ['network-timeout', '20'],
    ['stream-lavf-o', 'reconnect=1,reconnect_streamed=1,reconnect_delay_max=5'],
  ];
  for (const [k, v] of pairs) {
    await sess.command(['set_property', k, v]).catch(() => {});
  }
  await applyMpvCachePolicy(sess, cfg);
}

// 修复 Windows 11 25H2 下 Electron 45 GPU 沙盒初始化 0x80000003 崩溃，同时保留硬件加速与 sharedTexture
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('use-angle', 'd3d11');
  app.commandLine.appendSwitch('force_high_performance_gpu');
}
}

// Electron 45 在 `electron .` 开发模式下也会把 app.isPackaged 判为 true，
// 因此显式用 process.defaultApp 兜底，避免去 resources/ 下找 vendor 和 site。
const isDev = !app.isPackaged || !!process.defaultApp || process.env.NGDM_DEV === '1';
const ROOT = isDev ? path.resolve(__dirname, '..') : path.dirname(app.getPath('exe'));

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 48, maxFreeSockets: 16, keepAliveMsecs: 30000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 48, maxFreeSockets: 16, keepAliveMsecs: 30000 });

let win = null;
let session = null;
let surface = null;
let enhance = null;
let php = null;
let torrent = null;
let staticPort = 0;
let ffmpegCache = null;
let activeTranscodeProc = null;

function killActiveTranscode() {
  if (!activeTranscodeProc) return;
  try { activeTranscodeProc.kill('SIGKILL'); } catch {}
  activeTranscodeProc = null;
}

function detectFfmpeg() {
  if (ffmpegCache) return ffmpegCache;
  const candidates = [
    process.env.FFMPEG_PATH,
    path.join(vendorDir(), 'ffmpeg', 'ffmpeg.exe'),
    path.join(vendorDir(), 'ffmpeg', 'bin', 'ffmpeg.exe'),
    path.join(vendorDir(), 'libmpv', 'windows-x64', 'ffmpeg.exe'),
    'ffmpeg',
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin !== 'ffmpeg' && !fs.existsSync(bin)) continue;
    try {
      const r = spawnSync(bin, ['-hide_banner', '-encoders'], {
        timeout: 3000,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (r.status === 0 && r.stdout) {
        const out = r.stdout;
        let encoder = 'libx264';
        if (/\bh264_nvenc\b/.test(out)) encoder = 'h264_nvenc';
        else if (/\bh264_qsv\b/.test(out)) encoder = 'h264_qsv';
        else if (/\bh264_amf\b/.test(out)) encoder = 'h264_amf';
        ffmpegCache = { available: true, bin, encoder };
        return ffmpegCache;
      }
    } catch {}
  }
  ffmpegCache = { available: false, bin: '', encoder: '' };
  return ffmpegCache;
}

function handleTranscode(req, res, targetUrl, referer, seekSec) {
  const ff = detectFfmpeg();
  if (!ff.available) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: '未检测到 ffmpeg.exe' }));
  }

  killActiveTranscode();

  // m3u8 走本地 /proxy 以便自动享受 Referer、302、AES-KEY 重写与伪装 PNG 头剥离
  const isM3u8 = /\.m3u8(\?|$)/i.test(targetUrl) || targetUrl.includes('type=hls');
  const inputUrl = isM3u8
    ? `http://127.0.0.1:${staticPort}/proxy?url=${encodeURIComponent(targetUrl)}&ref=${encodeURIComponent(referer || '')}`
    : targetUrl;

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3',
  ];
  if (!isM3u8 && referer) {
    args.push('-headers', `Referer: ${referer}
User-Agent: Mozilla/5.0
`);
  }
  if (Number.isFinite(seekSec) && seekSec > 0.5) {
    args.push('-ss', seekSec.toFixed(2));
  }
  args.push('-i', inputUrl);

  if (ff.encoder === 'h264_nvenc') {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p3', '-tune', 'll', '-rc', 'vbr', '-cq', '20', '-b:v', '0', '-pix_fmt', 'yuv420p');
  } else if (ff.encoder === 'h264_qsv') {
    args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '21', '-pix_fmt', 'yuv420p');
  } else if (ff.encoder === 'h264_amf') {
    args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p');
  }

  args.push(
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    'pipe:1'
  );

  const proc = spawn(ff.bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  activeTranscodeProc = proc;

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });

  proc.stdout.pipe(res);
  proc.stderr.on('data', () => {});
  proc.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  proc.on('exit', () => {
    if (activeTranscodeProc === proc) activeTranscodeProc = null;
    if (!res.writableEnded) res.end();
  });

  const cleanup = () => {
    if (activeTranscodeProc === proc) activeTranscodeProc = null;
    try { proc.kill('SIGKILL'); } catch {}
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

// ---------------- 路径 ----------------
function vendorDir() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'vendor');
  return path.join(ROOT, 'vendor');
}

function libmpvPaths() {
  const det = detectLibmpvBackends({ vendorDir: vendorDir(), rootDir: ROOT });
  if (!det.available) {
    throw new Error(`libmpv 运行时缺失，请执行 node scripts/setup-vendor.mjs 或 node scripts/upgrade-libmpv.mjs`);
  }
  return { dll: det.dllPath, bridge: det.bridgePath, ...det };
}

function prepareRuntimeEnv() {
  const electronDist = isDev
    ? path.join(ROOT, 'node_modules', 'electron', 'dist')
    : path.dirname(app.getPath('exe'));
  process.env.OXFUN_LIBMPV_ANGLE_DIR = electronDist;

  const fi = path.join(vendorDir(), 'frame-interpolation', 'windows-x64');
  if (fs.existsSync(path.join(fi, 'VSScript.dll'))) {
    process.env.VSSCRIPT_PATH = path.join(fi, 'VSScript.dll');
    process.env.PYTHONNOUSERSITE = '1';
    process.env.PYTHONDONTWRITEBYTECODE = '1';
    delete process.env.PYTHONHOME;
    delete process.env.PYTHONPATH;
    process.env.PATH = [
      fi,
      path.join(fi, 'Lib', 'site-packages'),
      path.join(fi, 'vs-plugins', 'vsort'),
      process.env.PATH || '',
    ].join(path.delimiter);
  }
}

// ---------------- 代理辅助：伪装 PNG 头剥离 & m3u8 重写 ----------------
function stripFakePngHeader(buf) {
  if (!buf || buf.length < 200) return { buf, stripped: 0 };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    const lim = Math.min(buf.length - 8, 8192);
    for (let i = 8; i < lim; i++) {
      if (buf[i] === 0x49 && buf[i + 1] === 0x45 && buf[i + 2] === 0x4E && buf[i + 3] === 0x44) {
        const off = i + 8;
        if (off < buf.length && buf[off] === 0x47) {
          return { buf: buf.subarray(off), stripped: off };
        }
        break;
      }
    }
  }
  return { buf, stripped: 0 };
}

function resolveUpstreamUrl(raw, upstream) {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (/^https?:\/\//i.test(t)) return t;
  try { return new URL(t, upstream.href).href; } catch { return t; }
}

const M3U8_AD_PATH_RE = /(?:^|\/)(?:ad|ads|advert|promo|guanggao|commercial)(?:\/|_|\-|\.)/i;

function filterM3u8Ads(text, upstream) {
  if (!mpvConfig.m3u8AdFilter) return text;
  if (!text.includes('#EXT-X-DISCONTINUITY') || !text.includes('#EXTINF:')) return text;
  if (text.includes('#EXT-X-STREAM-INF')) return text;

  const rawLines = text.split(/\r?\n/);
  const headerLines = [];
  const blocks = [];
  let cur = null;
  let totalSegs = 0;
  const hostCounts = new Map();

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const t = raw.trim();
    if (!cur) {
      if (t.startsWith('#EXTINF:') || t === '#EXT-X-DISCONTINUITY' || (!t.startsWith('#') && t)) {
        cur = { lines: [], segs: 0, dur: 0, hosts: new Set(), hasAdUrl: false, hasDiscontinuity: t === '#EXT-X-DISCONTINUITY' };
        blocks.push(cur);
      } else {
        headerLines.push(raw);
        continue;
      }
    }
    if (t === '#EXT-X-DISCONTINUITY') {
      if (cur.segs > 0 || cur.lines.length > 0) {
        cur = { lines: [raw], segs: 0, dur: 0, hosts: new Set(), hasAdUrl: false, hasDiscontinuity: true };
        blocks.push(cur);
      } else {
        cur.lines.push(raw);
        cur.hasDiscontinuity = true;
      }
      continue;
    }
    if (t === '#EXT-X-ENDLIST') {
      cur.lines.push(raw);
      continue;
    }
    cur.lines.push(raw);
    if (t.startsWith('#EXTINF:')) {
      const d = parseFloat(t.slice(8));
      if (Number.isFinite(d)) cur.dur += d;
    } else if (t && !t.startsWith('#')) {
      cur.segs++;
      totalSegs++;
      const abs = resolveUpstreamUrl(t, upstream);
      try {
        const parsed = new URL(abs);
        const h = parsed.hostname.toLowerCase();
        cur.hosts.add(h);
        hostCounts.set(h, (hostCounts.get(h) || 0) + 1);
        if (M3U8_AD_PATH_RE.test(parsed.pathname)) cur.hasAdUrl = true;
      } catch {}
    }
  }

  if (totalSegs < 6 || blocks.length < 2) return text;
  let dominantHost = '';
  let maxHostCount = 0;
  for (const [h, c] of hostCounts.entries()) {
    if (c > maxHostCount) { maxHostCount = c; dominantHost = h; }
  }

  const keptBlocks = [];
  let removedSegs = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const isShort = b.segs > 0 && b.segs <= 12 && b.dur <= 48;
    const hostMismatch = dominantHost && b.hosts.size > 0 && !b.hosts.has(dominantHost);
    const isAdBlock = isShort && (b.hasAdUrl || (blocks.length >= 3 && hostMismatch));
    if (isAdBlock) {
      removedSegs += b.segs;
      // 如果末尾块携带 #EXT-X-ENDLIST，保留结束标签
      if (b.lines.some((l) => l.trim() === '#EXT-X-ENDLIST')) {
        keptBlocks.push({ lines: ['#EXT-X-ENDLIST'] });
      }
    } else {
      keptBlocks.push(b);
    }
  }

  // 安全阈值：剔除比例超过 30% 或剩余不足 3 分片时放弃过滤，避免误杀正常多 CDN 流
  if (removedSegs <= 0 || removedSegs > totalSegs * 0.3 || totalSegs - removedSegs < 3) {
    return text;
  }

  adFilterStats.playlistsFiltered++;
  adFilterStats.segmentsRemoved += removedSegs;
  console.log(`[ad-filter] 过滤插播广告分片 ${removedSegs}/${totalSegs} (${upstream.hostname})`);
  return [...headerLines, ...keptBlocks.flatMap((b) => b.lines)].join('\n');
}

// ---------------- 代理层 HLS 分片内存 LRU + 3 并发前瞻预取 ----------------
// 参考 GitHub warren-bank/node-HLS-Proxy 与 video-dev/hls.js#6753：
// 1. 解析媒体 m3u8 时登记分片顺序索引；
// 2. 播放器请求第 N 片时，若命中 64MB LRU 内存缓存则 0ms 直出；若正在后台预取则直接复用在途 Promise；
// 3. 首片播放期仅预取 1 片避免抢占起播带宽，第 2 片起自动并发前瞻预取后续 3 片并提前剥离伪装 PNG 头。
const SEG_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const SEG_CACHE_TTL_MS = 5 * 60 * 1000;
const SEG_SINGLE_MAX_BYTES = 16 * 1024 * 1024;
const PREFETCH_AHEAD = 3;
const PREFETCH_MAX_CONC = 3;

const segCache = new Map();       // url -> { buf, contentType, ts, size }
const segInflight = new Map();    // url -> Promise<{ buf, contentType, status }>
const segPlaylistMap = new Map(); // segUrl -> { seqId, segs, idx, referer }
const prefetchQueue = [];
const prefetchQueuedSet = new Set();
let segCacheBytes = 0;
let prefetchActive = 0;
let activePlaylistSeq = 0;

const proxyCacheStats = {
  hits: 0,
  joins: 0,
  misses: 0,
  prefetched: 0,
  bytesCached: 0,
};

function segCacheGet(url) {
  const entry = segCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.ts > SEG_CACHE_TTL_MS) {
    segCache.delete(url);
    segCacheBytes = Math.max(0, segCacheBytes - entry.size);
    proxyCacheStats.bytesCached = segCacheBytes;
    return null;
  }
  // 刷新 LRU 热度
  segCache.delete(url);
  segCache.set(url, entry);
  return entry;
}

function segCacheSet(url, buf, contentType) {
  if (!buf || !buf.length || buf.length > SEG_SINGLE_MAX_BYTES) return;
  const old = segCache.get(url);
  if (old) {
    segCacheBytes = Math.max(0, segCacheBytes - old.size);
    segCache.delete(url);
  }
  while (segCacheBytes + buf.length > SEG_CACHE_MAX_BYTES && segCache.size > 0) {
    const oldestKey = segCache.keys().next().value;
    const oldest = segCache.get(oldestKey);
    segCache.delete(oldestKey);
    if (oldest) segCacheBytes = Math.max(0, segCacheBytes - oldest.size);
  }
  segCache.set(url, { buf, contentType, ts: Date.now(), size: buf.length });
  segCacheBytes += buf.length;
  proxyCacheStats.bytesCached = segCacheBytes;
}

function registerPlaylistSegments(segs, referer) {
  if (!Array.isArray(segs) || segs.length < 2) return;
  const seqId = ++activePlaylistSeq;
  // 控制索引规模，避免长时间看剧内存增长
  if (segPlaylistMap.size > 4000) {
    let del = segPlaylistMap.size - 2000;
    for (const k of segPlaylistMap.keys()) {
      segPlaylistMap.delete(k);
      if (--del <= 0) break;
    }
  }
  for (let i = 0; i < segs.length; i++) {
    segPlaylistMap.set(segs[i], { seqId, segs, idx: i, referer });
  }
}

function fetchSegmentBuffer(targetUrl, referer, hop = 0) {
  return new Promise((resolve, reject) => {
    if (hop > 5) return reject(new Error('too many redirects'));
    let upstream;
    try { upstream = new URL(targetUrl); } catch (e) { return reject(e); }
    const isHttps = upstream.protocol === 'https:';
    const mod = isHttps ? https : http;
    const effRef = referer || (upstream.origin + '/');
    let refOrigin = upstream.origin;
    try { refOrigin = new URL(effRef).origin; } catch {}

    const req = mod.request(upstream, {
      method: 'GET',
      agent: isHttps ? httpsAgent : httpAgent,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': effRef,
        'Origin': refOrigin,
        'Accept': '*/*',
      },
      timeout: 18000,
    }, (ur) => {
      const code = ur.statusCode || 200;
      if ([301, 302, 303, 307, 308].includes(code) && ur.headers.location) {
        ur.resume();
        const nextUrl = resolveUpstreamUrl(ur.headers.location, upstream);
        return fetchSegmentBuffer(nextUrl, effRef, hop + 1).then(resolve, reject);
      }
      if (code < 200 || code >= 300) {
        ur.resume();
        return reject(new Error('HTTP ' + code));
      }
      const chunks = [];
      let total = 0;
      ur.on('data', (c) => {
        total += c.length;
        if (total > SEG_SINGLE_MAX_BYTES) {
          req.destroy(new Error('segment too large for memory cache'));
          return;
        }
        chunks.push(c);
      });
      ur.on('end', () => {
        const raw = Buffer.concat(chunks);
        const { buf, stripped } = stripFakePngHeader(raw);
        const ct = stripped > 0 ? 'video/mp2t' : (ur.headers['content-type'] || 'video/mp2t');
        resolve({ buf, contentType: ct, status: code });
      });
      ur.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('segment timeout')));
    req.on('error', reject);
    req.end();
  });
}

function getOrFetchSegment(url, referer, isPrefetch = false) {
  const hit = segCacheGet(url);
  if (hit) return Promise.resolve({ ...hit, from: 'hit' });

  const inflight = segInflight.get(url);
  if (inflight) return inflight.then((r) => ({ ...r, from: 'join' }));

  const work = (async () => {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchSegmentBuffer(url, referer, 0);
        segCacheSet(url, res.buf, res.contentType);
        if (isPrefetch) proxyCacheStats.prefetched++;
        return res;
      } catch (e) {
        lastErr = e;
        if (attempt === 0 && !isPrefetch) {
          await new Promise((r) => setTimeout(r, 160));
        } else {
          break;
        }
      }
    }
    throw lastErr;
  })();

  segInflight.set(url, work);
  work.finally(() => { segInflight.delete(url); }).catch(() => {});
  return work.then((r) => ({ ...r, from: 'miss' }));
}

function pumpPrefetchQueue() {
  while (prefetchActive < PREFETCH_MAX_CONC && prefetchQueue.length > 0) {
    const job = prefetchQueue.shift();
    prefetchQueuedSet.delete(job.url);
    // 丢弃旧播放列表的过时预取任务，避免切集后浪费带宽
    if (job.seqId !== activePlaylistSeq) continue;
    if (segCacheGet(job.url) || segInflight.has(job.url)) continue;

    prefetchActive++;
    getOrFetchSegment(job.url, job.referer, true)
      .catch(() => {})
      .finally(() => {
        prefetchActive--;
        pumpPrefetchQueue();
      });
  }
}

function scheduleSegmentPrefetch(segUrl) {
  const info = segPlaylistMap.get(segUrl);
  if (!info || info.seqId !== activePlaylistSeq) return;
  // 起播带宽独占：第 0 片仅预取 1 片避免抢占首帧带宽，之后 3 并发前瞻预取
  const lookAhead = info.idx === 0 ? 1 : PREFETCH_AHEAD;
  // 若用户大幅跳转，清理滞后于当前播放位置的陈旧队列项
  for (let i = prefetchQueue.length - 1; i >= 0; i--) {
    const q = prefetchQueue[i];
    if (q.seqId !== info.seqId || q.idx < info.idx || q.idx > info.idx + lookAhead + 2) {
      prefetchQueuedSet.delete(q.url);
      prefetchQueue.splice(i, 1);
    }
  }
  for (let step = 1; step <= lookAhead; step++) {
    const nextIdx = info.idx + step;
    if (nextIdx >= info.segs.length) break;
    const nextUrl = info.segs[nextIdx];
    if (segCacheGet(nextUrl) || segInflight.has(nextUrl) || prefetchQueuedSet.has(nextUrl)) continue;
    prefetchQueuedSet.add(nextUrl);
    prefetchQueue.push({ url: nextUrl, referer: info.referer, seqId: info.seqId, idx: nextIdx });
  }
  pumpPrefetchQueue();
}

function sendCachedBuffer(req, res, entry, cacheTag) {
  if (res.headersSent || res.writableEnded) return;
  const buf = entry.buf;
  const ct = entry.contentType || 'video/mp2t';
  const range = req.headers.range;
  if (range && /^bytes=\d+-\d*$/.test(range)) {
    const [sStr, eStr] = range.replace('bytes=', '').split('-');
    const start = parseInt(sStr, 10);
    const end = eStr ? Math.min(parseInt(eStr, 10), buf.length - 1) : buf.length - 1;
    if (start >= buf.length || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': ct,
      'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
      'X-NGDM-Cache': cacheTag,
    });
    return res.end(buf.subarray(start, end + 1));
  }
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': buf.length,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=3600',
    'X-NGDM-Cache': cacheTag,
  });
  return res.end(buf);
}

function rewriteM3u8(text, upstream, referer, proxyOrigin = '') {
  const cleaned = filterM3u8Ads(text, upstream);
  const isMediaPlaylist = cleaned.includes('#EXTINF:') && !cleaned.includes('#EXT-X-STREAM-INF');
  const mediaSegs = [];
  const wrap = (abs) => proxyOrigin + '/proxy?url=' + encodeURIComponent(abs) + '&ref=' + encodeURIComponent(referer);
  // 1. 重写 #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 等标签中的 URI="..."
  let out = cleaned.replace(/(#EXT-X-[A-Z0-9-]+:[^\r\n]*?URI=")([^"]+)(")/gi, (_m, pre, uri, post) => {
    const abs = resolveUpstreamUrl(uri, upstream);
    return pre + (abs ? wrap(abs) : uri) + post;
  });
  // 2. 重写普通分片 / 子列表行，同时收集媒体分片表供 3 并发前瞻预取
  out = out.replace(/^(?!#)(.+)$/gm, (line) => {
    const t = line.trim();
    if (!t) return line;
    const abs = resolveUpstreamUrl(t, upstream);
    if (isMediaPlaylist && abs) mediaSegs.push(abs);
    return abs ? wrap(abs) : line;
  });
  if (isMediaPlaylist && mediaSegs.length >= 2) {
    registerPlaylistSegments(mediaSegs, referer);
  }
  return out;
}

function proxyFetch(req, res, targetUrl, referer, hop = 0, proxyOrigin = '') {
  if (hop > 5) {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    return res.end('too many redirects');
  }
  let upstream;
  try { upstream = new URL(targetUrl); } catch {
    if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('bad url');
  }

  // HLS 分片优先走 64MB 内存 LRU 缓存 / 复用在途预取 Promise，并触发后续 3 片并发预取
  if (hop === 0 && segPlaylistMap.has(targetUrl)) {
    const effRef0 = referer || (upstream.origin + '/');
    const cached = segCacheGet(targetUrl);
    if (cached) {
      proxyCacheStats.hits++;
      scheduleSegmentPrefetch(targetUrl);
      return sendCachedBuffer(req, res, cached, 'HIT');
    }
    const inflight = segInflight.get(targetUrl);
    if (inflight) {
      proxyCacheStats.joins++;
      scheduleSegmentPrefetch(targetUrl);
      inflight
        .then((entry) => sendCachedBuffer(req, res, entry, 'JOIN'))
        .catch((e) => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
          if (!res.writableEnded) res.end('proxy prefetch error: ' + e.message);
        });
      return;
    }
    proxyCacheStats.misses++;
    getOrFetchSegment(targetUrl, effRef0, false)
      .then((entry) => {
        scheduleSegmentPrefetch(targetUrl);
        sendCachedBuffer(req, res, entry, 'MISS');
      })
      .catch((e) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
        if (!res.writableEnded) res.end('proxy error: ' + e.message);
      });
    return;
  }

  const isHttps = upstream.protocol === 'https:';
  const mod = isHttps ? https : http;
  const effRef = referer || (upstream.origin + '/');
  let refOrigin = upstream.origin;
  try { refOrigin = new URL(effRef).origin; } catch {}

  const opts = {
    method: 'GET',
    agent: isHttps ? httpsAgent : httpAgent,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Referer': effRef,
      'Origin': refOrigin,
      'Accept': '*/*',
    },
    timeout: 25000,
  };
  if (req.headers.range) opts.headers['Range'] = req.headers.range;

  const up = mod.request(upstream, opts, (ur) => {
    const code = ur.statusCode || 200;
    // 自动跟随 301/302/303/307/308 重定向
    if ([301, 302, 303, 307, 308].includes(code) && ur.headers.location) {
      ur.resume();
      const nextUrl = resolveUpstreamUrl(ur.headers.location, upstream);
      return proxyFetch(req, res, nextUrl, effRef, hop + 1, proxyOrigin);
    }

    const ct = String(ur.headers['content-type'] || '').toLowerCase();
    const looksM3u8 = /\.m3u8(\?|$)/i.test(upstream.pathname) || ct.includes('mpegurl');

    if (looksM3u8) {
      const chunks = [];
      ur.on('data', (c) => chunks.push(c));
      ur.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const body = text.trimStart().startsWith('#EXTM3U')
          ? rewriteM3u8(text, upstream, effRef, proxyOrigin)
          : text;
        if (!res.headersSent) {
          res.writeHead(code, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache',
          });
        }
        res.end(body);
      });
      return;
    }

    // 流式转发分片，同时自动检测并剥离伪装 PNG 头（不整片缓存在内存）
    let headerSent = false;
    let probeBuf = Buffer.alloc(0);
    const PROBE_LIMIT = 8192;

    const sendHeaders = (strippedBytes, isTs) => {
      if (headerSent || res.headersSent) return;
      headerSent = true;
      const headers = {
        'Content-Type': isTs ? 'video/mp2t' : (ur.headers['content-type'] || 'application/octet-stream'),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600',
      };
      if (ur.headers['content-length'] && !strippedBytes) {
        headers['Content-Length'] = ur.headers['content-length'];
      } else if (ur.headers['content-length'] && strippedBytes > 0) {
        const origLen = Number(ur.headers['content-length']);
        if (Number.isFinite(origLen) && origLen > strippedBytes) {
          headers['Content-Length'] = String(origLen - strippedBytes);
        }
      }
      if (ur.headers['content-range'] && !strippedBytes) headers['Content-Range'] = ur.headers['content-range'];
      if (ur.headers['accept-ranges']) headers['Accept-Ranges'] = ur.headers['accept-ranges'];
      res.writeHead(code, headers);
    };

    ur.on('data', (chunk) => {
      if (headerSent) {
        if (!res.write(chunk)) ur.pause();
        return;
      }
      probeBuf = probeBuf.length ? Buffer.concat([probeBuf, chunk]) : chunk;
      // 非 PNG 开头，立刻流式吐出（零延迟）
      if (probeBuf.length >= 4 && !(probeBuf[0] === 0x89 && probeBuf[1] === 0x50 && probeBuf[2] === 0x4E && probeBuf[3] === 0x47)) {
        // 如果响应正文实际是 #EXTM3U（无后缀 m3u8），直接重写
        if (probeBuf.length >= 7 && probeBuf.subarray(0, 7).toString('ascii') === '#EXTM3U') {
          const rest = [probeBuf];
          ur.removeAllListeners('data');
          ur.on('data', (c) => rest.push(c));
          ur.on('end', () => {
            const full = Buffer.concat(rest).toString('utf8');
            res.writeHead(code, {
              'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-cache',
            });
            res.end(rewriteM3u8(full, upstream, effRef));
          });
          return;
        }
        sendHeaders(0, false);
        res.write(probeBuf);
        probeBuf = Buffer.alloc(0);
        return;
      }
      // PNG 开头：尝试剥离伪装头，最多探查 8KB
      if (probeBuf.length >= 200) {
        const { buf: clean, stripped } = stripFakePngHeader(probeBuf);
        if (stripped > 0 || probeBuf.length >= PROBE_LIMIT) {
          sendHeaders(stripped, stripped > 0);
          res.write(clean);
          probeBuf = Buffer.alloc(0);
        }
      }
    });

    res.on('drain', () => { try { ur.resume(); } catch {} });

    ur.on('end', () => {
      if (!headerSent) {
        const { buf: clean, stripped } = stripFakePngHeader(probeBuf);
        sendHeaders(stripped, stripped > 0);
        if (clean.length) res.write(clean);
      }
      res.end();
    });

    ur.on('error', () => {
      if (!res.writableEnded) res.end();
    });
  });

  up.on('timeout', () => {
    up.destroy(new Error('upstream timeout'));
  });
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    if (!res.writableEnded) res.end('proxy error: ' + e.message);
  });
  res.on('close', () => {
    if (!res.writableEnded) up.destroy();
  });
  up.end();
}

// ---------------- 静态 + API 服务 ----------------
function serveOfflineFile(req, res, subPath) {
  if (!downloader) { res.writeHead(404); return res.end('not ready'); }
  const clean = subPath.replace(/^\/+/, '');
  const parts = clean.split('/');
  if (parts.length < 2) { res.writeHead(400); return res.end('bad path'); }
  const dir = downloader.getTaskDir(parts[0]);
  const filePath = path.resolve(dir, parts.slice(1).join('/'));
  if (!filePath.startsWith(path.resolve(dir)) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    return res.end('not found');
  }
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
    '.ts': 'video/mp2t',
    '.mp4': 'video/mp4',
    '.bin': 'application/octet-stream',
    '.json': 'application/json; charset=utf-8',
  };
  const ct = mimeMap[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range && /^bytes=\d+-\d*$/.test(range)) {
    const [sStr, eStr] = range.replace('bytes=', '').split('-');
    const start = parseInt(sStr, 10);
    const end = eStr ? Math.min(parseInt(eStr, 10), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': ct,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Access-Control-Allow-Origin': '*',
    });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  });
  return fs.createReadStream(filePath).pipe(res);
}

function ensureLanProxyServer() {
  if (lanProxyServer && lanProxyPort) {
    return Promise.resolve({ ip: getLanIp(), port: lanProxyPort });
  }
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const lanIp = getLanIp();
      const origin = `http://${lanIp}:${lanProxyPort}`;
      const u = new URL(req.url, origin);
      const p = decodeURIComponent(u.pathname);
      if (p === '/proxy') {
        const target = u.searchParams.get('url');
        if (!target || !/^https?:\/\//i.test(target)) { res.writeHead(400); return res.end('bad url'); }
        const referer = u.searchParams.get('ref') || '';
        return proxyFetch(req, res, target, referer, 0, origin);
      }
      if (p.startsWith('/offline/')) {
        return serveOfflineFile(req, res, p.slice('/offline/'.length));
      }
      res.writeHead(404);
      res.end('not found');
    });
    srv.on('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      lanProxyServer = srv;
      lanProxyPort = srv.address().port;
      console.log(`[dlna-relay] http://${getLanIp()}:${lanProxyPort}`);
      resolve({ ip: getLanIp(), port: lanProxyPort });
    });
  });
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = decodeURIComponent(u.pathname);

      if (p === '/proxy') {
        const target = u.searchParams.get('url');
        if (!target || !/^https?:\/\//i.test(target)) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          return res.end('bad url');
        }
        const referer = u.searchParams.get('ref') || '';
        return proxyFetch(req, res, target, referer, 0);
      }

      if (p.startsWith('/offline/')) {
        return serveOfflineFile(req, res, p.slice('/offline/'.length));
      }

      if (p === '/transcode') {
        const target = u.searchParams.get('url');
        if (!target || !/^https?:\/\//i.test(target)) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          return res.end('bad url');
        }
        const referer = u.searchParams.get('ref') || '';
        const seekSec = Number(u.searchParams.get('t') || 0);
        return handleTranscode(req, res, target, referer, seekSec);
      }

      const isApi = p.startsWith('/api/') || p === '/api';
      if (isApi) {
        if (!php || !php.available) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({
            ok: false,
            error: 'PHP 后端未就绪',
            hint: '把 Windows 版 PHP 放到 vendor/php/（需 php-cgi.exe + ext/）',
          }));
        }
        const qs = u.searchParams.toString();
        const r = await php.request(qs, { HTTP_ACCEPT: req.headers.accept || '*/*' });
        const h = { ...r.headers, 'Access-Control-Allow-Origin': '*' };
        if (!h['Content-Type'] && !h['content-type']) {
          h['Content-Type'] = r.isBinary ? 'application/octet-stream' : 'application/json; charset=utf-8';
        }
        res.writeHead(r.status, h);
        return res.end(r.isBinary && r.bodyBuf ? r.bodyBuf : r.body);
      }

      const roots = [
        path.join(ROOT, 'dist'),
        path.join(ROOT, 'site'),
      ];
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');

      for (const root of roots) {
        const fp = path.resolve(root, rel);
        if (!fp.startsWith(path.resolve(root) + path.sep) && fp !== path.resolve(root, 'index.html')) continue;
        if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
          const ext = path.extname(fp).toLowerCase();
          const mime = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'text/javascript; charset=utf-8',
            '.mjs': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
            '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
            '.ico': 'image/x-icon',
            '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
            '.m3u8': 'application/vnd.apple.mpegurl',
            '.ts': 'video/mp2t', '.mp4': 'video/mp4',
          }[ext] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
          return fs.createReadStream(fp).pipe(res);
        }
      }

      const idx = path.join(ROOT, 'dist', 'index.html');
      if (fs.existsSync(idx)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return fs.createReadStream(idx).pipe(res);
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + p);
    });

    server.listen(0, '127.0.0.1', () => {
      staticPort = server.address().port;
      console.log('[server] http://127.0.0.1:' + staticPort);
      resolve(staticPort);
    });
  });
}

// ---------------- 窗口（无边框定制壳 + 状态记忆） ----------------
let rememberWinBounds = true;
function winStatePath() {
  try { return path.join(app.getPath('userData'), 'ngdm-win-state.json'); }
  catch { return path.join(ROOT, 'ngdm-win-state.json'); }
}
function loadWinState() {
  try {
    const d = JSON.parse(fs.readFileSync(winStatePath(), 'utf8'));
    if (d && typeof d === 'object') {
      if (typeof d.remember === 'boolean') rememberWinBounds = d.remember;
      if (rememberWinBounds && d.width >= 960 && d.height >= 600) return d;
    }
  } catch {}
  return { width: 1360, height: 860, maximized: false };
}
function saveWinState() {
  if (!win || win.isDestroyed()) return;
  try {
    const b = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(winStatePath(), JSON.stringify({
      remember: rememberWinBounds,
      width: b.width, height: b.height, x: b.x, y: b.y,
      maximized: win.isMaximized(),
    }), 'utf8');
  } catch {}
}

function createWindow() {
  const st = loadWinState();
  const winOpts = {
    width: st.width || 1360,
    height: st.height || 860,
    minWidth: 1024,
    minHeight: 640,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#ffffff',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  };
  if (Number.isFinite(st.x) && Number.isFinite(st.y)) {
    winOpts.x = st.x;
    winOpts.y = st.y;
  }
  win = new BrowserWindow(winOpts);

  win.once('ready-to-show', () => {
    if (st.maximized) win.maximize();
    win.show();
  });
  win.on('resize', saveWinState);
  win.on('move', saveWinState);
  win.on('close', saveWinState);
  win.webContents.on('render-process-gone', (_e, d) => console.error('[render gone]', d));
  win.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) console.log('[renderer]', msg);
  });
  win.on('closed', () => { win = null; });

  return win;
}

// ---------------- libmpv 初始化与属性转发 ----------------
async function ensureMpvSession(width = 1280, height = 720) {
  if (session && session.ready && !session.ended) return session;
  session = createMpvSession({
    win,
    vendorDir: vendorDir(),
    rootDir: ROOT,
    preferBackend: mpvConfig.backend,
    workerPath: path.join(__dirname, 'mpv', 'worker.cjs'),
  });
  await session.start(width, height);

  surface = new TextureSurface({ win });
  surface.on('log', (m) => console.log(m));

  const useSurface = surface.available();
  session.setFrameSink(async (f) => {
    if (useSurface && surface) {
      await surface.push(f);
      // electron-libmpv 后端在共享纹理连续失败时自动降级 CPU 软渲，避免黑屏
      if (surface.fail >= 4 && typeof session?.enableSoftwareFallback === 'function' && !session.softwareMode) {
        session.enableSoftwareFallback();
      }
    } else {
      f.release();
    }
  });

  if (typeof session.setSoftwareSink === 'function') {
    let lastSwSent = 0;
    session.setSoftwareSink((sf) => {
      try {
        const now = Date.now();
        if (win && !win.isDestroyed() && now - lastSwSent >= 14) {
          lastSwSent = now;
          win.webContents.send('ngdm:sw-frame', {
            width: sf.width,
            height: sf.height,
            buffer: Buffer.from(sf.buffer),
          });
        }
      } catch {} finally {
        sf.release();
      }
    });
  }

  let lastTimeSent = 0;
  session.on('mpv', (evt) => {
    if (!win || win.isDestroyed()) return;
    if (evt.event === 'property-change') {
      if (evt.name === 'time-pos') {
        const now = Date.now();
        if (now - lastTimeSent < 120) return;
        lastTimeSent = now;
      }
      win.webContents.send('ngdm:mpv-event', evt);
    } else if (evt.event === 'end-file' || evt.event === 'file-loaded' || evt.event === 'playback-restart') {
      win.webContents.send('ngdm:mpv-event', evt);
    }
  });

  session.on('exit', () => {
    session = null;
    enhance = null;
    surface = null;
  });

  await applyMpvPlaybackTuning(session, mpvConfig);

  // 订阅播放状态属性，让前端进度条/时间/实时帧率与 libmpv 同步
  const observeList = ['time-pos', 'duration', 'pause', 'width', 'height', 'estimated-vf-fps', 'core-idle'];
  for (let i = 0; i < observeList.length; i++) {
    await session.command(['observe_property', i + 1, observeList[i]]).catch(() => {});
  }

  let rifeLogPath = '';
  try { rifeLogPath = path.join(app.getPath('userData'), 'ngdm-rife.log'); } catch {}
  enhance = new EnhanceController({
    bridge: session,
    resRoot: vendorDir(),
    appRoot: ROOT,
    logPath: rifeLogPath,
    log: (tag, d) => { try { console.log('[enhance]', tag, d ?? ''); } catch {} },
  });

  return session;
}


// ---------------- TMDB 首页轮播素材自动补全（无字横版背景 + 透明 Logo，带本地缓存） ----------------
const DEFAULT_TMDB_KEY = process.env.TMDB_API_KEY || 'a4d6088a217b624e184a34300ec44d3a';
let tmdbCache = null;

function tmdbCacheFile() {
  return path.join(app.getPath('userData'), 'ngdm-tmdb-hero-cache.json');
}
function loadTmdbCache() {
  if (tmdbCache) return tmdbCache;
  try { tmdbCache = JSON.parse(fs.readFileSync(tmdbCacheFile(), 'utf8')); }
  catch { tmdbCache = {}; }
  return tmdbCache;
}
function saveTmdbCache() {
  if (!tmdbCache) return;
  try { fs.writeFileSync(tmdbCacheFile(), JSON.stringify(tmdbCache, null, 2)); } catch {}
}

function httpsGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      agent: httpsAgent,
      timeout: 12000,
      headers: { 'User-Agent': 'NGDM-Desktop/1.4', Accept: 'application/json', ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(data);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

async function tmdbFetchHero(rawName, apiKey = DEFAULT_TMDB_KEY) {
  const name = String(rawName || '').trim();
  if (!name || !apiKey) return { ok: false };
  const cleanName = name
    .replace(/第[一二三四五六七八九十0-9]+[季部期篇]/g, '')
    .replace(/Season\s*\d+/gi, '')
    .replace(/[（(].*?[）)]/g, '')
    .trim() || name;

  const cache = loadTmdbCache();
  const cached = cache[cleanName];
  if (cached && Date.now() - (cached.ts || 0) < 7 * 86400 * 1000) {
    return { ok: true, ...cached };
  }

  const keyQs = `api_key=${encodeURIComponent(apiKey)}`;
  let hit = null;
  for (const mediaType of ['tv', 'movie']) {
    for (const lang of ['zh-CN', 'ja-JP']) {
      try {
        const d = await httpsGetJson(
          `https://api.themoviedb.org/3/search/${mediaType}?${keyQs}&language=${lang}&query=${encodeURIComponent(cleanName)}`
        );
        const list = d?.results || [];
        if (list.length) {
          const anime = list.find((r) => Array.isArray(r.genre_ids) && r.genre_ids.includes(16));
          hit = { mediaType, id: (anime || list[0]).id };
          break;
        }
      } catch {}
    }
    if (hit) break;
  }

  if (!hit) {
    cache[cleanName] = { pic_bg: '', pic_logo: '', ts: Date.now() };
    saveTmdbCache();
    return { ok: false };
  }

  const imgs = await httpsGetJson(
    `https://api.themoviedb.org/3/${hit.mediaType}/${hit.id}/images?${keyQs}&include_image_language=zh,ja,en,null`
  ).catch(() => ({}));

  const backdrops = imgs?.backdrops || [];
  const noLangBgs = backdrops.filter((b) => !b.iso_639_1);
  const bgPool = (noLangBgs.length ? noLangBgs : backdrops)
    .sort((a, b) => ((b.width >= 1280) - (a.width >= 1280)) || ((b.vote_average || 0) - (a.vote_average || 0)) || ((b.width || 0) - (a.width || 0)));
  const pic_bg = bgPool[0]?.file_path ? `https://image.tmdb.org/t/p/w1280${bgPool[0].file_path}` : '';

  const logos = (imgs?.logos || []).filter((l) => String(l.file_path || '').toLowerCase().endsWith('.png'));
  const langRank = { zh: 4, ja: 3, en: 2 };
  logos.sort((a, b) => ((langRank[b.iso_639_1] || 1) - (langRank[a.iso_639_1] || 1)) || ((b.vote_average || 0) - (a.vote_average || 0)) || ((b.width || 0) - (a.width || 0)));
  const pic_logo = logos[0]?.file_path ? `https://image.tmdb.org/t/p/original${logos[0].file_path}` : '';

  const result = { pic_bg, pic_logo, ts: Date.now() };
  cache[cleanName] = result;
  saveTmdbCache();
  return { ok: true, ...result };
}

// ---------------- IPC ----------------
function registerIpc() {
  ipcMain.handle('ngdm:info', async () => {
    const mpvDet = detectLibmpvBackends({ vendorDir: vendorDir(), rootDir: ROOT });
    return {
      gpu: session?.gpuInfo || null,
      php: php?.status() || { ok: false, reason: '未初始化' },
      mpvAvailable: mpvDet.available,
      mpvBackend: session?.backendName || mpvDet.preferred,
      mpvBackends: {
        electronLibmpv: mpvDet.hasElectronLibmpv,
        bridge: mpvDet.hasBridge,
        preferred: mpvDet.preferred,
        softwareMode: Boolean(session?.softwareMode),
      },
      mpvConfig: { ...mpvConfig },
      adFilterStats: { ...adFilterStats },
      proxyCacheStats: { ...proxyCacheStats },
      ffmpeg: (() => { const f = detectFfmpeg(); return { available: f.available, encoder: f.encoder }; })(),
      surface: surface?.available() || Boolean(session?.softwareMode) || (typeof require('electron').sharedTexture?.importSharedTexture === 'function'),
      surfaceDiag: surface?.diagnostics?.() || null,
      port: staticPort,
      versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
      },
    };
  });

  ipcMain.handle('ngdm:surface-diag', async () => {
    try {
      const { sharedTexture } = require('electron');
      const r = {
        sharedTextureModule: !!sharedTexture,
        importSharedTexture: typeof sharedTexture?.importSharedTexture,
        sendSharedTexture: typeof sharedTexture?.sendSharedTexture,
        setSharedTextureReceiver: typeof sharedTexture?.setSharedTextureReceiver,
        webContents: !!win?.webContents && !win.webContents.isDestroyed?.(),
        mainFrame: !!win?.webContents?.mainFrame,
        available: surface?.available() || false,
      };
      if (surface?.diagnostics) Object.assign(r, { stats: surface.diagnostics() });
      return r;
    } catch (e) {
      return { error: e.message };
    }
  });

  ipcMain.handle('ngdm:open', async (_e, { width, height } = {}) => {
    try {
      await ensureMpvSession(width || 1280, height || 720);
      const renderReady = Boolean(surface?.available() || session?.softwareMode || session?.backendName === 'electron-libmpv');
      return {
        ok: true,
        gpuInfo: session.gpuInfo,
        backend: session.backendName || 'bridge',
        softwareMode: Boolean(session.softwareMode),
        surface: renderReady,
        mode: renderReady ? 'libmpv-surface' : 'video-element',
      };
    } catch (e) {
      console.warn('[open] libmpv 不可用:', e.message);
      return { ok: false, gpuInfo: null, surface: false, mode: 'video-element', error: e.message };
    }
  });

  ipcMain.handle('ngdm:play', async (_e, { url, mode, seekTo } = {}) => {
    if (!url) return { ok: false, error: '缺少播放地址' };
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: '地址无效: ' + url };
    if (mode === 'mpv') {
      try {
        await ensureMpvSession(1280, 720);
        // 统一走本地代理，使 libmpv 也能享受 Referer/302/伪装PNG头剥离
        const u = new URL(url);
        const proxied = url.startsWith(`http://127.0.0.1:${staticPort}/`)
          ? url
          : `http://127.0.0.1:${staticPort}/proxy?url=${encodeURIComponent(url)}&ref=${encodeURIComponent(u.origin + '/')}`;
        await session.loadfile(proxied);
        await session.setProperty('pause', false).catch(() => {});
        if (Number.isFinite(seekTo) && seekTo > 1) {
          setTimeout(() => {
            session?.command(['seek', seekTo, 'absolute']).catch(() => {});
          }, 450);
        }
        return { ok: true, url: proxied, mode: 'mpv' };
      } catch (e) {
        return { ok: false, error: 'libmpv 加载失败: ' + e.message };
      }
    }
    return { ok: true, url, mode: 'hls' };
  });

  ipcMain.handle('ngdm:stop-mpv', async () => {
    if (session?.ready) {
      await session.command(['stop']).catch(() => {});
    }
    return { ok: true };
  });

  ipcMain.handle('ngdm:cmd', async (_e, { command }) => {
    if (!session) return { ok: false, error: 'libmpv 未初始化' };
    try { return { ok: true, data: await session.command(command) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:get', async (_e, { name }) => {
    if (!session) return { ok: false, error: 'libmpv 未初始化' };
    try { return { ok: true, data: await session.getProperty(name) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  // ---------------- 线路探测（HLS 体积 / 延迟 / 状态码）----------------
  // 为什么：多源聚合后用户看不到哪条线路可播、哪条是糊源。
  // 做法：异步拉 m3u8 列表 -> 解析分片 -> 抽样 HEAD 前几个分片拿体积 -> 估算总大小。
  // 全程不阻塞 UI，单线路预算 6 秒，失败的线路只标状态不抛错。
  const __probeCache = new Map();      // url -> { ts, data }
  const PROBE_TTL = 5 * 60 * 1000;

  function __absUrl(base, rel) {
    try { return new URL(rel, base).toString(); } catch { return rel; }
  }

  function __parseM3u8(text, baseUrl) {
    const lines = String(text || '').split(/\r?\n/).map((s) => s.trim());
    const segs = [];
    let dur = 0;
    let variant = null;
    let encrypted = false;
    let keyUri = '';
    let resolution = '';
    let bandwidth = 0;
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i];
      if (!L) continue;
      if (L.startsWith('#EXT-X-STREAM-INF')) {
        const bw = /BANDWIDTH=(\d+)/i.exec(L);
        if (bw) bandwidth = parseInt(bw[1], 10) || 0;
        const rs = /RESOLUTION=(\d+x\d+)/i.exec(L);
        if (rs) resolution = rs[1];
        const next = lines[i + 1];
        if (next && !next.startsWith('#')) { variant = __absUrl(baseUrl, next); }
        continue;
      }
      if (L.startsWith('#EXT-X-KEY')) {
        encrypted = /METHOD=NONE/i.test(L) ? false : true;
        const m = /URI="([^"]+)"/i.exec(L);
        if (m) keyUri = m[1];
        continue;
      }
      if (L.startsWith('#EXTINF:')) {
        const n = parseFloat(L.slice(8));
        if (Number.isFinite(n)) dur += n;
        continue;
      }
      if (L.startsWith('#')) continue;
      segs.push(__absUrl(baseUrl, L));
    }
    return { segs, dur, variant, encrypted, keyUri, resolution, bandwidth };
  }

  async function __fetchText(url, timeoutMs = 6000, referer = '') {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (referer) headers.Referer = referer;
      const r = await fetch(url, { headers, signal: ac.signal, redirect: 'follow' });
      const text = await r.text();
      return { ok: r.ok, status: r.status, text, finalUrl: r.url || url };
    } catch (e) {
      return { ok: false, status: 0, text: '', err: e.message };
    } finally { clearTimeout(to); }
  }

  async function __headSize(url, timeoutMs = 3000, referer = '') {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), timeoutMs);
    const t0 = Date.now();
    try {
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (referer) headers.Referer = referer;
      // 先试 HEAD（省流量），拿不到 Content-Length 再退 GET Range
      let r = await fetch(url, { method: 'HEAD', headers, signal: ac.signal, redirect: 'follow' });
      let len = parseInt(r.headers.get('content-length') || '0', 10) || 0;
      if (!len) {
        const r2 = await fetch(url, {
          headers: { ...headers, Range: 'bytes=0-262143' },
          signal: ac.signal, redirect: 'follow',
        });
        const cr = r2.headers.get('content-range') || '';
        const m = /\/(\d+)/.exec(cr);
        len = m ? parseInt(m[1], 10) : (parseInt(r2.headers.get('content-length') || '0', 10) || 0);
        r = r2;
      }
      return { ok: r.ok, status: r.status, bytes: len, ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, status: 0, bytes: 0, ms: Date.now() - t0, err: e.message };
    } finally { clearTimeout(to); }
  }

  async function __probeOneLine(url, opts = {}) {
    const referer = String(opts.referer || '');
    const t0 = Date.now();
    const out = { url, ok: false, status: 0, latencyMs: 0, totalBytes: 0, duration: 0, segCount: 0,
                  resolution: '', bandwidth: 0, encrypted: false, kind: '', error: '' };

    // 非 m3u8（直连 mp4）：直接 HEAD 一次
    const isM3u8 = /\.m3u8(\?|$)/i.test(url) || url.includes('type=hls');
    if (!isM3u8) {
      const h = await __headSize(url, 5000, referer);
      out.kind = 'mp4';
      out.ok = h.ok;
      out.status = h.status;
      out.latencyMs = h.ms;
      out.totalBytes = h.bytes;
      if (!h.ok) out.error = h.err || `HTTP ${h.status}`;
      return out;
    }

    // 1) 拉 master / media playlist
    let res = await __fetchText(url, 6000, referer);
    out.status = res.status;
    out.latencyMs = Date.now() - t0;
    if (!res.ok) { out.error = res.err || `HTTP ${res.status}`; return out; }

    let pl = __parseM3u8(res.text, res.finalUrl);
    // master playlist：往下追一层的 media playlist
    if (pl.variant && !pl.segs.length) {
      const res2 = await __fetchText(pl.variant, 6000, referer);
      if (!res2.ok) { out.status = res2.status; out.error = res2.err || `HTTP ${res2.status}`; return out; }
      pl = __parseM3u8(res2.text, res2.finalUrl);
    }

    out.kind = 'hls';
    out.segCount = pl.segs.length;
    out.duration = Math.round(pl.dur);
    out.resolution = pl.resolution;
    out.bandwidth = pl.bandwidth;
    out.encrypted = pl.encrypted;

    if (!pl.segs.length) { out.error = '播放列表无分片'; return out; }

    // 2) 抽样 HEAD 前 3 个 + 中间 1 个分片，估算单分片平均体积
    const picks = [];
    const push = (i) => { if (i >= 0 && i < pl.segs.length && !picks.includes(i)) picks.push(i); };
    push(0); push(1); push(2);
    push(Math.floor(pl.segs.length / 2));
    const samples = [];
    for (const i of picks) {
      const h = await __headSize(pl.segs[i], 3000, referer);
      if (h.bytes > 0) samples.push(h.bytes);
    }
    if (samples.length) {
      const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
      out.totalBytes = Math.round(avg * pl.segs.length);
      out.ok = true;
    } else {
      // HEAD 全失败：只要播放列表能拉到就算可播，体积标未知
      out.ok = true;
      out.totalBytes = 0;
    }
    out.latencyMs = Date.now() - t0;
    return out;
  }

  ipcMain.handle('ngdm:probe-lines', async (_e, { lines, referer } = {}) => {
    if (!Array.isArray(lines) || !lines.length) return { ok: true, data: [] };
    const results = await Promise.all(lines.map(async (url, idx) => {
      const u = String(url || '');
      if (!u) return { idx, ok: false, error: '空地址' };
      const hit = __probeCache.get(u);
      if (hit && Date.now() - hit.ts < PROBE_TTL) return { idx, ...hit.data, cached: true };
      try {
        const d = await __probeOneLine(u, { referer });
        __probeCache.set(u, { ts: Date.now(), data: d });
        return { idx, ...d };
      } catch (e) {
        return { idx, ok: false, error: e.message };
      }
    }));
    return { ok: true, data: results };
  });

  // ---------------- MPV 状态透出 + 帧步进 ----------------
  ipcMain.handle('ngdm:mpv-stats', async () => {
    if (!session) return { ok: false, error: 'libmpv 未初始化' };
    const names = [
      'hwdec-current', 'hwdec', 'video-format', 'video-codec', 'audio-codec',
      'width', 'height', 'fps', 'estimated-vf-fps', 'video-bitrate',
      'demuxer-cache-duration', 'cache-speed', 'file-format',
      'container-fps', 'drop-frame-count', 'vo-drop-frame-count',
    ];
    const out = {};
    for (const n of names) {
      try { out[n] = await session.getProperty(n); } catch { out[n] = null; }
    }
    // 归一化：hwdec-current 为空说明软解
    const hw = String(out['hwdec-current'] || '');
    out._decoder = (!hw || hw === 'no' || hw === 'null') ? '软解' : `硬解(${hw})`;
    return { ok: true, data: out };
  });

  ipcMain.handle('ngdm:frame-step', async (_e, { dir } = {}) => {
    if (!session) return { ok: false, error: 'libmpv 未初始化' };
    try {
      // 帧步进必须先暂停，否则命令无效
      try { await session.command(['set_property', 'pause', 'yes']); } catch {}
      const cmd = dir === -1 ? 'frame-back-step' : 'frame-step';
      await session.command([cmd]);
      const t = await session.getProperty('time-pos').catch(() => null);
      return { ok: true, data: { time: t } };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('ngdm:resize', async (_e, { width, height }) => {
    session?.resize(width, height);
    return { ok: true };
  });

  ipcMain.handle('ngdm:superres', async (_e, { mode, computeShader }) => {
    if (!enhance) return { ok: false, error: '请先切换到 libmpv 增强引擎' };
    try { return { ok: true, data: await enhance.applySuperResolution(mode, { computeShader }) }; }
    catch (e) { return { ok: false, error: e.message, code: e.code }; }
  });

  ipcMain.handle('ngdm:mpv-cache-mode', async (_e, { lowMemory } = {}) => {
    mpvConfig.lowMemory = !!lowMemory;
    await applyMpvCachePolicy(session, mpvConfig);
    return { ok: true, lowMemory: mpvConfig.lowMemory, config: { ...mpvConfig } };
  });

  ipcMain.handle('ngdm:mpv-config', async (_e, cfg = {}) => {
    const prevBackend = mpvConfig.backend;
    if (typeof cfg.lowMemory === 'boolean') mpvConfig.lowMemory = cfg.lowMemory;
    if (typeof cfg.diskCache === 'boolean') mpvConfig.diskCache = cfg.diskCache;
    if (typeof cfg.m3u8AdFilter === 'boolean') mpvConfig.m3u8AdFilter = cfg.m3u8AdFilter;
    if (typeof cfg.hwdec === 'string' && ['auto-safe', 'd3d11va', 'd3d11va-copy', 'auto-copy', 'no'].includes(cfg.hwdec)) {
      mpvConfig.hwdec = cfg.hwdec;
    }
    if (typeof cfg.backend === 'string' && ['auto', 'electron-libmpv', 'bridge'].includes(cfg.backend)) {
      mpvConfig.backend = cfg.backend;
    }
    if (session?.ready) {
      await applyMpvPlaybackTuning(session, mpvConfig);
    }
    return { ok: true, config: { ...mpvConfig }, backendChanged: prevBackend !== mpvConfig.backend };
  });

  ipcMain.handle('ngdm:sniff', async (_e, { url, referer, userAgent, timeoutMs } = {}) => {
    if (!url) return { ok: false, error: '缺少页面地址' };
    return sniffMediaUrl(url, { referer, userAgent, timeoutMs });
  });

  ipcMain.handle('ngdm:rules-list', () => ({ ok: true, list: loadRules(app.getPath('userData')) }));
  ipcMain.handle('ngdm:rules-save', (_e, { rule } = {}) => {
    try { return { ok: true, list: saveRule(app.getPath('userData'), rule) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('ngdm:rules-delete', (_e, { name } = {}) => ({
    ok: true, list: deleteRule(app.getPath('userData'), name),
  }));

  ipcMain.handle('ngdm:danmaku-fetch', async (_e, { title, epName, epIndex, episodeId } = {}) => {
    try {
      let targetId = episodeId;
      let picked = null;
      if (!targetId) {
        const s = await searchDandanEpisodes(title, epName, epIndex);
        if (!s.ok) return s;
        targetId = s.picked.episodeId;
        picked = s.picked;
      }
      const list = await fetchDandanComments(targetId);
      return { ok: true, episodeId: targetId, picked, count: list.length, list };
    } catch (e) { return { ok: false, error: e.message, list: [] }; }
  });

  ipcMain.handle('ngdm:danmaku-import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '导入本地弹幕文件',
      filters: [{ name: '弹幕文件', extensions: ['xml', 'ass'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    try {
      const list = parseLocalDanmakuFile(r.filePaths[0]);
      return { ok: true, file: path.basename(r.filePaths[0]), count: list.length, list };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:sub-import', async () => {
    if (!session?.ready) return { ok: false, error: '外挂字幕导入需切换到 libmpv 内核' };
    const r = await dialog.showOpenDialog(win, {
      title: '加载本地外挂字幕',
      filters: [{ name: '字幕文件', extensions: ['ass', 'srt', 'vtt', 'ssa'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    try {
      await session.command(['sub-add', r.filePaths[0], 'select']);
      return { ok: true, file: path.basename(r.filePaths[0]) };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:bgm-calendar', async () => {
    try { return await getBangumiCalendar(); } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:trace-moe', async (_e, { imageData } = {}) => {
    try { return await searchTraceMoe(imageData); } catch (e) { return { ok: false, error: e.message }; }
  });

  // ---- Kazumi XPath 规则引擎 + 远程订阅 ----
  ipcMain.handle('ngdm:rules-import-url', async (_e, { url } = {}) => {
    if (!url) return { ok: false, error: '缺少规则仓库 URL' };
    try { return await importRulesFromUrl(app.getPath('userData'), url); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:rule-search', async (_e, { ruleName, keyword } = {}) => {
    const rules = loadRules(app.getPath('userData'));
    const targets = ruleName ? rules.filter((r) => r.name === ruleName) : rules.slice(0, 5);
    if (!targets.length) return { ok: false, error: '未导入任何 Kazumi 规则', items: [] };
    const settled = await Promise.all(targets.map((r) => ruleSearch(r, keyword)));
    const items = [];
    const errors = [];
    for (const r of settled) {
      if (r.ok && r.items.length) items.push(...r.items);
      else if (r.error) errors.push(`${r.ruleName}: ${r.error}`);
    }
    return { ok: true, items, errors };
  });

  ipcMain.handle('ngdm:rule-chapters', async (_e, { ruleName, url } = {}) => {
    const rule = loadRules(app.getPath('userData')).find((r) => r.name === ruleName);
    if (!rule) return { ok: false, error: '找不到规则: ' + ruleName, lines: [] };
    return ruleChapters(rule, url);
  });

  ipcMain.handle('ngdm:rule-play', async (_e, { spec } = {}) => {
    return resolveKazumiPlay(app.getPath('userData'), spec);
  });

  // ---- DLNA 无线投屏到电视 ----
  ipcMain.handle('ngdm:dlna-discover', async () => {
    try {
      const devices = await discoverDlnaDevices(3500);
      return { ok: true, devices, lanIp: getLanIp() };
    } catch (e) { return { ok: false, error: e.message, devices: [] }; }
  });

  ipcMain.handle('ngdm:dlna-cast', async (_e, { device, url, title, referer } = {}) => {
    try {
      if (!url) throw new Error('缺少播放地址');
      const { ip, port } = await ensureLanProxyServer();
      let castUrl = url;
      if (url.startsWith(`http://127.0.0.1:${staticPort}/offline/`)) {
        castUrl = url.replace(`http://127.0.0.1:${staticPort}`, `http://${ip}:${port}`);
      } else if (url.startsWith('/offline/')) {
        castUrl = `http://${ip}:${port}${url}`;
      } else if (/^https?:\/\//i.test(url)) {
        const ref = referer || (new URL(url).origin + '/');
        castUrl = `http://${ip}:${port}/proxy?url=${encodeURIComponent(url)}&ref=${encodeURIComponent(ref)}`;
      }
      return await castToDlnaDevice(device, castUrl, title || 'NGDM 投屏');
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:dlna-stop', async (_e, { device } = {}) => {
    try { return await stopDlnaDevice(device); } catch (e) { return { ok: false, error: e.message }; }
  });

  // ---- 一键调用外部播放器（PotPlayer / MPV / VLC）----
  ipcMain.handle('ngdm:ext-players-detect', () => ({
    ok: true,
    players: detectExternalPlayers(vendorDir()),
  }));

  ipcMain.handle('ngdm:ext-player-pick', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择外部播放器可执行文件',
      filters: [{ name: '可执行文件', extensions: ['exe', 'app', 'bin'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  });

  ipcMain.handle('ngdm:ext-player-launch', async (_e, { player, customPath, url, title, referer } = {}) => {
    try {
      if (!url) throw new Error('缺少播放地址');
      let playUrl = url;
      if (url.startsWith('/offline/')) {
        playUrl = `http://127.0.0.1:${staticPort}${url}`;
      } else if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${staticPort}/`)) {
        const ref = referer || (new URL(url).origin + '/');
        playUrl = `http://127.0.0.1:${staticPort}/proxy?url=${encodeURIComponent(url)}&ref=${encodeURIComponent(ref)}`;
      }
      return launchExternalPlayer({ player, customPath, url: playUrl, title, vendorDir: vendorDir() });
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ---- 离线缓存下载器（多线路兜底 + 同步缓存弹幕）----
  ipcMain.handle('ngdm:dl-start', (_e, opts = {}) => {
    if (!downloader) return { ok: false, error: '下载器未初始化' };
    return downloader.start(opts);
  });
  ipcMain.handle('ngdm:dl-list', () => ({
    ok: true,
    list: downloader ? downloader.list() : [],
  }));
  ipcMain.handle('ngdm:dl-cancel', (_e, { id } = {}) => downloader ? downloader.cancel(id) : { ok: false });
  ipcMain.handle('ngdm:dl-delete', (_e, { id } = {}) => downloader ? downloader.remove(id) : { ok: false, list: [] });
  ipcMain.handle('ngdm:dl-danmaku', (_e, { id } = {}) => {
    if (!downloader || !id) return { ok: false, list: [] };
    try {
      const f = path.join(downloader.getTaskDir(id), 'danmaku.json');
      if (!fs.existsSync(f)) return { ok: false, list: [] };
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      return { ok: true, picked: d.picked || null, list: Array.isArray(d.list) ? d.list : [] };
    } catch { return { ok: false, list: [] }; }
  });

  ipcMain.handle('ngdm:memc', async (_e, { enable, opts }) => {
    if (!enhance) return { ok: false, error: '请先切换到 libmpv 增强引擎' };
    try {
      if (enable) return { ok: true, data: await enhance.enableInterpolation(opts || {}) };
      await enhance.disableInterpolation();
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:reset', async () => {
    if (!enhance) return { ok: false };
    await enhance.resetAll();
    return { ok: true };
  });

  ipcMain.handle('ngdm:close', async () => {
    try { await session?.close(); } catch {}
    session = null; enhance = null; surface = null;
    return { ok: true };
  });

  // 主进程接口内存 LRU 缓存 + 并发请求去重
  const apiCache = new Map();
  const apiInflight = new Map();
  const API_CACHE_MAX = 120;
  const API_CACHE_TTL = { list: 180_000, detail: 300_000, types: 600_000 };

  ipcMain.handle('ngdm:api', async (_e, { action, params }) => {
    if (!php?.available) return { ok: false, error: 'PHP 后端未就绪' };
    const cleanEntries = Object.entries(params || {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    const qs = new URLSearchParams([['action', String(action || '')], ...cleanEntries]).toString();
    const isSearchReq = action === 'list' && Boolean(params && String(params.wd || '').trim());
    const ttl = isSearchReq ? 0 : (API_CACHE_TTL[action] || 0);
    const now = Date.now();

    if (ttl > 0 && apiCache.has(qs)) {
      const hit = apiCache.get(qs);
      if (now - hit.ts < ttl) {
        apiCache.delete(qs);
        apiCache.set(qs, hit);
        return hit.res;
      }
      apiCache.delete(qs);
    }
    if (ttl > 0 && apiInflight.has(qs)) return apiInflight.get(qs);

    const work = (async () => {
      const r = await php.request(qs);
      let json = null;
      try { json = JSON.parse(r.body); } catch {}
      const out = { ok: r.status === 200 && !!json, status: r.status, data: json, raw: json ? undefined : r.body.slice(0, 500) };
      const hasListItems = action !== 'list' || (Array.isArray(out.data?.list) && out.data.list.length > 0);
      if (ttl > 0 && out.ok && out.data && out.data.ok !== false && hasListItems) {
        if (apiCache.size >= API_CACHE_MAX) {
          const oldest = apiCache.keys().next().value;
          if (oldest !== undefined) apiCache.delete(oldest);
        }
        apiCache.set(qs, { ts: Date.now(), res: out });
      }
      return out;
    })();

    if (ttl > 0) {
      apiInflight.set(qs, work);
      try { return await work; }
      finally { apiInflight.delete(qs); }
    }
    return work;
  });

  ipcMain.handle('ngdm:win-min', () => { win?.minimize(); return true; });
  ipcMain.handle('ngdm:win-max', () => {
    if (!win) return false;
    win.isMaximized() ? win.unmaximize() : win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('ngdm:win-close', () => { win?.close(); return true; });
  ipcMain.handle('ngdm:win-pin', (_e, { flag } = {}) => {
    if (!win) return false;
    const next = typeof flag === 'boolean' ? flag : !win.isAlwaysOnTop();
    win.setAlwaysOnTop(next);
    return next;
  });
  // ---------------- OXFUN Hero 素材（三层：背景/立绘/标题艺术字）----------------
  // 来源：OXFUN 私有 API（DoH 引导 + RSA-OAEP + AES-256-GCM）
  // 覆盖：仅 5 个 banner 有完整三层素材，其余回退原封面
  let oxfunHero = null;
  function getOxfunHero() {
    if (!oxfunHero) {
      try {
        const { OxfunHero } = require("./oxfun-hero.cjs");
        oxfunHero = new OxfunHero({
          cacheFile: path.join(app.getPath("userData"), "ngdm-oxfun-hero-cache.json"),
          enabled: process.env.NGDM_OXFUN_HERO !== "0",
        });
      } catch (e) {
        console.log("[oxfun] 模块加载失败:", e.message);
        oxfunHero = { resolveHero: async () => ({ ok: false, reason: "unavailable" }), listAll: async () => ({ ok: false }) };
      }
    }
    return oxfunHero;
  }

  ipcMain.handle("ngdm:oxfun-hero", async (_e, { name } = {}) => {
    try { return await getOxfunHero().resolveHero(name); }
    catch (e) { return { ok: false, reason: e.message }; }
  });

  ipcMain.handle("ngdm:oxfun-hero-list", async () => {
    try { return await getOxfunHero().listAll(); }
    catch (e) { return { ok: false, reason: e.message }; }
  });

  // TMDB 作为二级回退（API 不可达时自动跳过）
  ipcMain.handle('ngdm:tmdb-hero', async (_e, { name } = {}) => {
    try { return await tmdbFetchHero(name); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  // ---------------- BT 种子（animes.garden + TorrServer）----------------
  ipcMain.handle('ngdm:bt-env', () => (torrent ? torrent.status() : { ok: false, error: '种子服务未初始化' }));

  ipcMain.handle('ngdm:bt-search', async (_e, opts = {}) => {
    if (!torrent) return { ok: false, error: '种子服务未初始化' };
    try { return await torrent.search(opts); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:bt-add', async (_e, { magnet } = {}) => {
    if (!torrent) return { ok: false, error: '种子服务未初始化' };
    try { return await torrent.add(magnet); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:bt-status', async (_e, { hash } = {}) => {
    if (!torrent) return { ok: false, error: '种子服务未初始化' };
    try { return await torrent.statusOf(hash); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:bt-drop', async (_e, { hash } = {}) => {
    if (!torrent) return { ok: false, error: '种子服务未初始化' };
    try { return await torrent.drop(hash); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('ngdm:win-remember', (_e, { flag } = {}) => {
    rememberWinBounds = !!flag;
    saveWinState();
    return rememberWinBounds;
  });

  ipcMain.on('ngdm:frame-released', (_e, id) => session?.releaseFrame(id));
}

// ---------------- 生命周期 ----------------
app.commandLine.appendSwitch('enable-features', 'SharedTexture');

app.whenReady().then(async () => {
  prepareRuntimeEnv();

  php = new PhpBackend({ root: ROOT, phpDir: path.join(vendorDir(), 'php'), siteDir: path.join(ROOT, 'site') });
  const st = php.status();
  console.log('[php]', st.ok ? '就绪' : '不可用: ' + st.reason);

  // BT 种子在线播放：TorrServer 按需拉起，退出时关闭
  torrent = new TorrentService({
    vendorDir: vendorDir(),
    userDataDir: app.getPath('userData'),
  });

  downloader = new OfflineDownloader({
    userDataDir: app.getPath('userData'),
    resolveUrlFn: async (rawUrl) => {
      if (String(rawUrl).startsWith('kazumi|')) {
        const r = await resolveKazumiPlay(app.getPath('userData'), rawUrl);
        return r?.ok ? r.url : '';
      }
      if (!php?.available) return '';
      const qs = new URLSearchParams({ action: 'resolve', url: rawUrl }).toString();
      const r = await php.request(qs);
      try {
        const j = JSON.parse(r.body);
        return j?.url || j?.realUrl || j?.data?.url || '';
      } catch { return ''; }
    },
    onUpdate: (task) => {
      try { if (win && !win.isDestroyed()) win.webContents.send('ngdm:dl-progress', task); } catch {}
    },
  });

  await startServer();
  registerIpc();
  createWindow();
  win.loadURL(`http://127.0.0.1:${staticPort}/`);
});

app.on('window-all-closed', async () => {
  try { lanProxyServer?.close(); } catch {}
  closeAllSniffers();
  cleanMpvCacheDir();
  killActiveTranscode();
  try { torrent?.stop(); } catch {}
  try { await session?.close(); } catch {}
  app.quit();
});

app.on('before-quit', () => {
  try { lanProxyServer?.close(); } catch {}
  closeAllSniffers();
  cleanMpvCacheDir();
  killActiveTranscode();
  try { torrent?.stop(); } catch {}
  try { session?.close(); } catch {}
});