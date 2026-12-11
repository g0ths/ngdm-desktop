// electron/preload.cjs —— 渲染进程桥接
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, arg) => ipcRenderer.invoke(ch, arg);

// ---------------- 共享纹理接收器 ----------------
// setSharedTextureReceiver 是渲染进程 API，必须在 preload 里注册。
// 收到 VideoFrame 后转给页面里的 canvas 绘制。
let receiverReady = false;
let swListener = null;
const pendingFrames = [];

function ensureReceiver() {
  if (receiverReady) return;
  try {
    const { sharedTexture } = require('electron');
    if (!sharedTexture || typeof sharedTexture.setSharedTextureReceiver !== 'function') {
      console.warn('[ngdm] setSharedTextureReceiver 不可用');
      return;
    }
    sharedTexture.setSharedTextureReceiver(async (data) => {
      const imported = data?.importedSharedTexture;
      if (!imported) return;
      try {
        const vf = imported.getVideoFrame();
        if (window.__ngdmOnFrame) {
          window.__ngdmOnFrame(vf);
        } else {
          if (pendingFrames.length < 2) pendingFrames.push(vf);
          else vf.close?.();
        }
      } catch (e) {
        console.warn('[ngdm] getVideoFrame 失败:', e.message);
      } finally {
        try { imported.release?.(); } catch {}
      }
    });
    receiverReady = true;
  } catch (e) {
    console.warn('[ngdm] 注册接收器失败:', e.message);
  }
}

ensureReceiver();

contextBridge.exposeInMainWorld('ngdm', {
  info: () => invoke('ngdm:info'),
  surfaceDiag: () => invoke('ngdm:surface-diag'),

  open: (opts) => invoke('ngdm:open', opts || {}),
  play: (opts) => invoke('ngdm:play', opts),
  stopMpv: () => invoke('ngdm:stop-mpv'),
  close: () => invoke('ngdm:close'),

  cmd: (command) => invoke('ngdm:cmd', { command }),
  probeLines: (lines, referer) => invoke('ngdm:probe-lines', { lines, referer }),
  mpvStats: () => invoke('ngdm:mpv-stats'),
  frameStep: (dir = 1) => invoke('ngdm:frame-step', { dir }),
  get: (name) => invoke('ngdm:get', { name }),
  resize: (width, height) => invoke('ngdm:resize', { width, height }),

  setSuperResolution: (mode, computeShader = true) => invoke('ngdm:superres', { mode, computeShader }),
  setMpvCacheMode: (lowMemory) => invoke('ngdm:mpv-cache-mode', { lowMemory }),
  setMpvConfig: (cfg) => invoke('ngdm:mpv-config', cfg || {}),
  sniffMedia: (opts) => invoke('ngdm:sniff', opts),
  rulesList: () => invoke('ngdm:rules-list'),
  rulesSave: (rule) => invoke('ngdm:rules-save', { rule }),
  rulesDelete: (name) => invoke('ngdm:rules-delete', { name }),
  fetchDanmaku: (opts) => invoke('ngdm:danmaku-fetch', opts),
  importDanmaku: () => invoke('ngdm:danmaku-import'),
  importSubtitle: () => invoke('ngdm:sub-import'),
  bgmCalendar: () => invoke('ngdm:bgm-calendar'),
  traceMoe: (imageData) => invoke('ngdm:trace-moe', { imageData }),

  // Kazumi XPath 规则引擎
  rulesImportUrl: (url) => invoke('ngdm:rules-import-url', { url }),
  ruleSearch: (keyword, ruleName = '') => invoke('ngdm:rule-search', { keyword, ruleName }),
  ruleChapters: (ruleName, url) => invoke('ngdm:rule-chapters', { ruleName, url }),
  rulePlay: (spec) => invoke('ngdm:rule-play', { spec }),

  // DLNA 投屏
  dlnaDiscover: () => invoke('ngdm:dlna-discover'),
  dlnaCast: (opts) => invoke('ngdm:dlna-cast', opts),
  dlnaStop: (device) => invoke('ngdm:dlna-stop', { device }),

  // 外部播放器
  extPlayersDetect: () => invoke('ngdm:ext-players-detect'),
  extPlayerPick: () => invoke('ngdm:ext-player-pick'),
  extPlayerLaunch: (opts) => invoke('ngdm:ext-player-launch', opts),

  // 离线缓存下载器
  dlStart: (opts) => invoke('ngdm:dl-start', opts),
  dlList: () => invoke('ngdm:dl-list'),
  dlCancel: (id) => invoke('ngdm:dl-cancel', { id }),
  dlDelete: (id) => invoke('ngdm:dl-delete', { id }),
  dlDanmaku: (id) => invoke('ngdm:dl-danmaku', { id }),
  onDlProgress: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_e, task) => fn(task);
    ipcRenderer.on('ngdm:dl-progress', listener);
    return () => ipcRenderer.removeListener('ngdm:dl-progress', listener);
  },
  setInterpolation: (enable, opts) => invoke('ngdm:memc', { enable, opts }),
  resetEnhance: () => invoke('ngdm:reset'),

  onMpvEvent: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_e, evt) => fn(evt);
    ipcRenderer.on('ngdm:mpv-event', listener);
    return () => ipcRenderer.removeListener('ngdm:mpv-event', listener);
  },

  api: (action, params) => invoke('ngdm:api', { action, params }),
  // BT 种子在线播放（TorrServer + animes.garden）
  btEnv: () => invoke('ngdm:bt-env'),
  btSearch: (opts) => invoke('ngdm:bt-search', opts || {}),
  btAdd: (magnet) => invoke('ngdm:bt-add', { magnet }),
  btStatus: (hash) => invoke('ngdm:bt-status', { hash }),
  btDrop: (hash) => invoke('ngdm:bt-drop', { hash }),
  tmdbHero: (name) => invoke('ngdm:tmdb-hero', { name }),
  oxfunHero: (name) => invoke('ngdm:oxfun-hero', { name }),
  oxfunHeroList: () => invoke('ngdm:oxfun-hero-list'),
  winMinimize: () => invoke('ngdm:win-min'),
  winMaximize: () => invoke('ngdm:win-max'),
  winClose: () => invoke('ngdm:win-close'),
  winSetPin: (flag) => invoke('ngdm:win-pin', { flag }),
  winSetRemember: (flag) => invoke('ngdm:win-remember', { flag }),

  // ---------------- BT 种子（animes.garden 搜索 + TorrServer 播放）----------------
  btEnv: () => invoke('ngdm:bt-env'),
  btSearch: (opts) => invoke('ngdm:bt-search', opts || {}),
  btAdd: (magnet) => invoke('ngdm:bt-add', { magnet }),
  btStatus: (hash) => invoke('ngdm:bt-status', { hash }),
  btDrop: (hash) => invoke('ngdm:bt-drop', { hash }),

  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
});

// 帧回调通道：页面通过这个接收 VideoFrame
contextBridge.exposeInMainWorld('ngdmFrameBus', {
  setHandler: (fn) => {
    window.__ngdmOnFrame = fn;
    if (!fn) {
      while (pendingFrames.length) {
        const vf = pendingFrames.shift();
        try { vf.close?.(); } catch {}
      }
      return;
    }
    while (pendingFrames.length) {
      const vf = pendingFrames.shift();
      try { fn(vf); } catch { try { vf.close?.(); } catch {} }
    }
  },
  isReceiverReady: () => receiverReady,
  setSoftwareHandler: (fn) => {
    if (swListener) {
      ipcRenderer.removeListener('ngdm:sw-frame', swListener);
      swListener = null;
    }
    if (typeof fn === 'function') {
      swListener = (_e, frame) => { try { fn(frame); } catch {} };
      ipcRenderer.on('ngdm:sw-frame', swListener);
    }
  },
});
