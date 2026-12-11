// test/worker-sim.cjs —— 不用 Electron，模拟 worker + session 的完整协议
// 关键：bridge 的响应是异步事件，必须在 await 的同时持续 poll
const path = require('node:path');
const fs = require('node:fs');
const koffi = require('koffi');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const FI = path.join(VENDOR, 'frame-interpolation', 'windows-x64');
const electronDist = path.join(ROOT, 'node_modules', 'electron', 'dist');

// 自动定位 ANGLE 库（libEGL.dll / libGLESv2.dll）
// 搜索顺序：本项目 electron dist → 系统其它 electron 安装 → OXFUN 安装目录
function findAngleDir() {
  const candidates = [];
  // 1. 本项目的 electron
  candidates.push(electronDist);
  // 2. 常见 electron 安装位置
  const lad = process.env.LOCALAPPDATA || "";
  const ad = process.env.APPDATA || "";
  if (lad) {
    candidates.push(path.join(lad, "Programs", "ngdm"));
    candidates.push(path.join(lad, "electron", "dist"));
  }
  if (ad) candidates.push(path.join(ad, "npm", "node_modules", "electron", "dist"));
  // 3. OXFUN（bridge.dll 原始来源）
  for (const d of ["D:", "C:", "E:"]) {
    candidates.push(path.join(d + "\\\\", "ofogun", "resources", "libmpv", "windows-x64"));
    candidates.push(path.join(d + "\\\\", "ofogun"));
    candidates.push(path.join(d + "\\\\", "OXFUN"));
  }
  // 4. 环境变量显式指定
  if (process.env.ANGLE_DIR) candidates.unshift(process.env.ANGLE_DIR);
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(path.join(c, "libEGL.dll"))) return c;
    } catch {}
  }
  return null;
}

const angleDir = findAngleDir();
if (angleDir) {
  process.env.OXFUN_LIBMPV_ANGLE_DIR = angleDir;
  console.log("  [环境] ANGLE:", angleDir);
} else {
  console.log("  [环境] 未找到 libEGL.dll —— bridge_open 将失败");
  console.log("         设置 ANGLE_DIR 环境变量指向含 libEGL.dll 的目录");
}
process.env.VSSCRIPT_PATH = path.join(FI, 'VSScript.dll');
process.env.PYTHONNOUSERSITE = '1';
process.env.PYTHONDONTWRITEBYTECODE = '1';
delete process.env.PYTHONHOME;
delete process.env.PYTHONPATH;
process.env.PATH = [FI, path.join(FI, 'Lib', 'site-packages'), path.join(FI, 'vs-plugins', 'vsort'), process.env.PATH].join(path.delimiter);

const lib = koffi.load(path.join(VENDOR, 'libmpv', 'windows-x64', 'bridge.dll'));
const f = {
  open: lib.func('int bridge_open(const char *, int, int)'),
  err: lib.func('const char *bridge_error(void)'),
  load: lib.func('int bridge_load(const char *)'),
  cmd: lib.func('int bridge_command_json(const char *, uint32_t)'),
  poll: lib.func('int bridge_poll_event(char *, int)'),
  next: lib.func('int bridge_next_frame(uint8_t *, int)'),
  release: lib.func('void bridge_release(uint64_t)'),
  resize: lib.func('int bridge_resize(int,int)'),
  gpu: lib.func('int bridge_get_gpu_info_json(char *, int)'),
  close: lib.func('void bridge_close(void)'),
};

let rid = 1;
const pending = new Map();
const results = [];
const eventLog = [];

let totalFrames = 0;

// 核心：单次 tick，处理事件 + 消费帧
function tick() {
  const eb = Buffer.alloc(65536);
  const pk = Buffer.alloc(48);

  for (let i = 0; i < 128; i++) {
    const n = f.poll(eb, eb.length);
    if (n <= 0) break;
    let e;
    try { e = JSON.parse(eb.subarray(0, n).toString()); } catch { continue; }
    if (e.request_id !== undefined) {
      const p = pending.get(e.request_id);
      if (p) {
        clearTimeout(p.t);
        pending.delete(e.request_id);
        e.error === 'success' ? p.resolve(e.data) : p.reject(new Error(e.error));
      }
    } else if (e.event) {
      eventLog.push(e);
      if (eventLog.length > 200) eventLog.shift();
    }
  }

  for (let i = 0; i < 8; i++) {
    if (f.next(pk, pk.length) !== 1) break;
    const id = pk.readBigUInt64LE(0);
    totalFrames++;
    f.release(id);
  }
}

// 一边等 Promise 一边保持 pump
function send(arr, timeout = 8000) {
  const id = rid++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      pending.delete(id);
      reject(new Error('timeout ' + JSON.stringify(arr).slice(0, 60)));
    }, timeout);
    pending.set(id, { resolve, reject, t });

    if (f.cmd(JSON.stringify(arr), id) !== 0) {
      clearTimeout(t);
      pending.delete(id);
      return reject(new Error('cmd dispatch failed'));
    }
    // 保持 pump 直到有结果
    const iv = setInterval(() => {
      tick();
      if (!pending.has(id)) clearInterval(iv);
    }, 8);
    setTimeout(() => clearInterval(iv), timeout + 100);
  });
}

async function pump(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    tick();
    await new Promise(r => setTimeout(r, 8));
  }
}

async function get(name, t) {
  try { return await send(['get_property', name], t || 4000); }
  catch { return undefined; }
}

const M3U8 = 'file:///' + path.join(ROOT, 'poc', 'media', 'index.m3u8').replaceAll('\\', '/');

function check(label, cond, detail = '') {
  const ok = !!cond;
  results.push({ label, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
  return ok;
}

// ---- 测试前置：确保有可用的 HLS 测试媒体 ----
const MEDIA_DIR = path.join(ROOT, 'poc', 'media');
const M3U8_FILE = path.join(MEDIA_DIR, 'index.m3u8');

function ensureTestMedia() {
  const ok = fs.existsSync(M3U8_FILE)
    && fs.readdirSync(MEDIA_DIR).some(f => f.endsWith('.ts'));
  if (ok) {
    // 检查时长够不够（插帧预热需要 >= 15 秒）
    try {
      const txt = fs.readFileSync(M3U8_FILE, 'utf8');
      const total = [...txt.matchAll(/#EXTINF:([\d.]+)/g)]
        .reduce((a, m) => a + Number(m[1]), 0);
      if (total >= 15) return;
      console.log(`  [准备] 测试媒体仅 ${total.toFixed(1)}s，重新生成 20s...`);
    } catch {}
  } else {
    console.log('  [准备] 测试媒体缺失，正在生成...');
  }

  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  for (const f of fs.readdirSync(MEDIA_DIR)) {
    if (f.endsWith('.ts') || f === 'index.m3u8' || f === '_src20.mp4') {
      try { fs.unlinkSync(path.join(MEDIA_DIR, f)); } catch {}
    }
  }

  const { execFileSync } = require('node:child_process');
  const src = path.join(MEDIA_DIR, '_src20.mp4');
  try {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=20',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30',
      '-pix_fmt', 'yuv420p', src,
    ], { stdio: 'pipe' });
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', src,
      '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(MEDIA_DIR, 'seg%d.ts'),
      M3U8_FILE,
    ], { stdio: 'pipe' });
    try { fs.unlinkSync(src); } catch {}
    console.log('  [准备] 测试媒体已生成（20s / 1280x720 / 24fps）');
  } catch (e) {
    console.log('  [准备] ffmpeg 不可用，跳过生成：', e.message.split('\n')[0]);
    console.log('         插帧测试将失败（estimated-vf-fps 读不到）');
  }
}

ensureTestMedia();
(async () => {
  console.log('='.repeat(64));
  console.log('NGDM · worker 协议全链路测试（不依赖 Electron）');
  console.log('='.repeat(64));

  // ---------- 1 ----------
  console.log('\n[1] bridge_open');
  const rc = f.open(path.join(VENDOR, 'libmpv', 'windows-x64', 'libmpv-2.dll'), 1280, 720);
  check('bridge_open', rc === 0, rc !== 0 ? f.err() : '');
  if (rc !== 0) process.exit(1);

  // ---------- 2 ----------
  console.log('\n[2] GPU 能力');
  const gb = Buffer.alloc(8192);
  const gn = f.gpu(gb, gb.length);
  const gpuInfo = gn > 0 ? JSON.parse(gb.subarray(0, gn).toString()) : null;
  check('gpu_info', !!gpuInfo, gpuInfo?.description || '');
  check('deviceId 是整数', Number.isInteger(gpuInfo?.deviceId), String(gpuInfo?.deviceId));
  check('budgetBytes 可读', Number.isFinite(gpuInfo?.budgetBytes),
        gpuInfo ? (gpuInfo.budgetBytes / 1024 ** 3).toFixed(2) + ' GB' : '');

  // ---------- 3 ----------
  console.log('\n[3] 命令 / 属性 Promise 化');
  // 注意：bridge.dll 把 vo 硬绑成 libmpv（共享纹理专用），不要改 vo
  for (const [k, v] of [['hwdec', 'auto-safe'], ['keep-open', 'yes'], ['idle', 'yes']]) {
    await send(['set_property', k, v]);
  }
  const ver = await get('mpv-version');
  check('mpv-version', typeof ver === 'string' && ver.includes('mpv'), ver || '');
  const voList = await get('vo');
  check('vo 是 libmpv（共享纹理专用）', JSON.stringify(voList).includes('libmpv'),
        JSON.stringify(voList).slice(0, 60));

  // ---------- 4 ----------
  console.log('\n[4] 加载 + 起播');
  await send(['loadfile', M3U8], 20000);
  await pump(3000);
  const vp = await get('video-params');
  check('video-params', !!vp && !!vp.w, vp ? `${vp.w}x${vp.h} ${vp.pixelformat}` : '');
  check('container-fps = 24', Number(await get('container-fps')) === 24);
  // bridge_next_frame 只在渲染帧就绪时出帧；无窗口消费时可能为 0，不作为失败条件
  console.log(`  · 解码帧计数 ${totalFrames}（无窗口时不保证出帧）`);
  check('当前 vo 已初始化媒体', (await get('current-vo')) === 'libmpv', String(await get('current-vo')));

  // ---------- 5 ----------
  console.log('\n[5] 超分：快照 → 应用 → 回读 → 回滚');
  const before = {
    shaders: await get('glsl-shaders'),
    scale: await get('scale'),
    dscale: await get('dscale'),
  };
  check('快照', true, `scale=${before.scale} dscale=${before.dscale}`);

  const shaderPath = path.join(VENDOR, 'shaders', 'oxfun-quality.glsl').replaceAll('\\', '/');
  await send(['change-list', 'glsl-shaders', 'clr', '']);
  await send(['set_property', 'scale', 'ewa_lanczossharp']);
  await send(['set_property', 'dscale', 'mitchell']);
  await send(['change-list', 'glsl-shaders', 'append', shaderPath]);
  await pump(1500);

  check('glsl-shaders 含 quality', String(await get('glsl-shaders')).includes('oxfun-quality'));
  check('scale = ewa_lanczossharp', (await get('scale')) === 'ewa_lanczossharp');

  await send(['change-list', 'glsl-shaders', 'clr', '']);
  await send(['set_property', 'scale', before.scale || 'bilinear']);
  await send(['set_property', 'dscale', before.dscale || 'bilinear']);
  await pump(600);
  const restored = await get('glsl-shaders');
  check('回滚后 shader 清空', !restored || String(restored) === '');

  // ---------- 6 ----------
  console.log('\n[6] 插帧：mount → 帧率翻倍 → 卸载');
  const logPath = path.join(ROOT, 'poc', 'out', 'sim-vpy.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try { fs.unlinkSync(logPath); } catch {}

  const settings = {
    schemaVersion: 1,
    runtimeRoot: FI.replaceAll('\\', '/'),
    deviceId: gpuInfo.deviceId,
    fpsNum: 24, fpsDen: 1,
    color: { matrix: 1, transfer: 1, primaries: 1, range: 1 },
    numStreams: 1, vsThreads: 4,
    logPath: logPath.replaceAll('\\', '/'),
  };
  const enc = (s) => `%${Buffer.byteLength(s, 'utf8')}%${s}`;
  const vpy = path.join(FI, 'ngdm-rife.vpy').replaceAll('\\', '/');
  const vfArg = `@ngdm:vapoursynth=file=${enc(vpy)}:buffered-frames=8:concurrent-frames=4:user-data=${enc(JSON.stringify(settings))}`;

  await send(['set_property', 'hr-seek-framedrop', 'no']);
  await send(['vf', 'add', vfArg], 40000);
  await pump(5000);
  await send(['set_property', 'pause', 'no']);
  await pump(3000);

  const vfList = await get('vf');
  check('vf 挂载', Array.isArray(vfList) && vfList.some(x => x.label === 'ngdm'),
        JSON.stringify(vfList || []).slice(0, 90));

  let est = null;
  for (let i = 0; i < 24; i++) {
    await pump(500);
    est = await get('estimated-vf-fps', 2000);
    if (typeof est === 'number' && Math.abs(est - 48) < 0.6) break;
  }
  check('estimated-vf-fps = 48', typeof est === 'number' && Math.abs(est - 48) < 0.6, String(est));

  try {
    const vlog = fs.readFileSync(logPath, 'utf8');
    check('vpy CONFIGURED + SET_OUTPUT_OK',
          vlog.includes('CONFIGURED') && vlog.includes('SET_OUTPUT_OK'),
          vlog.replace(/\n/g, ' | ').slice(0, 90));
  } catch (e) {
    check('vpy 日志', false, e.message);
  }

  await send(['vf', 'remove', '@ngdm'], 15000);
  await pump(1200);
  const after2 = await get('vf');
  check('vf 卸载', !after2 || !Array.isArray(after2) || !after2.some(x => x.label === 'ngdm'));

  // ---------- 7 ----------
  console.log('\n[7] resize');
  const r1 = f.resize(1920, 1080);
  await pump(500);
  const r2 = f.resize(1280, 720);
  await pump(500);
  check('resize 双向', r1 === 0 && r2 === 0);

  // ---------- 8 ----------
  console.log('\n[8] 关闭');
  f.close();
  check('bridge_close', true);

  // ---------- 汇总 ----------
  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(64));
  console.log(`结果：${pass} 通过 / ${fail} 失败 / 共 ${results.length}`);
  if (fail) {
    console.log('\n失败项：');
    for (const r of results.filter(x => !x.ok)) console.log('  ✗', r.label, r.detail);
  }
  console.log(`累计消费 ${totalFrames} 帧，捕获 ${eventLog.length} 个事件`);
  process.exit(fail ? 1 : 0);
})();
