// test/php-backend.cjs —— 验证 PhpBackend 类（CGI 模式）
const path = require('node:path');
const { PhpBackend } = require('../electron/php.cjs');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function check(label, ok, detail = '') {
  results.push([label, !!ok, detail]);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? '   ' + detail : ''}`);
}

(async () => {
  console.log('='.repeat(66));
  console.log('PhpBackend · CGI 模式验证');
  console.log('='.repeat(66));

  const php = new PhpBackend({
    root: ROOT,
    phpDir: path.join(ROOT, 'vendor', 'php'),
    siteDir: path.join(ROOT, 'site'),
  });

  console.log('\n[1] 状态');
  const st = php.status();
  check('php-cgi + 南瓜 API 就绪', st.ok, st.ok ? st.cgi : st.reason);
  if (!st.ok) process.exit(1);

  console.log('\n[2] action=ping');
  const t0 = Date.now();
  const ping = await php.request('action=ping');
  const dt1 = Date.now() - t0;
  check('HTTP 200', ping.status === 200, `${dt1}ms`);
  check('Content-Type 是 JSON',
        String(ping.headers['Content-Type'] || ping.headers['content-type']).includes('json'),
        ping.headers['Content-Type'] || '');
  let pj = null;
  try { pj = JSON.parse(ping.body); } catch {}
  check('响应是 JSON', !!pj, pj ? JSON.stringify(pj) : ping.body.slice(0, 120));
  check('不是 PHP 源码', !ping.body.trimStart().startsWith('<?php'));

  console.log('\n[3] action=list');
  const t1 = Date.now();
  const list = await php.request('action=list&limit=5&page=1');
  const dt2 = Date.now() - t1;
  check('HTTP 200', list.status === 200, `${dt2}ms`);
  let lj = null;
  try { lj = JSON.parse(list.body); } catch {}
  check('JSON 可解析', !!lj);
  if (lj) {
    check('ok=true', lj.ok === true, 'ok=' + lj.ok);
    check('有 list 数组', Array.isArray(lj.list), `total=${lj.total} pagecount=${lj.pagecount} 本页=${(lj.list || []).length}`);
    if (lj.list && lj.list[0]) {
      const it = lj.list[0];
      check('条目有名称', !!it.name, it.name);
      check('条目有封面', /^https?:/.test(it.pic || ''), (it.pic || '').slice(0, 60));
      check('条目有 id', !!it.id, 'id=' + it.id);
    }
  } else {
    console.log('    原文:', list.body.slice(0, 400));
  }

  console.log('\n[4] action=detail（取详情）');
  const id = lj?.list?.[0]?.id;
  if (id) {
    const t2 = Date.now();
    const det = await php.request(`action=detail&id=${encodeURIComponent(id)}`);
    const dt3 = Date.now() - t2;
    check('HTTP 200', det.status === 200, `${dt3}ms · id=${id}`);
    let dj = null;
    try { dj = JSON.parse(det.body); } catch {}
    check('详情 JSON', !!dj, dj ? 'keys=' + Object.keys(dj).join(',') : det.body.slice(0, 100));
    if (dj) {
      const v = dj.vod || {};
      check('有 vod 对象', !!dj.vod, 'vid keys=' + Object.keys(v).slice(0, 8).join(','));
      const lines = v.lines;
      check('有播放线路 lines', Array.isArray(lines), Array.isArray(lines) ? `${lines.length} 条` : typeof lines);
      if (Array.isArray(lines) && lines[0]) {
        const l0 = lines[0];
        check('线路有来源名', !!l0.from, l0.from);
        check('线路有剧集数组', Array.isArray(l0.episodes), `${(l0.episodes || []).length} 集`);
        if (l0.episodes?.[0]) {
          check('剧集有 m3u8 直链', /^https?:.*\.m3u8/.test(l0.episodes[0].url || ''),
                (l0.episodes[0].name || '') + ' → ' + (l0.episodes[0].url || '').slice(0, 70));
        }
      }
    }
  } else {
    check('detail 前置 id', false, '没有拿到 id');
  }

  console.log('\n[5] 并发 3 请求');
  const t3 = Date.now();
  const conc = await Promise.all([
    php.request('action=ping'),
    php.request('action=list&limit=3&page=1'),
    php.request('action=cats'),
  ]);
  const dt4 = Date.now() - t3;
  check('3 并发全部 200', conc.every(r => r.status === 200), `${dt4}ms`);
  check('并发结果都是 JSON', conc.every(r => {
    try { JSON.parse(r.body); return true; } catch { return false; }
  }));

  console.log('\n[6] 错误处理');
  const bad = await php.request('action=not_exist_xyz');
  check('未知 action 有响应', bad.status > 0 && bad.body.length > 0, 'status=' + bad.status);
  let bj = null;
  try { bj = JSON.parse(bad.body); } catch {}
  check('未知 action 返回 JSON', !!bj, bj ? JSON.stringify(bj).slice(0, 100) : bad.body.slice(0, 100));

  // ---- 汇总 ----
  const pass = results.filter(x => x[1]).length;
  const fail = results.length - pass;
  console.log('\n' + '='.repeat(66));
  console.log(`结果：${pass} 通过 / ${fail} 失败 / 共 ${results.length}`);
  if (fail) {
    console.log('\n失败项：');
    for (const [l, ok, d] of results.filter(x => !x[1])) console.log(`  ✗ ${l}   ${d}`);
  }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('致命:', e); process.exit(2); });
