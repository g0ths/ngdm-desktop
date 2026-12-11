<?php
/**
 * 南瓜动漫 · PHP 后端
 *
 * 为什么需要它：GiriGiri 的 API 不返回 CORS 头，浏览器不能直接 fetch。
 * 这个文件做三件事：
 *   1. /api/list   代理源站列表/搜索
 *   2. /api/detail 代理源站详情
 *   3. /api/proxy  m3u8 播放列表重写 + ts/图片透传
 *
 * 部署：整个 api/ 目录丢到站点根目录即可，需 PHP 7.4+（带 curl）
 */

declare(strict_types=1);

/* 任何 PHP 警告/提示都不能混进 JSON 响应，否则前端 JSON.parse 会失败 */
ini_set('display_errors', '0');
ini_set('log_errors', '1');
error_reporting(E_ALL & ~E_DEPRECATED & ~E_NOTICE & ~E_WARNING);
ob_start();

const GIRI_API   = 'https://m3u8.girigirilove.com/api.php';
const GIRI_SITE  = 'https://ani.girigirilove.com';
const GIRI_IMG   = 'https://jpg.girigirilove.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* 洛雪聚合源（国漫）：mj / jl / md / ik 四路合并 */
/* 解析器池 + 平台能力表（要在 source-pianku 之前，因为详情页要查平台能力） */
require_once __DIR__ . '/lx-pool.php';

require_once __DIR__ . '/source-lxyy.php';
/* 片库（4k01.pianku.online）+ LX-4K 解析链路 */
require_once __DIR__ . '/source-pianku.php';
/* 动漫共和国（国漫主力源，1101 部） */
require_once __DIR__ . '/source-dmghg.php';
/* 备用动漫源（MacCMS v10 · 三节点轮换） */
require_once __DIR__ . '/source-mc.php';
/* 跨源备用线路（片库 ↔ 洛雪互查） */
require_once __DIR__ . '/source-alt.php';
/* 通用视频解析器（B站/爱奇艺/芒果/腾讯 网页 → 真实媒体地址） */
require_once __DIR__ . '/source-lxparse.php';
/* 图片缓存代理 */
require_once __DIR__ . '/img-cache.php';
/* TMDB 元数据补充（演员/导演/评分/类型） */
require_once __DIR__ . '/source-tmdb.php';

/* PHP 7.4 兼容垫片（str_starts_with / str_contains 是 8.0 才有的） */
if (!function_exists('str_starts_with')) {
    function str_starts_with(string $haystack, string $needle): bool {
        return $needle === '' || strncmp($haystack, $needle, strlen($needle)) === 0;
    }
}
if (!function_exists('str_contains')) {
    function str_contains(string $haystack, string $needle): bool {
        return $needle === '' || strpos($haystack, $needle) !== false;
    }
}

/* 允许跨域（前端可能是同域，也可能挂在别处） */
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Headers: *');
header('Access-Control-Allow-Methods: GET, OPTIONS');
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') { http_response_code(204); exit; }

/* ---------------- 工具 ---------------- */

function out_json($data, int $code = 200): void {
    // 丢掉之前可能混进来的任何输出（警告等）
    while (ob_get_level() > 0) { ob_end_clean(); }
    http_response_code($code);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function http_get(string $url, array $headers = [], int $timeout = 20): ?array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS      => 5,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_ENCODING       => '',
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_USERAGENT      => USER_AGENT,
        CURLOPT_HTTPHEADER     => $headers,
    ]);
    $body = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $ctype = curl_getinfo($ch, CURLINFO_CONTENT_TYPE) ?: '';
    $err = curl_error($ch);
    // PHP 8.0+ 不需要 curl_close（重复调用在 8.5 会报 Deprecated，污染 JSON 输出）
    if (PHP_VERSION_ID < 80000) {
        curl_close($ch);
    }

    if ($body === false || $code < 200 || $code >= 300) return null;
    return ['body' => $body, 'code' => $code, 'type' => $ctype];
}

/**
 * 并行 HTTP GET（curl_multi）。
 *
 * 为什么需要：
 *   detail 要给一部番挂 3 条备用源（giri / mc / lxyy）。
 *   串行时每个最多等 12-16 秒，最坏要 84 秒才返回。
 *   这里用 curl_multi 一次并发发出，整体耗时 = 最慢那一个。
 *
 * @param array $reqs  每项 ['url'=>string, 'headers'=>array, 'timeout'=>int]
 * @param float $totalTimeout 总超时（秒），超时未完成的直接丢弃
 * @return array 与 $reqs 同序，失败的为 null
 *
 * 用法：
 *   $res = http_get_multi([
 *     ['url' => $u1, 'headers' => $h1, 'timeout' => 3],
 *     ['url' => $u2, 'headers' => $h2, 'timeout' => 3],
 *   ], 3.5);
 */
function http_get_multi(array $reqs, float $totalTimeout = 3.5): array {
    if (!$reqs) return [];
    $mh = curl_multi_init();
    $handles = [];
    $deadline = microtime(true) + max(0.5, $totalTimeout);

    foreach ($reqs as $i => $r) {
        $ch = curl_init((string)($r['url'] ?? ''));
        if (!$ch) { $handles[$i] = null; continue; }
        $per = max(1, (int)($r['timeout'] ?? 3));
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS      => 3,
            CURLOPT_TIMEOUT        => $per,
            CURLOPT_CONNECTTIMEOUT => min(10, $per),
            CURLOPT_ENCODING       => '',
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => is_array($r['headers'] ?? null) ? $r['headers'] : [],
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[$i] = $ch;
    }

    $running = null;
    do {
        $status = curl_multi_exec($mh, $running);
        if ($running) {
            $remain = $deadline - microtime(true);
            if ($remain <= 0) break;
            curl_multi_select($mh, min(0.35, $remain));
        }
    } while ($running > 0 && $status === CURLM_OK);

    $out = array_fill(0, count($reqs), null);
    foreach ($handles as $i => $ch) {
        if (!$ch) continue;
        $body = curl_multi_getcontent($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $ctype = (string)(curl_getinfo($ch, CURLINFO_CONTENT_TYPE) ?: '');
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) { curl_close($ch); }
        if (is_string($body) && $code >= 200 && $code < 300) {
            $out[$i] = ['body' => $body, 'code' => $code, 'type' => $ctype];
        }
    }
    curl_multi_close($mh);
    return $out;
}
function giri_headers(): array {
    return [
        'Accept: application/json, text/plain, */*',
        'Referer: ' . GIRI_SITE . '/',
        'Origin: ' . GIRI_SITE,
        'Accept-Language: zh-CN,zh;q=0.9',
    ];
}

function giri_get(string $path, array $params = [], int $timeout = 12, int $retries = 1): ?array {
    $qs = http_build_query(array_filter($params, fn($v) => $v !== '' && $v !== null));
    $url = GIRI_API . '/' . $path . ($qs ? '?' . $qs : '');
    // 轻量重试：GiriGiri 上游偶发瞬断或超时，快速重试 1 次提升成功率
    for ($attempt = 0; $attempt <= max(0, $retries); $attempt++) {
        $r = http_get($url, giri_headers(), $attempt === 0 ? $timeout : min(16, (int)($timeout * 1.3)));
        if (!$r) {
            if ($attempt === 0) usleep(150000);
            continue;
        }
        $d = json_decode($r['body'], true);
        if (is_array($d) && ($d['code'] ?? 0) === 1 && isset($d['info'])) {
            return $d['info'];
        }
        if ($attempt === 0) usleep(150000);
    }
    return null;
}

function abs_img(?string $p): string {
    if (!$p) return '';
    $s = str_replace('\\/', '/', trim($p));
    if (str_starts_with($s, '/api/index.php?action=img')) return $s;
    if (!preg_match('#^https?://#i', $s)) {
        $s = GIRI_IMG . '/' . ltrim($s, '/');
    }
    if (getenv('NGDM_IMG_DIRECT') === '1') return $s;
    return '/api/index.php?action=img&url=' . rawurlencode($s);
}

/**
 * 列表缓存（服务端，文件级）。
 *
 * 为什么要做：
 *   日番 762ms / 国漫 1351ms，来回切标签每次都回源。
 *   列表页的新片上架不会快到秒级，缓存 5 分钟完全可以接受。
 *
 * 收益：
 *   首次访问不变，重复访问 0 网络开销（本地文件，约 2~5ms）。
 *
 * 不缓存搜索（用户会反复改词，命中率低还容易看到过期数据）。
 *
 * 目录放在 api/.list-cache，和 img-cache 平级。
 * 每个条目一个文件，键名 md5，内容是 json_encode 后的 payload。
 */
function list_cache_dir(): string {
    return __DIR__ . '/.list-cache';
}

function list_cache_path(string $key): string {
    return list_cache_dir() . '/' . md5($key) . '.json';
}

/**
 * @return array|null 命中返回 payload，未命中/过期返回 null
 */
function list_cache_get(string $key, int $ttl = 300): ?array {
    $p = list_cache_path($key);
    if (!is_file($p)) return null;

    $mtime = @filemtime($p);
    if ($mtime === false || (time() - $mtime) > $ttl) {
        @unlink($p);
        return null;
    }

    $raw = @file_get_contents($p);
    if (!is_string($raw) || $raw === '') return null;

    $j = json_decode($raw, true);
    return is_array($j) ? $j : null;
}

function list_cache_set(string $key, array $payload): void {
    $dir = list_cache_dir();
    if (!is_dir($dir)) {
        @mkdir($dir, 0755, true);
    }

    /**
     * 顺手做点清理：目录里文件超过 200 个时，
     * 删掉一批超过 10 分钟的旧文件，避免无限增长。
     */
    if (mt_rand(1, 20) === 1) {
        $files = @glob($dir . '/*.json') ?: [];
        if (count($files) > 200) {
            $now = time();
            foreach ($files as $f) {
                $m = @filemtime($f);
                if ($m !== false && ($now - $m) > 600) @unlink($f);
            }
        }
    }

    @file_put_contents(
        list_cache_path($key),
        json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        LOCK_EX
    );
}

/**
 * 给列表请求算一个稳定的缓存键。
 *
 * 只保留影响结果的参数，避免无意义的分叉：
 *   t / class / year / orderby / pg / limit / src
 * 搜索词（wd）不进缓存，调用方自己判断。
 */
function list_cache_key(array $parts): string {
    ksort($parts);
    return 'L|' . json_encode($parts, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

function strip_tags_safe(?string $s): string {
    $s = (string)$s;
    $s = preg_replace('#<br\s*/?>#i', "\n", $s);
    $s = strip_tags($s);
    $s = preg_replace("/\n{3,}/", "\n\n", $s);
    return trim($s);
}

/** MacCMS 播放串 → 线路数组 */
function parse_play(?string $from, ?string $playUrl): array {
    if (!$from || !$playUrl) return [];
    $froms = explode('$$$', $from);
    $blocks = explode('$$$', $playUrl);
    $lines = [];
    $n = min(count($froms), count($blocks));
    for ($i = 0; $i < $n; $i++) {
        $name = trim($froms[$i]);
        $eps = [];
        foreach (explode('#', $blocks[$i]) as $seg) {
            if (!trim($seg)) continue;
            $d = strpos($seg, '$');
            if ($d === false) {
                $nm = '正片';
                $url = trim($seg);
            } else {
                $nm = trim(substr($seg, 0, $d)) ?: '正片';
                $url = trim(substr($seg, $d + 1));
            }
            $url = str_replace('\\/', '/', $url);
            if (!preg_match('#^https?://#i', $url)) continue;
            $eps[] = ['name' => $nm, 'url' => $url];
        }
        /**
         * 线路命名。
         *
         * 上游 vod_play_from 通常有多条（同一部番的繁体线、简体线、
         * 不同清晰度等），原来全写死「南瓜源1」，用户在播放页看到
         * 两个一模一样的按钮，根本分不清。
         *
         * 现在的规则：
         *   只有 1 条        → 南瓜源1
         *   多条且能识别语言  → 南瓜源1 · 繁体 / 南瓜源1 · 原版
         *   多条但识别不出    → 南瓜源1 / 南瓜源2 / 南瓜源3
         *
         * 语言从第一集的 URL 路径判断：
         *   /cht/ 或 _CHT  → 繁体
         *   /cn/  或 _CN   → 国语
         *   /jp/  或 _JP   → 日语
         */
        if ($eps) {
            $seq = count($lines) + 1;
            $lines[] = ['from' => giri_line_label($seq, $eps, $n), 'episodes' => $eps];
        }
    }

    /**
     * 多线路时排一下序：能识别语言的排前面。
     *
     * 实测《新 乱马1/2 第三季》：
     *   线路1 .../StarDetectivePrecure/001        ← 无语言标识
     *   线路2 .../cht/StarDetectivePrecureCHT/001 ← 繁体
     * 上游给的顺序不固定，导致有时「南瓜源1」在前、有时「南瓜源1 · 繁体」在前。
     *
     * 排序后再重新编号，保证：
     *   第 1 条永远是「南瓜源1」开头
     *   有语言标识的优先（信息量更大）
     */
    if (count($lines) > 1) {
        usort($lines, function ($a, $b) {
            $la = strpos((string)$a['from'], '·') !== false ? 0 : 1;
            $lb = strpos((string)$b['from'], '·') !== false ? 0 : 1;
            return $la <=> $lb;
        });

        // 重编号，保证第一条叫「南瓜源1」
        $total = count($lines);
        foreach ($lines as $i => &$ln) {
            $old = (string)$ln['from'];
            $suffix = '';
            if (preg_match('#·\s*(.+)$#u', $old, $m)) $suffix = ' · ' . trim($m[1]);

            if ($total === 1) {
                $ln['from'] = '南瓜源1';
            } elseif ($suffix !== '') {
                // 有语言标识的，按顺序编号
                $ln['from'] = '南瓜源' . ($i + 1) . $suffix;
            } else {
                $ln['from'] = '南瓜源' . ($i + 1);
            }
        }
        unset($ln);
    }

    return $lines;
}

/**
 * 给 GiriGiri 的线路起名。
 *
 * @param int   $seq   第几条（从 1 开始）
 * @param array $eps   该线路的剧集，用第一集 URL 判断语言
 * @param int   $total 总线路数
 */
function giri_line_label(int $seq, array $eps, int $total): string {
    // 只有一条，不用编号
    if ($total <= 1) return '南瓜源1';

    $lang = '';
    $sample = (string)($eps[0]['url'] ?? '');

    if ($sample !== '') {
        $path = strtolower($sample);
        if (strpos($path, '/cht/') !== false || strpos($path, '_cht') !== false) {
            $lang = '繁体';
        } elseif (strpos($path, '/cn/') !== false || strpos($path, '_cn') !== false || strpos($path, 'guoyu') !== false) {
            $lang = '国语';
        } elseif (strpos($path, '/jp/') !== false || strpos($path, '_jp') !== false) {
            $lang = '日语';
        }
    }

    if ($lang !== '') return '南瓜源1 · ' . $lang;

    /**
     * 识别不出语言：第一条叫「南瓜源1」，第二条「南瓜源2」，依此类推。
     *
     * 实测《名侦探光之美少女！》两条线路：
     *   .../cht/StarDetectivePrecureCHT/001   ← 能识别繁体
     *   .../StarDetectivePrecure/001          ← 识别不出，叫南瓜源2
     */
    return $seq === 1 ? '南瓜源1' : '南瓜源' . $seq;
}

/**
 * 并发拉多个详情（curl_multi），避免逐个串行等 IO。
 * 源站单次 detail 约 300-800ms，串行 8 个就是好几秒。
 */
function giri_multi_detail(array $ids): array {
    $ids = array_values(array_unique(array_filter($ids)));
    if (!$ids) return [];

    $mh = curl_multi_init();
    $handles = [];
    foreach ($ids as $id) {
        $url = GIRI_API . '/Vod/get_detail?' . http_build_query(['vod_id' => $id, 'user_id' => '']);
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => 12,
            CURLOPT_CONNECTTIMEOUT => 6,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_HTTPHEADER     => giri_headers(),
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[(string)$id] = $ch;
    }

    $running = null;
    do {
        curl_multi_exec($mh, $running);
        if ($running) curl_multi_select($mh, 0.2);
    } while ($running > 0);

    $out = [];
    foreach ($handles as $id => $ch) {
        $body = curl_multi_getcontent($ch);
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) curl_close($ch);
        if (!$body) continue;
        $d = json_decode($body, true);
        if (is_array($d) && ($d['code'] ?? 0) === 1 && !empty($d['info'])) {
            $out[] = $d['info'];
        }
    }
    curl_multi_close($mh);

    // 保持传入顺序
    $byId = [];
    foreach ($out as $row) $byId[(string)($row['vod_id'] ?? '')] = $row;
    $ordered = [];
    foreach ($ids as $id) {
        if (isset($byId[(string)$id])) $ordered[] = $byId[(string)$id];
    }
    return $ordered;
}

/**
 * 组装"相关推荐"。
 * 源站 vod_rel_vod 是逗号分隔的 vod_id，命中率约一半；
 * 不够就按本片首个分类补，最后按热度兜底。
 */
function build_related(array $info, string $selfId, float $budgetSec = 4.0): array {
    $TARGET = 24;
    $out = [];
    // 关联推荐总预算：超时就返回已拿到的，不让详情页等
    $relDeadline = microtime(true) + max(1.0, $budgetSec);
    $seen = [$selfId => true];

    $push = function ($row) use (&$out, &$seen) {
        $id = (string)($row['vod_id'] ?? '');
        if ($id === '' || isset($seen[$id])) return;
        $seen[$id] = true;
        $t = tidy($row);
        $out[] = [
            'id'      => $t['id'],
            'name'    => $t['name'],
            'pic'     => $t['pic'],
            'year'    => $t['year'],
            'score'   => $t['score'],
            'remarks' => $t['remarks'],
        ];
    };

    // 1) 源站自带关联（并发拉，避免串行超时）
    $relStr = (string)($info['vod_rel_vod'] ?? '');
    if ($relStr !== '') {
        $ids = array_values(array_filter(array_map('trim', explode(',', $relStr))));
        if ($ids) {
            foreach (giri_multi_detail($ids) as $row) {
                if (count($out) >= $TARGET) break;
                $push($row);
            }
        }
    }

    // 2) 按首个分类补
    if (count($out) < $TARGET && microtime(true) < $relDeadline) {
        $cls = trim(explode(',', (string)($info['vod_class'] ?? ''))[0] ?? '');
        if ($cls !== '') {
            $l = giri_get('Vod/get_list', [
                'type_id'   => $info['type_id'] ?? '',
                'vod_class' => $cls,
                'offset'    => 0,
                'limit'     => 36,
                'user_id'   => '',
            ]);
            foreach (($l['rows'] ?? []) as $row) {
                if (count($out) >= $TARGET) break;
                $push($row);
            }
        }
    }

    // 3) 热度兜底
    if (count($out) < $TARGET && microtime(true) < $relDeadline) {
        $l = giri_get('Vod/get_list', [
            'type_id' => $info['type_id'] ?? '',
            'orderby' => 'hits',
            'offset'  => 0,
            'limit'   => 36,
            'user_id' => '',
        ]);
        foreach (($l['rows'] ?? []) as $row) {
            if (count($out) >= $TARGET) break;
            $push($row);
        }
    }

    return array_slice($out, 0, $TARGET);
}

function tidy(array $v): array {
    return [
        'id'       => (string)($v['vod_id'] ?? ''),
        'name'     => trim((string)($v['vod_name'] ?? '')),
        'sub'      => trim((string)($v['vod_sub'] ?? '')),
        'pic'      => abs_img($v['vod_pic'] ?? ''),
        // 横版剧照（1920x1080）。源站只有少数条目有，没有就回退到竖版海报
        'slide'    => abs_img($v['vod_pic_slide'] ?? ''),
        'remarks'  => preg_replace('/\s+/', ' ', (string)($v['vod_remarks'] ?? '')),
        'year'     => (string)($v['vod_year'] ?? ''),
        'area'     => (string)($v['vod_area'] ?? ''),
        'typeName' => trim((string)($v['vod_class'] ?? '')),
        'score'    => (string)($v['vod_score'] ?? ''),
        'lang'     => (string)($v['vod_lang'] ?? ''),
        'blurb'    => strip_tags_safe($v['vod_blurb'] ?? ''),
        'director' => trim((string)($v['vod_director'] ?? '')),
        'writer'   => trim((string)($v['vod_writer'] ?? '')),
        'version'  => trim((string)($v['vod_version'] ?? '')),
        'state'    => trim((string)($v['vod_state'] ?? '')),
        'weekday'  => trim((string)($v['vod_weekday'] ?? '')),
        'pubdate'  => trim((string)($v['vod_pubdate'] ?? '')),
        'hits'     => (string)($v['vod_hits'] ?? ''),
    ];
}

/**
 * 搜索词命中 dmghg 独占片时，构造一条列表项。
 *
 * 《火旺》（改编自《道诡异仙》，dmghg id=196920，频道 21=国漫）
 * 不在日番索引 .dmghg-cat.json 里，Giri 搜索也搜不到，
 * 但详情 / 解析链路已经支持 dmghg__ 前缀，这里只补一条搜索结果。
 */
/**
 * 搜索结果相关性重排：
 * 精确匹配 > 前缀匹配 > 连续子串匹配（越靠前/片名越贴近越靠前） > 别名匹配 > 有序模糊匹配 > 字符重合。
 */
function search_norm_text(string $s): string {
    $s = mb_strtolower($s, 'UTF-8');
    $s = preg_replace('/[\s:：·•\-—–_()（）\[\]【】《》「」『』!?！？.,，。\/\\]+/u', '', $s);
    return (string)$s;
}

function sort_search_results(array $rows, string $wd): array {
    $q = search_norm_text($wd);
    if ($q === '' || count($rows) <= 1) return $rows;

    $qLen = mb_strlen($q, 'UTF-8');
    $qChars = preg_split('//u', $q, -1, PREG_SPLIT_NO_EMPTY);
    $qUniq = array_values(array_unique($qChars));
    $qUniqCnt = max(1, count($qUniq));

    $scored = [];
    foreach ($rows as $idx => $row) {
        $t = search_norm_text((string)($row['name'] ?? ''));
        $sub = search_norm_text((string)($row['sub'] ?? ''));
        $tLen = mb_strlen($t, 'UTF-8');

        $rel = 0;
        if ($t === $q) {
            $rel = 10000;
        } elseif ($q !== '' && mb_strpos($t, $q, 0, 'UTF-8') === 0) {
            $rel = 8000 - min(500, max(0, $tLen - $qLen) * 5);
        } elseif (($pos = mb_strpos($t, $q, 0, 'UTF-8')) !== false) {
            $rel = 6000 - min(800, $pos * 20) - min(500, max(0, $tLen - $qLen) * 3);
        } elseif ($sub !== '' && $sub === $q) {
            $rel = 4500;
        } elseif ($sub !== '' && mb_strpos($sub, $q, 0, 'UTF-8') === 0) {
            $rel = 3800;
        } elseif ($sub !== '' && mb_strpos($sub, $q, 0, 'UTF-8') !== false) {
            $rel = 3000;
        } else {
            $tChars = preg_split('//u', $t, -1, PREG_SPLIT_NO_EMPTY);
            $gi = 0; $f0 = -1; $f1 = -1;
            foreach ($tChars as $ci => $tc) {
                if ($gi < $qLen && $tc === $qChars[$gi]) {
                    if ($f0 === -1) $f0 = $ci;
                    $f1 = $ci;
                    $gi++;
                }
            }
            if ($gi === $qLen) {
                $span = max(1, $f1 - $f0 + 1);
                $rel = 1500 + (int)round(($qLen / max(1, $tLen)) * 500) - min(400, ($span - $qLen) * 12);
            } else {
                $hc = 0;
                foreach ($qUniq as $qc) {
                    if (mb_strpos($t, $qc, 0, 'UTF-8') !== false) $hc++;
                }
                if ($hc > 0) {
                    $rel = (int)round(($hc / $qUniqCnt) * 800);
                }
            }
        }

        $sc = is_numeric($row['score'] ?? null) ? (float)$row['score'] : 0.0;
        $scored[] = ['row' => $row, 'rel' => $rel, 'sc' => $sc, 'idx' => $idx];
    }

    usort($scored, static function (array $a, array $b): int {
        if ($a['rel'] !== $b['rel']) return $b['rel'] <=> $a['rel'];
        if ($a['sc'] !== $b['sc']) return ($a['sc'] < $b['sc']) ? 1 : -1;
        return $a['idx'] <=> $b['idx'];
    });

    return array_map(static function (array $x): array { return $x['row']; }, $scored);
}

/**
 * 给 dmghg 条目反向挂一个 GiriGiri 备用源（与 GiriGiri 挂 dmghg 双向对称）。
 * 这样无论用户从国漫/搜索/收藏哪个入口点进同一部番，都能在播放器里看到「南瓜源1 + 南瓜源2」。
 */
function giri_backup_lines(string $name, string $year = ''): array {
    $qNorm = search_norm_text($name);
    if ($qNorm === '') return [];

    $yTarget = preg_match('#\d{4}#', $year, $ym) ? (int)$ym[0] : 0;
    $ck = list_cache_key(['bk' => 'giri', 'n' => $qNorm, 'y' => $yTarget]);
    $hit = list_cache_get($ck, 3600);
    if (is_array($hit)) return $hit;

    $res = giri_get('Vod/get_list', [
        'vod_name' => $name,
        'offset'   => 0,
        'limit'    => 12,
        'user_id'  => '',
    ], 3, 0);
    $rows = is_array($res['rows'] ?? null) ? $res['rows'] : [];
    $matchId = '';

    foreach ($rows as $row) {
        $rName = trim((string)($row['vod_name'] ?? ''));
        if (search_norm_text($rName) !== $qNorm) continue;
        $rYear = preg_match('#\d{4}#', (string)($row['vod_year'] ?? ''), $rym) ? (int)$rym[0] : 0;
        if ($yTarget > 0 && $rYear > 0 && abs($yTarget - $rYear) > 1) continue;
        $matchId = (string)($row['vod_id'] ?? '');
        if ($matchId !== '') break;
    }

    if ($matchId === '') {
        list_cache_set($ck, []);
        return [];
    }

    $detail = giri_get('Vod/get_detail', ['vod_id' => $matchId, 'user_id' => ''], 3, 0);
    $lines = $detail ? parse_play($detail['vod_play_from'] ?? '', $detail['vod_play_url'] ?? '') : [];
    list_cache_set($ck, $lines);
    return $lines;
}

function dmghg_search_extra(string $wd): ?array {
    $w = preg_replace('/\s+/u', '', $wd);
    if ($w === '' || (mb_strpos($w, '火旺') === false && mb_strpos($w, '道诡') === false)) {
        return null;
    }

    $v = dmghg_detail('196920');
    if (!$v) return null;

    return [
        'id'       => 'dmghg__196920',
        'name'     => '火旺',
        'sub'      => '',
        'pic'      => (string)$v['pic'],
        'slide'    => '',
        'remarks'  => (string)($v['remarks'] !== '' ? $v['remarks'] : '更新至03集'),
        'year'     => (string)($v['year'] !== '' ? $v['year'] : '2026'),
        'area'     => (string)$v['area'],
        'typeName' => (string)$v['typeName'],
        'class'    => (string)($v['class'] ?? $v['typeName'] ?? ''),
        'score'    => (string)($v['score'] ?? ''),
        'lang'     => '',
        'blurb'    => strip_tags_safe($v['content'] ?? ''),
        'director' => (string)$v['director'],
        'writer'   => '',
        'version'  => '',
        'state'    => '',
        'weekday'  => '',
        'pubdate'  => '',
        'hits'     => '',
    ];
}

/* ---------------- 磁力聚合（Anime Garden 四源） ---------------- */

function ag_provider_name(string $p): string {
    static $map = ['dmhy' => '动漫花园', 'mikan' => '蜜柑计划', 'moe' => '萌番组', 'ani' => 'ANi'];
    return $map[$p] ?? $p;
}

/** 资源去重键：优先 info hash，其次 provider + providerId */
function ag_item_key(array $it): string {
    $m = (string)($it['magnet'] ?? '');
    if (preg_match('#btih:([a-z0-9]+)#i', $m, $mm)) return strtolower($mm[1]);
    $id = (string)($it['providerId'] ?? $it['id'] ?? '');
    if ($id !== '') return (string)($it['provider'] ?? '') . '|' . $id;
    return md5(json_encode($it));
}

/**
 * 并发查四个源。
 *
 * Anime Garden 不指定 provider 时虽然也是全源，但按发布时间排序，
 * 热门番第一页几乎被动漫花园刷屏。这里显式分源查询，再由调用方均衡合并。
 */
function ag_multi_fetch(string $wd, int $page, int $limit): array {
    $providers = ['dmhy', 'mikan', 'moe', 'ani'];
    $mh = curl_multi_init();
    $handles = [];

    foreach ($providers as $p) {
        $qs = http_build_query([
            'search'   => $wd,
            'page'     => $page,
            'pageSize' => $limit,
            'provider' => $p,
        ]);
        $ch = curl_init('https://api.animes.garden/resources?' . $qs);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS      => 3,
            CURLOPT_TIMEOUT        => 12,
            CURLOPT_CONNECTTIMEOUT => 6,
            CURLOPT_ENCODING       => '',
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => ['Accept: application/json'],
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[$p] = $ch;
    }

    $running = null;
    do {
        curl_multi_exec($mh, $running);
        if ($running) curl_multi_select($mh, 0.2);
    } while ($running > 0);

    $out = [];
    foreach ($handles as $p => $ch) {
        $body = curl_multi_getcontent($ch);
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        $d = $body ? json_decode($body, true) : null;
        if (!is_array($d) || !is_array($d['resources'] ?? null)) {
            $out[$p] = ['ok' => false, 'items' => [], 'more' => false];
            continue;
        }

        $items = [];
        foreach ($d['resources'] as $it) {
            if (is_array($it)) $items[] = $it;
        }
        $out[$p] = [
            'ok'    => true,
            'items' => $items,
            'more'  => !(bool)($d['pagination']['complete'] ?? true),
        ];
    }

    curl_multi_close($mh);
    return $out;
}

/**
 * 轮流从各源取一条，保证单页里四个源都能出现；
 * 取满后再按发布时间倒序展示。
 */
function ag_balanced_pick(array $buckets, int $limit): array {
    $queues = [];
    foreach ($buckets as $p => $b) {
        if (!empty($b['items'])) $queues[$p] = array_values($b['items']);
    }

    $picked = [];
    $seen = [];
    while (count($picked) < $limit && $queues) {
        $progress = false;
        foreach (array_keys($queues) as $p) {
            if (count($picked) >= $limit) break;

            $it = array_shift($queues[$p]);
            if (!is_array($it)) {
                unset($queues[$p]);
                continue;
            }
            $progress = true;

            $key = ag_item_key($it);
            if (isset($seen[$key])) {
                if (!$queues[$p]) unset($queues[$p]);
                continue;
            }

            $seen[$key] = true;
            $picked[] = $it;
            if (!$queues[$p]) unset($queues[$p]);
        }
        if (!$progress) break;
    }

    usort($picked, function ($a, $b) {
        return strcmp((string)($b['createdAt'] ?? ''), (string)($a['createdAt'] ?? ''));
    });
    return $picked;
}

/* ---------------- 路由 ---------------- */
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$action = $_GET['action'] ?? '';
// 支持 /api/list 也支持 /api/index.php?action=list
if (!$action) {
    if (preg_match('#/list$#', $uri))        $action = 'list';
    elseif (preg_match('#/detail$#', $uri))  $action = 'detail';
    elseif (preg_match('#/proxy$#', $uri))   $action = 'proxy';
    elseif (preg_match('#/resolve$#', $uri)) $action = 'resolve';
    elseif (preg_match('#/alt$#', $uri))     $action = 'alt';
    elseif (preg_match('#/ping$#', $uri))    $action = 'ping';
}

switch ($action) {
    case 'ping':
        out_json(['ok' => true, 'upstream' => 'girigiri', 'php' => PHP_VERSION]);

    /**
     * 磁力资源搜索（Anime Garden：动漫花园 / 蜜柑计划 / 萌番组 / ANi 聚合）。
     *
     * 这里只做 BT 资源索引，不参与播放链路：
     *   wd    关键词（默认用番剧名）
     *   pg    页码，从 1 开始
     *   limit 每页条数，1-60
     */
    case 'ag': {
        $wd = trim((string)($_GET['wd'] ?? ''));
        if ($wd === '') out_json(['ok' => false, 'error' => 'wd required'], 400);
        $page  = max(1, (int)($_GET['pg'] ?? 1));
        $limit = min(60, max(1, (int)($_GET['limit'] ?? 24)));

        $ck = 'ag4_' . md5($wd . '|' . $page . '|' . $limit);
        $hit = list_cache_get($ck, 600);
        if ($hit !== null) out_json($hit);

        $buckets = ag_multi_fetch($wd, $page, $limit);

        $okCount = 0;
        $more = false;
        foreach ($buckets as $b) {
            if (!empty($b['ok'])) $okCount++;
            if (!empty($b['more'])) $more = true;
        }
        if ($okCount === 0) out_json(['ok' => false, 'error' => 'upstream failed'], 502);

        $items = [];
        foreach (ag_balanced_pick($buckets, $limit) as $it) {
            $size = (float)($it['size'] ?? 0);
            if ($size >= 1073741824)      $sizeText = round($size / 1073741824, 1) . ' GB';
            elseif ($size >= 1048576)     $sizeText = round($size / 1048576) . ' MB';
            elseif ($size > 0)            $sizeText = round($size / 1024) . ' KB';
            else                          $sizeText = '';

            $created  = (string)($it['createdAt'] ?? '');
            $provider = (string)($it['provider'] ?? '');

            $items[] = [
                'id'           => (string)($it['id'] ?? ''),
                'title'        => (string)($it['title'] ?? ''),
                'type'         => (string)($it['type'] ?? ''),
                'fansub'       => (string)($it['fansub']['name'] ?? ''),
                'size'         => $size,
                'sizeText'     => $sizeText,
                'magnet'       => (string)($it['magnet'] ?? ''),
                'href'         => (string)($it['href'] ?? ''),
                'time'         => $created !== '' ? substr($created, 0, 10) : '',
                'provider'     => $provider,
                'providerName' => ag_provider_name($provider),
            ];
        }

        $out = [
            'ok'    => true,
            'wd'    => $wd,
            'page'  => $page,
            'more'  => $more,
            'items' => $items,
        ];
        list_cache_set($ck, $out);
        out_json($out);
    }

    /**
     * 分类字典。
     *
     * 前端筛选栏要显示哪些分类，从这里取，避免两边各写一份。
     * 目前只有国漫（dmghg）有分类过滤能力。
     */
    case 'cats': {
        $src = (string)($_GET['src'] ?? '');
        if ($src === 'dmghg') {
            out_json(['ok' => true, 'src' => 'dmghg', 'cats' => DMGHG_CATS]);
        }
        out_json(['ok' => true, 'src' => $src, 'cats' => []]);
    }

    case 'list': {
        $page  = max(1, (int)($_GET['pg'] ?? 1));
        $limit = min(100, max(1, (int)($_GET['limit'] ?? 24)));

        /**
         * 数据源分流：
         *   src=pk → 片库（4k01.pianku.online）国创分类，LX-4K 线路
         *   src=mj → 洛雪聚合源（国漫，mj/jl/md/ik 四路合并）
         *   其他    → GiriGiri（日番 / 剧场版 / 真人番）
         */
        $src = (string)($_GET['src'] ?? '');

        /**
         * 首页顶部导航的美漫 / 特摄。
         *
         * 前端沿用现有的 t 通道，传 t=dmghg23（美漫）/ dmghg25（特摄）。
         * 这里转成 src=dmghg + ch，列表 / 详情 / 播放全部复用国漫链路，
         * 前端卡片、筛选、播放器都不用另写一套。
         */
        $tNav = (string)($_GET['t'] ?? '');
        if ($src === '' && preg_match('#^dmghg(\d+)$#', $tNav, $mNav)) {
            $src = 'dmghg';
            $_GET['ch'] = $mNav[1];
        }

        // 动漫共和国（国漫主力源，1101 部）
        if ($src === 'dmghg') {
            $dmWd = trim((string)($_GET['wd'] ?? ''));

            /**
             * 分类过滤。
             *
             * 上游 /pc/video/list 支持 type 参数（实测有效）：
             *   热血 184 / 战斗 404 / 搞笑 279 / 玄幻 196
             * 各家 total 不同，证明是真过滤。
             *
             * 空值或「全部」表示不过滤。
             */
            $dmType = trim((string)($_GET['type'] ?? $_GET['cls'] ?? ''));

            // 频道：默认国漫（21），美漫 23 / 特摄 25 由顶部导航传入
            $dmCh = (int)($_GET['ch'] ?? 0);
            if ($dmCh <= 0) $dmCh = (int)DMGHG_CH_GUOMAN;

            // 排序方式：空=默认最新更新，hits=榜单排行
            $dmOrderby = trim((string)($_GET['orderby'] ?? ''));

            /**
             * 服务端缓存：非搜索请求缓存 5 分钟。
             * 国漫列表实测 1351ms，命中后约 3ms。
             * 分类和排序不同要分开缓存，所以 typ/ord 进 key。
             */
            $ck = '';
            if ($dmWd === '') {
                $ck = list_cache_key([
                    's'   => 'dmghg',
                    'v'   => 2,
                    'ch'  => $dmCh,
                    'pg'  => $page,
                    'lim' => $limit,
                    'typ' => $dmType,
                    'ord' => $dmOrderby,
                ]);
                $hit = list_cache_get($ck, 1800);
                if ($hit) {
                    header('X-List-Cache: HIT');
                    out_json($hit);
                }
            }

            $res = dmghg_list($page, $limit, $dmWd, $dmType, $dmCh, $dmOrderby);

            // 上游搜索抖动时，《火旺》仍能稳定搜到
            $extra = $dmWd !== '' ? dmghg_search_extra($dmWd) : null;
            if ($extra) {
                if (!is_array($res)) $res = ['total' => 1, 'page' => $page, 'list' => []];
                if (!in_array($extra['id'], array_column($res['list'], 'id'), true)) {
                    array_unshift($res['list'], $extra);
                    $res['total'] = max(1, (int)$res['total'] + 1);
                }
            }

            if (!$res) {
                // 回源失败就用过期缓存顶着
                if ($ck !== '') {
                    $stale = list_cache_get($ck, 86400);
                    if ($stale) {
                        header('X-List-Cache: STALE');
                        out_json($stale);
                    }
                }
                out_json(['ok' => false, 'error' => '源站不可达'], 502);
            }

            if ($dmWd !== '' && !empty($res['list'])) {
                $res['list'] = sort_search_results($res['list'], $dmWd);
            }

            $payload = [
                'ok'        => true,
                'page'      => $page,
                'pagecount' => max(1, (int)ceil($res['total'] / max(1, $limit))),
                'total'     => $res['total'],
                'pageSize'  => $limit,
                'list'      => $res['list'],
            ];

            if ($ck !== '') {
                list_cache_set($ck, $payload);
                header('X-List-Cache: MISS');
            }

            out_json($payload);
        }

        if ($src === 'pk' || strpos((string)$id, 'pk__') === 0) {
            out_json(pk_list(
                $page,
                $limit,
                trim((string)($_GET['wd'] ?? ''))
            ));
        }
        if ($src === 'mj' || strpos((string)$id, 'mj__') === 0) {
            $res = lxyy_list($page, $limit, trim((string)($_GET['wd'] ?? '')));

            /**
             * 后台建池：不能在这里直接跑，因为 out_json 会 exit。
             * 先把响应发出去（fastcgi_finish_request），
             * 再让 PHP 继续把池子喂大。
             */
            $needBg = !empty($res['_bg_build']);
            unset($res['_bg_build']);

            if ($needBg && function_exists('fastcgi_finish_request')) {
                // 手动输出
                while (ob_get_level() > 0) ob_end_clean();
                http_response_code(200);
                header('Content-Type: application/json; charset=utf-8');
                header('Cache-Control: no-store');
                echo json_encode($res, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);

                // lxyy_bg_build 内部会调 fastcgi_finish_request（把响应发出去），再继续跑
                lxyy_bg_build(240);
                exit;
            }

            out_json($res);
        }

        $params = [
            'offset'  => ($page - 1) * $limit,
            'limit'   => $limit,
            'user_id' => '',
        ];
        if (!empty($_GET['wd']))      $params['vod_name']  = $_GET['wd'];
        if (!empty($_GET['t']))       $params['type_id']   = $_GET['t'];
        if (!empty($_GET['class']))   $params['vod_class'] = $_GET['class'];
        if (!empty($_GET['year']))    $params['vod_year']  = $_GET['year'];
        if (!empty($_GET['orderby'])) $params['orderby']   = $_GET['orderby'];

        $info = null;
        $cacheKey = '';

        /**
         * 服务端缓存：非搜索请求缓存 5 分钟。
         *
         * 日番列表实测 762ms，命中后约 3ms。
         * 切标签来回点的时候差别非常明显。
         *
         * 搜索（有 wd）不缓存：用户会反复改词，命中率低，
         * 而且搜「进击」再搜「进击的巨人」需要不同结果。
         */
        if (empty($_GET['wd'])) {
            $cacheKey = list_cache_key([
                's'      => 'giri',
                'pg'     => $page,
                'lim'    => $limit,
                't'      => (string)($_GET['t'] ?? ''),
                'cls'    => (string)($_GET['class'] ?? ''),
                'year'   => (string)($_GET['year'] ?? ''),
                'ord'    => (string)($_GET['orderby'] ?? ''),
            ]);

            $cachedPayload = list_cache_get($cacheKey, 1800);
            if ($cachedPayload) {
                // 命中缓存也要预热海报（可能是新进程，图还没在本地）
                $pf = [];
                foreach (($cachedPayload['list'] ?? []) as $r) {
                    if (!empty($r['pic'])) $pf[] = $r['pic'];
                }
                if ($pf && function_exists('fastcgi_finish_request')) {
                    while (ob_get_level() > 0) ob_end_clean();
                    http_response_code(200);
                    header('Content-Type: application/json; charset=utf-8');
                    header('Cache-Control: no-store');
                    header('X-List-Cache: HIT');
                    echo json_encode($cachedPayload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
                    img_prefetch($pf, 10);
                    exit;
                }
                out_json($cachedPayload);
            }
        }

        // 《火旺》不在 Giri，搜索命中时补一条 dmghg 条目
        $extra = dmghg_search_extra((string)($_GET['wd'] ?? ''));

        $info = giri_get('Vod/get_list', $params);
        if (!$info) {
            /**
             * 回源失败时，如果有旧缓存（哪怕过期）也先拿出来顶着。
             * 源站偶尔抽风，用户至少还能看到列表。
             */
            if ($cacheKey !== '') {
                $stale = list_cache_get($cacheKey, 86400);
                if ($stale) {
                    header('X-List-Cache: STALE');
                    out_json($stale);
                }
            }
            if ($extra) {
                out_json([
                    'ok'        => true,
                    'page'      => 1,
                    'pagecount' => 1,
                    'total'     => 1,
                    'pageSize'  => $limit,
                    'list'      => [$extra],
                ]);
            }
            out_json(['ok' => false, 'error' => '源站不可达'], 502);
        }

        $total = (int)($info['total'] ?? 0);
        $listRows = array_map('tidy', $info['rows'] ?? []);
        if ($extra) {
            $listRows = array_merge([$extra], $listRows);
            $total = max($total + 1, count($listRows));
        }
        if (!empty($_GET['wd']) && !empty($listRows)) {
            $listRows = sort_search_results($listRows, (string)$_GET['wd']);
        }

        // 先输出（out_json 会 exit，预热得在它之前排好）
        $payload = [
            'ok'        => true,
            'page'      => $page,
            'pagecount' => max(1, (int)ceil($total / $limit)),
            'total'     => $total,
            'pageSize'  => $limit,
            'list'      => $listRows,
        ];

        // 回源成功 → 写入缓存
        if ($cacheKey !== '') list_cache_set($cacheKey, $payload);

        $prefetch = [];
        foreach ($listRows as $r) {
            if (!empty($r['pic'])) $prefetch[] = $r['pic'];
        }

        /**
         * 日番备用源索引（.dmghg-cat.json）过期时，在后台重建。
         *
         * 为什么放在「日番列表」请求里：
         *   建索引要拉 dmghg 100+ 页，约 1 分钟，绝不能卡用户请求。
         *   列表接口本来就用了 fastcgi_finish_request 做后台预热，
         *   顺手把重建也丢到「响应发出之后」跑。
         *   用户常翻日番列表，索引就能自然保持新鲜。
         */
        $needCat = function_exists('dmghg_cat_stale') && dmghg_cat_stale();

        if (($prefetch || $needCat) && function_exists('fastcgi_finish_request')) {
            // 手动输出，然后交给后台继续跑
            while (ob_get_level() > 0) ob_end_clean();
            http_response_code(200);
            header('Content-Type: application/json; charset=utf-8');
            header('Cache-Control: no-store');
            header('X-List-Cache: MISS');
            echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);

            if ($prefetch) img_prefetch($prefetch, 10);
            if ($needCat) dmghg_cat_build();
            exit;
        }

        out_json($payload);
    }

    case 'detail': {
        $id = $_GET['id'] ?? '';
        // fast=1：只返回主源详情 + 主源分集，跳过所有备用源与关联推荐
        // 目的：把「点播放到进播放器」从 5-15 秒压到 100-300ms
        // 备用线路与关联由前端后续以 fast=0 静默补全
        $fast = !empty($_GET['fast']);

        if (!$id) out_json(['ok' => false, 'error' => '缺少 id'], 400);

        $src = (string)($_GET['src'] ?? '');

        // 动漫共和国详情（国漫主力源，1101 部）— 180 秒文件缓存 + 24h 兜底
        if ($src === 'dmghg' || strpos((string)$id, 'dmghg__') === 0) {
            $dck = list_cache_key(['d' => 'dmghg', 'id' => (string)$id, 'v' => 5]);
            if (empty($_GET['nocache'])) {
                $dhit = list_cache_get($dck, 180);
                if ($dhit) {
                    header('X-Detail-Cache: HIT');
                    out_json($dhit);
                }
            }
            $v = dmghg_detail((string)$id, !$fast);
            if (!$v) {
                $dstale = list_cache_get($dck, 86400);
                if ($dstale) {
                    header('X-Detail-Cache: STALE');
                    out_json($dstale);
                }
                out_json(['ok' => false, 'error' => '无此片'], 404);
            }
            // fast 模式：跳过 giri / mc / lxyy 三条备用源，直接返回主源
            if ($fast) {
                $dpayload = ['ok' => true, 'vod' => $v, 'fast' => true];
                header('X-Detail-Fast: 1');
                out_json($dpayload);
            }

            // 双向补齐：若 GiriGiri 也有同片，自动合并为「南瓜源2 / 南瓜源3」
            // 备用源总预算 4 秒，慢源直接跳过
            $bkDeadline = microtime(true) + 4.0;

            $giriBackup = giri_backup_lines((string)($v['name'] ?? ''), (string)($v['year'] ?? ''));
            if ($giriBackup) {
                $base = count($v['lines']);
                foreach ($giriBackup as $bi => &$bl) {
                    $bl['from'] = '南瓜源' . ($base + $bi + 1);
                }
                unset($bl);
                $v['lines'] = array_merge($v['lines'], $giriBackup);
            }
            // 再挂一条 MacCMS 备用源（同上，编号往后接）
            $mcRemain = isset($bkDeadline) ? max(1.0, $bkDeadline - microtime(true)) : 3.0;
            $mcBackup = mc_backup_lines((string)($v['name'] ?? ''), (string)($v['year'] ?? ''), min(3.0, $mcRemain));
            if ($mcBackup) {
                $base = count($v['lines']);
                foreach ($mcBackup as $mi => &$ml) {
                    $ml['from'] = '南瓜源' . ($base + $mi + 1) . '（网卡的话用这个）';
                }
                unset($ml);
                $v['lines'] = array_merge($v['lines'], $mcBackup);
            } else {
                // MacCMS 无源（老番常被下架）：用洛雪补一条直连备用线路
                $lxRemain = isset($bkDeadline) ? max(1.0, $bkDeadline - microtime(true)) : 3.0;
                $lxBackup = lxyy_backup_lines((string)($v['name'] ?? ''), (string)($v['year'] ?? ''), min(3.0, $lxRemain));
                if ($lxBackup) {
                    $base = count($v['lines']);
                    foreach ($lxBackup as $li => &$ll) {
                        $ll['from'] = '南瓜源' . ($base + $li + 1) . '（老番兜底）';
                    }
                    unset($ll);
                    $v['lines'] = array_merge($v['lines'], $lxBackup);
                }
            }
            $dpayload = ['ok' => true, 'vod' => $v];
            list_cache_set($dck, $dpayload);
            header('X-Detail-Cache: MISS');
            out_json($dpayload);
        }

        // 片库详情（国创，LX-4K 线路）
        if ($src === 'pk' || strpos((string)$id, 'pk__') === 0) {
            // 前端传的是 pk__92020，剥掉前缀
            $rawId = preg_replace('#^pk__#', '', (string)$id);
            $v = pk_detail($rawId);
            if (!$v) out_json(['ok' => false, 'error' => '无此片'], 404);
            out_json(['ok' => true, 'vod' => $v]);
        }

        // 洛雪聚合源详情（国漫）
        if ($src === 'mj' || strpos((string)$id, 'mj__') === 0) {
            $v = lxyy_detail((string)$id);
            if (!$v) out_json(['ok' => false, 'error' => '无此片'], 404);
            out_json(['ok' => true, 'vod' => $v]);
        }

        $gck = list_cache_key(['d' => 'giri', 'id' => (string)$id]);
        if (empty($_GET['nocache'])) {
            $ghit = list_cache_get($gck, 180);
            if ($ghit) {
                header('X-Detail-Cache: HIT');
                out_json($ghit);
            }
        }

        $info = giri_get('Vod/get_detail', ['vod_id' => $id, 'user_id' => '']);
        if (!$info) {
            $gstale = list_cache_get($gck, 86400);
            if ($gstale) {
                header('X-Detail-Cache: STALE');
                out_json($gstale);
            }
            out_json(['ok' => false, 'error' => '无此番剧'], 404);
        }

        $v = tidy($info);
        $content = strip_tags_safe($info['vod_content'] ?? '');
        $blurb   = strip_tags_safe($info['vod_blurb'] ?? '');
        $v['content'] = ($content === $blurb) ? $content : trim($blurb . "\n\n" . $content);
        $v['blurb'] = '';
        $v['lines'] = parse_play($info['vod_play_from'] ?? '', $info['vod_play_url'] ?? '');



        // fast 模式：跳过 dmghg / mc / lxyy 三条备用源与 build_related()，只返回主源 + 分集
        if ($fast) {
            $gpayload = ['ok' => true, 'vod' => $v, 'fast' => true];
            header('X-Detail-Fast: 1');
            out_json($gpayload);
        }

        /**
         * 给日番挂一个 dmghg 备用源。
         *
         * 为什么加：
         *   GiriGiri 偶尔抽风或某些番缺集，用户只能干看着。
         *   dmghg 里日番覆盖很广，按片名搜一下大概率能命中同一部。
         *
         * 匹配策略见 dmghg_backup_lines() 的注释：
         *   两个站译名经常对不上（「第四季 Part 2」vs「act2 第二季 第2部分」），
         *   所以靠「年份 + 主体词」而不是字面重合。
         *   找不到就静默跳过，不影响主源。
         *
         * 编号要从主源的数量往后接，否则会撞名：
         *   主源已有 2 条（南瓜源1 · 繁体 / 南瓜源2）
         *   备用源应该是南瓜源3，不能也叫南瓜源2
         */
        // 备用源：总预算 4 秒。超时的源直接跳过，不让慢源拖累主详情返回
        $bkBudget = 4.0;
        $bkDeadline = microtime(true) + $bkBudget;

        $backupLines = dmghg_backup_lines((string)$v['name'], (string)$v['year']);
        if ($backupLines) {
            $base = count($v['lines']);
            foreach ($backupLines as $bi => &$bl) {
                $bl['from'] = '南瓜源' . ($base + $bi + 1);
            }
            unset($bl);
            $v['lines'] = array_merge($v['lines'], $backupLines);
        }

        // MacCMS 备用源：预算内才查
        $mcLines = [];
        if (microtime(true) < $bkDeadline) {
            $remain = max(1.0, $bkDeadline - microtime(true));
            $mcLines = mc_backup_lines((string)$v['name'], (string)$v['year'], min(3.0, $remain));
        }
        if ($mcLines) {
            $base = count($v['lines']);
            foreach ($mcLines as $mi => &$ml) {
                $ml['from'] = '南瓜源' . ($base + $mi + 1) . '（网卡的话用这个）';
            }
            unset($ml);
            $v['lines'] = array_merge($v['lines'], $mcLines);
        } elseif (microtime(true) < $bkDeadline) {
            $remain = max(1.0, $bkDeadline - microtime(true));
            $lxLines = lxyy_backup_lines((string)$v['name'], (string)$v['year'], min(3.0, $remain));
            if ($lxLines) {
                $base = count($v['lines']);
                foreach ($lxLines as $li => &$ll) {
                    $ll['from'] = '南瓜源' . ($base + $li + 1) . '（老番兜底）';
                }
                unset($ll);
                $v['lines'] = array_merge($v['lines'], $lxLines);
            }
        }

        /* ---- 推荐：优先用源站 vod_rel_vod，不够再按分类补 ---- */
        $v['related'] = build_related($info, (string)$v['id']);

        $gpayload = ['ok' => true, 'vod' => $v];
        list_cache_set($gck, $gpayload);
        header('X-Detail-Cache: MISS');
        out_json($gpayload);
    }

    /**
     * 洛雪4K 官方线路解析。
     *
     * 为什么单独一个 action：
     *   qlin 官采蓝光给的是一集一个 v.qq.com 页面链接，
     *   必须过 qlplayer 二次解析才拿到 m3u8。
     *   而且解析出的地址只有 15 秒有效期，不能提前批量算，
     *   只能用户点某一集时实时解析。
     *
     * 参数：url=<腾讯页面地址>
     * 返回：{ok:true, url:"https://img.ruyijx.com/m3u8/xxx.m3u8"}
     */
    /**
     * 查看解析器池状态（排错用）。
     *
     * GET ?action=lxpool             → 全部解析器
     * GET ?action=lxpool&code=qq     → 按腾讯排序后的结果
     */
    case 'lxpool': {
        $code = (string)($_GET['code'] ?? '');
        $ordered = lxp_order_parsers($code);

        $out = [];
        foreach ($ordered as $p) {
            $out[] = [
                'name'   => $p['name'],
                'kind'   => $p['kind'],
                'base'   => $p['base'],
                'flag'   => $p['flag'],
                'prefer' => lxp_parser_prefer($p, $code),
            ];
        }

        out_json([
            'ok'      => true,
            'code'    => $code,
            'count'   => count($out),
            'parsers' => $out,
        ]);
    }

    /**
     * 通用视频解析（B站 / 爱奇艺 / 芒果 / 腾讯 等平台的网页 → 真实媒体地址）
     *
     * 为什么需要：
     *   片库国创 147 部里 145 部是 bilibili 源，
     *   LX 的专线接口（ZX/LX1/LX-4K）只认 from=qq 的腾讯源，
     *   对 B站直接返回 web 壳或付费墙。
     *
     * 这个接口用 jx.lxyy.club 的公开 API（public.php），
     * 不需要按剧换令牌，传 browser 占位值就能换到地址。
     *
     * 参数：
     *   url    必填，平台播放页地址
     *   prefer 可选，优先线路名（ZX-1080 / LX2-1080）
     *
     * 返回：
     *   {ok:true, url:"...", format:"native|hls|web", interface:"...", lines:[...]}
     *   失败时 {ok:false, error:"..."}
     */
    case 'lxparse': {
        $url = trim((string)($_GET['url'] ?? ''));
        if ($url === '') out_json(['ok' => false, 'error' => '缺少 url'], 400);
        if (!preg_match('#^https?://#i', $url)) out_json(['ok' => false, 'error' => 'url 非法'], 400);

        $prefer = (string)($_GET['prefer'] ?? '');

        $r = lxp_resolve($url, $prefer, 25);

        if (!$r) {
            out_json([
                'ok'    => false,
                'error' => '该片源暂无可用解析线路',
                'code'  => lxp_detect_code($url),
            ], 502);
        }

        out_json([
            'ok'        => true,
            'url'       => $r['url'],
            'format'    => $r['format'],
            'interface' => $r['interface'],
            'code'      => $r['code'],
            'lines'     => $r['lines'],
        ]);
    }

    case 'resolve': {
        $target = (string)($_GET['url'] ?? '');
        if ($target === '') out_json(['ok' => false, 'error' => '缺少 url'], 400);

        /**
         * 片库（pk）：url 传 "vod-sid-nid"，走 LX-4K 四步链路。
         * 洛雪（mj）：url 传 v.qq.com 页面地址，走 qlplayer。
         */
        $src = (string)($_GET['src'] ?? '');

        /**
         * 动漫共和国：规格串 "dmghg|{id}|{play}|{part}"
         * 两步解析：play 接口拿 new-xxx → 解析成 m3u8
         */
        if (strpos($target, 'dmghg|') === 0) {
            $r = dmghg_play($target);
            if (!$r) out_json(['ok' => false, 'error' => '动漫共和国解析失败'], 502);

            /**
             * 把 http:// 的播放地址改成 https://。
             *
             * 实测 dmghg_play 返回的是：
             *   http://m3bkbfdm.hzhcbkj.cn/.../xxx.m3u8
             *
             * 我们的站点是 HTTPS，浏览器会按「混合内容」直接拦掉，
             * 表现为一直缓冲、DPlayer 直接给 video.src 赋值后报 MEDIA_ERR(4)。
             * 而同一个地址改成 https 完全可用（实测 200，41509B）。
             *
             * 分片本身在清单里就是 https，所以只改清单入口就够。
             */
            $forceHttps = function (string $u): string {
                if (stripos($u, 'http://') !== 0) return $u;
                return 'https://' . substr($u, 7);
            };

            $r['url'] = $forceHttps((string)$r['url']);
            if (is_array($r['lines'] ?? null)) {
                foreach ($r['lines'] as &$ln) {
                    if (!empty($ln['url'])) $ln['url'] = $forceHttps((string)$ln['url']);
                }
                unset($ln);
            }

            /**
             * 编码探测 + 上游声明的 vcodec。
             *
             * 实测《火旺》两条线路都是 H265（4K HEVC），
             * 桌面浏览器没解码器会黑屏，前端要提前提示。
             */
            $probe = probe_stream_codec($r['url']);

            $declaredCodec = '';
            foreach ($r['lines'] ?? [] as $ln) {
                $vc = strtolower(trim((string)($ln['vcodec'] ?? '')));
                if ($vc !== '') { $declaredCodec = $vc; break; }
            }
            if ($declaredCodec === 'h265' || $declaredCodec === 'hevc') {
                $probe['codec'] = 'h265';
            } elseif ($declaredCodec === 'h264' || $declaredCodec === 'avc') {
                $probe['codec'] = 'h264';
            }

            out_json([
                'ok'          => true,
                'url'         => $r['url'],
                'type'        => $r['type'],
                'interfaces'  => $r['lines'],
                'codec'       => $probe['codec'],
                'container'   => $probe['container'],
                'moovAtFront' => $probe['moov_at_front'] ?? true,
            ]);
        }

        if ($src === 'pk' || preg_match('#^\d+-\d+-\d+(\|[a-z0-9]+)?$#i', $target)) {
            $r = pk_lx_resolve($target, (string)($_GET['interface'] ?? ''));
            if (!$r) out_json(['ok' => false, 'error' => 'LX 解析失败，换一集试试'], 502);
            out_json([
                'ok'         => true,
                'url'        => $r['url'],
                'type'       => $r['format'],
                'interface'  => $r['interface'],
                'interfaces' => $r['interfaces'],
            ]);
        }

        if (!preg_match('#^https?://#i', $target)) out_json(['ok' => false, 'error' => 'url 非法'], 400);

        $m3u8 = qlp_resolve($target);
        if (!$m3u8) out_json(['ok' => false, 'error' => '解析失败，换一集或稍后重试'], 502);

        out_json(['ok' => true, 'url' => $m3u8, 'type' => 'm3u8']);
    }

    /**
     * 跨源备用线路。
     *
     * 参数：name=<片名> year=<年份> from=<pk|mj>
     * 返回：对方源的同名剧详情（含 lines），前端追加到线路列表。
     */
    case 'alt': {
        $name = trim((string)($_GET['name'] ?? ''));
        $year = (string)($_GET['year'] ?? '');
        $from = (string)($_GET['from'] ?? 'pk');
        if ($name === '') out_json(['ok' => false, 'error' => '缺少 name'], 400);

        $v = find_alt_source($name, $year, $from);
        if (!$v) out_json(['ok' => false, 'error' => '对方源没找到'], 404);
        out_json(['ok' => true, 'vod' => $v]);
    }

    /**
     * 图片缓存代理。
     *
     * 用法：?action=img&url=<源图地址>
     * 第一次回源并落盘，之后直接读本地 → 毫秒级。
     */
    case 'img': {
        $target = (string)($_GET['url'] ?? '');
        if ($target === '' || !preg_match('#^https?://#i', $target)) {
            header('Content-Type: image/gif');
            echo base64_decode('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
            exit;
        }
        // 清掉 ob，避免之前的输出混进图片
        while (ob_get_level() > 0) ob_end_clean();
        img_serve($target);
        exit;
    }

    case 'probe': {
        // 探测片源是否 faststart（moov 在前）。不是 faststart 的 mp4 必须先缓冲较多数据才能起播
        $target = $_GET['url'] ?? '';
        if (!$target) out_json(['ok' => false, 'error' => '缺少 url'], 400);
        if (!preg_match('#^https?://#i', $target)) out_json(['ok' => false, 'error' => 'url 非法'], 400);

        // HLS 走分片加载，不存在 faststart 问题
        if (preg_match('#\.m3u8?$#i', parse_url($target, PHP_URL_PATH) ?? '')) {
            out_json(['ok' => true, 'hls' => true, 'faststart' => true, 'need_buffer' => false]);
        }

        $r = http_get($target, ['Range: bytes=0-131071', 'Referer: ' . GIRI_SITE . '/'], 12);
        if (!$r) out_json(['ok' => false, 'error' => '不可达'], 502);

        // 万一返回的是播放列表
        if (stripos($r['type'], 'mpegurl') !== false || substr(ltrim($r['body']), 0, 7) === '#EXTM3U') {
            out_json(['ok' => true, 'hls' => true, 'faststart' => true, 'need_buffer' => false]);
        }

        $head = $r['body'];
        $moovPos = strpos($head, 'moov');
        $mdatPos = strpos($head, 'mdat');
        $fast = ($moovPos !== false && ($mdatPos === false || $moovPos < $mdatPos));
        out_json([
            'ok'          => true,
            'hls'         => false,
            'faststart'   => $fast,
            'type'        => $r['type'],
            'need_buffer' => !$fast,
        ]);
    }

    case 'proxy': {
        $target = $_GET['url'] ?? '';
        if (!$target) out_json(['ok' => false, 'error' => '缺少 url'], 400);
        if (!preg_match('#^https?://#i', $target)) out_json(['ok' => false, 'error' => 'url 非法'], 400);
        $ph = parse_url($target, PHP_URL_HOST) ?: '';
        if (preg_match('/^(localhost|127\.|0\.0\.0\.0)(:|$)/i', $ph)) {
            out_json(['ok' => false, 'error' => '不允许回环地址'], 403);
        }

        $upHeaders = build_upstream_headers($target);

        // 判断是否可能是播放列表：扩展名 / 路径关键字 / 查询串先判，后续再用 Content-Type 兜底
        $pathOnly = parse_url($target, PHP_URL_PATH) ?? '';
        $looksM3u8 = (strtolower((string)($_GET['type'] ?? '')) === 'hls')
            || (bool)preg_match('#\.m3u8?$#i', $pathOnly)
            || (bool)preg_match('#(/playlist|-hls\.php|\.m3u8(\?|$))#i', $target);

        // ---- 1) 播放列表：读全文并重写，带 30 秒本地热缓存（配合 prefetch 秒开） ----
        if ($looksM3u8) {
            $forceSegProxyReq = !empty($_GET['segproxy']);
            $m3u8CacheDir = __DIR__ . '/.m3u8-cache';
            if (!is_dir($m3u8CacheDir)) @mkdir($m3u8CacheDir, 0755, true);
            $m3u8CacheFile = $m3u8CacheDir . '/' . md5($target . '|' . ($forceSegProxyReq ? '1' : '0')) . '.m3u8';

            if (empty($_GET['nocache']) && is_file($m3u8CacheFile)) {
                $mt = @filemtime($m3u8CacheFile);
                if ($mt !== false && (time() - $mt) < 30) {
                    $cachedM3u8 = @file_get_contents($m3u8CacheFile);
                    if (is_string($cachedM3u8) && strlen($cachedM3u8) > 10) {
                        header('Content-Type: application/vnd.apple.mpegurl; charset=utf-8');
                        header('Content-Length: ' . strlen($cachedM3u8));
                        header('Cache-Control: private, max-age=30');
                        header('Access-Control-Allow-Origin: *');
                        header('X-M3u8-Cache: HIT');
                        echo $cachedM3u8;
                        exit;
                    }
                }
            }

            $r = http_get($target, $upHeaders, 15);
            if (!$r) {
                usleep(150000);
                $r = http_get($target, $upHeaders, 20);
            }
            if (!$r) out_json(['ok' => false, 'error' => '上游不可达'], 502);

            // 万一扩展名是 m3u8 但返回的是媒体文件，走流式
            if (stripos($r['type'], 'mpegurl') === false && substr(ltrim($r['body']), 0, 7) !== '#EXTM3U') {
                header('Content-Type: ' . ($r['type'] ?: 'application/octet-stream'));
                header('Content-Length: ' . strlen($r['body']));
                header('Access-Control-Allow-Origin: *');
                echo $r['body'];
                exit;
            }

            $forceSegProxy = should_force_seg_proxy((string)$r['body'], $forceSegProxyReq);
            $rewritten = rewrite_playlist($r['body'], $target, $forceSegProxy);
            @file_put_contents($m3u8CacheFile, $rewritten, LOCK_EX);
            if (mt_rand(1, 30) === 1) gcM3u8Cache($m3u8CacheDir);

            header('Content-Type: application/vnd.apple.mpegurl; charset=utf-8');
            header('Content-Length: ' . strlen($rewritten));
            header('Cache-Control: private, max-age=30');
            header('Access-Control-Allow-Origin: *');
            header('X-M3u8-Cache: MISS');
            echo $rewritten;
            exit;
        }

        // ---- 2) 其他（mp4 / ts / 图片）：流式直传 + 本地分片缓存 ----
        stream_proxy($target, $upHeaders);
        exit;
    }

    /**
     * media_proxy + VidKit 服务端预热接口：
     * 提前将下一集（或即将播放）的 m3u8 清单、AES 密钥及前 N 个分片拉入本地缓存，
     * 切集或起播时直接命中 .m3u8-cache / .key-cache / .seg-cache，大幅缩短黑屏时间。
     */
    case 'prefetch': {
        $target = (string)($_GET['url'] ?? '');
        if ($target === '' || !preg_match('#^https?://#i', $target)) {
            out_json(['ok' => false, 'error' => 'url 非法'], 400);
        }
        $ph = parse_url($target, PHP_URL_HOST) ?: '';
        if (preg_match('/^(localhost|127\.|0\.0\.0\.0)(:|$)/i', $ph)) {
            out_json(['ok' => false, 'error' => '不允许回环地址'], 403);
        }
        $count = max(1, min(4, (int)($_GET['count'] ?? 3)));
        $forceSegProxyReq = !empty($_GET['segproxy']);
        $upHeaders = build_upstream_headers($target);

        $segCacheDir = __DIR__ . '/.seg-cache';
        $keyCacheDir = __DIR__ . '/.key-cache';
        $m3u8CacheDir = __DIR__ . '/.m3u8-cache';
        if (!is_dir($segCacheDir)) @mkdir($segCacheDir, 0755, true);
        if (!is_dir($keyCacheDir)) @mkdir($keyCacheDir, 0755, true);
        if (!is_dir($m3u8CacheDir)) @mkdir($m3u8CacheDir, 0755, true);

        $pathOnly = parse_url($target, PHP_URL_PATH) ?? '';
        $looksM3u8 = (bool)preg_match('#\.m3u8?$#i', $pathOnly);
        $segUrls = [];
        $keyUrls = [];

        if ($looksM3u8) {
            $r = http_get($target, $upHeaders, 10);
            if (!$r || substr(ltrim((string)$r['body']), 0, 7) !== '#EXTM3U') {
                out_json(['ok' => false, 'error' => '清单预热失败'], 502);
            }
            $body = (string)$r['body'];
            $forceSegProxy = should_force_seg_proxy($body, $forceSegProxyReq);
            $rewritten = rewrite_playlist($body, $target, $forceSegProxy);
            $m3u8CacheFile = $m3u8CacheDir . '/' . md5($target . '|' . ($forceSegProxyReq ? '1' : '0')) . '.m3u8';
            @file_put_contents($m3u8CacheFile, $rewritten, LOCK_EX);

            // 解析绝对地址辅助
            $dirPath = substr($pathOnly, 0, strrpos($pathOnly, '/') + 1);
            $scheme  = parse_url($target, PHP_URL_SCHEME) ?: 'https';
            $dirAbs  = $scheme . '://' . $ph . $dirPath;
            $absFn = function (string $raw) use ($dirAbs, $scheme, $ph): string {
                $raw = trim($raw);
                if ($raw === '') return '';
                if (preg_match('#^https?://#i', $raw)) return $raw;
                if (str_starts_with($raw, '//')) return $scheme . ':' . $raw;
                if (str_starts_with($raw, '/')) return $scheme . '://' . $ph . $raw;
                return $dirAbs . $raw;
            };

            // 若是主清单（含子 m3u8），深入第一条子清单再取前 N 个分片
            $subPlaylist = '';
            foreach (preg_split("/\r?\n/", $body) as $ln) {
                $t = trim($ln);
                if ($t === '') continue;
                if ($t[0] === '#') {
                    if (stripos($t, '#EXT-X-KEY') === 0 && preg_match('/URI="([^"]+)"/', $t, $km)) {
                        $ku = $absFn($km[1]);
                        if ($ku !== '' && !in_array($ku, $keyUrls, true)) $keyUrls[] = $ku;
                    }
                    continue;
                }
                $au = $absFn($t);
                if (preg_match('#\.m3u8?(\?|$)#i', $au)) {
                    if ($subPlaylist === '') $subPlaylist = $au;
                    continue;
                }
                $segUrls[] = $au;
                if (count($segUrls) >= $count) break;
            }

            if (!$segUrls && $subPlaylist !== '') {
                $subHeaders = build_upstream_headers($subPlaylist);
                $sr = http_get($subPlaylist, $subHeaders, 10);
                if ($sr && substr(ltrim((string)$sr['body']), 0, 7) === '#EXTM3U') {
                    $sBody = (string)$sr['body'];
                    $sForce = should_force_seg_proxy($sBody, $forceSegProxyReq);
                    $sRewritten = rewrite_playlist($sBody, $subPlaylist, $sForce);
                    $sCacheFile = $m3u8CacheDir . '/' . md5($subPlaylist . '|' . ($forceSegProxyReq ? '1' : '0')) . '.m3u8';
                    @file_put_contents($sCacheFile, $sRewritten, LOCK_EX);

                    $sPath = parse_url($subPlaylist, PHP_URL_PATH) ?? '';
                    $sHost = parse_url($subPlaylist, PHP_URL_HOST) ?: $ph;
                    $sScheme = parse_url($subPlaylist, PHP_URL_SCHEME) ?: 'https';
                    $sDir = $sScheme . '://' . $sHost . substr($sPath, 0, strrpos($sPath, '/') + 1);
                    $sAbs = function (string $raw) use ($sDir, $sScheme, $sHost): string {
                        $raw = trim($raw);
                        if ($raw === '') return '';
                        if (preg_match('#^https?://#i', $raw)) return $raw;
                        if (str_starts_with($raw, '//')) return $sScheme . ':' . $raw;
                        if (str_starts_with($raw, '/')) return $sScheme . '://' . $sHost . $raw;
                        return $sDir . $raw;
                    };
                    foreach (preg_split("/\r?\n/", $sBody) as $ln) {
                        $t = trim($ln);
                        if ($t === '') continue;
                        if ($t[0] === '#') {
                            if (stripos($t, '#EXT-X-KEY') === 0 && preg_match('/URI="([^"]+)"/', $t, $km)) {
                                $ku = $sAbs($km[1]);
                                if ($ku !== '' && !in_array($ku, $keyUrls, true)) $keyUrls[] = $ku;
                            }
                            continue;
                        }
                        $segUrls[] = $sAbs($t);
                        if (count($segUrls) >= $count) break;
                    }
                }
            }
        } else {
            $segUrls[] = $target;
        }

        // 并发预热未命中的 key 与分片
        $jobs = [];
        $alreadyCached = 0;
        foreach ($keyUrls as $ku) {
            $kf = $keyCacheDir . '/' . md5($ku) . '.bin';
            if (is_file($kf) && (time() - (@filemtime($kf) ?: 0)) < 3600 && (@filesize($kf) ?: 0) > 0) {
                $alreadyCached++;
            } else {
                $jobs[] = ['url' => $ku, 'file' => $kf, 'isKey' => true];
            }
        }
        foreach ($segUrls as $su) {
            $sf = $segCacheDir . '/' . md5($su) . '.bin';
            if (is_file($sf) && (@filesize($sf) ?: 0) > 0) {
                @touch($sf);
                $alreadyCached++;
            } else {
                $jobs[] = ['url' => $su, 'file' => $sf, 'isKey' => false];
            }
        }

        $warmed = 0;
        if ($jobs) {
            $mh = curl_multi_init();
            $handles = [];
            foreach ($jobs as $idx => $job) {
                $ch = curl_init($job['url']);
                curl_setopt_array($ch, [
                    CURLOPT_RETURNTRANSFER  => true,
                    CURLOPT_FOLLOWLOCATION  => true,
                    CURLOPT_MAXREDIRS       => 3,
                    CURLOPT_CONNECTTIMEOUT  => 5,
                    CURLOPT_TIMEOUT         => 10,
                    CURLOPT_LOW_SPEED_LIMIT => 10240,
                    CURLOPT_LOW_SPEED_TIME  => 6,
                            CURLOPT_SSL_VERIFYPEER  => false,
                    CURLOPT_SSL_VERIFYHOST  => false,
                    CURLOPT_USERAGENT       => USER_AGENT,
                    CURLOPT_HTTPHEADER      => build_upstream_headers($job['url']),
                ]);
                curl_multi_add_handle($mh, $ch);
                $handles[$idx] = $ch;
            }
            $running = null;
            do {
                $mrc = curl_multi_exec($mh, $running);
                if ($running > 0) curl_multi_select($mh, 0.2);
            } while ($running > 0 && $mrc === CURLM_OK);

            foreach ($handles as $idx => $ch) {
                $job = $jobs[$idx];
                $err = curl_errno($ch);
                $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
                $body = ($err === 0 && $code >= 200 && $code < 300) ? curl_multi_getcontent($ch) : false;
                curl_multi_remove_handle($mh, $ch);
                if (PHP_VERSION_ID < 80000) curl_close($ch);

                if (is_string($body) && strlen($body) > 0 && strlen($body) <= 8 * 1024 * 1024) {
                    if (!$job['isKey']) {
                        $body = strip_png_header($body);
                        $fb = ltrim(substr($body, 0, 16));
                        if (strlen($body) < 512 || ($fb !== '' && in_array($fb[0], ['<', '{', '[', '#'], true))) {
                            continue;
                        }
                    }
                    $tmp = $job['file'] . '.tmp.' . getmypid() . '.' . mt_rand(1000, 9999);
                    if (@file_put_contents($tmp, $body) !== false) {
                        @rename($tmp, $job['file']);
                        $warmed++;
                    } else {
                        @unlink($tmp);
                    }
                }
            }
            curl_multi_close($mh);
            if ($warmed > 0) gcSegCache($segCacheDir);
        }

        out_json([
            'ok'     => true,
            'warmed' => $warmed,
            'cached' => $alreadyCached,
            'total'  => count($keyUrls) + count($segUrls),
        ]);
    }

    default:
        out_json(['ok' => false, 'error' => 'no route', 'uri' => $uri], 404);
}

/**
 * 流式转发：边收边发，不把整个文件读进内存。
 * 透传 Range / Content-Range / Content-Length，保证 mp4 能拖动进度条。
 *
 * 【关键优化】源站 CDN（Cloudflare）对 Range 请求有个坑：
 *   Range: bytes=0-        （开放式）→ 只给 1MB
 *   Range: bytes=0-4194303 （4MB）   → 也只给 1MB
 *   Range: bytes=0-8388607 （8MB）   → 给满 8MB
 * 实测 1MB 块 461 KB/s，8MB 块 758 KB/s，16MB 块 852 KB/s。
 * 所以这里不照抄浏览器的 Range，而是自己按 16MB 窗口向上去取，
 * 再把字节流吐给浏览器。浏览器侧仍然是正常的 206 + Content-Range。
 */
/**
 * 按目标域名构造上游请求头（media_proxy 自定义头透传规则）。
 */
function build_upstream_headers(string $target): array {
    $ph = parse_url($target, PHP_URL_HOST) ?: '';
    $upHeaders = ['Accept: */*'];
    if (stripos($ph, 'girigiri') !== false) {
        $upHeaders[] = 'Referer: ' . GIRI_SITE . '/';
        $upHeaders[] = 'Origin: ' . GIRI_SITE;
    } elseif (stripos($ph, 'tc.qq.com') !== false || stripos($ph, 'qq.com') !== false) {
        $upHeaders[] = 'Accept-Encoding: identity';
    } elseif (stripos($ph, 'bilivideo') !== false || stripos($ph, 'hdslb') !== false) {
        $upHeaders[] = 'Referer: https://www.bilibili.com/';
    } elseif (stripos($ph, 'mujizybf') !== false || stripos($ph, 'jimaoys') !== false) {
        $upHeaders[] = 'Referer: ' . $target;
    }
    return $upHeaders;
}

/**
 * 反向判断清单分片是否必须走服务端代理（非标准扩展名一律走代理以纠正 Content-Type/CORS）。
 */
function should_force_seg_proxy(string $m3u8Body, bool $forceReq = false): bool {
    if ($forceReq) return true;
    foreach (preg_split("/\r?\n/", $m3u8Body) as $_ln) {
        $_t = trim($_ln);
        if ($_t === '' || $_t[0] === '#') continue;
        $_path = (string)parse_url($_t, PHP_URL_PATH);
        $_ext = strtolower(pathinfo($_path, PATHINFO_EXTENSION));
        $stdExt = in_array($_ext, ['ts', 'm2ts', 'm4s', 'mp4', 'aac', 'm4a'], true);
        return !$stdExt;
    }
    return false;
}

/**
 * 剥离伪装 PNG 头（89 50 4E 47 ... IEND+8 后为 MPEG-TS 0x47）。
 */
function strip_png_header(string $raw): string {
    if (strlen($raw) > 200 && substr($raw, 0, 4) === "\x89PNG") {
        $iendPos = strpos($raw, "IEND");
        if ($iendPos !== false && $iendPos < 8192 && strlen($raw) > $iendPos + 8) {
            $off = $iendPos + 8;
            if (ord($raw[$off]) === 0x47) {
                return substr($raw, $off);
            }
        }
    }
    return $raw;
}

function gcM3u8Cache(string $dir, int $maxAge = 120): void {
    if (!is_dir($dir)) return;
    $now = time();
    foreach (glob($dir . '/*.m3u8') ?: [] as $f) {
        $mt = @filemtime($f);
        if ($mt !== false && ($now - $mt) > $maxAge) @unlink($f);
    }
}

function stream_proxy(string $url, array $upHeaders): void {
    $CHUNK = 16 * 1024 * 1024; // 上游单次取 16MB

    /**
     * AES 密钥本地缓存。
     *
     * ============ 为什么必须做 ============
     *
     * 实测《火旺》的源站对 key.bin 请求很不稳定：
     *   616ms / 832ms / 930ms 来回抖
     *
     * hls.js 每次加载清单都会请求一次 KEY，切换清晰度、
     * 拖动进度条、重试……都可能重复请求。
     * 移动端浏览器（尤其是夸克这类带自己内核的）解密开销更大，
     * KEY 一慢就会超时 → 连接断开 → 报 manifestParsingError
     * 或 bufferAppendError，表现为「转圈然后失败」。
     *
     * 密钥只有 16 字节且永不变化（同一个 key.bin URL 对应同一把钥匙），
     * 完全可以本地缓存。缓存 1 小时足够，源站换 key 时 URL 也会变。
     */
    $pathExt0 = strtolower(pathinfo(parse_url($url, PHP_URL_PATH) ?? '', PATHINFO_EXTENSION));
    $isKeyReq = ($pathExt0 === 'bin' || $pathExt0 === 'key'
        || stripos($url, '/key.') !== false);

    if ($isKeyReq) {
        $kdir = __DIR__ . '/.key-cache';
        if (!is_dir($kdir)) @mkdir($kdir, 0755, true);
        $kfile = $kdir . '/' . md5($url) . '.bin';

        $cached = null;
        if (is_file($kfile)) {
            $mt = @filemtime($kfile);
            if ($mt !== false && (time() - $mt) < 3600) {
                $cached = @file_get_contents($kfile);
            }
        }

        if (is_string($cached) && strlen($cached) > 0) {
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(200);
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($cached));
            header('Access-Control-Allow-Origin: *');
            header('Cache-Control: public, max-age=3600');
            header('X-Key-Cache: HIT');
            echo $cached;
            exit;
        }

        // 回源取一次，拿到就存
        $kc = curl_init($url);
        curl_setopt_array($kc, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_TIMEOUT        => 25,   // 源站抖动时给足时间
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => $upHeaders,
        ]);
        $kbody = curl_exec($kc);
        $kcode = (int)curl_getinfo($kc, CURLINFO_HTTP_CODE);
        if (PHP_VERSION_ID < 80000) curl_close($kc);

        if (is_string($kbody) && strlen($kbody) > 0 && $kcode === 200) {
            @file_put_contents($kfile, $kbody, LOCK_EX);
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(200);
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($kbody));
            header('Access-Control-Allow-Origin: *');
            header('Cache-Control: public, max-age=3600');
            header('X-Key-Cache: MISS');
            echo $kbody;
            exit;
        }

        // 回源也失败 → 有旧缓存就用旧的顶着（解密大概率还能用）
        if (is_string($cached) && strlen($cached) > 0) {
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(200);
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($cached));
            header('Access-Control-Allow-Origin: *');
            header('X-Key-Cache: STALE');
            echo $cached;
            exit;
        }

        while (ob_get_level() > 0) { ob_end_clean(); }
        http_response_code(502);
        header('Access-Control-Allow-Origin: *');
        echo 'key fetch failed';
        exit;
    }

    /**
     * ============ 分片本地缓存 ============
     *
     * 实测：香港服务器回源拉一个分片要 1.8 秒（630KB/s），
     * 而且每个用户、每次拖动都要重新拉一遍。
     *
     * 分片是 immutable 的（URL 里带时间戳，内容永不变化），
     * 完全可以缓存到服务器本地：
     *   第一个人看过 → 存本地
     *   之后所有人 / 拖动回去 → 直接读本地文件，50ms 内返回
     *
     * 用 LRU 淘汰：文件数超过上限就删最旧的，避免撑爆磁盘。
     *
     * ★★ 当前状态：已关闭 ★★
     *
     * 用户反馈「加缓存后音画不同步」。字节对比显示缓存内容
     * 与源站完全一致（md5 相同），但缓存命中和未命中的
     * Nginx 缓冲策略不同（X-Accel-Buffering yes vs no），
     * 可能让 hls.js 收到分片的时间点错乱。
     *
     * 先关掉恢复稳定，代码全部保留。要重新启用把下面改成 true。
     */
    $segCacheEnabled = true;

    $segCacheDir = __DIR__ . '/.seg-cache';
    // 目录不存在就创建（KEY 缓存同理）
    if (!is_dir($segCacheDir)) @mkdir($segCacheDir, 0755, true);
    $segCacheKey = md5($url);
    $segCacheFile = $segCacheDir . '/' . $segCacheKey . '.bin';
    $segCacheHit = false;
    $segCacheFh = null;
    // 只在请求完整分片时写缓存；部分区间（Range midpoint）不写
    $segCacheWritable = true;   // Range 解析后再修正

    // 解析客户端想要的区间
    $clientRange = $_SERVER['HTTP_RANGE'] ?? '';
    $start = 0;
    $end = null;        // null = 到文件末尾
    $total = null;      // 文件总长（拿不到就未知）

    if ($clientRange && preg_match('/bytes=(\d+)-(\d*)/', $clientRange, $m)) {
        $start = (int)$m[1];
        if ($m[2] !== '') $end = (int)$m[2];
    }

    /**
     * ============ HLS 分片快速通道 ============
     *
     * 客户端未带 Range 头（绝大多数 HLS 分片，如《火旺》支付宝图床分片、
     * 伪装 png/pdf 分片、Giri 代理兜底分片）时：
     *   1. 跳过多余的 HEAD 往返请求，直接一次 GET 边收边发（延迟减半）；
     *   2. 自动剥离伪装 PNG 头（89 50 4E 47 ... IEND+8 后为 0x47），
     *      让夸克 / UC / Safari 原生播放器也能直接解码，不再黑屏；
     *   3. 关闭 CURLOPT_ENCODING，视频分片本身已压缩，避免 PHP 无谓解压开销。
     */
    $fastPathExt = strtolower(pathinfo(parse_url($url, PHP_URL_PATH) ?? '', PATHINFO_EXTENSION));
    $isMp4OrMkv  = in_array($fastPathExt, ['mp4', 'mkv', 'webm', 'mov', 'flv'], true);
    if ($clientRange === '' && !$isMp4OrMkv) {
        $isKeyOrSubFast = in_array($fastPathExt, ['bin', 'key', 'vtt', 'srt', 'webvtt', 'xml'], true)
            || stripos($url, '/key.') !== false
            || stripos($url, '.key') !== false;
        $fastCtype = $isKeyOrSubFast ? 'application/octet-stream'
            : ($fastPathExt === 'm4s' ? 'video/mp4'
            : ($fastPathExt === 'aac' ? 'audio/aac'
            : ($fastPathExt === 'm3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t')));

        // 1) media_proxy + VidKit 本地分片缓存命中：零回源、秒出、LRU 续期，且响应头与 MISS 完全一致
        if ($segCacheEnabled && !$isKeyOrSubFast && is_file($segCacheFile)) {
            $cachedSize = @filesize($segCacheFile);
            if ($cachedSize > 0) {
                @touch($segCacheFile); // 真 LRU：命中刷新活跃时间
                while (ob_get_level() > 0) { ob_end_clean(); }
                http_response_code(200);
                header('Content-Type: ' . $fastCtype);
                header('Content-Length: ' . $cachedSize);
                header('Access-Control-Allow-Origin: *');
                header('Access-Control-Expose-Headers: Content-Length, ETag, X-Seg-Cache');
                header('Cache-Control: public, max-age=86400, immutable');
                header('X-Accel-Buffering: no');
                header('X-Proxy-Fast: 1');
                        @readfile($segCacheFile);
                exit;
            }
        }

        // 边吐给浏览器边写临时缓存文件（已剥离 PNG 伪装头），完整后原子 rename
        $fastTmpFile = '';
        $fastCacheFh = null;
        if ($segCacheEnabled && !$isKeyOrSubFast && is_dir($segCacheDir)) {
            $fastTmpFile = $segCacheFile . '.tmp.' . getmypid() . '.' . mt_rand(1000, 9999);
            $fastCacheFh = @fopen($fastTmpFile, 'wb');
            if (!$fastCacheFh) { $fastCacheFh = null; $fastTmpFile = ''; }
        }

        $headChecked = $isKeyOrSubFast;
        $headBuf = '';
        $writtenBytes = 0;
        $strippedBytes = 0;
        $upExpectedLen = -1;
        $upStatusCode = 0;
        $maxCacheBytes = 12 * 1024 * 1024;
        $cacheAborted = false;
        $firstCleanByte = '';
        $headersSent = false;
        $sniffedM3u8 = false;
        $m3u8Buf = '';

        $emitFastHeaders = function () use (&$headersSent, $fastCtype) {
            if ($headersSent) return;
            $headersSent = true;
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(200);
            header('Content-Type: ' . $fastCtype);
            header('Access-Control-Allow-Origin: *');
            header('Access-Control-Expose-Headers: Content-Length, ETag, X-Seg-Cache');
            header('Cache-Control: public, max-age=86400, immutable');
            header('X-Accel-Buffering: no');
            header('X-Proxy-Fast: 1');
            @ini_set('output_buffering', '0');
            @ini_set('implicit_flush', '1');
            while (ob_get_level() > 0) { ob_end_flush(); }
            @ob_implicit_flush(true);
        };

        $writeClean = function (string $chunk) use (&$fastCacheFh, &$writtenBytes, $maxCacheBytes, &$cacheAborted, &$firstCleanByte, &$sniffedM3u8, &$m3u8Buf, $emitFastHeaders, $isKeyOrSubFast) {
            $n = strlen($chunk);
            if ($n === 0) return;
            if ($firstCleanByte === '') {
                $trimmed = ltrim($chunk);
                if ($trimmed !== '') {
                    $firstCleanByte = $trimmed[0];
                    // 无扩展名直链实际返回了 #EXTM3U 清单：缓冲全文并重写，避免误吐 video/mp2t
                    if (!$isKeyOrSubFast && substr($trimmed, 0, 7) === '#EXTM3U') {
                        $sniffedM3u8 = true;
                        $cacheAborted = true;
                    }
                }
            }
            if ($sniffedM3u8) {
                if (strlen($m3u8Buf) < 2 * 1024 * 1024) $m3u8Buf .= $chunk;
                return;
            }
            $emitFastHeaders();
            echo $chunk;
            @flush();
            if ($fastCacheFh && !$cacheAborted) {
                if ($writtenBytes + $n > $maxCacheBytes) {
                    $cacheAborted = true;
                } else {
                    @fwrite($fastCacheFh, $chunk);
                    $writtenBytes += $n;
                }
            }
        };

        $chFast = curl_init($url);
        curl_setopt_array($chFast, [
            CURLOPT_FOLLOWLOCATION  => true,
            CURLOPT_MAXREDIRS       => 4,
            CURLOPT_CONNECTTIMEOUT  => 6,
            CURLOPT_TIMEOUT         => 35,
            CURLOPT_LOW_SPEED_LIMIT => 10240,
            CURLOPT_LOW_SPEED_TIME  => 8,
            CURLOPT_TCP_KEEPALIVE   => 1,
            CURLOPT_SSL_VERIFYPEER  => false,
            CURLOPT_SSL_VERIFYHOST  => false,
            CURLOPT_USERAGENT       => USER_AGENT,
            CURLOPT_HTTPHEADER      => $upHeaders,
            CURLOPT_HEADERFUNCTION  => function ($c, $line) use (&$upExpectedLen) {
                if (preg_match('/^Content-Length:\s*(\d+)/i', trim($line), $cm)) {
                    $upExpectedLen = (int)$cm[1];
                }
                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION   => function ($c, $data) use (&$headChecked, &$headBuf, &$strippedBytes, $writeClean) {
                $len = strlen($data);
                if (connection_aborted()) return 0;
                if (!$headChecked) {
                    $headBuf .= $data;
                    if (strlen($headBuf) < 4) return $len;
                    if (substr($headBuf, 0, 4) !== "\x89PNG") {
                        $headChecked = true;
                        $writeClean($headBuf);
                        $headBuf = '';
                        return $len;
                    }
                    $iendPos = strpos($headBuf, "IEND");
                    if ($iendPos !== false && strlen($headBuf) > $iendPos + 8) {
                        $off = $iendPos + 8;
                        if (ord($headBuf[$off]) === 0x47) {
                            $strippedBytes = $off;
                            $headBuf = substr($headBuf, $off);
                        }
                        $headChecked = true;
                        $writeClean($headBuf);
                        $headBuf = '';
                        return $len;
                    }
                    if (strlen($headBuf) >= 8192) {
                        $headChecked = true;
                        $writeClean($headBuf);
                        $headBuf = '';
                    }
                    return $len;
                }
                $writeClean($data);
                return $len;
            },
        ]);
        curl_exec($chFast);
        $fastErr = curl_errno($chFast);
        $fastCode = (int)curl_getinfo($chFast, CURLINFO_HTTP_CODE);
        if (PHP_VERSION_ID < 80000) curl_close($chFast);

        if ($headBuf !== '' && ($fastCode === 0 || ($fastCode >= 200 && $fastCode < 300))) {
            $writeClean($headBuf);
            $headBuf = '';
        }

        // 若嗅探到无扩展名 M3U8 清单，补做 playlist 重写并以正确 MIME 输出
        if ($sniffedM3u8 && $m3u8Buf !== '') {
            if ($fastCacheFh) { @fclose($fastCacheFh); $fastCacheFh = null; }
            if ($fastTmpFile !== '') @unlink($fastTmpFile);
            $forceSegProxy = should_force_seg_proxy($m3u8Buf, !empty($_GET['segproxy']));
            $rewritten = rewrite_playlist($m3u8Buf, $url, $forceSegProxy);
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(200);
            header('Content-Type: application/vnd.apple.mpegurl; charset=utf-8');
            header('Content-Length: ' . strlen($rewritten));
            header('Cache-Control: private, max-age=30');
            header('Access-Control-Allow-Origin: *');
            echo $rewritten;
            exit;
        }

        // 上游未返回任何有效分片时，返回真实错误码而非假 200（防止手机浏览器无限缓冲）
        if (!$headersSent) {
            if ($fastCacheFh) { @fclose($fastCacheFh); $fastCacheFh = null; }
            if ($fastTmpFile !== '') @unlink($fastTmpFile);
            while (ob_get_level() > 0) { ob_end_clean(); }
            http_response_code(($fastCode >= 400 && $fastCode < 600) ? $fastCode : 502);
            header('Content-Type: text/plain; charset=utf-8');
            header('Access-Control-Allow-Origin: *');
            echo 'upstream segment error (' . ($fastCode ?: $fastErr) . ')';
            exit;
        }

        if ($fastCacheFh) {
            @fclose($fastCacheFh);
            $fastCacheFh = null;
            $lenOk = ($upExpectedLen <= 0) || (abs(($writtenBytes + $strippedBytes) - $upExpectedLen) <= 1024);
            // 拒绝缓存 HTML/JSON/M3U8 错误页或过短残片，防止污染 .seg-cache
            $bodyLooksValid = ($writtenBytes >= 512) && !in_array($firstCleanByte, ['<', '{', '[', '#'], true);
            if ($fastErr === 0 && $fastCode >= 200 && $fastCode < 300 && !connection_aborted() && !$cacheAborted && $bodyLooksValid && $lenOk) {
                @rename($fastTmpFile, $segCacheFile);
                if (mt_rand(1, 15) === 1) gcSegCache($segCacheDir);
            } else {
                @unlink($fastTmpFile);
            }
        }
        exit;
    }

    // 先 HEAD 一次拿总大小 + ETag（有些 CDN 不支持 HEAD，失败就继续）
    $headCh = curl_init($url);
    curl_setopt_array($headCh, [
        CURLOPT_NOBODY         => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_CONNECTTIMEOUT => 6,
        CURLOPT_TIMEOUT        => 10,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_USERAGENT      => USER_AGENT,
        CURLOPT_HTTPHEADER     => $upHeaders,
    ]);
    $upEtag = null;
    $upLastMod = null;
    curl_setopt($headCh, CURLOPT_HEADERFUNCTION, function ($c, $line) use (&$upEtag, &$upLastMod) {
        if (preg_match('/^ETag:\s*(.+)$/i', trim($line), $m)) $upEtag = trim($m[1]);
        if (preg_match('/^Last-Modified:\s*(.+)$/i', trim($line), $m)) $upLastMod = trim($m[1]);
        return strlen($line);
    });
    curl_exec($headCh);
    $cl = curl_getinfo($headCh, CURLINFO_CONTENT_LENGTH_DOWNLOAD);
    $ctype = curl_getinfo($headCh, CURLINFO_CONTENT_TYPE) ?: 'application/octet-stream';
    if (PHP_VERSION_ID < 80000) curl_close($headCh);
    if ($cl > 0) $total = (int)$cl;

    /**
     * ============ 分片缓存命中 ============
     *
     * 先看本地有没有完整缓存文件：
     *   有 → 直接从本地读，跳过整趟回源（1.8 秒 → 50ms）
     *   没有 → 走后面的流式下载，并顺便写缓存
     *
     * 只在「请求完整分片」时用缓存：
     *   浏览器 hls.js 一般请求 bytes=0-（整段），
     *   偶尔会请求中间区间（拖动），那部分不缓存也不命中。
     */
    // 只缓存中小体积 HLS 分片（<= 12MB），严禁缓存整部 MP4/MKV 国漫大文件（否则撑爆缓存并阻塞 Range 播放）
    $segCacheEligible = $segCacheEnabled && !$isMp4OrMkv && ($total === null || $total <= 12 * 1024 * 1024);
    $fullRange = ($start === 0 && ($end === null || ($total !== null && $end >= $total - 1)));
    if ($segCacheEligible && $fullRange && is_file($segCacheFile)) {
        $cachedSize = @filesize($segCacheFile);
        if ($cachedSize >= 512 && ($total === null || abs($cachedSize - $total) < 1024)) {
            $segCacheHit = true;
            $total = $cachedSize;
        }
    }
    // 只有完整且符合体积上限的分片请求才写缓存
    $segCacheWritable = $segCacheEligible && $fullRange && !$segCacheHit;

    /**
     * ETag / 304 支持。
     * 之前每次请求都回源，浏览器缓存完全没用上。
     * 这里用自己的稳定 ETag（基于 URL + 大小 + 区间），配合 If-None-Match 返回 304，
     * 重复请求同一个分片可以省掉整趟回源。
     */
    $myEtag = '"' . md5($url . '|' . ($total ?? '?') . '|' . $start . '-' . ($end ?? 'e')) . '"';

    $clientEtag = $_SERVER['HTTP_IF_NONE_MATCH'] ?? '';
    if ($clientEtag !== '' && strpos($clientEtag, $myEtag) !== false) {
        while (ob_get_level() > 0) { ob_end_clean(); }
        http_response_code(304);
        header('ETag: ' . $myEtag);
        header('Cache-Control: public, max-age=86400');
        header('Access-Control-Allow-Origin: *');
        exit;
    }

    // 客户端没给 end，就按到文件末尾处理
    $wantEnd = $end !== null ? $end : ($total !== null ? $total - 1 : null);

    /**
     * Content-Type 纠正。
     *
     * 有些源把 TS 分片伪装成 .pdf / .png，上游返回
     * image/png 或 application/pdf，hls.js 看到非视频类型会直接丢包，
     * 表现为黑屏 + 一直缓冲。
     *
     * 实测 dmghg《剑来》：
     *   分片 URL  https://v4-kling.kechuangai.com/.../0c116c30....png
     *   上游 ct   image/png
     *   实际内容  MPEG-TS（首字节 0x47）
     *
     * 只要扩展名是伪装类型，一律当 TS 分片处理。
     */
    $pathExt = strtolower(pathinfo(parse_url($url, PHP_URL_PATH) ?? '', PATHINFO_EXTENSION));
    $fakeExt = in_array($pathExt, ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'txt', 'json'], true);

    /**
     * AES 密钥和字幕不能当分片处理。
     *
     * 实测《火旺》的清单里有：
     *   #EXT-X-KEY:METHOD=AES-128,URI=".../key.bin"
     * 如果把这个请求的 Content-Type 改成 video/mp2t，
     * hls.js 可能不去把它当密钥用，解密失败，
     * 表现为拿到加密数据（首字节 0xb0 而不是 TS 的 0x47）。
     *
     * 所以 bin / key / vtt / srt 这些原样透传。
     */
    $isKeyOrSub = in_array($pathExt, ['bin', 'key', 'vtt', 'srt', 'webvtt', 'xml'], true)
        || stripos($url, '/key.') !== false
        || stripos($url, '.key') !== false;

    if ($isKeyOrSub) {
        // 密钥 / 字幕：原样透传，不要改
        $ctype = 'application/octet-stream';
    } elseif ($fakeExt) {
        $ctype = 'video/mp2t';
    } elseif (stripos($ctype, 'octet-stream') !== false) {
        if (in_array($pathExt, ['ts', 'm2ts'], true)) $ctype = 'video/mp2t';
        elseif ($pathExt === 'm4s' || $pathExt === 'mp4') $ctype = 'video/mp4';
        elseif ($pathExt === 'aac') $ctype = 'audio/aac';
        elseif ($pathExt === 'm3u8') $ctype = 'application/vnd.apple.mpegurl';
        else $ctype = 'video/mp2t';   // 无扩展名（如 /original）也是 TS
    } elseif (stripos($ctype, 'video/') === false
        && stripos($ctype, 'mpegurl') === false
        && stripos($ctype, 'audio/') === false) {
        // 其他错误类型（text/html、image/png 等）也按分片处理
        $ctype = 'video/mp2t';
    }

    // 发响应头
    while (ob_get_level() > 0) { ob_end_clean(); }

    $isPartial = ($clientRange !== '' && $total !== null);
    http_response_code($isPartial ? 206 : 200);
    header('Content-Type: ' . $ctype);
    header('Accept-Ranges: bytes');
    header('Access-Control-Allow-Origin: *');
    header('Access-Control-Expose-Headers: Content-Range, Accept-Ranges, Content-Length, ETag');
    header('ETag: ' . $myEtag);
    if ($upLastMod) header('Last-Modified: ' . $upLastMod);
    // ts 分片是不变内容，长缓存；mp4 用短缓存
    $isSeg = (bool)preg_match('#\.(ts|m4s|aac)$#i', parse_url($url, PHP_URL_PATH) ?? '');
    header('Cache-Control: ' . ($isSeg ? 'public, max-age=86400, immutable' : 'public, max-age=3600'));
    header('X-Accel-Buffering: no'); // Nginx 不要缓冲，边收边发
    header('X-Seg-Cache: ' . ($segCacheHit ? 'HIT' : ($segCacheWritable ? 'MISS' : 'BYPASS')));

    if ($isPartial && $total !== null) {
        $e = $wantEnd !== null ? $wantEnd : $total - 1;
        header("Content-Range: bytes {$start}-{$e}/{$total}");
        header('Content-Length: ' . ($e - $start + 1));
    } elseif ($total !== null) {
        header('Content-Length: ' . $total);
    }

    // 关掉 PHP 输出缓冲
    @ini_set('output_buffering', '0');
    @ini_set('implicit_flush', '1');
    while (ob_get_level() > 0) { ob_end_flush(); }
    @ob_implicit_flush(true);

    // 客户端想要的字节数（缓存命中和回源都要用）
    $needBytes = ($wantEnd !== null) ? ($wantEnd - $start + 1) : null;

    /**
     * ============ 缓存命中：直接吐本地文件 ============
     *
     * 已经在前面验证过文件完整，直接 readfile 输出，
     * 完全跳过回源。1.8 秒 → 50ms。
     */
    if ($segCacheHit) {
        @touch($segCacheFile);
        // 保持与 MISS 一致的 X-Accel-Buffering: no，避免 Nginx 缓冲策略差异引发音画不同步
        // 完整分片直接 readfile（PHP 内部高效分块，不走 PHP 循环）
        if ($start === 0 && ($needBytes === null || $needBytes >= $total)) {
            @readfile($segCacheFile);
        } else {
            // 极少见的区间请求：读出来切片
            $raw = @file_get_contents($segCacheFile);
            if ($raw !== false) {
                echo substr($raw, $start, $needBytes ?? PHP_INT_MAX);
            }
        }
        exit;
    }


    /**
     * 准备缓存文件句柄（边下边写）。
     * 先写临时文件，下载完整后 rename 成正式文件，
     * 避免中途失败留下半个坏文件被当成命中。
     */
    if ($segCacheEnabled && $segCacheWritable && is_dir($segCacheDir)) {
        $tmpFile = $segCacheFile . '.tmp.' . getmypid();
        $segCacheFh = @fopen($tmpFile, 'wb');
        if (!$segCacheFh) $segCacheFh = null;
    }

    // 按 16MB 窗口向上游拉，边拉边吐
    $pos = $start;
    $sentBytes = 0;

    $abort = false;

    while (true) {
        if ($needBytes !== null && $sentBytes >= $needBytes) break;
        if ($total !== null && $pos > $total - 1) break;

        $winEnd = $pos + $CHUNK - 1;
        if ($total !== null && $winEnd > $total - 1) $winEnd = $total - 1;
        if ($wantEnd !== null && $winEnd > $wantEnd) $winEnd = $wantEnd;

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_MAXREDIRS      => 3,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_TIMEOUT        => 0,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => array_merge($upHeaders, ["Range: bytes={$pos}-{$winEnd}"]),
            CURLOPT_ENCODING       => '',
            CURLOPT_WRITEFUNCTION  => function ($c, $data) use (&$sentBytes, &$abort, $needBytes, &$segCacheFh) {
                $len = strlen($data);
                if ($needBytes !== null) {
                    $left = $needBytes - $sentBytes;
                    if ($left <= 0) { $abort = true; return 0; }
                    if ($len > $left) $data = substr($data, 0, $left);
                    $len = strlen($data);
                }
                // 边下边写缓存（完整分片且 <= 12MB 才写，防止无扩展名 MP4 撑爆缓存）
                if ($segCacheFh) {
                    if ($sentBytes + $len <= 12 * 1024 * 1024) {
                        @fwrite($segCacheFh, $data);
                    } else {
                        @fclose($segCacheFh);
                        $segCacheFh = null;
                        @unlink($segCacheFile . '.tmp.' . getmypid());
                    }
                }
                echo $data;
                $sentBytes += $len;
                @flush();
                // 客户端断开就停
                if (connection_aborted()) { $abort = true; return 0; }
                return $len;
            },
        ]);
        curl_exec($ch);
        $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        if ($abort) break;
        // 416 / 4xx 表示越界，收工
        if ($code >= 400) break;
        // 这一窗没拿到数据，避免死循环
        if ($winEnd < $pos) break;
        $pos = $winEnd + 1;
    }

    /**
     * ============ 收尾：落盘缓存 + LRU 淘汰 ============
     */
    if ($segCacheFh) {
        @fclose($segCacheFh);
        $segCacheFh = null;
        $tmpFile = $segCacheFile . '.tmp.' . getmypid();
        // 只有完整下载才转正（大小对得上，或上游没给 total）
        $tmpSize = is_file($tmpFile) ? @filesize($tmpFile) : 0;
        if ($tmpSize > 0 && ($total === null || abs($tmpSize - $total) < 1024)) {
            @rename($tmpFile, $segCacheFile);
            gcSegCache($segCacheDir);
        } else {
            @unlink($tmpFile);
        }
    }

    exit;
}

/**
 * 分片缓存 LRU 淘汰。
 *
 * 缓存目录超过上限（默认 500 个文件）时，按修改时间排序，
 * 删掉最旧的一批，避免撑爆磁盘。
 *
 * 单个分片约 1MB，500 个 ≈ 500MB，可控。
 */
function gcSegCache(string $dir, int $maxFiles = 600, int $maxBytes = 536870912): void {
    if (!is_dir($dir)) return;
    $now = time();
    // 清理异常中断残留的 .tmp 临时文件（超过 5 分钟）
    foreach (glob($dir . '/*.tmp.*') ?: [] as $tf) {
        $tmt = @filemtime($tf);
        if ($tmt !== false && ($now - $tmt) > 300) @unlink($tf);
    }

    $files = glob($dir . '/*.bin');
    if (!$files) return;

    $items = [];
    $totalBytes = 0;
    foreach ($files as $f) {
        $sz = @filesize($f) ?: 0;
        $mt = @filemtime($f) ?: 0;
        $items[] = ['f' => $f, 'sz' => $sz, 'mt' => $mt];
        $totalBytes += $sz;
    }

    if (count($items) <= $maxFiles && $totalBytes <= $maxBytes) return;

    // 按活跃时间升序（最久未命中的先淘汰）
    usort($items, function ($a, $b) {
        return $a['mt'] <=> $b['mt'];
    });

    $remaining = count($items);
    foreach ($items as $it) {
        if ($remaining <= $maxFiles && $totalBytes <= $maxBytes) break;
        @unlink($it['f']);
        $remaining--;
        $totalBytes -= $it['sz'];
    }
}

/**
 * 把播放列表重写成「分片直连源站」的绝对地址。
 *
 * 为什么不再包一层 PHP 代理：
 *   实测源站 ts 分片带完整 CORS（allow-origin 反射任意 Origin），
 *   浏览器可以直接拉。而经 PHP 中转时：
 *     - 每个分片要占一个 PHP-FPM 进程 4~12 秒
 *     - 并发 4~6 个就把进程池打满 → 后续请求 502 → 播放器卡死
 *     - 带宽还只有 282 KB/s
 *   直连实测 1156 KB/s（4 倍），0 失败。
 *
 * 只有极少数不带 CORS 的源才需要回退到代理，用 $forceProxy 控制。
 */
function rewrite_playlist(string $text, string $baseUrl, bool $forceProxy = false): string {
    $pathOnly = parse_url($baseUrl, PHP_URL_PATH) ?: '';
    $dirPath = substr($pathOnly, 0, strrpos($pathOnly, '/') + 1);
    $scheme  = parse_url($baseUrl, PHP_URL_SCHEME) ?: 'https';
    $host    = parse_url($baseUrl, PHP_URL_HOST) ?: '';
    $dirAbs  = $scheme . '://' . $host . $dirPath;

    /**
     * 代理入口的完整路径。
     *
     * 之前用 basename(SCRIPT_NAME)，只得到 "index.php"。
     * 重写后的分片地址变成 "index.php?action=proxy&url=..."，
     * 浏览器会以「当前页面」为基准解析 —— 在 /#play/... 路径下
     * 拼成 https://nanguadm.top/index.php?... → 404。
     *
     * 改成带目录的绝对路径（/api/index.php）。
     */
    $scriptName = $_SERVER['SCRIPT_NAME'] ?? '/api/index.php';
    $self = ($scriptName !== '' && $scriptName !== false) ? $scriptName : '/api/index.php';

    $absolutize = function (string $raw) use ($dirAbs, $scheme, $host): string {
        $raw = trim($raw);
        if ($raw === '') return '';
        if (preg_match('#^https?://#i', $raw)) return $raw;
        if (str_starts_with($raw, '//')) return $scheme . ':' . $raw;
        if (str_starts_with($raw, '/')) return $scheme . '://' . $host . $raw;
        return $dirAbs . $raw;
    };

    $out = [];
    foreach (preg_split("/\r?\n/", $text) as $line) {
        $t = trim($line);
        if ($t === '') { $out[] = $line; continue; }

        if ($t[0] === '#') {
            // 子播放列表 / 密钥地址也要重写
            $out[] = preg_replace_callback('/URI="([^"]+)"/', function ($m) use ($absolutize, $self, $forceProxy) {
                $abs = $absolutize($m[1]);
                // 子清单仍走代理（它内部还要再重写），密钥同理
                return 'URI="' . $self . '?action=proxy&url=' . rawurlencode($abs) . '"';
            }, $t);
            continue;
        }

        $abs = $absolutize($t);

        // 分片（.ts / .m4s / .aac / .mp4）默认直连源站
        if (!$forceProxy) {
            $out[] = $abs;
        } else {
            $out[] = $self . '?action=proxy&url=' . rawurlencode($abs);
        }
    }
    return implode("\n", $out);
}

/**
 * 探测视频流的容器和编码。
 *
 * 为什么需要：
 *   部分国漫源是 MKV + H.265，桌面 Chrome/Edge 没有 HEVC 解码器，
 *   表现为黑屏、无报错、一直缓冲。用户不知道怎么回事。
 *
 * 做法：
 *   拉首个 64KB，看魔数判断容器，扫特征串判断编码。
 *   失败就当未知，不影响播放。
 *
 * @return array ['container'=>'mp4|mkv|hls|?', 'codec'=>'h264|h265|?', 'moov_at_front'=>bool]
 */
function probe_stream_codec(string $url, int $bytes = 65536): array {
    $out = ['container' => '?', 'codec' => '?', 'moov_at_front' => true];
    if ($url === '') return $out;

    // m3u8 不用探，前端按 HLS 处理
    if (strpos($url, '.m3u8') !== false) {
        return ['container' => 'hls', 'codec' => '?', 'moov_at_front' => true];
    }

    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => 8,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_USERAGENT      => USER_AGENT,
        CURLOPT_RANGE          => '0-' . ($bytes - 1),
        CURLOPT_HTTPHEADER     => ['Accept: */*'],
    ]);
    $body = curl_exec($ch);
    $code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    if (PHP_VERSION_ID < 80000) curl_close($ch);

    if (!is_string($body) || strlen($body) < 16) return $out;

    $head = substr($body, 0, 16);

    // MKV：EBML 头 1A 45 DF A3
    if (substr($head, 0, 4) === "\x1a\x45\xdf\xa3") {
        $out['container'] = 'mkv';
        if (strpos($body, 'V_MPEGH/ISO/HEVC') !== false)    $out['codec'] = 'h265';
        elseif (strpos($body, 'V_MPEG4/ISO/AVC') !== false) $out['codec'] = 'h264';
        return $out;
    }

    // MP4：偏移 4 处是 ftyp
    if (substr($head, 4, 4) === 'ftyp') {
        $out['container'] = 'mp4';
        if (strpos($body, 'hvc1') !== false || strpos($body, 'hev1') !== false) $out['codec'] = 'h265';
        elseif (strpos($body, 'avc1') !== false) $out['codec'] = 'h264';

        // moov 是否在文件头（不在的话浏览器要先下完整个文件）
        $moov = strpos($body, 'moov');
        $mdat = strpos($body, 'mdat');
        $out['moov_at_front'] = !($moov === false || ($mdat !== false && $mdat < $moov));
        return $out;
    }

    // MPEG-TS：0x47 同步字节
    if ($head[0] === "\x47") {
        $out['container'] = 'ts';
        return $out;
    }

    return $out;
}
