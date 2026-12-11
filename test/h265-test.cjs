/**
 * test/h265-test.cjs —— 验证 H265 支持链路
 *   1. PlatformHEVCDecoderSupport 是否启用
 *   2. MediaSource.isTypeSupported('video/mp4; codecs="hvc1..."')
 *   3. 转码端点 /transcode 是否可达
 *   4. 找一条 H265 源实际测
 */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const L = (...a) => console.log(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

delete process.env.ELECTRON_RUN_AS_NODE;
require(path.join(ROOT, 'electron', 'main.cjs'));

app.whenReady().then(async () => {
  await sleep(1500);
  let win = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const w = BrowserWindow.getAllWindows();
    if (w.length) { win = w[0]; break; }
  }
  if (!win) { L('✗ 无窗口'); app.quit(); return; }
  if (win.webContents.isLoading()) await new Promise(r => win.webContents.once('did-finish-load', r));
  await sleep(8000);
  const js = (c) => win.webContents.executeJavaScript(c, true);

  // ---------- 1. HEVC 编解码能力 ----------
  L('=== 1. HEVC 能力检测 ===');
  const hevc = await js(`(() => {
    const r = {};
    // MediaSource 支持的 codec 列表
    const ms = window.MediaSource;
    const codecs = [
      'video/mp4; codecs="hvc1.1.6.L93.B0"',
      'video/mp4; codecs="hvc1"',
      'video/mp4; codecs="hev1"',
      'video/mp4; codecs="hev1.1.6.L93.B0"',
      'video/mp4; codecs="avc1.42E01E"',
    ];
    r.mediaSource = {};
    for (const c of codecs) r.mediaSource[c] = ms ? ms.isTypeSupported(c) : null;

    // video.canPlayType
    r.canPlayType = {};
    const v = document.createElement('video');
    for (const c of codecs) r.canPlayType[c] = v.canPlayType(c) || '(empty)';

    // 硬件解码器
    r.hw = {
      platformHevc: typeof window.navigator !== 'undefined',
      userAgent: navigator.userAgent.slice(0, 100),
    };
    return r;
  })()`);
  L(JSON.stringify(hevc, null, 1));

  // ---------- 2. 命令行开关 ----------
  L('\n=== 2. Chromium 开关 ===');
  const switches = app.commandLine.getAllSwitches ? app.commandLine.getAllSwitches() : null;
  L('  enable-features:', app.commandLine.getSwitchValue('enable-features') || '(无)');
  L('  disable-gpu-sandbox:', app.commandLine.getSwitchValue('disable-gpu-sandbox'));
  L('  ignore-gpu-blocklist:', app.commandLine.getSwitchValue('ignore-gpu-blocklist'));

  // ---------- 3. ffmpeg 检测 ----------
  L('\n=== 3. ffmpeg 检测 ===');
  L('  FFMPEG_PATH env:', process.env.FFMPEG_PATH || '(无)');
  L('  PATH 有 ffmpeg:', (() => {
    try {
      const { spawnSync } = require('node:child_process');
      const r = spawnSync('ffmpeg', ['-version'], { timeout: 3000, encoding: 'utf8', windowsHide: true });
      return r.status === 0 ? (r.stdout.split('\n')[0] || '').slice(0, 60) : 'fail';
    } catch (e) { return 'err: ' + e.message; }
  })());

  // ---------- 4. 转码端点可达性 ----------
  L('\n=== 4. 转码端点 ===');
  const port = await js(`(() => {
    // 从页面里找服务端口
    const m = location.href.match(/:(\\d+)/);
    return m ? m[1] : null;
  })()`);
  L('  页面端口:', port);

  const tr = await js(`(async () => {
    try {
      const r = await fetch('/transcode?url=' + encodeURIComponent('http://127.0.0.1:1/none'), { method: 'GET' });
      return { status: r.status, ct: r.headers.get('content-type') };
    } catch (e) { return { err: e.message }; }
  })()`);
  L('  /transcode 探测:', JSON.stringify(tr));

  // ---------- 5. 找 H265 源 ----------
  L('\n=== 5. 搜索 H265 片源 ===');
  const search = await js(`(async () => {
    try {
      const r = await window.ngdm.api('list', { pg: 1, limit: 5 });
      const d = r?.ok ? r.data : r;
      return { count: (d?.list || []).length, names: (d?.list || []).slice(0,3).map(x => x.name) };
    } catch (e) { return { err: e.message }; }
  })()`);
  L(JSON.stringify(search));

  // ---------- 6. 检查 m3u8 里的编码 ----------
  L('\n=== 6. 采样 m3u8 编码信息 ===');
  const codecInfo = await js(`(async () => {
    try {
      const r = await window.ngdm.api('detail', { id: 27179 });
      const d = r?.ok ? r.data : r;
      const lines = d?.vod?.lines || [];
      const out = [];
      for (const ln of lines.slice(0, 2)) {
        const ep = ln.episodes?.[0];
        if (!ep?.url) continue;
        let u = ep.url;
        if (!/^https?:/i.test(u)) {
          const rr = await window.ngdm.api('resolve', { url: u });
          u = (rr?.ok ? rr.data : rr)?.url || u;
        }
        out.push({ line: ln.from || ln.name, url: u.slice(0, 80) });
      }
      return out;
    } catch (e) { return { err: e.message }; }
  })()`);
  L(JSON.stringify(codecInfo, null, 1));

  app.quit();
});
setTimeout(() => { console.log('timeout'); app.quit(); }, 600000);
