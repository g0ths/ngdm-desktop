// electron/mpv/enhance.cjs —— 超分 / 插帧控制器（增强兼容与诊断版）
// 状态机：快照 → 应用 → 回读确认 → 失败回滚
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const SUPERRES_PROFILES = {
  off: null,
  performance: {
    file: 'oxfun-performance.glsl',
    anime4k: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_M.glsl',
      'Anime4K_Upscale_CNN_x2_M.glsl',
      'Anime4K_AutoDownscalePre_x2.glsl',
      'Anime4K_AutoDownscalePre_x4.glsl',
      'Anime4K_Upscale_CNN_x2_S.glsl',
    ],
    scale: 'spline36',
    dscale: 'bicubic_fast',
  },
  quality: {
    file: 'oxfun-quality.glsl',
    anime4k: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_Soft_M.glsl',
      'Anime4K_Upscale_CNN_x2_M.glsl',
      'Anime4K_AutoDownscalePre_x2.glsl',
      'Anime4K_AutoDownscalePre_x4.glsl',
      'Anime4K_Upscale_CNN_x2_S.glsl',
    ],
    scale: 'ewa_lanczossharp',
    dscale: 'mitchell',
  },
  nvidia: {
    file: 'oxfun-nvidia.glsl',
    anime4k: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_VL.glsl',
      'Anime4K_Upscale_CNN_x2_VL.glsl',
      'Anime4K_Restore_CNN_M.glsl',
      'Anime4K_AutoDownscalePre_x2.glsl',
      'Anime4K_AutoDownscalePre_x4.glsl',
      'Anime4K_Upscale_CNN_x2_M.glsl',
    ],
    scale: 'ewa_lanczossharp',
    dscale: 'mitchell',
  },
  kazumi_efficiency: {
    file: 'Kazumi_Efficiency_CS.glsl',
    compute: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_M_CS.glsl',
      'Anime4K_Upscale_CNN_x2_M_CS.glsl',
    ],
    anime4k: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_M.glsl',
      'Anime4K_Upscale_CNN_x2_M.glsl',
    ],
    fallbackFile: 'oxfun-performance.glsl',
    scale: 'spline36',
    dscale: 'bicubic_fast',
  },
  kazumi_quality: {
    file: 'Kazumi_Quality_CS.glsl',
    compute: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_VL_CS.glsl',
      'Anime4K_Upscale_CNN_x2_VL_CS.glsl',
      'Anime4K_AutoDownscalePre_x2.glsl',
      'Anime4K_Upscale_CNN_x2_M_CS.glsl',
    ],
    anime4k: [
      'Anime4K_Clamp_Highlights.glsl',
      'Anime4K_Restore_CNN_VL.glsl',
      'Anime4K_Upscale_CNN_x2_VL.glsl',
      'Anime4K_AutoDownscalePre_x2.glsl',
      'Anime4K_Upscale_CNN_x2_M.glsl',
    ],
    fallbackFile: 'oxfun-quality.glsl',
    scale: 'ewa_lanczossharp',
    dscale: 'mitchell',
  },
};

const FPS_HINTS = [
  [24000, 1001], [30000, 1001], [25000, 1001],
  [24, 1], [25, 1], [30, 1], [48, 1], [50, 1], [60, 1],
];

function snapFps(raw) {
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 8 || v > 61) return null;
  for (const [n, d] of FPS_HINTS) {
    if (Math.abs(v - n / d) < 0.04) return [n, d];
  }
  const r = Math.round(v);
  if (Math.abs(v - r) < 0.05) return [r, 1];
  return [Math.round(v * 1000), 1000];
}

function mapColor(vp) {
  if (!vp || typeof vp !== 'object') {
    return { matrix: 1, transfer: 1, primaries: 1, range: 1 };
  }
  const cm = String(vp.colormatrix || '').toLowerCase();
  const gm = String(vp.gamma || '').toLowerCase();
  const pr = String(vp.primaries || '').toLowerCase();
  const lv = String(vp.colorlevels || '').toLowerCase();

  // 仅拦截真正的 HDR 信号（PQ / HLG / BT.2020 / sig-peak > 1.05）
  if (Number(vp['sig-peak'] || 1) > 1.05) return null;
  if (gm === 'pq' || gm === 'hlg' || cm.includes('bt.2020') || pr.includes('bt.2020')) return null;

  const matrixMap = { 'bt.709': 1, 'bt.601': 6, 'smpte-170m': 6, 'bt.470bg': 5 };
  const gammaMap = { 'bt.1886': 1, 'bt.709': 1, 'srgb': 1, 'gamma2.2': 1, 'gamma2.4': 1, 'smpte-170m': 6 };
  const primMap = { 'bt.709': 1, 'bt.601-525': 6, 'bt.601-625': 5 };
  const rangeMap = { limited: 1, tv: 1, mpeg: 1, full: 0, pc: 0, jpeg: 0 };

  return {
    matrix: matrixMap[cm] ?? 1,
    transfer: gammaMap[gm] ?? 1,
    primaries: primMap[pr] ?? 1,
    range: rangeMap[lv] ?? 1,
  };
}

class EnhanceController {
  constructor({ bridge, resRoot, appRoot = '', logPath = '', log = () => {} }) {
    this.bridge = bridge;
    this.resRoot = resRoot;
    this.appRoot = appRoot || path.resolve(resRoot, '..');
    this.logPath = logPath || path.join(os.tmpdir(), 'ngdm-rife.log');
    this.log = (tag, d) => {
      try { log(tag, d); } catch (e) {
        if (e && (e.code === 'EPIPE' || e.code === 'EBADF')) return;
        try { console.error('[enhance] log-cb-failed', e && e.message); } catch {}
      }
    };
    this.srMode = 'off';
    this.memcOn = false;
    this.snapshot = null;
    this.memcSeekDrop = null;
    this.memcOrigHwdec = null;
    this.memcSettings = {
      numStreams: 1,
      vsThreads: 4,
      fp16: false,
      sceneThreshold: 0.15,
      buffered: 8,
      concurrent: 4,
      maxWidth: 1920,
      maxHeight: 1088,
      allowDownscale: true,
    };
  }

  // ---------------- 超分 ----------------
  async _readQuality() {
    const [shaders, scale, dscale] = await Promise.all([
      this.bridge.getProperty('glsl-shaders').catch(() => []),
      this.bridge.getProperty('scale').catch(() => 'bilinear'),
      this.bridge.getProperty('dscale').catch(() => 'bilinear'),
    ]);
    const list = Array.isArray(shaders)
      ? [...shaders]
      : (typeof shaders === 'string' && shaders ? shaders.split(/[;,]/).map((s) => s.trim()).filter(Boolean) : []);
    return { shaders: list, scale, dscale };
  }

  async _setGlslShaders(list) {
    const normList = (list || []).map((s) => String(s).replaceAll('\\', '/'));
    // 优先使用原子 set_property glsl-shaders（兼容 bridge.dll 与 electron-libmpv）
    try {
      await this.bridge.setProperty('glsl-shaders', normList);
      return;
    } catch {}
    await this.bridge.command(['change-list', 'glsl-shaders', 'clr', '']);
    for (const sf of normList) {
      await this.bridge.command(['change-list', 'glsl-shaders', 'append', sf]);
    }
  }

  async _restoreQuality(snap) {
    try {
      await this._setGlslShaders(snap?.shaders || []);
      if (snap?.scale) await this.bridge.setProperty('scale', snap.scale).catch(() => {});
      if (snap?.dscale) await this.bridge.setProperty('dscale', snap.dscale).catch(() => {});
      return true;
    } catch (e) {
      this.log('restore-failed', e.message);
      return false;
    }
  }

  async applySuperResolution(mode, opts = {}) {
    const prof = SUPERRES_PROFILES[mode];
    if (mode !== 'off' && !prof) throw new Error('超分档位无效: ' + mode);

    const before = this.snapshot || await this._readQuality();
    if (!this.snapshot) this.snapshot = before;

    try {
      if (mode === 'off') {
        await this._setGlslShaders([]);
        await this.bridge.setProperty('scale', 'bilinear').catch(() => {});
        await this.bridge.setProperty('dscale', 'bilinear').catch(() => {});
      } else {
        const shadersDir = path.join(this.resRoot, 'shaders');
        if (!fs.existsSync(shadersDir)) {
          throw new Error(`缺少着色器目录 (${shadersDir})，请运行 node scripts/setup-vendor.mjs`);
        }
        const preferCompute = opts.computeShader !== false;
        const bundled = path.join(shadersDir, prof.file);
        let shaderFiles = [];
        if (preferCompute && Array.isArray(prof.compute)) {
          shaderFiles = prof.compute
            .map((name) => path.join(shadersDir, name))
            .filter((fp) => fs.existsSync(fp));
        }
        if (!shaderFiles.length && fs.existsSync(bundled)) {
          shaderFiles = [bundled];
        }
        if (!shaderFiles.length && Array.isArray(prof.anime4k)) {
          shaderFiles = prof.anime4k
            .map((name) => path.join(shadersDir, name))
            .filter((fp) => fs.existsSync(fp));
        }
        if (!shaderFiles.length && prof.fallbackFile) {
          const fb = path.join(shadersDir, prof.fallbackFile);
          if (fs.existsSync(fb)) shaderFiles = [fb];
        }
        if (!shaderFiles.length) {
          throw new Error(`未找到着色器文件 ${prof.file}（请检查 vendor/shaders 目录）`);
        }

        await this.bridge.setProperty('gpu-shader-cache', 'yes').catch(() => {});
        try {
          const cacheDir = path.join(process.env.APPDATA || os.tmpdir(), 'ngdm', 'shader-cache');
          fs.mkdirSync(cacheDir, { recursive: true });
          await this.bridge.setProperty('gpu-shader-cache-dir', cacheDir.replaceAll('\\', '/')).catch(() => {});
        } catch {}

        await this.bridge.setProperty('scale', prof.scale).catch(() => {});
        await this.bridge.setProperty('dscale', prof.dscale).catch(() => {});
        await this._setGlslShaders(shaderFiles);
      }
    } catch (e) {
      const ok = await this._restoreQuality(before);
      const detail = e?.message ? `（${e.message}）` : '';
      const err = new Error(ok
        ? `libmpv 超分设置失败${detail}`
        : `libmpv 超分设置失败且回滚失败${detail}`);
      err.code = ok ? 'SR_APPLY_FAILED' : 'SR_ROLLBACK_FAILED';
      err.cause = e;
      throw err;
    }

    // 回读确认
    const after = await this._readQuality();
    if (mode === 'off') {
      if (after.shaders.length > 0) {
        await this._restoreQuality(before);
        const err = new Error('超分关闭状态未能确认（glsl-shaders 未清空）');
        err.code = 'SR_CONFIRM_FAILED';
        throw err;
      }
    } else {
      const hit = after.shaders.some((s) =>
        String(s).includes(prof.file)
        || String(s).includes('Anime4K_')
        || (prof.fallbackFile && String(s).includes(prof.fallbackFile))
      );
      if (!hit) {
        await this._restoreQuality(before);
        const err = new Error('libmpv 未接受 glsl-shaders（请确认视频已正常出画）');
        err.code = 'SR_CONFIRM_FAILED';
        throw err;
      }
    }

    this.srMode = mode;
    this.log('sr-applied', { mode, count: after.shaders.length });
    return { mode, snapshot: after };
  }

  // ---------------- 插帧 ----------------
  _enc(s) {
    return `%${Buffer.byteLength(s, 'utf8')}%${s}`;
  }

  _findVpy() {
    const dir = path.join(this.resRoot, 'frame-interpolation', 'windows-x64');
    const tunedSrc = path.join(this.appRoot, 'electron', 'vpy', 'ngdm-rife.vpy');
    const targetVpy = path.join(dir, 'ngdm-rife.vpy');

    // 自动同步最新放宽版 ngdm-rife.vpy 到 runtimeRoot，保证 component location 一致
    if (fs.existsSync(dir) && fs.existsSync(tunedSrc)) {
      try {
        const srcStat = fs.statSync(tunedSrc);
        const dstStat = fs.existsSync(targetVpy) ? fs.statSync(targetVpy) : null;
        if (!dstStat || srcStat.size !== dstStat.size || srcStat.mtimeMs > dstStat.mtimeMs) {
          fs.copyFileSync(tunedSrc, targetVpy);
        }
      } catch {}
    }

    for (const name of ['ngdm-rife.vpy', 'oxfun-rife.vpy']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  async _hasMemc() {
    const vf = await this.bridge.getProperty('vf').catch(() => []);
    if (!Array.isArray(vf)) return false;
    return vf.some((x) => x && x.label === 'ngdm' && x.name === 'vapoursynth' && x.enabled !== false);
  }

  async _removeMemc() {
    if (!(await this._hasMemc())) return true;
    try { await this.bridge.command(['vf', 'remove', '@ngdm'], 15000); } catch {}
    return !(await this._hasMemc());
  }

  _readLastVpyError() {
    try {
      if (!this.logPath || !fs.existsSync(this.logPath)) return '';
      const txt = fs.readFileSync(this.logPath, 'utf8');
      const idx = txt.lastIndexOf('BUILD_FAILED');
      if (idx < 0) return '';
      const tail = txt.slice(idx).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const errLine = [...tail].reverse().find((l) => /Error:|Exception:|NGDM_MEMC_UNSUPPORTED_INPUT|OXFUN_MEMC_UNSUPPORTED_INPUT/i.test(l));
      return errLine || tail.slice(1, 4).join(' | ');
    } catch {
      return '';
    }
  }

  async enableInterpolation(opts = {}) {
    const dir = path.join(this.resRoot, 'frame-interpolation', 'windows-x64');
    if (!fs.existsSync(dir)) {
      throw new Error(`未安装插帧运行时（缺少 ${dir}）`);
    }
    const pyExe = path.join(dir, 'python.exe');
    const vsDll = path.join(dir, 'VSScript.dll');
    if (!fs.existsSync(pyExe) || !fs.existsSync(vsDll)) {
      throw new Error('插帧运行时不完整（缺少 python.exe 或 VSScript.dll）');
    }

    const vpy = this._findVpy();
    if (!vpy) throw new Error('找不到插帧脚本（ngdm-rife.vpy）');

    const vp = await this.bridge.getProperty('video-params').catch(() => null);
    if (!vp || typeof vp !== 'object' || !(Number(vp.w) > 0)) {
      throw new Error('无法读取视频参数，请先切到 MPV 正常播放出画后再开启');
    }

    let cfps = await this.bridge.getProperty('container-fps').catch(() => null);
    let pair = snapFps(cfps);
    if (!pair) {
      const estFps = await this.bridge.getProperty('estimated-vf-fps').catch(() => null);
      pair = snapFps(estFps);
      if (pair) cfps = estFps;
    }
    if (!pair) throw new Error(`不支持该视频帧率（${cfps ?? '未知'}），需 8–61 fps`);

    const color = mapColor(vp);
    if (!color) throw new Error('当前视频为 HDR（PQ/HLG/BT.2020），暂不支持 RIFE 插帧');

    const speed = await this.bridge.getProperty('speed').catch(() => 1);
    if (Number(speed) !== 1) await this.bridge.setProperty('speed', '1').catch(() => {});

    // 显存门槛：降低至 1.2GB，避免 4GB 显卡因桌面占用误判
    const gpu = await this.bridge.getGpuInfo().catch(() => null) || this.bridge.gpuInfo;
    const minFree = 1.2 * 1024 ** 3;
    if (gpu && Number.isFinite(gpu.budgetBytes) && Number.isFinite(gpu.currentUsageBytes)) {
      const free = gpu.budgetBytes - gpu.currentUsageBytes;
      if (free < minFree) {
        throw new Error(`可用显存仅 ${(free / 1024 ** 3).toFixed(2)}GB，低于 ${(minFree / 1024 ** 3).toFixed(1)}GB`);
      }
    }

    // 关键修复：原生零拷贝 d3d11va 硬解下，libmpv 无法把 GPU 纹理直接喂给 CPU 映射的 VapourSynth 滤镜；
    // 开启插帧前自动切到 auto-copy（D3D11 硬解回拷内存），关闭插帧时再恢复原 hwdec。
    let origHwdec = null;
    try {
      origHwdec = await this.bridge.getProperty('hwdec');
      const curHw = String(origHwdec || '').toLowerCase();
      if (!curHw || curHw === 'auto' || curHw === 'auto-safe' || curHw === 'd3d11va' || curHw === 'dxva2') {
        await this.bridge.setProperty('hwdec', 'auto-copy');
      }
    } catch {}

    try { fs.writeFileSync(this.logPath, '', 'utf8'); } catch {}

    const s = { ...this.memcSettings, ...opts };
    const settings = {
      schemaVersion: 1,
      runtimeRoot: dir.replaceAll('\\', '/'),
      deviceId: Number.isInteger(gpu?.deviceId) ? gpu.deviceId : 0,
      fpsNum: pair[0],
      fpsDen: pair[1],
      color,
      numStreams: s.numStreams,
      vsThreads: s.vsThreads,
      fp16: s.fp16,
      sceneThreshold: s.sceneThreshold,
      maxWidth: s.maxWidth,
      maxHeight: s.maxHeight,
      allowDownscale: s.allowDownscale !== false,
      logPath: this.logPath.replaceAll('\\', '/'),
    };

    let origDrop = null;
    try {
      origDrop = await this.bridge.getProperty('hr-seek-framedrop');
      await this.bridge.setProperty('hr-seek-framedrop', 'no');
    } catch {}

    const vpyNorm = vpy.replaceAll('\\', '/');
    const args = `@ngdm:vapoursynth=file=${this._enc(vpyNorm)}`
      + `:buffered-frames=${s.buffered}`
      + `:concurrent-frames=${s.concurrent}`
      + `:user-data=${this._enc(JSON.stringify(settings))}`;

    try {
      await this._removeMemc();
      await this.bridge.command(['vf', 'add', args], 45000);
    } catch (e) {
      try { if (origDrop !== null) await this.bridge.setProperty('hr-seek-framedrop', origDrop); } catch {}
      try { if (origHwdec !== null) await this.bridge.setProperty('hwdec', origHwdec); } catch {}
      const vpyErr = this._readLastVpyError();
      throw new Error('挂载插帧滤镜失败: ' + (vpyErr || e.message));
    }

    // 回读确认：estimated-vf-fps 达到源帧率 2 倍（允许合理波动）
    const expected = (pair[0] / pair[1]) * 2;
    const deadline = Date.now() + 30000;
    let confirmed = false;
    let last = null;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      if (!(await this._hasMemc())) break;
      try {
        const est = await this.bridge.getProperty('estimated-vf-fps', 2000);
        if (typeof est === 'number' && Number.isFinite(est)) {
          last = est;
          if (Math.abs(est - expected) < 1.5 || est >= expected * 0.88) {
            confirmed = true;
            break;
          }
        }
      } catch {}
    }

    if (!confirmed) {
      const vpyErr = this._readLastVpyError();
      await this._removeMemc().catch(() => {});
      try { if (origDrop !== null) await this.bridge.setProperty('hr-seek-framedrop', origDrop); } catch {}
      try { if (origHwdec !== null) await this.bridge.setProperty('hwdec', origHwdec); } catch {}
      throw new Error(vpyErr
        ? `AI 超帧启动失败：${vpyErr}`
        : `补帧输出帧率未确认（实测 ${last ?? '—'}，期望 ${expected.toFixed(1)}）`);
    }

    this.memcOn = true;
    this.memcSeekDrop = origDrop;
    this.memcOrigHwdec = origHwdec;
    this.log('memc-applied', { expected });
    return { expectedFps: expected, settings };
  }

  async disableInterpolation() {
    try {
      await this._removeMemc();
      if (this.memcSeekDrop !== null && this.memcSeekDrop !== undefined) {
        try { await this.bridge.setProperty('hr-seek-framedrop', this.memcSeekDrop); } catch {}
        this.memcSeekDrop = null;
      }
      if (this.memcOrigHwdec !== null && this.memcOrigHwdec !== undefined) {
        try { await this.bridge.setProperty('hwdec', this.memcOrigHwdec); } catch {}
        this.memcOrigHwdec = null;
      }
    } finally {
      this.memcOn = false;
    }
    return true;
  }

  async resetAll() {
    try { await this.disableInterpolation(); } catch {}
    try { await this.applySuperResolution('off'); } catch {}
    this.snapshot = null;
    this.srMode = 'off';
  }
}

module.exports = { EnhanceController, SUPERRES_PROFILES, snapFps, mapColor };
