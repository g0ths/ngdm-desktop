<?php
/**
 * 通用视频解析器（搬运自 MarcoMovie 的 ExternalParserResolver 思路）
 *
 * 【为什么需要这个】
 *
 * 片库的国创分类里 147 部有 145 部是 B站源（from=bilibili），
 * LX 的专线接口（ZX/LX1/LX-4K）只解析 from=qq 的腾讯源，
 * 对 B站/爱奇艺/芒果全部返回 web 壳或付费墙（402 Payment required）。
 *
 * 但 jx.lxyy.club 有个**公开接口**，用 browser 占位值就能换到真实地址：
 *
 *   POST /public.php
 *   {"url": "<平台页面>", "code": "bilibili", "browser": "0"*32,
 *    "interface": "<接口id>", "excluded": []}
 *   → {"url": "...", "format": "native|web|hls", "interfaces": [...]}
 *
 * 实测对 B站/爱奇艺/芒果/腾讯都通，且不需要 entry.php 那套令牌链。
 *
 * 【设计】
 *
 *   lxp_resolve($pageUrl)  →  ['url'=>..., 'format'=>..., 'lines'=>[...]]
 *
 * 流程：
 *   ① POST /metadata.php  （可选，建立平台识别）
 *   ② POST /public.php    （拿默认地址 + 接口列表）
 *   ③ 按优先级逐个接口试，用 MarcoMovie 的校验规则过滤假结果
 *
 * 【校验规则来源】
 *   MarcoMovie 的 ExternalParserResolver.parseJsonParserResponse：
 *     - 拒绝 HTML 页面地址（.html/.php/.jsp/.asp）
 *     - 拒绝 VIP 站点地址（原样退回）
 *     - 拒绝 HTTP 错误码
 *     - 只接受真正能播的协议（m3u8/mp4/mpd/flv）
 */

declare(strict_types=1);

const LXP_JX = 'https://jx.lxyy.club';

/** 平台域名 → code 映射 */
const LXP_CODE_MAP = [
    'bilibili.com' => 'bilibili',
    'b23.tv'       => 'bilibili',
    'v.qq.com'     => 'qq',
    'qq.com'       => 'qq',
    'iqiyi.com'    => 'qiyi',
    'youku.com'    => 'youku',
    'mgtv.com'     => 'mgtv',
    'le.com'       => 'letv',
    'sohu.com'     => 'sohu',
    'pptv.com'     => 'pptv',
    '1905.com'     => '1905',
    'ixigua.com'   => 'ixigua',
];

/** HTML 页面后缀（解析器原样退回网页时用这个识别） */
const LXP_HTML_EXT = ['html', 'htm', 'shtml', 'php', 'jsp', 'asp', 'aspx'];

/** 真媒体后缀 */
const LXP_MEDIA_EXT = ['m3u8', 'mp4', 'mpd', 'flv', 'm4v', 'webm', 'mkv', 'm4a', 'mp3', 'aac'];

/**
 * 从页面 URL 推断平台 code。
 */
function lxp_detect_code(string $url): string {
    $host = strtolower((string)parse_url($url, PHP_URL_HOST));
    if ($host === '') return '';

    // 精确匹配优先
    foreach (LXP_CODE_MAP as $domain => $code) {
        if ($host === $domain) return $code;
    }
    // 后缀匹配（www.bilibili.com → bilibili.com）
    foreach (LXP_CODE_MAP as $domain => $code) {
        if (substr($host, -strlen('.' . $domain)) === '.' . $domain) return $code;
    }
    return '';
}

/**
 * 判断 URL 是不是「网页」而不是「媒体流」。
 *
 * 对应 MarcoMovie 的 looksLikeHtmlPageUrl。
 * 解析器失败时经常把原地址退回来，或者返回一个播放器页面 —— 那些都播不了。
 */
function lxp_is_html_page(string $url): bool {
    $path = strtolower((string)parse_url($url, PHP_URL_PATH));
    if ($path === '') return false;
    $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));
    if ($ext === '') return false;
    return in_array($ext, LXP_HTML_EXT, true);
}

/**
 * 判断 URL 是不是可播放的媒体地址。
 *
 * 对应 MarcoMovie 的 Cms.isMedia + MEDIA_EXT_PATTERN。
 * 注意：允许 query 后缀（.mpd?token=xxx），不能只判结尾。
 */
function lxp_is_media(string $url): bool {
    if ($url === '') return false;
    if (!preg_match('#^https?://#i', $url)) return false;

    $path = strtolower((string)parse_url($url, PHP_URL_PATH));
    if ($path === '') {
        // 没有路径但有 query 的（比如 /hls.php?ticket=）交给调用方判断
        return false;
    }
    $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));
    return in_array($ext, LXP_MEDIA_EXT, true);
}

/**
 * 校验解析结果是否可信。
 *
 * 对应 MarcoMovie 的 parseJsonParserResponse 全套判定。
 *
 * @param string $url      解析器返回的地址
 * @param string $origUrl  原始页面地址
 * @param string $format   解析器自报的格式
 * @return array{ok:bool, url:string, reason:string}
 */
function lxp_validate(string $url, string $origUrl, string $format = ''): array {
    $url = trim($url);
    if ($url === '') {
        return ['ok' => false, 'url' => '', 'reason' => '解析器没返回地址'];
    }

    // 协议相对地址补全
    if (strpos($url, '//') === 0) {
        $url = 'https:' . $url;
    }
    if (!preg_match('#^https?://#i', $url)) {
        return ['ok' => false, 'url' => '', 'reason' => '地址协议不支持'];
    }

    // ① 原样退回原页面
    if (strcasecmp($url, $origUrl) === 0) {
        return ['ok' => false, 'url' => '', 'reason' => '解析器原样退回网页地址'];
    }

    /**
     * ② 先认「动态 m3u8」—— 必须在 HTML 判定之前。
     *
     * aibox-hls.php?ticket=xxx 是现生成的 m3u8 清单，
     * 但扩展名是 .php。如果先跑 lxp_is_html_page，
     * 它会被当成网页丢掉，用户看到「暂无可用线路」。
     *
     * 实测受影响：《掌门低调点动态漫第三季》等，
     * ZX-1080 明明返回了 aibox-hls.php 却被误杀。
     */
    $isHlsPhp = (bool)preg_match('#/(aibox-hls|qilin-free-hls|[a-z0-9_-]*hls)\.php#i', $url);
    $isDash = (bool)preg_match('#\.mpd([?\#]|$)#i', $url);

    if ($isHlsPhp || $isDash) {
        return ['ok' => true, 'url' => $url, 'reason' => ''];
    }

    // ③ 退回的是别的网页
    if (lxp_is_html_page($url)) {
        return ['ok' => false, 'url' => '', 'reason' => '解析器返回网页而非媒体流'];
    }

    // ④ 格式判定
    $isMedia = lxp_is_media($url);

    if (!$isMedia) {
        // 解析器给了个既不是媒体也不是 hls.php 的地址
        if ($format === 'native' || $format === 'hls') {
            // 自报 native/hls 但地址不像 → 可疑，仍放行让探测决定
            return ['ok' => true, 'url' => $url, 'reason' => ''];
        }
        return ['ok' => false, 'url' => '', 'reason' => '返回的地址不是媒体流'];
    }

    return ['ok' => true, 'url' => $url, 'reason' => ''];
}

/**
 * 探测地址是否真的能拉到内容（用 Range 头只取前几字节）。
 *
 * @return array{code:int, len:int, type:string, head:string}
 */
function lxp_probe(string $url, int $timeout = 12): array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 6,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS      => 3,
        CURLOPT_RANGE          => '0-2047',
        CURLOPT_USERAGENT      => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        CURLOPT_HTTPHEADER     => ['Accept: */*', 'Origin: ' . LXP_JX],
    ]);
    $body = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $type = (string)curl_getinfo($ch, CURLINFO_CONTENT_TYPE);
    $err  = curl_error($ch);
    if (PHP_VERSION_ID < 80000) curl_close($ch);

    return [
        'code' => $code,
        'len'  => $body === false ? 0 : strlen((string)$body),
        'type' => $type,
        'head' => $body === false ? '' : substr((string)$body, 0, 64),
        'err'  => $err,
    ];
}

/**
 * 判断探测结果是不是「假成功」。
 *
 * svip.kfhhw.com 会返回 200 + "Payment required"，地址看着像 mp4 但根本播不了。
 */
function lxp_probe_ok(array $p): bool {
    if ($p['code'] !== 200 && $p['code'] !== 206) return false;
    if ($p['len'] < 100) return false;

    $head = strtolower($p['head']);

    // 付费墙 / 停运
    if (strpos($head, 'payment required') !== false) return false;
    if (strpos($head, 'deployment_disabled') !== false) return false;
    if (strpos($head, 'not found') !== false) return false;

    // HTML 错误页
    if (strpos($head, '<!doctype') !== false) return false;
    if (strpos($head, '<html') !== false) return false;

    // 真正的媒体：m3u8 清单 / mp4 ftyp / mpd xml / flv
    if (strpos($head, '#extm3u') !== false) return true;
    if (strpos($head, 'ftyp') !== false) return true;
    if (strpos($head, '<?xml') !== false) return true;
    if (strpos($head, 'flv') === 0) return true;

    // 二进制（TS 分片等）
    $first = ord($p['head'][0] ?? "\0");
    if ($first === 0x47) return true;          // TS sync
    if ($first === 0x89) return true;          // PNG 伪装
    if ($first < 0x20 && $p['len'] > 500) return true;

    // 其它非 HTML 的内容也算
    if (strpos($head, '{') !== 0 && strpos($head, '<') !== 0) return true;

    return false;
}

/**
 * POST JSON 到指定 LX 接口。
 *
 * @param string $base 接口根地址（如 https://jx.lxyy.club）
 * @param string $path 路径（如 /public.php）
 */
function lxp_post_at(string $base, string $path, array $body, string $ref, int $timeout = 30): ?array {
    $base = rtrim($base, '/');
    $ch = curl_init($base . $path);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_USERAGENT      => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        CURLOPT_HTTPHEADER     => [
            'Content-Type: application/json',
            'Accept: application/json, text/plain, */*',
            'Origin: ' . $base,
            'Referer: ' . $ref,
        ],
    ]);
    $raw = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    if (PHP_VERSION_ID < 80000) curl_close($ch);

    if ($raw === false || $code !== 200) return null;
    $j = json_decode((string)$raw, true);
    return is_array($j) ? $j : null;
}

/**
 * 兼容旧调用（默认走内置 LX 地址）。
 */
function lxp_post(string $path, array $body, string $ref, int $timeout = 30): ?array {
    return lxp_post_at(LXP_JX, $path, $body, $ref, $timeout);
}

/**
 * 主入口：解析任意平台的播放页面。
 *
 * @param string $pageUrl 平台页面地址（如 https://www.bilibili.com/bangumi/play/ep5450363）
 * @param string $prefer  优先尝试的接口名（可选，如 'ZX-1080'）
 * @param int    $budget  总预算秒数
 * @return array|null ['url'=>, 'format'=>, 'interface'=>, 'lines'=>[], 'code'=>]
 */
function lxp_resolve(string $pageUrl, string $prefer = '', int $budget = 25): ?array {
    $pageUrl = trim($pageUrl);
    if ($pageUrl === '' || !preg_match('#^https?://#i', $pageUrl)) return null;

    $code = lxp_detect_code($pageUrl);
    if ($code === '') return null;

    /**
     * 从解析器池里挑候选，命中平台 flag 的排前面。
     *
     * 这是配置化的核心：
     *   lxparsers.json 里加一个解析器，这里自动会试，
     *   不用改代码。LX 挂了能切备用源。
     */
    $parsers = lxp_order_parsers($code);
    if (!$parsers) return null;

    $t0 = microtime(true);

    foreach ($parsers as $parser) {
        if (microtime(true) - $t0 > $budget) break;

        // 剩下的预算
        $left = (int)max(3, $budget - (microtime(true) - $t0));

        $r = lxp_resolve_via($parser, $pageUrl, $code, $prefer, $left);
        if ($r) return $r;
    }

    return null;
}

/**
 * 用指定解析器解析（单个解析器的完整流程）。
 *
 * 拆出来是为了让 lxp_resolve 能遍历池子，
 * 且每个解析器都用自己声明的接口优先级。
 *
 * @param array  $parser  解析器配置（name/kind/base/flag/prefer）
 * @param string $pageUrl 平台页面
 * @param string $code    平台 code
 * @param string $prefer  强制指定的接口名
 * @param int    $budget  该解析器的预算秒数
 */
function lxp_resolve_via(array $parser, string $pageUrl, string $code, string $prefer, int $budget): ?array {
    // 目前只实现了 LX 协议；将来可在这里分派别的 kind
    if (($parser['kind'] ?? 'lx') !== 'lx') return null;

    $base = (string)$parser['base'];
    if ($base === '') return null;

    $t0 = microtime(true);
    $ref = $base . '/index.php?url=' . urlencode($pageUrl);

    // 占位 browser：实测 public.php 不校验它的真实性
    $browser = str_repeat('0', 32);

    // ① 拿接口列表（用空 interface 走默认）
    $first = lxp_post_at($base, '/public.php', [
        'url' => $pageUrl, 'code' => $code, 'browser' => $browser,
        'interface' => '', 'excluded' => [],
    ], $ref, min(25, $budget));

    if (!$first) return null;

    $interfaces = is_array($first['interfaces'] ?? null) ? $first['interfaces'] : [];

    /**
     * 接口优先级 —— 从解析器配置里取。
     * 配置没写就用默认顺序。
     */
    $preferOrder = lxp_parser_prefer($parser, $code);

    if ($prefer !== '') {
        array_unshift($preferOrder, $prefer);
    }

    $candidates = [];
    foreach ($preferOrder as $name) {
        foreach ($interfaces as $it) {
            if ((string)($it['name'] ?? '') !== $name) continue;
            $id = (string)($it['id'] ?? '');
            $ty = (string)($it['type'] ?? '');
            if ($id === '' || !in_array($ty, ['json', 'hls'], true)) continue;
            $candidates[] = ['id' => $id, 'name' => $name];
            break;
        }
    }
    // 补上其它 json 型接口
    foreach ($interfaces as $it) {
        $id = (string)($it['id'] ?? '');
        $ty = (string)($it['type'] ?? '');
        $nm = (string)($it['name'] ?? '');
        if ($id === '' || !in_array($ty, ['json', 'hls'], true)) continue;
        $dup = false;
        foreach ($candidates as $c) { if ($c['id'] === $id) { $dup = true; break; } }
        if (!$dup) $candidates[] = ['id' => $id, 'name' => $nm];
    }

    /**
     * 没有可试的接口 → 立即失败，连默认地址都不用探。
     *
     * 场景：芒果 / 爱奇艺的接口列表里全是 web 壳（QL-1080 / 937 / TX / WM），
     * 一个 json/hls 型都没有。默认返回的也是 web 页面，
     * 探测它纯属浪费 10~15 秒。直接告诉前端「没有」。
     */
    if (!$candidates) return null;

    /**
     * 默认那次的结果也可能是好的，先验一下（省一次请求）。
     */
    $defaultUrl = (string)($first['url'] ?? '');
    $defaultFmt = (string)($first['format'] ?? '');
    if ($defaultUrl !== '') {
        $v = lxp_validate($defaultUrl, $pageUrl, $defaultFmt);
        if ($v['ok']) {
            $pb = lxp_probe($v['url'], 12);
            if (lxp_probe_ok($pb)) {
                return [
                    'url'       => $v['url'],
                    'format'    => $defaultFmt,
                    'interface' => (string)($first['interface_id'] ?? ''),
                    'lines'     => $interfaces,
                    'code'      => $code,
                ];
            }
        }
    }

    /**
     * 逐个接口试。
     * 每个都要重新请求 public.php（接口参数不同）。
     */
    foreach ($candidates as $c) {
        if (microtime(true) - $t0 > $budget) break;

        $r = lxp_post_at($base, '/public.php', [
            'url' => $pageUrl, 'code' => $code, 'browser' => $browser,
            'interface' => $c['id'], 'excluded' => [],
        ], $ref, 20);

        if (!$r) continue;

        $u = (string)($r['url'] ?? '');
        $fmt = (string)($r['format'] ?? '');
        if ($u === '') continue;

        $v = lxp_validate($u, $pageUrl, $fmt);
        if (!$v['ok']) continue;

        // 探测真实性
        $pb = lxp_probe($v['url'], 12);
        if (!lxp_probe_ok($pb)) continue;

        return [
            'url'       => $v['url'],
            'format'    => $fmt,
            'interface' => (string)($r['interface_id'] ?? $c['id']),
            'lines'     => $interfaces,
            'code'      => $code,
        ];
    }

    return null;
}
