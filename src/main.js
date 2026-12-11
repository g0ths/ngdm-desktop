// src/main.js —— NGDM 南瓜动漫桌面版 Vue 3（全新浅/深双色 UI + 影院分栏播放页）
// 特性：hls.js / libmpv(DXGI共享纹理) 无缝双引擎 + Anime4K/RIFE 自动切引擎
//       + B站风单集无感续播 + 可拖拽进度条 + 快捷键/倍速/自动连播/本地追番与观看历史
import { createApp, h, ref, reactive, onMounted, onBeforeUnmount, computed, watch, Transition, nextTick } from 'vue';
import Hls from 'hls.js';
import { Anime4KWebGLRenderer, ANIME4K_WEBGL_PRESETS } from './anime4k-webgl.js';

const api = window.ngdm;
const frameBus = window.ngdmFrameBus;

// ---------------- SVG 图标 ----------------
function icon(pathD, size = 18, extra = {}) {
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    ...extra,
  }, Array.isArray(pathD) ? pathD.map((d) => h('path', { d })) : [h('path', { d: pathD })]);
}

const ICONS = {
  back: () => icon('M15 18l-6-6 6-6', 18),
  home: () => icon(['M3 10.5L12 3l9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5'], 20),
  catalog: () => icon(['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z'], 19),
  schedule: () => icon(['M8 2v4', 'M16 2v4', 'M3 10h18', 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z'], 19),
  rank: () => icon(['M6 20v-7', 'M12 20V4', 'M18 20v-11', 'M3 20h18'], 19),
  torrent: () => icon(['M7 4h10v7a5 5 0 0 1-10 0z', 'M5 4h14', 'M12 16v5'], 19),
  bookmark: (filled = false) => h('svg', {
    width: 19, height: 19, viewBox: '0 0 24 24',
    fill: filled ? 'currentColor' : 'none',
    stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  }, [h('path', { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' })]),
  moon: () => icon('M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z', 18),
  sun: () => icon(['M12 1v2', 'M12 21v2', 'M4.22 4.22l1.42 1.42', 'M18.36 18.36l1.42 1.42', 'M1 12h2', 'M21 12h2', 'M4.22 19.78l1.42-1.42', 'M18.36 5.64l1.42-1.42', 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z'], 18),
  settings: () => icon(['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'], 18),
  search: () => icon(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'], 16),
  min: () => icon('M5 12h14', 15),
  max: () => icon('M5 5h14v14H5z', 13),
  close: () => icon(['M6 6l12 12', 'M18 6L6 18'], 15),
  play: (size = 18) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor' }, [
    h('path', { d: 'M7 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8A1 1 0 0 0 7 5.2z' }),
  ]),
  pause: (size = 18) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor' }, [
    h('rect', { x: 6, y: 5, width: 4, height: 14, rx: 1 }),
    h('rect', { x: 14, y: 5, width: 4, height: 14, rx: 1 }),
  ]),
  next: () => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'currentColor' }, [
    h('path', { d: 'M5 5.5v13l10-6.5-10-6.5z' }),
    h('rect', { x: 17, y: 5, width: 2.5, height: 14, rx: 1 }),
  ]),
  vol: () => icon(['M11 5L6 9H2v6h4l5 4V5z', 'M15.54 8.46a5 5 0 0 1 0 7.07', 'M19.07 4.93a10 10 0 0 1 0 14.14'], 16),
  mute: () => icon(['M11 5L6 9H2v6h4l5 4V5z', 'M23 9l-6 6', 'M17 9l6 6'], 16),
  fs: () => icon(['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'], 16),
  pin: () => icon(['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'], 15),
  panel: () => icon(['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M15 3v18'], 16),
  chevLeft: () => icon('M15 18l-6-6 6-6', 18),
  chevRight: () => icon('M9 18l6-6-6-6', 18),
  star: () => h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'currentColor' }, [
    h('path', { d: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z' }),
  ]),
  check: () => icon('M20 6L9 17l-5-5', 15),
  refresh: () => icon(['M23 4v6h-6', 'M1 20v-6h6', 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15'], 14),
  trash: () => icon(['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'], 14),
};

// ---------------- 工具与持久化 ----------------
async function backendApi(action, params = {}, timeoutMs = 10000) {
  const withTimeout = (p) => Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: '接口请求超时' }), timeoutMs)),
  ]);
  if (api?.api) {
    const r = await withTimeout(api.api(action, params));
    return r.ok ? r.data : (r.data || { ok: false, error: r.error || r.raw });
  }
  const qs = new URLSearchParams({ action, ...params }).toString();
  return withTimeout(fetch('/api/index.php?' + qs).then((res) => res.json()).catch((e) => ({ ok: false, error: e.message })));
}

function fmtTime(s) {
  if (!Number.isFinite(s) || s < 0) return '00:00';
  const h0 = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h0 > 0 ? `${h0}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function decodeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;quot;/g, '"')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, '')
    .trim();
}

function parseTags(vod) {
  const raw = [vod?.class, vod?.tag, vod?.typeName, vod?.type_name].filter(Boolean).join(',');
  const list = String(raw).split(/[,，/\s|]+/).map((s) => s.trim()).filter(Boolean);
  return [...new Set(list)].slice(0, 6);
}


function renderBrandLogo(extraClass = '') {
  return h('svg', {
    class: ['ngdm-wordmark-svg', extraClass].filter(Boolean),
    viewBox: '0 0 228 64',
    role: 'img',
    'aria-label': 'NGDM',
  }, [
    h('g', {
      fill: 'currentColor',
      stroke: 'currentColor',
      'stroke-width': '4.2',
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      'paint-order': 'stroke fill',
    }, [
      h('path', { transform: 'rotate(-4 28 32)', d: 'M12 52 V12 H23 L34 33 V12 H44 V52 H33 L22 31 V52 Z' }),
      h('path', { transform: 'rotate(3.5 81 32)', d: 'M97 22 C94 14 87 11 79 11 C67 11 60 19 60 32 C60 45 67 53 79 53 C87 53 94 50 98 46 V30 H80 V39 H87 V41 C85 42.5 82.5 43.2 79.5 43.2 C74 43.2 71.5 39 71.5 32 C71.5 25 74 20.8 79.5 20.8 C83 20.8 85.5 22 87 24.5 Z' }),
      h('path', { transform: 'rotate(-3 133 32)', 'fill-rule': 'evenodd', d: 'M114 12 H132 C145 12 152 19.5 152 32 C152 44.5 145 52 132 52 H114 Z M125.5 22.5 V41.5 H131.5 C137 41.5 140 38 140 32 C140 26 137 22.5 131.5 22.5 Z' }),
      h('path', { transform: 'rotate(3 190 32)', d: 'M165 52 V12 H176 L190 32 L204 12 H215 V52 H204 V29 L190 48 L176 29 V52 Z' }),
    ]),
  ]);
}

const SETTINGS_KEY = 'ngdm_desk_settings_v2';
const HIST_KEY = 'ngdm_desk_hist_v1';
const FOLLOW_KEY = 'ngdm_desk_follow_v1';
const SKIP_OP_KEY = 'ngdm_desk_skip_op_v1';

function loadSkipOpMap() {
  try {
    const o = JSON.parse(localStorage.getItem(SKIP_OP_KEY) || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch { return {}; }
}
function saveSkipOpForVod(vodId, cfg) {
  if (!vodId) return;
  try {
    const m = loadSkipOpMap();
    m[String(vodId)] = { sec: Number(cfg.sec) || 85, auto: !!cfg.auto };
    localStorage.setItem(SKIP_OP_KEY, JSON.stringify(m));
  } catch {}
}

function loadSettings() {
  const def = {
    theme: 'light',
    startPage: 'home',
    showLastWatch: true,
    heroParallax: true,
    autoResume: true,
    autoNext: true,
    rememberWin: true,
    mpvLowMemory: false,
    mpvDiskCache: true,
    mpvHwdec: 'auto-safe',
    m3u8AdFilter: true,
    hevcAutoMpv: true,
    mpvBackend: 'auto',
    computeShader: true,
    danmakuEnabled: true,
    danmakuOpacity: 0.85,
    danmakuBlockWords: '',
    skipOpSec: 85,
    extPlayer: 'potplayer',
    extPlayerPath: '',
  };
  try {
    return { ...def, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch { return def; }
}

function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {}
}

function loadListStore(key) {
  try {
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function saveHistoryItem(entry) {
  if (!entry || !entry.id) return loadListStore(HIST_KEY);
  try {
    const prev = loadListStore(HIST_KEY).find((x) => x && x.id === entry.id);
    const arr = loadListStore(HIST_KEY).filter((x) => x && x.id !== entry.id);
    arr.unshift({ ...(prev || {}), ...entry, ts: Date.now() });
    const next = arr.slice(0, 30);
    localStorage.setItem(HIST_KEY, JSON.stringify(next));
    return next;
  } catch { return loadListStore(HIST_KEY); }
}

function epProgressKey(vodId, epIdx) {
  return `ngdm_desk_t_${vodId}_ep-${epIdx}`;
}

function calcStorageStats() {
  let bytes = 0;
  let epKeys = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      const v = localStorage.getItem(k) || '';
      bytes += (k.length + v.length) * 2;
      if (k.startsWith('ngdm_desk_t_')) epKeys++;
    }
  } catch {}
  return { kb: Math.max(1, Math.round(bytes / 1024)), epKeys };
}

function buildWeekDays() {
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const now = new Date();
  const jsDay = now.getDay(); // 0=Sun..6=Sat
  const todayIdx = jsDay === 0 ? 6 : jsDay - 1;
  const monday = new Date(now);
  monday.setDate(now.getDate() - todayIdx);
  return names.map((name, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return {
      idx: i,
      name: i === todayIdx ? '今天' : name,
      rawName: name,
      date: `${mm}-${dd}`,
      isToday: i === todayIdx,
    };
  });
}

// ---------------- 公共窗口控制按钮 ----------------
function renderWinBtns() {
  return h('div', { class: 'win-btns' }, [
    h('button', { class: 'win-btn', title: '最小化', onClick: () => api?.winMinimize?.() }, ICONS.min()),
    h('button', { class: 'win-btn', title: '最大化 / 还原', onClick: () => api?.winMaximize?.() }, ICONS.max()),
    h('button', { class: 'win-btn close', title: '关闭', onClick: () => api?.winClose?.() }, ICONS.close()),
  ]);
}

// ---------------- 海报卡片（含悬停浮出预览卡） ----------------
const cardDetailCache = reactive({});
const cardDetailInflight = new Map();
function hydrateCardDetail(item) {
  const id = String(item?.id || '');
  if (!id || id.startsWith('ox-') || item?.__playable === false) return Promise.resolve(null);
  if (cardDetailCache[id]) return Promise.resolve(cardDetailCache[id]);
  if (cardDetailInflight.has(id)) return cardDetailInflight.get(id);
  // 悬停只取元数据，用 fast=1 避免占用本地 PHP 并发拖慢真正的点击播放
  const p = backendApi('detail', { id, fast: 1 })
    .then((data) => {
      const v = data?.vod;
      if (v && typeof v === 'object') {
        cardDetailCache[id] = {
          score: v.score || '',
          area: v.area || '',
          year: v.year || '',
          remarks: v.remarks || '',
          typeName: v.typeName || '',
          class: v.class || v.typeName || '',
          blurb: v.blurb || v.content || '',
          content: v.content || v.blurb || '',
          actor: v.actor || '',
          director: v.director || '',
        };
        return cardDetailCache[id];
      }
      cardDetailCache[id] = { __empty: true };
      return null;
    })
    .catch(() => null)
    .finally(() => { cardDetailInflight.delete(id); });
  cardDetailInflight.set(id, p);
  return p;
}

const PosterCard = {
  name: 'PosterCard',
  props: {
    item: { type: Object, required: true },
    isLastWatch: { type: Boolean, default: false },
    followed: { type: Boolean, default: false },
    showPop: { type: Boolean, default: true },
  },
  emits: ['open', 'toggle-follow'],
  setup(props, { emit }) {
    const imgErr = ref(false);
    const useImgProxy = ref(false);
    watch(() => props.item?.pic, () => {
      imgErr.value = false;
      useImgProxy.value = false;
    });
    const popMounted = ref(false);
    const detLoading = ref(false);
    let hoverTimer = null;

    const triggerHydrate = () => {
      const raw = props.item;
      const id = String(raw?.id || '');
      if (!id || id.startsWith('ox-') || raw?.__playable === false) return;
      if (cardDetailCache[id]) return;
      const hasBlurb = Boolean(raw.blurb || raw.content);
      const hasMeta = Boolean(raw.remarks && (raw.area || parseTags(raw).length));
      if (hasBlurb && hasMeta) return;
      if (hoverTimer) clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        detLoading.value = true;
        hydrateCardDetail(raw).finally(() => { detLoading.value = false; });
      }, 180);
    };

    onBeforeUnmount(() => {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    });

    return () => {
      const raw = props.item;
      const det = cardDetailCache[String(raw?.id || '')];
      let it = raw;
      if (det && !det.__empty) {
        const merged = { ...raw };
        for (const k of ['score', 'area', 'year', 'remarks', 'typeName', 'class', 'blurb', 'content', 'actor', 'director']) {
          if (!merged[k] && det[k]) merged[k] = det[k];
        }
        it = merged;
      }
      const tags = popMounted.value ? parseTags(it) : [];
      const blurb = popMounted.value ? decodeHtml(it.blurb || it.content || '') : '';
      const subParts = [it.area, it.year, it.sub || it.en].filter(Boolean);
      const bottomText = props.isLastWatch
        ? [it.epName || `第${(it.ep || 0) + 1}集`, it.time > 0 ? fmtTime(it.time) : ''].filter(Boolean).join(' · ')
        : (it.remarks || '');

      return h('div', {
        class: 'poster-card',
        onMouseenter: () => {
          if (props.showPop && !popMounted.value) popMounted.value = true;
          if (props.showPop) triggerHydrate();
        },
        onMouseleave: () => {
          if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
        },
        onClick: () => emit('open', it),
      }, [
        h('div', { class: 'poster-box' }, [
          (it.pic && !imgErr.value)
            ? h('img', {
                src: useImgProxy.value
                  ? `/api/index.php?action=img&url=${encodeURIComponent(it.pic)}`
                  : it.pic,
                loading: 'lazy',
                decoding: 'async',
                referrerpolicy: 'no-referrer',
                onError: () => {
                  if (!useImgProxy.value && /^https?:\/\//i.test(it.pic)) {
                    useImgProxy.value = true;
                  } else {
                    imgErr.value = true;
                  }
                },
              })
            : h('div', { class: 'poster-empty' }, String(it.name || '?').slice(0, 1)),
          props.isLastWatch ? h('span', { class: 'badge-last' }, '上次在看') : null,
          it.score && Number(it.score) > 0 ? h('span', { class: 'badge-score' }, `${it.score}分`) : null,
          bottomText ? h('span', { class: 'badge-bottom' }, bottomText) : null,
        ]),
        h('div', { class: 'poster-name', title: it.name }, it.name),
        h('div', { class: 'poster-sub', title: subParts.join(' · ') }, subParts.join(' · ') || it.remarks || '番剧'),
        props.showPop && popMounted.value
          ? h('div', { class: 'hover-pop', onClick: (e) => e.stopPropagation() }, [
              h('div', { class: 'hover-pop-banner', onClick: () => emit('open', it) }, [
                it.pic && !imgErr.value
                  ? h('img', {
                      src: useImgProxy.value
                        ? `/api/index.php?action=img&url=${encodeURIComponent(it.pic)}`
                        : it.pic,
                      referrerpolicy: 'no-referrer',
                    })
                  : null,
                h('div', { class: 'hover-pop-acts' }, [
                  h('button', {
                    class: 'pop-circle play',
                    title: '立即播放',
                    onClick: () => emit('open', it),
                  }, ICONS.play(15)),
                  h('button', {
                    class: ['pop-circle bm', { saved: props.followed }],
                    title: props.followed ? '取消追番' : '加入追番',
                    onClick: () => emit('toggle-follow', it),
                  }, ICONS.bookmark(props.followed)),
                ]),
              ]),
              h('div', { class: 'hover-pop-body', onClick: () => emit('open', it) }, [
                h('div', { class: 'hover-pop-title' }, it.name),
                h('div', { class: 'hover-pop-meta' }, [
                  it.score && Number(it.score) > 0
                    ? h('span', { class: 'hover-pop-score' }, `★ ${it.score}`)
                    : null,
                  it.area ? h('span', null, it.area) : null,
                  it.year ? h('span', null, it.year) : null,
                  it.remarks ? h('span', null, it.remarks) : null,
                ]),
                tags.length
                  ? h('div', { class: 'hover-pop-tags' }, tags.slice(0, 4).map((t) => h('span', null, t)))
                  : null,
                blurb
                  ? h('div', { class: 'hover-pop-blurb' }, blurb)
                  : (detLoading.value ? h('div', { class: 'hover-pop-blurb', style: { opacity: '0.6' } }, '正在获取简介…') : null),
              ]),
            ])
          : null,
      ]);
    };
  },
};

// ---------------- 影院暗黑分栏播放页（参考图9） ----------------
const CinemaPlay = {
  name: 'CinemaPlay',
  props: {
    vod: { type: Object, required: true },
    lines: { type: Array, default: () => [] },
    activeLine: { type: Number, default: 0 },
    activeEp: { type: Number, default: 0 },
    src: { type: String, default: '' },
    mpvAvailable: { type: Boolean, default: false },
    surfaceAvailable: { type: Boolean, default: false },
    ffmpegInfo: { type: Object, default: () => ({ available: false, encoder: '' }) },
    autoResume: { type: Boolean, default: true },
    autoNext: { type: Boolean, default: true },
    computeShader: { type: Boolean, default: true },
    danmakuEnabled: { type: Boolean, default: true },
    danmakuOpacity: { type: Number, default: 0.85 },
    danmakuBlockWords: { type: String, default: '' },
    skipOpSec: { type: Number, default: 85 },
    extPlayer: { type: String, default: 'potplayer' },
    extPlayerPath: { type: String, default: '' },
    hevcAutoMpv: { type: Boolean, default: true },
    followed: { type: Boolean, default: false },
    fallbackRelated: { type: Array, default: () => [] },
  },
  emits: ['back', 'pick-ep', 'switch-line', 'next', 'open-vod', 'toggle-follow', 'progress-save', 'gpu-ready', 'search-kw'],
  setup(props, { emit }) {
    const leftEl = ref(null);
    const stageEl = ref(null);
    const videoEl = ref(null);
    const canvasEl = ref(null);
    const webglCanvasEl = ref(null);
    const dmCanvasEl = ref(null);
    const progressEl = ref(null);

    // ---- 弹幕状态（弹弹play + 本地 XML/ASS，Canvas 叠层兼容 HLS/MPV 双引擎）----
    const dmState = reactive({
      enabled: props.danmakuEnabled !== false,
      loading: false,
      source: '',
      count: 0,
      opacity: Number(props.danmakuOpacity) || 0.85,
      items: [],
    });
    let dmActive = [];
    let dmCursor = 0;
    let dmLastTime = 0;
    let dmRaf = 0;

    function getDmBlockList() {
      return String(props.danmakuBlockWords || '')
        .split(/[,，\r\n]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    }

    function resetDanmakuCursor(curSec = 0) {
      dmActive = [];
      dmLastTime = curSec;
      const arr = dmState.items;
      let lo = 0, hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].time < curSec) lo = mid + 1;
        else hi = mid;
      }
      dmCursor = lo;
    }

    async function fetchDanmakuForCurrent() {
      if (!props.vod?.name) return;
      dmState.loading = true;
      dmState.source = '';
      dmState.items = [];
      dmState.count = 0;
      dmActive = [];
      try {
        // 离线缓存播放优先读取本地已缓存的 danmaku.json
        const offM = /^\/offline\/([^/]+)\//.exec(String(props.src || ''));
        if (offM && api?.dlDanmaku) {
          const offR = await api.dlDanmaku(offM[1]);
          if (offR?.ok && Array.isArray(offR.list) && offR.list.length) {
            dmState.items = offR.list;
            dmState.count = offR.list.length;
            dmState.source = '离线缓存弹幕';
            resetDanmakuCursor(state.time || 0);
            dmState.loading = false;
            return;
          }
        }
        if (!api?.fetchDanmaku) { dmState.loading = false; return; }
        const r = await api.fetchDanmaku({
          title: props.vod.name,
          epName: curEpName.value,
          epIndex: props.activeEp + 1,
        });
        if (r?.ok && Array.isArray(r.list)) {
          dmState.items = r.list;
          dmState.count = r.list.length;
          dmState.source = r.picked?.animeTitle ? `弹弹play · ${r.picked.animeTitle}` : '弹弹play';
          resetDanmakuCursor(state.time || 0);
        }
      } catch {} finally {
        dmState.loading = false;
      }
    }

    async function importLocalDanmaku() {
      if (!api?.importDanmaku) return;
      const r = await api.importDanmaku();
      if (r?.canceled) return;
      if (r?.ok && Array.isArray(r.list)) {
        dmState.items = r.list;
        dmState.count = r.list.length;
        dmState.source = `本地 · ${r.file || '弹幕'}`;
        dmState.enabled = true;
        resetDanmakuCursor(state.time || 0);
        showHud(`已导入本地弹幕 ${r.list.length} 条`);
      } else {
        showHud(`导入弹幕失败：${r?.error || '格式不支持'}`);
      }
    }

    async function importLocalSubtitle() {
      if (!api?.importSubtitle) return;
      if (engine.value !== 'mpv') {
        showHud('加载外挂字幕需要先切换到 libmpv 内核');
        return;
      }
      const r = await api.importSubtitle();
      if (r?.canceled) return;
      if (r?.ok) showHud(`已加载外挂字幕：${r.file}`);
      else showHud(`字幕加载失败：${r?.error || '未知错误'}`);
    }

    function renderDanmakuLoop() {
      dmRaf = requestAnimationFrame(renderDanmakuLoop);
      const cvs = dmCanvasEl.value;
      if (!cvs) return;
      const ctx = cvs.getContext('2d');
      if (!ctx) return;
      const rect = stageEl.value?.getBoundingClientRect();
      const w = Math.max(320, Math.round(rect?.width || 1280));
      const h0 = Math.max(180, Math.round(rect?.height || 720));
      if (cvs.width !== w || cvs.height !== h0) { cvs.width = w; cvs.height = h0; }
      ctx.clearRect(0, 0, w, h0);
      if (!dmState.enabled || !dmState.items.length) return;

      const cur = state.time || 0;
      if (Math.abs(cur - dmLastTime) > 1.8) {
        resetDanmakuCursor(cur);
      }
      const dt = state.paused ? 0 : Math.min(0.05, Math.max(0, cur - dmLastTime)) * (state.speed || 1);
      dmLastTime = cur;

      const blocks = getDmBlockList();
      const fontSize = Math.max(16, Math.min(26, Math.round(h0 / 28)));
      ctx.font = `600 ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.textBaseline = 'top';

      while (dmCursor < dmState.items.length && dmState.items[dmCursor].time <= cur) {
        const it = dmState.items[dmCursor++];
        if (cur - it.time > 1.2) continue;
        if (blocks.length && blocks.some((b) => it.text.toLowerCase().includes(b))) continue;
        if (dmActive.length >= 90) continue;
        const tw = ctx.measureText(it.text).width;
        const maxRows = Math.max(4, Math.floor((h0 * 0.72) / (fontSize + 8)));
        const row = dmActive.length % maxRows;
        dmActive.push({
          text: it.text,
          color: it.color || '#ffffff',
          mode: it.mode || 1,
          x: it.mode === 4 || it.mode === 5 ? (w - tw) / 2 : w + 8,
          y: it.mode === 4 ? h0 - 44 - (row % 4) * (fontSize + 6) : 14 + row * (fontSize + 8),
          w: tw,
          speed: (w + tw) / 8.5,
          life: it.mode === 4 || it.mode === 5 ? 4.0 : 12.0,
        });
      }

      ctx.globalAlpha = Math.max(0.15, Math.min(1, dmState.opacity));
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';

      const nextActive = [];
      for (const d of dmActive) {
        if (dt > 0) {
          d.life -= dt;
          if (d.mode !== 4 && d.mode !== 5) d.x -= d.speed * dt;
        }
        if (d.life <= 0 || d.x + d.w < -16) continue;
        ctx.strokeText(d.text, d.x, d.y);
        ctx.fillStyle = d.color;
        ctx.fillText(d.text, d.x, d.y);
        nextActive.push(d);
      }
      dmActive = nextActive;
      ctx.globalAlpha = 1;
    }

    // ---- WebView 嗅探兜底 ----
    const sniffBusy = ref(false);
    async function sniffFallbackPlay() {
      if (!api?.sniffMedia || sniffBusy.value || !props.src) return;
      sniffBusy.value = true;
      showHud('正在启动无头 WebView 嗅探媒体流…', true);
      try {
        const r = await api.sniffMedia({ url: props.src, timeoutMs: 15000 });
        if (r?.ok && r.url) {
          showHud(`嗅探成功 (${r.elapsedMs}ms)，正在起播…`);
          await load(r.url, state.time || 0);
        } else {
          showHud(`嗅探未命中：${r?.error || '未发现媒体流'}`);
        }
      } catch (e) {
        showHud(`嗅探异常：${e.message}`);
      } finally {
        sniffBusy.value = false;
      }
    }

    // ---- trace.moe 截屏识番 ----
    const traceModal = reactive({ show: false, loading: false, error: '', results: [] });
    async function runTraceMoe() {
      if (!api?.traceMoe || traceModal.loading) return;
      const srcNode = engine.value === 'mpv' ? canvasEl.value : videoEl.value;
      if (!srcNode) { showHud('当前无画面可供识别'); return; }
      const sw = engine.value === 'mpv' ? srcNode.width : srcNode.videoWidth;
      const sh = engine.value === 'mpv' ? srcNode.height : srcNode.videoHeight;
      if (!sw || !sh) { showHud('请等待画面渲染后再识番'); return; }
      traceModal.show = true;
      traceModal.loading = true;
      traceModal.error = '';
      traceModal.results = [];
      try {
        const off = document.createElement('canvas');
        const tw = Math.min(640, sw);
        const th = Math.max(180, Math.round((sh / sw) * tw));
        off.width = tw;
        off.height = th;
        off.getContext('2d').drawImage(srcNode, 0, 0, tw, th);
        const dataUrl = off.toDataURL('image/jpeg', 0.85);
        const r = await api.traceMoe(dataUrl);
        if (r?.ok) traceModal.results = r.results || [];
        else traceModal.error = r?.error || '识番失败';
      } catch (e) {
        traceModal.error = e.message || '识番异常';
      } finally {
        traceModal.loading = false;
      }
    }

    // ---- 跳过 OP / ED（支持按番记忆片头时长 + 自动跳过片头）----
    const skipOpCfg = reactive({
      sec: Number(props.skipOpSec) || 85,
      auto: false,
    });
    let opAutoSkipped = false;

    function syncSkipOpFromStore() {
      const m = loadSkipOpMap();
      const hit = props.vod?.id ? m[String(props.vod.id)] : null;
      skipOpCfg.sec = Number(hit?.sec) || Number(props.skipOpSec) || 85;
      skipOpCfg.auto = !!hit?.auto;
      opAutoSkipped = false;
    }
    syncSkipOpFromStore();

    function skipOpNow(deltaSec) {
      const d = Number(deltaSec) || skipOpCfg.sec || 85;
      openMenu.value = '';
      seekAbsolute((state.time || 0) + d);
      showHud(`已跳过 OP/ED (+${d}s)`);
    }

    function setVodOpSec(sec) {
      const v = Math.max(10, Math.min(300, Math.round(Number(sec) || 85)));
      skipOpCfg.sec = v;
      saveSkipOpForVod(props.vod?.id, skipOpCfg);
      showHud(`已设置本番片头时长为 ${v}s`);
    }

    function toggleVodAutoSkipOp() {
      skipOpCfg.auto = !skipOpCfg.auto;
      saveSkipOpForVod(props.vod?.id, skipOpCfg);
      showHud(skipOpCfg.auto ? `已开启本番自动跳过片头 (${skipOpCfg.sec}s)` : '已关闭本番自动跳过片头');
    }

    function checkAutoSkipOp(curSec) {
      if (opAutoSkipped || !skipOpCfg.auto || skipOpCfg.sec < 15) return;
      if (curSec > 0.3 && curSec < 8 && (!state.duration || skipOpCfg.sec < state.duration - 30)) {
        opAutoSkipped = true;
        seekAbsolute(skipOpCfg.sec);
        showHud(`已自动跳过片头 (${skipOpCfg.sec}s)`);
      }
    }

    // ---- DLNA 无线投屏到电视 ----
    const dlnaModal = reactive({
      show: false,
      loading: false,
      devices: [],
      casting: null,
      lanIp: '',
      error: '',
    });

    async function openDlnaModal() {
      if (!api?.dlnaDiscover) return;
      dlnaModal.show = true;
      dlnaModal.loading = true;
      dlnaModal.error = '';
      try {
        const r = await api.dlnaDiscover();
        if (r?.ok) {
          dlnaModal.devices = r.devices || [];
          dlnaModal.lanIp = r.lanIp || '';
        } else {
          dlnaModal.error = r?.error || '搜索设备失败';
        }
      } catch (e) {
        dlnaModal.error = e.message;
      } finally {
        dlnaModal.loading = false;
      }
    }

    async function castToTv(dev) {
      if (!api?.dlnaCast || !props.src) return;
      dlnaModal.error = '';
      showHud(`正在投屏到 ${dev.name}…`, true);
      try {
        const realUrl = await resolvePlayUrl(props.src);
        if (!realUrl) throw new Error('当前线路地址无法解析');
        const r = await api.dlnaCast({
          device: dev,
          url: realUrl,
          title: `${props.vod?.name || 'NGDM'} - ${curEpName.value}`,
        });
        if (r?.ok) {
          dlnaModal.casting = dev;
          if (!state.paused) togglePause();
          showHud(`已投屏到 ${dev.name}`);
        } else {
          dlnaModal.error = r?.error || '投屏失败';
          showHud(`投屏失败：${dlnaModal.error}`);
        }
      } catch (e) {
        dlnaModal.error = e.message;
        showHud(`投屏失败：${e.message}`);
      }
    }

    async function stopTvCast() {
      if (!dlnaModal.casting || !api?.dlnaStop) return;
      try { await api.dlnaStop(dlnaModal.casting); } catch {}
      showHud(`已停止投屏 (${dlnaModal.casting.name})`);
      dlnaModal.casting = null;
    }

    // ---- 一键调用外部播放器（PotPlayer / MPV / VLC）----
    async function openInExternalPlayer(playerKey) {
      openMenu.value = '';
      if (!api?.extPlayerLaunch || !props.src) return;
      showHud(`正在唤起 ${playerKey.toUpperCase()}…`, true);
      try {
        const realUrl = await resolvePlayUrl(props.src);
        if (!realUrl) throw new Error('当前线路地址无法解析');
        const r = await api.extPlayerLaunch({
          player: playerKey,
          customPath: props.extPlayerPath || '',
          url: realUrl,
          title: `${props.vod?.name || ''} - ${curEpName.value}`,
        });
        if (r?.ok) {
          if (!state.paused) togglePause();
          showHud(`已在外部播放器中打开`);
        } else {
          showHud(r?.error || '外部播放器启动失败');
        }
      } catch (e) {
        showHud(`外播失败：${e.message}`);
      }
    }

    // ---- 离线缓存下载器（多线路自动兜底 + 同步缓存弹幕）----
    const dlBusy = ref(false);
    async function cacheCurrentEpisode() {
      if (!api?.dlStart || dlBusy.value) return;
      dlBusy.value = true;
      try {
        // 把当前集在所有可用线路的地址按「当前线路优先 + 其余线路兜底」打包交给主进程
        const allLines = props.lines || [];
        const candidates = [];
        const pushLine = (li) => {
          const ln = allLines[li];
          const ep = ln?.episodes?.[props.activeEp];
          if (ep?.url) candidates.push({ lineName: ln.from || `线路${li + 1}`, url: ep.url });
        };
        pushLine(props.activeLine);
        for (let i = 0; i < allLines.length; i++) {
          if (i !== props.activeLine) pushLine(i);
        }
        if (!candidates.length && props.src) {
          candidates.push({ lineName: '当前线路', url: props.src });
        }
        const r = await api.dlStart({
          vodId: props.vod?.id || '',
          vodName: props.vod?.name || '番剧',
          vodPic: props.vod?.pic || '',
          epIdx: props.activeEp,
          epName: curEpName.value,
          candidates,
        });
        if (r?.ok) {
          showHud(`已加入离线缓存（共 ${candidates.length} 条线路兜底 + 自动缓存弹幕）`);
        } else {
          showHud(`缓存启动失败：${r?.error || '未知错误'}`);
        }
      } catch (e) {
        showHud(`缓存失败：${e.message}`);
      } finally {
        dlBusy.value = false;
      }
    }

    const sideOpen = ref(true);
    const sideTab = ref('info'); // 'info' | 'rel'
    const epAsc = ref(true);
    const blurbExpand = ref(false);
    const pinned = ref(false);
    const openMenu = ref(''); // '' | 'sr' | 'speed'

    const errorMsg = ref('');
    const loading = ref(false);
    const engine = ref('hls'); // 'hls' | 'native' | 'mpv'
    const preferMpv = ref(false);
    const stats = reactive({ w: 0, h: 0, fps: 0 });

    const state = reactive({
      time: 0, duration: 0, bufferedEnd: 0, paused: true, volume: 100, muted: false, speed: 1,
      fullscreen: false, ctrlHidden: false,
    });

    const enhance = reactive({
      sr: 'off', srEngine: '', memc: false, srBusy: false, memcBusy: false,
      srError: '', memcError: '',
    });
    let webglRenderer = null;

    const dragging = ref(false);
    const dragFrac = ref(0);
    const hoverFrac = ref(-1);

    const resumeToast = reactive({ show: false, timeText: '', target: 0 });
    let resumeTimer = 0;
    let resumeHandled = false;

    const hudText = ref('');
    let hudTimer = 0;
    function showHud(text, persist = false) {
      hudText.value = text;
      clearTimeout(hudTimer);
      if (!persist) hudTimer = setTimeout(() => { hudText.value = ''; }, 1400);
    }

    let hls = null;
    let netRetry = 0;
    let mediaRetry = 0;
    let lastSaveWall = 0;
    let offMpvEvt = null;
    let resizeObs = null;
    let hideCtrlTimer = 0;

    const curEps = computed(() => props.lines[props.activeLine]?.episodes || []);

    // ---- 线路探测状态（体积 / 延迟 / 状态码）----
    const lineProbe = reactive({ loading: false, done: false, items: [] });
    function fmtBytes(n) {
      const b = Number(n) || 0;
      if (b <= 0) return '';
      if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
      if (b >= 1048576) return (b / 1048576).toFixed(0) + ' MB';
      if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
      return b + ' B';
    }
    async function probeAllLines() {
      if (!api?.probeLines || lineProbe.loading) return;
      const urls = (props.lines || []).map((ln) => ln?.episodes?.[0]?.url || '');
      if (!urls.length) return;
      lineProbe.loading = true;
      lineProbe.done = false;
      try {
        const r = await api.probeLines(urls, document.referrer || '');
        if (r?.ok && Array.isArray(r.data)) lineProbe.items = r.data;
      } catch {}
      lineProbe.loading = false;
      lineProbe.done = true;
    }

    const curEpName = computed(() => curEps.value[props.activeEp]?.name || `第${props.activeEp + 1}集`);
    const hasNext = computed(() => props.activeEp + 1 < curEps.value.length);

    function buildProxyUrl(url) {
      if (!url) return '';
      try {
        if (/^https?:\/\//i.test(url) && !url.startsWith(location.origin)) {
          const u = new URL(url);
          return `/proxy?url=${encodeURIComponent(url)}&ref=${encodeURIComponent(u.origin + '/')}`;
        }
      } catch {}
      return url;
    }

    function destroyHls() {
      if (hls) { try { hls.destroy(); } catch {} hls = null; }
    }

    function destroyWebglSr() {
      if (webglRenderer) {
        try { webglRenderer.destroy(); } catch {}
        webglRenderer = null;
      }
      if (enhance.srEngine === 'webgl2') enhance.srEngine = '';
    }

    let transcodeOffset = 0;
    let transcodeUrl = '';
    let hevcProbeTimer = 0;

    function clearHevcProbe() {
      if (hevcProbeTimer) { clearTimeout(hevcProbeTimer); hevcProbeTimer = 0; }
    }

    function stopVideoEl() {
      clearHevcProbe();
      clearHevcProbe();
      clearMpvWatchdog();
      destroyWebglSr();
      destroyHls();
      transcodeOffset = 0;
      transcodeUrl = '';
      const v = videoEl.value;
      if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch {} }
    }

    function loadWithTranscode(rawUrl, seekToSec = 0) {
      const v = videoEl.value;
      if (!v || !rawUrl) return false;
      if (!props.ffmpegInfo?.available) return false;
      clearHevcProbe();
      destroyHls();
      let ref = '';
      try { ref = new URL(rawUrl).origin + '/'; } catch {}
      const startSec = Number.isFinite(seekToSec) && seekToSec > 0 ? seekToSec : 0;
      transcodeUrl = rawUrl;
      transcodeOffset = startSec;
      engine.value = 'transcode';
      loading.value = true;
      errorMsg.value = '';
      const src = `/transcode?url=${encodeURIComponent(rawUrl)}&ref=${encodeURIComponent(ref)}&t=${startSec.toFixed(2)}&_=${Date.now()}`;
      v.src = src;
      v.playbackRate = state.speed;
      v.play().catch(() => {});
      const enc = props.ffmpegInfo.encoder || 'h264';
      showHud(`H.265 已切换本地 FFmpeg 硬解转码 (${enc})`);
      if (enhance.sr !== 'off') {
        void applyWebglSuperRes(enhance.sr).catch(() => {});
      }
      return true;
    }

    function saveProgress(cur, dur) {
      if (!props.vod?.id) return;
      const now = Date.now();
      if (now - lastSaveWall < 2000) return;
      lastSaveWall = now;
      const key = epProgressKey(props.vod.id, props.activeEp);
      if (dur > 40 && cur > dur - 15) {
        try { localStorage.removeItem(key); } catch {}
        return;
      }
      if (cur >= 5) {
        try { localStorage.setItem(key, String(Math.floor(cur))); } catch {}
        emit('progress-save', Math.floor(cur));
      }
    }

    function clearResumeToast() {
      clearTimeout(resumeTimer);
      resumeToast.show = false;
    }
    function startResumeTimer() {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => { resumeToast.show = false; }, 5000);
    }

    function tryResumeIfSaved(dur) {
      if (resumeHandled || !props.autoResume || !props.vod?.id) return;
      resumeHandled = true;
      const key = epProgressKey(props.vod.id, props.activeEp);
      let saved = 0;
      try { saved = Number(localStorage.getItem(key) || 0); } catch {}
      if (saved >= 15 && (!dur || !Number.isFinite(dur) || saved < dur - 20)) {
        if (engine.value === 'mpv') {
          api?.cmd?.(['seek', saved, 'absolute']).catch(() => {});
        } else if (videoEl.value) {
          videoEl.value.currentTime = saved;
        }
        state.time = saved;
        resumeToast.timeText = fmtTime(saved);
        resumeToast.target = saved;
        resumeToast.show = true;
        startResumeTimer();
      }
    }

    function restartFromZero() {
      clearResumeToast();
      if (props.vod?.id) {
        try { localStorage.removeItem(epProgressKey(props.vod.id, props.activeEp)); } catch {}
      }
      seekAbsolute(0);
      if (state.paused) togglePause();
    }

    let mpvFrameCount = 0;
    let mpvWatchdog = 0;

    function clearMpvWatchdog() {
      if (mpvWatchdog) { clearTimeout(mpvWatchdog); mpvWatchdog = 0; }
    }

    function drawVideoFrame(vf) {
      try {
        const cvs = canvasEl.value;
        if (!cvs || engine.value !== 'mpv') return;
        mpvFrameCount++;
        clearMpvWatchdog();
        const w = cvs.width || 1280;
        const h0 = cvs.height || 720;
        const ctx = cvs.getContext('2d', { alpha: false });
        if (!ctx) return;
        const fw = vf.displayWidth || vf.codedWidth || w;
        const fh = vf.displayHeight || vf.codedHeight || h0;
        if (fw > 0 && fh > 0) {
          const scale = Math.min(w / fw, h0 / fh);
          const dw = Math.round(fw * scale);
          const dh = Math.round(fh * scale);
          const dx = Math.floor((w - dw) / 2);
          const dy = Math.floor((h0 - dh) / 2);
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, w, h0);
          ctx.drawImage(vf, dx, dy, dw, dh);
        } else {
          ctx.drawImage(vf, 0, 0, w, h0);
        }
      } catch {} finally {
        try { vf.close?.(); } catch {}
      }
    }

    // electron-libmpv CPU 软渲回退帧绘制（当共享纹理失败自动降级时仍能正常出画）
    let swOffCanvas = null;
    function drawSoftwareFrame(sf) {
      try {
        const cvs = canvasEl.value;
        if (!cvs || engine.value !== 'mpv' || !sf || !sf.width || !sf.height || !sf.buffer) return;
        mpvFrameCount++;
        clearMpvWatchdog();
        const fw = Number(sf.width);
        const fh = Number(sf.height);
        const raw = sf.buffer instanceof Uint8ClampedArray
          ? sf.buffer
          : new Uint8ClampedArray(sf.buffer.buffer || sf.buffer, sf.buffer.byteOffset || 0, fw * fh * 4);
        if (raw.length < fw * fh * 4) return;
        if (!swOffCanvas) swOffCanvas = document.createElement('canvas');
        if (swOffCanvas.width !== fw || swOffCanvas.height !== fh) {
          swOffCanvas.width = fw;
          swOffCanvas.height = fh;
        }
        const offCtx = swOffCanvas.getContext('2d');
        offCtx.putImageData(new ImageData(raw, fw, fh), 0, 0);

        const w = cvs.width || 1280;
        const h0 = cvs.height || 720;
        const ctx = cvs.getContext('2d', { alpha: false });
        if (!ctx) return;
        const scale = Math.min(w / fw, h0 / fh);
        const dw = Math.round(fw * scale);
        const dh = Math.round(fh * scale);
        const dx = Math.floor((w - dw) / 2);
        const dy = Math.floor((h0 - dh) / 2);
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, w, h0);
        ctx.drawImage(swOffCanvas, dx, dy, dw, dh);
      } catch {}
    }

    const mpvFailedUrls = new Set();
    let hevcSwitching = false;

    async function tryHevcFallback(rawUrl, seekSec = 0) {
      if (!rawUrl || hevcSwitching) return false;
      // 1) 桌面端优先自动切 libmpv 原生硬解/软解 H.265（零转码、可自由拖动、支持 10-bit）
      if (props.hevcAutoMpv && props.mpvAvailable && !mpvFailedUrls.has(rawUrl)) {
        hevcSwitching = true;
        try {
          destroyHls();
          clearHevcProbe();
          showHud('检测到 H.265/HEVC，已自动切换 libmpv 原生播放…', true);
          await loadWithMpv(rawUrl, seekSec);
          showHud('已自动切换 libmpv 原生解码 H.265');
          return true;
        } catch {
          mpvFailedUrls.add(rawUrl);
        } finally {
          hevcSwitching = false;
        }
      }
      // 2) 若 libmpv 不可用或共享纹理已失败，再降级到本地 FFmpeg 实时转码
      if (loadWithTranscode(rawUrl, seekSec)) return true;
      return false;
    }

    function syncCanvasSize() {
      const stage = stageEl.value;
      const cvs = canvasEl.value;
      if (!stage || !cvs) return;
      const rect = stage.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(320, Math.round(rect.width * dpr));
      const h0 = Math.max(180, Math.round(rect.height * dpr));
      if (cvs.width !== w || cvs.height !== h0) {
        cvs.width = w;
        cvs.height = h0;
        if (engine.value === 'mpv') api?.resize?.(w, h0);
      }
    }

    async function loadWithMpv(url, seekToSec = 0) {
      if (!api?.open || !api?.play) throw new Error('当前环境不支持 libmpv');
      loading.value = true;
      errorMsg.value = '';
      stopVideoEl();

      const rect = stageEl.value?.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(640, Math.round((rect?.width || 1280) * dpr));
      const h0 = Math.max(360, Math.round((rect?.height || 720) * dpr));

      const openRes = await api.open({ width: w, height: h0 });
      if (!openRes?.ok || !openRes.surface) {
        throw new Error(openRes?.error || 'libmpv 共享纹理不可用');
      }
      if (openRes.gpuInfo) emit('gpu-ready', openRes.gpuInfo);

      engine.value = 'mpv';
      preferMpv.value = true;
      syncCanvasSize();

      const playRes = await api.play({ url, mode: 'mpv', seekTo: seekToSec });
      if (!playRes?.ok) throw new Error(playRes?.error || 'libmpv 加载失败');
      await api.cmd?.(['set_property', 'volume', state.muted ? 0 : state.volume]).catch(() => {});
      await api.cmd?.(['set_property', 'speed', state.speed]).catch(() => {});
      loading.value = false;

      // 看门狗：若 3 秒内未收到任何共享纹理帧（例如 Invalid ntHandle value），自动回退 HLS 避免黑屏
      mpvFrameCount = 0;
      clearMpvWatchdog();
      const savedSr = enhance.sr;
      mpvWatchdog = setTimeout(async () => {
        if (engine.value !== 'mpv' || mpvFrameCount > 0) return;
        if (enhance.srBusy || enhance.memcBusy) return;
        mpvFailedUrls.add(url);
        preferMpv.value = false;
        await api?.stopMpv?.().catch(() => {});
        engine.value = 'hls';
        showHud('libmpv 共享纹理无画面，已自动切回 HLS');
        await load(props.src, state.time || seekToSec || 0);
        if (savedSr && savedSr !== 'off') {
          try { await applyWebglSuperRes(savedSr); } catch {}
        }
      }, 8500);
    }

    // 把伪协议 / 需要解析的地址换成真实可播 URL
    async function resolvePlayUrl(url) {
      if (!url) return '';
      if (/^https?:\/\//i.test(url) || url.startsWith('/offline/')) return url;
      if (url.startsWith('kazumi|') && api?.rulePlay) {
        showHud('正在用无头 WebView 嗅探规则流地址…', true);
        const r = await api.rulePlay(url);
        hudText.value = '';
        if (r?.ok && r.url) return r.url;
        return '';
      }
      try {
        const r = await backendApi('resolve', { url });
        return r?.url || r?.realUrl || r?.data?.url || '';
      } catch { return ''; }
    }

    async function load(url, seekToSec = 0) {
      if (!url) return;
      // 关键：伪协议先解析，拿不到真 URL 就报错退出
      const realUrl = await resolvePlayUrl(url);
      if (!realUrl) {
        errorMsg.value = '当前线路地址无法解析，请切换其他线路';
        loading.value = false;
        return;
      }
      url = realUrl;
      clearResumeToast();
      resumeHandled = seekToSec > 0;
      loading.value = true;
      errorMsg.value = '';
      clearHevcProbe();
      transcodeOffset = 0;
      transcodeUrl = '';
      netRetry = 0;
      mediaRetry = 0;
      stats.w = 0; stats.h = 0; stats.fps = 0;

      if (preferMpv.value && props.mpvAvailable) {
        try {
          await loadWithMpv(url, seekToSec);
          return;
        } catch (e) {
          preferMpv.value = false;
          enhance.srError = `已回退 hls.js（${e.message}）`;
        }
      }

      await api?.stopMpv?.().catch(() => {});
      const v = videoEl.value;
      if (!v) return;
      destroyHls();

      const playSrc = buildProxyUrl(url);
      const isM3u8 = /\.m3u8(\?|$)/i.test(url) || url.includes('type=hls') || /\.m3u8/i.test(url);

      try {
        if (isM3u8 && Hls.isSupported()) {
          hls = new Hls({
            maxBufferLength: 60,
            maxMaxBufferLength: 150,
            maxBufferSize: 180 * 1000 * 1000,
            backBufferLength: 30,
            maxBufferHole: 0.5,
            highBufferWatchdogPeriod: 2,
            startFragPrefetch: true,
            enableWorker: true,
            lowLatencyMode: false,
            fragLoadingMaxRetry: 6,
            manifestLoadingMaxRetry: 4,
            manifestLoadingTimeOut: 20000,
            fragLoadingTimeOut: 25000,
          });
          hls.loadSource(playSrc);
          hls.attachMedia(v);
          hls.on(Hls.Events.ERROR, (_e, d) => {
            if (!d.fatal) return;
            const detail = String(d.details || '');
            const isHevcErr = /bufferAddCodecError|manifestIncompatibleCodecsError|fragParsingError/i.test(detail)
              || /hvc1|hev1|hevc|h265/i.test(String(d.error?.message || d.mimeType || ''));
            if (isHevcErr) {
              void tryHevcFallback(url, state.time || seekToSec || 0).then((ok) => {
                if (ok) return;
                errorMsg.value = `当前线路为 H.265/HEVC 编码（${detail || d.type}）。点击右下角切到 MPV 内核，或将 ffmpeg.exe 放入 vendor/ffmpeg/ffmpeg.exe 即可播放。`;
                loading.value = false;
              });
              return;
            }
            if (d.type === Hls.ErrorTypes.NETWORK_ERROR && netRetry < 5) {
              netRetry++;
              hls.startLoad();
            } else if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetry < 3) {
              mediaRetry++;
              hls.recoverMediaError();
            } else {
              errorMsg.value = `播放失败: ${d.details || d.type}`;
              loading.value = false;
            }
          });
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            loading.value = false;
            if (seekToSec > 0) v.currentTime = seekToSec;
            v.playbackRate = state.speed;
            v.play().catch(() => {});
            if (enhance.sr !== 'off' && engine.value !== 'mpv') { void applyWebglSuperRes(enhance.sr).catch(() => {}); }
          });
          engine.value = 'hls';
          return;
        }

        v.src = playSrc;
        engine.value = 'native';
        v.load();
        if (seekToSec > 0) v.currentTime = seekToSec;
        v.playbackRate = state.speed;
        v.play().catch(() => {});
        loading.value = false;
      } catch (e) {
        errorMsg.value = '加载失败: ' + e.message;
        loading.value = false;
      }
    }

    async function switchEngine(wantMpv) {
      if (!props.src) return;
      const cur = state.time || 0;
      preferMpv.value = wantMpv;
      if (!wantMpv) {
        enhance.sr = 'off';
        enhance.memc = false;
        await api?.resetEnhance?.().catch(() => {});
      }
      await load(props.src, cur);
      showHud(wantMpv ? '已切换至 libmpv 增强引擎' : '已切换至 hls.js 轻量引擎');
    }

    function togglePause() {
      if (engine.value === 'mpv') {
        api?.cmd?.(['cycle', 'pause']).catch(() => {});
        return;
      }
      const v = videoEl.value;
      if (!v) return;
      v.paused ? v.play().catch(() => {}) : v.pause();
    }

    function seekAbsolute(sec) {
      if (!Number.isFinite(sec)) return;
      const dur = state.duration || 0;
      const target = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec);
      state.time = target;
      if (engine.value === 'mpv') {
        api?.cmd?.(['seek', target, 'absolute']).catch(() => {});
        return;
      }
      if (engine.value === 'transcode' && transcodeUrl) {
        loadWithTranscode(transcodeUrl, target);
        return;
      }
      if (videoEl.value) videoEl.value.currentTime = target;
    }

    function seekDelta(delta) {
      seekAbsolute((state.time || 0) + delta);
      showHud(`${delta >= 0 ? '快进' : '快退'} ${Math.abs(delta)} 秒`);
    }

    function setVolume(val) {
      const nv = Math.max(0, Math.min(100, Math.round(Number(val))));
      state.volume = nv;
      if (nv > 0) state.muted = false;
      if (engine.value === 'mpv') {
        api?.cmd?.(['set_property', 'volume', nv]).catch(() => {});
        if (nv > 0) api?.cmd?.(['set_property', 'mute', false]).catch(() => {});
        return;
      }
      if (videoEl.value) { videoEl.value.volume = nv / 100; if (nv > 0) videoEl.value.muted = false; }
    }

    function toggleMute() {
      state.muted = !state.muted;
      if (engine.value === 'mpv') {
        api?.cmd?.(['set_property', 'mute', state.muted]).catch(() => {});
        return;
      }
      if (videoEl.value) videoEl.value.muted = state.muted;
    }

    function setSpeed(val) {
      const sp = Number(val) || 1;
      state.speed = sp;
      openMenu.value = '';
      if (engine.value === 'mpv') api?.cmd?.(['set_property', 'speed', sp]).catch(() => {});
      else if (videoEl.value) videoEl.value.playbackRate = sp;
      showHud(`倍速 ${sp}x`);
    }

    function toggleFullscreen() {
      const el = leftEl.value;
      if (!el) return;
      document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen?.();
    }

    async function togglePin() {
      pinned.value = !pinned.value;
      await api?.winSetPin?.(pinned.value).catch(() => {});
      showHud(pinned.value ? '窗口已置顶' : '已取消置顶');
    }

    function calcBarFrac(ev) {
      const bar = progressEl.value;
      if (!bar) return 0;
      const r = bar.getBoundingClientRect();
      if (!r.width) return 0;
      return Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    }

    function onBarMouseDown(ev) {
      if (ev.button !== 0 || !state.duration) return;
      ev.preventDefault();
      dragging.value = true;
      dragFrac.value = calcBarFrac(ev);
      const onMove = (mEv) => {
        dragFrac.value = calcBarFrac(mEv);
        hoverFrac.value = dragFrac.value;
      };
      const onUp = (uEv) => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        const f = calcBarFrac(uEv);
        dragging.value = false;
        seekAbsolute(f * state.duration);
        bumpAutoHide();
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }

    function bumpAutoHide() {
      state.ctrlHidden = false;
      clearTimeout(hideCtrlTimer);
      if (state.fullscreen && !state.paused && !dragging.value && !openMenu.value && !traceModal.show && !dlnaModal.show) {
        hideCtrlTimer = setTimeout(() => { state.ctrlHidden = true; }, 2500);
      }
    }

    async function ensureMpvForEnhance() {
      if (!props.mpvAvailable) throw new Error('未检测到 libmpv-2.dll / bridge.dll');
      if (engine.value !== 'mpv') {
        const realUrl = await resolvePlayUrl(props.src);
        if (!realUrl) throw new Error('当前线路地址无法解析，请切换线路后再试');
        await loadWithMpv(realUrl, state.time || 0);
      }
      // 暂停时 estimated-vf-fps 不会更新，先确保处于播放状态
      await api?.cmd?.(['set_property', 'pause', false]).catch(() => {});
      // 等待 libmpv 解出首帧 video-params，避免刚 loadfile 就挂载 RIFE 报“无法读取视频参数”
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const vp = await api?.get?.('video-params').catch(() => null);
        if (vp?.ok && vp.data && Number(vp.data.w) > 0) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('等待 libmpv 首帧解码超时，请先切到 MPV 正常播放后再开启');
    }

    async function applyWebglSuperRes(mode) {
      if (mode === 'off') {
        if (webglRenderer) webglRenderer.setMode('off');
        enhance.sr = 'off';
        enhance.srEngine = '';
        showHud('已关闭 Anime4K 超分辨率');
        return;
      }
      const v = videoEl.value;
      const c = webglCanvasEl.value;
      if (!v || !c) throw new Error('WebGL2 画布未就绪');
      // 必须先显示画布并等 DOM 刷新，否则 c.clientWidth 为 0
      enhance.sr = mode;
      enhance.srEngine = 'webgl2';
      await nextTick();
      if (!webglRenderer) {
        webglRenderer = new Anime4KWebGLRenderer(c, v, stageEl.value);
        window.__ngdmWebglStats = () => webglRenderer?.getStats?.() || null;
      }
      webglRenderer.setMode(mode);
      const label = ANIME4K_WEBGL_PRESETS[mode]?.label || mode;
      showHud(`Anime4K WebGL2：${label}`);
    }

    async function pickSuperRes(mode) {
      openMenu.value = '';
      if (enhance.srBusy) return;
      enhance.srBusy = true; enhance.srError = '';
      try {
        if (mode === 'off') {
          if (engine.value === 'mpv' && api?.setSuperResolution) {
            const res = await api.setSuperResolution('off');
            if (!res?.ok) throw new Error(res?.error || '关闭超分失败');
          }
          if (webglRenderer) webglRenderer.setMode('off');
          enhance.sr = 'off';
          enhance.srEngine = '';
          showHud('已关闭 Anime4K 超分辨率');
          return;
        }

        // 保持当前播放内核不变：
        // - 当前在 HLS/原生内核下，直接叠跑 WebGL2 Anime4K，不再强切到 MPV 导致黑屏
        // - 当前在 MPV 内核下，走 libmpv 原生 GLSL
        if (engine.value === 'mpv' && api?.setSuperResolution) {
          destroyWebglSr();
          const res = await api.setSuperResolution(mode, props.computeShader);
          if (!res?.ok) throw new Error(res?.error || 'libmpv 超分设置失败');
          enhance.sr = mode;
          enhance.srEngine = 'mpv';
          const lblMap = { kazumi_efficiency: 'Kazumi 效率 (CS)', kazumi_quality: 'Kazumi 质量 (CS)' };
          showHud(`Anime4K (libmpv)：${lblMap[mode] || ANIME4K_WEBGL_PRESETS[mode]?.label || mode}`);
          return;
        }

        const webglMode = mode === 'kazumi_efficiency' ? 'performance' : (mode === 'kazumi_quality' ? 'quality' : mode);
        await applyWebglSuperRes(webglMode);
      } catch (e) {
        enhance.srError = e.message;
        enhance.sr = 'off';
        enhance.srEngine = '';
        showHud(e.message || '超分辨率设置失败');
      } finally {
        enhance.srBusy = false;
      }
    }

    async function toggleMemc() {
      if (enhance.memcBusy || !api?.setInterpolation) return;
      enhance.memcBusy = true; enhance.memcError = '';
      const want = !enhance.memc;
      try {
        if (want) await ensureMpvForEnhance();
        const res = await api.setInterpolation(want);
        if (!res.ok) {
          enhance.memcError = res.error;
          enhance.memc = false;
          showHud(res.error || 'AI超帧启动失败');
        } else {
          enhance.memc = want;
          showHud(want ? '60 FPS AI超帧已开启' : 'AI超帧已关闭');
        }
      } catch (e) {
        enhance.memcError = e.message;
        enhance.memc = false;
        showHud(e.message || 'AI超帧启动失败');
      } finally { enhance.memcBusy = false; }
    }

    let rightHoldTimer = 0;
    let rightBoosting = false;
    let prevSpeedBeforeBoost = 1;

    // ---- 帧步进（MPV 内核专用）----
    async function stepFrame(dir = 1) {
      if (engine.value !== 'mpv') {
        showHud('帧步进需要 libmpv 内核，当前是 hls.js');
        return;
      }
      try {
        const r = await api?.frameStep?.(dir);
        if (r?.ok) {
          const t = r.data?.time;
          showHud(typeof t === 'number' ? `帧步进 ${dir > 0 ? '→' : '←'} ${t.toFixed(2)}s` : '帧步进');
          if (typeof t === 'number') state.time = t;
        } else {
          showHud(`帧步进失败：${r?.error || '未知'}`);
        }
      } catch (e) { showHud(`帧步进失败：${e.message}`); }
    }

    // ---- MPV 解码状态轮询 ----
    const mpvStats = reactive({
      decoder: '', codec: '', width: 0, height: 0, fps: 0, vfFps: 0,
      bitrate: 0, cacheDur: 0, cacheSpeed: 0, dropFrames: 0, active: false,
    });
    let statsTimer = 0;
    async function pollMpvStats() {
      if (engine.value !== 'mpv' || !api?.mpvStats) { mpvStats.active = false; return; }
      try {
        const r = await api.mpvStats();
        if (!r?.ok) return;
        const d = r.data || {};
        mpvStats.active = true;
        mpvStats.decoder = d._decoder || '未知';
        mpvStats.codec = String(d['video-codec'] || d['video-format'] || '');
        mpvStats.width = Number(d.width) || 0;
        mpvStats.height = Number(d.height) || 0;
        mpvStats.fps = Number(d.fps) || 0;
        mpvStats.vfFps = Number(d['estimated-vf-fps']) || 0;
        mpvStats.bitrate = Number(d['video-bitrate']) || 0;
        mpvStats.cacheDur = Number(d['demuxer-cache-duration']) || 0;
        mpvStats.cacheSpeed = Number(d['cache-speed']) || 0;
        mpvStats.dropFrames = Number(d['drop-frame-count']) || 0;
      } catch {}
    }

    function onKeyDown(ev) {
      const tag = (ev.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (ev.code === 'Space') { ev.preventDefault(); togglePause(); }
      else if (ev.code === 'ArrowLeft') { ev.preventDefault(); seekDelta(-5); }
      else if (ev.code === 'ArrowRight') {
        ev.preventDefault();
        if (ev.repeat) return;
        rightBoosting = false;
        clearTimeout(rightHoldTimer);
        rightHoldTimer = setTimeout(() => {
          rightBoosting = true;
          prevSpeedBeforeBoost = state.speed;
          if (engine.value === 'mpv') api?.cmd?.(['set_property', 'speed', 2]).catch(() => {});
          else if (videoEl.value) videoEl.value.playbackRate = 2;
          showHud('倍速播放中 2.0x >>', true);
        }, 280);
      }
      else if (ev.code === 'ArrowUp') { ev.preventDefault(); setVolume(state.volume + 5); showHud(`音量 ${state.volume}%`); }
      else if (ev.code === 'ArrowDown') { ev.preventDefault(); setVolume(state.volume - 5); showHud(`音量 ${state.volume}%`); }
      else if (ev.key === 'f' || ev.key === 'F') { ev.preventDefault(); toggleFullscreen(); }
      else if (ev.key === 's' || ev.key === 'S') { ev.preventDefault(); skipOpNow(skipOpCfg.sec); }
      else if (ev.key === 'm' || ev.key === 'M') { ev.preventDefault(); toggleMute(); showHud(state.muted ? '已静音' : '取消静音'); }
      else if ((ev.key === 'n' || ev.key === 'N') && hasNext.value) { ev.preventDefault(); emit('next'); }
      else if (ev.key === ',' || ev.key === '<') { ev.preventDefault(); stepFrame(-1); }
      else if (ev.key === '.' || ev.key === '>') { ev.preventDefault(); stepFrame(1); }
      else if (ev.key === 'Escape' && !document.fullscreenElement) {
        if (dlnaModal.show) dlnaModal.show = false;
        else if (traceModal.show) traceModal.show = false;
        else if (openMenu.value) openMenu.value = '';
        else emit('back');
      }
    }

    function onKeyUp(ev) {
      if (ev.code !== 'ArrowRight') return;
      clearTimeout(rightHoldTimer);
      if (rightBoosting) {
        rightBoosting = false;
        if (engine.value === 'mpv') api?.cmd?.(['set_property', 'speed', prevSpeedBeforeBoost]).catch(() => {});
        else if (videoEl.value) videoEl.value.playbackRate = prevSpeedBeforeBoost;
        hudText.value = '';
      } else {
        seekDelta(5);
      }
    }

    function onFsChange() {
      state.fullscreen = !!document.fullscreenElement;
      if (!state.fullscreen) {
        clearTimeout(hideCtrlTimer);
        state.ctrlHidden = false;
      } else {
        bumpAutoHide();
      }
      setTimeout(syncCanvasSize, 80);
    }

    function onGlobalClick() {
      if (openMenu.value) openMenu.value = '';
    }

    function onMouseUpBack(ev) {
      if (ev.button === 3) {
        ev.preventDefault();
        emit('back');
      }
    }

    onMounted(() => {
      const v = videoEl.value;
      if (v) {
        const upd = () => {
          if (engine.value === 'mpv') return;
          state.time = (engine.value === 'transcode' ? transcodeOffset : 0) + (v.currentTime || 0);
          if (Number.isFinite(v.duration) && v.duration > 0) state.duration = v.duration;
          state.paused = v.paused;
          state.muted = v.muted;
          state.volume = Math.round((v.volume ?? 1) * 100);
          stats.w = v.videoWidth || 0;
          stats.h = v.videoHeight || 0;
          let bufEnd = 0;
          try {
            const b = v.buffered;
            const cur = v.currentTime || 0;
            for (let i = 0; i < b.length; i++) {
              if (b.start(i) <= cur + 1.5 && b.end(i) > bufEnd) bufEnd = b.end(i);
            }
            if (!bufEnd && b.length) bufEnd = b.end(b.length - 1);
          } catch {}
          state.bufferedEnd = bufEnd;
          if (!v.paused) { saveProgress(state.time, state.duration); checkAutoSkipOp(state.time); }
        };
        v.addEventListener('timeupdate', upd);
        v.addEventListener('progress', upd);
        v.addEventListener('durationchange', upd);
        v.addEventListener('play', () => { upd(); bumpAutoHide(); });
        v.addEventListener('pause', () => { upd(); state.ctrlHidden = false; });
        v.addEventListener('volumechange', upd);
        v.addEventListener('loadedmetadata', () => {
          upd();
          loading.value = false;
          tryResumeIfSaved(v.duration);
        });
        v.addEventListener('waiting', () => { if (engine.value !== 'mpv') loading.value = true; });
        v.addEventListener('playing', () => {
          if (engine.value === 'mpv') return;
          loading.value = false;
          // 探测“有声音无画面”（典型 H.265 音频可解但视频黑屏）→ 优先切 libmpv 原生解码，再兜底 FFmpeg 转码
          if ((engine.value === 'hls' || engine.value === 'native') && !v.videoWidth && (props.mpvAvailable || props.ffmpegInfo?.available)) {
            clearHevcProbe();
            hevcProbeTimer = setTimeout(() => {
              if ((engine.value === 'hls' || engine.value === 'native') && !v.paused && !v.videoWidth && props.src) {
                void resolvePlayUrl(props.src).then((real) => {
                  if (real) void tryHevcFallback(real, state.time || 0);
                });
              }
            }, 1500);
          }
        });
        v.addEventListener('ended', () => {
          if (engine.value === 'mpv') return;
          if (props.vod?.id) { try { localStorage.removeItem(epProgressKey(props.vod.id, props.activeEp)); } catch {} }
          if (props.autoNext && hasNext.value) {
            showHud('即将自动播放下一集…');
            setTimeout(() => emit('next'), 1600);
          }
        });
        v.addEventListener('error', () => {
          if (engine.value === 'mpv') return;
          const e = v.error;
          if (!e) return;
          if ((e.code === 3 || e.code === 4) && engine.value !== 'transcode' && (props.mpvAvailable || props.ffmpegInfo?.available) && props.src) {
            void resolvePlayUrl(props.src).then(async (real) => {
              if (real && await tryHevcFallback(real, state.time || 0)) return;
              const map = { 1: '加载被中断', 2: '网络错误', 3: '解码错误', 4: '格式不支持或地址失效' };
              errorMsg.value = `播放错误: ${map[e.code] || e.code}` + (e.message ? ` (${e.message})` : '');
              loading.value = false;
            });
            return;
          }
          const map = { 1: '加载被中断', 2: '网络错误', 3: '解码错误', 4: '格式不支持或地址失效' };
          errorMsg.value = `播放错误: ${map[e.code] || e.code}` + (e.message ? ` (${e.message})` : '');
          loading.value = false;
        });
      }

      if (frameBus?.setHandler) frameBus.setHandler(drawVideoFrame);
      if (frameBus?.setSoftwareHandler) frameBus.setSoftwareHandler(drawSoftwareFrame);
      if (api?.onMpvEvent) {
        offMpvEvt = api.onMpvEvent((evt) => {
          if (engine.value !== 'mpv') return;
          if (evt.event === 'property-change') {
            if (evt.name === 'time-pos' && typeof evt.data === 'number') {
              state.time = evt.data;
              if (!state.paused) { saveProgress(state.time, state.duration); checkAutoSkipOp(state.time); }
            } else if (evt.name === 'duration' && typeof evt.data === 'number') {
              state.duration = evt.data;
              tryResumeIfSaved(evt.data);
            } else if (evt.name === 'pause' && typeof evt.data === 'boolean') {
              state.paused = evt.data;
              if (evt.data) state.ctrlHidden = false;
              else bumpAutoHide();
            } else if (evt.name === 'width' && typeof evt.data === 'number') stats.w = evt.data;
            else if (evt.name === 'height' && typeof evt.data === 'number') stats.h = evt.data;
            else if (evt.name === 'estimated-vf-fps' && typeof evt.data === 'number') stats.fps = Math.round(evt.data * 10) / 10;
            else if (evt.name === 'core-idle' && typeof evt.data === 'boolean') loading.value = evt.data && !state.paused;
          } else if (evt.event === 'end-file' && evt.reason === 'eof') {
            if (props.vod?.id) { try { localStorage.removeItem(epProgressKey(props.vod.id, props.activeEp)); } catch {} }
            if (props.autoNext && hasNext.value) {
              showHud('即将自动播放下一集…');
              setTimeout(() => emit('next'), 1600);
            }
          }
        });
      }

      let resizeTimer = 0;
      if (stageEl.value && typeof ResizeObserver !== 'undefined') {
        resizeObs = new ResizeObserver(() => {
          clearTimeout(resizeTimer);
          resizeTimer = setTimeout(syncCanvasSize, 80);
        });
        resizeObs.observe(stageEl.value);
      }

      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('click', onGlobalClick);
      window.addEventListener('mouseup', onMouseUpBack);
      document.addEventListener('fullscreenchange', onFsChange);
      if (props.src) load(props.src);
      void fetchDanmakuForCurrent();
      dmRaf = requestAnimationFrame(renderDanmakuLoop);
      // MPV 状态轮询：仅在 libmpv 内核下每 1.5 秒拉一次解码信息
      statsTimer = setInterval(pollMpvStats, 1500);
      void pollMpvStats();
    });

    onBeforeUnmount(() => {
      clearTimeout(resumeTimer);
      clearInterval(statsTimer);
      clearTimeout(hudTimer);
      clearTimeout(hideCtrlTimer);
      clearTimeout(rightHoldTimer);
      if (dmRaf) cancelAnimationFrame(dmRaf);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('click', onGlobalClick);
      window.removeEventListener('mouseup', onMouseUpBack);
      document.removeEventListener('fullscreenchange', onFsChange);
      destroyWebglSr();
      try { resizeObs?.disconnect(); } catch {}
      try { offMpvEvt?.(); } catch {}
      try { frameBus?.setHandler?.(null); } catch {}
      try { frameBus?.setSoftwareHandler?.(null); } catch {}
      stopVideoEl();
      api?.stopMpv?.().catch(() => {});
      if (pinned.value) api?.winSetPin?.(false).catch(() => {});
    });

    watch(() => [props.src, props.activeEp, props.vod?.id], ([newSrc]) => {
      syncSkipOpFromStore();
      if (newSrc) load(newSrc);
      void fetchDanmakuForCurrent();
    });

    const progressPct = computed(() => {
      if (dragging.value) return dragFrac.value * 100;
      return state.duration ? (state.time / state.duration) * 100 : 0;
    });

    return () => {
      const vod = props.vod || {};
      const tags = parseTags(vod);
      const blurb = decodeHtml(vod.blurb || vod.content || '');
      const relList = (vod.related && vod.related.length) ? vod.related : props.fallbackRelated;

      const stageChildren = [
        h('video', {
          ref: videoEl,
          class: ['video-el', { hidden: engine.value === 'mpv', 'webgl-src': engine.value !== 'mpv' && enhance.sr !== 'off' && enhance.srEngine === 'webgl2' }],
          controls: false,
          playsinline: true,
          preload: 'metadata',
          crossorigin: 'anonymous',
          onClick: togglePause,
        }),
        h('canvas', {
          ref: webglCanvasEl,
          class: ['mpv-surface', { hidden: engine.value === 'mpv' || enhance.sr === 'off' || enhance.srEngine !== 'webgl2' }],
          onClick: togglePause,
        }),
        h('canvas', {
          ref: canvasEl,
          class: ['mpv-surface', { hidden: engine.value !== 'mpv' }],
          onClick: togglePause,
        }),
        h('canvas', {
          ref: dmCanvasEl,
          class: 'dm-overlay',
        }),
      ];

      if (loading.value) {
        stageChildren.push(h('div', { class: 'stage-overlay' }, [
          h('div', { class: 'spin' }),
          h('p', null, engine.value === 'mpv' ? 'libmpv 加载中…' : '正在缓冲视频流…'),
        ]));
      }
      if (errorMsg.value) {
        stageChildren.push(h('div', { class: 'stage-overlay' }, [
          h('h3', { style: { color: '#fff' } }, '播放出错'),
          h('pre', null, errorMsg.value),
          h('div', { style: { display: 'flex', gap: '10px', marginTop: '6px' } }, [
            h('button', { class: 'primary-btn', onClick: () => load(props.src) }, '重试播放'),
            h('button', { class: 'outline-btn', disabled: sniffBusy.value, onClick: sniffFallbackPlay }, sniffBusy.value ? '嗅探中…' : 'WebView 嗅探兜底'),
          ]),
        ]));
      }
      if (stats.w) {
        const srChip = enhance.sr !== 'off'
          ? ` · Anime4K ${enhance.sr === 'performance' ? 'A' : enhance.sr === 'quality' ? 'B' : 'A+A'}${enhance.srEngine === 'webgl2' ? ' (WebGL2)' : ''}`
          : '';
        const engTag = engine.value === 'mpv'
          ? `libmpv${stats.fps ? ` · ${stats.fps}fps` : ''}${srChip}${enhance.memc ? ' · 60FPS' : ''}`
          : `${engine.value === 'transcode' ? `FFmpeg(${props.ffmpegInfo?.encoder || 'h264'})` : (engine.value === 'hls' ? 'hls.js' : '原生')}${srChip}`;
        // MPV 内核下补充解码器与缓冲信息，便于排障超分/插帧
        const decChip = (engine.value === 'mpv' && mpvStats.active && mpvStats.decoder)
          ? ` · ${mpvStats.decoder}${mpvStats.codec ? '(' + mpvStats.codec.toUpperCase() + ')' : ''}`
          : '';
        const hlsAhead = engine.value !== 'mpv' ? Math.max(0, (state.bufferedEnd || 0) - (state.time || 0)) : 0;
        const bufChip = (engine.value === 'mpv' && mpvStats.active && mpvStats.cacheDur > 0)
          ? ` · 缓冲 ${mpvStats.cacheDur.toFixed(1)}s`
          : (hlsAhead > 0.5 ? ` · 缓冲 ${hlsAhead.toFixed(0)}s` : '');
        const dropChip = (engine.value === 'mpv' && mpvStats.active && mpvStats.dropFrames > 0)
          ? ` · 丢帧 ${mpvStats.dropFrames}`
          : '';
        stageChildren.push(h('div', { class: 'stage-chip' }, `${stats.w}×${stats.h} · ${engTag}${decChip}${bufChip}${dropChip}`));
      }
      if (hudText.value) stageChildren.push(h('div', { class: 'bili-hud' }, hudText.value));
      if (resumeToast.show) {
        stageChildren.push(h('div', {
          class: 'bpx-resume-toast',
          onMouseenter: () => clearTimeout(resumeTimer),
          onMouseleave: () => startResumeTimer(),
          onClick: (ev) => ev.stopPropagation(),
        }, [
          h('button', { class: 'bpx-rt-close', onClick: clearResumeToast, title: '关闭' }, '×'),
          h('span', null, ['已为您定位至 ', h('span', { class: 'bpx-rt-time' }, resumeToast.timeText)]),
          h('button', { class: 'bpx-rt-jump', onClick: restartFromZero }, '从头播放'),
        ]));
      }
      const err = enhance.srError || enhance.memcError;
      if (err) {
        stageChildren.push(h('div', {
          class: 'err-chip',
          onClick: () => { enhance.srError = ''; enhance.memcError = ''; },
        }, err));
      }

      if (traceModal.show) {
        stageChildren.push(h('div', {
          class: 'trace-modal',
          onClick: (ev) => ev.stopPropagation(),
        }, [
          h('div', { class: 'trace-head' }, [
            h('b', null, 'trace.moe 截屏识番'),
            h('button', { class: 'trace-close', onClick: () => { traceModal.show = false; } }, '×'),
          ]),
          traceModal.loading
            ? h('div', { class: 'trace-empty' }, '正在识别当前画面…')
            : (traceModal.error
                ? h('div', { class: 'trace-empty', style: { color: '#fca5a5' } }, traceModal.error)
                : (traceModal.results.length
                    ? h('div', { class: 'trace-list' }, traceModal.results.map((r, ri) => h('div', {
                        key: ri,
                        class: 'trace-item',
                        onClick: () => {
                          traceModal.show = false;
                          emit('search-kw', r.searchKw || r.titleZh || r.titleNative || r.titleRomaji || r.titleEnglish);
                        },
                      }, [
                        r.image ? h('img', { src: r.image, referrerpolicy: 'no-referrer' }) : null,
                        h('div', { class: 'trace-info' }, [
                          h('div', { class: 'trace-name' }, r.titleZh || r.titleNative || r.titleRomaji || r.titleEnglish),
                          (r.titleZh && r.titleNative && r.titleZh !== r.titleNative)
                            ? h('div', { class: 'trace-sub', style: { fontSize: '11px', opacity: 0.72, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, r.titleNative)
                            : null,
                          h('div', { class: 'trace-meta' }, `相似度 ${r.similarity}% · 第 ${r.episode ?? '?'} 集 · ${fmtTime(r.from)}`),
                        ]),
                      ])))
                    : h('div', { class: 'trace-empty' }, '未找到匹配番剧'))),
        ]));
      }

      if (dlnaModal.show) {
        stageChildren.push(h('div', {
          class: 'trace-modal',
          onClick: (ev) => ev.stopPropagation(),
        }, [
          h('div', { class: 'trace-head' }, [
            h('b', null, `DLNA 无线投屏${dlnaModal.lanIp ? ' · ' + dlnaModal.lanIp : ''}`),
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, [
              h('button', { class: 'outline-btn', style: { height: '24px', padding: '0 8px', fontSize: '11px' }, disabled: dlnaModal.loading, onClick: openDlnaModal }, dlnaModal.loading ? '扫描中…' : '刷新'),
              h('button', { class: 'trace-close', onClick: () => { dlnaModal.show = false; } }, '×'),
            ]),
          ]),
          dlnaModal.casting
            ? h('div', { class: 'dlna-casting-bar' }, [
                h('span', null, `正在投屏：${dlnaModal.casting.name}`),
                h('button', { class: 'outline-btn', style: { height: '24px', padding: '0 8px', fontSize: '11px' }, onClick: stopTvCast }, '停止投屏'),
              ])
            : null,
          dlnaModal.loading
            ? h('div', { class: 'trace-empty' }, '正在扫描局域网电视 / 盒子设备 (SSDP)…')
            : (dlnaModal.error
                ? h('div', { class: 'trace-empty', style: { color: '#ef4444' } }, dlnaModal.error)
                : (dlnaModal.devices.length
                    ? h('div', { class: 'trace-list' }, dlnaModal.devices.map((dev) => h('div', {
                        key: dev.id,
                        class: 'trace-item',
                        onClick: () => castToTv(dev),
                      }, [
                        h('div', { class: 'trace-info' }, [
                          h('div', { class: 'trace-name' }, dev.name),
                          h('div', { class: 'trace-meta' }, [dev.host, dev.manufacturer].filter(Boolean).join(' · ') || 'MediaRenderer'),
                        ]),
                        h('span', { style: { fontSize: '11.5px', color: 'var(--accent)', fontWeight: 600, alignSelf: 'center' } }, '投屏 ›'),
                      ])))
                    : h('div', { class: 'trace-empty' }, '未发现 DLNA 电视设备（请确认电脑与电视在同一 Wi-Fi / 局域网，且已关闭 AP 隔离）'))),
        ]));
      }

      const srLabelMap = {
        off: '超分辨率',
        performance: '超分 M',
        quality: '超分 L',
        nvidia: '超分 VL',
        kazumi_efficiency: 'Kazumi 效率',
        kazumi_quality: 'Kazumi 质量',
      };
      const epListIndexed = curEps.value.map((ep, idx) => ({ ep, idx }));
      const displayEps = epAsc.value ? epListIndexed : [...epListIndexed].reverse();

      const cinemaLeft = h('div', {
        ref: leftEl,
        class: ['cinema-left', { 'fs-hide': state.ctrlHidden }],
        onMousemove: bumpAutoHide,
      }, [
        // 顶部工具栏（全屏时悬浮叠层并随 ctrlHidden 自动收起）
        h('div', { class: ['cinema-top', { hidden: state.ctrlHidden }] }, [
          h('button', {
            class: 'cinema-back',
            onClick: () => {
              if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
              emit('back');
            },
          }, [ICONS.back(), '返回主界面']),
          h('span', {
            class: 'cinema-title',
            title: vod.__bt
              ? `${vod.rawTitle || vod.name || ''} — ${curEps.value[props.activeEp]?.rawName || curEpName.value}`
              : `${vod.name || ''} · ${curEpName.value}`,
          }, (() => {
            const epObj = curEps.value[props.activeEp];
            const epLbl = epObj?.shortLabel || curEpName.value;
            return vod.name ? `${vod.name} · ${epLbl}` : epLbl;
          })()),
          h('span', { class: ['cinema-status-pill', { paused: state.paused }] }, state.paused ? '● 已暂停' : '● 播放中'),
          h('span', { class: 'c-grow' }),
          h('button', {
            class: ['cinema-tool-btn', { active: dmState.enabled }],
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px', gap: '4px' },
            title: dmState.source ? `${dmState.source}（${dmState.count} 条）` : '开关弹幕',
            onClick: () => { dmState.enabled = !dmState.enabled; showHud(dmState.enabled ? '已开启弹幕' : '已关闭弹幕'); },
          }, dmState.loading ? '弹幕…' : `弹${dmState.count ? ' ' + dmState.count : ''}`),
          h('button', {
            class: 'cinema-tool-btn',
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
            title: '导入本地弹幕 (.xml / .ass)',
            onClick: importLocalDanmaku,
          }, '导弹幕'),
          h('button', {
            class: 'cinema-tool-btn',
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
            title: '加载本地外挂字幕 (.ass / .srt / .vtt，需 MPV 内核)',
            onClick: importLocalSubtitle,
          }, '字幕'),
          h('button', {
            class: 'cinema-tool-btn',
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
            title: 'trace.moe 截取当前画面识番',
            onClick: runTraceMoe,
          }, '识番'),
          h('button', {
            class: ['cinema-tool-btn', { active: !!dlnaModal.casting }],
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
            title: 'DLNA 无线投屏到局域网电视 / 盒子',
            onClick: openDlnaModal,
          }, dlnaModal.casting ? '投屏中' : '投屏'),
          h('div', { class: 'c-pop-wrap', onClick: (e) => e.stopPropagation() }, [
            h('button', {
              class: ['cinema-tool-btn', { active: openMenu.value === 'ext' }],
              style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
              title: '一键调用外部播放器（PotPlayer / MPV / VLC）',
              onClick: () => { openMenu.value = openMenu.value === 'ext' ? '' : 'ext'; },
            }, '外播'),
            openMenu.value === 'ext'
              ? h('div', { class: 'c-pop-menu', style: { top: '36px', bottom: 'auto', minWidth: '128px' } }, [
                  { k: 'potplayer', label: 'PotPlayer 打开' },
                  { k: 'mpv', label: 'MPV 打开' },
                  { k: 'vlc', label: 'VLC 打开' },
                  ...(props.extPlayerPath ? [{ k: 'custom', label: '自定义播放器' }] : []),
                ].map((opt) => h('button', {
                  class: 'c-pop-item',
                  onClick: () => openInExternalPlayer(opt.k),
                }, opt.label)))
              : null,
          ]),
          h('button', {
            class: 'cinema-tool-btn',
            disabled: dlBusy.value,
            style: { width: 'auto', padding: '0 8px', fontSize: '11.5px' },
            title: '离线缓存当前集（自动多线路兜底 + 同步缓存弹幕）',
            onClick: cacheCurrentEpisode,
          }, dlBusy.value ? '缓存…' : '缓存'),
          h('button', {
            class: ['cinema-tool-btn', { active: pinned.value }],
            title: pinned.value ? '取消置顶' : '窗口置顶',
            onClick: togglePin,
          }, ICONS.pin()),
          h('button', {
            class: ['cinema-tool-btn', { active: sideOpen.value }],
            title: sideOpen.value ? '收起侧栏' : '展开侧栏',
            onClick: () => { sideOpen.value = !sideOpen.value; setTimeout(syncCanvasSize, 60); },
          }, ICONS.panel()),
          !sideOpen.value ? renderWinBtns() : null,
        ]),

        // 视频舞台
        h('div', { ref: stageEl, class: 'cinema-stage', onDblclick: toggleFullscreen }, stageChildren),

        // 底部影院控制栏
        h('div', { class: ['cinema-ctrl', { hidden: state.ctrlHidden }] }, [
          h('div', {
            ref: progressEl,
            class: ['c-progress', { dragging: dragging.value }],
            onMousedown: onBarMouseDown,
            onMousemove: (ev) => { if (!dragging.value) hoverFrac.value = calcBarFrac(ev); },
            onMouseleave: () => { if (!dragging.value) hoverFrac.value = -1; },
          }, [
            (() => {
              const dur = state.duration || 0;
              const bufTime = engine.value === 'mpv'
                ? (state.time || 0) + (mpvStats.cacheDur || 0)
                : (state.bufferedEnd || 0);
              const bufPct = dur > 0 ? Math.max(0, Math.min(100, (bufTime / dur) * 100)) : 0;
              return bufPct > 0 ? h('div', { class: 'c-progress-buf', style: { width: bufPct.toFixed(2) + '%' } }) : null;
            })(),
            h('div', { class: 'c-progress-fill', style: { width: progressPct.value + '%' } }, [
              h('span', { class: 'c-progress-thumb' }),
            ]),
            (hoverFrac.value >= 0 && state.duration > 0)
              ? h('div', {
                  class: 'c-progress-tip',
                  style: { left: (hoverFrac.value * 100) + '%' },
                }, fmtTime(hoverFrac.value * state.duration))
              : null,
          ]),

          h('div', { class: 'c-row' }, [
            h('button', { class: 'c-btn', onClick: togglePause, title: '播放/暂停 (Space)' }, state.paused ? ICONS.play(17) : ICONS.pause(17)),
            hasNext.value ? h('button', { class: 'c-btn', onClick: () => emit('next'), title: '下一集 (N)' }, ICONS.next()) : null,
            h('button', { class: 'c-btn', onClick: toggleMute, title: '静音 (M)' }, state.muted ? ICONS.mute() : ICONS.vol()),
            h('input', {
              class: 'c-vol',
              type: 'range', min: 0, max: 100,
              value: state.muted ? 0 : state.volume,
              onInput: (e) => setVolume(e.target.value),
            }),
            h('span', { class: 'c-time' }, `${fmtTime(dragging.value ? dragFrac.value * state.duration : state.time)} / ${fmtTime(state.duration)}`),
            h('span', { class: 'c-grow' }),

            // 跳过 OP/ED 按钮与配置菜单 (快捷键 S)
            h('div', { class: 'c-pop-wrap', onClick: (e) => e.stopPropagation() }, [
              h('button', {
                class: ['c-btn', { on: skipOpCfg.auto }],
                title: `跳过 OP/ED (+${skipOpCfg.sec}s，快捷键 S；右键或点击打开设置)`,
                onClick: () => { openMenu.value = openMenu.value === 'skip' ? '' : 'skip'; },
              }, `跳OP ${skipOpCfg.sec}s`),
              openMenu.value === 'skip'
                ? h('div', { class: 'c-pop-menu', style: { minWidth: '164px' } }, [
                    h('button', { class: 'c-pop-item', onClick: () => skipOpNow(85) }, '立即跳过 +85s (OP)'),
                    h('button', { class: 'c-pop-item', onClick: () => skipOpNow(90) }, '立即跳过 +90s (OP)'),
                    h('button', { class: 'c-pop-item', onClick: () => skipOpNow(105) }, '立即跳过 +105s'),
                    h('button', { class: 'c-pop-item', onClick: () => { setVodOpSec(state.time || skipOpCfg.sec); openMenu.value = ''; } }, `记当前时间(${fmtTime(state.time)})为片头`),
                    h('button', {
                      class: ['c-pop-item', { active: skipOpCfg.auto }],
                      onClick: () => { toggleVodAutoSkipOp(); openMenu.value = ''; },
                    }, skipOpCfg.auto ? '✓ 本番自动跳过片头' : '开启本番自动跳过片头'),
                  ])
                : null,
            ]),

            // 60 FPS AI超帧 Beta
            h('button', {
              class: ['c-badge-btn', { on: enhance.memc }],
              disabled: enhance.memcBusy || !props.mpvAvailable,
              title: props.mpvAvailable ? 'RIFE 2x AI超帧（开启时自动切 libmpv）' : '需放置 libmpv-2.dll',
              onClick: toggleMemc,
            }, [
              h('b', null, '60'),
              h('span', null, enhance.memcBusy ? '启动中…' : 'AI超帧'),
              h('span', { class: 'c-sup' }, 'Beta'),
            ]),

            // Anime4K 超分辨率（支持 libmpv GLSL 与 WebGL2 Fallback 四档切换）
            h('div', { class: 'c-pop-wrap', onClick: (e) => e.stopPropagation() }, [
              h('button', {
                class: ['c-badge-btn', { on: enhance.sr !== 'off' }],
                disabled: enhance.srBusy,
                title: engine.value === 'mpv'
                  ? 'Anime4K 超分辨率（libmpv 原生 GLSL）'
                  : 'Anime4K 超分辨率（HLS + WebGL2）',
                onClick: () => { openMenu.value = openMenu.value === 'sr' ? '' : 'sr'; },
              }, [
                h('b', null, '4K'),
                h('span', null, srLabelMap[enhance.sr] || 'Anime4K'),
                h('span', { class: 'c-sup new' }, engine.value === 'mpv' ? 'GLSL' : 'WebGL2'),
              ]),
              openMenu.value === 'sr'
                ? h('div', { class: 'c-pop-menu' }, [
                    { v: 'off', label: '关闭超分' },
                    { v: 'performance', label: 'Mode A · 性能 (1080p)' },
                    { v: 'quality', label: 'Mode B · 画质 (720p)' },
                    { v: 'nvidia', label: 'Mode A+A · 极致' },
                    { v: 'kazumi_efficiency', label: 'Kazumi · 效率档 (CS)' },
                    { v: 'kazumi_quality', label: 'Kazumi · 质量档 (CS)' },
                  ].map((opt) => h('button', {
                    class: ['c-pop-item', { active: enhance.sr === opt.v }],
                    onClick: () => pickSuperRes(opt.v),
                  }, opt.label)))
                : null,
            ]),

            // 倍速弹出菜单
            h('div', { class: 'c-pop-wrap', onClick: (e) => e.stopPropagation() }, [
              h('button', {
                class: ['c-btn', { on: state.speed !== 1 }],
                onClick: () => { openMenu.value = openMenu.value === 'speed' ? '' : 'speed'; },
              }, state.speed === 1 ? '倍速' : `${state.speed}x`),
              openMenu.value === 'speed'
                ? h('div', { class: 'c-pop-menu', style: { minWidth: '88px' } },
                    [2, 1.5, 1.25, 1, 0.75, 0.5].map((sp) => h('button', {
                      class: ['c-pop-item', { active: state.speed === sp }],
                      onClick: () => setSpeed(sp),
                    }, `${sp}x`)))
                : null,
            ]),

            props.mpvAvailable
              ? h('button', {
                  class: ['c-btn', { on: engine.value === 'mpv' }],
                  title: '切换 hls.js / libmpv 内核',
                  onClick: () => switchEngine(engine.value !== 'mpv'),
                }, engine.value === 'mpv' ? 'MPV' : 'HLS')
              : null,

            h('button', { class: 'c-btn', onClick: toggleFullscreen, title: '全屏 (F)' }, ICONS.fs()),
          ]),
        ]),
      ]);

      const cinemaSide = sideOpen.value
        ? h('aside', { class: 'cinema-side' }, [
            h('div', { class: 'cinema-side-top' }, [renderWinBtns()]),
            h('div', { class: 'c-side-tabs' }, [
              h('button', { class: ['c-side-tab', { active: sideTab.value === 'info' }], onClick: () => { sideTab.value = 'info'; } }, '简介'),
              h('button', { class: ['c-side-tab', { active: sideTab.value === 'rel' }], onClick: () => { sideTab.value = 'rel'; } }, '关联番剧'),
            ]),
            sideTab.value === 'info'
              ? h('div', { class: 'c-side-body' }, [
                  h('div', { class: 'c-vod-head' }, [
                    h('div', { class: 'c-vod-title', title: vod.rawTitle || vod.name || '' }, vod.name || ''),
                    vod.__bt
                      ? h('span', { class: 'c-bt-pill' }, 'BT 边下边播')
                      : h('button', {
                          class: ['c-follow-btn', { saved: props.followed }],
                          onClick: () => emit('toggle-follow', vod),
                        }, [ICONS.bookmark(props.followed), props.followed ? '已追番' : '追番']),
                  ]),
                  tags.length
                    ? h('div', { class: 'c-vod-tags' }, tags.map((t) => h('span', null, t)))
                    : null,
                  h('div', { class: 'c-vod-score-row' }, [
                    vod.score && Number(vod.score) > 0 ? h('span', { class: 'c-vod-score' }, `${vod.score}分`) : null,
                    h('span', null, [vod.area, vod.year, vod.remarks].filter(Boolean).join(' · ')),
                    blurb ? h('button', {
                      class: 'c-expand-btn',
                      onClick: () => { blurbExpand.value = !blurbExpand.value; },
                    }, blurbExpand.value ? '收起 ▲' : '展开 ▼') : null,
                  ]),
                  blurb ? h('div', { class: ['c-vod-blurb', { clamp: !blurbExpand.value }] }, blurb) : null,

                  props.lines.length
                    ? [
                        h('div', { class: 'c-sec-head' }, [
                          h('span', null, [vod.__bt ? '播放源' : '线路', h('small', null, `共 ${props.lines.length} 条`)]),
                          vod.__bt
                            ? null
                            : h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } }, [
                                h('button', {
                                  class: 'c-sort-btn',
                                  disabled: sniffBusy.value,
                                  title: '当播放失败或反盗链时，用隐藏 WebView 嗅探真实流地址',
                                  onClick: sniffFallbackPlay,
                                }, sniffBusy.value ? '嗅探中…' : '嗅探'),
                                h('button', {
                                  class: 'c-sort-btn',
                                  disabled: lineProbe.loading,
                                  title: '探测每条线路的延迟、分辨率、预估体积',
                                  onClick: probeAllLines,
                                }, lineProbe.loading ? '探测中…' : (lineProbe.done ? '重新探测' : '探测线路')),
                              ]),
                        ]),
                        h('div', { class: 'c-lines' },
                          props.lines.map((ln, li) => {
                            const pr = (lineProbe.items || []).find((x) => x.idx === li) || null;
                            const okCls = pr ? (pr.ok ? 'probe-ok' : 'probe-bad') : '';
                            const sizeTxt = pr && pr.totalBytes > 0 ? fmtBytes(pr.totalBytes) : (pr && pr.ok ? '体积未知' : '');
                            const resTxt = pr && pr.resolution ? pr.resolution : '';
                            const latTxt = pr && pr.latencyMs ? pr.latencyMs + 'ms' : '';
                            const extra = [resTxt, sizeTxt, latTxt].filter(Boolean).join(' · ');
                            return h('button', {
                              key: li,
                              class: ['c-line-pill', { active: li === props.activeLine, 'has-meta': !!extra }, okCls],
                              title: (function () {
                                if (!pr) return ln.from || ('线路' + (li + 1));
                                const parts = [ln.from || ('线路' + (li + 1))];
                                parts.push('状态：' + (pr.ok ? '可播' : '异常') + (pr.status ? '（HTTP ' + pr.status + '）' : ''));
                                parts.push('分辨率：' + (resTxt || '未知'));
                                parts.push('预估体积：' + (sizeTxt || '未知'));
                                parts.push('延迟：' + (latTxt || '未知'));
                                parts.push('分片数：' + (pr.segCount || 0) + '  时长：' + (pr.duration || 0) + 's');
                                if (pr.encrypted) parts.push('加密：是');
                                if (pr.error) parts.push('错误：' + pr.error);
                                return parts.join('\n');
                              })(),
                              onClick: () => emit('switch-line', li),
                            }, [
                              h('span', { class: 'c-line-name' }, ln.from || `线路${li + 1}`),
                              extra ? h('span', { class: 'c-line-meta' }, extra) : null,
                              pr && !pr.ok ? h('span', { class: 'c-line-bad' }, '✕') : null,
                            ]);
                          })),
                      ]
                    : null,

                  curEps.value.length
                    ? [
                        h('div', { class: 'c-sec-head' }, [
                          h('span', null, [vod.__bt ? '视频文件' : '选集', h('small', null, `共 ${curEps.value.length} ${vod.__bt ? '个' : '集'}`)]),
                          h('button', {
                            class: 'c-sort-btn',
                            onClick: () => { epAsc.value = !epAsc.value; },
                          }, epAsc.value ? '↓↑ 顺序' : '↑↓ 倒序'),
                        ]),
                        (vod.__bt || curEps.value.some((e) => String(e?.name || '').length > 14))
                          ? h('div', { class: 'c-ep-bt-list' },
                              displayEps.map(({ ep, idx }) => h('button', {
                                key: idx,
                                class: ['c-ep-bt-row', { active: idx === props.activeEp }],
                                title: ep.rawName || ep.name,
                                onClick: () => emit('pick-ep', props.activeLine, idx),
                              }, [
                                h('span', { class: 'c-ep-bt-badge' }, ep.shortLabel || String(idx + 1).padStart(2, '0')),
                                h('span', { class: 'c-ep-bt-name' }, ep.cleanName || ep.name),
                                ep.sizeText ? h('span', { class: 'c-ep-bt-size' }, ep.sizeText) : null,
                              ])))
                          : h('div', { class: 'c-ep-grid' },
                              displayEps.map(({ ep, idx }) => h('button', {
                                key: idx,
                                class: ['c-ep-btn', { active: idx === props.activeEp }],
                                title: ep.name,
                                onClick: () => emit('pick-ep', props.activeLine, idx),
                              }, ep.name))),
                      ]
                    : null,
                ])
              : h('div', { class: 'c-side-body' }, [
                  h('div', { class: 'c-rel-list' },
                    relList.slice(0, 16).map((r) => h('div', {
                      key: r.id,
                      class: 'c-rel-item',
                      onClick: () => emit('open-vod', r),
                    }, [
                      r.pic ? h('img', { src: r.pic, loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
                      h('div', null, [
                        h('div', { class: 'c-rel-name' }, r.name),
                        h('div', { class: 'c-rel-meta' }, [r.year, r.remarks, r.score ? `${r.score}分` : ''].filter(Boolean).join(' · ')),
                      ]),
                    ]))),
                ]),
          ])
        : null;

      return h('div', { class: 'cinema-shell' }, [cinemaLeft, cinemaSide]);
    };
  },
};

// ---------------- 主应用 ----------------
const App = {
  name: 'App',
  setup() {
    const settings = reactive(loadSettings());
    const view = ref(settings.startPage || 'home'); // 'home' | 'catalog' | 'schedule' | 'rank' | 'library' | 'settings' | 'play'
    const prevView = ref('home');
    const scrollEl = ref(null);
    const scrolled = ref(false);

    const info = ref(null);
    const gpuInfo = ref(null);
    const phpOk = computed(() => info.value?.php?.ok === true);
    const mpvAvailable = computed(() => info.value?.mpvAvailable === true);

    const historyList = ref(loadListStore(HIST_KEY));
    const followList = ref(loadListStore(FOLLOW_KEY));
    const libTab = ref('follow'); // 'follow' | 'history'

    // 首页数据
    const homeLoading = ref(false);
    const homeError = ref('');
    const hotList = ref([]);
    const guessList = ref([]);
    const HERO_CACHE_KEY = 'ngdm_hero_banners_v1';
    function loadHeroCache() {
      try {
        const raw = JSON.parse(localStorage.getItem(HERO_CACHE_KEY) || 'null');
        if (Array.isArray(raw) && raw.length) return raw;
      } catch {}
      return [];
    }
    function saveHeroCache(list) {
      try {
        if (Array.isArray(list) && list.length) {
          localStorage.setItem(HERO_CACHE_KEY, JSON.stringify(list));
        }
      } catch {}
    }
    const heroIdx = ref(0);
    const heroDir = ref('next');
    const heroReady = ref(false);
    const heroOverrides = ref([]);
    const oxfunBanners = ref(loadHeroCache());   // 优先从缓存恢复三层 Hero，启动零闪屏
    const tmdbHeroMap = reactive({});
    let heroTimer = 0;

    function stepHero(delta) {
      const len = Math.max(1, heroSlides.value.length);
      heroDir.value = delta >= 0 ? 'next' : 'prev';
      heroIdx.value = (heroIdx.value + delta + len) % len;
    }

    // 2.5D 鼠标 + 滚动视差（RAF 阻尼插值，不触发 Vue 重渲染）
    const heroEl = ref(null);
    const pState = { tx: 0, ty: 0, cx: 0, cy: 0, sy: 0, raf: 0 };
    function resetHeroScrollState() {
      scrolled.value = false;
      pState.tx = 0;
      pState.ty = 0;
      pState.cx = 0;
      pState.cy = 0;
      pState.sy = 0;
      if (pState.raf) { cancelAnimationFrame(pState.raf); pState.raf = 0; }
      if (scrollEl.value) {
        scrollEl.value.scrollTop = 0;
        scrollEl.value.closest?.('.app-shell')?.style.setProperty('--hero-p', '0');
      }
      if (heroEl.value) {
        heroEl.value.style.setProperty('--px', '0');
        heroEl.value.style.setProperty('--py', '0');
        heroEl.value.style.setProperty('--sy', '0px');
      }
    }
    function stepParallax() {
      pState.cx += (pState.tx - pState.cx) * 0.075;
      pState.cy += (pState.ty - pState.cy) * 0.075;
      pState.sy = Math.min(scrollEl.value?.scrollTop || 0, 440);
      const el = heroEl.value;
      if (el) {
        el.style.setProperty('--px', pState.cx.toFixed(4));
        el.style.setProperty('--py', pState.cy.toFixed(4));
        el.style.setProperty('--sy', `${pState.sy.toFixed(1)}px`);
      }
      if (Math.abs(pState.tx - pState.cx) > 0.001 || Math.abs(pState.ty - pState.cy) > 0.001) {
        pState.raf = requestAnimationFrame(stepParallax);
      } else {
        pState.raf = 0;
      }
    }
    function scheduleParallax() {
      if (!pState.raf) pState.raf = requestAnimationFrame(stepParallax);
    }
    function onHeroMove(ev) {
      if (!settings.heroParallax || !heroEl.value) return;
      const r = heroEl.value.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const nx = ((ev.clientX - r.left) / r.width) * 2 - 1;
      const ny = ((ev.clientY - r.top) / r.height) * 2 - 1;
      pState.tx = Math.max(-1, Math.min(1, nx));
      pState.ty = Math.max(-1, Math.min(1, ny));
      scheduleParallax();
    }
    function onHeroLeave() {
      pState.tx = 0;
      pState.ty = 0;
      scheduleParallax();
    }

    // 片库筛选与分页
    const catLoading = ref(false);
    const catList = ref([]);
    const catPage = ref(1);
    const catPageCount = ref(1);
    const catTotal = ref(0);
    const filterExpanded = ref(true);
    const keyword = ref('');
    const activeWd = ref('');
    // 对齐南瓜动漫 v1.3.21 官方频道与题材字典
    const NANGUADM_CHANNELS = [
      { id: '2', label: '日漫' },
      { id: '21', label: '剧场版' },
      { id: '20', label: '真人番' },
      { id: 'dmghg', label: '国漫', src: 'dmghg' },
      { id: 'dmghg23', label: '美漫' },
      { id: 'dmghg25', label: '特摄' },
    ];
    const GIRI_GENRES = ['', '喜剧', '爱情', '恐怖', '动作', '科幻', '剧情', '战争', '奇幻', '冒险', '悬疑', '校园', '后宫', '热血', '运动', '职场', '百合', '乙女', '机甲', '日常', '魔法少女', '异世界', '爱抖露', '音乐', '萌'];
    const DMGHG_GENRES = ['', '热血', '战斗', '玄幻', '搞笑', '恋爱', '日常', '奇幻', '冒险', '科幻', '悬疑', '治愈', '竞技', '古风', '穿越', '推理', '校园', '励志', '美食', '武侠', '仙侠', '机战', '耽美', '真人'];
    const filters = reactive({ orderby: '', cat: '2', genre: '', year: '' });
    const catFilterBarEl = ref(null);

    // 排期表（本地片库 + Bangumi 官方每日放送）
    const weekDays = buildWeekDays();
    const activeWeekIdx = ref(weekDays.find((d) => d.isToday)?.idx ?? 0);
    const schedSource = ref('local'); // 'local' | 'bgm'
    const schedLoading = ref(false);
    const schedPool = ref([]);
    const bgmLoading = ref(false);
    const bgmCalendar = ref([]);

    // Kazumi 自定义规则库 + XPath 搜索状态
    const kazumiRules = ref([]);
    const ruleJsonInput = ref('');
    const ruleRepoUrl = ref('https://raw.githubusercontent.com/Predidit/KazumiRules/main/index.json');
    const ruleRepoBusy = ref(false);
    const ruleMsg = ref('');
    const ruleSearchBusy = ref(false);
    const ruleSearchItems = ref([]);

    // 外部播放器探测结果
    const extDetected = ref({ potplayer: '', mpv: '', vlc: '' });
    async function refreshExtPlayers() {
      if (!api?.extPlayersDetect) return;
      try {
        const r = await api.extPlayersDetect();
        if (r?.ok && r.players) extDetected.value = r.players;
      } catch {}
    }
    async function pickCustomExtPlayer() {
      if (!api?.extPlayerPick) return;
      const r = await api.extPlayerPick();
      if (r?.ok && r.path) settings.extPlayerPath = r.path;
    }

    // 离线缓存下载任务列表
    const dlList = ref([]);
    let offDlProgress = null;
    async function refreshDlList() {
      if (!api?.dlList) return;
      try {
        const r = await api.dlList();
        if (r?.ok && Array.isArray(r.list)) dlList.value = r.list;
      } catch {}
    }
    function openOfflineDownload(task) {
      if (!task || task.status !== 'done' || !task.fileName) return;
      const offUrl = `/offline/${task.id}/${task.fileName}`;
      if (view.value !== 'play') prevView.value = view.value;
      currentVod.value = {
        id: task.vodId || task.id,
        name: task.vodName,
        pic: task.vodPic || '',
        remarks: '离线缓存',
        area: '本地离线',
        lines: [{ from: '离线缓存', episodes: [{ name: task.epName, url: offUrl }] }],
      };
      lines.value = currentVod.value.lines;
      activeLine.value = 0;
      activeEp.value = 0;
      playUrl.value = offUrl;
      view.value = 'play';
    }

    async function loadKazumiRules() {
      if (!api?.rulesList) return;
      try {
        const r = await api.rulesList();
        if (r?.ok && Array.isArray(r.list)) kazumiRules.value = r.list;
      } catch {}
    }
    async function importKazumiRule() {
      if (!api?.rulesSave) return;
      ruleMsg.value = '';
      try {
        const parsed = JSON.parse(ruleJsonInput.value.trim());
        const r = await api.rulesSave(parsed);
        if (r?.ok) {
          kazumiRules.value = r.list || [];
          ruleJsonInput.value = '';
          ruleMsg.value = `已保存规则：${parsed.name}`;
        } else {
          ruleMsg.value = r?.error || '保存失败';
        }
      } catch (e) {
        ruleMsg.value = 'JSON 解析失败：' + e.message;
      }
    }
    async function removeKazumiRule(name) {
      if (!api?.rulesDelete) return;
      const r = await api.rulesDelete(name);
      if (r?.ok) kazumiRules.value = r.list || [];
    }
    async function importKazumiRuleRepo() {
      if (!api?.rulesImportUrl || ruleRepoBusy.value) return;
      const u = ruleRepoUrl.value.trim();
      if (!u) return;
      ruleRepoBusy.value = true;
      ruleMsg.value = '正在拉取规则仓库…';
      try {
        const r = await api.rulesImportUrl(u);
        if (r?.ok) {
          kazumiRules.value = r.list || [];
          ruleMsg.value = `成功导入 ${r.imported || 0} 条规则（共 ${kazumiRules.value.length} 条）`;
        } else {
          ruleMsg.value = '导入失败：' + (r?.error || '未知错误');
        }
      } catch (e) {
        ruleMsg.value = '导入异常：' + e.message;
      } finally {
        ruleRepoBusy.value = false;
      }
    }
    async function runKazumiRuleSearch(kw) {
      if (!api?.ruleSearch || !kw || ruleSearchBusy.value) return;
      ruleSearchBusy.value = true;
      ruleSearchItems.value = [];
      try {
        const r = await api.ruleSearch(kw);
        if (r?.ok && Array.isArray(r.items)) {
          ruleSearchItems.value = r.items;
          showAppToast(r.items.length ? `Kazumi 规则找到 ${r.items.length} 条结果` : 'Kazumi 规则未搜到结果', 2400);
        } else {
          showAppToast(r?.error || 'Kazumi 规则搜索失败', 2400);
        }
      } catch (e) {
        showAppToast('规则搜索异常：' + e.message, 2400);
      } finally {
        ruleSearchBusy.value = false;
      }
    }

    // 排行榜
    const rankLoading = ref(false);
    const rankList = ref([]);

    // 播放状态
    const currentVod = ref(null);
    const lines = ref([]);
    const activeLine = ref(0);
    const activeEp = ref(0);
    const playUrl = ref('');

    // ---- BT 种子（animes.garden 搜索 + TorrServer 边下边播）----
    // 注意：所有 ref 必须定义在 setup 顶层，放进 render 闭包里每帧都会重建
    const btKeyword = ref('');
    const btActiveKw = ref('');
    const btResults = ref([]);
    const btLoading = ref(false);
    const btPage = ref(1);
    const btHasMore = ref(false);
    const btError = ref('');
    const btEnv = ref(null);
    const btBusyId = ref('');
    const btBusyText = ref('');

    function fmtBtSize(n) {
      const v = Number(n) || 0;
      if (v <= 0) return '';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0;
      let x = v;
      while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
      return `${x >= 100 ? x.toFixed(0) : x.toFixed(x >= 10 ? 1 : 2)} ${units[i]}`;
    }

    function btTags(title) {
      const t = String(title || '');
      const tags = [];
      const m1 = t.match(/(2160p|1080p|1080i|720p|480p)/i);
      if (m1) tags.push(m1[1].toUpperCase());
      const m2 = t.match(/BDRip|BluRay|WEB-?DL|WEBRip|DVDrip/i);
      if (m2) tags.push(m2[0].toUpperCase());
      if (/HEVC|x265|H\.?265/i.test(t)) tags.push('HEVC');
      else if (/x264|AVC|H\.?264/i.test(t)) tags.push('H.264');
      if (/10bit/i.test(t)) tags.push('10bit');
      const m3 = t.match(/简繁|简日|繁日|简体|繁体|简中|繁中|中日双语|双语/);
      if (m3) tags.push(m3[0]);
      if (/合集|全集/i.test(t)) tags.push('合集');
      const m4 = t.match(/\[(\d{2,3}(?:-\d{2,3})?)\]/);
      if (m4) tags.push(m4[1]);
      return [...new Set(tags)].slice(0, 6);
    }

    async function loadBtEnv(force = false) {
      if (!api?.btEnv) return;
      if (!force && btEnv.value) return;
      try { btEnv.value = await api.btEnv(); } catch {}
    }

    async function searchTorrents(page = 1, append = false) {
      if (!api?.btSearch) { btError.value = '当前环境不支持种子搜索'; return; }
      const kw = btKeyword.value.trim();
      if (!kw) { btError.value = '请输入番名或关键词'; return; }
      btLoading.value = true;
      btError.value = '';
      try {
        const r = await api.btSearch({ search: kw, page, pageSize: 30 });
        if (!r?.ok) { btError.value = r?.error || '搜索失败'; return; }
        btResults.value = append ? [...btResults.value, ...(r.items || [])] : (r.items || []);
        btPage.value = r.page || page;
        btHasMore.value = !!r.hasMore;
        btActiveKw.value = kw;
      } catch (e) {
        btError.value = e.message || '搜索失败';
      } finally {
        btLoading.value = false;
      }
    }

    async function playTorrent(item) {
      if (!api?.btAdd) { showAppToast('当前环境不支持种子播放', 2600); return; }
      if (btBusyId.value) return;
      btBusyId.value = item.id;
      btBusyText.value = '正在启动 TorrServer…';
      try {
        const a = await api.btAdd(item.magnet);
        if (!a?.ok) { showAppToast(a?.error || '添加种子失败', 3600); return; }
        const hash = a.hash;
        let st = null;
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          st = await api.btStatus(hash);
          if (!st?.ok) { showAppToast(st?.error || '读取种子状态失败', 3200); return; }
          const pct = st.progress || 0;
          btBusyText.value = [
            st.statString || '连接中',
            st.peers ? `${st.peers} peers` : '',
            pct ? `${pct}%` : '',
            st.totalText || '',
          ].filter(Boolean).join(' · ');
          if (st.files?.length) break;
          await new Promise((r) => setTimeout(r, 1500));
        }
        if (!st?.files?.length) {
          showAppToast('60 秒内没有拿到视频文件，可能是死种，换一个再试', 4000);
          return;
        }
        const cleanBtTitle = (raw) => {
          let s = String(raw || '').trim();
          // 去掉开头字幕组 [xxx] / 【xxx】
          s = s.replace(/^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\))\s*/g, '');
          // 去掉尾部的规格/分辨率/编码/字幕方括号
          s = s.replace(/(?:\[[^\]]*(?:1080|2160|720|480|HEVC|x265|x264|10bit|BDRip|WebRip|AAC|FLAC|简|繁|合集|全集|MKV|MP4|CHT|CHS|BIG5|GB)[^\]]*\]|【[^】]*(?:1080|2160|720|HEVC|10bit|BDRip|简|繁|合集|全集)[^】]*】)/gi, ' ');
          s = s.replace(/\s+/g, ' ').replace(/[\s\-_/|]+$/g, '').trim();
          return s || String(raw || '种子视频').trim();
        };
        const parseBtEp = (f, idx) => {
          const rawName = String(f.name || `文件 ${f.id}`);
          const noExt = rawName.replace(/\.(mkv|mp4|avi|webm|mov|m4v|ts|flv)$/i, '');
          let shortLabel = '';
          const mEp = noExt.match(/(?:^|[\s\[\(\-_.])(?:EP?|第)?(\d{1,3}(?:\.5)?)(?:[集话話])?(?=[\s\]\)\-_.]|$)/i)
            || noExt.match(/\b(OVA\d*|OAD\d*|SP\d*|NCOP\d*|NCED\d*|PV\d*|CM\d*)\b/i);
          if (mEp) {
            shortLabel = /^\d/.test(mEp[1]) ? mEp[1].padStart(2, '0') : mEp[1].toUpperCase();
          } else {
            shortLabel = String(idx + 1).padStart(2, '0');
          }
          const cleanName = noExt
            .replace(/^(?:\[[^\]]+\]|【[^】]+】)\s*/g, '')
            .replace(/\s*\[[^\]]*(?:1080|2160|720|HEVC|x265|x264|10bit|BDRip|WebRip|AAC|FLAC|CHS|CHT|BIG5|GB|简|繁)[^\]]*\]/gi, '')
            .replace(/\s+/g, ' ')
            .trim() || noExt;
          return {
            name: shortLabel.length <= 6 ? `第${shortLabel}集` : shortLabel,
            shortLabel,
            cleanName,
            rawName,
            sizeText: fmtBtSize(f.length),
            url: `${st.baseUrl}/play/${hash}/${f.id}`,
          };
        };
        const rawTitle = item.title || st.title || '种子视频';
        const eps = st.files.map((f, idx) => parseBtEp(f, idx));
        const parsedTags = btTags(rawTitle);
        const vod = {
          id: `bt-${hash}`,
          name: cleanBtTitle(rawTitle),
          rawTitle,
          pic: '',
          area: 'BT 种子',
          class: parsedTags.join(','),
          remarks: `共 ${eps.length} 个视频`,
          blurb: `${rawTitle}\n来源：animes.garden · 本地 TorrServer 边下边播`,
          lines: [{ from: 'TorrServer 本地流', episodes: eps }],
          __bt: true,
        };
        prevView.value = 'torrent';
        currentVod.value = vod;
        lines.value = vod.lines;
        activeLine.value = 0;
        activeEp.value = 0;
        playUrl.value = eps[0].url;
        view.value = 'play';
      } catch (e) {
        showAppToast('种子播放失败: ' + e.message, 3600);
      } finally {
        btBusyId.value = '';
        btBusyText.value = '';
      }
    }

    // 存储统计
    const storageStats = ref(calcStorageStats());

    function applyTheme() {
      document.documentElement.setAttribute('data-theme', settings.theme === 'dark' ? 'dark' : 'light');
    }
    applyTheme();
    function pushMpvConfig() {
      api?.setMpvConfig?.({
        lowMemory: settings.mpvLowMemory,
        diskCache: settings.mpvDiskCache,
        hwdec: settings.mpvHwdec,
        m3u8AdFilter: settings.m3u8AdFilter,
        backend: settings.mpvBackend,
      }).catch(() => {});
    }
    pushMpvConfig();

    watch(() => ({ ...settings }), (val) => {
      applyTheme();
      saveSettings(val);
    }, { deep: true });

    function isFollowed(id) {
      return followList.value.some((x) => x && String(x.id) === String(id));
    }

    function toggleFollow(item) {
      if (!item || !item.id) return;
      if (isFollowed(item.id)) {
        followList.value = followList.value.filter((x) => String(x.id) !== String(item.id));
      } else {
        followList.value = [{
          id: item.id, name: item.name, pic: item.pic || '',
          score: item.score || '', year: item.year || '', area: item.area || '',
          remarks: item.remarks || '', blurb: item.blurb || '', ts: Date.now(),
        }, ...followList.value];
      }
      try { localStorage.setItem(FOLLOW_KEY, JSON.stringify(followList.value)); } catch {}
    }

    async function refreshStatus() {
      if (!api?.info) return;
      try {
        info.value = await api.info();
        if (info.value?.gpu) gpuInfo.value = info.value.gpu;
      } catch {}
      storageStats.value = calcStorageStats();
    }

    async function loadHome() {
      homeLoading.value = true;
      homeError.value = '';
      try {
        // 优先加载已固化到项目的本地 OXFUN 官方原图快照（./hero-oxfun.json，0ms 离线永不失效）；
        // 若尚未固化（items 为空），再回退到在线握手拉取 OXFUN 三层轮播。
        const snapPromise = fetch('./hero-oxfun.json')
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => (d && Array.isArray(d.items) && d.items.length ? d.items : []))
          .catch(() => []);

        const oxPromise = snapPromise.then((snapItems) => {
          if (snapItems.length) return snapItems;
          if (!api?.oxfunHeroList) return [];
          return Promise.race([
            api.oxfunHeroList()
              .then((all) => (all?.ok && Array.isArray(all.items) ? all.items : []))
              .catch(() => []),
            new Promise((r) => setTimeout(() => r([]), 5000)),
          ]);
        });

        const [r1, r2, oxBanners] = await Promise.all([
          backendApi('list', { pg: 1, limit: 18 }),
          backendApi('list', { pg: 1, limit: 18, orderby: 'hits' }),
          oxPromise,
        ]);

        if (r1?.ok === false) homeError.value = r1.error || '片库接口返回异常';
        hotList.value = r1?.list || [];
        const hotIds = new Set(hotList.value.slice(0, 12).map((x) => String(x.id)));
        const rawGuess = (r2?.list || []).filter((x) => !hotIds.has(String(x.id)));
        guessList.value = rawGuess.length >= 6 ? rawGuess.slice(0, 12) : (r2?.list || []).slice(0, 12);
        heroIdx.value = 0;

        // 首屏 18 张封面图预加载（6 张热播 + 12 张猜你想看，提前命中本地图片缓存并异步解码）
        const firstScreenPics = [...new Set(
          [...hotList.value.slice(0, 6), ...guessList.value.slice(0, 12), ...hotList.value.slice(6)]
            .map((x) => x?.pic)
            .filter(Boolean)
        )].slice(0, 18);
        firstScreenPics.forEach((picUrl) => {
          const im = new Image();
          im.referrerPolicy = 'no-referrer';
          im.decoding = 'async';
          im.src = picUrl;
        });

        if (oxBanners.length) {
          const norm = (s) => String(s || "")
            .replace(/第[一二三四五六七八九十0-9]+[季部期篇]/g, "")
            .replace(/[（(].*?[）)]/g, "")
            .replace(/[\s·・:：\-—_/\\「」『』【】\[\]""']/g, "")
            .toLowerCase();

          // 1) 立刻用内存中已有的缓存/hotList 组装三层 Hero，开屏结束直接呈现三层动效
          const cachedMap = new Map((oxfunBanners.value || []).map((c) => [c.__key || ("ox-" + (c.oxId || norm(c.name))), c]));
          const immediate = oxBanners.map((b) => {
            const name = b.animeName || b.title || "";
            const nk = norm(name);
            const stableKey = "ox-" + (b.oxId || nk);
            const prev = cachedMap.get(stableKey);
            const vod = hotList.value.find((x) => {
              const xk = norm(x.name);
              return xk && nk && (xk === nk || xk.includes(nk) || nk.includes(xk));
            }) || (prev?.__playable ? prev : null);
            return {
              ...(vod || {}),
              __key: stableKey,
              id: vod?.id ?? stableKey,
              name: vod?.name || name,
              pic: vod?.pic || "",
              blurb: vod?.blurb || vod?.content || b.description || "",
              pic_bg: b.pic_bg || "",
              pic_fg: b.pic_fg || "",
              pic_logo: b.pic_logo || "",
              oxId: b.oxId,
              __oxfun: true,
              __playable: !!vod,
            };
          }).filter((x) => x.pic_bg || x.pic_logo);

          oxfunBanners.value = immediate;
          saveHeroCache(immediate);

          // 2) 延迟 1.5 秒再低优先串行补全，避免与首页/片库抢占 PHP 4 并发进程池导致骨架屏卡死
          setTimeout(async () => {
            const updated = [...immediate];
            let changed = false;
            for (let idx = 0; idx < updated.length; idx++) {
              const item = updated[idx];
              if (item.__playable || !item.name) continue;
              try {
                const baseName = item.name.replace(/第[一二三四五六七八九十0-9]+[季部期篇]/g, "").trim();
                const kwList = [baseName || item.name];
                if (item.name !== kwList[0]) kwList.push(item.name);

                let list = [];
                for (const kw of kwList) {
                  if (!kw) continue;
                  const r = await backendApi('list', { wd: kw, pg: 1 }, 6000);
                  const got = r?.list || [];
                  if (got.length) { list = got; break; }
                }

                const nk2 = norm(item.name);
                const scored = list.map((it) => {
                  const ik = norm(it.name);
                  let sc = 0;
                  if (ik === nk2) sc += 100;
                  else if (ik && nk2 && (ik.includes(nk2) || nk2.includes(ik))) sc += 50;
                  else if (ik && baseName && (ik.includes(norm(baseName)) || norm(baseName).includes(ik))) sc += 30;
                  const bl = String(it.blurb || it.content || "").replace(/<[^>]+>/g, "").trim();
                  if (bl.length > 20) sc += 20;
                  sc += Math.min(20, Math.floor(bl.length / 40));
                  return { it, sc };
                });
                scored.sort((a, b) => b.sc - a.sc);
                const hit = scored[0]?.it || null;
                if (hit) {
                  updated[idx] = {
                    ...hit,
                    __key: item.__key,
                    id: hit.id,
                    name: hit.name || item.name,
                    pic: hit.pic || "",
                    pic_bg: item.pic_bg,
                    pic_fg: item.pic_fg,
                    pic_logo: item.pic_logo,
                    oxId: item.oxId,
                    __oxfun: true,
                    __playable: true,
                  };
                  changed = true;
                }
              } catch {}
            }
            if (changed) {
              oxfunBanners.value = updated;
              saveHeroCache(updated);
            }
          }, 1500);
        } else if (!oxfunBanners.value.length) {
          // 仅当三层源与本地缓存都为空时，才回退到 TMDB 补全 hotList
          const targets = hotList.value.slice(0, 6);
          await Promise.race([
            Promise.all(targets.map(async (it) => {
              if (!it?.name || tmdbHeroMap[it.id]) return;
              try {
                const r = await api?.tmdbHero?.(it.name);
                if (r?.ok && (r.pic_bg || r.pic_logo)) {
                  tmdbHeroMap[it.id] = { pic_bg: r.pic_bg || "", pic_fg: "", pic_logo: r.pic_logo || "", src: "tmdb" };
                }
              } catch {}
            })),
            new Promise((r) => setTimeout(r, 2500)),
          ]);
        }
      } catch (e) {
        homeError.value = '加载首页失败: ' + e.message;
      } finally {
        homeLoading.value = false;
        setTimeout(() => {
          if (view.value === 'home') prefetchCatalogPage(1);
        }, 600);
      }
    }

    // ===== 片库磁盘缓存：任意查询都落盘，下次启动秒开 =====
    const CAT_DISK_PREFIX = 'ngdm_cat_v2_';
    const CAT_DISK_MAX = 25;          // 最多存 25 组查询
    const CAT_CACHE_TTL = 180_000;    // 内存 3 分钟
    const CAT_DISK_TTL = 7 * 86400_000;  // 磁盘 7 天（过期只作展示，仍会后台刷新）
    const catCache = new Map();
    const catInflight = new Map();
    let catReqSeq = 0;

    function catDiskKey(key) {
      // 用简单哈希避免超长 key
      let h = 5381;
      for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
      return CAT_DISK_PREFIX + (h >>> 0).toString(36);
    }

    function catDiskIndex() {
      try { return JSON.parse(localStorage.getItem(CAT_DISK_PREFIX + 'index') || '[]'); } catch { return []; }
    }

    function catDiskGet(key) {
      try {
        const raw = JSON.parse(localStorage.getItem(catDiskKey(key)) || 'null');
        if (!raw || !raw.payload?.list?.length) return null;
        if (raw.k !== key) return null;   // 哈希碰撞保护
        return raw;
      } catch { return null; }
    }

    function catDiskSet(key, payload) {
      try {
        const dk = catDiskKey(key);
        localStorage.setItem(dk, JSON.stringify({ k: key, ts: Date.now(), payload }));
        // 维护索引，超上限时删最旧的
        let idx = catDiskIndex().filter((x) => x.k !== dk);
        idx.push({ k: dk, ts: Date.now() });
        idx.sort((a, b) => b.ts - a.ts);
        if (idx.length > CAT_DISK_MAX) {
          for (const old of idx.slice(CAT_DISK_MAX)) {
            try { localStorage.removeItem(old.k); } catch {}
          }
          idx = idx.slice(0, CAT_DISK_MAX);
        }
        localStorage.setItem(CAT_DISK_PREFIX + 'index', JSON.stringify(idx));
      } catch {}
    }

    function catDiskClear() {
      for (const it of catDiskIndex()) { try { localStorage.removeItem(it.k); } catch {} }
      try { localStorage.removeItem(CAT_DISK_PREFIX + 'index'); } catch {}
    }

    function isDmghgCat(catId = filters.cat) {
      return /^dmghg/.test(String(catId || ''));
    }

    function buildCatalogParams(p = 1) {
      const params = { pg: p, limit: 24 };
      if (activeWd.value) {
        params.wd = activeWd.value;
        return params;
      }
      if (filters.orderby === 'hits') params.orderby = 'hits';
      const cat = String(filters.cat || '2');
      if (cat === 'dmghg') {
        params.src = 'dmghg';
        if (filters.genre) params.cls = filters.genre;
      } else if (cat === 'dmghg23' || cat === 'dmghg25') {
        params.t = cat;
        if (filters.genre) params.cls = filters.genre;
      } else {
        params.t = cat;
        if (filters.genre) params.class = filters.genre;
        if (filters.year) params.year = filters.year;
      }
      return params;
    }

    function catalogCacheKey(params, orderby = filters.orderby) {
      const sorted = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
      return `${sorted}|ob=${orderby}`;
    }

    function isDefaultCatalogQuery(p, params) {
      return p === 1 && !params.wd && !params.orderby && !params.src && params.t === '2' && !params.class && !params.cls && !params.year && filters.orderby !== 'score';
    }

    function applyCatalogPayload(payload, p) {
      catList.value = payload.list || [];
      catPage.value = payload.page || p;
      catPageCount.value = payload.pagecount || 1;
      catTotal.value = payload.total || catList.value.length;
    }

    const searchResultCache = new Map();
    let searchReqSeq = 0;

    function normSearchKey(s) {
      return String(s || '')
        .toLowerCase()
        .replace(/[\s:：·•\-—–_()（）\[\]【】《》「」『』!?！？.,，。/\\]+/g, '');
    }

    function scoreSearchMatch(item, query) {
      const w = normSearchKey(query);
      if (!w) return 0;
      const t = normSearchKey(item.name);
      const sub = normSearchKey(item.sub);
      if (t === w) return 10000;
      if (t.startsWith(w)) return 8000 - Math.min(500, (t.length - w.length) * 5);
      const pos = t.indexOf(w);
      if (pos !== -1) return 6000 - Math.min(800, pos * 20) - Math.min(500, (t.length - w.length) * 3);
      if (sub) {
        if (sub === w) return 4500;
        if (sub.startsWith(w)) return 3800;
        if (sub.indexOf(w) !== -1) return 3000;
      }
      let gi = 0, f0 = -1, f1 = -1;
      for (let ci = 0; ci < t.length && gi < w.length; ci++) {
        if (t[ci] === w[gi]) {
          if (f0 === -1) f0 = ci;
          f1 = ci;
          gi++;
        }
      }
      if (gi === w.length) {
        const sp = Math.max(1, f1 - f0 + 1);
        return 1500 + Math.round((w.length / Math.max(1, t.length)) * 500) - Math.min(400, (sp - w.length) * 12);
      }
      const uniq = [...new Set(w)];
      let hc = 0;
      for (const ch of uniq) {
        if (t.indexOf(ch) !== -1) hc++;
      }
      return hc > 0 ? Math.round((hc / Math.max(1, uniq.length)) * 800) : 0;
    }

    async function runUnifiedSearch(rawKw, forceRefresh = false) {
      const kw = String(rawKw || '').trim();
      if (!kw) return;
      const seq = ++searchReqSeq;
      catReqSeq++;

      if (!forceRefresh && searchResultCache.has(kw)) {
        const hit = searchResultCache.get(kw);
        applyCatalogPayload({ list: hit, page: 1, pagecount: 1, total: hit.length }, 1);
        catLoading.value = false;
        return;
      }

      catList.value = [];
      catTotal.value = 0;
      catPage.value = 1;
      catPageCount.value = 1;
      catLoading.value = true;

      const pool = [];
      let dmCount = 0;
      const getYear = (v) => {
        const m = String(v || '').match(/\d{4}/);
        return m ? parseInt(m[0], 10) : 0;
      };

      const mergeRows = (rows, srcTag) => {
        let added = 0;
        for (const raw of (rows || [])) {
          if (!raw || !raw.id) continue;
          const tk = normSearchKey(raw.name);
          if (!tk) continue;
          const y1 = getYear(raw.year);
          let it = raw;
          if (srcTag === 'dmghg' && !String(raw.id).startsWith('dmghg__')) {
            it = { ...raw, id: 'dmghg__' + raw.id };
          }
          const dupIdx = pool.findIndex((ex) => {
            if (normSearchKey(ex.name) !== tk) return false;
            const y0 = getYear(ex.year);
            return !y0 || !y1 || Math.abs(y0 - y1) <= 1;
          });
          if (dupIdx === -1) {
            pool.push(it);
            added++;
          } else if (srcTag === 'giri' && String(pool[dupIdx].id).startsWith('dmghg__')) {
            // 同部番两源同时命中时以主源卡片合并呈现（详情页会自动双向挂 dmghg 备用源）
            pool[dupIdx] = it;
            added++;
          }
        }
        return added;
      };

      const flush = () => {
        if (seq !== searchReqSeq) return;
        const ranked = pool
          .map((it, idx) => ({ it, r: scoreSearchMatch(it, kw), sc: parseFloat(it.score) || 0, idx }))
          .sort((a, b) => (b.r - a.r) || (b.sc - a.sc) || (a.idx - b.idx))
          .map((x) => x.it);
        applyCatalogPayload({ list: ranked, page: 1, pagecount: 1, total: ranked.length }, 1);
        if (ranked.length > 0) searchResultCache.set(kw, ranked);
      };

      // 1) 与 nanguadm v1.3.21 一致：20 秒超时并发查动漫共和国(国漫主力) + GiriGiri，谁先返回立刻渲染
      const pDm = backendApi('list', { src: 'dmghg', wd: kw, pg: 1, limit: 30 }, 20000)
        .then((res) => {
          if (seq !== searchReqSeq) return;
          const rows = res?.list || [];
          dmCount = rows.length;
          if (mergeRows(rows, 'dmghg') > 0) {
            flush();
            catLoading.value = false;
          }
        })
        .catch(() => {});

      const pGiri = backendApi('list', { wd: kw, pg: 1, limit: 30 }, 20000)
        .then((res) => {
          if (seq !== searchReqSeq) return;
          if (mergeRows(res?.list || [], 'giri') > 0) {
            flush();
            catLoading.value = false;
          }
        })
        .catch(() => {});

      await Promise.allSettled([pDm, pGiri]);
      if (seq !== searchReqSeq) return;

      // 2) 若 dmghg 未命中任何国漫，自动用洛雪国漫源 (src=mj) 补搜一次
      if (dmCount === 0) {
        try {
          const mjRes = await backendApi('list', { src: 'mj', wd: kw, pg: 1, limit: 24 }, 14000);
          if (seq === searchReqSeq && mergeRows(mjRes?.list || [], 'mj') > 0) {
            flush();
          }
        } catch {}
      }

      if (seq === searchReqSeq) {
        flush();
        catLoading.value = false;
      }
    }

    async function fetchCatalogRaw(p = 1) {
      const params = buildCatalogParams(p);
      const key = catalogCacheKey(params);
      if (catInflight.has(key)) return catInflight.get(key);
      const work = (async () => {
        const data = await backendApi('list', params);
        let list = (data?.list || []).map((it) => {
          if (params.src === 'dmghg' || /^dmghg/.test(String(params.t || ''))) {
            const sid = String(it.id || '');
            return sid && !sid.startsWith('dmghg__') ? { ...it, id: 'dmghg__' + sid } : it;
          }
          return it;
        });
        if (filters.orderby === 'score') {
          list = [...list].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
        }
        const payload = {
          list,
          page: data?.page || p,
          pagecount: data?.pagecount || 1,
          total: data?.total || list.length,
        };
        if (list.length) {
          if (catCache.size >= 40) {
            const oldest = catCache.keys().next().value;
            if (oldest !== undefined) catCache.delete(oldest);
          }
          catCache.set(key, { ts: Date.now(), payload });
          if (isDefaultCatalogQuery(p, params)) {
            catDiskSet(key, payload);
          }
        }
        return payload;
      })();
      catInflight.set(key, work);
      try { return await work; }
      finally { catInflight.delete(key); }
    }

    function prefetchCatalogPage(p) {
      const params = buildCatalogParams(p);
      const key = catalogCacheKey(params);
      const hit = catCache.get(key);
      if (hit && Date.now() - hit.ts < CAT_CACHE_TTL) return;
      void fetchCatalogRaw(p).catch(() => {});
    }

    async function loadCatalog(p = 1) {
      if (activeWd.value) {
        return runUnifiedSearch(activeWd.value);
      }
      const seq = ++catReqSeq;
      const params = buildCatalogParams(p);
      const key = catalogCacheKey(params);
      let cached = catCache.get(key);
      if (!cached) {
        try {
          const disk = catDiskGet(key);
          if (disk?.payload?.list?.length) {
            cached = disk;
            catCache.set(key, disk);
          }
        } catch {}
      }

      const hasCache = !!(cached && cached.payload);
      const isFresh = hasCache && (Date.now() - cached.ts < CAT_CACHE_TTL);
      if (hasCache) {
        applyCatalogPayload(cached.payload, p);
        catLoading.value = false;
        if (p < (cached.payload.pagecount || 1)) {
          setTimeout(() => prefetchCatalogPage(p + 1), 150);
        }
        if (isFresh) return;
      } else {
        catLoading.value = true;
      }

      try {
        const payload = await fetchCatalogRaw(p);
        if (seq !== catReqSeq) return;
        applyCatalogPayload(payload, p);
        if (p < (payload.pagecount || 1)) {
          setTimeout(() => prefetchCatalogPage(p + 1), 150);
        }
      } catch {
        if (seq === catReqSeq && !hasCache) catList.value = [];
      } finally {
        if (seq === catReqSeq) catLoading.value = false;
      }
    }

    async function loadBgmCalendar() {
      if (bgmCalendar.value.length || !api?.bgmCalendar) return;
      bgmLoading.value = true;
      try {
        const r = await api.bgmCalendar();
        if (r?.ok && Array.isArray(r.data)) bgmCalendar.value = r.data;
      } catch {} finally {
        bgmLoading.value = false;
      }
    }

    async function loadSchedule() {
      if (schedSource.value === 'bgm') { void loadBgmCalendar(); }
      if (schedPool.value.length) return;
      schedLoading.value = true;
      try {
        const [r1, r2] = await Promise.all([
          backendApi('list', { pg: 1, limit: 24 }),
          backendApi('list', { pg: 2, limit: 24 }),
        ]);
        schedPool.value = [...(r1?.list || []), ...(r2?.list || [])];
      } catch {
        schedPool.value = [];
      } finally {
        schedLoading.value = false;
      }
    }

    async function loadRank() {
      if (rankList.value.length) return;
      rankLoading.value = true;
      try {
        const data = await backendApi('list', { pg: 1, limit: 20, orderby: 'hits' });
        rankList.value = data?.list || [];
      } catch {
        rankList.value = [];
      } finally {
        rankLoading.value = false;
      }
    }

    function navTo(target) {
      if (view.value !== 'play') prevView.value = view.value;
      view.value = target;
      resetHeroScrollState();
      if (target === 'home' && !hotList.value.length) loadHome();
      else if (target === 'catalog' && !catList.value.length) loadCatalog(1);
      else if (target === 'schedule') loadSchedule();
      else if (target === 'rank') loadRank();
      else if (target === 'library') { void refreshDlList(); }
      else if (target === 'torrent') { void loadBtEnv(); }
      else if (target === 'settings') { storageStats.value = calcStorageStats(); void loadKazumiRules(); void refreshExtPlayers(); }
    }

    function doSearch() {
      const kw = keyword.value.trim();
      const same = kw && kw === activeWd.value;
      activeWd.value = kw;
      ruleSearchItems.value = [];
      view.value = 'catalog';
      if (kw) runUnifiedSearch(kw, same);
      else loadCatalog(1);
    }

    function recordCurrentHistory(curSec = 0) {
      const vod = currentVod.value;
      if (!vod) return;
      const epObj = lines.value[activeLine.value]?.episodes?.[activeEp.value];
      historyList.value = saveHistoryItem({
        id: vod.id,
        name: vod.name,
        pic: vod.pic || '',
        score: vod.score || '',
        year: vod.year || '',
        area: vod.area || '',
        remarks: vod.remarks || '',
        line: activeLine.value,
        ep: activeEp.value,
        epName: epObj?.name || `第${activeEp.value + 1}集`,
        time: curSec,
      });
    }

    const appToast = ref('');
    let appToastTimer = null;
    function showAppToast(msg, ms = 2200) {
      appToast.value = msg || '';
      if (appToastTimer) { clearTimeout(appToastTimer); appToastTimer = null; }
      if (msg && ms > 0) {
        appToastTimer = setTimeout(() => { appToast.value = ''; }, ms);
      }
    }
    const openingVodId = ref('');
    let openVodSeq = 0;

    async function openVod(item, targetLine = null, targetEp = null) {
      if (!item) return;
      // Kazumi 自定义规则条目：用 XPath 引擎拉取真实选集后进入播放页
      if (item.__kazumiRule && item.__kazumiUrl && api?.ruleChapters) {
        showAppToast(`正在用规则 [${item.__kazumiRule}] 解析选集…`, 5000);
        try {
          const r = await api.ruleChapters(item.__kazumiRule, item.__kazumiUrl);
          if (!r?.ok || !r.lines?.length) {
            showAppToast(`规则解析选集失败：${r?.error || '未找到集数'}`, 2800);
            return;
          }
          if (view.value !== 'play') prevView.value = view.value;
          currentVod.value = {
            id: item.id,
            name: item.name,
            pic: item.pic || '',
            area: `规则 · ${item.__kazumiRule}`,
            remarks: `共 ${r.lines[0].episodes.length} 集`,
            lines: r.lines,
          };
          lines.value = r.lines;
          activeLine.value = 0;
          activeEp.value = 0;
          playUrl.value = r.lines[0].episodes[0]?.url || '';
          view.value = 'play';
          showAppToast('', 0);
        } catch (e) {
          showAppToast(`规则解析异常：${e.message}`, 2800);
        }
        return;
      }
      const vodId = String(item.id || '');
      if (!vodId || vodId.startsWith('ox-') || item.__playable === false) {
        if (item.name) {
          showAppToast(`正在片库搜索《${item.name}》…`, 2200);
          keyword.value = item.name;
          doSearch();
        }
        return;
      }
      if (openingVodId.value === vodId) return;
      openingVodId.value = vodId;
      showAppToast(`正在加载《${item.name || '番剧'}》…`, 4500);
      const hist = historyList.value.find((x) => String(x.id) === vodId);
      const wantLine = targetLine !== null ? targetLine : (hist?.line || 0);
      const wantEp = targetEp !== null ? targetEp : (hist?.ep || 0);

      // ===== 第一段：乐观跳转，0ms 进播放页 =====
      // 用卡片已有的元数据先渲染播放页骨架，不等网络。
      // 请求序号用于丢弃过期响应（快速连点不同卡片时避免串台）。
      const reqSeq = ++openVodSeq;
      if (view.value !== 'play') prevView.value = view.value;
      currentVod.value = {
        id: item.id,
        name: item.name || '',
        pic: item.pic || '',
        year: item.year || '',
        area: item.area || '',
        remarks: item.remarks || '',
        score: item.score || '',
        blurb: item.blurb || item.content || '',
        content: item.content || item.blurb || '',
        lines: [],
        __optimistic: true,
      };
      lines.value = [];
      activeLine.value = 0;
      activeEp.value = 0;
      playUrl.value = '';
      view.value = 'play';
      openingVodId.value = vodId;

      try {
        // ===== 第二段：fast 详情（100-300ms），只要主源 + 分集 =====
        const fast = await backendApi('detail', { id: item.id, fast: 1 });
        if (reqSeq !== openVodSeq) return;          // 过期响应，丢弃
        const fv = fast?.vod;
        if (!fv) {
          // fast 失败时退回完整请求
          const full = await backendApi('detail', { id: item.id });
          if (reqSeq !== openVodSeq) return;
          if (!full?.vod) throw new Error('详情为空');
          applyVodDetail(full.vod, wantLine, wantEp, hist);
        } else {
          applyVodDetail(fv, wantLine, wantEp, hist);
        }
        showAppToast('', 0);
        recordCurrentHistory(hist?.time || 0);

        // ===== 第三段：后台补全备用线路与关联推荐 =====
        void (async () => {
          try {
            const full = await backendApi('detail', { id: item.id });
            if (reqSeq !== openVodSeq) return;
            const gv = full?.vod;
            if (!gv) return;
            // 只追加线路和 related，不覆盖当前正在播的那条
            const curLine = activeLine.value;
            const curEp = activeEp.value;
            const curSrc = playUrl.value;
            const oldCount = (lines.value || []).length;
            currentVod.value = { ...gv, lines: gv.lines || [] };
            lines.value = gv.lines || [];
            if (lines.value.length > oldCount) {
              // 保留用户当前所在线路
              activeLine.value = Math.min(curLine, lines.value.length - 1);
              activeEp.value = curEp;
              // 如果之前是全空（fast 也没拿到），现在有 URL 了就填上
              if (!curSrc) {
                const eps = lines.value[activeLine.value]?.episodes || [];
                const ep = eps[Math.min(activeEp.value, eps.length - 1)] || eps[0];
                if (ep?.url) playUrl.value = ep.url;
              }
            }
          } catch {}
        })();

        // ===== 后台验证能播性，不行就自动换线路 =====
        void (async () => {
          try {
            const li = activeLine.value;
            const ei = activeEp.value;
            const ok = await resolvePlayUrl(playUrl.value);
            if (ok || reqSeq !== openVodSeq) return;
            const picked = await findPlayableLine(item.id, li, ei);
            if (picked && reqSeq === openVodSeq) {
              activeLine.value = picked.li;
              activeEp.value = picked.ei;
              playUrl.value = picked.raw;
            }
          } catch {}
        })();
      } catch (e) {
        if (reqSeq !== openVodSeq) return;
        console.error('[openVod] 失败:', e && e.message, e && e.stack);
        if (item.name) {
          showAppToast(`详情加载失败，改为搜索《${item.name}》`, 2600);
          keyword.value = item.name;
          doSearch();
        } else {
          showAppToast('加载失败，请稍后重试', 2400);
        }
        backFromPlay && backFromPlay();
      } finally {
        if (openingVodId.value === vodId) openingVodId.value = '';
      }
    }

    // 把 detail 结果应用到当前播放状态
    function applyVodDetail(vod, wantLine, wantEp, hist) {
      currentVod.value = vod;
      lines.value = vod.lines || [];
      const li = Math.min(Math.max(0, wantLine), Math.max(0, lines.value.length - 1));
      const eps = lines.value[li]?.episodes || [];
      const ei = Math.min(Math.max(0, wantEp), Math.max(0, eps.length - 1));
      activeLine.value = li;
      activeEp.value = ei;
      const firstEp = eps[ei] || lines.value.find((l) => l.episodes?.length)?.episodes?.[0];
      if (firstEp?.url) playUrl.value = firstEp.url;
    }

    // 自动切换线路：当前线路解析不了就试下一条
    async function findPlayableLine(vodId, startLine = 0, epIndex = 0) {
      const allLines = lines.value || [];
      for (let i = 0; i < allLines.length; i++) {
        const li = (startLine + i) % allLines.length;
        const eps = allLines[li]?.episodes || [];
        if (!eps.length) continue;
        const ei = Math.min(epIndex, eps.length - 1);
        const raw = eps[ei]?.url || "";
        if (!raw) continue;
        const real = await resolvePlayUrl(raw);
        if (real) return { li, ei, url: real, raw };
      }
      return null;
    }

    function pickEpisode(li, ei) {
      const eps = lines.value[li]?.episodes || [];
      if (!eps.length) return;
      const safeEi = Math.min(Math.max(0, ei), eps.length - 1);
      activeLine.value = li;
      activeEp.value = safeEi;
      playUrl.value = eps[safeEi]?.url || '';
      recordCurrentHistory(0);
    }

    function switchLine(li) {
      pickEpisode(li, activeEp.value);
    }

    function playNextEpisode() {
      const eps = lines.value[activeLine.value]?.episodes || [];
      if (activeEp.value + 1 < eps.length) pickEpisode(activeLine.value, activeEp.value + 1);
    }

    function backFromPlay() {
      resetHeroScrollState();
      view.value = prevView.value || 'home';
      playUrl.value = '';
      currentVod.value = null;
      historyList.value = loadListStore(HIST_KEY);
      nextTick(() => resetHeroScrollState());
    }

    onMounted(async () => {
      const bootStart = Date.now();
      void loadKazumiRules();
      void refreshDlList();
      if (api?.onDlProgress) {
        offDlProgress = api.onDlProgress((task) => {
          const idx = dlList.value.findIndex((x) => x.id === task.id);
          if (idx >= 0) dlList.value[idx] = task;
          else dlList.value.unshift(task);
        });
      }
      const featuredPromise = fetch('./hero-featured.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (d && Array.isArray(d.items)) heroOverrides.value = d.items; })
        .catch(() => {});
      await Promise.all([
        featuredPromise,
        refreshStatus(),
        view.value === 'catalog'
          ? loadCatalog(1)
          : view.value === 'schedule'
            ? loadSchedule()
            : loadHome(),
      ]);

      // 等待首屏关键图片（三层 Hero 全部图层 + 正在热播前6张海报）解码完成后再隐藏开屏
      const waitUrls = [];
      const firstHero = heroSlides.value[0];
      if (firstHero) {
        [firstHero.pic_bg || firstHero.pic, firstHero.pic_fg, firstHero.pic_logo].forEach((u) => {
          if (u) waitUrls.push(u);
        });
      }
      hotRowItems.value.slice(0, 6).forEach((it) => { if (it?.pic) waitUrls.push(it.pic); });
      if (waitUrls.length) {
        await Promise.race([
          Promise.allSettled(waitUrls.map((u) => new Promise((resolve) => {
            const im = new Image();
            im.referrerPolicy = 'no-referrer';
            im.onload = () => (im.decode ? im.decode().catch(() => {}).finally(resolve) : resolve());
            im.onerror = resolve;
            im.src = u;
          }))),
          new Promise((r) => setTimeout(r, 4500)),
        ]);
      }
      const elapsed = Date.now() - bootStart;
      if (elapsed < 360) await new Promise((r) => setTimeout(r, 360 - elapsed));
      heroReady.value = true;
      const splash = document.getElementById('boot-splash');
      if (splash) {
        splash.classList.add('done');
        setTimeout(() => { try { splash.remove(); } catch {} }, 540);
      }

      heroTimer = setInterval(() => {
        if (view.value === 'home' && heroSlides.value.length > 1) {
          stepHero(1);
        }
      }, 7000);
    });

    onBeforeUnmount(() => { clearInterval(heroTimer); if (pState.raf) cancelAnimationFrame(pState.raf); try { offDlProgress?.(); } catch {} });

    const heroSlides = computed(() => {
      const ovs = heroOverrides.value;

      // 优先：OXFUN banner（自带三层素材，且已尝试挂上南瓜番剧）
      if (oxfunBanners.value.length) {
        return oxfunBanners.value.map((item) => {
          const hit = ovs.find((o) => o && o.match &&
            (String(item.id) === String(o.match) || String(item.name || "").includes(String(o.match))));
          return {
            ...item,
            pic_bg: hit?.pic_bg || item.pic_bg || item.pic || "",
            pic_fg: hit?.pic_fg || item.pic_fg || "",
            pic_logo: hit?.pic_logo || item.pic_logo || "",
          };
        });
      }

      // 回退：南瓜 hotList 前 6 部（素材来自 TMDB / hero-featured.json / 原封面）
      const base = hotList.value.filter((x) => x && x.pic).slice(0, 6);
      return base.map((item) => {
        const tm = tmdbHeroMap[item.id] || {};
        const hit = ovs.find((o) => o && o.match &&
          (String(item.id) === String(o.match) || String(item.name || "").includes(String(o.match))));
        return {
          ...item,
          pic_bg: hit?.pic_bg || tm.pic_bg || item.pic_bg || "",
          pic_fg: hit?.pic_fg || tm.pic_fg || item.pic_fg || "",
          pic_logo: hit?.pic_logo || tm.pic_logo || item.pic_logo || "",
        };
      });
    });

    // 预加载并异步解码全部轮播图层，确保切场 120fps 零解码卡顿
    const preloadedHeroUrls = new Set();
    watch(heroSlides, (slides) => {
      (slides || []).forEach((s) => {
        [s?.pic_bg || s?.pic, s?.pic_fg, s?.pic_logo].forEach((u) => {
          if (!u || preloadedHeroUrls.has(u)) return;
          preloadedHeroUrls.add(u);
          const im = new Image();
          im.referrerPolicy = 'no-referrer';
          im.decoding = 'async';
          im.src = u;
          if (im.decode) im.decode().catch(() => {});
        });
      });
    }, { immediate: true });

    const hotRowItems = computed(() => {
      const base = hotList.value.slice(0, 12);
      if (settings.showLastWatch && historyList.value.length) {
        const last = historyList.value[0];
        const rest = base.filter((x) => String(x.id) !== String(last.id));
        return [{ ...last, __isLast: true }, ...rest].slice(0, 12);
      }
      return base;
    });

    const scheduleByDay = computed(() => {
      const dayKeys = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      const buckets = [[], [], [], [], [], [], []];
      schedPool.value.forEach((it, idx) => {
        const rem = String(it.remarks || '');
        const matchIdx = dayKeys.findIndex((k) => rem.includes(k));
        buckets[matchIdx >= 0 ? matchIdx : (idx % 7)].push(it);
      });
      return buckets;
    });

    // ---------------- 视图渲染 ----------------
    function renderHome() {
      const hero = heroSlides.value[heroIdx.value] || (!homeLoading.value ? hotList.value[0] : null);
      const children = [];

      if (hero) {
        const tags = parseTags(hero);
        const blurb = decodeHtml(hero.blurb || hero.content || '');
        const saved = isFollowed(hero.id);
        const bgSrc = hero.pic_bg || hero.pic || '';
        const fgSrc = hero.pic_fg || '';
        const logoSrc = hero.pic_logo || '';
        const slideKey = `${hero.__key || hero.oxId || hero.id}-${heroIdx.value}`;
        children.push(h('section', {
          ref: heroEl,
          class: 'hero-wrap',
          onMousemove: onHeroMove,
          onMouseleave: onHeroLeave,
        }, [
          h('div', { class: 'hero-p-bg' }, [
            h(Transition, { name: `hero-bg-${heroDir.value}`, appear: true }, () =>
              (heroReady.value && bgSrc) ? h('img', { key: 'bg-' + slideKey, class: 'hero-bg', src: bgSrc, decoding: 'async', referrerpolicy: 'no-referrer' }) : null),
          ]),
          h('div', { class: 'hero-p-fg' }, [
            h(Transition, { name: `hero-fg-${heroDir.value}`, appear: true }, () =>
              (heroReady.value && fgSrc) ? h('img', { key: 'fg-' + slideKey, class: 'hero-fg', src: fgSrc, decoding: 'async', referrerpolicy: 'no-referrer' }) : null),
          ]),
          h('div', { class: 'hero-glow' }),
          h('div', { class: 'hero-scrim' }),
          h('button', { class: 'hero-arrow left', onClick: () => stepHero(-1) }, ICONS.chevLeft()),
          h('button', { class: 'hero-arrow right', onClick: () => stepHero(1) }, ICONS.chevRight()),
          // 轮播指示点（仿 OXFUN .carousel-dots）
          heroSlides.value.length > 1
            ? h('div', { class: 'hero-dots' },
                heroSlides.value.map((_, di) =>
                  h('button', {
                    key: 'dot-' + di,
                    class: ['hero-dot', { active: di === heroIdx.value }],
                    onClick: () => {
                      heroDir.value = di > heroIdx.value ? 'next' : 'prev';
                      heroIdx.value = di;
                    },
                  })
                )
              )
            : null,
          h('div', { class: 'hero-content' }, [
            h('div', { key: 'meta-' + slideKey, class: 'hero-info-block hero-fade-in' }, [
                logoSrc
                  ? h('img', { class: 'hero-logo', src: logoSrc, alt: hero.name, referrerpolicy: 'no-referrer' })
                  : h('h1', { class: 'hero-title' }, hero.name),
                h('div', { class: 'hero-meta' }, [
                  hero.score && Number(hero.score) > 0
                    ? h('span', { class: 'hero-score' }, [ICONS.star(), hero.score])
                    : null,
                  hero.year ? [h('span', { class: 'hero-sep' }, '|'), h('span', null, hero.year)] : null,
                  hero.area ? [h('span', { class: 'hero-sep' }, '|'), h('span', null, hero.area)] : null,
                  hero.remarks ? [h('span', { class: 'hero-sep' }, '|'), h('span', null, hero.remarks)] : null,
                ]),
                tags.length ? h('div', { class: 'hero-tags' }, tags.map((t) => h('span', { class: 'hero-tag' }, t))) : null,
                blurb ? h('p', { class: 'hero-quote' }, `“${blurb}”`) : null,
              ]),
            h('div', { class: 'hero-actions' }, [
              h('button', {
                type: 'button',
                class: 'hero-play-btn',
                title: hero.__playable === false ? '在片库中搜索' : '立即观看',
                onClick: (e) => {
                  e.stopPropagation();
                  if (hero.__playable === false) {
                    showAppToast(`正在片库搜索《${hero.name || ''}》…`, 2200);
                    keyword.value = hero.name || "";
                    doSearch();
                  } else {
                    openVod(hero);
                  }
                },
              }, [
                hero.__playable === false ? ICONS.search() : ICONS.play(20),
                h('span', { class: 'hero-btn-label' }, hero.__playable === false ? '搜索番剧' : '立即观看'),
              ]),
              h('button', {
                type: 'button',
                class: ['hero-bm-btn', { saved }],
                title: saved ? '已加入片单' : '加入片单',
                onClick: (e) => {
                  e.stopPropagation();
                  const wasSaved = saved;
                  toggleFollow(hero);
                  showAppToast(wasSaved ? '已移出片单' : '已加入片单', 1800);
                },
              }, [
                ICONS.bookmark(saved),
                h('span', { class: 'hero-btn-label' }, saved ? '已加入片单' : '加入片单'),
              ]),
            ]),
          ]),
        ]));
      }

      if (homeError.value) {
        children.push(h('div', { class: 'section-pad', style: { paddingBottom: '0' } }, [
          h('div', { style: { padding: '12px 16px', borderRadius: '10px', background: 'rgba(239,68,68,.12)', color: '#ef4444', fontSize: '13px' } }, homeError.value),
        ]));
      }

      // 正在热播
      children.push(h('section', { class: 'section-pad' }, [
        h('div', { class: 'section-head' }, [
          h('h2', { class: 'section-title' }, '正在热播'),
          h('button', { class: 'section-more', onClick: () => navTo('catalog') }, ['全部片库', ICONS.chevRight()]),
        ]),
        homeLoading.value
          ? h('div', { class: 'poster-grid' }, Array.from({ length: 6 }, (_, i) => h('div', { class: 'skeleton-card', key: i })))
          : h('div', { class: 'poster-grid' }, hotRowItems.value.slice(0, 6).map((it) => h(PosterCard, {
              key: (it.__isLast ? 'last-' : '') + it.id,
              item: it,
              isLastWatch: !!it.__isLast,
              followed: isFollowed(it.id),
              onOpen: (x) => openVod(x),
              onToggleFollow: toggleFollow,
            }))),
      ]));

      // 猜你想看
      children.push(h('section', { class: 'section-pad', style: { paddingTop: '4px' } }, [
        h('div', { class: 'section-head' }, [
          h('h2', { class: 'section-title', style: { cursor: 'pointer' }, onClick: () => navTo('rank') }, ['猜你想看', ICONS.chevRight()]),
        ]),
        homeLoading.value
          ? h('div', { class: 'poster-grid' }, Array.from({ length: 6 }, (_, i) => h('div', { class: 'skeleton-card', key: i })))
          : h('div', { class: 'poster-grid' }, guessList.value.slice(0, 12).map((it) => h(PosterCard, {
              key: 'g-' + it.id,
              item: it,
              followed: isFollowed(it.id),
              onOpen: (x) => openVod(x),
              onToggleFollow: toggleFollow,
            }))),
      ]));

      return children;
    }

    function renderCatalog() {
      const sortOpts = [
        { v: '', label: '最近更新' },
        { v: 'score', label: '最高评分' },
        { v: 'hits', label: '总热度' },
      ];
      const dmMode = isDmghgCat(filters.cat);
      const genres = dmMode ? DMGHG_GENRES : GIRI_GENRES;
      const years = ['', '2026', '2025', '2024', '2023', '2022', '2021', '2020', '2019', '2018', '2017', '2016', '2015', '2014', '2013', '2012', '2011', '2010'];

      const pickChannel = (chId) => {
        if (filters.cat === chId && !activeWd.value) return;
        filters.cat = chId;
        filters.genre = '';
        filters.year = '';
        activeWd.value = '';
        keyword.value = '';
        ruleSearchItems.value = [];
        loadCatalog(1);
      };
      const setFilter = (k, v) => {
        filters[k] = v;
        if (activeWd.value) { activeWd.value = ''; keyword.value = ''; }
        loadCatalog(1);
      };
      const resetFilters = () => {
        filters.orderby = ''; filters.cat = '2'; filters.genre = ''; filters.year = '';
        activeWd.value = ''; keyword.value = '';
        ruleSearchItems.value = [];
        loadCatalog(1);
      };
      const rows = [
        h('div', { class: 'filter-row' }, [
          h('span', { class: 'filter-label' }, '综合排序'),
          h('div', { class: 'filter-chips' }, sortOpts.map((o) => h('button', {
            key: o.v || 'upd',
            class: ['f-chip', { active: filters.orderby === o.v }],
            onClick: () => setFilter('orderby', o.v),
          }, o.label))),
          h('button', {
            class: 'filter-toggle-btn',
            onClick: () => { filterExpanded.value = !filterExpanded.value; },
          }, filterExpanded.value ? '收起筛选 ▲' : '展开筛选 ▼'),
        ]),
      ];

      if (filterExpanded.value) {
        rows.push(
          h('div', { class: 'filter-row' }, [
            h('span', { class: 'filter-label' }, '内容分类'),
            h('div', { class: 'filter-chips' }, NANGUADM_CHANNELS.map((ch) => h('button', {
              key: ch.id,
              class: ['f-chip', { active: !activeWd.value && filters.cat === ch.id }],
              onClick: () => pickChannel(ch.id),
            }, ch.label))),
          ]),
          h('div', { class: 'filter-row' }, [
            h('span', { class: 'filter-label' }, '风格'),
            h('div', { class: 'filter-chips' }, genres.map((g) => h('button', {
              key: g || 'all',
              class: ['f-chip', { active: filters.genre === g }],
              onClick: () => setFilter('genre', g),
            }, g || '全部'))),
          ]),
        );
        if (!dmMode) {
          rows.push(
            h('div', { class: 'filter-row' }, [
              h('span', { class: 'filter-label' }, '年份'),
              h('div', { class: 'filter-chips' }, years.map((y) => h('button', {
                key: y || 'all',
                class: ['f-chip', { active: filters.year === y }],
                onClick: () => setFilter('year', y),
              }, y || '全部'))),
            ]),
          );
        }
      }

      return [
        h('div', { class: 'filter-box' }, rows),
        h('div', { class: 'filter-reset-row' }, [
          activeWd.value
            ? h('span', { style: { marginRight: 'auto', fontSize: '12.5px', color: 'var(--fg-sub)' } }, `搜索 “${activeWd.value}” · 共 ${catTotal.value} 条结果`)
            : null,
          activeWd.value && kazumiRules.value.length
            ? h('button', {
                class: 'outline-btn',
                disabled: ruleSearchBusy.value,
                style: { height: '26px', padding: '0 10px', fontSize: '12px', marginRight: '10px' },
                onClick: () => runKazumiRuleSearch(activeWd.value),
              }, ruleSearchBusy.value ? 'Kazumi 规则搜索中…' : `用 Kazumi 规则搜 (${kazumiRules.value.length})`)
            : null,
          h('button', { class: 'filter-reset', onClick: resetFilters }, [ICONS.refresh(), '重置']),
        ]),
        ruleSearchItems.value.length
          ? h('section', { class: 'section-pad', style: { paddingTop: '4px', paddingBottom: '6px' } }, [
              h('div', { class: 'section-head' }, [
                h('h2', { class: 'section-title' }, ['Kazumi 自定义规则结果', h('span', { class: 'section-sub' }, `${ruleSearchItems.value.length} 条`)]),
              ]),
              h('div', { class: 'poster-grid' }, ruleSearchItems.value.map((it) => h(PosterCard, {
                key: it.id, item: it, followed: isFollowed(it.id),
                onOpen: (x) => openVod(x), onToggleFollow: toggleFollow,
              }))),
            ])
          : null,
        h('section', { class: 'section-pad', style: { paddingTop: '8px' } }, [
          catLoading.value
            ? h('div', { class: 'poster-grid' }, Array.from({ length: 12 }, (_, i) => h('div', { class: 'skeleton-card', key: i })))
            : (catList.value.length
                ? h('div', { class: 'poster-grid' }, catList.value.map((it) => h(PosterCard, {
                    key: it.id, item: it, followed: isFollowed(it.id),
                    onOpen: (x) => openVod(x), onToggleFollow: toggleFollow,
                  })))
                : h('div', { class: 'empty-state' }, [
                    h('h3', null, '没有找到符合条件的番剧'),
                    h('p', null, '试试切换筛选条件或重置搜索词'),
                    h('button', { class: 'primary-btn', onClick: resetFilters }, '重置筛选'),
                  ])),
          !catLoading.value && catList.value.length
            ? h('div', { class: 'pager' }, [
                h('button', { class: 'outline-btn', disabled: catPage.value <= 1, onClick: () => loadCatalog(catPage.value - 1) }, '上一页'),
                h('span', null, `第 ${catPage.value} / ${catPageCount.value} 页`),
                h('button', { class: 'outline-btn', disabled: catPage.value >= catPageCount.value, onClick: () => loadCatalog(catPage.value + 1) }, '下一页'),
              ])
            : null,
        ]),
      ];
    }

    function renderSchedule() {
      const curDay = weekDays[activeWeekIdx.value] || weekDays[0];
      const isBgm = schedSource.value === 'bgm';
      const bgmDay = bgmCalendar.value.find((x) => (x?.weekday?.id || 0) === activeWeekIdx.value + 1);
      const bgmItems = (bgmDay?.items || []).map((b) => ({
        id: 'bgm-' + b.id,
        name: b.name_cn || b.name || '',
        sub: b.name || '',
        pic: b.images?.large || b.images?.common || b.images?.medium || '',
        score: b.rating?.score ? String(b.rating.score) : '',
        year: (b.air_date || '').slice(0, 4),
        remarks: b.air_date || 'Bangumi',
        __playable: false,
      }));
      const items = isBgm ? bgmItems : (scheduleByDay.value[activeWeekIdx.value] || []);
      const isLoading = isBgm ? bgmLoading.value : schedLoading.value;

      return [
        h('div', { class: 'week-bar' }, weekDays.map((d) => h('button', {
          key: d.idx,
          class: ['week-day', { active: d.idx === activeWeekIdx.value }],
          onClick: () => { activeWeekIdx.value = d.idx; },
        }, [
          h('span', { class: 'week-day-name' }, d.name),
          h('span', { class: 'week-day-date' }, d.date),
        ]))),
        h('section', { class: 'section-pad', style: { paddingTop: '4px' } }, [
          h('div', { class: 'section-head' }, [
            h('h2', { class: 'section-title' }, [
              `${curDay.isToday ? '今天' : curDay.rawName}更新`,
              h('span', { class: 'section-sub' }, `${curDay.date} · ${items.length} 部番剧`),
            ]),
            h('div', { style: { display: 'flex', gap: '6px' } }, [
              h('button', {
                class: ['f-chip', { active: !isBgm }],
                onClick: () => { schedSource.value = 'local'; },
              }, '本地片库'),
              h('button', {
                class: ['f-chip', { active: isBgm }],
                onClick: () => { schedSource.value = 'bgm'; void loadBgmCalendar(); },
              }, 'Bangumi 每日放送'),
            ]),
          ]),
          isLoading
            ? h('div', { class: 'poster-grid' }, Array.from({ length: 6 }, (_, i) => h('div', { class: 'skeleton-card', key: i })))
            : h('div', { class: 'poster-grid' }, items.map((it) => h(PosterCard, {
                key: it.id, item: it, followed: isFollowed(it.id),
                onOpen: (x) => openVod(x), onToggleFollow: toggleFollow,
              }))),
        ]),
      ];
    }

    function renderRank() {
      return [
        h('div', { class: 'rank-head' }, [h('span', { class: 'rank-tab' }, '热播排行')]),
        h('div', { class: 'rank-list' },
          rankLoading.value
            ? Array.from({ length: 5 }, (_, i) => h('div', { class: 'rank-card', key: i, style: { height: '120px', opacity: 0.5 } }))
            : rankList.value.map((it, idx) => h('div', {
                key: it.id,
                class: ['rank-card', { top4: idx >= 3 }],
                onClick: () => openVod(it),
              }, [
                h('div', { class: 'rank-num' }, [
                  h('small', null, 'TOP'),
                  h('b', null, String(idx + 1).padStart(2, '0')),
                ]),
                h('div', { class: 'rank-poster' }, [
                  it.pic ? h('img', { src: it.pic, loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
                ]),
                h('div', { class: 'rank-info' }, [
                  h('div', { class: 'rank-meta' }, [it.area || '动漫', it.year].filter(Boolean).join(' · ')),
                  h('div', { class: 'rank-title' }, it.name),
                  h('div', { class: 'rank-blurb' }, decodeHtml(it.blurb || it.content || '暂无简介')),
                ]),
                h('div', { class: 'rank-right' }, [
                  it.remarks ? h('span', { class: 'rank-rem' }, it.remarks) : null,
                  it.score && Number(it.score) > 0
                    ? h('div', { class: 'rank-score' }, [it.score, h('small', null, '分')])
                    : null,
                  h('span', { style: { color: 'var(--fg-mute)' } }, ICONS.chevRight()),
                ]),
              ]))),
      ];
    }

    function renderLibrary() {
      const fmtMb = (b) => b > 0 ? `${(b / 1048576).toFixed(1)} MB` : '';
      const statusText = (t) => {
        if (t.status === 'done') return '已缓存 · 可离线播放';
        if (t.status === 'downloading') return `下载中 ${t.percent}% (${t.doneSegs}/${t.totalSegs || '?'})`;
        if (t.status === 'canceled') return '已取消';
        return `失败：${t.error || '未知错误'}`;
      };
      const list = libTab.value === 'follow' ? followList.value : historyList.value;
      return [
        h('div', { class: 'lib-tabs' }, [
          h('button', { class: ['lib-tab', { active: libTab.value === 'follow' }], onClick: () => { libTab.value = 'follow'; } }, `我的追番 (${followList.value.length})`),
          h('button', { class: ['lib-tab', { active: libTab.value === 'history' }], onClick: () => { libTab.value = 'history'; } }, `观看历史 (${historyList.value.length})`),
          h('button', { class: ['lib-tab', { active: libTab.value === 'downloads' }], onClick: () => { libTab.value = 'downloads'; void refreshDlList(); } }, `离线缓存 (${dlList.value.length})`),
        ]),
        libTab.value === 'downloads'
          ? (dlList.value.length
              ? h('section', { class: 'section-pad' }, [
                  h('div', { class: 'dl-list' }, dlList.value.map((t) => h('div', { key: t.id, class: 'dl-card' }, [
                    t.vodPic ? h('img', { class: 'dl-pic', src: t.vodPic, referrerpolicy: 'no-referrer' }) : h('div', { class: 'dl-pic dl-pic-empty' }, t.vodName.slice(0, 1)),
                    h('div', { class: 'dl-info' }, [
                      h('div', { class: 'dl-title' }, `${t.vodName} · ${t.epName}`),
                      h('div', { class: 'dl-meta' }, [
                        statusText(t),
                        t.lineName ? `线路: ${t.lineName}` : '',
                        fmtMb(t.bytes),
                        t.danmakuCount > 0 ? `已缓存弹幕 ${t.danmakuCount} 条` : '',
                      ].filter(Boolean).join(' · ')),
                      t.status === 'downloading'
                        ? h('div', { class: 'dl-bar' }, [h('div', { class: 'dl-bar-fill', style: { width: t.percent + '%' } })])
                        : null,
                    ]),
                    h('div', { class: 'dl-acts' }, [
                      t.status === 'done'
                        ? h('button', { class: 'primary-btn', style: { height: '32px', padding: '0 14px', fontSize: '12.5px' }, onClick: () => openOfflineDownload(t) }, '离线播放')
                        : null,
                      t.status === 'downloading'
                        ? h('button', { class: 'outline-btn', onClick: () => api?.dlCancel?.(t.id) }, '取消')
                        : null,
                      h('button', { class: 'outline-btn', onClick: async () => { const r = await api?.dlDelete?.(t.id); if (r?.ok) dlList.value = r.list || []; } }, '删除'),
                    ]),
                  ]))),
                ])
              : h('div', { class: 'empty-state' }, [
                  h('div', { class: 'empty-circle' }, ICONS.bookmark(false)),
                  h('h3', null, '还没有离线缓存'),
                  h('p', null, '在播放页顶部点击「缓存」，即可自动多线路兜底下载并同步缓存弹幕。'),
                ]))
          : (list.length
              ? h('section', { class: 'section-pad' }, [
                  h('div', { class: 'poster-grid' }, list.map((it) => h(PosterCard, {
                    key: libTab.value + '-' + it.id,
                    item: it,
                    isLastWatch: libTab.value === 'history',
                    followed: isFollowed(it.id),
                    onOpen: (x) => openVod(x),
                    onToggleFollow: toggleFollow,
                  }))),
                ])
              : h('div', { class: 'empty-state' }, [
                  h('div', { class: 'empty-circle' }, ICONS.bookmark(false)),
                  h('h3', null, libTab.value === 'follow' ? '还没有追番记录' : '还没有观看历史'),
                  h('p', null, '追番收藏与每集断点进度均保存在本地，随时接着看。'),
                  h('button', { class: 'primary-btn', onClick: () => navTo('catalog') }, '去片库逛逛'),
                ])),
      ];
    }

    function renderTorrent() {
      const env = btEnv.value;
      const envText = !api?.btSearch
        ? '当前环境不支持种子播放'
        : env?.ok
          ? (env.running ? `TorrServer 运行中 · :${env.port}` : 'TorrServer 已就绪')
          : (env?.error || '未检测到 TorrServer.exe');

      return [
        h('section', { class: 'bt-page section-pad' }, [
          h('div', { class: 'bt-head' }, [
            h('div', { class: 'bt-head-main' }, [
              h('h1', null, '种子'),
              h('p', null, '搜索 animes.garden 公开种子，本地 TorrServer 边下边播；同一网络下 peer 数量远高于浏览器 BT 方案。'),
            ]),
            h('div', { class: ['bt-env', { bad: !env?.ok }] }, [
              h('span', { class: 'bt-dot' }),
              envText,
            ]),
          ]),

          h('div', { class: 'bt-searchbar' }, [
            h('input', {
              class: 'bt-input',
              // defaultValue 不会干扰中文输入法组合，value 会让候选词中途被打断
              defaultValue: btKeyword.value,
              placeholder: '番名或关键词，比如：葬送的芙莉莲 1080p',
              onInput: (e) => { btKeyword.value = e.target.value; },
              onKeyup: (e) => { if (e.key === 'Enter') searchTorrents(1, false); },
            }),
            h('button', {
              class: 'primary-btn bt-search-btn',
              disabled: btLoading.value,
              onClick: () => searchTorrents(1, false),
            }, btLoading.value ? '搜索中…' : '搜索'),
          ]),

          btError.value ? h('div', { class: 'bt-error' }, btError.value) : null,

          btLoading.value && !btResults.value.length
            ? h('div', { class: 'bt-empty' }, '正在搜索种子…')
            : (!btResults.value.length
                ? h('div', { class: 'bt-empty' }, [
                    h('div', { class: 'empty-circle' }, ICONS.torrent()),
                    h('h3', null, btActiveKw.value ? '没有找到相关种子' : '搜索你想看的番'),
                    h('p', null, btActiveKw.value ? '换个关键词，或加上 1080p / BDRip 再试一次。' : '支持番名 + 规格关键词，结果按发布时间排序。'),
                  ])
                : h('div', { class: 'bt-list' }, btResults.value.map((it) => h('div', { key: it.id, class: 'bt-item' }, [
                    h('div', { class: 'bt-main' }, [
                      h('div', { class: 'bt-title', title: it.title }, it.title),
                      h('div', { class: 'bt-tags' }, btTags(it.title).map((tg) => h('span', { key: tg, class: 'bt-tag' }, tg))),
                      h('div', { class: 'bt-meta' }, [
                        fmtBtSize(it.size),
                        it.fansub,
                        it.provider ? `来源 ${it.provider}` : '',
                        it.createdAt ? String(it.createdAt).slice(0, 10) : '',
                      ].filter(Boolean).join(' · ')),
                      btBusyId.value === it.id && btBusyText.value
                        ? h('div', { class: 'bt-progress' }, btBusyText.value)
                        : null,
                    ]),
                    h('button', {
                      class: 'primary-btn bt-play',
                      disabled: !!btBusyId.value,
                      onClick: () => playTorrent(it),
                    }, btBusyId.value === it.id ? '加载中…' : '播放'),
                  ])))),

          btHasMore.value && btResults.value.length
            ? h('button', {
                class: 'outline-btn bt-more',
                disabled: btLoading.value,
                onClick: () => searchTorrents(btPage.value + 1, true),
              }, btLoading.value ? '加载中…' : '加载更多')
            : null,
        ]),
      ];
    }

    function renderSettings() {
      const clearHist = () => {
        try { localStorage.removeItem(HIST_KEY); } catch {}
        historyList.value = [];
        storageStats.value = calcStorageStats();
      };
      const clearProgress = () => {
        try {
          const keys = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('ngdm_desk_t_')) keys.push(k);
          }
          keys.forEach((k) => localStorage.removeItem(k));
        } catch {}
        storageStats.value = calcStorageStats();
      };

      const gpuName = gpuInfo.value?.description || (mpvAvailable.value ? '就绪（首次切 libmpv 时检测）' : '未启用 libmpv');
      const pct = Math.min(100, Math.max(4, Math.round((storageStats.value.kb / 512) * 100)));

      return [
        h('div', { class: 'settings-page' }, [
          h('div', { class: 'settings-header' }, [
            h('div', { class: 'settings-title-wrap' }, [
              h('div', { class: 'settings-icon-box' }, ICONS.settings()),
              h('div', null, [
                h('h2', null, '设置'),
                h('p', null, '按你的习惯，调整外观、播放与本地存储。'),
              ]),
            ]),
            h('button', { class: 'outline-btn', onClick: refreshStatus }, [ICONS.refresh(), '刷新状态']),
          ]),

          h('div', { class: 'settings-grid' }, [
            // 卡片1：外观与首页
            h('div', { class: 'set-card' }, [
              h('div', { class: 'set-card-head' }, [
                h('div', { class: 'set-card-icon' }, ICONS.sun()),
                h('div', null, [
                  h('h3', null, '外观与首页'),
                  h('p', null, '设置显示风格和启动时的首页体验。'),
                ]),
              ]),
              h('div', { class: 'theme-pair' }, [
                h('button', {
                  class: ['theme-opt', { active: settings.theme === 'light' }],
                  onClick: () => { settings.theme = 'light'; },
                }, [h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } }, [ICONS.sun(), '浅色']), settings.theme === 'light' ? ICONS.check() : null]),
                h('button', {
                  class: ['theme-opt', { active: settings.theme === 'dark' }],
                  onClick: () => { settings.theme = 'dark'; },
                }, [h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } }, [ICONS.moon(), '深色']), settings.theme === 'dark' ? ICONS.check() : null]),
              ]),
              h('div', { class: 'set-row-title' }, '启动页面'),
              h('div', { class: 'set-row-desc' }, '下次打开 NGDM 时进入'),
              h('div', { class: 'seg-ctrl' }, [
                { v: 'home', label: '首页' },
                { v: 'catalog', label: '片库' },
                { v: 'schedule', label: '排期表' },
              ].map((o) => h('button', {
                class: ['seg-btn', { active: settings.startPage === o.v }],
                onClick: () => { settings.startPage = o.v; },
              }, (settings.startPage === o.v ? '✓ ' : '') + o.label))),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '首页显示上次观看'),
                  h('div', { class: 'set-row-desc' }, '热播区首位展示最近观看，不影响观看历史和续播'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.showLastWatch }],
                  onClick: () => { settings.showLastWatch = !settings.showLastWatch; },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '首页 2.5D 视差动效'),
                  h('div', { class: 'set-row-desc' }, '移动鼠标与滚动页面时，顶部横幅呈现多层景深视差'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.heroParallax }],
                  onClick: () => {
                    settings.heroParallax = !settings.heroParallax;
                    if (!settings.heroParallax) onHeroLeave();
                  },
                }),
              ]),
            ]),

            // 卡片2：播放与窗口
            h('div', { class: 'set-card' }, [
              h('div', { class: 'set-card-head' }, [
                h('div', { class: 'set-card-icon' }, ICONS.play(16)),
                h('div', null, [
                  h('h3', null, '播放与窗口'),
                  h('p', null, '选项会立即用于播放器和桌面窗口。'),
                ]),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '继续上次进度'),
                  h('div', { class: 'set-row-desc' }, '再次播放同一集时自动定位并显示 B站风续播提示'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.autoResume }],
                  onClick: () => { settings.autoResume = !settings.autoResume; },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '自动播放下一集'),
                  h('div', { class: 'set-row-desc' }, '当前集结束后自动连播下一集'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.autoNext }],
                  onClick: () => { settings.autoNext = !settings.autoNext; },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '记住窗口状态'),
                  h('div', { class: 'set-row-desc' }, '保留窗口尺寸、位置和最大化状态'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.rememberWin }],
                  onClick: () => {
                    settings.rememberWin = !settings.rememberWin;
                    api?.winSetRemember?.(settings.rememberWin).catch(() => {});
                  },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'H.265 / HEVC 自动切 libmpv'),
                  h('div', { class: 'set-row-desc' }, '当内置 hls.js 遇 H.265 报错或黑屏有声时，自动无缝切换 libmpv 原生解码'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.hevcAutoMpv }],
                  onClick: () => { settings.hevcAutoMpv = !settings.hevcAutoMpv; },
                }),
              ]),
              h('div', { class: 'set-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: '8px' } }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'MPV 硬解模式（hwdec）'),
                  h('div', { class: 'set-row-desc' }, '10-bit 番剧花屏/卡顿时可切 d3d11va-copy 或纯软解；默认 auto-safe'),
                ]),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, [
                  { v: 'auto-safe', label: '自动安全' },
                  { v: 'd3d11va', label: 'D3D11VA' },
                  { v: 'd3d11va-copy', label: 'D3D11-Copy' },
                  { v: 'auto-copy', label: 'Auto-Copy' },
                  { v: 'no', label: '纯软解' },
                ].map((opt) => h('button', {
                  key: opt.v,
                  class: ['f-chip', { active: settings.mpvHwdec === opt.v }],
                  onClick: () => {
                    settings.mpvHwdec = opt.v;
                    pushMpvConfig();
                  },
                }, opt.label))),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'MPV 磁盘缓存（大缓存落盘）'),
                  h('div', { class: 'set-row-desc' }, '将 256MiB 预缓冲落盘到临时目录，退出自动清理；低内存模式下自动关闭'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.mpvDiskCache && !settings.mpvLowMemory }],
                  onClick: () => {
                    settings.mpvDiskCache = !settings.mpvDiskCache;
                    if (settings.mpvDiskCache) settings.mpvLowMemory = false;
                    pushMpvConfig();
                  },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'MPV 低内存模式'),
                  h('div', { class: 'set-row-desc' }, '开启后限制内存缓冲为 32MiB 并关闭磁盘缓存，适合低配机'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.mpvLowMemory }],
                  onClick: () => {
                    settings.mpvLowMemory = !settings.mpvLowMemory;
                    pushMpvConfig();
                  },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'M3U8 智能去插播广告'),
                  h('div', { class: 'set-row-desc' }, '代理层自动识别并过滤 #EXT-X-DISCONTINUITY 异域短广告切片，防进度回退'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.m3u8AdFilter }],
                  onClick: () => {
                    settings.m3u8AdFilter = !settings.m3u8AdFilter;
                    pushMpvConfig();
                  },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, 'Compute Shader 超分加速'),
                  h('div', { class: 'set-row-desc' }, '在 libmpv 下优先加载 Kazumi 计算着色器 (*_CS.glsl)'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.computeShader }],
                  onClick: () => { settings.computeShader = !settings.computeShader; },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '默认开启弹弹play 弹幕'),
                  h('div', { class: 'set-row-desc' }, '进入播放页自动匹配并加载弹弹play 弹幕'),
                ]),
                h('button', {
                  class: ['switch', { on: settings.danmakuEnabled }],
                  onClick: () => { settings.danmakuEnabled = !settings.danmakuEnabled; },
                }),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '默认跳过 OP 时长'),
                  h('div', { class: 'set-row-desc' }, '播放页按 S 键或点「跳OP」时的默认快进秒数'),
                ]),
                h('div', { style: { display: 'flex', gap: '6px' } }, [85, 90, 105].map((sec) => h('button', {
                  class: ['f-chip', { active: Number(settings.skipOpSec) === sec }],
                  onClick: () => { settings.skipOpSec = sec; },
                }, `${sec}s`))),
              ]),
              h('div', { class: 'set-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: '6px' } }, [
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, [
                  h('div', { class: 'set-row-title' }, '外部播放器（自动检测 / 自定义路径）'),
                  h('button', { class: 'outline-btn', style: { height: '26px', padding: '0 10px', fontSize: '11.5px' }, onClick: pickCustomExtPlayer }, '选择 .exe'),
                ]),
                h('div', { class: 'set-row-desc' },
                  `已检测：PotPlayer(${extDetected.value.potplayer ? '✓' : '未找到'}) · MPV(${extDetected.value.mpv ? '✓' : '未找到'}) · VLC(${extDetected.value.vlc ? '✓' : '未找到'})`
                ),
                h('input', {
                  class: 'set-text-input',
                  value: settings.extPlayerPath,
                  placeholder: '可选：自定义播放器路径，例如 D:\PotPlayer\PotPlayerMini64.exe',
                  onInput: (e) => { settings.extPlayerPath = e.target.value; },
                }),
              ]),
              h('div', { class: 'set-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: '6px' } }, [
                h('div', { class: 'set-row-title' }, '弹幕屏蔽词（逗号分隔）'),
                h('input', {
                  class: 'set-text-input',
                  value: settings.danmakuBlockWords,
                  placeholder: '例如：剧透, 广告, 引战',
                  onInput: (e) => { settings.danmakuBlockWords = e.target.value; },
                }),
              ]),
            ]),

            // 卡片3：缓存与存储
            h('div', { class: 'set-card' }, [
              h('div', { class: 'set-card-head' }, [
                h('div', { class: 'set-card-icon' }, ICONS.trash()),
                h('div', null, [
                  h('h3', null, '缓存与存储'),
                  h('p', null, '管理本地追番、观看历史与断点进度记录。'),
                ]),
              ]),
              h('div', { class: 'cache-meter' }, [
                h('div', { class: 'cache-meter-top' }, [
                  h('span', null, '本地数据存储'),
                  h('span', null, `${storageStats.value.kb} KB / 512 KB`),
                ]),
                h('div', { class: 'cache-bar' }, [h('div', { class: 'cache-bar-fill', style: { width: pct + '%' } })]),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '观看历史记录'),
                  h('div', { class: 'set-row-desc' }, `当前已记录 ${historyList.value.length} 部番剧`),
                ]),
                h('button', { class: 'outline-btn', onClick: clearHist }, [ICONS.trash(), '清除']),
              ]),
              h('div', { class: 'set-row' }, [
                h('div', null, [
                  h('div', { class: 'set-row-title' }, '单集续播断点缓存'),
                  h('div', { class: 'set-row-desc' }, `共 ${storageStats.value.epKeys} 条单集时间进度`),
                ]),
                h('button', { class: 'outline-btn', onClick: clearProgress }, [ICONS.trash(), '清除']),
              ]),
            ]),

            // 卡片3.5：Kazumi 自定义规则库
            h('div', { class: 'set-card' }, [
              h('div', { class: 'set-card-head' }, [
                h('div', { class: 'set-card-icon' }, ICONS.catalog()),
                h('div', null, [
                  h('h3', null, 'Kazumi 自定义规则库'),
                  h('p', null, '导入 Kazumi 社区 JSON 规则，配合内置 WebView 嗅探器兜底。'),
                ]),
              ]),
              h('div', { style: { display: 'flex', gap: '8px', marginBottom: '10px' } }, [
                h('input', {
                  class: 'set-text-input',
                  value: ruleRepoUrl.value,
                  placeholder: '输入 Kazumi 规则仓库 index.json 或单规则 .json 链接',
                  onInput: (e) => { ruleRepoUrl.value = e.target.value; },
                }),
                h('button', {
                  class: 'outline-btn',
                  disabled: ruleRepoBusy.value,
                  style: { flexShrink: 0, height: '36px' },
                  onClick: importKazumiRuleRepo,
                }, ruleRepoBusy.value ? '拉取中…' : '订阅拉取'),
              ]),
              h('textarea', {
                class: 'set-textarea',
                rows: 4,
                value: ruleJsonInput.value,
                placeholder: '粘贴 Kazumi JSON 规则（需包含 name、baseURL 等字段）…',
                onInput: (e) => { ruleJsonInput.value = e.target.value; },
              }),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px' } }, [
                h('button', { class: 'primary-btn', style: { height: '32px', fontSize: '12.5px', padding: '0 14px' }, onClick: importKazumiRule }, '导入规则'),
                ruleMsg.value ? h('span', { style: { fontSize: '12px', color: 'var(--fg-sub)' } }, ruleMsg.value) : null,
              ]),
              kazumiRules.value.length
                ? h('div', { class: 'rule-list' }, kazumiRules.value.map((r) => h('div', { key: r.name, class: 'rule-item' }, [
                    h('div', null, [
                      h('b', null, r.name),
                      h('small', null, ` · ${r.baseURL}`),
                    ]),
                    h('button', { class: 'outline-btn', style: { height: '26px', padding: '0 8px', fontSize: '11.5px' }, onClick: () => removeKazumiRule(r.name) }, '删除'),
                  ])))
                : h('div', { class: 'set-row-desc', style: { marginTop: '10px' } }, '暂未导入规则，可在 Kazumi 规则仓库复制 JSON 导入。'),
            ]),

            // 卡片4：关于 NGDM
            h('div', { class: 'set-card' }, [
              h('div', { class: 'set-card-head' }, [
                h('div', { class: 'set-card-icon' }, ICONS.star()),
                h('div', null, [
                  h('h3', null, '关于 NGDM'),
                  h('p', null, '南瓜动漫桌面版 · 引擎与本地运行环境。'),
                ]),
              ]),
              h('div', { class: 'about-brand-row' }, [
                h('div', { class: 'brand-wordmark about-logo-wrap' }, [renderBrandLogo('about-logo')]),
                h('div', { class: 'about-ver' }, [
                  h('small', null, '当前版本'),
                  h('b', null, '1.7.3'),
                ]),
              ]),
              h('div', { class: 'about-kv' }, [
                h('div', null, [h('small', null, 'libmpv 封装'), h('span', null, mpvAvailable.value ? (info.value?.mpvBackend === 'electron-libmpv' ? 'electron-libmpv (开源)' : 'bridge.dll (兼容)') : '未就绪')]),
                h('div', null, [h('small', null, '本地 PHP 片库'), h('span', { style: { color: phpOk.value ? 'var(--ok)' : 'var(--err)' } }, phpOk.value ? '运行正常' : '未就绪')]),
                h('div', null, [h('small', null, 'GPU 硬件'), h('span', null, gpuName)]),
                h('div', null, [h('small', null, '缓存与增强'), h('span', null, `${mpvAvailable.value ? 'Anime4K + RIFE' : 'WebGL2 超分'}${info.value?.proxyCacheStats?.hits ? ' · 预取命中 ' + info.value.proxyCacheStats.hits + ' 片' : ''}${info.value?.adFilterStats?.segmentsRemoved ? ' · 滤广告 ' + info.value.adFilterStats.segmentsRemoved + ' 片' : ''}`)]),
              ]),
            ]),
          ]),
        ]),
      ];
    }

    return () => {
      if (view.value === 'play' && currentVod.value) {
        return h(CinemaPlay, {
          vod: currentVod.value,
          lines: lines.value,
          activeLine: activeLine.value,
          activeEp: activeEp.value,
          src: playUrl.value,
          mpvAvailable: mpvAvailable.value,
          surfaceAvailable: Boolean(info.value?.surface),
          ffmpegInfo: info.value?.ffmpeg || { available: false, encoder: '' },
          autoResume: settings.autoResume,
          autoNext: settings.autoNext,
          computeShader: settings.computeShader,
          danmakuEnabled: settings.danmakuEnabled,
          danmakuOpacity: settings.danmakuOpacity,
          danmakuBlockWords: settings.danmakuBlockWords,
          skipOpSec: settings.skipOpSec,
          extPlayer: settings.extPlayer,
          extPlayerPath: settings.extPlayerPath,
          hevcAutoMpv: settings.hevcAutoMpv,
          followed: isFollowed(currentVod.value.id),
          fallbackRelated: hotList.value.slice(0, 10),
          onBack: backFromPlay,
          onPickEp: pickEpisode,
          onSwitchLine: switchLine,
          onNext: playNextEpisode,
          onOpenVod: (r) => openVod(r, 0, 0),
          onToggleFollow: toggleFollow,
          onProgressSave: (sec) => recordCurrentHistory(sec),
          onGpuReady: (g) => { gpuInfo.value = g; },
          onSearchKw: async (kw) => {
            if (!kw) return;
            backFromPlay();
            filters.orderby = '';
            filters.cat = '2';
            filters.genre = '';
            filters.year = '';
            keyword.value = kw;
            activeWd.value = kw.trim();
            view.value = 'catalog';
            await loadCatalog(1);
            // 若全名在片库搜不到，自动去掉空格/副标题截取主词再搜一次
            if (!catList.value.length) {
              const shortKw = kw.trim().split(/[\s·・:：\-—（(【\[]+/)[0]?.trim() || '';
              if (shortKw && shortKw.length >= 2 && shortKw !== activeWd.value) {
                keyword.value = shortKw;
                activeWd.value = shortKw;
                showAppToast(`片库未搜到“${kw}”，已自动改搜“${shortKw}”`, 2600);
                await loadCatalog(1);
              }
            }
          },
        });
      }

      const isHomeHero = view.value === 'home' && heroSlides.value.length > 0;
      const heroOverlay = isHomeHero && !scrolled.value;
      const heroScrolled = isHomeHero && scrolled.value;
      const navItems = [
        { id: 'home', label: '首页', icon: ICONS.home },
        { id: 'catalog', label: '片库', icon: ICONS.catalog },
        { id: 'schedule', label: '排期表', icon: ICONS.schedule },
        { id: 'rank', label: '排行榜', icon: ICONS.rank },
        { id: 'library', label: '追番', icon: () => ICONS.bookmark(false) },
        { id: 'torrent', label: '种子', icon: ICONS.torrent },
      ];

      let pageContent = null;
      if (view.value === 'home') pageContent = renderHome();
      else if (view.value === 'catalog') pageContent = renderCatalog();
      else if (view.value === 'schedule') pageContent = renderSchedule();
      else if (view.value === 'rank') pageContent = renderRank();
      else if (view.value === 'library') pageContent = renderLibrary();
      else if (view.value === 'torrent') pageContent = renderTorrent();
      else if (view.value === 'settings') pageContent = renderSettings();

      return h('div', { class: ['app-shell', { 'home-hero': isHomeHero, 'hero-overlay': heroOverlay, 'hero-scrolled': heroScrolled }] }, [
        // 左侧 68px 图标导航栏
        h('aside', { class: 'nav-rail' }, [
          h('button', {
            class: 'rail-back',
            title: '返回上一页',
            onClick: () => { if (view.value !== 'home') navTo('home'); },
          }, ICONS.back()),
          h('nav', { class: 'rail-nav' }, navItems.map((n) => h('button', {
            key: n.id,
            class: ['nav-item', { active: view.value === n.id }],
            onClick: () => navTo(n.id),
          }, [n.icon(), h('span', null, n.label)]))),
          h('div', { class: 'rail-spacer' }),
          h('div', { class: 'rail-bottom' }, [
            h('button', {
              class: 'rail-util',
              title: settings.theme === 'dark' ? '切换浅色模式' : '切换深色模式',
              onClick: () => { settings.theme = settings.theme === 'dark' ? 'light' : 'dark'; },
            }, settings.theme === 'dark' ? ICONS.sun() : ICONS.moon()),
            h('button', {
              class: ['rail-util', { active: view.value === 'settings' }],
              title: '设置',
              onClick: () => navTo('settings'),
            }, ICONS.settings()),
          ]),
        ]),

        // 右侧主视口
        h('div', { class: 'main-viewport' }, [
          h('header', { class: ['topbar', { floating: isHomeHero, solid: heroScrolled }] }, [
            h('div', { class: 'brand-wordmark', title: '返回首页', onClick: () => navTo('home') }, [renderBrandLogo('topbar-logo')]),
            h('div', { class: 'topbar-spacer' }),
            h('div', { class: 'search-pill' }, [
              h('input', {
                value: keyword.value,
                placeholder: '搜索你感兴趣的番剧',
                onInput: (e) => { keyword.value = e.target.value; },
                onKeyup: (e) => { if (e.key === 'Enter') doSearch(); },
              }),
              h('button', { title: '搜索', onClick: doSearch }, ICONS.search()),
            ]),
            renderWinBtns(),
          ]),
          h('main', {
            ref: scrollEl,
            class: 'page-scroll',
            onScroll: (e) => {
              const st = e.target.scrollTop;
              scrolled.value = st > 4;
              const shell = e.target.closest?.('.app-shell');
              if (shell) {
                const p = Math.max(0, Math.min(1, st / 56));
                shell.style.setProperty('--hero-p', p.toFixed(3));
              }
              if (view.value === 'home' && settings.heroParallax && heroEl.value) {
                pState.sy = Math.min(st, 440);
                heroEl.value.style.setProperty('--sy', `${pState.sy.toFixed(1)}px`);
              }
            },
          }, pageContent),
        ]),
        appToast.value ? h('div', { class: 'app-toast' }, appToast.value) : null,
      ]);
    };
  },
};

createApp(App).mount('#app');
