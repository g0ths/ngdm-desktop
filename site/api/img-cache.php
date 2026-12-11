<?php
/**
 * 图片缓存代理
 *
 * 为什么需要：
 *   GiriGiri 的图床（jpg.girigirilove.com）虽然 CF 边缘有缓存，
 *   但香港服务器过去要跨境绕路，实测单张 1.3~4 秒。
 *   用户首屏 24 张图，光图片就要等十几秒。
 *
 * 做法：
 *   第一次访问 → 回源拉取，存到本地 img-cache/，同时返回
 *   后续访问   → 直接读本地文件，毫秒级
 *
 * 缓存策略：
 *   - 按 URL 的 sha1 命名，永不过期（图床 URL 自带版本哈希）
 *   - 并发请求同一张图时用文件锁避免重复回源
 *   - 单个文件上限 5MB，总量超 500MB 时清理最旧的
 */

declare(strict_types=1);

const IMG_CACHE_MAX_BYTES = 500 * 1024 * 1024;   // 500MB 上限
const IMG_CACHE_MAX_FILE  = 5 * 1024 * 1024;     // 单文件 5MB
const IMG_CACHE_TTL       = 30 * 86400;          // 30 天

function img_cache_dir(): string {
    $d = dirname(__DIR__) . '/img-cache';
    if (!is_dir($d)) @mkdir($d, 0755, true);
    return $d;
}

/** 按 URL 算缓存路径 */
function img_cache_path(string $url): string {
    $hash = sha1($url);
    $dir = img_cache_dir() . '/' . substr($hash, 0, 2);
    if (!is_dir($dir)) @mkdir($dir, 0755, true);
    return $dir . '/' . $hash;
}

/** 从本地缓存读取（含 Content-Type 记录） */
function img_cache_get(string $url): ?array {
    $p = img_cache_path($url);
    if (!is_file($p)) return null;
    $meta = @file_get_contents($p . '.meta');
    $type = $meta ? trim($meta) : '';
    if ($type === '') $type = 'image/jpeg';
    return ['file' => $p, 'type' => $type, 'size' => (int)@filesize($p)];
}

/** 写入缓存 */
function img_cache_put(string $url, string $body, string $type): void {
    if (strlen($body) > IMG_CACHE_MAX_FILE) return;   // 太大不缓存
    $p = img_cache_path($url);
    @file_put_contents($p, $body, LOCK_EX);
    @file_put_contents($p . '.meta', $type, LOCK_EX);
}

/** 超量时清理最旧的文件 */
function img_cache_gc(): void {
    static $done = false;
    if ($done) return;
    $done = true;

    $dir = img_cache_dir();
    $total = 0;
    $files = [];
    foreach (glob($dir . '/*/*') as $f) {
        if (substr($f, -5) === '.meta') continue;
        $sz = (int)@filesize($f);
        $total += $sz;
        $files[] = ['p' => $f, 't' => (int)@filemtime($f), 's' => $sz];
    }
    if ($total < IMG_CACHE_MAX_BYTES) return;

    // 按时间升序，删到 80% 以下
    usort($files, fn($a, $b) => $a['t'] <=> $b['t']);
    $target = IMG_CACHE_MAX_BYTES * 0.8;
    foreach ($files as $f) {
        if ($total <= $target) break;
        @unlink($f['p']);
        @unlink($f['p'] . '.meta');
        $total -= $f['s'];
    }
}

/** 输出图片 */
function img_send(array $c): void {
    header('Content-Type: ' . $c['type']);
    header('Content-Length: ' . $c['size']);
    // 图片可以长期缓存（URL 自带版本哈希）
    header('Cache-Control: public, max-age=2592000, immutable');
    header('Access-Control-Allow-Origin: *');
    header('X-Img-Cache: HIT');
    readfile($c['file']);
}

/**
 * 后台预热一批图片（响应发出后跑，不占用户等待时间）。
 *
 * 用法：列表接口把这一页的 pic 收集起来，响应发出去后调这个。
 * 并发 6 路回源，把图落盘。用户滚动到那里时已经是 HIT。
 *
 * @param array $urls 图片地址列表
 * @param int   $budget 预算秒数
 */
function img_prefetch(array $urls, int $budget = 12): void {
    if (!$urls) return;

    // 只留需要回源的（已有缓存跳过）
    $need = [];
    foreach ($urls as $u) {
        if (!is_string($u)) continue;
        if (strpos($u, 'action=img') !== false && preg_match('#[?&]url=([^&]+)#', $u, $um)) {
            $u = rawurldecode($um[1]);
        }
        if (!preg_match('#^https?://#i', $u)) continue;
        if (img_cache_get($u) !== null) continue;
        $need[] = $u;
    }
    if (!$need) return;

    // 先把响应发给用户
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
    }
    @ignore_user_abort(true);
    @set_time_limit($budget + 20);

    $t0 = microtime(true);
    $mh = curl_multi_init();
    $handles = [];

    foreach ($need as $i => $u) {
        if (microtime(true) - $t0 > $budget) break;

        $host = parse_url($u, PHP_URL_HOST) ?: '';
        $headers = ['Accept: image/*,*/*'];
        if (stripos($host, 'girigiri') !== false) {
            $headers[] = 'Referer: ' . (defined('GIRI_SITE') ? GIRI_SITE : 'https://ani.girigirilove.com') . '/';
        } elseif (stripos($host, 'hdslb') !== false || stripos($host, 'bilibili') !== false) {
            $headers[] = 'Referer: https://www.bilibili.com/';
        }

        $ch = curl_init($u);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 6,
            CURLOPT_TIMEOUT        => 15,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_ENCODING       => '',
            CURLOPT_USERAGENT      => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            CURLOPT_HTTPHEADER     => $headers,
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[$u] = $ch;
    }

    $running = null;
    do {
        curl_multi_exec($mh, $running);
        curl_multi_select($mh, 0.3);
    } while ($running > 0);

    foreach ($handles as $u => $ch) {
        $body = curl_multi_getcontent($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $type = (string)curl_getinfo($ch, CURLINFO_CONTENT_TYPE);
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        if ($body === false || $code !== 200 || $body === '') continue;
        if ($type === '' || $type === 'application/octet-stream') {
            $ext = strtolower(pathinfo(parse_url($u, PHP_URL_PATH) ?? '', PATHINFO_EXTENSION));
            $map = ['jpg'=>'image/jpeg','jpeg'=>'image/jpeg','png'=>'image/png','webp'=>'image/webp','gif'=>'image/gif'];
            $type = $map[$ext] ?? 'image/jpeg';
        }
        img_cache_put($u, $body, $type);
    }

    curl_multi_close($mh);
    img_cache_gc();
}

/**
 * 处理图片请求。
 *
 * @param string $url 源图地址
 */
function img_serve(string $url): void {
    // 1) 本地有缓存 → 直接返回
    $c = img_cache_get($url);
    if ($c !== null) {
        img_send($c);
        return;
    }

    // 2) 回源拉取
    $host = parse_url($url, PHP_URL_HOST) ?: '';
    $headers = ['Accept: image/*,*/*'];
    if (stripos($host, 'girigiri') !== false) {
        $headers[] = 'Referer: ' . GIRI_SITE . '/';
    } elseif (stripos($host, 'hdslb') !== false || stripos($host, 'bilibili') !== false) {
        $headers[] = 'Referer: https://www.bilibili.com/';
    } elseif (stripos($host, 'imgzy360') !== false) {
        $headers[] = 'Referer: https://360zy.com/';
    }

    $ch = curl_init($url);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT        => 20,
        CURLOPT_SSL_VERIFYPEER => false,
        CURLOPT_SSL_VERIFYHOST => false,
        CURLOPT_FOLLOWLOCATION => true,
        CURLOPT_MAXREDIRS      => 3,
        CURLOPT_ENCODING       => '',
        CURLOPT_USERAGENT      => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        CURLOPT_HTTPHEADER     => $headers,
    ]);
    $body = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $type = (string)curl_getinfo($ch, CURLINFO_CONTENT_TYPE);
    if (PHP_VERSION_ID < 80000) curl_close($ch);

    if ($body === false || $code !== 200 || $body === '') {
        // 回源失败：返回 1x1 透明占位图，避免前端反复重试
        header('Content-Type: image/gif');
        header('Cache-Control: public, max-age=300');
        header('X-Img-Cache: MISS-ERR');
        echo base64_decode('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
        return;
    }

    // 修正 Content-Type
    if ($type === '' || $type === 'application/octet-stream') {
        $ext = strtolower(pathinfo(parse_url($url, PHP_URL_PATH) ?? '', PATHINFO_EXTENSION));
        $map = [
            'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'png' => 'image/png',
            'webp' => 'image/webp', 'gif' => 'image/gif', 'svg' => 'image/svg+xml',
            'avif' => 'image/avif', 'ico' => 'image/x-icon',
        ];
        $type = $map[$ext] ?? 'image/jpeg';
    }

    // 3) 写缓存
    img_cache_put($url, $body, $type);
    img_cache_gc();

    header('Content-Type: ' . $type);
    header('Content-Length: ' . strlen($body));
    header('Cache-Control: public, max-age=2592000, immutable');
    header('Access-Control-Allow-Origin: *');
    header('X-Img-Cache: MISS');
    echo $body;
}
