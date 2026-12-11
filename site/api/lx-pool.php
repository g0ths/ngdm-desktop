<?php
/**
 * 解析器池配置
 *
 * 【设计思路】
 *
 * 搬自 MarcoMovie 的 ExternalParserResolver：
 *   每个解析器声明自己「服务哪些平台」（flag 数组），
 *   播放时按「当前平台 → 命中 flag 的解析器优先」排序。
 *
 * 但我们的场景比它简单：不需要线路名匹配，
 * 直接用页面 URL 的域名能判出平台（bilibili / qq / qiyi ...）。
 * 所以 flag 直接写平台 code。
 *
 * 【配置结构】
 *
 *   [
 *     'name'   => 显示名,
 *     'kind'   => 'lx'  （目前只有 LX 协议，将来可加其它）
 *     'base'   => 接口根地址,
 *     'flag'   => ['bilibili', 'qq', ...]  （空数组 = 通用）
 *     'prefer' => ['bilibili' => ['接口名1','接口名2'], ...]  （按平台排接口优先级）
 *   ]
 *
 * 【为什么配置化】
 *
 *   现在 jx.lxyy.club 写死在代码里。它一挂整个国漫就播不了。
 *   配置化之后，加一行 JSON 就能挂备用源，不用改 PHP。
 */

declare(strict_types=1);

/**
 * 内置解析器池（默认值）。
 *
 * 挂新源时优先改 lxparsers.json，不要动这里。
 */
function lxp_default_pool(): array {
    return [
        [
            'name'   => 'LX',
            'kind'   => 'lx',
            'base'   => 'https://jx.lxyy.club',
            'flag'   => [],          // 空 = 通用，所有平台都能试
            'enable' => true,
            /**
             * 接口优先级 —— 按平台。
             *
             * 实测（2026-12）：
             *   bilibili：ZX-1080 → svip.kfhhw.com 的 mp4，2~3 秒可播
             *             LX2-1080 → fuyingapi 的 mpd（480P）
             *
             *   qq：      ZX-1080 → 付费墙（402 Payment required）
             *             LX2-1080 → HLS，直接可播
             *             所以腾讯必须把 LX2 放前面
             */
            'prefer' => [
                'bilibili' => ['ZX-1080', 'LX2-1080', 'LX1-1080', 'LX-4K'],
                'qq'       => ['LX2-1080', 'ZX-1080', 'LX1-1080', 'LX-4K'],
                'qiyi'     => ['ZX-1080', 'LX2-1080', 'LX1-1080'],
                'mgtv'     => ['ZX-1080', 'LX2-1080', 'LX1-1080'],
                'youku'    => ['ZX-1080', 'LX2-1080', 'LX1-1080'],
            ],
        ],
    ];
}

/**
 * 加载解析器池。
 *
 * 优先级：
 *   ① api/lxparsers.json（如果存在且合法）
 *   ② 内置默认值
 *
 * @return array 已过滤掉 enable=false 的解析器
 */
function lxp_load_pool(): array {
    static $cache = null;
    if ($cache !== null) return $cache;

    $pool = null;
    $file = __DIR__ . '/lxparsers.json';

    if (is_file($file)) {
        $raw = @file_get_contents($file);
        if ($raw !== false) {
            $j = json_decode($raw, true);
            if (is_array($j) && isset($j['parsers']) && is_array($j['parsers'])) {
                $pool = $j['parsers'];
            } elseif (is_array($j) && array_is_list($j)) {
                $pool = $j;
            }
        }
    }

    if (!is_array($pool) || !$pool) {
        $pool = lxp_default_pool();
    }

    // 规范化 + 过滤
    $out = [];
    foreach ($pool as $p) {
        if (!is_array($p)) continue;
        if (isset($p['enable']) && $p['enable'] === false) continue;

        $base = rtrim((string)($p['base'] ?? ''), '/');
        if ($base === '' || !preg_match('#^https?://#i', $base)) continue;

        $out[] = [
            'name'   => (string)($p['name'] ?? 'unnamed'),
            'kind'   => (string)($p['kind'] ?? 'lx'),
            'base'   => $base,
            'flag'   => is_array($p['flag'] ?? null) ? array_map('strval', $p['flag']) : [],
            'prefer' => is_array($p['prefer'] ?? null) ? $p['prefer'] : [],
        ];
    }

    $cache = $out;
    return $out;
}

/**
 * 按平台筛选可用的解析器，命中 flag 的排前面。
 *
 * 对应 MarcoMovie 的 orderParsersForFlag：
 *   matched  → flags 命中当前平台
 *   generic  → flags 为空（通用）
 *   others   → 有 flags 但没命中（仍然保留，作为最后手段）
 *
 * @param string $code 平台 code（bilibili / qq / ...），可能为空
 * @return array 排好序的解析器列表
 */
function lxp_order_parsers(string $code): array {
    $pool = lxp_load_pool();
    if (!$pool) return [];

    $matched = [];
    $generic = [];
    $others  = [];

    foreach ($pool as $p) {
        $flags = $p['flag'];
        if (!$flags) {
            $generic[] = $p;
            continue;
        }
        if ($code !== '' && in_array($code, $flags, true)) {
            $matched[] = $p;
        } else {
            $others[] = $p;
        }
    }

    return array_merge($matched, $generic, $others);
}

/**
 * 平台能力表 —— 哪些平台真的能解析出直链。
 *
 * 【2026-12-04 实测】
 *
 *   bilibili  ✓  ZX-1080 → mp4（svip.kfhhw.com），1~3 秒
 *   qq        ✓  LX2-1080 → HLS（hc.fuyingapi.top），1 秒
 *   qiyi      ✓  ZX-1080 → HLS（jx.lxyy.club/xxx-hls.php），3.7 秒
 *   mgtv      ✓  ZX-1080 → HLS，8.5 秒（慢，标 slow）
 *   youku     ✗  所有 json 接口都空返回
 *
 * 【踩过的坑】
 *
 * 早先以为爱奇艺/芒果不可用，是因为 lxp_validate 把 .php 一律判成网页，
 * 把 jx.lxyy.club/aibox-hls.php 这种动态 m3u8 误杀了。
 * 修掉之后才发现这两个平台其实能用。
 *
 * 【怎么改】
 *
 * 实测评级变了就改 lxparsers.json 的 platforms 段（优先），或改这里。
 */
function lxp_default_platforms(): array {
    return [
        'bilibili' => ['status' => 'ok',   'label' => 'B站',    'note' => '1~3 秒'],
        'qq'       => ['status' => 'ok',   'label' => '腾讯',   'note' => '1 秒'],
        'qiyi'     => ['status' => 'ok',   'label' => '爱奇艺',  'note' => '3.7 秒'],
        'mgtv'     => ['status' => 'slow', 'label' => '芒果',   'note' => '8.5 秒'],
        'youku'    => ['status' => 'none', 'label' => '优酷',   'note' => '接口空返回'],
        'sohu'     => ['status' => 'none', 'label' => '搜狐',   'note' => '未实测'],
        'letv'     => ['status' => 'none', 'label' => '乐视',   'note' => '未实测'],
        'pptv'     => ['status' => 'none', 'label' => 'PPTV',  'note' => '未实测'],
        '1905'     => ['status' => 'none', 'label' => '1905',  'note' => '未实测'],
        'ixigua'   => ['status' => 'none', 'label' => '西瓜',   'note' => '未实测'],
    ];
}

/**
 * 加载平台能力表（配置可覆盖内置值）。
 */
function lxp_load_platforms(): array {
    static $cache = null;
    if ($cache !== null) return $cache;

    $base = lxp_default_platforms();

    $file = __DIR__ . '/lxparsers.json';
    if (is_file($file)) {
        $raw = @file_get_contents($file);
        if ($raw !== false) {
            $j = json_decode($raw, true);
            if (is_array($j) && isset($j['platforms']) && is_array($j['platforms'])) {
                foreach ($j['platforms'] as $code => $cfg) {
                    if (!is_array($cfg)) continue;
                    $st = (string)($cfg['status'] ?? '');
                    if (!in_array($st, ['ok', 'slow', 'none'], true)) continue;
                    $base[$code] = [
                        'status' => $st,
                        'label'  => (string)($cfg['label'] ?? ($base[$code]['label'] ?? $code)),
                        'note'   => (string)($cfg['note'] ?? ''),
                    ];
                }
            }
        }
    }

    $cache = $base;
    return $base;
}

/**
 * 查某平台的能力。
 *
 * @return array{status:string,label:string,note:string}
 */
function lxp_platform(string $code): array {
    $p = lxp_load_platforms();
    if (isset($p[$code])) return $p[$code];
    return ['status' => 'none', 'label' => $code, 'note' => '未知平台'];
}

/**
 * 该平台是否值得生成线路按钮。
 */
function lxp_platform_usable(string $code): bool {
    $st = lxp_platform($code)['status'];
    return $st === 'ok' || $st === 'slow';
}

/**
 * 取某个解析器对某平台推荐的接口顺序。
 *
 * @param array  $parser 解析器配置
 * @param string $code   平台 code
 * @return string[] 接口名列表（可能为空 → 调用方用默认顺序）
 */
function lxp_parser_prefer(array $parser, string $code): array {
    $prefer = $parser['prefer'] ?? [];
    if ($code !== '' && isset($prefer[$code]) && is_array($prefer[$code])) {
        return array_map('strval', $prefer[$code]);
    }
    if (isset($prefer['*']) && is_array($prefer['*'])) {
        return array_map('strval', $prefer['*']);
    }
    return ['ZX-1080', 'LX2-1080', 'LX1-1080', 'LX-4K'];
}
