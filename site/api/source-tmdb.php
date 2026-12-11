<?php
/**
 * TMDB 元数据补充模块
 *
 * 用途：国漫源只有简介，没有演员/导演/评分/类型。
 *      TMDB 这些都有，而且是中文。
 *
 * 设计：
 *   - 优先读 tmdb-cache.json（离线批量匹配的结果），毫秒级
 *   - 缓存没有就实时查一次，并写回缓存（下次就快了）
 *   - 查不到就返回空，前端自动隐藏对应区块
 *
 * 注意：服务器到 TMDB 单次 0.5~4.7 秒，所以缓存命中率很重要。
 */

declare(strict_types=1);

/**
 * TMDB API Key 不再写死在代码里。
 * 部署时在服务器环境变量（或 PHP-FPM 池配置）里设置 TMDB_API_KEY 即可，
 * 未设置时元数据补充功能自动跳过，不影响播放。
 */
define('TMDB_KEY', (string)(getenv('TMDB_API_KEY') ?: ''));
const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_IMG = 'https://image.tmdb.org/t/p/';

/** 缓存文件路径（站点根目录） */
function tmdb_cache_path(): string {
    return dirname(__DIR__) . '/tmdb-cache.json';
}

function tmdb_cache_read(): array {
    $f = tmdb_cache_path();
    if (!is_file($f)) return [];
    $raw = @file_get_contents($f);
    if (!$raw) return [];
    $j = json_decode($raw, true);
    return is_array($j) ? $j : [];
}

function tmdb_cache_write(array $data): void {
    @file_put_contents(tmdb_cache_path(), json_encode($data, JSON_UNESCAPED_UNICODE), LOCK_EX);
}

/** 带超时的 JSON GET */
function tmdb_get(string $url, int $timeout = 15): ?array {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => $timeout,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_ENCODING       => '',
        CURLOPT_USERAGENT      => 'Mozilla/5.0',
        CURLOPT_HTTPHEADER     => ['Accept: application/json'],
    ]);
    $b = curl_exec($ch);
    if (PHP_VERSION_ID < 80000) curl_close($ch);
    if (!$b) return null;
    $j = json_decode((string)$b, true);
    return is_array($j) ? $j : null;
}

/**
 * 拿一部剧的 TMDB 元数据。
 *
 * @param string $zyId    片源侧的 id（缓存 key）
 * @param string $name    片名（缓存没有时用来搜）
 * @param string $year    年份
 * @return array|null
 */
function tmdb_meta(string $zyId, string $name, string $year = ''): ?array {
    $cache = tmdb_cache_read();
    $entry = $cache[$zyId] ?? null;

    // 缓存里明确标记「没找到」→ 直接返回 null，不再请求
    if ($entry !== null && ($entry['match'] ?? 'none') === 'none') {
        return null;
    }

    $tmdbId = null;
    if ($entry && !empty($entry['tmdb'])) {
        $tmdbId = (int)$entry['tmdb'];
    }

    // 缓存没有 → 实时搜一次
    if (!$tmdbId) {
        $q = rawurlencode($name);
        $s = tmdb_get(TMDB_API . "/search/tv?api_key=" . TMDB_KEY . "&language=zh-CN&query={$q}&page=1", 12);
        $results = $s['results'] ?? [];
        if (!$results) {
            $cache[$zyId] = ['tmdb' => null, 'match' => 'none'];
            tmdb_cache_write($cache);
            return null;
        }

        // 名字 + 年份双重校验
        foreach (array_slice($results, 0, 5) as $x) {
            $tn = str_replace(' ', '', (string)($x['name'] ?? ''));
            $zn = str_replace(' ', '', $name);
            if ($tn === '') continue;
            $nameOk = ($tn === $zn) || (mb_strpos($tn, $zn) !== false) || (mb_strpos($zn, $tn) !== false);
            $xYear = (int)substr((string)($x['first_air_date'] ?? ''), 0, 4);
            $zYear = (int)$year;
            $yearOk = (!$zYear || !$xYear || abs($xYear - $zYear) <= 2);
            if ($nameOk && $yearOk) {
                $tmdbId = (int)$x['id'];
                $cache[$zyId] = [
                    'tmdb'   => $tmdbId,
                    'name'   => (string)($x['name'] ?? ''),
                    'year'   => substr((string)($x['first_air_date'] ?? ''), 0, 4),
                    'score'  => (float)($x['vote_average'] ?? 0),
                    'poster' => (string)($x['poster_path'] ?? ''),
                    'match'  => 'exact',
                ];
                tmdb_cache_write($cache);
                break;
            }
        }
        if (!$tmdbId) {
            $cache[$zyId] = ['tmdb' => null, 'match' => 'none'];
            tmdb_cache_write($cache);
            return null;
        }
    }

    // 拉完整详情
    $d = tmdb_get(
        TMDB_API . "/tv/{$tmdbId}?api_key=" . TMDB_KEY
        . "&language=zh-CN&append_to_response=credits,external_ids",
        18
    );
    if (!$d) return null;

    $img = function (?string $p, string $size = 'w500'): string {
        return $p ? TMDB_IMG . $size . $p : '';
    };

    $cast = [];
    foreach (array_slice($d['credits']['cast'] ?? [], 0, 8) as $c) {
        $cast[] = [
            'name'  => (string)($c['name'] ?? ''),
            'role'  => (string)($c['character'] ?? ''),
            'photo' => $img($c['profile_path'] ?? null, 'w185'),
        ];
    }

    $crew = [];
    foreach ($d['credits']['crew'] ?? [] as $c) {
        if (!in_array($c['job'] ?? '', ['Director', 'Writer', 'Creator'], true)) continue;
        $crew[] = ['name' => (string)$c['name'], 'job' => (string)$c['job']];
    }
    // 去重
    $seenCrew = [];
    $crew = array_values(array_filter($crew, function ($c) use (&$seenCrew) {
        $k = $c['name'] . '|' . $c['job'];
        if (isset($seenCrew[$k])) return false;
        $seenCrew[$k] = true;
        return true;
    }));

    return [
        'tmdbId'    => (int)$d['id'],
        'name'      => (string)($d['name'] ?? ''),
        'tagline'   => (string)($d['tagline'] ?? ''),
        'overview'  => (string)($d['overview'] ?? ''),
        'score'     => round((float)($d['vote_average'] ?? 0), 1),
        'votes'     => (int)($d['vote_count'] ?? 0),
        'firstAir'  => (string)($d['first_air_date'] ?? ''),
        'status'    => (string)($d['status'] ?? ''),
        'seasons'   => (int)($d['number_of_seasons'] ?? 0),
        'episodes'  => (int)($d['number_of_episodes'] ?? 0),
        'genres'    => array_map(fn($g) => (string)$g['name'], $d['genres'] ?? []),
        'networks'  => array_map(fn($n) => (string)$n['name'], $d['networks'] ?? []),
        'countries' => array_map(fn($c) => (string)$c['name'], $d['production_countries'] ?? []),
        'poster'    => $img($d['poster_path'] ?? null, 'w500'),
        'backdrop'  => $img($d['backdrop_path'] ?? null, 'w1280'),
        'cast'      => $cast,
        'crew'      => $crew,
    ];
}
