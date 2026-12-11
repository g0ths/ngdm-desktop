// electron/mpv/worker.cjs —— libmpv helper（Electron utilityProcess）
// 为什么放子进程：bridge_next_frame 是同步轮询，放主进程会卡死 UI 事件循环
const path = require('node:path');
const fs = require('node:fs');

const MAX_IN_FLIGHT = 3;
const POLL_INTERVAL_MS = 8;
const EVENT_BUF = 64 * 1024;
const FRAME_PACKET = 48;   // [0..7] id(8) [24..27] w [28..31] h [36..39] nonOpaque

let bridge = null;
let parentPid = 0;
let pollTimer = null;
let closed = false;
let inflight = new Map();   // id -> { handle: bigint }
const evBuf = Buffer.allocUnsafe(EVENT_BUF);
const pkt = Buffer.allocUnsafe(FRAME_PACKET);
const hbuf = Buffer.allocUnsafe(8);

function send(msg) {
  try { process.parentPort.postMessage(msg); } catch {}
}

function log(level, text) {
  send({ type: 'log', level, text: String(text) });
}

function fatal(code) {
  send({ type: 'fatal', code });
  shutdown();
}

function loadNative(bridgePath) {
  const koffi = require('koffi');
  const lib = koffi.load(bridgePath);
  return {
    open: lib.func('int bridge_open(const char *dll_path, int width, int height)'),
    err: lib.func('const char *bridge_error(void)'),
    setHeaders: lib.func('int bridge_set_headers(const char *headers_json)'),
    load: lib.func('int bridge_load(const char *url)'),
    cmd: lib.func('int bridge_command_json(const char *json, uint32_t request_id)'),
    poll: lib.func('int bridge_poll_event(char *out, int cap)'),
    nextFrame: lib.func('int bridge_next_frame(uint8_t *out, int cap)'),
    dup: lib.func('int bridge_duplicate_frame_handle(uint64_t id, uint32_t target_pid, uint8_t *out, int cap)'),
    closeDup: lib.func('int bridge_close_duplicated_handle(uint32_t target_pid, uint64_t target_handle)'),
    release: lib.func('void bridge_release(uint64_t id)'),
    resize: lib.func('int bridge_resize(int width, int height)'),
    gpu: lib.func('int bridge_get_gpu_info_json(char *out, int cap)'),
    close: lib.func('void bridge_close(void)'),
  };
}

function validSize(w, h) {
  return Number.isInteger(w) && Number.isInteger(h) && w >= 16 && w <= 8192 && h >= 16 && h <= 8192;
}

function handleInit(msg) {
  if (bridge) return fatal('already-initialized');
  if (!validSize(msg.width, msg.height)) return fatal('invalid-size');
  if (typeof msg.libmpvPath !== 'string' || !path.isAbsolute(msg.libmpvPath)) return fatal('invalid-libmpv-path');
  if (typeof msg.bridgePath !== 'string' || !path.isAbsolute(msg.bridgePath)) return fatal('invalid-bridge-path');
  if (!fs.existsSync(msg.libmpvPath)) return fatal('libmpv-missing');
  if (!fs.existsSync(msg.bridgePath)) return fatal('bridge-missing');

  parentPid = Number(msg.parentPid) || process.ppid;

  try {
    bridge = loadNative(msg.bridgePath);
  } catch (e) {
    log('error', 'koffi.load 失败: ' + e.message);
    return fatal('native-load-failed');
  }

  const rc = bridge.open(msg.libmpvPath, msg.width, msg.height);
  if (rc !== 0) {
    let m = '';
    try { m = bridge.err() || ''; } catch {}
    log('error', 'bridge_open 失败: ' + m);
    return fatal('native-open-failed');
  }

  let gpuInfo = null;
  try {
    const gbuf = Buffer.alloc(8192);
    const n = bridge.gpu(gbuf, gbuf.length);
    if (n > 0) gpuInfo = JSON.parse(gbuf.subarray(0, n).toString('utf8'));
  } catch (e) {
    log('warn', 'gpu info 不可用: ' + e.message);
  }

  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  send({ type: 'ready', gpuInfo });
}

function handleCommand(msg) {
  const { request_id: rid, command } = msg;
  if (!Number.isInteger(rid) || rid <= 0) return;
  if (!bridge) return send({ type: 'mpv', message: { request_id: rid, error: 'unavailable', data: null } });

  try {
    const json = JSON.stringify(command);
    if (Buffer.byteLength(json, 'utf8') > 65536) {
      return send({ type: 'mpv', message: { request_id: rid, error: 'too-data', data: null } });
    }

    // http-header-fields 走专用接口（bridge 内部要做 header 合法性校验）
    if (Array.isArray(command) && command[0] === 'set_property' && command[1] === 'http-header-fields') {
      const rc = bridge.setHeaders(JSON.stringify(command[2]));
      return send({ type: 'mpv', message: { request_id: rid, error: rc === 0 ? 'success' : 'invalid-parameter', data: null } });
    }

    if (Array.isArray(command) && command[0] === 'loadfile') {
      if (typeof command[1] !== 'string') {
        return send({ type: 'mpv', message: { request_id: rid, error: 'invalid-parameter', data: null } });
      }
      const rc = bridge.load(command[1]);
      return send({ type: 'mpv', message: { request_id: rid, error: rc === 0 ? 'success' : 'loading-failed', data: null } });
    }

    const rc = bridge.cmd(json, rid);
    if (rc !== 0) send({ type: 'mpv', message: { request_id: rid, error: 'command-failed', data: null } });
  } catch (e) {
    send({ type: 'mpv', message: { request_id: rid, error: 'command-failed', data: null } });
  }
}

function handleResize(msg) {
  if (!bridge || !validSize(msg.width, msg.height)) {
    return send({ type: 'resize-result', request_id: msg.request_id, ok: false });
  }
  const ok = bridge.resize(msg.width, msg.height) === 0;
  send({ type: 'resize-result', request_id: msg.request_id, ok });
}

function handleGpuInfo(msg) {
  let info = null;
  if (bridge) {
    try {
      const b = Buffer.alloc(8192);
      const n = bridge.gpu(b, b.length);
      if (n > 0) info = JSON.parse(b.subarray(0, n).toString('utf8'));
    } catch {}
  }
  send({ type: 'gpu-info-result', request_id: msg.request_id, gpuInfo: info });
}

function handleFrameReleased(msg) {
  const rec = inflight.get(msg.id);
  if (!rec) return;
  inflight.delete(msg.id);
  try { bridge?.closeDup(parentPid, rec.handle); } catch {}
  try { bridge?.release(BigInt(msg.id)); } catch {}
  if (closed && inflight.size === 0) finishClose();
}

function poll() {
  if (!bridge || closed) return;

  // 事件
  try {
    for (let i = 0; i < 64; i++) {
      const n = bridge.poll(evBuf, evBuf.length);
      if (n === 0) break;
      if (n < 0 || n > evBuf.length) throw new Error('poll overflow');
      let evt;
      try { evt = JSON.parse(evBuf.subarray(0, n).toString('utf8')); } catch { continue; }
      send({ type: 'mpv', message: evt });
    }
  } catch (e) {
    log('error', 'event poll failed: ' + e.message);
    return fatal('native-poll-failed');
  }

  // 帧
  try {
    for (let i = 0; i < 8 && inflight.size < MAX_IN_FLIGHT; i++) {
      const r = bridge.nextFrame(pkt, pkt.length);
      if (r === 0) break;
      if (r !== 1) throw new Error('frame poll failed');

      const id = pkt.readBigUInt64LE(0);
      const w = pkt.readUInt32LE(24);
      const h = pkt.readUInt32LE(28);
      const nonOpaque = pkt.readUInt32LE(36);
      const key = id.toString();

      if (!validSize(w, h) || nonOpaque !== 0 || inflight.has(key)) {
        bridge.release(id);
        continue;
      }

      let handle = null;
      try {
        if (bridge.dup(id, parentPid, hbuf, hbuf.length) !== 0) throw new Error('dup failed');
        handle = hbuf.readBigUInt64LE(0);
        if (handle === 0n) throw new Error('null handle');
        inflight.set(key, { handle });
        send({ type: 'frame', id: key, handle: handle.toString(), width: w, height: h });
      } catch (e) {
        if (handle) { try { bridge.closeDup(parentPid, handle); } catch {} }
        inflight.delete(key);
        bridge.release(id);
        log('error', 'frame transport failed: ' + e.message);
        return fatal('frame-transport-failed');
      }
    }
  } catch (e) {
    log('error', 'frame loop failed: ' + e.message);
    return fatal('native-poll-failed');
  }
}

function finishClose() {
  try { bridge?.close(); } catch {}
  bridge = null;
  send({ type: 'closed' });
  setTimeout(() => process.exit(0), 25);
}

function shutdown() {
  if (closed) return;
  closed = true;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (inflight.size === 0) finishClose();
  // 若有在途帧，等主进程回 frame-released 后再收尾
  setTimeout(() => { if (!bridge) return; finishClose(); }, 3000);
}

process.parentPort.on('message', (e) => {
  const msg = e && e.data;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.type) {
    case 'init': handleInit(msg); break;
    case 'command': handleCommand(msg); break;
    case 'resize': handleResize(msg); break;
    case 'gpu-info': handleGpuInfo(msg); break;
    case 'frame-released': handleFrameReleased(msg); break;
    case 'shutdown': shutdown(); break;
  }
});
