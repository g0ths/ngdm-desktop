// electron/mpv/session.cjs —— 主进程侧的 libmpv 会话管理
// 负责：拉起 utilityProcess、命令/属性 Promise 化、把共享纹理转给渲染进程
const path = require('node:path');
const { EventEmitter } = require('node:events');

const STARTUP_TIMEOUT = 12000;
const CLOSE_TIMEOUT = 12000;
const FRAME_POLL = 16;
const MAX_INFLIGHT = 3;

class LibmpvSession extends EventEmitter {
  constructor(opts) {
    super();
    this.libmpvPath = opts.libmpvPath;
    this.bridgePath = opts.bridgePath;
    this.workerPath = opts.workerPath || path.join(__dirname, 'worker.cjs');
    this.win = opts.win;
    this.rid = 1;
    this.pending = new Map();
    this.frames = new Map();
    this.child = null;
    this.ready = false;
    this.ended = false;
    this.gpuInfo = null;
    this.frameSink = null;     // (frame) => Promise<void>
    this.attachTimer = null;
  }

  start(width, height) {
    if (this.child || this.ended) return Promise.reject(new Error('session already started'));

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { this.child?.kill(); } catch {}
        reject(new Error('libmpv 启动超时'));
      }, STARTUP_TIMEOUT);

      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve(this);
      };

      let child;
      try {
        const { utilityProcess } = require('electron');
        child = utilityProcess.fork(this.workerPath, [], {
          serviceName: 'NGDM libmpv',
          stdio: 'ignore',
          env: process.env,
        });
      } catch (e) {
        return done(new Error('无法创建 utilityProcess: ' + e.message));
      }

      this.child = child;

      child.on('spawn', () => {
        try {
          child.postMessage({
            type: 'init',
            libmpvPath: this.libmpvPath,
            bridgePath: this.bridgePath,
            width, height,
            parentPid: process.pid,
          });
        } catch (e) {
          done(new Error('初始化消息发送失败: ' + e.message));
          try { child.kill(); } catch {}
        }
      });

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'ready') {
          this.gpuInfo = msg.gpuInfo || null;
          this.ready = true;
          done(null);
          this.emit('ready', this.gpuInfo);
          return;
        }

        if (msg.type === 'fatal' && !this.ready) {
          done(new Error('libmpv helper 初始化失败: ' + (msg.code || 'unknown')));
          return;
        }

        this._onMessage(msg);
      });

      child.on('error', () => {
        done(new Error('libmpv helper 进程错误'));
        this.emit('fatal', { code: 'utility-process-error' });
      });

      child.on('exit', (code) => {
        done(new Error('libmpv helper 提前退出'));
        this.ready = false;
        this.ended = true;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('libmpv 已退出')); }
        this.pending.clear();
        this.frames.clear();
        this.emit('exit', code);
      });
    });
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'mpv': {
        const m = msg.message;
        if (!m || typeof m !== 'object') return;
        if (m.request_id !== undefined) {
          const p = this.pending.get(m.request_id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(m.request_id);
            if (m.error === 'success') p.resolve(m.data);
            else p.reject(new Error(m.error || 'unknown'));
          }
        }
        this.emit('mpv', m);
        break;
      }
      case 'frame': {
        if (this.attachTimer) { clearTimeout(this.attachTimer); this.attachTimer = null; }
        this._deliverFrame(msg);
        break;
      }
      case 'log':
        this.emit('log', { level: msg.level, text: msg.text });
        break;
    }
  }

  async _deliverFrame(msg) {
    const id = msg.id;
    const handle = BigInt(msg.handle);

    if (!this.frameSink) {
      this.releaseFrame(id);
      return;
    }

    // 同一时刻只允许 MAX_INFLIGHT 帧在途
    while (this.frames.size >= MAX_INFLIGHT) {
      await new Promise(r => setTimeout(r, 4));
      if (this.ended) { this.releaseFrame(id); return; }
    }

    this.frames.set(id, { handle, width: msg.width, height: msg.height });

    try {
      await this.frameSink({
        id,
        handle,
        width: msg.width,
        height: msg.height,
        release: () => this.releaseFrame(id),
      });
    } catch (e) {
      this.emit('log', { level: 'error', text: '送达帧失败: ' + e.message });
      this.releaseFrame(id);
    }
  }

  releaseFrame(id) {
    if (!this.frames.has(id)) return;
    this.frames.delete(id);
    try { this.child?.postMessage({ type: 'frame-released', id }); } catch {}
  }

  setFrameSink(fn) {
    this.frameSink = fn;
  }

  command(arr, timeoutMs = 5000) {
    if (!this.ready || this.ended) return Promise.reject(new Error('libmpv 未就绪'));
    const id = this.rid++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('命令超时: ' + JSON.stringify(arr).slice(0, 100)));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.postMessage({ type: 'command', request_id: id, command: arr });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('命令发送失败: ' + e.message));
      }
    });
  }

  setProperty(name, value) { return this.command(['set_property', name, value]); }
  getProperty(name, t) { return this.command(['get_property', name], t); }
  loadfile(url) { return this.command(['loadfile', url], 15000); }

  setHeaders(headers) {
    if (!Array.isArray(headers) || !headers.length) return Promise.resolve();
    return this.command(['set_property', 'http-header-fields', headers.map(([k, v]) => `${k}: ${v}`)]);
  }

  resize(width, height) {
    if (!this.ready) return;
    try { this.child?.postMessage({ type: 'resize', request_id: this.rid++, width, height }); } catch {}
  }

  getGpuInfo() {
    return new Promise((resolve) => {
      if (!this.ready) return resolve(this.gpuInfo);
      const id = this.rid++;
      const onMsg = (msg) => {
        if (msg.type === 'gpu-info-result' && msg.request_id === id) {
          this.child.off('message', onMsg);
          resolve(msg.gpuInfo);
        }
      };
      this.child.on('message', onMsg);
      try { this.child.postMessage({ type: 'gpu-info', request_id: id }); } catch { resolve(this.gpuInfo); }
      setTimeout(() => { this.child.off('message', onMsg); resolve(this.gpuInfo); }, 2000);
    });
  }

  async close() {
    if (!this.child || this.ended) return;
    this.ended = true;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('session closed')); }
    this.pending.clear();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { this.child?.kill(); } catch {}
        resolve();
      }, CLOSE_TIMEOUT);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { this.child.postMessage({ type: 'shutdown' }); } catch { clearTimeout(timer); resolve(); }
    });
  }
}

module.exports = { LibmpvSession, MAX_INFLIGHT };
