/* ==========================================================================
 * 南瓜动漫 · 右上角简约搜索框增强脚本 (v1.3.8)
 * - 仅在首页/榜单顶部导航栏 header.topbar 注入搜索框（视频播放页不注入）
 * - 联动原站搜索弹窗，支持 / 与 Cmd/Ctrl+K 快捷键，完整保留 yzmplayer
 * ========================================================================== */
(function () {
  if (window.__NGDM_MINIMAL_UI__) return;
  window.__NGDM_MINIMAL_UI__ = true;

  var SEARCH_SVG = '<svg class="ngdm-top-search-ico" viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="11" cy="11" r="7.2"></circle>'
    + '<path d="M20 20l-3.6-3.6"></path>'
    + '</svg>';

  var SEARCH_BTN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="11" cy="11" r="7.2"></circle>'
    + '<path d="M20 20l-3.6-3.6"></path>'
    + '</svg>';

  function findDockSearchBtn() {
    var items = document.querySelectorAll('.dock .dock-item');
    for (var i = 0; i < items.length; i++) {
      var txt = (items[i].textContent || '').trim();
      if (txt === '搜索' || txt.indexOf('搜索') !== -1) {
        return items[i];
      }
    }
    return null;
  }

  function setReactInputValue(input, val) {
    try {
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, val);
    } catch (e) {
      input.value = val;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function triggerSearch(keyword) {
    var kw = String(keyword || '').trim();
    var openModal = function () {
      var dockBtn = findDockSearchBtn();
      if (dockBtn) {
        dockBtn.click();
        return true;
      }
      return false;
    };

    var existingInput = document.querySelector('.gsearch .ginput');
    if (!existingInput) {
      if (!openModal()) return;
    }

    var tries = 0;
    var timer = setInterval(function () {
      var inp = document.querySelector('.gsearch .ginput');
      var form = document.querySelector('.gsearch .gform');
      if (inp) {
        clearInterval(timer);
        if (kw) {
          setReactInputValue(inp, kw);
          setTimeout(function () {
            if (form) {
              var submitBtn = form.querySelector('button[type="submit"], .gbtn');
              if (submitBtn) submitBtn.click();
              else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            }
          }, 30);
        } else {
          inp.focus();
        }
      } else if (++tries > 25) {
        clearInterval(timer);
      }
    }, 40);
  }

  function buildSearchNode() {
    var wrap = document.createElement('div');
    wrap.className = 'ngdm-top-search';
    wrap.innerHTML = ''
      + '<form class="ngdm-top-search-form" autocomplete="off">'
      +   SEARCH_SVG
      +   '<input type="search" class="ngdm-top-search-input" placeholder="搜索番剧…" aria-label="搜索番剧" />'
      +   '<span class="ngdm-top-search-kbd">/</span>'
      +   '<button type="button" class="ngdm-top-search-clear" aria-label="清空">×</button>'
      +   '<button type="submit" class="ngdm-top-search-go">搜索</button>'
      + '</form>'
      + '<button type="button" class="ngdm-top-search-btn" aria-label="搜索番剧">' + SEARCH_BTN_SVG + '</button>';

    var form = wrap.querySelector('.ngdm-top-search-form');
    var input = wrap.querySelector('.ngdm-top-search-input');
    var clearBtn = wrap.querySelector('.ngdm-top-search-clear');
    var mobBtn = wrap.querySelector('.ngdm-top-search-btn');

    input.addEventListener('input', function () {
      form.classList.toggle('has-val', input.value.trim().length > 0);
    });

    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        if (input.value) {
          input.value = '';
          form.classList.remove('has-val');
        } else {
          input.blur();
        }
      }
    });

    clearBtn.addEventListener('click', function () {
      input.value = '';
      form.classList.remove('has-val');
      input.focus();
    });

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var q = input.value.trim();
      triggerSearch(q);
      input.blur();
    });

    mobBtn.addEventListener('click', function () {
      triggerSearch('');
    });

    return wrap;
  }

  var relTimer = null;

  // 详情页「关联番剧」最多显示 2 行，按当前实际列数计算可见数量
  function clampRelated() {
    var grids = document.querySelectorAll('.gs-relrow');
    for (var i = 0; i < grids.length; i++) {
      var g = grids[i];
      var cols = 0;
      try {
        var tpl = window.getComputedStyle(g).gridTemplateColumns || '';
        cols = tpl.split(' ').filter(function (v) { return v && v !== 'none'; }).length;
      } catch (e) {}
      if (cols < 2) continue;
      var max = cols * 2;
      var kids = g.children;
      for (var j = 0; j < kids.length; j++) {
        var want = j < max ? '' : 'none';
        if (kids[j].style.display !== want) kids[j].style.display = want;
      }
    }
  }

  function scheduleClampRelated() {
    if (relTimer) return;
    relTimer = setTimeout(function () {
      relTimer = null;
      clampRelated();
    }, 120);
  }

  function mountAll() {
    var topbar = document.querySelector('header.topbar');
    if (topbar && !topbar.querySelector('.ngdm-top-search')) {
      topbar.appendChild(buildSearchNode());
    }

    var dockBtn = findDockSearchBtn();
    if (dockBtn && !dockBtn.classList.contains('ngdm-dock-search-hidden')) {
      dockBtn.classList.add('ngdm-dock-search-hidden');
    }

    scheduleClampRelated();
  }

  document.addEventListener('keydown', function (ev) {
    var tag = (ev.target && ev.target.tagName || '').toUpperCase();
    var inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (ev.target && ev.target.isContentEditable);
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      var inp = document.querySelector('header.topbar .ngdm-top-search-input');
      if (inp && inp.offsetParent !== null) {
        ev.preventDefault();
        inp.focus();
        inp.select();
      }
      return;
    }
    if (ev.key === '/' && !inInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      var inp2 = document.querySelector('header.topbar .ngdm-top-search-input');
      if (inp2 && inp2.offsetParent !== null) {
        ev.preventDefault();
        inp2.focus();
      }
    }
  });

  window.addEventListener('resize', scheduleClampRelated);

  function startObserver() {
    mountAll();
    var root = document.getElementById('root') || document.body;
    if (!root || typeof MutationObserver === 'undefined') return;
    var mo = new MutationObserver(function () {
      mountAll();
    });
    mo.observe(root, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }
})();
