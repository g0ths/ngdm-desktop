// src/anime4k-webgl.js —— WebGL2 Anime4K 多档超分渲染器（性能优化版）
// 分档管线设计（避免 GTX 1650 等 4GB 显存显卡在低档位跑满 3 个全分辨率 Pass）：
//   - performance (Mode A): 单 Pass 直出（零 FBO 切换，texSubImage2D 复用纹理，~60fps）
//   - quality     (Mode B): 双 Pass（Pass1 梯度+线条细化 -> FBO t1；Pass2 边缘导向超分 -> 屏幕）
//   - nvidia      (Mode A+A): 三 Pass（Pass1 钳位+梯度 -> t1；Pass2 精细修复 -> t2；Pass3 抗振铃超分 -> 屏幕）

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

// 单 Pass 极速档（Mode A · 性能）：直接从 videoTex 采样并按屏幕比例输出，零 FBO 切换
const FAST_1PASS_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uVideo;
uniform vec2 uSrcSize;
uniform vec2 uDstSize;
uniform float uThin;
uniform float uSharp;
in vec2 vUv;
out vec4 fragColor;

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  float srcAspect = uSrcSize.x / max(uSrcSize.y, 1.0);
  float dstAspect = uDstSize.x / max(uDstSize.y, 1.0);
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec2 scale = vec2(1.0);
  if (dstAspect > srcAspect) scale.x = srcAspect / dstAspect;
  else scale.y = dstAspect / srcAspect;

  vec2 p = (uv - 0.5) / scale + 0.5;
  if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 d = 1.0 / max(uSrcSize, vec2(1.0));
  vec3 mc = texture(uVideo, p).rgb;
  vec3 ml = texture(uVideo, p - vec2(d.x, 0.0)).rgb;
  vec3 mr = texture(uVideo, p + vec2(d.x, 0.0)).rgb;
  vec3 tc = texture(uVideo, p - vec2(0.0, d.y)).rgb;
  vec3 bc = texture(uVideo, p + vec2(0.0, d.y)).rgb;

  float lc = luma(mc);
  float ll = luma(ml);
  float lr = luma(mr);
  float lt = luma(tc);
  float lb = luma(bc);

  vec2 grad = vec2(lr - ll, lb - lt);
  float mag = clamp(length(grad) * 1.4, 0.0, 1.0);
  vec2 dir = mag > 0.01 ? normalize(grad) : vec2(0.0);

  // 轻量线条细化：沿梯度推向较暗侧
  vec3 cPos = texture(uVideo, p + dir * d * 0.85).rgb;
  vec3 cNeg = texture(uVideo, p - dir * d * 0.85).rgb;
  float lPos = luma(cPos);
  float lNeg = luma(cNeg);
  vec3 thinned = mc;
  if (lPos < lc && lPos < lNeg) thinned = mix(mc, cPos, uThin * mag);
  else if (lNeg < lc && lNeg < lPos) thinned = mix(mc, cNeg, uThin * mag);

  // 抗振铃局部锐化
  vec3 blur = (ml + mr + tc + bc) * 0.25;
  vec3 minN = min(min(ml, mr), min(tc, bc));
  vec3 maxN = max(max(ml, mr), max(tc, bc));
  vec3 outC = thinned + (thinned - blur) * (uSharp * (0.35 + 0.65 * mag));
  outC = clamp(outC, min(thinned, minN) - 0.015, max(thinned, maxN) + 0.015);

  fragColor = vec4(clamp(outC, 0.0, 1.0), 1.0);
}
`;

// Pass 1: 计算感知亮度 Luma、高光钳位与 Sobel 梯度
const PASS1_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uClampStrength;
in vec2 vUv;
out vec4 fragColor;

float getLuma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 d = uTexel;
  float tl = getLuma(texture(uTex, vUv + vec2(-d.x, -d.y)).rgb);
  float tc = getLuma(texture(uTex, vUv + vec2( 0.0, -d.y)).rgb);
  float tr = getLuma(texture(uTex, vUv + vec2( d.x, -d.y)).rgb);
  float ml = getLuma(texture(uTex, vUv + vec2(-d.x,  0.0)).rgb);
  float mc = getLuma(texture(uTex, vUv).rgb);
  float mr = getLuma(texture(uTex, vUv + vec2( d.x,  0.0)).rgb);
  float bl = getLuma(texture(uTex, vUv + vec2(-d.x,  d.y)).rgb);
  float bc = getLuma(texture(uTex, vUv + vec2( 0.0,  d.y)).rgb);
  float br = getLuma(texture(uTex, vUv + vec2( d.x,  d.y)).rgb);

  float maxN = max(max(max(tl, tc), max(tr, ml)), max(max(mr, bl), max(bc, br)));
  float minN = min(min(min(tl, tc), min(tr, ml)), min(min(mr, bl), min(bc, br)));
  float clamped = mix(mc, clamp(mc, minN, maxN), uClampStrength);

  float gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
  float gy = (bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr);
  float mag = clamp(length(vec2(gx, gy)) * 0.5, 0.0, 1.0);

  fragColor = vec4(gx * 0.25 + 0.5, gy * 0.25 + 0.5, clamped, mag);
}
`;

// Pass 2: Anime4K 线条细化（Line Thinning）与局部对比恢复（Restore）
const PASS2_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uVideo;
uniform sampler2D uGrad;
uniform vec2 uTexel;
uniform float uThinStrength;
uniform float uDeblurStrength;
in vec2 vUv;
out vec4 fragColor;

void main() {
  vec4 g = texture(uGrad, vUv);
  vec2 grad = (g.rg - 0.5) * 4.0;
  float mag = g.a;
  float len = length(grad);
  vec2 dir = len > 0.002 ? (grad / len) : vec2(0.0);

  vec2 stepUv = dir * uTexel * (0.75 + uThinStrength * 0.65);
  vec3 c0 = texture(uVideo, vUv).rgb;
  vec3 cPos = texture(uVideo, vUv + stepUv).rgb;
  vec3 cNeg = texture(uVideo, vUv - stepUv).rgb;

  float l0 = g.b;
  float lPos = texture(uGrad, vUv + stepUv).b;
  float lNeg = texture(uGrad, vUv - stepUv).b;

  vec3 pushed = c0;
  if (lPos < l0 && lPos < lNeg) {
    pushed = mix(c0, cPos, uThinStrength * mag);
  } else if (lNeg < l0 && lNeg < lPos) {
    pushed = mix(c0, cNeg, uThinStrength * mag);
  }

  vec3 n1 = texture(uVideo, vUv + vec2(uTexel.x, 0.0)).rgb;
  vec3 n2 = texture(uVideo, vUv - vec2(uTexel.x, 0.0)).rgb;
  vec3 n3 = texture(uVideo, vUv + vec2(0.0, uTexel.y)).rgb;
  vec3 n4 = texture(uVideo, vUv - vec2(0.0, uTexel.y)).rgb;
  vec3 blur = (n1 + n2 + n3 + n4) * 0.25;

  vec3 minC = min(min(n1, n2), min(n3, n4));
  vec3 maxC = max(max(n1, n2), max(n3, n4));
  vec3 deblurred = pushed + (pushed - blur) * (uDeblurStrength * (0.35 + 0.65 * mag));
  deblurred = clamp(deblurred, min(pushed, minC) - 0.02, max(pushed, maxC) + 0.02);

  fragColor = vec4(clamp(deblurred, 0.0, 1.0), 1.0);
}
`;

// Pass 3: 边缘导向超分放大 + 抗振铃输出
const PASS3_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uRestored;
uniform sampler2D uGrad;
uniform vec2 uSrcSize;
uniform vec2 uDstSize;
uniform float uUpscaleSharp;
in vec2 vUv;
out vec4 fragColor;

void main() {
  float srcAspect = uSrcSize.x / max(uSrcSize.y, 1.0);
  float dstAspect = uDstSize.x / max(uDstSize.y, 1.0);
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);

  vec2 scale = vec2(1.0);
  if (dstAspect > srcAspect) scale.x = srcAspect / dstAspect;
  else scale.y = dstAspect / srcAspect;

  vec2 centered = (uv - 0.5) / scale + 0.5;
  if (centered.x < 0.0 || centered.x > 1.0 || centered.y < 0.0 || centered.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec2 texel = 1.0 / max(uSrcSize, vec2(1.0));
  vec4 g = texture(uGrad, centered);
  vec2 grad = (g.rg - 0.5) * 4.0;
  float mag = g.a;
  float len = length(grad);
  vec2 dir = len > 0.002 ? (grad / len) : vec2(0.0);
  vec2 ortho = vec2(-dir.y, dir.x);

  vec3 c = texture(uRestored, centered).rgb;
  vec3 t1 = texture(uRestored, centered + ortho * texel * 0.45).rgb;
  vec3 t2 = texture(uRestored, centered - ortho * texel * 0.45).rgb;
  vec3 n1 = texture(uRestored, centered + dir * texel * 0.5).rgb;
  vec3 n2 = texture(uRestored, centered - dir * texel * 0.5).rgb;

  vec3 edgeSmooth = mix(c, (t1 + t2 + c * 2.0) * 0.25, 0.35 * mag);
  vec3 minN = min(min(t1, t2), min(n1, n2));
  vec3 maxN = max(max(t1, t2), max(n1, n2));

  vec3 sharp = edgeSmooth + (edgeSmooth - (n1 + n2) * 0.5) * (uUpscaleSharp * mag);
  sharp = clamp(sharp, min(edgeSmooth, minN), max(edgeSmooth, maxN));

  fragColor = vec4(clamp(sharp, 0.0, 1.0), 1.0);
}
`;

export const ANIME4K_WEBGL_PRESETS = {
  performance: { label: 'Mode A · 性能', passes: 1, clamp: 0.45, thin: 0.34, deblur: 0.42, sharp: 0.46 },
  quality:     { label: 'Mode B · 画质', passes: 2, clamp: 0.65, thin: 0.48, deblur: 0.65, sharp: 0.58 },
  nvidia:      { label: 'Mode A+A · 极致', passes: 3, clamp: 0.85, thin: 0.66, deblur: 0.90, sharp: 0.78 },
};

const MODE_ALIAS = {
  M: 'performance',
  L: 'quality',
  VL: 'nvidia',
  'Mode A': 'performance',
  'Mode B': 'quality',
  'Mode A+A': 'nvidia',
};

function normalizeMode(mode) {
  const m = String(mode || 'off').trim();
  return MODE_ALIAS[m] || m;
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) || 'shader compile error';
    gl.deleteShader(sh);
    throw new Error(info);
  }
  return sh;
}

function createProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) || 'program link error';
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

function createTarget(gl, w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindTexture(gl.TEXTURE_2D, null);

  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteTexture(tex);
    gl.deleteFramebuffer(fbo);
    throw new Error('WebGL2 FBO incomplete: 0x' + status.toString(16));
  }
  return { tex, fbo, w, h };
}

export class Anime4KWebGLRenderer {
  constructor(canvas, video, stageEl = null) {
    this.canvas = canvas;
    this.video = video;
    this.stageEl = stageEl;
    this.mode = 'off';
    this.running = false;
    this.rafId = 0;
    this.vfcId = 0;
    this.gl = null;
    this.vao = null;
    this.videoTex = null;
    this.videoTexW = 0;
    this.videoTexH = 0;
    this.t1 = null;
    this.t2 = null;
    this.pFast = null;
    this.p1 = null;
    this.p2 = null;
    this.p3 = null;
    this.u = {};
    this.maxDim = 4096;
    this.stats = {
      mode: 'off',
      framesRendered: 0,
      skipped: 0,
      skipReason: '',
      lastPassCount: 0,
      lastRenderMs: 0,
      srcW: 0,
      srcH: 0,
      dstW: 0,
      dstH: 0,
    };
    this._initGL();
  }

  _initGL() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('当前渲染环境不支持 WebGL2');
    this.gl = gl;
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    if (dims && dims[0]) this.maxDim = Math.min(4096, Number(dims[0]) || 4096);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.vao = gl.createVertexArray();
    this.pFast = createProgram(gl, VERT_SRC, FAST_1PASS_FRAG);
    this.p1 = createProgram(gl, VERT_SRC, PASS1_FRAG);
    this.p2 = createProgram(gl, VERT_SRC, PASS2_FRAG);
    this.p3 = createProgram(gl, VERT_SRC, PASS3_FRAG);

    this.u = {
      fast: {
        video: gl.getUniformLocation(this.pFast, 'uVideo'),
        srcSize: gl.getUniformLocation(this.pFast, 'uSrcSize'),
        dstSize: gl.getUniformLocation(this.pFast, 'uDstSize'),
        thin: gl.getUniformLocation(this.pFast, 'uThin'),
        sharp: gl.getUniformLocation(this.pFast, 'uSharp'),
      },
      p1: {
        tex: gl.getUniformLocation(this.p1, 'uTex'),
        texel: gl.getUniformLocation(this.p1, 'uTexel'),
        clamp: gl.getUniformLocation(this.p1, 'uClampStrength'),
      },
      p2: {
        video: gl.getUniformLocation(this.p2, 'uVideo'),
        grad: gl.getUniformLocation(this.p2, 'uGrad'),
        texel: gl.getUniformLocation(this.p2, 'uTexel'),
        thin: gl.getUniformLocation(this.p2, 'uThinStrength'),
        deblur: gl.getUniformLocation(this.p2, 'uDeblurStrength'),
      },
      p3: {
        restored: gl.getUniformLocation(this.p3, 'uRestored'),
        grad: gl.getUniformLocation(this.p3, 'uGrad'),
        srcSize: gl.getUniformLocation(this.p3, 'uSrcSize'),
        dstSize: gl.getUniformLocation(this.p3, 'uDstSize'),
        sharp: gl.getUniformLocation(this.p3, 'uUpscaleSharp'),
      },
    };

    const vt = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, vt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.videoTex = vt;
  }

  _ensureVideoTexture(vw, vh) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    if (this.videoTexW !== vw || this.videoTexH !== vh) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, vw, vh, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
      this.videoTexW = vw;
      this.videoTexH = vh;
    } else {
      // 复用已有 GPU 显存纹理，避免每帧重新分配造成帧时间暴涨
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
    }
  }

  _ensureTargets(w, h, needT2) {
    const gl = this.gl;
    if (!this.t1 || this.t1.w !== w || this.t1.h !== h) {
      if (this.t1) { gl.deleteTexture(this.t1.tex); gl.deleteFramebuffer(this.t1.fbo); }
      this.t1 = createTarget(gl, w, h);
    }
    if (needT2 && (!this.t2 || this.t2.w !== w || this.t2.h !== h)) {
      if (this.t2) { gl.deleteTexture(this.t2.tex); gl.deleteFramebuffer(this.t2.fbo); }
      this.t2 = createTarget(gl, w, h);
    }
  }

  _measureDstSize() {
    const c = this.canvas;
    const v = this.video;
    const host = this.stageEl || c?.parentElement;
    const hostRect = host?.getBoundingClientRect?.();
    const cRect = c?.getBoundingClientRect?.();
    const cssW = (cRect && cRect.width > 1) ? cRect.width
      : (hostRect && hostRect.width > 1) ? hostRect.width
      : (c?.clientWidth || v?.clientWidth || 1280);
    const cssH = (cRect && cRect.height > 1) ? cRect.height
      : (hostRect && hostRect.height > 1) ? hostRect.height
      : (c?.clientHeight || v?.clientHeight || 720);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const safeW = Number.isFinite(cssW) && cssW > 0 ? cssW : 1280;
    const safeH = Number.isFinite(cssH) && cssH > 0 ? cssH : 720;
    const dstW = Math.min(this.maxDim, 3840, Math.max(2, Math.round(safeW * dpr)));
    const dstH = Math.min(this.maxDim, 2160, Math.max(2, Math.round(safeH * dpr)));
    return [dstW, dstH];
  }

  setMode(mode) {
    const norm = normalizeMode(mode);
    this.mode = norm;
    this.stats.mode = norm;
    if (norm === 'off') {
      this.stop();
    } else if (!this.running) {
      this.start();
    } else {
      this.renderFrame();
    }
  }

  getStats() {
    return { ...this.stats };
  }

  start() {
    if (this.running) return;
    this.running = true;
    const v = this.video;
    const tickVfc = () => {
      if (!this.running) return;
      this.renderFrame();
      this.vfcId = v.requestVideoFrameCallback(tickVfc);
    };
    const tickRaf = () => {
      if (!this.running) return;
      this.renderFrame();
      this.rafId = requestAnimationFrame(tickRaf);
    };
    if (v && typeof v.requestVideoFrameCallback === 'function') {
      this.renderFrame();
      this.vfcId = v.requestVideoFrameCallback(tickVfc);
    } else {
      this.rafId = requestAnimationFrame(tickRaf);
    }
  }

  stop() {
    this.running = false;
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
    if (this.vfcId && this.video && typeof this.video.cancelVideoFrameCallback === 'function') {
      try { this.video.cancelVideoFrameCallback(this.vfcId); } catch {}
      this.vfcId = 0;
    }
  }

  renderFrame() {
    const tStart = performance.now();
    const gl = this.gl;
    const v = this.video;
    const c = this.canvas;
    if (!gl || !v || !c) {
      this.stats.skipped++;
      this.stats.skipReason = 'no-gl-or-dom';
      return false;
    }
    if (gl.isContextLost()) {
      this.stats.skipped++;
      this.stats.skipReason = 'context-lost';
      return false;
    }
    if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) {
      this.stats.skipped++;
      this.stats.skipReason = `video-not-ready(${v.readyState},${v.videoWidth}x${v.videoHeight})`;
      return false;
    }
    const prof = ANIME4K_WEBGL_PRESETS[this.mode];
    if (!prof) {
      this.stats.skipped++;
      this.stats.skipReason = `invalid-mode(${this.mode})`;
      return false;
    }

    const [dstW, dstH] = this._measureDstSize();
    if (c.width !== dstW || c.height !== dstH) {
      c.width = dstW;
      c.height = dstH;
    }

    const vw = v.videoWidth;
    const vh = v.videoHeight;

    gl.bindVertexArray(this.vao);
    this._ensureVideoTexture(vw, vh);

    if (prof.passes === 1) {
      // Mode A 极速单 Pass：直接从视频纹理输出到画布，零 FBO 切换
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, dstW, dstH);
      gl.useProgram(this.pFast);
      gl.uniform1i(this.u.fast.video, 0);
      gl.uniform2f(this.u.fast.srcSize, vw, vh);
      gl.uniform2f(this.u.fast.dstSize, dstW, dstH);
      gl.uniform1f(this.u.fast.thin, prof.thin);
      gl.uniform1f(this.u.fast.sharp, prof.sharp);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else if (prof.passes === 2) {
      // Mode B 双 Pass：Pass 1 (梯度) -> t1；Pass 3 (以 t1 为梯度直接超分 videoTex)
      this._ensureTargets(vw, vh, false);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.t1.fbo);
      gl.viewport(0, 0, vw, vh);
      gl.useProgram(this.p1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.u.p1.tex, 0);
      gl.uniform2f(this.u.p1.texel, 1 / vw, 1 / vh);
      gl.uniform1f(this.u.p1.clamp, prof.clamp);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, dstW, dstH);
      gl.useProgram(this.p3);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.u.p3.restored, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.t1.tex);
      gl.uniform1i(this.u.p3.grad, 1);
      gl.uniform2f(this.u.p3.srcSize, vw, vh);
      gl.uniform2f(this.u.p3.dstSize, dstW, dstH);
      gl.uniform1f(this.u.p3.sharp, prof.sharp);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      // Mode A+A 三 Pass：Pass 1 (梯度) -> t1；Pass 2 (细化修复) -> t2；Pass 3 (超分) -> 屏幕
      this._ensureTargets(vw, vh, true);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.t1.fbo);
      gl.viewport(0, 0, vw, vh);
      gl.useProgram(this.p1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.u.p1.tex, 0);
      gl.uniform2f(this.u.p1.texel, 1 / vw, 1 / vh);
      gl.uniform1f(this.u.p1.clamp, prof.clamp);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.t2.fbo);
      gl.viewport(0, 0, vw, vh);
      gl.useProgram(this.p2);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.u.p2.video, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.t1.tex);
      gl.uniform1i(this.u.p2.grad, 1);
      gl.uniform2f(this.u.p2.texel, 1 / vw, 1 / vh);
      gl.uniform1f(this.u.p2.thin, prof.thin);
      gl.uniform1f(this.u.p2.deblur, prof.deblur);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, dstW, dstH);
      gl.useProgram(this.p3);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.t2.tex);
      gl.uniform1i(this.u.p3.restored, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.t1.tex);
      gl.uniform1i(this.u.p3.grad, 1);
      gl.uniform2f(this.u.p3.srcSize, vw, vh);
      gl.uniform2f(this.u.p3.dstSize, dstW, dstH);
      gl.uniform1f(this.u.p3.sharp, prof.sharp);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindVertexArray(null);
    if (this.stats.framesRendered < 3) {
      const err = gl.getError();
      if (err !== gl.NO_ERROR) this.stats.lastError = 'GL_ERR_0x' + err.toString(16);
    }
    this.stats.framesRendered++;
    this.stats.skipReason = '';
    this.stats.lastPassCount = prof.passes;
    this.stats.lastRenderMs = Math.round((performance.now() - tStart) * 100) / 100;
    this.stats.srcW = vw;
    this.stats.srcH = vh;
    this.stats.dstW = dstW;
    this.stats.dstH = dstH;
    return true;
  }

  destroy() {
    this.stop();
    const gl = this.gl;
    if (!gl) return;
    try {
      if (this.t1) { gl.deleteTexture(this.t1.tex); gl.deleteFramebuffer(this.t1.fbo); }
      if (this.t2) { gl.deleteTexture(this.t2.tex); gl.deleteFramebuffer(this.t2.fbo); }
      if (this.videoTex) gl.deleteTexture(this.videoTex);
      if (this.pFast) gl.deleteProgram(this.pFast);
      if (this.p1) gl.deleteProgram(this.p1);
      if (this.p2) gl.deleteProgram(this.p2);
      if (this.p3) gl.deleteProgram(this.p3);
      if (this.vao) gl.deleteVertexArray(this.vao);
    } catch {}
    this.gl = null;
  }
}