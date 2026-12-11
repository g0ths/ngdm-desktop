/* 南瓜动漫 · yzmplayer 播放器桥接
 * 只替换播放页 .gp-player 里的画面为 /player/（yzmplayer）iframe，
 * 站点的选集 / 播放源 / 关联推荐等 UI 全部保留。
 */
(function () {
  if (window.__NGDM_YZM_BRIDGE__) return;
  window.__NGDM_YZM_BRIDGE__ = true;

  var CAPTURE_TTL = 3000;   // 清单地址的新鲜期（ms）
  var lastManifest = null;  // { url, ts }
  var armed = true;         // 是否等待新一轮媒体挂载
  var mounted = null;       // { el, url, wrap }
  var guardTimer = 0;
  var loadingEl = null;     // 加载等待层（封面 + 南瓜动画）
  var loadingTick = 0;
  var playTick = 0;
  var posterKey = '';

  // 隐藏站点原生播放器画面与浮层，避免双份流量 / 错误提示盖住 iframe
  var style = document.createElement('style');
  style.textContent =
    '.gp-player.ngdm-yzm-on>video,' +
    '.gp-player.ngdm-yzm-on>.pl-loading,' +
    '.gp-player.ngdm-yzm-on>.pl-bufhint,' +
    '.gp-player.ngdm-yzm-on>.pl-error{visibility:hidden!important}' +
    // 解析 / 起播期间：压掉站点自己的转圈，换封面 + 南瓜加载层
    '.gp-player.ngdm-loading-on>.pl-loading,' +
    '.gp-player.ngdm-loading-on>.pl-bufhint,' +
    '.gp-player.ngdm-loading-on>.pl-error{visibility:hidden!important}' +
    '.ngdm-load{position:absolute;left:0;top:0;width:100%;height:100%;z-index:60;' +
    'background:#0b0b12 center/cover no-repeat;display:flex;align-items:center;justify-content:center;' +
    'transition:opacity .35s ease;opacity:1}' +
    '.ngdm-load:before{content:"";position:absolute;left:0;top:0;width:100%;height:100%;' +
    'background:radial-gradient(circle at 50% 45%,rgba(0,0,0,.12),rgba(0,0,0,.62))}' +
    '.ngdm-load .box{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center}' +
    '.ngdm-load .box img{width:88px;height:88px;display:block}' +
    '.ngdm-load .box span{margin-top:8px;font-size:13px;color:rgba(255,255,255,.82);letter-spacing:.5px}' +
    '.ngdm-load.off{opacity:0;pointer-events:none}' +
    // 站点“正在解析中”的转圈换成南瓜加载图
    '.pl-loading .spin{width:96px;height:96px;border:0;border-radius:0;animation:none!important;' +
    'background:url(/player/img/loading.gif?v=20261207) center/contain no-repeat}' +
    '.loading-center .spin{width:84px;height:84px;border:0;border-radius:0;animation:none!important;' +
    'background:url(/player/img/loading.gif?v=20261207) center/contain no-repeat}' +
// 解析加载层：暗夜渐变 + 光晕 + 轨道环 + 呼吸文字（后置覆盖，保证优于旧规则）
    '.ngdm-load{background:radial-gradient(90% 70% at 50% 40%,rgba(255,122,26,.12),rgba(10,10,16,0) 62%),' +
    'radial-gradient(130% 110% at 50% 45%,#15141d 0%,#0a0a10 58%,#060608 100%) center/cover no-repeat!important}' +
    '.ngdm-load .box:before{content:"";position:absolute;left:50%;top:44px;width:230px;height:230px;' +
    'margin:-115px 0 0 -115px;border-radius:50%;pointer-events:none;' +
    'background:radial-gradient(circle,rgba(255,138,43,.18),rgba(255,138,43,0) 68%);' +
    'animation:ngdm-halo 2.8s ease-in-out infinite}' +
    '.ngdm-load .box:after{content:"";position:absolute;left:50%;top:-13px;width:114px;height:114px;' +
    'margin-left:-57px;border-radius:50%;pointer-events:none;border:1px solid rgba(255,255,255,.07);' +
    'border-top-color:rgba(255,150,60,.9);border-right-color:rgba(255,150,60,.28);' +
    'animation:ngdm-orbit 1.5s linear infinite}' +
    '.ngdm-load .box img{position:relative;z-index:1;filter:drop-shadow(0 8px 26px rgba(255,120,30,.35))}' +
    '.ngdm-load .box span{position:relative;z-index:1;margin-top:26px;font-size:14px;letter-spacing:.14em;' +
    'color:rgba(255,255,255,.9);text-shadow:0 2px 14px rgba(0,0,0,.65);' +
    'animation:ngdm-breathe 1.9s ease-in-out infinite}' +
    '.ngdm-load .box span:after{content:"首次解析通常需要几秒，请稍候";display:block;margin-top:8px;' +
    'font-size:12px;letter-spacing:0;color:rgba(255,255,255,.4);animation:none}' +
    '.pl-loading{position:absolute;left:0;top:0;right:0;bottom:0;display:flex;flex-direction:column;' +
    'align-items:center;justify-content:center;background:' +
    'radial-gradient(90% 70% at 50% 40%,rgba(255,122,26,.1),rgba(10,10,16,0) 62%),' +
    'radial-gradient(130% 110% at 50% 45%,#15141d 0%,#0a0a10 58%,#060608 100%)}' +
    '.pl-loading:before{content:"";position:absolute;left:50%;top:50%;width:260px;height:260px;' +
    'margin:-130px 0 0 -130px;border-radius:50%;pointer-events:none;' +
    'background:radial-gradient(circle,rgba(255,138,43,.16),rgba(255,138,43,0) 68%);' +
    'animation:ngdm-halo 2.8s ease-in-out infinite}' +
    '.gp-player .pl-loading .spin,.loading-center .spin{width:88px!important;height:88px!important;border:0!important;border-radius:0!important;' +
    'animation:none!important;background:url(/player/img/loading.gif?v=20261207) center/contain no-repeat!important;' +
    'filter:drop-shadow(0 8px 26px rgba(255,120,30,.35));position:relative}' +
    '.pl-loading .spin:after,.loading-center .spin:after{content:"";position:absolute;inset:-13px;' +
    'border-radius:50%;border:1px solid rgba(255,255,255,.07);border-top-color:rgba(255,150,60,.9);' +
    'border-right-color:rgba(255,150,60,.28);animation:ngdm-orbit 1.5s linear infinite}' +
    '.pl-loading span{margin-top:16px;font-size:14px;letter-spacing:.14em;color:rgba(255,255,255,.9);' +
    'text-shadow:0 2px 14px rgba(0,0,0,.65);animation:ngdm-breathe 1.9s ease-in-out infinite}' +
    '.pl-loading:after{content:"首次解析通常需要几秒，请稍候";margin-top:6px;font-size:11px;' +
    'color:rgba(255,255,255,.32)}' +
    '@keyframes ngdm-halo{0%,100%{opacity:.5;transform:scale(.94)}50%{opacity:1;transform:scale(1.04)}}' +
    '@keyframes ngdm-orbit{to{transform:rotate(360deg)}}' +
    '@keyframes ngdm-breathe{0%,100%{opacity:.72}50%{opacity:1}}' +
    '.ngdm-fo-toast{position:absolute;left:50%;top:14px;transform:translateX(-50%);z-index:70;' +
    'background:rgba(15,17,26,.88);color:#fff;font-size:12px;line-height:1.4;padding:6px 14px;' +
    'border-radius:999px;border:1px solid rgba(255,255,255,.14);box-shadow:0 4px 16px rgba(0,0,0,.35);' +
    'pointer-events:none;white-space:nowrap;max-width:90%;overflow:hidden;text-overflow:ellipsis;' +
    'transition:opacity .25s ease;opacity:1}';
  (document.head || document.documentElement).appendChild(style);

  function absUrl(u) {
    try { return new URL(u, location.href).href; } catch (e) { return u; }
  }

  // 代理地址里还原出真实目标地址
  function proxyTarget(u) {
    try {
      var x = new URL(u, location.href);
      var t = x.searchParams.get('url');
      if (t) return t;
    } catch (e) {}
    return u;
  }

  function looksPlaylist(u) {
    if (!u || typeof u !== 'string') return false;
    var t = proxyTarget(u);
    return /\.m3u8(\?|$)/i.test(t) ||
      /\/playlist/i.test(t) ||
      /aibox-hls\.php|qilin-free-hls\.php|-hls\.php/i.test(t);
  }

  function remember(u) {
    if (typeof u !== 'string' || !looksPlaylist(u)) return;
    lastManifest = { url: absUrl(u), ts: Date.now() };
    if (armed) mount(lastManifest.url);
  }

  function routeKey() {
    return String(location.hash || '');
  }

  // 统一走站点的代理，保留 Range / m3u8 重写 / 分片拖动能力
  function proxied(u, type) {
    var s = String(u);
    var hint = (type === 'hls') ? '&type=hls' : '';
    if (/\/api\/index\.php\?action=proxy/i.test(s)) {
      var au = absUrl(s);
      return (hint && au.indexOf('type=hls') === -1) ? (au + hint) : au;
    }
    return location.origin + '/api/index.php?action=proxy' + hint + '&url=' + encodeURIComponent(s);
  }

  /**
   * 站点解析接口（action=resolve）的响应里就有真实播放地址。
   *
   * iOS 上站点的 hls.js 可能完全不工作，video 根本不会触发 loadstart，
   * 只靠清单拦截会一直停在“正在解析中”。
   * 这里直接从 resolve 响应取地址挂 iframe，iPhone 也能正常播。
   */
  function fromResolve(raw, txt) {
    try {
      if (!raw || String(raw).indexOf('action=resolve') === -1 || String(raw).indexOf('__ngdm_bg=1') !== -1) return;
      var j = JSON.parse(txt);
      if (!j || !j.ok || !j.url) {
        if (routeInfo()) {
          attemptFailover('resolve_fail', (j && (j.error || j.msg)) || '解析失败');
        }
        return;
      }
      /**
       * 不再按设备能力拦掉 H.265。
       *
       * 站点自己的 React 代码里也有一道 H.265 判断，它只认 window.MediaSource，
       * iPhone（只有 ManagedMediaSource）必被拦下并弹「该集仅提供 H.265 编码…」。
       * 这里一律挂我们的播放器，由播放器自己决定用哪种引擎、失败给明确提示。
       */
      mount(proxied(j.url, j.type), j.codec, { type: j.type || '' });
    } catch (e) {}
  }

  // 1) 捕获 hls.js 通过 XHR 请求的清单地址 + 解析接口响应
  if (window.XMLHttpRequest && XMLHttpRequest.prototype && !XMLHttpRequest.prototype.__ngdmHook) {
    var xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      try { remember(u); } catch (e) {}
      try {
        if (String(u).indexOf('action=resolve') !== -1) {
          var self = this;
          var key = routeKey();
          this.addEventListener('load', function () {
            try {
              if (key === routeKey()) fromResolve(u, self.responseText);
            } catch (e) {}
          });
        }
      } catch (e) {}
      return xo.apply(this, arguments);
    };
    XMLHttpRequest.prototype.__ngdmHook = true;
  }

  // 保存原始 fetch，供后台预加载/预热使用，避免触发自身的 action=resolve 拦截器导致提前切集
  var rawFetch = window.fetch ? window.fetch.bind(window) : null;

  // 2) 捕获 fetch 请求（DASH / 解析接口等）
  if (window.fetch && !window.fetch.__ngdmHook) {
    var of = window.fetch;
    var nf = function (input) {
      var u = typeof input === 'string' ? input : (input && (input.url || input.href));
      try { remember(u); } catch (e) {}
      var p = of.apply(this, arguments);
      try {
        if (u && String(u).indexOf('action=resolve') !== -1 && p && p.then) {
          var key = routeKey();
          p.then(function (res) {
            if (!res || !res.clone || key !== routeKey()) return;
            res.clone().text()
              .then(function (txt) { fromResolve(u, txt); })
              .catch(function () {});
          }).catch(function () {});
        }
      } catch (e) {}
      return p;
    };
    nf.__ngdmHook = true;
    window.fetch = nf;
  }

  function findWrap() {
    var v = document.querySelector('.gp-player video');
    if (v) return v.closest('.gp-player');
    // 站点在桌面浏览器不支持 HEVC 时，H.265 前置校验会直接抛错、不创建 <video>。
    // 此时容器仍在，兜底挂到 .gp-player，保证我们的播放器始终能接管。
    return document.querySelector('.gp-player');
  }



  function routeInfo() {
    var h = '';
    try {
      h = decodeURIComponent((location.hash || '').replace(/^#\/?/, ''));
    } catch (e) {
      h = String(location.hash || '').replace(/^#\/?/, '');
    }
    var p = h.split('/');
    if (p[0] !== 'play' || !p[1]) return null;

    // 支持两种路由：play/<id>/<line>/<ep> 与 play/<src>/<id>/<line>/<ep>
    var id, line, ep;
    if (p.length >= 5 && /^(a|\d+)$/.test(p[3] || '')) {
      id = p[2]; line = p[3]; ep = p[4];
    } else {
      id = p[1]; line = p[2]; ep = p[3];
    }
    var m = /^(pk|mj|dmghg)__/i.exec(String(id || ''));
    var src = m ? m[1].toLowerCase() : '';
    id = String(id || '').replace(/^(pk|mj|dmghg)__/i, '');
    return {
      did: ('南瓜动漫_' + id).replace(/\//g, '_').slice(0, 60),
      dsid: String(line || 'a') + '-' + String(ep || '0'),
      raw: id,
      fullId: src ? (src + '__' + id) : id,
      src: src,
      line: String(line || '0'),
      ep: String(ep || '0')
    };
  }

  function detailRouteInfo() {
    var h = '';
    try {
      h = decodeURIComponent((location.hash || '').replace(/^#\/?/, ''));
    } catch (e) {
      h = String(location.hash || '').replace(/^#\/?/, '');
    }
    var p = h.split('/');
    if (p[0] !== 'detail' || !p[1]) return null;
    var src = '', id = '';
    if (p.length >= 3 && p[2]) {
      src = String(p[1] || '').toLowerCase();
      id = String(p[2] || '');
    } else {
      id = String(p[1] || '');
    }
    var m = /^(pk|mj|dmghg)__/i.exec(id);
    if (m) {
      if (!src) src = m[1].toLowerCase();
      id = id.replace(/^(pk|mj|dmghg)__/i, '');
    }
    if (!id) return null;
    return {
      raw: id,
      fullId: src ? (src + '__' + id) : id,
      src: src
    };
  }

  function pageTitle() {
    var n = document.querySelector('.gp-crumb-name');
    var e = document.querySelector('.gp-crumb-ep');
    var s = ((n ? n.textContent : '') + (e ? ' ' + e.textContent : '')).trim();
    return s || '南瓜动漫';
  }

  // 彻底断开站点原生视频的取流：只 pause 不释放 src 的话，
  // 站点和 iframe 会同时下载同一部片，大文件国漫会长时间卡在加载。
  function stopNativeVideo(v) {
    if (!v) return;
    try { v.pause(); } catch (e) {}
    try {
      if (v.getAttribute('src')) v.removeAttribute('src');
      v.srcObject = null;
      v.load();                       // 中止已挂起的网络请求 / MSE
    } catch (e) {}
    v.muted = true;
    v.style.visibility = 'hidden';    // React 会重置 className，这里用内联样式兜底
  }

  // 站点自己会根据 video 状态显示「正在解析中 / 播放失败」，
  // 原生视频被断开后这些提示会误报，用内联样式压掉。
  function hideOverlays(wrap) {
    if (!wrap) return;
    var els = wrap.querySelectorAll('.pl-loading,.pl-bufhint,.pl-error');
    for (var i = 0; i < els.length; i++) els[i].style.visibility = 'hidden';
  }

  /**
   * 加载等待层。
   *
   * 进播放页到出首帧之间，站点原来是一整块纯黑 + “正在解析中”转圈，
   * 观感差、也不知道在等什么。这里盖一层：
   *   · 背景铺剧集封面（detail 接口的 pic）
   *   · 中间南瓜加载动画 + “正在准备播放…”
   *   · iframe 里真正开始播放（或播放器给出错误）后淡出
   */
  var posterCache = Object.create(null);
  var detailCache = Object.create(null);
  var resolvePreCache = Object.create(null);   // playRouteHash -> { url, codec, lineName, ts }
  var preloadedRoutes = Object.create(null);   // curRouteHash -> true
  var preloadedDetails = Object.create(null);  // detailKey -> ts
  var nextPreloadTimer = 0;
  var PRECACHE_TTL = 15 * 60 * 1000;           // 预解析缓存 15 分钟
  var DETAIL_PRELOAD_TTL = 5 * 60 * 1000;      // 详情页预热去重 5 分钟

  // 多线路自动容灾状态（单集维度，避免无限死循环）
  var failoverState = {
    epKey: '',
    triedLines: Object.create(null),
    triedNames: [],
    activeLineIdx: -1,
    activeLineName: '',
    busy: false
  };
  var failoverToastEl = null;
  var failoverToastTimer = 0;

  function resetFailoverState(epKey) {
    failoverState = {
      epKey: epKey || '',
      triedLines: Object.create(null),
      triedNames: [],
      activeLineIdx: -1,
      activeLineName: '',
      busy: false
    };
  }

  function showFailoverToast(text) {
    try {
      var wrap = findWrap();
      if (!wrap) return;
      if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
      if (!failoverToastEl || failoverToastEl.parentNode !== wrap) {
        if (failoverToastEl && failoverToastEl.parentNode) {
          try { failoverToastEl.parentNode.removeChild(failoverToastEl); } catch (e) {}
        }
        failoverToastEl = document.createElement('div');
        failoverToastEl.className = 'ngdm-fo-toast';
        wrap.appendChild(failoverToastEl);
      }
      failoverToastEl.textContent = text;
      failoverToastEl.style.opacity = '1';
      if (failoverToastTimer) clearTimeout(failoverToastTimer);
      failoverToastTimer = setTimeout(function () {
        if (failoverToastEl) failoverToastEl.style.opacity = '0';
      }, 3600);
    } catch (e) {}
  }

  function getActiveDomLineInfo() {
    var idx = -1, name = '';
    try {
      var tabs = document.querySelectorAll('.gp-src-tab');
      for (var i = 0; i < tabs.length; i++) {
        if (tabs[i].classList.contains('on')) {
          idx = i;
          name = (tabs[i].textContent || '').replace(/HLS$/i, '').trim();
          break;
        }
      }
      if (!name) {
        var val = document.querySelector('.gp-info-line .gp-value');
        if (val) name = (val.textContent || '').trim();
      }
    } catch (e) {}
    return { idx: idx, name: name };
  }

  function getActiveDomEpInfo(fallbackEp) {
    var idx = -1, label = '';
    try {
      var eps = document.querySelectorAll('.gp-ep');
      for (var i = 0; i < eps.length; i++) {
        if (eps[i].classList.contains('on')) {
          idx = i;
          label = (eps[i].textContent || '').trim();
          break;
        }
      }
      if (!label) {
        var crumb = document.querySelector('.gp-crumb-ep');
        if (crumb) label = (crumb.textContent || '').replace(/^[·\s]+/, '').trim();
      }
    } catch (e) {}
    if (idx < 0) {
      var fb = parseInt(fallbackEp, 10);
      idx = isNaN(fb) ? 0 : fb;
    }
    return { idx: idx, label: label };
  }

  function ensureDetail(info) {
    var key = info.src + '|' + info.raw;
    if (detailCache[key]) return Promise.resolve(detailCache[key]);
    var q = '/api/index.php?action=detail&id=' + encodeURIComponent(info.raw) +
      (info.src ? '&src=' + encodeURIComponent(info.src) : '');
    var _f = rawFetch || window.fetch;
    return _f(q, { credentials: 'omit' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.vod) detailCache[key] = j.vod;
        return j && j.vod ? j.vod : null;
      })
      .catch(function () { return null; });
  }

  function fetchPoster(info, key) {
    if (posterCache[key]) {
      if (loadingEl && loadingEl.getAttribute('data-key') === key) {
        loadingEl.style.backgroundImage = 'url("' + posterCache[key] + '")';
      }
      return;
    }
    ensureDetail(info).then(function (vod) {
      var pic = vod && vod.pic;
      if (!pic) return;
      var u = /^http:\/\//i.test(pic) ? '/api/index.php?action=img&url=' + encodeURIComponent(pic) : pic;
      posterCache[key] = u;
      var img = new Image();
      img.onload = function () {
        if (loadingEl && loadingEl.getAttribute('data-key') === key) {
          loadingEl.style.backgroundImage = 'url("' + u + '")';
        }
      };
      img.src = u;
    });
  }

  function nextRouteHashFromCurrent() {
    var h = String(location.hash || '');
    var m = /^(#\/?play\/(?:[^/]+\/)?[^/]+\/\d+\/)(\d+)(\/?.*)$/.exec(h);
    if (!m) return '';
    return m[1] + String(parseInt(m[2], 10) + 1) + (m[3] || '');
  }

  function warmServerPlaylist(rawUrl) {
    if (!rawUrl || !looksPlaylist(rawUrl)) return;
    var realUrl = proxyTarget(rawUrl);
    if (!/^https?:\/\//i.test(realUrl)) return;
    try {
      var pfUrl = '/api/index.php?action=prefetch&count=3&url=' + encodeURIComponent(realUrl);
      var _f = rawFetch || window.fetch;
      _f(pfUrl, { credentials: 'omit' }).catch(function () {});
    } catch (e) {}
  }

  /**
   * VidKit 下一集后台预加载：
   *   1. 从剧集详情中定位下一集源地址；
   *   2. 若需解析则静默调用 action=resolve 并缓存结果；
   *   3. 通知后端 action=prefetch 预热下一集的 m3u8 + AES 密钥 + 前 3 个 TS 分片，
   *      用户切下一集时直接秒开。
   */
  function buildPlayCacheKeys(info, lineIdx, epIdx) {
    var keys = [];
    var ids = [info.raw];
    if (info.fullId && info.fullId !== info.raw) ids.push(info.fullId);
    var lines = [String(lineIdx), 'a'];
    for (var i = 0; i < ids.length; i++) {
      var encId = encodeURIComponent(ids[i]);
      for (var j = 0; j < lines.length; j++) {
        keys.push('#/play/' + ids[i] + '/' + lines[j] + '/' + epIdx);
        keys.push('#play/' + ids[i] + '/' + lines[j] + '/' + epIdx);
        if (encId !== ids[i]) {
          keys.push('#/play/' + encId + '/' + lines[j] + '/' + epIdx);
          keys.push('#play/' + encId + '/' + lines[j] + '/' + epIdx);
        }
        if (info.src) {
          keys.push('#/play/' + info.src + '/' + ids[i] + '/' + lines[j] + '/' + epIdx);
          keys.push('#play/' + info.src + '/' + ids[i] + '/' + lines[j] + '/' + epIdx);
        }
      }
    }
    return keys;
  }

  function cacheResolvedPlay(cacheKeys, entry) {
    for (var i = 0; i < cacheKeys.length; i++) {
      resolvePreCache[cacheKeys[i]] = entry;
    }
  }

  function preloadEpisodeTarget(info, lineIdx, epIdx, extraKeys) {
    ensureDetail(info).then(function (vod) {
      if (!vod || !Array.isArray(vod.lines) || !vod.lines.length) return;
      var lIdx = (lineIdx >= 0 && lineIdx < vod.lines.length) ? lineIdx : 0;
      var lineObj = vod.lines[lIdx];
      var eps = lineObj && (lineObj.episodes || lineObj.eps);
      if (!Array.isArray(eps) || !eps.length) return;
      var eIdx = (epIdx >= 0 && epIdx < eps.length) ? epIdx : 0;
      if (!eps[eIdx] || !eps[eIdx].url) return;
      var rawEpUrl = String(eps[eIdx].url).trim();
      if (!rawEpUrl) return;
      var lineName = (lineObj.from || ('线路' + (lIdx + 1)));
      var keys = buildPlayCacheKeys(info, lIdx, eIdx);
      if (extraKeys && extraKeys.length) keys = keys.concat(extraKeys);

      // 直链 m3u8（如 GiriGiri）：直接缓存并预热服务端前 3 个分片
      if (/^https?:\/\//i.test(rawEpUrl) && looksPlaylist(rawEpUrl)) {
        cacheResolvedPlay(keys, { url: proxied(rawEpUrl), codec: '', lineName: lineName, ts: Date.now() });
        warmServerPlaylist(rawEpUrl);
        return;
      }

      // 需经 action=resolve 解析的线路（dmghg / pk / mj）
      var rq = '/api/index.php?action=resolve&__ngdm_bg=1&url=' + encodeURIComponent(rawEpUrl) +
        (info.src && info.src !== 'dmghg' ? '&src=' + encodeURIComponent(info.src) : '');
      var _f = rawFetch || window.fetch;
      _f(rq, { credentials: 'omit' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.ok || !j.url) return;
          cacheResolvedPlay(keys, {
            url: proxied(j.url, j.type),
            codec: j.codec || '',
            type: j.type || '',
            lineName: lineName,
            ts: Date.now()
          });
          warmServerPlaylist(j.url);
        })
        .catch(function () {});
    });
  }

  /**
   * 详情页即刻后台预热（借鉴 guoapp 详情页预缓冲续播集）：
   * 打开详情页时立刻读取 pk-hist 续播记录（无记录则预热第 1 集），
   * 在用户浏览简介的 2~3 秒内提前完成解析并预热服务端首段分片，点播放直接秒开。
   */
  function getResumeFromHistory(info) {
    try {
      var raw = localStorage.getItem('pk-hist');
      if (!raw) return { lineIdx: 0, epIdx: 0 };
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return { lineIdx: 0, epIdx: 0 };
      for (var i = 0; i < arr.length; i++) {
        var it = arr[i];
        if (!it) continue;
        var idStr = String(it.id || '');
        if (idStr === info.fullId || idStr === info.raw || idStr.replace(/^(pk|mj|dmghg)__/i, '') === info.raw) {
          return {
            lineIdx: Number.isFinite(Number(it.line)) ? Math.max(0, parseInt(it.line, 10)) : 0,
            epIdx: Number.isFinite(Number(it.ep)) ? Math.max(0, parseInt(it.ep, 10)) : 0
          };
        }
      }
    } catch (e) {}
    return { lineIdx: 0, epIdx: 0 };
  }

  function preloadDetailPage() {
    var dInfo = detailRouteInfo();
    if (!dInfo) return;
    var dKey = dInfo.src + '|' + dInfo.raw;
    if (preloadedDetails[dKey] && (Date.now() - preloadedDetails[dKey]) < DETAIL_PRELOAD_TTL) return;
    preloadedDetails[dKey] = Date.now();
    var target = getResumeFromHistory(dInfo);
    preloadEpisodeTarget(dInfo, target.lineIdx, target.epIdx, []);
  }

  function preloadNextEpisode() {
    var curKey = routeKey();
    if (!curKey || preloadedRoutes[curKey]) return;
    var info = routeInfo();
    if (!info || !/^\d+$/.test(info.ep)) return;
    var nextKey = nextRouteHashFromCurrent();
    preloadedRoutes[curKey] = true;
    var lineIdx = failoverState.activeLineIdx >= 0
      ? failoverState.activeLineIdx
      : (/^\d+$/.test(info.line) ? parseInt(info.line, 10) : Math.max(0, getActiveDomLineInfo().idx));
    var nextEpIdx = parseInt(info.ep, 10) + 1;
    preloadEpisodeTarget(info, lineIdx, nextEpIdx, nextKey ? [nextKey] : []);
  }

  /**
   * 多线路自动容灾切换（借鉴 guoapp Issue #160）：
   * 当前线路解析失败或播放器报致命错误时，自动按顺序尝试同剧同一集的其他备用线路，
   * 避免用户反复手动点换源；全部线路耗尽后通知播放器展示最终报错与诊断日志。
   */
  function notifyFailoverExhausted() {
    failoverState.busy = false;
    var sent = false;
    try {
      if (mounted && mounted.el && mounted.el.contentWindow) {
        mounted.el.contentWindow.postMessage({
          type: 'ngdm:failover-exhausted',
          tried: failoverState.triedNames.slice()
        }, '*');
        sent = true;
      }
    } catch (e) {}
    if (!sent) fadeLoading();
  }

  function attemptFailover(reason, detail) {
    var info = routeInfo();
    if (!info) return;
    var epKey = info.src + '|' + info.raw + '|' + info.ep;
    if (failoverState.epKey !== epKey) resetFailoverState(epKey);
    if (failoverState.busy) return;
    failoverState.busy = true;

    var startRoute = routeKey();
    var epIdx = /^\d+$/.test(info.ep) ? parseInt(info.ep, 10) : 0;
    var domLine = getActiveDomLineInfo();
    var curLineIdx = failoverState.activeLineIdx >= 0
      ? failoverState.activeLineIdx
      : (/^\d+$/.test(info.line) ? parseInt(info.line, 10) : (domLine.idx >= 0 ? domLine.idx : 0));

    ensureDetail(info).then(function (vod) {
      if (routeKey() !== startRoute || !routeInfo()) { failoverState.busy = false; return; }
      if (!vod || !Array.isArray(vod.lines) || vod.lines.length < 2) {
        if (vod && Array.isArray(vod.lines) && vod.lines[curLineIdx]) {
          var onlyName = vod.lines[curLineIdx].from || ('线路' + (curLineIdx + 1));
          if (failoverState.triedNames.indexOf(onlyName) === -1) failoverState.triedNames.push(onlyName);
        }
        notifyFailoverExhausted();
        return;
      }

      // 标记当前失败线路
      failoverState.triedLines[curLineIdx] = true;
      var curLineObj = vod.lines[curLineIdx];
      var curName = (curLineObj && curLineObj.from) || domLine.name || ('线路' + (curLineIdx + 1));
      if (failoverState.triedNames.indexOf(curName) === -1) failoverState.triedNames.push(curName);
      var curEps = curLineObj && (curLineObj.episodes || curLineObj.eps);
      var curEpTitle = (Array.isArray(curEps) && curEps[epIdx] && curEps[epIdx].name) ? String(curEps[epIdx].name).trim() : '';

      var tryNextCandidate = function () {
        var candIdx = -1;
        var candEp = null;
        for (var i = 0; i < vod.lines.length; i++) {
          if (failoverState.triedLines[i]) continue;
          var lo = vod.lines[i];
          var eps = lo && (lo.episodes || lo.eps);
          if (!Array.isArray(eps) || !eps.length) {
            failoverState.triedLines[i] = true;
            continue;
          }
          var picked = eps[epIdx] || null;
          if (!picked && curEpTitle) {
            for (var k = 0; k < eps.length; k++) {
              if (eps[k] && String(eps[k].name || '').trim() === curEpTitle) { picked = eps[k]; break; }
            }
          }
          if (picked && picked.url) {
            candIdx = i;
            candEp = picked;
            break;
          }
          failoverState.triedLines[i] = true;
        }

        if (candIdx < 0 || !candEp) {
          notifyFailoverExhausted();
          return;
        }

        failoverState.triedLines[candIdx] = true;
        var candName = (vod.lines[candIdx] && vod.lines[candIdx].from) || ('线路' + (candIdx + 1));
        if (failoverState.triedNames.indexOf(candName) === -1) failoverState.triedNames.push(candName);
        showFailoverToast('线路异常，正在切换备用线路：' + candName + '…');

        var candRaw = String(candEp.url).trim();
        var mountBackup = function (finalUrl, codec, stype) {
          var nowInfo = routeInfo();
          if (!nowInfo || (nowInfo.src + '|' + nowInfo.raw + '|' + nowInfo.ep) !== epKey) {
            failoverState.busy = false;
            return;
          }
          failoverState.activeLineIdx = candIdx;
          failoverState.activeLineName = candName;
          failoverState.busy = false;
          var foText = '已自动切换备用线路：' + candName;
          showFailoverToast(foText);
          mount(finalUrl, codec || '', { lineName: candName, failoverText: foText, type: stype || '' });
          warmServerPlaylist(finalUrl);
        };

        if (/^https?:\/\//i.test(candRaw) && looksPlaylist(candRaw)) {
          mountBackup(proxied(candRaw), '');
          return;
        }

        var rq = '/api/index.php?action=resolve&__ngdm_bg=1&url=' + encodeURIComponent(candRaw) +
          (info.src && info.src !== 'dmghg' ? '&src=' + encodeURIComponent(info.src) : '');
        var _f = rawFetch || window.fetch;
        _f(rq, { credentials: 'omit' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (j && j.ok && j.url) {
              mountBackup(proxied(j.url, j.type), j.codec || '', j.type || '');
            } else {
              tryNextCandidate();
            }
          })
          .catch(function () {
            tryNextCandidate();
          });
      };

      tryNextCandidate();
    });
  }

  /**
   * 查找父页面 React SPA 中的「下一集」按钮（兼容选集列表与底部下一集按钮）。
   */
  function findNextEpisodeBtn() {
    var btns = document.querySelectorAll('button, a');
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || '').trim();
      if (t === '下一集' && !btns[i].disabled && btns[i].offsetParent !== null) {
        return btns[i];
      }
    }
    var active = document.querySelector('.gp-ep.active, .gp-ep.on, .ep-btn.active, [class*="ep"].active');
    if (active && active.nextElementSibling && !active.nextElementSibling.disabled) {
      return active.nextElementSibling;
    }
    return null;
  }

  function fadeLoading() {
    if (playTick) { clearInterval(playTick); playTick = 0; }
    var el = loadingEl;
    if (el && !el.classList.contains('off')) {
      el.classList.add('off');
      setTimeout(function () {
        if (el && el.parentNode) { try { el.parentNode.removeChild(el); } catch (e) {} }
        if (loadingEl === el) loadingEl = null;
      }, 400);
    }
  }

  function watchPlayback() {
    if (playTick) return;
    var t0 = Date.now();
    playTick = setInterval(function () {
      if (!loadingEl) { clearInterval(playTick); playTick = 0; return; }
      // React 重渲染把层带走时挂回去
      var wrap = findWrap();
      if (wrap && !loadingEl.isConnected) wrap.appendChild(loadingEl);
      var started = false;
      try {
        var ifr = mounted && mounted.el;
        var doc = ifr && ifr.contentDocument;
        if (doc) {
          var v = doc.querySelector('video');
          if (v && v.readyState >= 2 && (v.currentTime > 0.05 || !v.paused)) started = true;
          // 播放器已移除 loading-box：要么起播了，要么给了明确错误，都该把层收掉
          if (!started && !doc.getElementById('loading-box') && doc.body && doc.body.children.length) {
            if (!v || v.error) started = true;
          }
        }
      } catch (e) {}
      if (started || Date.now() - t0 > 30000) fadeLoading();
    }, 400);
  }

  function showLoading() {
    var info = routeInfo();
    if (!info) return;
    if (loadingTick) { clearInterval(loadingTick); loadingTick = 0; }
    var tries = 0;
    var arm = function () {
      var wrap = findWrap();
      if (!wrap) {
        if (++tries > 40) { clearInterval(loadingTick); loadingTick = 0; }
        return false;
      }
      if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
      wrap.classList.add('ngdm-loading-on');
      if (!loadingEl || loadingEl.parentNode !== wrap) {
        if (loadingEl && loadingEl.parentNode) {
          try { loadingEl.parentNode.removeChild(loadingEl); } catch (e) {}
        }
        var el = document.createElement('div');
        el.className = 'ngdm-load';
        el.innerHTML = '<div class="box"><img src="/player/img/loading.gif?v=20261207" alt=""><span>正在准备播放…</span></div>';
        wrap.appendChild(el);
        loadingEl = el;
      }
      var key = info.src + '|' + info.raw;
      loadingEl.setAttribute('data-key', key);
      if (posterKey !== key) { posterKey = key; fetchPoster(info, key); }
      watchPlayback();
      clearInterval(loadingTick);
      loadingTick = 0;
      return true;
    };
    if (!arm()) loadingTick = setInterval(arm, 200);
  }

  function clearLoading() {
    if (loadingTick) { clearInterval(loadingTick); loadingTick = 0; }
    if (playTick) { clearInterval(playTick); playTick = 0; }
    posterKey = '';
    if (loadingEl) {
      if (loadingEl.parentNode) { try { loadingEl.parentNode.removeChild(loadingEl); } catch (e) {} }
      loadingEl = null;
    }
    var wraps = document.querySelectorAll('.gp-player.ngdm-loading-on');
    for (var i = 0; i < wraps.length; i++) wraps[i].classList.remove('ngdm-loading-on');
  }

  function mount(url, codec, opts) {
    var wrap = findWrap();
    if (!wrap || !url) return;
    if (mounted && mounted.el && mounted.el.parentNode === wrap && mounted.url === url) {
      guard();
      return;
    }
    armed = false;

    var v = wrap.querySelector('video');
    if (v) {
      stopNativeVideo(v);
    }

    var info = routeInfo() || { did: '南瓜动漫', dsid: 'ep-0', ep: '0' };
    var domEpNow = getActiveDomEpInfo(info.ep);
    // 严格按「剧集ID + 真实当前集数」生成进度/弹幕标识（React 选集不改 hash 时也不串集，同集换源共享）
    var realDsid = 'ep-' + domEpNow.idx;

    /**
     * MacPlayer 风格：播放参数打包成 base64(JSON) 放进 player_aaaa，
     * 字段与 MacCMS 对齐，播放器页统一解码，不再散落地传 GET 参数。
     */
    var hasNext = !!findNextEpisodeBtn();
    var domLineNow = getActiveDomLineInfo();
    var curLineName = (opts && opts.lineName) || failoverState.activeLineName || domLineNow.name || '';
    var curFailoverText = (opts && opts.failoverText) || '';
    var payload = {
      flag: 'play',
      encrypt: 0,
      url: url,
      from: codec || '',
      server: ((opts && opts.type === 'hls') || looksPlaylist(url) || url.indexOf('type=hls') !== -1) ? 'hls' : 'auto',
      note: pageTitle(),
      id: info.did,
      sid: realDsid,
      nid: '',
      link_next: hasNext ? 'ngdm-next' : '',
      line: curLineName,
      failover: curFailoverText
    };
    var pa = '';
    try {
      pa = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    } catch (e) {
      pa = '';
    }
    var q = pa
      ? 'player_aaaa=' + encodeURIComponent(pa)
      : 'url=' + encodeURIComponent(url) + '&did=' + encodeURIComponent(info.did) +
        '&dsid=' + encodeURIComponent(realDsid);

    var ifr = document.createElement('iframe');
    ifr.id = 'buffer';
    ifr.className = 'ngdm-yzm-frame';
    ifr.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; encrypted-media');
    ifr.setAttribute('allowfullscreen', 'true');
    ifr.setAttribute('frameborder', '0');
    ifr.setAttribute('scrolling', 'no');
    ifr.setAttribute('title', '南瓜动漫播放器');
    ifr.src = '/player/?' + q;
    ifr.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;border:0;outline:none;box-sizing:border-box;z-index:40;background:#000;display:block;';

    if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
    wrap.classList.add('ngdm-yzm-on');
    wrap.appendChild(ifr);

    if (mounted && mounted.el && mounted.el.parentNode) {
      try { mounted.el.parentNode.removeChild(mounted.el); } catch (e) {}
    }
    mounted = { el: ifr, url: url, codec: codec || '', wrap: wrap };
    if (nextPreloadTimer) { clearTimeout(nextPreloadTimer); nextPreloadTimer = 0; }
    nextPreloadTimer = setTimeout(function () { preloadNextEpisode(); }, 35000);
    guard();
  }

  function guard() {
    if (guardTimer) {
      clearInterval(guardTimer);
      guardTimer = 0;
    }
    var tick = function () {
      if (!mounted) return;
      /**
       * 站点解析失败时 React 会重渲染播放器容器，把我们的 iframe 一起带走。
       * 这里检测 iframe 掉线后重新挂回当前容器（站点错误提示同时被压掉）。
       */
      if (mounted.el && !mounted.el.isConnected) {
        var w = findWrap();
        if (w) {
          mounted.wrap = w;
          if (getComputedStyle(w).position === 'static') w.style.position = 'relative';
          w.classList.add('ngdm-yzm-on');
          w.appendChild(mounted.el);
        }
      }
      hideOverlays(mounted.wrap);
      var v = mounted.wrap && mounted.wrap.querySelector('video');
      if (!v) return;
      // React 重新渲染后可能把 src 挂回来，这里再断一次
      if (v.getAttribute('src') || v.srcObject) {
        stopNativeVideo(v);
      } else {
        v.muted = true;
        v.style.visibility = 'hidden';
        if (!v.paused) {
          try { v.pause(); } catch (e) {}
        }
      }
    };
    tick();
    guardTimer = setInterval(tick, 800);
  }

  function reset() {
    armed = true;
    if (nextPreloadTimer) { clearTimeout(nextPreloadTimer); nextPreloadTimer = 0; }
    clearLoading();
    if (mounted) {
      if (mounted.wrap) mounted.wrap.classList.remove('ngdm-yzm-on');
      if (mounted.el && mounted.el.parentNode) {
        try { mounted.el.parentNode.removeChild(mounted.el); } catch (e) {}
      }
      mounted = null;
    }
    if (guardTimer) {
      clearInterval(guardTimer);
      guardTimer = 0;
    }
  }

  // 站点原生 <video> 挂载新片源时触发（mp4 直连 / MSE 的 blob）
  document.addEventListener('loadstart', function (e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO' || !v.closest || !v.closest('.gp-player')) return;
    var src = '';
    try { src = v.currentSrc || v.getAttribute('src') || v.src || ''; } catch (err) {}
    if (src && !/^blob:/i.test(src)) {
      mount(absUrl(src));
      return;
    }
    // MSE：清单刚被捕获过就直接用，否则等下一轮捕获
    if (lastManifest && Date.now() - lastManifest.ts < CAPTURE_TTL) {
      mount(lastManifest.url);
    } else {
      armed = true;
    }
  }, true);

  function tryMountFromPreCache() {
    var rk = routeKey();
    var hit = resolvePreCache[rk];
    if (!hit || (Date.now() - hit.ts) > PRECACHE_TTL) return;
    var tries = 0;
    var kick = function () {
      if (routeKey() !== rk) return;
      if (mounted && mounted.url === hit.url) return;
      if (findWrap()) {
        mount(hit.url, hit.codec, { lineName: hit.lineName || '', type: hit.type || '' });
        return;
      }
      if (++tries < 25) setTimeout(kick, 120);
    };
    kick();
  }

  var onRouteChange = function () {
    reset();
    var pInfo = routeInfo();
    if (pInfo) {
      resetFailoverState(pInfo.src + '|' + pInfo.raw + '|' + pInfo.ep);
      showLoading();
      tryMountFromPreCache();
    } else if (detailRouteInfo()) {
      preloadDetailPage();
    }
  };
  window.addEventListener('hashchange', onRouteChange);
  window.addEventListener('popstate', onRouteChange);

  // 响应播放器 iframe 发出的下一集 / 重载指令
  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'ngdm:preload-next') {
      preloadNextEpisode();
    } else if (d.type === 'ngdm:play-fail') {
      attemptFailover(d.reason || 'play_fail', d.detail || '');
    } else if (d.type === 'ngdm:next') {
      var nb = findNextEpisodeBtn();
      if (nb) {
        try { nb.click(); } catch (e) {}
      }
    } else if (d.type === 'ngdm:reload') {
      if (mounted && mounted.url) {
        var u = mounted.url, c = mounted.codec || '';
        mounted.url = '';
        mount(u, c);
      } else {
        location.reload();
      }
    }
  });

  // 播放页快捷键（父页面焦点下同步支持：空格暂停、长按右方向键 2x 倍速、短按快进退 10 秒、F 全屏、M 静音、D 弹幕、N 下一集）
  var pBoostTimer = 0, pBoosting = false, pPrevRate = 1.0;
  document.addEventListener('keydown', function (ev) {
    if (!mounted || !mounted.el) return;
    var tag = (ev.target && ev.target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (ev.target && ev.target.isContentEditable)) return;
    try {
      var doc = mounted.el.contentDocument;
      var v = doc && doc.querySelector('video');
      if (ev.key === ' ' && v) {
        ev.preventDefault();
        if (v.paused) v.play(); else v.pause();
      } else if (ev.key === 'ArrowRight' && v) {
        ev.preventDefault();
        if (ev.repeat) return;
        pBoosting = false;
        if (pBoostTimer) clearTimeout(pBoostTimer);
        pBoostTimer = setTimeout(function () {
          if (!v.paused) {
            pBoosting = true;
            pPrevRate = v.playbackRate || 1.0;
            v.playbackRate = 2.0;
            var h = doc.getElementById('ngdm-bili-hud');
            if (h) { h.textContent = '倍速播放中 2.0x >>'; h.classList.add('show'); }
          }
        }, 320);
      } else if (ev.key === 'ArrowLeft' && v) {
        ev.preventDefault();
        v.currentTime = Math.max(0, v.currentTime - 10);
      } else if ((ev.key === 'f' || ev.key === 'F') && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        var fBtn = doc && doc.querySelector('.yzmplayer-full-icon');
        if (fBtn) fBtn.click();
      } else if ((ev.key === 'm' || ev.key === 'M') && !ev.ctrlKey && !ev.metaKey && v) {
        ev.preventDefault();
        v.muted = !v.muted;
      } else if ((ev.key === 'd' || ev.key === 'D') && !ev.ctrlKey && !ev.metaKey) {
        ev.preventDefault();
        var dm = doc && doc.querySelector('.yzmplayer-showdan-setting-input');
        if (dm) dm.click();
      } else if ((ev.key === 'n' || ev.key === 'N') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        var nb = findNextEpisodeBtn();
        if (nb) { ev.preventDefault(); nb.click(); }
      }
    } catch (e) {}
  });
  document.addEventListener('keyup', function (ev) {
    if (ev.key !== 'ArrowRight' || !mounted || !mounted.el) return;
    if (pBoostTimer) { clearTimeout(pBoostTimer); pBoostTimer = 0; }
    try {
      var doc = mounted.el.contentDocument;
      var v = doc && doc.querySelector('video');
      if (!v) return;
      if (pBoosting) {
        pBoosting = false;
        v.playbackRate = pPrevRate;
        var h = doc.getElementById('ngdm-bili-hud');
        if (h) h.classList.remove('show');
      } else {
        v.currentTime = Math.min((v.duration || v.currentTime + 10), v.currentTime + 10);
      }
    } catch (e) {}
  });

  if (routeInfo()) {
    armed = true;
    showLoading();
    tryMountFromPreCache();
  } else if (detailRouteInfo()) {
    preloadDetailPage();
  }
})();

/* ================= Anime Garden 磁力下载 ================= */
(function () {
  if (window.__ngdmAgLoaded) return;
  window.__ngdmAgLoaded = true;

  var API = '/api/index.php?action=ag';
  var mask = null;
  var listEl = null;
  var moreBtn = null;
  var inputEl = null;
  var state = { wd: '', page: 1, more: false, loading: false };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function playRoute() {
    var h = '';
    try { h = decodeURIComponent((location.hash || '').replace(/^#\/?/, '')); } catch (e) { h = ''; }
    var p = h.split('/');
    return p[0] === 'play' && p[1] ? p : null;
  }

  function animeName() {
    var el = document.querySelector('.gp-crumb-name') || document.querySelector('.gp-title');
    return el ? (el.textContent || '').trim() : '';
  }

  function ensureStyle() {
    if (document.getElementById('ngdm-ag-style')) return;
    var s = document.createElement('style');
    s.id = 'ngdm-ag-style';
    s.textContent = [
      '.ag-entry{cursor:pointer}',
      '.ag-entry .ag-link{color:#ef4470;font-weight:600}',
      '.ag-entry .ag-link:after{content:"›";margin-left:6px;opacity:.7}',
      '.ag-mask{position:fixed;inset:0;z-index:99999;background:rgba(20,22,34,.42);',
      'display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;',
      '-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px)}',
      '.ag-panel{width:100%;max-width:560px;max-height:min(80vh,720px);background:#fff;color:#252738;',
      'border:1px solid rgba(0,0,0,.06);border-radius:16px;display:flex;flex-direction:column;',
      'overflow:hidden;box-shadow:0 24px 60px rgba(20,22,34,.25)}',
      '.ag-head{display:flex;align-items:center;gap:10px;padding:16px 18px 10px}',
      '.ag-head-t{flex:1;min-width:0;font-size:16px;font-weight:600;color:#252738;',
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ag-close{flex:none;width:30px;height:30px;border-radius:50%;border:1px solid rgba(0,0,0,.08);',
      'background:#f5f6fa;color:#6b6f83;font-size:16px;line-height:1;cursor:pointer;',
      'display:flex;align-items:center;justify-content:center}',
      '.ag-search{display:flex;gap:8px;padding:0 18px 12px}',
      '.ag-search input{flex:1;min-width:0;background:#f5f6fa;border:1px solid rgba(0,0,0,.06);',
      'color:#252738;border-radius:10px;padding:9px 12px;font-size:13px;outline:none}',
      '.ag-search input:focus{border-color:rgba(239,68,112,.45);background:#fff;box-shadow:0 0 0 3px rgba(239,68,112,.08)}',
      '.ag-search input::placeholder{color:#a0a4b5}',
      '.ag-search button{flex:none;border:1px solid #ef4470;background:#ef4470;color:#fff;',
      'border-radius:10px;padding:9px 16px;font-size:13px;font-weight:500;cursor:pointer}',
      '.ag-list{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;padding:0 18px 14px}',
      '.ag-item{padding:12px 0;border-bottom:1px solid rgba(0,0,0,.06)}',
      '.ag-item:last-child{border-bottom:0}',
      '.ag-item-t{font-size:13px;line-height:1.55;color:#252738;word-break:break-all}',
      '.ag-meta{display:flex;flex-wrap:wrap;gap:6px 10px;margin-top:6px;font-size:11px;color:#8b8fa3}',
      '.ag-meta b{font-weight:500;color:#ef4470}',
      '.ag-acts{display:flex;gap:8px;margin-top:9px}',
      '.ag-btn{flex:none;font-size:12px;padding:6px 12px;border-radius:9px;cursor:pointer;',
      'border:1px solid #ef4470;background:#ef4470;color:#fff}',
      '.ag-btn.ghost{border-color:rgba(0,0,0,.1);background:#f5f6fa;color:#6b6f83}',
      '.ag-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.ag-empty{padding:36px 0;text-align:center;font-size:13px;color:#a0a4b5}',
      '.ag-more{display:block;width:100%;margin:12px 0 4px;padding:9px 0;border-radius:10px;',
      'border:1px solid rgba(0,0,0,.1);background:#f5f6fa;color:#6b6f83;font-size:12px;cursor:pointer}',
      '.ag-tip{padding:10px 18px 14px;font-size:11px;line-height:1.5;color:#a0a4b5;',
      'border-top:1px solid rgba(0,0,0,.05);background:#fafbfe;margin:0}',
      '@media (max-width:640px){.ag-mask{padding:12px}.ag-panel{max-height:86vh;border-radius:14px}',
      '.ag-head{padding:14px 14px 8px}.ag-search{padding:0 14px 10px}.ag-list{padding:0 14px 12px}',
      '.ag-tip{padding:9px 14px 12px}}'
    ].join('');
    (document.head || document.documentElement).appendChild(s);
  }

  function copyText(txt, btn) {
    function done() {
      if (!btn) return;
      var old = btn.textContent;
      btn.textContent = '已复制';
      btn.disabled = true;
      setTimeout(function () { btn.textContent = old; btn.disabled = false; }, 1200);
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(done, fallback);
    } else {
      fallback();
    }
  }

  function renderItems(items, append) {
    if (!listEl) return;
    if (!append) listEl.innerHTML = '';
    if (!items.length && !append) {
      listEl.innerHTML = '<div class="ag-empty">没有找到资源，换个关键词试试</div>';
      return;
    }
    var html = items.map(function (it) {
      var meta = [];
      if (it.providerName) meta.push('<span><b>' + esc(it.providerName) + '</b></span>');
      if (it.fansub) meta.push('<span><b>' + esc(it.fansub) + '</b></span>');
      if (it.type) meta.push('<span>' + esc(it.type) + '</span>');
      if (it.sizeText) meta.push('<span>' + esc(it.sizeText) + '</span>');
      if (it.time) meta.push('<span>' + esc(it.time) + '</span>');
      return '<div class="ag-item" data-magnet="' + esc(it.magnet) + '" data-href="' + esc(it.href) + '">' +
        '<div class="ag-item-t">' + esc(it.title) + '</div>' +
        '<div class="ag-meta">' + meta.join('') + '</div>' +
        '<div class="ag-acts">' +
        '<button class="ag-btn" data-act="copy"' + (it.magnet ? '' : ' disabled') + '>复制磁力</button>' +
        (it.href ? '<button class="ag-btn ghost" data-act="open">种子页</button>' : '') +
        '</div></div>';
    }).join('');
    if (append) listEl.insertAdjacentHTML('beforeend', html);
    else listEl.innerHTML = html;

    if (moreBtn) moreBtn.remove();
    moreBtn = null;
    if (state.more) {
      moreBtn = document.createElement('button');
      moreBtn.className = 'ag-more';
      moreBtn.textContent = state.loading ? '加载中…' : '加载更多';
      moreBtn.addEventListener('click', function () {
        if (state.loading) return;
        load(state.wd, state.page + 1, true);
      });
      listEl.appendChild(moreBtn);
    }
  }

  function load(wd, page, append) {
    if (!listEl) return;
    state.loading = true;
    if (moreBtn) moreBtn.textContent = '加载中…';
    if (!append) listEl.innerHTML = '<div class="ag-empty">搜索中…</div>';
    var url = API + '&wd=' + encodeURIComponent(wd) + '&pg=' + page + '&limit=24';
    fetch(url, { credentials: 'omit' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        state.loading = false;
        if (!d || !d.ok) {
          if (!append) listEl.innerHTML = '<div class="ag-empty">搜索失败，请稍后重试</div>';
          return;
        }
        state.wd = wd;
        state.page = page;
        state.more = !!d.more;
        renderItems(d.items || [], append);
      })
      .catch(function () {
        state.loading = false;
        if (!append) listEl.innerHTML = '<div class="ag-empty">网络异常，请稍后重试</div>';
      });
  }

  function closePanel() {
    if (mask && mask.parentNode) mask.parentNode.removeChild(mask);
    mask = null;
    listEl = null;
    moreBtn = null;
    inputEl = null;
  }

  function openPanel() {
    if (mask) return;
    ensureStyle();
    var name = animeName();

    mask = document.createElement('div');
    mask.className = 'ag-mask';
    mask.innerHTML =
      '<div class="ag-panel">' +
      '<div class="ag-head"><div class="ag-head-t">磁力下载' + (name ? ' · ' + esc(name) : '') + '</div>' +
      '<button class="ag-close" aria-label="关闭">×</button></div>' +
      '<div class="ag-search"><input type="search" placeholder="番剧名 / 字幕组，例如：剑来 简日" />' +
      '<button data-act="search">搜索</button></div>' +
      '<div class="ag-list"></div>' +
      '<div class="ag-tip">资源来自 Anime Garden（动漫花园 / 蜜柑计划 / 萌番组 / ANi），复制磁力后用下载工具即可离线收藏。</div>' +
      '</div>';

    mask.addEventListener('click', function (ev) {
      if (ev.target === mask) closePanel();
    });
    mask.querySelector('.ag-close').addEventListener('click', closePanel);

    inputEl = mask.querySelector('input');
    inputEl.value = name;
    listEl = mask.querySelector('.ag-list');

    mask.querySelector('[data-act="search"]').addEventListener('click', function () {
      var wd = (inputEl.value || '').trim();
      if (wd) load(wd, 1, false);
    });
    inputEl.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        var wd = (inputEl.value || '').trim();
        if (wd) load(wd, 1, false);
      }
    });

    listEl.addEventListener('click', function (ev) {
      var btn = ev.target.closest && ev.target.closest('button[data-act]');
      if (!btn) return;
      var item = btn.closest('.ag-item');
      if (!item) return;
      if (btn.getAttribute('data-act') === 'copy') {
        copyText(item.getAttribute('data-magnet') || '', btn);
      } else if (btn.getAttribute('data-act') === 'open') {
        var href = item.getAttribute('data-href');
        if (href) window.open(href, '_blank', 'noopener');
      }
    });

    document.body.appendChild(mask);
    if (name) load(name, 1, false);
    else {
      listEl.innerHTML = '<div class="ag-empty">输入番剧名后搜索</div>';
      try { inputEl.focus(); } catch (e) {}
    }
  }

  function ensureEntry() {
    if (!playRoute()) return;
    var info = document.querySelector('.gp-info');
    if (!info || info.querySelector('.ag-entry')) return;
    ensureStyle();
    var row = document.createElement('div');
    row.className = 'gp-info-line ag-entry';
    row.innerHTML = '<span class="gp-label">磁力下载</span><span class="gp-value ag-link">BT 资源（磁力 / 种子）</span>';
    row.addEventListener('click', openPanel);
    info.appendChild(row);
  }

  try {
    new MutationObserver(function () { ensureEntry(); }).observe(document.body || document.documentElement, {
      childList: true,
      subtree: true
    });
  } catch (e) {}

  window.addEventListener('hashchange', function () { setTimeout(ensureEntry, 260); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(ensureEntry, 500); });
  } else {
    setTimeout(ensureEntry, 500);
  }
})();

