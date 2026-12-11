<?php
/**
 * 片库（4k01.pianku.online）数据源 + LX-4K 解析链路
 *
 * 为什么单开一个源：
 *   - 它是真 4K HEVC（3840×1632），比洛雪的 1080P 高一档
 *   - 分片是纯 TS，无 PNG 伪装，播放更稳
 *   - 有独立的「国创（B站）」分类（type_id=49），天然只出国漫
 *
 * LX-4K 直链获取是四步链路，全部服务端完成：
 *   ① GET  /vodplay/{vod}-{sid}-{nid}.html  → player_aaaa.url（平台页面）
 *   ② GET  /lxart/entry.php?id&sid&nid      → entry JWT + browser 指纹
 *   ③ POST jx.lxyy.club/entry.php           → authorization JWT
 *   ④ POST jx.lxyy.club/parse.php           → m3u8 直链
 *
 * 三个坑（实测踩过）：
 *   1. authorization 只能用一次，换线路必须重走 ②③
 *   2. entry 和 browser 必须同一次 ② 拿到，拼凑会 403
 *   3. public.php 免授权接口拿不到 LX-4K
 */

declare(strict_types=1);

const PK_BASE = 'https://4k01.pianku.online';
const PK_JX   = 'https://jx.lxyy.club';
/** 国创（B站）= 国产动漫 */
const PK_GUOMAN_TYPE = '49';
/**
 * 境外不可达的线路名单。
 *
 * apd-vlive.apdcdn.tc.qq.com 配了 GeoIP：仅中国大陆可访问，
 * 境外（含香港服务器）一律 418 + "Return Directly"（CDN 策略表直返）。
 * 这类线路拿到 URL 也没用，必须换掉。
 */
const PK_BLOCKED_HOSTS = ['apd-vlive.apdcdn.tc.qq.com', 'apd-vlive'];

/** 线路是否境外可达（按 host 判断，比按名字可靠） */
function pk_line_reachable(string $url): bool {
    $host = parse_url($url, PHP_URL_HOST) ?: '';
    if ($host === '') return false;
    foreach (PK_BLOCKED_HOSTS as $bad) {
        if (stripos($host, $bad) !== false) return false;
    }
    return true;
}
/** 缓存文件（站点根目录） */
function pk_cache_dir(): string { return dirname(__DIR__); }

function pk_headers(string $referer = ''): array {
    $h = [
        'User-Agent: ' . USER_AGENT,
        'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language: zh-CN,zh;q=0.9',
    ];
    if ($referer !== '') $h[] = 'Referer: ' . $referer;
    return $h;
}

function pk_get(string $url, string $referer = '', int $timeout = 20): ?string {
    $r = http_get($url, pk_headers($referer), $timeout);
    if (!$r || (int)($r['code'] ?? 0) !== 200) return null;
    return (string)$r['body'];
}

/** JSON POST（jx 的两个接口要 JSON body） */
function pk_post_json(string $url, array $data, string $referer = '', int $timeout = 30): ?array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => json_encode($data),
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_ENCODING       => '',
        CURLOPT_USERAGENT      => USER_AGENT,
        CURLOPT_HTTPHEADER     => [
            'Content-Type: application/json',
            'Accept: application/json, text/plain, */*',
            'Origin: ' . PK_JX,
            'Referer: ' . ($referer !== '' ? $referer : PK_BASE . '/'),
        ],
    ]);
    $b = curl_exec($ch);
    if (PHP_VERSION_ID < 80000) curl_close($ch);
    if (!$b) return null;
    $j = json_decode((string)$b, true);
    return is_array($j) ? $j : null;
}

/** 列表：国创（B站）分类，按页取 */
function pk_list(int $page, int $limit, string $wd = ''): array {
    if ($wd !== '') return pk_search($page, $limit, $wd);

    $url = PK_BASE . '/vodtype/' . PK_GUOMAN_TYPE . ($page > 1 ? '-' . $page : '') . '.html';
    $html = pk_get($url);
    if ($html === null) return ['ok' => false, 'error' => '片库不可达'];

    $items = pk_parse_list($html);

    // 探测总页数
    $pageCount = 1;
    if (preg_match_all('/' . PK_GUOMAN_TYPE . '-(\d+)\.html/', $html, $m)) {
        $pageCount = max(1, max(array_map('intval', $m[1])));
    }
    // 源站末页常给个超大数（如 404），用实际条目数校正
    if ($pageCount > 200) $pageCount = 200;

    return [
        'ok'        => true,
        'page'      => $page,
        'pagecount' => $pageCount,
        'total'     => $pageCount * 30,
        'pageSize'  => count($items) ?: 1,
        'list'      => $items,
        'src'       => 'pk',
    ];
}

/** 解析列表页的 vod-grid */
function pk_parse_list(string $html): array {
    $out = [];
    if (!preg_match_all(
        '#<a\s+href="/voddetail/(\d+)\.html"\s+title="([^"]*)"[^>]*>([\s\S]*?)</a>#',
        $html,
        $matches,
        PREG_SET_ORDER
    )) return [];

    foreach ($matches as $m) {
        $id    = $m[1];
        $name  = html_entity_decode(trim($m[2]), ENT_QUOTES, 'UTF-8');
        $inner = $m[3];

        $pic = '';
        if (preg_match('#<img[^>]+src="([^"]+)"#', $inner, $pm)) {
            $pic = html_entity_decode($pm[1], ENT_QUOTES, 'UTF-8');
        }
        $remarks = '';
        if (preg_match('#<span class="remarks">([^<]*)</span>#', $inner, $rm)) {
            $remarks = trim($rm[1]);
        }
        $subtitle = '';
        $year = '';
        $area = '';
        if (preg_match('#<p class="subtitle">([^<]*)</p>#', $inner, $sm)) {
            $subtitle = trim($sm[1]);
            $parts = array_map('trim', explode('/', $subtitle));
            $year = $parts[0] ?? '';
            $area = $parts[1] ?? '';
        }

        $out[] = [
            'id'       => $id,
            'name'     => $name,
            'sub'      => '',
            'pic'      => $pic,
            'slide'    => '',
            'remarks'  => $remarks,
            'year'     => $year,
            'area'     => $area,
            'typeName' => '国创',
            'score'    => '',
            'lang'     => '',
            'blurb'    => '',
            'director' => '',
            'writer'   => '',
            'version'  => '',
            'state'    => '',
            'weekday'  => '',
            'pubdate'  => '',
            'hits'     => '',
            'src'      => 'pk',
        ];
    }

    return $out;
}

/** 搜索 */
function pk_search(int $page, int $limit, string $wd): array {
    $url = PK_BASE . '/vodsearch/' . rawurlencode($wd) . '----------' . ($page > 1 ? $page : '1') . '---.html';
    $html = pk_get($url);
    if ($html === null) return ['ok' => false, 'error' => '片库搜索不可达'];

    $items = pk_parse_list($html);
    return [
        'ok'        => true,
        'page'      => $page,
        'pagecount' => 1,
        'total'     => count($items),
        'pageSize'  => count($items) ?: 1,
        'list'      => $items,
        'src'       => 'pk',
    ];
}


/** 详情页：拿片名/封面/简介/年份/主演 + 播放页列表 */
function pk_detail(string $id): ?array {
    $html = pk_get(PK_BASE . '/voddetail/' . rawurlencode($id) . '.html');
    if ($html === null) return null;

    $out = [
        'id'       => $id,
        'name'     => '',
        'sub'      => '',
        'pic'      => '',
        'slide'    => '',
        'remarks'  => '',
        'year'     => '',
        'area'     => '',
        'typeName' => '国创',
        'score'    => '',
        'lang'     => '',
        'blurb'    => '',
        'director' => '',
        'writer'   => '',
        'version'  => '',
        'state'    => '',
        'weekday'  => '',
        'pubdate'  => '',
        'hits'     => '',
        'src'      => 'pk',
    ];

    // 片名 + 更新备注
    if (preg_match('#<h1 class="detail-title">([^<]*)<span class="detail-remarks">([^<]*)</span>#', $html, $m)) {
        $out['name']    = html_entity_decode(trim($m[1]), ENT_QUOTES, 'UTF-8');
        $out['remarks'] = trim($m[2]);
    } elseif (preg_match('#<h1 class="detail-title">([^<]*)</h1>#', $html, $m)) {
        $out['name'] = html_entity_decode(trim($m[1]), ENT_QUOTES, 'UTF-8');
    } elseif (preg_match('#<title>([^<]*?)详情介绍#', $html, $m)) {
        $out['name'] = trim($m[1]);
    }

    // 封面
    if (preg_match('#<img[^>]+src="(https?://[^"]+)"[^>]*>#', $html, $m)) {
        $out['pic'] = html_entity_decode($m[1], ENT_QUOTES, 'UTF-8');
    }

    // 元信息
    if (preg_match('#地区：([^<]*)<#', $html, $m)) $out['area'] = trim($m[1]);
    if (preg_match('#年份：(\d{4})#', $html, $m))    $out['year'] = $m[1];
    if (preg_match('#语言：([^<]*)<#', $html, $m))   $out['lang'] = trim($m[1]);
    if (preg_match('#导演：([^<]*)</span>#', $html, $m)) {
        $d = trim($m[1]);
        if ($d !== '未录入') $out['director'] = $d;
    }
    if (preg_match('#主演：([^<]*)</span>#', $html, $m)) {
        $out['writer'] = trim($m[1]);   // 借用 writer 放主演
    }

    // 简介
    if (preg_match('#<div class="detail-desc">[\s\S]*?<p>([\s\S]*?)</p>#', $html, $m)) {
        $out['content'] = trim(strip_tags($m[1]));
    } else {
        $out['content'] = '';
    }
    $out['blurb'] = '';

    /**
     * 播放页列表 → 转成 lines。
     *
     * 每条 sid（平台来源）按「该平台实际支持的接口」拆线路。
     * 实测（吞噬星空）：
     *   sid=1 腾讯 → LX-4K / ZX-1080 / LX1-1080 / QG-1080 / LX2-1080 （json，直出 m3u8）
     *   sid=2 优酷 → 只有 LX去广告 / QL-1080 / 937 / TX / WM（都是 web 壳）
     *   sid=3 B站  → 同优酷
     *
     * 所以 ZX-1080 / LX1-1080 这两条只挂在腾讯上，
     * 其它平台用服务端默认（那条 LX去广告），不硬套。
     *
     * url 格式："172-1-1|zx" / "172-1-1|lx1" / "172-2-1"（无后缀=默认）
     */
    $lines = [];
    if (preg_match_all('#href="/vodplay/' . preg_quote($id, '#') . '-(\d+)-(\d+)\.html"#', $html, $mm, PREG_SET_ORDER)) {
        $bySid = [];
        foreach ($mm as $x) {
            $sid = (int)$x[1];
            $nid = (int)$x[2];
            $bySid[$sid][$nid] = true;
        }
        // sid 1=腾讯 2=优酷 3=B站 4=奇异（片库自己的编号，不代表真实平台）
        $sidName = [1 => '腾讯', 2 => '优酷', 3 => 'B站', 4 => '奇异'];
        // 播放页地址前缀：{base}-{sid}-{nid}.html
        $playUrlBase = PK_BASE . '/vodplay/' . $id;

        /**
         * 探测每个 sid 的**真实平台来源**。
         *
         * 关键教训：sid 是片库自己的编号，不代表平台。
         *   雪王来了   sid=1 → bilibili   （不是腾讯！）
         *   奶龙      sid=1 → bilibili   sid=2 → qiyi
         *   我是不白吃  sid=1 → bilibili   sid=3 → qq
         *
         * 真实平台在播放页的 player_aaaa.from 里。
         * 只有 from=qq 的才能用 ZX/LX1 那套专线接口，
         * 其它平台要走通用解析器（lxparse）。
         */
        $platOf = [];
        foreach (array_keys($bySid) as $sid) {
            $firstNid = min(array_keys($bySid[$sid]));
            $ph = pk_get($playUrlBase . '-' . $sid . '-' . $firstNid . '.html');
            $from = '';
            if ($ph !== null && preg_match('#player_aaaa\s*=\s*(\{[\s\S]*?\})</script>#', $ph, $pm)) {
                $pj = json_decode($pm[1], true);
                if (is_array($pj)) $from = (string)($pj['from'] ?? '');
            }
            $platOf[$sid] = $from;
        }

        /** from → 中文名 */
        $fromName = [
            'qq' => '腾讯', 'bilibili' => 'B站', 'youku' => '优酷',
            'qiyi' => '爱奇艺', 'mgtv' => '芒果', 'sohu' => '搜狐',
            'letv' => '乐视', 'pptv' => 'PPTV', '1905' => '1905',
        ];

        /**
         * 线路生成规则（国漫专用优化）
         *
         * 【实测事实】
         *
         * 片库的「国创（B站）」分类里，真实平台分布是：
         *   bilibili 147/147 部都有（这是 B站国创区，正常）
         *   爱奇艺 9 部、芒果 3 部、腾讯 2 部、优酷 1 部（作为附加源）
         *
         * 【解析能力】
         *
         *   bilibili  ✓  2~5 秒出 mp4/mpd
         *   qq        ✓  0.3~3 秒出 HLS
         *   youku     ?  未实测，保留
         *   mgtv      ✗  web 壳，8 秒后失败
         *   qiyi      ✗  web 壳，17 秒后失败
         *
         * 【生成策略】
         *
         *   1. 只给「能解析」的平台生成按钮（查 lxp_platform_usable）
         *   2. B站排第一（覆盖 100% 的片子，且最快）
         *   3. 其它能解析的平台跟在后面作备份
         *   4. 不能解析的平台不生成按钮 —— 免得用户点了干等
         *
         * 【url 格式】
         *
         *   "118784-1-1|page"              非腾讯 → 后端取页面后走 lxparse
         *   "113-1-1|lx1"                  腾讯专线
         *   "https://www.bilibili.com/..." 已探到的页面地址
         */
        ksort($bySid);

        // 先按平台能力排序 sid：能解析的在前，B站优先
        $rankOf = function (string $from): int {
            $st = lxp_platform($from)['status'];
            $base = $from === 'bilibili' ? 0 : ($from === 'qq' ? 1 : 2);
            if ($st === 'ok')   return $base;
            if ($st === 'slow') return 10 + $base;
            return 100;   // none → 最后（会被过滤掉）
        };

        $sidOrder = array_keys($bySid);
        usort($sidOrder, function ($a, $b) use ($platOf, $rankOf) {
            return $rankOf($platOf[$a] ?? '') <=> $rankOf($platOf[$b] ?? '');
        });

        foreach ($sidOrder as $sid) {
            $nids = $bySid[$sid];
            ksort($nids);
            $from = $platOf[$sid] ?? '';

            // 不能解析的平台 → 不生成按钮
            if (!lxp_platform_usable($from)) continue;

            $platInfo = lxp_platform($from);
            $plat = $platInfo['label'] !== '' ? $platInfo['label'] : ($fromName[$from] ?? ('线路' . $sid));
            $slow = $platInfo['status'] === 'slow';

            if ($from === 'qq') {
                // 腾讯：两条专线，LX1 快且稳放第一
                foreach ([['key' => 'lx1', 'name' => 'LX1-1080'], ['key' => 'zx', 'name' => 'ZX-1080']] as $v) {
                    $eps = [];
                    foreach (array_keys($nids) as $nid) {
                        $eps[] = [
                            'name' => '第' . $nid . '集',
                            'url'  => $id . '-' . $sid . '-' . $nid . '|' . $v['key'],
                        ];
                    }
                    $lines[] = ['from' => '南瓜源1', 'episodes' => $eps];
                }
                continue;
            }

            /**
             * 非腾讯：每集的 url 要单独取播放页。
             *
             * 一集一集取太慢（147 部 × 几百集），所以：
             *   - 前 3 集探出真实地址（大概率可复用到整季）
             *   - 其余存 |page 规格，点播时后端再取
             */
            $eps = [];
            $probed = 0;
            $template = '';   // 从第一集推出来的 URL 模板
            foreach (array_keys($nids) as $nid) {
                $pageUrl = '';
                if ($probed < 3) {
                    $ph = pk_get($playUrlBase . '-' . $sid . '-' . $nid . '.html');
                    if ($ph !== null && preg_match('#player_aaaa\s*=\s*(\{[\s\S]*?\})</script>#', $ph, $pm2)) {
                        $pj2 = json_decode($pm2[1], true);
                        if (is_array($pj2)) $pageUrl = (string)($pj2['url'] ?? '');
                    }
                    if ($nid === min(array_keys($nids)) && $pageUrl !== '') {
                        $template = $pageUrl;
                    }
                    $probed++;
                }
                $eps[] = [
                    'name' => '第' . $nid . '集',
                    'url'  => $pageUrl !== '' ? $pageUrl : ($id . '-' . $sid . '-' . $nid . '|page'),
                ];
            }

            $label = $plat . ($slow ? ' · 解析(慢)' : ' · 解析');
            $lines[] = ['from' => '南瓜源1', 'episodes' => $eps];
        }
    }
    $out['lines'] = $lines;
    $out['related'] = [];
    $out['needResolve'] = true;

    return $out;
}

/**
 * 走完整 LX 链路拿直链。
 *
 * 【线路选择策略 — 关键】
 *
 * 实测九条线路 × 出口矩阵（2026-12 验证）：
 *
 *   线路       host                          境外(港/日/台/新)  大陆
 *   LX-4K     apd-vlive.apdcdn.tc.qq.com     418              200
 *   ZX-1080   omts.tc.qq.com                 200              200
 *   LX1-1080  mdn.alipayobjects + ruyijx     200              200
 *   QG-1080   myqcloud cos                   200              200
 *
 * apd-vlive 配了 GeoIP 规则：仅限中国大陆。
 * 418 + Lego Server + Return Directly = CDN 策略表直返，不是反爬。
 * 同一台香港服务器拉 apd-vlive 是 418、拉 omts 是 200，证明不是 IP 级封锁。
 *
 * 所以默认用 ZX-1080（omts 域名，全球可达，h264 1920×1080 1253kbps）。
 * LX-4K 保留为偏好项：如果将来挂大陆中继，把它提到第一位即可。
 *
 * @param string $spec  "vod-sid-nid"
 * @param string $iface 指定线路 id（空则用偏好顺序挑）
 * @return array|null ['url'=>..., 'interface'=>..., 'interfaces'=>[...]]
 */
function pk_lx_resolve(string $spec, string $iface = ''): ?array {
    /**
     * spec 可能是：
     *   "172-1-1"        默认（后端自动挑线路）
     *   "172-1-1|zx"     强制 ZX-1080
     *   "172-1-1|lx1"    强制 LX1-1080
     *   "118784-1-1|page" 非腾讯 → 只取播放页真实 URL 返回（前端再调 lxparse）
     */
    $variant = '';
    if (strpos($spec, '|') !== false) {
        [$spec, $variant] = explode('|', $spec, 2);
    }

    $parts = explode('-', $spec);
    if (count($parts) < 3) return null;
    [$vod, $sid, $nid] = $parts;

    $playUrl = PK_BASE . '/vodplay/' . (int)$vod . '-' . (int)$sid . '-' . (int)$nid . '.html';

    /**
     * |page：不解析，只把播放页里的 player_aaaa.url 交出去。
     *
     * 适用场景：片库的非腾讯源（B站/爱奇艺/芒果）。
     * 这些平台的直链只能靠通用解析器拿，LX 的专线接口对它们无效。
     */
    if ($variant === 'page') {
        $html = pk_get($playUrl);
        if ($html === null) return null;
        if (!preg_match('#player_aaaa\s*=\s*(\{[\s\S]*?\})</script>#', $html, $m)) return null;
        $pj = json_decode($m[1], true);
        if (!is_array($pj)) return null;

        $pageUrl = (string)($pj['url'] ?? '');
        if ($pageUrl === '' || !preg_match('#^https?://#i', $pageUrl)) return null;

        return [
            'url'        => $pageUrl,          // 注意：这是平台页面，不是媒体流
            'format'     => 'page',
            'interface'  => '',
            'interfaces' => [],
        ];
    }

    // ① 影片页 → 先访问一次（拿 cookie/Referer 上下文）
    pk_get($playUrl);

    /**
     * ②③④ 抽成闭包，因为 authorization 是一次性的：
     * 换一次线路就得重走一遍 ②③。
     */
    $handshake = function () use ($vod, $sid, $nid, $playUrl): ?array {
        // ② entry 令牌 + browser 指纹（必须同一次拿到）
        $entryUrl = PK_BASE . '/lxart/entry.php?id=' . (int)$vod . '&sid=' . (int)$sid . '&nid=' . (int)$nid;
        $bindHtml = pk_get($entryUrl, $playUrl);
        if ($bindHtml === null) return null;

        $browser = '';
        $entry   = '';
        if (preg_match('#id="lx-binding-data"[^>]*>([\s\S]*?)</script>#', $bindHtml, $m)) {
            $bj = json_decode(trim($m[1]), true);
            if (is_array($bj)) {
                $browser = (string)($bj['browser'] ?? '');
                $target  = (string)($bj['target'] ?? '');
                if (preg_match('#[?&]entry=([^&]+)#', $target, $em)) {
                    $entry = urldecode($em[1]);
                }
            }
        }
        if ($browser === '' || $entry === '') return null;

        // ③ 换 authorization（一次性）
        $auth = pk_post_json(PK_JX . '/entry.php', [
            'entry'   => $entry,
            'page'    => '',
            'browser' => $browser,
        ], $playUrl, 25);
        if (!$auth || empty($auth['authorization'])) return null;

        return ['authorization' => (string)$auth['authorization'], 'browser' => $browser];
    };

    // 第一次握手：顺便拿到 interfaces 列表
    $hs = $handshake();
    if (!$hs) return null;

    $probe = pk_post_json(PK_JX . '/parse.php', [
        'authorization' => $hs['authorization'],
        'browser'       => $hs['browser'],
        'recovery'      => '',
        'interface'     => '',        // 空 = 用服务端默认
        'excluded'      => [],
    ], $playUrl, 35);

    $interfaces = is_array($probe) ? ($probe['interfaces'] ?? []) : [];

    /**
     * variant 后缀 → 线路名。
     *
     * 前端把线路拆成「平台 · ZX-1080」和「平台 · LX1-1080」两条，
     * 点哪条就把对应的 key 带在 url 后面。
     * 这两条都是 hls，境内境外都通，互为备份。
     */
    if ($variant !== '') {
        $wantName = [
            'zx'  => 'ZX-1080',
            'lx1' => 'LX1-1080',
        ][$variant] ?? '';

        if ($wantName !== '') {
            $wantId = '';
            foreach ($interfaces as $it) {
                if ((string)($it['name'] ?? '') === $wantName) {
                    $wantId = (string)($it['id'] ?? '');
                    break;
                }
            }

            if ($wantId !== '') {
                /**
                 * authorization 一次性，换线路要重新握手。
                 * 源站偶尔会「敷衍」返回别的线路，所以校验返回的 id。
                 *
                 * 但重试代价很高：每次握手 = ①影片页 + ②entry + ③auth，
                 * 源站慢的时候一轮就要 20 秒。所以只试 2 次，
                 * 且 parse 超时收紧到 20 秒，避免用户等太久。
                 */
                for ($try = 0; $try < 2; $try++) {
                    $hsV = $handshake();
                    if (!$hsV) continue;
                    $rv = pk_post_json(PK_JX . '/parse.php', [
                        'authorization' => $hsV['authorization'],
                        'browser'       => $hsV['browser'],
                        'recovery'      => '',
                        'interface'     => $wantId,
                        'excluded'      => [],
                    ], $playUrl, 20);

                    if (!$rv || empty($rv['url'])) continue;
                    $got = (string)($rv['interface_id'] ?? '');
                    if ($got === $wantId) {
                        return [
                            'url'        => (string)$rv['url'],
                            'format'     => (string)($rv['format'] ?? 'hls'),
                            'interface'  => $got,
                            'interfaces' => $interfaces,
                        ];
                    }
                }
            }

            /**
             * 用户明确要了某条线路，但拿不到 → 直接返回 null。
             *
             * 不能静默回退到默认线路：默认线路可能是 qlplayer（web iframe 壳），
             * 前端拿到那种地址根本播不了，用户看到的就是一直转圈。
             * 返回 null 前端会提示「换一集试试」，至少是明确的。
             */
            return null;
        }
    }

    // 指定了线路 id 就直接按 id 找
    if ($iface !== '') {
        $hs2 = $handshake();
        if (!$hs2) return null;
        $r = pk_post_json(PK_JX . '/parse.php', [
            'authorization' => $hs2['authorization'],
            'browser'       => $hs2['browser'],
            'recovery'      => '',
            'interface'     => $iface,
            'excluded'      => [],
        ], $playUrl, 35);
        if (!$r || empty($r['url'])) return null;
        return [
            'url' => (string)$r['url'], 'format' => (string)($r['format'] ?? 'hls'),
            'interface' => (string)($r['interface_id'] ?? ''), 'interfaces' => $interfaces,
        ];
    }

    /**
     * 挑线路。
     *
     * 判定分两层：
     *   ① host 是否境外可达（apd-vlive 是 GeoIP 封锁，境外永久 418）
     *   ② 是不是首选线路（ZX-1080）
     *
     * 为什么必须显式要 ZX-1080：
     *   服务端默认返回不固定 —— 实测同一部片连续 5 次，
     *   3 次给 aibox-hls.php（ZX-1080），2 次给 qilin-free-hls.php（LX1-1080）。
     *   两者 host 都是 jx.lxyy.club，可达性检查区分不了，
     *   但 LX1-1080 的分片质量和稳定性不如 ZX-1080。所以要主动锁定。
     */
    $defaultUrl = is_array($probe) ? (string)($probe['url'] ?? '') : '';
    $defaultId  = is_array($probe) ? (string)($probe['interface_id'] ?? '') : '';

    // 线路名映射
    $nameOf = [];
    foreach ($interfaces as $it) {
        $nameOf[(string)($it['id'] ?? '')] = (string)($it['name'] ?? '');
    }
    $defaultName = $nameOf[$defaultId] ?? '';

    // 首选 ZX-1080：默认给的就是它，直接用
    if ($defaultUrl !== '' && $defaultName === 'ZX-1080' && pk_line_reachable($defaultUrl)) {
        return [
            'url' => $defaultUrl, 'format' => (string)($probe['format'] ?? 'hls'),
            'interface' => $defaultId, 'interfaces' => $interfaces,
        ];
    }

    /**
     * 默认不是 ZX-1080 → 主动要 ZX-1080。
     *
     * 实测源站会「敷衍」：明明指定了 ZX-1080 的 id，
     * 有时返回的 interface_id 却是 LX1-1080（f731830786c6eb）。
     * 所以必须校验返回的 interface_id，不对就重试几次。
     */
    $zxId = '';
    foreach ($interfaces as $it) {
        if ((string)($it['name'] ?? '') === 'ZX-1080') { $zxId = (string)($it['id'] ?? ''); break; }
    }

    if ($zxId !== '') {
        // 最多试 3 次，每次重新握手
        for ($try = 0; $try < 3; $try++) {
            $hsZ = $handshake();
            if (!$hsZ) continue;
            $rz = pk_post_json(PK_JX . '/parse.php', [
                'authorization' => $hsZ['authorization'],
                'browser'       => $hsZ['browser'],
                'recovery'      => '',
                'interface'     => $zxId,
                'excluded'      => [],
            ], $playUrl, 35);

            if (!$rz || empty($rz['url'])) continue;
            $gotId = (string)($rz['interface_id'] ?? '');
            // 必须真的是 ZX-1080
            if ($gotId === $zxId && pk_line_reachable((string)$rz['url'])) {
                return [
                    'url' => (string)$rz['url'], 'format' => (string)($rz['format'] ?? 'hls'),
                    'interface' => $gotId, 'interfaces' => $interfaces,
                ];
            }
        }
    }

    // ZX-1080 不可用 → 默认线路如果境外可达就用默认
    if ($defaultUrl !== '' && pk_line_reachable($defaultUrl)) {
        return [
            'url' => $defaultUrl, 'format' => (string)($probe['format'] ?? 'hls'),
            'interface' => $defaultId, 'interfaces' => $interfaces,
        ];
    }

    /**
     * 都不行 → 逐个试其它 json 线路（排除 QG-1080，它是 mp4 整文件）。
     */
    $skipNames = ['QG-1080'];
    foreach ($interfaces as $it) {
        $nm = (string)($it['name'] ?? '');
        $id = (string)($it['id'] ?? '');
        $ty = (string)($it['type'] ?? '');
        if ($id === '' || $id === $defaultId || $id === $zxId) continue;
        if ($ty !== 'json' && $ty !== 'hls') continue;
        if (in_array($nm, $skipNames, true)) continue;

        $hsN = $handshake();
        if (!$hsN) continue;
        $rn = pk_post_json(PK_JX . '/parse.php', [
            'authorization' => $hsN['authorization'],
            'browser'       => $hsN['browser'],
            'recovery'      => '',
            'interface'     => $id,
            'excluded'      => [],
        ], $playUrl, 35);

        if (!$rn || empty($rn['url'])) continue;
        $tryUrl = (string)$rn['url'];
        if (!pk_line_reachable($tryUrl)) continue;

        return [
            'url' => $tryUrl, 'format' => (string)($rn['format'] ?? 'hls'),
            'interface' => (string)($rn['interface_id'] ?? ''), 'interfaces' => $interfaces,
        ];
    }

    return null;
}
