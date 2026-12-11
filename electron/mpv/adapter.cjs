// electron/mpv/adapter.cjs —— 统一 libmpv 封装适配层
// 优先支持开源原生封装 REVENGE977/electron-libmpv（含三缓冲 sharedTexture + CPU 软渲自动降级），
// 未编译安装时自动无缝回退至现有 bridge.dll + koffi utilityProcess 通道。
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { LibmpvSession } = require('./session.cjs');

let cachedElectronLibmpv = undefined;
function tryLoadElectronLibmpv() {
  if (cachedElectronLibmpv !== undefined) return cachedElectronLibmpv;
  try {
    const mod = require('electron-libmpv');
    cachedElectronLibmpv = mod?.Mpv || mod?.default?.Mpv || mod?.default || mod || null;
  } catch {
    cachedElectronLibmpv = null;
  }
  return cachedElectronLibmpv;
}

function findLibmpvDll(vendorDir, rootDir) {
  const candidates = [
    path.join(vendorDir, 'libmpv', 'windows-x64', 'libmpv-2.dll'),
    path.join(rootDir, 'resources', 'libmpv-2.dll'),
    path.join(rootDir, 'libmpv-2.dll'),
  ];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'libmpv-2.dll'));
    candidates.push(path.join(process.resourcesPath, 'vendor', 'libmpv', 'windows-x64', 'libmpv-2.dll'));
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function detectLibmpvBackends({ vendorDir, rootDir }) {
  const dllPath = findLibmpvDll(vendorDir, rootDir);
  const bridgePath = path.join(vendorDir, 'libmpv', 'windows-x64', 'bridge.dll');
  const hasBridge = Boolean(dllPath && fs.existsSync(bridgePath));
  const MpvClass = tryLoadElectronLibmpv();
  const hasElectronLibmpv = Boolean(MpvClass && dllPath);
  const available = hasElectronLibmpv || hasBridge;
  const preferred = hasElectronLibmpv ? 'electron-libmpv' : (hasBridge ? 'bridge' : 'none');
  return {
    available,
    dllPath,
    bridgePath: fs.existsSync(bridgePath) ? bridgePath : '',
    hasElectronLibmpv,
    hasBridge,
    preferred,
  };
}

function observeFormatFor(name) {
  if (name === 'time-pos' || name === 'duration' || name === 'estimated-vf-fps' || name === 'fps') return 'double';
  if (name === 'pause' || name === 'core-idle') return 'flag';
  if (name === 'width' || name === 'height') return 'int64';
  return 'node';
}

function normalizePropertyValue(name, raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return raw;
  if (name === 'pause' || name === 'core-idle') return raw === 'yes' || raw === 'true' || raw === '1';
  if (['time-pos', 'duration', 'width', 'height', 'fps', 'estimated-vf-fps', 'video-bitrate', 'demuxer-cache-duration', 'cache-speed', 'container-fps', 'drop-frame-count', 'vo-drop-frame-count', 'speed', 'volume'].includes(name)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return raw;
}

class ElectronLibmpvSession extends EventEmitter {
  constructor(opts) {
    super();
    this.MpvClass = opts.MpvClass;
    this.libmpvPath = opts.libmpvPath;
    this.win = opts.win;
    this.player = null;
    this.ready = false;
    this.ended = false;
    this.gpuInfo = null;
    this.backendName = 'electron-libmpv';
    this.backendDetail = null;
    this.softwareMode = false;
    this.frameSink = null;
    this.softwareSink = null;
  }

  async start(width = 1280, height = 720) {
    if (this.player || this.ended) throw new Error('session already started');
    const MpvClass = this.MpvClass;
    this.player = new MpvClass({
      libmpvPath: this.libmpvPath,
      width,
      height,
      onEvent: (evt) => this._handleMpvEvent(evt),
      onFrame: (frame) => this._handleFrame(frame),
    });

    const init = await Promise.resolve(this.player.initialize({
      width,
      height,
      hdr: false,
      preferGpu: true,
    }));

    if (!init || init.ok === false) {
      const msg = (init && (init.error || init.gpuError)) || 'electron-libmpv 初始化失败';
      try { this.player.destroy(); } catch {}
      this.player = null;
      throw new Error(msg);
    }

    this.backendDetail = typeof this.player.getBackendInfo === 'function'
      ? this.player.getBackendInfo()
      : init;
    this.softwareMode = !init.sharedTexture || init.backend === 'software';
    this.gpuInfo = {
      description: `electron-libmpv (${init.backend || 'gpu'})`,
      sharedTexture: Boolean(init.sharedTexture),
      hdrSupported: Boolean(init.hdrSupported),
      backend: init.backend || 'unknown',
    };
    this.ready = true;
    this.emit('ready', this.gpuInfo);
    return this;
  }

  _handleMpvEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const evName = evt.event || evt.type || '';
    if (evName === 'property-change') {
      const propName = evt.name;
      const val = normalizePropertyValue(propName, evt.data !== undefined ? evt.data : evt.value);
      this.emit('mpv', { event: 'property-change', name: propName, data: val });
      return;
    }
    this.emit('mpv', { ...evt, event: evName });
  }

  async _handleFrame(frame) {
    if (!frame || this.ended || !this.player) return;
    const release = () => {
      try { this.player?.releaseFrame?.(frame.slotId, frame.generation); } catch {}
    };

    if (frame.kind === 'sharedTexture' && frame.handle !== undefined && this.frameSink) {
      try {
        const handle = typeof frame.handle === 'bigint' ? frame.handle : BigInt(frame.handle);
        await this.frameSink({
          id: frame.slotId,
          generation: frame.generation,
          handle,
          width: frame.width,
          height: frame.height,
          release,
        });
      } catch (e) {
        this.emit('log', { level: 'error', text: 'electron-libmpv 纹理投递失败: ' + e.message });
        release();
      }
      return;
    }

    if (frame.kind === 'software' && frame.buffer && this.softwareSink) {
      try {
        await this.softwareSink({
          width: frame.width,
          height: frame.height,
          buffer: frame.buffer,
          release,
        });
      } catch {
        release();
      }
      return;
    }

    release();
  }

  setFrameSink(fn) { this.frameSink = fn; }
  setSoftwareSink(fn) { this.softwareSink = fn; }

  enableSoftwareFallback() {
    if (!this.player || this.softwareMode) return false;
    if (typeof this.player.enableSoftwareFallback !== 'function') return false;
    try {
      this.player.enableSoftwareFallback();
      this.softwareMode = true;
      this.emit('log', { level: 'warn', text: '[electron-libmpv] 共享纹理异常，已自动切换至 CPU 软渲回退' });
      return true;
    } catch {
      return false;
    }
  }

  async command(arr) {
    if (!this.ready || this.ended || !this.player) throw new Error('libmpv 未就绪');
    if (!Array.isArray(arr) || !arr.length) throw new Error('无效命令');
    const [cmd, ...rest] = arr;

    if (cmd === 'set_property') {
      const [name, val] = rest;
      await Promise.resolve(this.player.property(String(name), val));
      return null;
    }
    if (cmd === 'get_property') {
      const [name] = rest;
      let val = null;
      if (typeof this.player.getRawProperty === 'function') {
        try { val = this.player.getRawProperty(String(name), 'node'); }
        catch {
          try { val = this.player.getRawProperty(String(name), 'string'); } catch { val = null; }
        }
      }
      return normalizePropertyValue(String(name), val);
    }
    if (cmd === 'observe_property') {
      const name = String(rest[1] ?? rest[0] ?? '');
      if (name && typeof this.player.observeProperty === 'function') {
        this.player.observeProperty(name, observeFormatFor(name));
      }
      return null;
    }
    return Promise.resolve(this.player.command(String(cmd), ...rest.map((x) => (typeof x === 'boolean' ? (x ? 'yes' : 'no') : String(x)))));
  }

  setProperty(name, value) { return this.command(['set_property', name, value]); }
  getProperty(name) { return this.command(['get_property', name]); }
  loadfile(url) { return this.command(['loadfile', url]); }

  setHeaders(headers) {
    if (!Array.isArray(headers) || !headers.length) return Promise.resolve();
    const joined = headers.map(([k, v]) => `${k}: ${v}`).join(',');
    return this.setProperty('http-header-fields', joined);
  }

  resize(width, height) {
    if (!this.ready || !this.player) return;
    try { this.player.resize(Math.max(16, Math.round(width)), Math.max(16, Math.round(height)), false); } catch {}
  }

  async getGpuInfo() {
    return this.gpuInfo;
  }

  async close() {
    if (this.ended) return;
    this.ended = true;
    this.ready = false;
    try { this.player?.unobserveAll?.(); } catch {}
    try { this.player?.destroy?.(); } catch {}
    this.player = null;
    this.emit('exit', 0);
  }
}

function createMpvSession({ win, vendorDir, rootDir, preferBackend = 'auto', workerPath }) {
  const det = detectLibmpvBackends({ vendorDir, rootDir });
  if (!det.available) {
    throw new Error(
      `libmpv 运行时缺失（未检测到 libmpv-2.dll 或 bridge.dll / electron-libmpv）。\n` +
      `请执行 node scripts/setup-vendor.mjs 或运行 node scripts/upgrade-libmpv.mjs`
    );
  }

  const useElectronLibmpv =
    (preferBackend === 'electron-libmpv' && det.hasElectronLibmpv)
    || (preferBackend === 'auto' && det.hasElectronLibmpv)
    || (!det.hasBridge && det.hasElectronLibmpv);

  if (useElectronLibmpv) {
    return new ElectronLibmpvSession({
      MpvClass: tryLoadElectronLibmpv(),
      libmpvPath: det.dllPath,
      win,
    });
  }

  const sess = new LibmpvSession({
    libmpvPath: det.dllPath,
    bridgePath: det.bridgePath,
    win,
    workerPath,
  });
  sess.backendName = 'bridge';
  sess.softwareMode = false;
  return sess;
}

module.exports = {
  detectLibmpvBackends,
  createMpvSession,
  ElectronLibmpvSession,
};
