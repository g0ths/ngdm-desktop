/* 南瓜动漫 · 全站页脚
 *
 * 站点是打包后的 React 单页应用，无法直接改组件，
 * 这里在 #root 之后统一插入页脚，所有路由共用一份。
 */
(function () {
  if (window.__NGDM_FOOTER__) return;
  window.__NGDM_FOOTER__ = true;

  var css = ''
    + '.ngdm-footer{max-width:1425px;margin:6px auto 0;padding:18px 20px calc(92px + env(safe-area-inset-bottom));'
    + 'text-align:center;font-size:12px;line-height:1.9;color:#9aa0b4;letter-spacing:.2px}'
    + '.ngdm-footer p{margin:0}'
    + '.ngdm-footer .sakura{white-space:nowrap}'
    + '.ngdm-footer a{color:#9aa0b4;text-decoration:none;border-bottom:1px dotted rgba(154,160,180,.55)}'
    + '.ngdm-footer a:hover{color:#ef4470;border-bottom-color:#ef4470}'
    + '.ngdm-footer .copy{margin-top:3px;font-size:11.5px;color:#aab0c0}'
    + '@media (max-width:767px){'
    + '.ngdm-footer{padding-left:16px;padding-right:16px;font-size:11.5px}'
    + '.ngdm-footer .copy{font-size:11px}'
    + '}';

  var st = document.createElement('style');
  st.textContent = css;
  (document.head || document.documentElement).appendChild(st);

  var html = ''
    + '<p>请有条件的漫迷们优先支持正版，本站视频采集于国外互联网，广告水印请无视。'
    + '若相关内容侵犯了您的权益，请附说明联系邮箱，本站将第一时间处理。'
    + '为求保命卖个萌 <span class="sakura">(&lt;\u309D\u03C9\u2022)~☆</span></p>'
    + '<p class="copy">© 2026 www.nanguadm.top　E-Mail：'
    + '<a href="mailto:d0emo@outlook.com">d0emo@outlook.com</a></p>';

  function ensure() {
    if (document.querySelector('.ngdm-footer')) return;
    var root = document.getElementById('root');
    if (!root || !root.parentNode) return;
    var f = document.createElement('footer');
    f.className = 'ngdm-footer';
    f.innerHTML = html;
    if (root.nextSibling) root.parentNode.insertBefore(f, root.nextSibling);
    else root.parentNode.appendChild(f);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensure);
  } else {
    ensure();
  }
})();
