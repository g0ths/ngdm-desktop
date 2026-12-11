// electron/mpv/surface.cjs —— DXGI 共享纹理 → 渲染进程
// Electron 45：importSharedTexture / sendSharedTexture 都在 require('electron').sharedTexture 上
// 渲染端 setSharedTextureReceiver 在 preload 注册
//
// 兼容策略：pixelFormat 依次尝试 bgra / rgba / nv12，哪个成功用哪个并缓存
const { EventEmitter } = require('node:events');

const PIXEL_FORMATS = ['bgra', 'rgba', 'nv12'];

class TextureSurface extends EventEmitter {
  constructor({ win }) {
    super();
    this.win = win;
    this.ok = 0;
    this.fail = 0;
    this.lastError = '';
    this.inflight = 0;
    this.maxInflight = 3;
    this.lastFrameSize = null;
    this.workingFormat = null;   // 命中后缓存
    this.triedFormats = [];
  }

  _st() {
    try { return require('electron').sharedTexture; } catch { return null; }
  }

  available() {
    const st = this._st();
    if (!st) return false;
    return typeof st.importSharedTexture === 'function'
        && typeof st.sendSharedTexture === 'function';
  }

  diagnostics() {
    const st = this._st();
    const wc = this.win?.webContents;
    return {
      sharedTextureModule: !!st,
      importSharedTexture: typeof st?.importSharedTexture,
      sendSharedTexture: typeof st?.sendSharedTexture,
      setSharedTextureReceiver: typeof st?.setSharedTextureReceiver,
      webContentsAlive: !!wc && !wc.isDestroyed?.(),
      mainFrame: !!wc?.mainFrame,
      ok: this.ok,
      fail: this.fail,
      lastError: this.lastError,
      lastFrameSize: this.lastFrameSize,
      workingFormat: this.workingFormat,
      triedFormats: this.triedFormats,
    };
  }

  _tryImport(st, frame, fmt) {
    return st.importSharedTexture({
      textureInfo: {
        pixelFormat: fmt,
        codedSize: { width: frame.width, height: frame.height },
        visibleRect: { x: 0, y: 0, width: frame.width, height: frame.height },
        handle: { ntHandle: frame.handle },
      },
    });
  }

  async push(frame) {
    const st = this._st();
    const wc = this.win?.webContents;

    if (!st) { frame.release(); return; }
    if (!wc || wc.isDestroyed?.()) { frame.release(); return; }

    while (this.inflight >= this.maxInflight) {
      await new Promise(r => setTimeout(r, 2));
      if (!wc || wc.isDestroyed?.()) { frame.release(); return; }
    }
    this.inflight++;

    let imported = null;
    try {
      this.lastFrameSize = { w: frame.width, h: frame.height };

      // 首次探测：依次尝试格式，命中即缓存
      if (!this.workingFormat) {
        let lastErr = null;
        for (const fmt of PIXEL_FORMATS) {
          try {
            const test = this._tryImport(st, frame, fmt);
            this.workingFormat = fmt;
            this.triedFormats.push(fmt + ':ok');
            imported = test;
            this.emit('log', `[surface] pixelFormat 命中: ${fmt}`);
            break;
          } catch (e) {
            this.triedFormats.push(fmt + ':' + e.message);
            lastErr = e;
          }
        }
        if (!imported) {
          throw lastErr || new Error('所有 pixelFormat 都失败');
        }
      } else {
        imported = this._tryImport(st, frame, this.workingFormat);
      }

      await st.sendSharedTexture({
        frame: wc.mainFrame,
        importedSharedTexture: imported,
      });

      this.ok++;
      this.fail = 0;
    } catch (e) {
      this.fail++;
      this.lastError = e.message;
      if (this.fail <= 5) {
        this.emit('log', `[surface] 第 ${this.fail} 次失败: ${e.message}`);
      }
    } finally {
      try { imported?.release?.(); } catch {}
      frame.release();
      this.inflight--;
    }
  }
}

module.exports = { TextureSurface };
