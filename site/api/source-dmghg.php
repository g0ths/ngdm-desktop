<?php
/**
 * 动漫共和国（dmghg）数据源
 *
 * 上游：http://bkbfdm.cenmo.fun
 * 移植自 catpaw 的 dmghg 模块（CatPawPlay 猫爪源）
 *
 * 【为什么要这个源】
 *
 *   片库（pk）的国创区只有 147 部，且大部分是 B站国创。
 *   动漫共和国有 1101 部国漫（channel=21），多 7 倍。
 *
 * 【三层加密，全部服务端完成】
 *
 *   ① 请求认证：AES-256-CBC( "0.1.0-{ts}-3-1.0.0-win32" → base64 ) → authentication 头
 *   ② 响应解密：base64(RSA块).base64(AES体)
 *              → RSA 解出 16 字节 key → iv = key 字节反转 → AES-128-CBC
 *   ③ 播放解析：md5 id → AES 加密 + EO 三层签名 → 返回加密 addr/domain → AES 解密
 *
 * 【实测】
 *
 *   列表   141ms   1101 部
 *   详情    93ms
 *   播放   215ms   → m3u8 直链，200 可达
 *   RSA 解密一次 416ms（bcpowmod），只在该源接口返回加密响应时才付这个代价
 *
 * 【依赖】
 *   bcmath（服务器有）+ openssl（服务器有）
 *   没有 gmp，所以 RSA 走 bcmath 十进制 bcpowmod
 */

declare(strict_types=1);

const DMGHG_BASE = 'http://bkbfdm.cenmo.fun';

/* 请求认证 */
const DMGHG_AUTH_KEY = 'ziISjqkXPsGUMRNGyWigxDGtJbfTdcGv';
const DMGHG_AUTH_IV  = 'WonrnVkxeIxDcFbv';

/* 播放解析（从 Lua 规则提取） */
const DMGHG_MD5_KEY    = 'UY9kxQEtk8Dn08Kr';
const DMGHG_MD5_IV     = 'J5jQnzGVRfCe4CUk';
const DMGHG_PARSE_HOSTS = ['http://jxbfdm.cenmo.fun', 'http://bkbfdm.cenmo.fun'];

/**
 * 兜底域名。
 *
 * 两个域名实测都可达，但分工不同：
 *   bkbfdm → /pc/video/* 内容接口
 *   jxbfdm → /?md5= 播放解析
 * 上游偶尔单边抽风，所以各自按「主 → 备」重试。
 */
const DMGHG_HOSTS       = ['http://bkbfdm.cenmo.fun', 'http://jxbfdm.cenmo.fun'];
const DMGHG_SIGN_KEY   = 'EV330AVbUcpZz5csLp6k8g4XYAqlbWG';
const DMGHG_SIGN_EXP   = 600;

/* EO 三层签名头 */
const DMGHG_H_MAIN  = ['h' => 'X-Goepp-Client-Auth',  'k' => 'T8qW2mN6rY4pLc9V', 'e' => 600];
const DMGHG_H_EXTRA = ['h' => 'X-Goepp-Client-Proof', 'k' => 'C6rX9mQ2tV7pLs4N'];
const DMGHG_H_PROBE = ['h' => 'X-Goepp-Client-Probe', 'k' => '522828731F1A016B'];
const DMGHG_H_CHECK = ['h' => 'X-Goepp-Client-Check', 'k' => '522828731F1A016B'];

/* RSA（源内建） */
const DMGHG_RSA_N = 'bdb1e04c2ec2e43729b1cec63c366d0f967da905e884e6f9743bf2b760319059cc3454ac4c5aefb30ff98e405010da311651c936e0ff9bcb22b4d593f1e08612db4eab0223aa14df2cbd3c692790787c0eb63d61e33b7839a1a9933279552d8c478c016c06ec77dfa2996181be1778b67c641294af31d166f05bb4a2458b52cb36f3a1aca6c5cf4394f4bbec321332fb71f7bda9f1364e5b008d988055ac958828f89ee543d224c4418b873a2abe39f3f56f822ce77aefc91140c8dee0bdfb7133d38c6a2a31a9d588cb570640e6c1ac5eac2566d85be351933ce97b8cf91498b29cff8bace433dfabb99834b1e8b4ab63052ea093d1f63f166f012bcab2791d';
const DMGHG_RSA_D = '11b2607c7af84f961ddbaab0afb95c1f5228d2f5ec2549ef07baf7ffc7879831e86d116129966a3a48493dce1e2a1450f40619417768213ea8343aa09cb6178bf6cdb602731550f12919566370ff775e0b7950ecaae847650901eaeb908a33bf9c852134d4c886be644aeedfcdbe1ed2d773f68fcc70575ac51da912626e8700a8e68844ff3d4ea3e3c2d8e1a25d1b95a019b819672405d3e2d57c8aff99c83667049173750340e72f3aa548c052caa156cf792541c2972bd285a038cb2f49216b552acb3e58bf9603fed19e0bb8c366b2e67d2ac93973855da1d95d7879c9f90bada851933e625c43f43ea815a6ee0b1ad55142d9df6c590b90d332c630c279';

/* 频道：21=国漫 */
const DMGHG_CH_GUOMAN = '21';

/**
 * 日番备用源索引覆盖的频道。
 *   20 = 日番（3259 部）
 *   22 = 剧场版（895 部）
 *   32 = 日番少儿（139 部）
 * 上游 limit 最大 40，再大直接返回空。
 */
const DMGHG_CAT_CHANNELS = ['20', '22', '32'];
const DMGHG_CAT_PAGE     = 40;
const DMGHG_CAT_TTL      = 259200;   // 索引 3 天刷新

/* ================================================================== */
/* 加密工具                                                            */
/* ================================================================== */

function dmghg_nonce(int $len): string {
    static $chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    $max = 61;
    $out = '';
    for ($i = 0; $i < $len; $i++) $out .= $chars[random_int(0, $max)];
    return $out;
}

/** 十六进制 → 十进制（分段，7 位一批避免溢出） */
function dmghg_h2d(string $hex): string {
    $hex = ltrim(strtolower($hex), '0');
    if ($hex === '') return '0';
    $pad = (7 - strlen($hex) % 7) % 7;
    if ($pad) $hex = str_repeat('0', $pad) . $hex;
    $dec = '0';
    foreach (str_split($hex, 7) as $chunk) {
        $dec = bcadd(bcmul($dec, '268435456', 0), (string)hexdec($chunk), 0);
    }
    return $dec;
}

/** 十进制 → 十六进制 */
function dmghg_d2h(string $dec): string {
    $dec = ltrim($dec, '0');
    if ($dec === '') return '0';
    $hex = '';
    while (bccomp($dec, '0', 0) > 0) {
        $r = bcmod($dec, '16');
        $hex = dechex((int)$r) . $hex;
        $dec = bcdiv($dec, '16', 0);
    }
    return $hex === '' ? '0' : $hex;
}

/** 十进制 → 固定长度的二进制字节串 */
function dmghg_d2bytes(string $dec, int $len): string {
    $bin = '';
    while (bccomp($dec, '0', 0) > 0) {
        $r = (int)bcmod($dec, '256');
        $bin = chr($r) . $bin;
        $dec = bcdiv($dec, '256', 0);
    }
    return str_pad($bin, $len, "\x00", STR_PAD_LEFT);
}

/**
 * RSA 私钥解密，取出其中的 AES key。
 *
 * 块结构（PKCS#1 v1.5）：
 *   0x00 0x02 [非零填充...] 0x00 [16 字节 key]
 */
function dmghg_rsa_parse_key(string $b64): string {
    static $nDec = null, $dDec = null;
    if ($nDec === null) {
        $nDec = dmghg_h2d(DMGHG_RSA_N);
        $dDec = dmghg_h2d(DMGHG_RSA_D);
    }

    $cipherHex = bin2hex(base64_decode($b64));
    $cDec = dmghg_h2d($cipherHex);

    // 模幂
    $mDec = bcpowmod($cDec, $dDec, $nDec);

    // 转 256 字节
    $bytes = dmghg_d2bytes($mDec, 256);

    // 跳过 0x00 0x02 和非零填充，找 0x00
    $len = strlen($bytes);
    $j = 2;
    while ($j < $len && $bytes[$j] !== "\x00") $j++;

    return substr($bytes, $j + 1);
}

/**
 * 解密接口响应。
 *
 * 明文 JSON 直接返回；
 * 否则按 base64(RSA块).base64(AES体) 解。
 */
function dmghg_decrypt_response(string $txt): ?array {
    $txt = trim($txt);
    if ($txt === '') return null;

    // 明文？
    $j = json_decode($txt, true);
    if (is_array($j)) return $j;

    $parts = explode('.', $txt);
    if (count($parts) !== 2) return null;

    $keyBytes = dmghg_rsa_parse_key($parts[0]);
    if (strlen($keyBytes) < 16) return null;
    $key = substr($keyBytes, 0, 16);
    $iv  = strrev($key);

    $cipher = base64_decode($parts[1]);
    if ($cipher === false) return null;

    $plain = openssl_decrypt($cipher, 'aes-128-cbc', $key, OPENSSL_RAW_DATA, $iv);
    if ($plain === false) return null;

    $j = json_decode($plain, true);
    return is_array($j) ? $j : null;
}

/* ================================================================== */
/* HTTP                                                                */
/* ================================================================== */

/** 生成一组请求认证头。$base 用于 requrl，必须与本次请求的域名一致 */
function dmghg_auth_headers(?string $base = null): array {
    $base = $base ?: DMGHG_BASE;
    $ts = (string)round(microtime(true) * 1000);
    $plain = base64_encode('0.1.0-' . $ts . '-3-1.0.0-win32');
    $auth = base64_encode((string)openssl_encrypt($plain, 'aes-256-cbc', DMGHG_AUTH_KEY, OPENSSL_RAW_DATA, DMGHG_AUTH_IV));

    return [
        'Accept: application/json',
        'Content-Type: application/json',
        'x-version: 2024-09-24',
        'appid: 4150439554430627',
        'system: 3',
        'requrl: ' . $base,
        'ts: ' . $ts,
        'authentication: ' . $auth,
    ];
}

/**
 * 带认证头 GET 上游接口。
 *
 * @return array|null 已解密的 data 部分
 */
function dmghg_get(string $path, array $params = [], int $timeout = 20): ?array {
    $qs = http_build_query($params);

    // 主域名失败（超时 / 非 200 / 解密失败 / code 非 20000）时换备用域名再试一次
    foreach (DMGHG_HOSTS as $base) {
        $url = $base . $path . ($qs !== '' ? '?' . $qs : '');

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 6,
            CURLOPT_TIMEOUT        => $timeout,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_USERAGENT      => 'okhttp/3.12.0',
            CURLOPT_HTTPHEADER     => dmghg_auth_headers($base),
        ]);
        $raw = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        if ($raw === false || $code !== 200) continue;

        $j = dmghg_decrypt_response((string)$raw);
        if (!is_array($j) || (int)($j['code'] ?? 0) !== 20000) continue;
        if (!is_array($j['data'] ?? null)) continue;

        return $j['data'];
    }

    return null;
}

/**
 * 并发 GET 上游接口（建索引时一次拉几十页用）。
 *
 * @param array $reqs 形如 [[path, params], ...]
 * @return array 与 $reqs 下标对齐，未成功的为 null
 */
function dmghg_get_many(array $reqs, int $concurrency = 8, int $timeout = 20): array {
    $out = [];
    $queue = array_keys($reqs);

    while ($queue) {
        $batch = array_splice($queue, 0, max(1, $concurrency));
        $mh = curl_multi_init();
        $chs = [];
        $headers = dmghg_auth_headers();

        foreach ($batch as $idx) {
            [$path, $params] = $reqs[$idx];
            $qs = http_build_query($params);
            $url = DMGHG_BASE . $path . ($qs !== '' ? '?' . $qs : '');

            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_CONNECTTIMEOUT => 8,
                CURLOPT_TIMEOUT        => $timeout,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_USERAGENT      => 'okhttp/3.12.0',
                CURLOPT_HTTPHEADER     => $headers,
            ]);
            curl_multi_add_handle($mh, $ch);
            $chs[$idx] = $ch;
        }

        $running = null;
        do {
            $st = curl_multi_exec($mh, $running);
            if ($running) curl_multi_select($mh, 1.0);
        } while ($running > 0 && $st === CURLM_OK);

        foreach ($chs as $idx => $ch) {
            $raw  = curl_multi_getcontent($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $j = ($raw !== false && $code === 200) ? dmghg_decrypt_response((string)$raw) : null;
            $out[$idx] = (is_array($j) && (int)($j['code'] ?? 0) === 20000 && is_array($j['data'] ?? null))
                ? $j['data'] : null;
            curl_multi_remove_handle($mh, $ch);
        }
        curl_multi_close($mh);
    }

    return $out;
}

/* ================================================================== */
/* 播放解析                                                            */
/* ================================================================== */

/** 把 md5 id 加密成 api_source（对应 Lua encrypt_md5_id） */
function dmghg_encrypt_id(string $md5str): string {
    $prefix = str_pad((string)random_int(0, 9999), 4, '0', STR_PAD_LEFT);
    $scrambled = strrev(strtolower($md5str));
    $guard = substr(strtolower(md5($prefix . ':' . $scrambled . ':' . DMGHG_MD5_KEY . ':' . DMGHG_MD5_IV)), 0, 2);

    $wrapped = substr($scrambled, 0, 16) . $guard . substr($scrambled, 16);
    $data = $prefix . '-' . $wrapped;

    return base64_encode((string)openssl_encrypt($data, 'aes-128-cbc', DMGHG_MD5_KEY, OPENSSL_RAW_DATA, DMGHG_MD5_IV));
}

/** 生成 EO 签名参数（对应 generate_auth_params） */
function dmghg_sign_param(): string {
    $expireAt = time() + DMGHG_SIGN_EXP;
    $rand = dmghg_nonce(16);
    $signStr = implode('-', ['/', (string)$expireAt, $rand, '0', DMGHG_SIGN_KEY]);
    return 'sign=' . $expireAt . '-' . $rand . '-0-' . strtolower(md5($signStr));
}

/**
 * 构造单层客户端头（对应 build_client_header）。
 *
 * @param string   $md5Param   加密后的 id
 * @param string   $authParam  EO 签名
 * @param string   $key        该层密钥
 * @param string[] $bind       绑定的上一层头
 * @param int|null $expire     过期秒数（只有第一层有）
 */
function dmghg_client_header(string $md5Param, string $authParam, string $key, array $bind = [], ?int $expire = null): string {
    $n = dmghg_nonce(20);
    $seed = ['/', $md5Param, $authParam];

    $expireAt = null;
    if ($expire !== null) {
        $expireAt = time() + $expire;
        $seed[] = (string)$expireAt;
    }
    foreach ($bind as $v) $seed[] = $v;
    $seed[] = $n;
    $seed[] = $key;

    $h = strtolower(md5(implode('|', $seed)));

    return $expireAt !== null
        ? 'v1:' . $expireAt . ':' . $n . ':' . $h
        : 'v1:' . $n . ':' . $h;
}

/** 构造三层认证头 */
function dmghg_api_headers(string $md5Param, string $authParam): array {
    $h1 = dmghg_client_header($md5Param, $authParam, DMGHG_H_MAIN['k'], [], DMGHG_H_MAIN['e']);
    $h2 = dmghg_client_header($md5Param, $authParam, DMGHG_H_EXTRA['k'], [$h1]);
    $h3 = dmghg_client_header($md5Param, $authParam, DMGHG_H_CHECK['k'], [$h1, $h2]);

    return [
        'Accept: */*',
        'Connection: keep-alive',
        DMGHG_H_MAIN['h']  . ': ' . $h1,
        DMGHG_H_EXTRA['h'] . ': ' . $h2,
        DMGHG_H_PROBE['h'] . ': ' . DMGHG_H_PROBE['k'],
        DMGHG_H_CHECK['h'] . ': ' . $h3,
    ];
}

/**
 * 解密 addr / m3u8FileDomain 字段。
 *
 * 对应 Lua 的 decrypt_url_field：
 *   utils.aes128cbc_decrypt(MD5_AES_IV, MD5_AES_KEY, data)
 *                              ↑ iv        ↑ key
 *
 * 注意参数顺序是 key=IV、iv=KEY（和加密时相反），
 * 这是源站故意的混淆。
 *
 * PHP 侧注意：输入是 base64 字符串，必须先 base64_decode
 * 再配 OPENSSL_RAW_DATA，否则会解出空。
 */
function dmghg_dec_field(string $b64): string {
    if ($b64 === '') return '';
    $raw = base64_decode($b64, true);
    if ($raw === false) return '';

    $plain = openssl_decrypt(
        $raw,
        'aes-128-cbc',
        DMGHG_MD5_IV,      // key = IV
        OPENSSL_RAW_DATA,
        DMGHG_MD5_KEY      // iv  = KEY
    );

    return $plain === false ? '' : $plain;
}

/** 域名重写 */
function dmghg_rewrite(string $u): string {
    return str_replace(
        ['play.ddmm.hzhcbkj.cn', 'new.ddmm.hzhcbkj.cn'],
        ['m3bkbfdm.hzhcbkj.cn', 'm3bkbfdm.hzhcbkj.cn'],
        $u
    );
}

/** 按 URL 判断媒体类型 */
function dmghg_media_type(string $u): string {
    $l = strtolower($u);
    if (strpos($l, '.mp4') !== false) return 'mp4';
    if (strpos($l, '.m3u8') !== false) return 'hls';
    if (strpos($l, '.flv') !== false) return 'flv';
    return 'multi';
}

/**
 * 解析播放地址。
 *
 * @param string $source 播放接口返回的 url 字段（形如 new-1cf8e4fd...）
 * @return array|null ['url'=>, 'type'=>, 'lines'=>[...]]
 */
function dmghg_resolve_play(string $source): ?array {
    $md5str = preg_replace('#^new-#', '', trim($source));
    if ($md5str === '' || !preg_match('#^[a-f0-9]{32}$#i', $md5str)) return null;

    $apiSource = dmghg_encrypt_id($md5str);
    $authParam = dmghg_sign_param();
    $headers = dmghg_api_headers($apiSource, $authParam);

    // 解析域名主→备重试；签名只与时间/参数有关，换域名可以复用
    $j = null;
    foreach (DMGHG_PARSE_HOSTS as $ep) {
        $url = $ep . '/?md5=' . $apiSource . '&' . $authParam;

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 6,
            CURLOPT_TIMEOUT        => 20,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_HTTPHEADER     => $headers,
        ]);
        $raw = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        if ($raw === false || $code !== 200) continue;

        $try = json_decode((string)$raw, true);
        if (is_array($try) && (int)($try['code'] ?? -1) === 0) { $j = $try; break; }
    }
    if (!is_array($j)) return null;

    $list = $j['data']['playAddr'] ?? [];
    if (!is_array($list) || !$list) return null;

    $out = [];
    foreach ($list as $pa) {
        $addr = (string)($pa['addr'] ?? '');
        $dom  = (string)($pa['m3u8FileDomain'] ?? '');
        if ($addr === '' || $dom === '') continue;

        $addrPlain = dmghg_dec_field($addr);
        $domPlain  = dmghg_dec_field($dom);
        if ($addrPlain === '' || $domPlain === '') continue;

        $playUrl = $domPlain . $addrPlain;
        if (!preg_match('#^https?://#i', $playUrl)) continue;

        if (strpos($domPlain, 'anixx.r2') !== false) {
            $playUrl = 'https://sns-music.xhscdn.com/104002e031m0qe7o84s0m6saf3o';
        } else {
            $playUrl = dmghg_rewrite($playUrl);
        }

        $out[] = [
            'url'    => $playUrl,
            'type'   => dmghg_media_type($playUrl),
            'name'   => trim((string)($pa['desc'] ?? '') . ' ' . (string)($pa['title'] ?? '')),
            'vcodec' => (string)($pa['vcodec'] ?? ''),
            'width'  => (int)($pa['width'] ?? 0),
            'height' => (int)($pa['height'] ?? 0),
        ];
    }

    if (!$out) return null;

    // 同一地址可能重复出现，按 URL 去重，避免播放源里出现多条一样的线路
    $seen = [];
    $uniq = [];
    foreach ($out as $it) {
        if (isset($seen[$it['url']])) continue;
        $seen[$it['url']] = 1;
        $uniq[] = $it;
    }
    $out = $uniq;

    /**
     * 选择手机友好的线路。
     *
     * 上游同一个分集经常同时给「4K H265」和「1080P H264」两条，
     * 但很多手机浏览器解不了 HEVC：
     *   - 安卓 Chrome / 国产内核：无 HEVC 解码器，直接黑屏或报错
     *   - iOS：只认 hvc1，hev1 封装的 MP4 不支持
     * 表现为点播放后一直转圈。
     *
     * 排序规则（分数高的排前面）：
     *   ① H.264/AVC 优先（全平台都能解）
     *   ② HLS 优先于 MP4（边下边播，不用等 moov）
     *   ③ 1080P 优先于 4K（文件更小，起播更快）
     */
    usort($out, function ($a, $b) {
        $score = function (array $x): int {
            $v = strtolower((string)$x['vcodec'] . ' ' . (string)$x['name']);
            $s = 0;
            if (strpos($v, 'h264') !== false || strpos($v, 'avc') !== false) $s += 100;
            if ($x['type'] === 'hls') $s += 30;
            $h = (int)$x['height'];
            if ($h === 1080) $s += 20;
            elseif ($h > 1080) $s += 10;
            if (strpos($v, '4k') !== false) $s -= 15;
            return $s;
        };
        return $score($b) <=> $score($a);
    });

    return ['url' => $out[0]['url'], 'type' => $out[0]['type'], 'lines' => $out];
}

/* ================================================================== */
/* 列表 / 详情                                                          */
/* ================================================================== */

/**
 * 国漫列表。
 *
 * @param int $page  页码（从 1 开始）
 * @param int $limit 每页条数（上游固定 24，这里按 limit 截取）
 * @return array|null ['total'=>, 'page'=>, 'list'=>[[id,name,pic,year,remarks],...]]
 */
/**
 * 国漫列表 / 搜索。
 *
 * @param int    $page  页码（从 1 开始）
 * @param int    $limit 每页条数
 * @param string $wd    搜索词。非空时走 /pc/video/search，忽略 channel
 * @return array|null ['total'=>, 'page'=>, 'list'=>[[id,name,pic,year,remarks],...]]
 */
/**
 * 国漫分类字典。
 *
 * 上游 /pc/video/list 支持 type 参数做分类过滤（实测有效）：
 *   热血 184 部 / 战斗 404 部 / 搞笑 279 部 / 玄幻 196 部
 * 这些数字来自各家互不相同的 total，证明是真过滤而不是忽略参数。
 *
 * 顺序按用户点击频率排，最常用的放前面。
 */
const DMGHG_CATS = [
    '全部', '热血', '战斗', '玄幻', '搞笑', '恋爱', '日常', '奇幻',
    '冒险', '科幻', '悬疑', '治愈', '竞技', '古风', '穿越', '推理',
    '校园', '励志', '美食', '武侠', '仙侠', '机战', '耽美', '真人',
];

/**
 * @param int    $page  页码
 * @param int    $limit 每页条数
 * @param string $wd    搜索词。非空时走 /pc/video/search，忽略 channel 和 type
 * @param string $type  分类名，如「热血」。空或「全部」表示不过滤
 * @param int    $channel 频道：21=国漫（默认）/ 23=美漫 / 25=特摄
 */
function dmghg_format_list_item(array $x, int $channel = 0): ?array {
    $id = (string)($x['id'] ?? '');
    $name = (string)($x['name'] ?? '');
    if ($id === '' || $name === '') return null;

    $rawBlurb = (string)($x['blurb'] ?? $x['content'] ?? $x['desc'] ?? $x['intro'] ?? '');
    $blurb = trim(preg_replace('/\s+/u', ' ', strip_tags(html_entity_decode($rawBlurb, ENT_QUOTES | ENT_HTML5, 'UTF-8'))));
    $typeStr = trim((string)($x['type'] ?? $x['type_name'] ?? $x['class'] ?? ''));
    $areaStr = trim((string)($x['area'] ?? ''));
    if ($areaStr === '' && $channel === 21) $areaStr = '中国大陆';
    if ($typeStr === '' && $channel === 21) $typeStr = '国漫';

    return [
        // 加前缀，前端据此分流到 dmghg 链路
        'id'       => 'dmghg__' . $id,
        // 上游部分片名带 &amp; 之类的实体（美漫《爱、死亡 &amp; 机器人》），转成正常字符
        'name'     => html_entity_decode($name, ENT_QUOTES | ENT_HTML5, 'UTF-8'),
        'pic'      => function_exists('abs_img') ? abs_img((string)($x['pic'] ?? '')) : (string)($x['pic'] ?? ''),
        'year'     => (string)($x['year'] ?? ''),
        'area'     => $areaStr,
        'typeName' => $typeStr,
        'class'    => $typeStr,
        'remarks'  => (string)($x['note'] ?? $x['remarks'] ?? ''),
        'score'    => (string)($x['score'] ?? $x['douban_score'] ?? ''),
        'blurb'    => $blurb,
        'content'  => $blurb,
        'actor'    => (string)($x['actor'] ?? ''),
        'director' => (string)($x['director'] ?? ''),
    ];
}

function dmghg_list(int $page = 1, int $limit = 24, string $wd = '', string $type = '', int $channel = 21, string $orderby = ''): ?array {
    $wd = trim($wd);
    $type = trim($type);
    $orderby = strtolower(trim($orderby));
    $page = max(1, $page);
    $limit = max(1, min(50, $limit));

    /**
     * 榜单排行模式（orderby=hits / score / hot）：
     * 上游 /pc/video/list 默认按最近更新返回，不提供原生排行排序参数。
     * 并发拉取前 6 页（最多 300 部）去重后，优先按热度字段（hits/views/hot，若上游有返回）、
     * 其次按评分（score）降序、年份降序生成榜单，结果由 api/index.php 缓存 5 分钟。
     */
    if ($wd === '' && $orderby !== '') {
        $batchPages = 6;
        $batchLimit = 40;
        $reqs = [];
        for ($p = 1; $p <= $batchPages; $p++) {
            $params = [
                'channel' => (string)$channel,
                'page'    => (string)$p,
                'limit'   => (string)$batchLimit,
            ];
            if ($type !== '' && $type !== '全部') {
                $params['type'] = $type;
            }
            $reqs[] = ['/pc/video/list', $params];
        }

        $pagesData = dmghg_get_many($reqs, 6, 18);
        $pool = [];
        $seen = [];
        $idx = 0;

        foreach ($pagesData as $d) {
            if (!is_array($d) || !is_array($d['items'] ?? null)) continue;
            foreach ($d['items'] as $x) {
                if (!is_array($x)) continue;
                $fmt = dmghg_format_list_item($x, $channel);
                if (!$fmt) continue;
                if (isset($seen[$fmt['id']])) continue;
                $seen[$fmt['id']] = true;

                $hits = 0.0;
                foreach (['hits', 'views', 'play_count', 'hot', 'popularity'] as $hk) {
                    if (isset($x[$hk]) && is_numeric($x[$hk])) {
                        $hits = max($hits, (float)$x[$hk]);
                    }
                }
                $score = is_numeric($x['score'] ?? null) ? (float)$x['score'] : 0.0;
                $year  = preg_match('#\d{4}#', (string)($x['year'] ?? ''), $ym) ? (int)$ym[0] : 0;

                $pool[] = [
                    'item'  => $fmt,
                    'hits'  => $hits,
                    'score' => $score,
                    'year'  => $year,
                    'idx'   => $idx++,
                ];
            }
        }

        if (!$pool) return null;

        usort($pool, static function (array $a, array $b): int {
            if ($a['hits'] !== $b['hits']) {
                return ($a['hits'] < $b['hits']) ? 1 : -1;
            }
            $aHasScore = $a['score'] > 0.0 ? 1 : 0;
            $bHasScore = $b['score'] > 0.0 ? 1 : 0;
            if ($aHasScore !== $bHasScore) {
                return $bHasScore <=> $aHasScore;
            }
            if ($a['score'] !== $b['score']) {
                return ($a['score'] < $b['score']) ? 1 : -1;
            }
            if ($a['year'] !== $b['year']) {
                return $b['year'] <=> $a['year'];
            }
            return $a['idx'] <=> $b['idx'];
        });

        $total = count($pool);
        $offset = ($page - 1) * $limit;
        $slice = array_slice($pool, $offset, $limit);
        $out = array_map(static function (array $r): array { return $r['item']; }, $slice);

        return [
            'total' => $total,
            'page'  => $page,
            'list'  => $out,
        ];
    }

    if ($wd !== '') {
        /**
         * 搜索接口：/pc/video/search?key=<词>&page=<页>&limit=<条>
         *
         * 上游 /pc/video/search 偶发返回空 items（total=0），
         * 空结果或超时时短暂间隔自动重试 1~2 次，避免大量国漫漏搜。
         */
        $d = null;
        foreach ([0, 350000, 600000] as $waitUs) {
            if ($waitUs > 0) usleep($waitUs);
            $try = dmghg_get('/pc/video/search', [
                'key'   => $wd,
                'page'  => (string)$page,
                'limit' => (string)$limit,
            ], 16);
            if (is_array($try)) {
                $d = $try;
                if (!empty($try['items'])) break;
            }
        }
    } else {
        $params = [
            'channel' => (string)$channel,
            'page'    => (string)$page,
            'limit'   => (string)$limit,
        ];

        // 分类过滤（「全部」不过滤）
        if ($type !== '' && $type !== '全部') {
            $params['type'] = $type;
        }

        $d = dmghg_get('/pc/video/list', $params);
    }

    if (!$d) return null;

    $items = is_array($d['items'] ?? null) ? $d['items'] : [];
    $out = [];
    foreach ($items as $x) {
        if (!is_array($x)) continue;
        $fmt = dmghg_format_list_item($x, $wd === '' ? $channel : 0);
        if ($fmt) $out[] = $fmt;
    }

    return [
        'total' => (int)($d['total'] ?? count($out)),
        'page'  => $page,
        'list'  => $out,
    ];
}

/**
 * 详情 + 分集。
 *
 * @param string $rawId 上游 id（不含 dmghg__ 前缀）
 * @return array|null MacCMS 风格
 */
function dmghg_detail(string $rawId, bool $withRelated = true): ?array {
    $rawId = preg_replace('#^dmghg__#', '', trim($rawId));
    if ($rawId === '') return null;

    $d = dmghg_get('/pc/video/detail', ['id' => $rawId]);
    if (!$d) return null;

    $name = html_entity_decode((string)($d['name'] ?? ''), ENT_QUOTES | ENT_HTML5, 'UTF-8');
    if ($name === '') return null;

    $lines = [];
    $parts = is_array($d['parts'] ?? null) ? $d['parts'] : [];

    foreach ($parts as $p) {
        $play = (string)($p['play'] ?? '');
        if ($play === '') continue;

        $partList = is_array($p['part'] ?? null) ? $p['part'] : [];
        $eps = [];
        foreach ($partList as $i => $partName) {
            if (!is_string($partName) || trim($partName) === '') continue;
            // url 存 "id|play|part"，播放时交给 dmghg_resolve_play 前先取 play 接口
            $eps[] = [
                'name' => trim($partName),
                'url'  => 'dmghg|' . $rawId . '|' . $play . '|' . trim($partName),
            ];
        }

        if (!$eps) continue;

        /**
         * 线路名统一显示为「南瓜源1」。
         *
         * 原来显示「动漫共和国 · 国语」，暴露了上游站名，
         * 而且对用户没意义 —— 他只需要知道这是第几号源。
         */
        $lines[] = ['from' => '南瓜源1', 'episodes' => $eps];
    }

    if (!$lines) return null;

    $fullId = 'dmghg__' . $rawId;

    $rawContent = (string)($d['content'] ?? $d['blurb'] ?? $d['desc'] ?? '');
    $cleanContent = trim(preg_replace('/\s+/u', ' ', strip_tags(html_entity_decode($rawContent, ENT_QUOTES | ENT_HTML5, 'UTF-8'))));
    $typeStr = trim((string)($d['type'] ?? $d['class'] ?? '国漫'));
    $remarksStr = trim((string)($d['note'] ?? $d['remarks'] ?? ''));
    if ($remarksStr === '' && !empty($lines[0]['episodes'])) {
        $remarksStr = '共' . count($lines[0]['episodes']) . '集';
    }

    return [
        'id'          => $fullId,
        'name'        => $name,
        'pic'         => function_exists('abs_img') ? abs_img((string)($d['pic'] ?? '')) : (string)($d['pic'] ?? ''),
        'year'        => (string)($d['year'] ?? ''),
        'area'        => (string)($d['area'] ?? ''),
        'typeName'    => $typeStr,
        'class'       => $typeStr,
        'score'       => (string)($d['score'] ?? $d['douban_score'] ?? ''),
        'actor'       => (string)($d['actor'] ?? ''),
        'director'    => (string)($d['director'] ?? ''),
        'blurb'       => $cleanContent,
        'content'     => $cleanContent,
        'remarks'     => $remarksStr,
        'lines'       => $lines,
        'related'     => $withRelated ? dmghg_build_related($d, $fullId) : [],
        'needResolve' => true,
    ];
}

/**
 * 从片名中提取核心系列词（用于关联同系列续作/剧场版/OVA/SP）。
 * 例：「CLANNAD AFTER STORY」→「CLANNAD」，「鬼灭之刃 柱训练篇」→「鬼灭之刃」，「狐妖小红娘 无暮篇」→「狐妖小红娘」。
 */
function dmghg_extract_series_key(string $name): string {
    $s = trim(html_entity_decode($name, ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    if ($s === '') return '';

    // 去掉括号内的版本/语言标注，如 [BD] (无修) （国语） 【剧场版】
    $s = preg_replace('/[\(\[（【][^\)\]）】]{0,24}[\)\]）】]/u', ' ', $s);
    // 去掉常见季数、篇章、剧场版、OVA/SP 后缀
    $s = preg_replace('/\s*(第\s*[一二三四五六七八九十百0-9]+\s*[季部期篇话集]|Season\s*\d+|Part\s*\d+|Cour\s*\d+|OVA\d*|OAD\d*|SP\d*|剧场版|特别篇|完结篇|重制版|总集篇|番外篇|动态漫|国语版?|粤语版?|日语版?|无修版?|BD版?).*$/iu', '', $s);
    // 去掉英文续作常见副标题（如 CLANNAD AFTER STORY -> CLANNAD）
    $s = preg_replace('/\s+(after\s+story|another\s+world|the\s+movie|final\s+season|next\s+generations).*$/iu', '', $s);
    // 如果包含冒号/破折号副标题，取前半主标题
    if (preg_match('/^([^:：\-—–~～]{2,30})[:：\-—–~～]/u', $s, $m)) {
        $s = trim($m[1]);
    }
    // 中文片名带空格分篇章（如「狐妖小红娘 无暮篇」→「狐妖小红娘」）
    if (preg_match('/^([\x{4e00}-\x{9fff}]{2,12})\s+.+$/u', $s, $m2)) {
        $s = trim($m2[1]);
    }
    // 去掉末尾独立罗马数字或纯数字季号（如 II / III / 2）
    $s = preg_replace('/\s+(II|III|IV|V|VI|\d{1,2})$/i', '', trim($s));
    $s = trim($s);

    return mb_strlen($s, 'UTF-8') >= 2 ? $s : trim($name);
}

/**
 * 为 dmghg（日番 / 国漫 / 美漫 / 特摄）生成关联推荐：
 * 1) 优先按核心系列词搜索同系列续作/剧场版/OVA（如看 CLANNAD 优先关联 CLANNAD AFTER STORY 等）
 * 2) 若上游自带关联则补充
 * 3) 准确识别频道（20日番 / 21国漫 / 22剧场版 / 23美漫 / 25特摄），再用同频道同类型补齐
 */
function dmghg_build_related(array $d, string $selfId, int $target = 18): array {
    $out = [];
    $seen = [$selfId => true];

    $push = static function (array $item) use (&$out, &$seen, $target): void {
        if (count($out) >= $target) return;
        $id = (string)($item['id'] ?? '');
        if ($id === '' || isset($seen[$id])) return;
        $seen[$id] = true;
        $out[] = [
            'id'      => $id,
            'name'    => (string)($item['name'] ?? ''),
            'pic'     => (string)($item['pic'] ?? ''),
            'year'    => (string)($item['year'] ?? ''),
            'score'   => (string)($item['score'] ?? ''),
            'remarks' => (string)($item['remarks'] ?? ''),
        ];
    };

    $norm = static function (string $s): string {
        $s = mb_strtolower($s, 'UTF-8');
        return (string)preg_replace('/[^\p{L}\p{N}]+/u', '', $s);
    };

    $hasCache = function_exists('list_cache_key') && function_exists('list_cache_get') && function_exists('list_cache_set');

    // 1) 同系列优先：用核心系列词搜全站 dmghg，把真正同系列的续作/剧场版/OVA 放最前面
    $seriesKey = dmghg_extract_series_key((string)($d['name'] ?? ''));
    $seriesNorm = $norm($seriesKey);
    if ($seriesNorm !== '' && mb_strlen($seriesNorm, 'UTF-8') >= 2) {
        $sck = $hasCache ? list_cache_key(['s' => 'dmghg_ser', 'k' => $seriesNorm]) : '';
        $sList = ($hasCache && $sck !== '') ? list_cache_get($sck, 600) : null;
        if (!is_array($sList)) {
            $sRes = dmghg_list(1, 24, $seriesKey, '', (int)DMGHG_CH_GUOMAN);
            $sList = is_array($sRes['list'] ?? null) ? $sRes['list'] : [];
            if ($hasCache && $sck !== '') {
                list_cache_set($sck, $sList);
            }
        }
        // 只保留片名确实包含系列词的条目，按前缀匹配优先排序
        $seriesHits = [];
        foreach ($sList as $it) {
            $tNorm = $norm((string)($it['name'] ?? ''));
            if ($tNorm === '' || mb_strpos($tNorm, $seriesNorm, 0, 'UTF-8') === false) continue;
            $rank = (mb_strpos($tNorm, $seriesNorm, 0, 'UTF-8') === 0) ? 0 : 1;
            $seriesHits[] = ['it' => $it, 'r' => $rank];
        }
        usort($seriesHits, static function (array $a, array $b): int {
            return $a['r'] <=> $b['r'];
        });
        foreach ($seriesHits as $sh) {
            $push($sh['it']);
            if (count($out) >= $target) return $out;
        }
    }

    // 2) 若上游详情接口自带关联列表，接着补充
    foreach (['related', 'recommends', 'recommend'] as $rk) {
        if (!is_array($d[$rk] ?? null)) continue;
        foreach ($d[$rk] as $rx) {
            if (!is_array($rx)) continue;
            $fmt = dmghg_format_list_item($rx);
            if ($fmt) $push($fmt);
        }
    }
    if (count($out) >= $target) return $out;

    // 3) 准确识别所属频道（20=日番 / 21=国漫 / 22=剧场版 / 23=美漫 / 25=特摄）
    $ch = (int)($d['channel'] ?? $d['channel_id'] ?? 0);
    if (!in_array($ch, [20, 21, 22, 23, 25, 32], true)) {
        $area = (string)($d['area'] ?? '');
        $typeStr = (string)($d['type'] ?? '');
        $nameStr = (string)($d['name'] ?? '');
        $meta = $typeStr . ' ' . $area . ' ' . $nameStr;
        if (preg_match('#特摄|奥特曼|假面骑士|超级战队#u', $meta)) {
            $ch = 25;
        } elseif (preg_match('#欧美|美漫|美国|英国|法国|加拿大#u', $meta)) {
            $ch = 23;
        } elseif (preg_match('#日本|日漫|日番#u', $meta)) {
            $ch = 20;
        } elseif (preg_match('#中国|大陆|国产|国漫|台湾|香港#u', $meta)) {
            $ch = (int)DMGHG_CH_GUOMAN;
        } elseif (preg_match('/^[A-Za-z0-9\s\-!?:.\x27\x22]+$/', $nameStr)) {
            // 纯英文/罗马音片名（如 CLANNAD）默认按日番频道兜底，避免误归国漫
            $ch = 20;
        } else {
            $ch = (int)DMGHG_CH_GUOMAN;
        }
    }

    // 4) 缓存拉取同频道候选池（600s），避免每次进详情都重复请求上游
    $fetchPool = static function (int $channel, string $type) use ($hasCache): array {
        $ck = '';
        if ($hasCache) {
            $ck = list_cache_key(['s' => 'dmghg_rel', 'ch' => $channel, 'typ' => $type]);
            $hit = list_cache_get($ck, 600);
            if (is_array($hit)) return $hit;
        }
        $res = dmghg_list(1, 24, '', $type, $channel);
        $list = is_array($res['list'] ?? null) ? $res['list'] : [];
        if ($hasCache && $list) {
            list_cache_set($ck, $list);
        }
        return $list;
    };

    // 5) 先按同频道 + 首个有效标签补齐
    $firstType = '';
    $rawType = trim((string)($d['type'] ?? ''));
    if ($rawType !== '') {
        $parts = preg_split('#[\s,，/|]+#u', $rawType, -1, PREG_SPLIT_NO_EMPTY);
        foreach ($parts as $pt) {
            if ($pt !== '全部' && in_array($pt, DMGHG_CATS, true)) {
                $firstType = $pt;
                break;
            }
        }
    }

    if ($firstType !== '') {
        foreach ($fetchPool($ch, $firstType) as $it) {
            $push($it);
            if (count($out) >= $target) return $out;
        }
    }

    // 6) 最后用同频道列表兜底
    foreach ($fetchPool($ch, '') as $it) {
        $push($it);
        if (count($out) >= $target) return $out;
    }

    return $out;
}
/**
 * 从分集 url 的规格串解析出播放入口。
 *
 * 规格格式："dmghg|{id}|{play}|{part}"
 *
 * @return array|null ['id'=>, 'play'=>, 'part'=>]
 */
function dmghg_parse_spec(string $spec): ?array {
    if (strpos($spec, 'dmghg|') !== 0) return null;
    $p = explode('|', $spec);
    if (count($p) < 4) return null;
    return ['id' => $p[1], 'play' => $p[2], 'part' => $p[3]];
}

/**
 * 完整播放解析：规格串 → 直链。
 *
 * 两步：
 *   ① /pc/video/play 拿 url 字段（new-xxx）
 *   ② dmghg_resolve_play(url) → m3u8
 */
function dmghg_play(string $spec): ?array {
    $s = dmghg_parse_spec($spec);
    if (!$s) return null;

    // 90 秒短缓存：同一集重播、切线或刷新页面无需重复走两次上游加密解析
    $pdir = __DIR__ . '/.play-cache';
    $pfile = $pdir . '/' . md5($spec) . '.json';
    if (empty($_GET['nocache']) && is_file($pfile)) {
        $mt = @filemtime($pfile);
        if ($mt !== false && (time() - $mt) < 90) {
            $raw = @file_get_contents($pfile);
            if (is_string($raw)) {
                $cached = json_decode($raw, true);
                if (is_array($cached) && !empty($cached['url'])) {
                    return $cached;
                }
            }
        }
    }

    $savePlayCache = function (array $res) use ($pdir, $pfile): array {
        if (!is_dir($pdir)) @mkdir($pdir, 0755, true);
        @file_put_contents($pfile, json_encode($res, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), LOCK_EX);
        return $res;
    };

    $d = dmghg_get('/pc/video/play', [
        'id'   => $s['id'],
        'play' => $s['play'],
        'part' => $s['part'],
    ]);
    if (!$d) return null;

    /**
     * 逐条线路尝试，第一条失败就换下一条。
     *
     * 上游偶尔会给「直链线路」：ps=0 且 url 本身就是 http(s) 地址，
     * 这种不需要再做 md5 签名解析，直接用。
     */
    foreach ((array)$d as $ln) {
        if (!is_array($ln)) continue;

        $urlField = trim((string)($ln['url'] ?? ''));
        if ($urlField === '') continue;

        $ps = isset($ln['ps']) ? (int)$ln['ps'] : -1;

        if ($ps <= 0 && preg_match('#^https?://#i', $urlField)) {
            $direct = dmghg_rewrite($urlField);
            $type = dmghg_media_type($direct);
            return $savePlayCache([
                'url'   => $direct,
                'type'  => $type,
                'lines' => [[
                    'url'    => $direct,
                    'type'   => $type,
                    'name'   => trim((string)($ln['resolution'] ?? $ln['name'] ?? '')),
                    'vcodec' => '',
                    'width'  => 0,
                    'height' => 0,
                ]],
            ]);
        }

        if (!preg_match('#^(?:new-)?[a-f0-9]{32}$#i', $urlField)) continue;

        $r = dmghg_resolve_play($urlField);
        if ($r) return $savePlayCache($r);
    }

    return null;
}
/**
 * 中文数字 / 阿拉伯数字 → 阿拉伯数字字符串。
 * 用于把「第二季」「第2部分」这类统一成 "2"。
 */
function cn2num(string $s): string {
    $s = trim($s);
    if ($s === '') return '';
    if (ctype_digit($s)) return $s;

    static $map = [
        '一' => '1', '二' => '2', '三' => '3', '四' => '4', '五' => '5',
        '六' => '6', '七' => '7', '八' => '8', '九' => '9', '十' => '10',
        '十一' => '11', '十二' => '12',
    ];
    return $map[$s] ?? '';
}

/**
 * 剁掉名字里的「季 / Part / 篇」等修饰，只留番名主体。
 *
 * 「钻石王牌第四季part2」        → 「钻石王牌」
 * 「钻石王牌act2第二季第2部分」   → 「钻石王牌act2」
 * 「鬼灭之刃刀匠村篇」           → 「鬼灭之刃刀匠村」
 *
 * act 序号要保留，它是区分不同季的关键（act2 = 第二部）。
 */
function strip_season_suffix(string $s): string {
    $s = (string)$s;
    if ($s === '') return '';

    // 1) 去 Part N / 第N部分 / 第Nクール / 第N期
    $s = preg_replace('#(?:part|part\.)\s*\d+#iu', '', $s);
    $s = preg_replace('#第\s*[一二三四五六七八九十\d]+\s*(?:部分|クール|期)#u', '', $s);

    // 2) 去「第N季」
    $s = preg_replace('#第\s*[一二三四五六七八九十\d]+\s*季#u', '', $s);

    // 3) 去「最终季」「完结篇」「剧场版」这类
    $s = preg_replace('#(?:最终季|最終季|完结篇|完結篇|剧场版|劇場版|ova|oad|特别篇|总集篇)#iu', '', $s);

    return trim((string)$s);
}

/**
 * 去掉名字末尾的「裸序号」：阿拉伯数字 / 全角罗马数字。
 *
 * 「魔法姐妹露露与莉莉2」→「魔法姐妹露露与莉莉」
 * 「铳墓 Ⅱ」            →「铳墓」
 *
 * 只在数字前一位是中日文字或空格时才当序号；
 * 这样「act2」「乱马1/2」这种拉丁后缀 / 分数不会被误伤。
 */
function strip_trailing_num(string $s): string {
    $s = (string)$s;
    $s = preg_replace('#[\x{2160}-\x{2169}]\s*$#u', '', $s);     // Ⅰ..Ⅹ
    $s = preg_replace('#(?<=[\x{4e00}-\x{9fff}\x{3040}-\x{30ff}\s])\d+\s*$#u', '', $s);
    return trim($s);
}

/**
 * 抽「第几季 / 第几部分」的序号。
 *
 * 「魔法姐妹露露与莉莉2」        → 2
 * 「魔法姐妹露露特莉莉 第2部分」  → 2
 * 「钻石王牌 act2 第二季 第2部分」→ 2（先按「第N季」取到 2）
 * 取不到返回 -1。
 */
function season_num(string $s): int {
    $s = (string)$s;
    if (preg_match('#第\s*([一二三四五六七八九十\d]+)\s*(?:季|期|部分|篇|クール|シーズン)#u', $s, $m)) {
        $n = cn2num($m[1]);
        if ($n !== '') return (int)$n;
    }
    if (preg_match('#(?:part|season)\s*(\d+)#iu', $s, $m)) return (int)$m[1];
    if (strip_trailing_num($s) !== $s && preg_match('#\d+\s*$#u', $s, $m)) return (int)$m[0];
    return -1;
}

/**
 * 最长公共子串长度（按 UTF-8 字符计）。
 *
 * 给「露露与莉莉 / 露露特莉莉」这类只差一两字的译名兜底。
 * 名字都很短（<30 字），O(n*m) DP 完全够用。
 */
function lcs_len(string $a, string $b): int {
    $A = preg_split('//u', $a, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $B = preg_split('//u', $b, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $la = count($A);
    $lb = count($B);
    if ($la === 0 || $lb === 0) return 0;

    $prev = array_fill(0, $lb + 1, 0);
    $best = 0;
    for ($i = 1; $i <= $la; $i++) {
        $cur = array_fill(0, $lb + 1, 0);
        $ai = $A[$i - 1];
        for ($j = 1; $j <= $lb; $j++) {
            if ($ai === $B[$j - 1]) {
                $cur[$j] = $prev[$j - 1] + 1;
                if ($cur[$j] > $best) $best = $cur[$j];
            }
        }
        $prev = $cur;
    }
    return $best;
}

/* ---------- 日番目录索引 ---------- */
/*
 * 为什么要有索引：
 *
 *   上游 /pc/video/search 不稳 —— 同一个词隔几秒再查，经常从 0 条变 7 条，
 *   反过来也会。靠搜索给 3000+ 部日番挂备用源，必然漏配一大片。
 *
 *   而 /pc/video/list 是稳的，日番频道（channel=20）共 3259 部，
 *   基本就是 GiriGiri 日番目录的镜像。把目录整份拉下来存成 json，
 *   匹配改成「本地全表扫描」：不抖、不慢、覆盖全。
 *
 *   代价：索引 3 天刷新一次（后台任务，不阻塞请求）。
 */
function dmghg_cat_path(): string {
    return __DIR__ . '/.dmghg-cat.json';
}

/** @return array|null [['i'=>id,'n'=>name,'y'=>year,'k'=>norm,'s'=>主体词norm,'q'=>季号], ...] */
function dmghg_cat_load(): ?array {
    static $memo = false;
    if ($memo !== false) return $memo;

    $p = dmghg_cat_path();
    if (!is_file($p)) return $memo = null;

    $raw = @file_get_contents($p);
    if (!is_string($raw) || $raw === '') return $memo = null;

    $j = json_decode($raw, true);
    if (!is_array($j) || !is_array($j['items'] ?? null) || !$j['items']) return $memo = null;

    return $memo = $j['items'];
}

function dmghg_cat_stale(): bool {
    $p = dmghg_cat_path();
    if (!is_file($p)) return true;
    $m = @filemtime($p);
    return $m === false || (time() - $m) > DMGHG_CAT_TTL;
}

/** 名字归一化：解实体、繁转简、全角转半角、去标点、小写 */
function dmghg_norm_name(string $s): string {
    $s = html_entity_decode($s, ENT_QUOTES | ENT_HTML5, 'UTF-8');

    // 港台译名常用繁体（「再見菈菈」），不转成简体永远对不上
    static $tr = false;
    if ($tr === false) {
        $tr = class_exists('Transliterator') ? \Transliterator::create('Traditional-Simplified') : null;
    }
    if ($tr) {
        $r = $tr->transliterate($s);
        if (is_string($r) && $r !== '') $s = $r;
    }

    if (function_exists('mb_convert_kana')) {
        $s = mb_convert_kana($s, 'as', 'UTF-8');
    }
    $s = preg_replace('#[\s　·・:：!！?？,，.。、\-—_~～"“”\'‘’()（）\[\]【】/\\\]#u', '', $s);

    // 中文名里夹英文单词（「铁旅！meet with 铁道少女」），英文只会拉低相似度
    if (preg_match('#[\x{4e00}-\x{9fff}\x{3040}-\x{30ff}]#u', (string)$s)) {
        $s = preg_replace('#[A-Za-z]+#u', '', (string)$s);
    }

    return mb_strtolower_safe((string)$s);
}

/**
 * 拉全量日番目录，写索引文件。
 *
 * @return int 写入的条目数（0 表示失败，旧索引保留）
 */
function dmghg_cat_build(): int {
    @set_time_limit(600);

    // 刚建过就别重复拉（并发请求可能同时触发）
    if (!dmghg_cat_stale()) return 0;

    // 只允许一个进程建索引，避免同一次过期被多个请求各拉一遍
    $lock = @fopen(__DIR__ . '/.dmghg-cat.lock', 'c');
    if (!$lock) return 0;
    if (!flock($lock, LOCK_EX | LOCK_NB)) { fclose($lock); return 0; }

    // ① 每个频道先取第 1 页，拿 total
    $first = [];
    foreach (DMGHG_CAT_CHANNELS as $ch) {
        $first[$ch] = dmghg_get('/pc/video/list', [
            'channel' => $ch,
            'page'    => '1',
            'limit'   => (string)DMGHG_CAT_PAGE,
        ]);
    }

    // ② 其余页并发拉
    $reqs = [];
    $pages = [];
    foreach ($first as $ch => $d) {
        if (!$d) continue;
        $total = (int)($d['total'] ?? 0);
        $n = max(1, min(400, (int)ceil($total / DMGHG_CAT_PAGE)));
        $pages[$ch] = $n;
        for ($p = 2; $p <= $n; $p++) {
            $reqs[] = ['/pc/video/list', ['channel' => (string)$ch, 'page' => (string)$p, 'limit' => (string)DMGHG_CAT_PAGE]];
        }
    }

    $items = [];
    $seen  = [];
    $push = function (array $d) use (&$items, &$seen): void {
        foreach ((array)($d['items'] ?? []) as $x) {
            $id = (string)($x['id'] ?? '');
            $nm = trim((string)($x['name'] ?? ''));
            if ($id === '' || $nm === '' || isset($seen[$id])) continue;
            $seen[$id] = 1;

            $items[] = [
                'i' => $id,
                'n' => $nm,
                'y' => (string)($x['year'] ?? ''),
                'k' => mb_substr_safe(dmghg_norm_name($nm), 0, 30),
                's' => mb_substr_safe(dmghg_norm_name(strip_trailing_num(strip_season_suffix($nm))), 0, 30),
                'q' => season_num($nm),
            ];
        }
    };

    foreach ($first as $d) {
        if ($d) $push($d);
    }

    foreach (dmghg_get_many($reqs, 6, 25) as $d) {
        if ($d) $push($d);
    }

    if (count($items) < 500) return 0;   // 拉崩了就保留旧索引

    $tmp = dmghg_cat_path() . '.tmp';
    $ok = @file_put_contents($tmp, json_encode(
        ['ts' => time(), 'items' => $items],
        JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
    ), LOCK_EX);
    if ($ok === false) return 0;

    @rename($tmp, dmghg_cat_path());

    flock($lock, LOCK_UN);
    fclose($lock);
    return count($items);
}

/**
 * 在本地目录里给 GiriGiri 片名找 dmghg 条目。
 *
 * 打分规则：
 *   片名完全一致            100
 *   去季名后一致             72（同一部番不同季）
 *   互相包含                45~66
 *   前 4 字一致             50
 *   最长公共子串 ≥60%        48~66
 *   同年 +30 / 差一年 +10 / 差太多（且名字不是高度一致）直接否
 *   季号一致 +12 / 冲突 -8（只当微调，两站季号对不齐）
 *
 * @return array|null 命中的目录条目
 */
function dmghg_cat_match(string $name, string $year, array $items): ?array {
    $nt = mb_substr_safe(dmghg_norm_name($name), 0, 30);
    if ($nt === '') return null;
    $st = mb_substr_safe(dmghg_norm_name(strip_trailing_num(strip_season_suffix($name))), 0, 30);
    $tS = season_num($name);
    $ty = (int)$year;

    $best = null;
    $bestScore = 0;

    foreach ($items as $it) {
        $nc = (string)($it['k'] ?? '');
        if ($nc === '') continue;
        $sc = (string)($it['s'] ?? '');
        $cy = (int)($it['y'] ?? '');

        // 年份粗筛：差太多且名字不可能完全一致时直接跳过，省掉子串计算
        $yeardiff = ($ty > 0 && $cy > 0) ? abs($ty - $cy) : -1;

        $score = 0;
        $shortPrefix = false;
        if ($nc === $nt) {
            $score = 100;
        } elseif (mb_strlen_safe($nt) >= 2 && mb_strlen_safe($nt) <= 3
            && str_starts_with($nc, $nt)) {
            // 极短片名（「鸦」「双恋」）：候选以它开头且同年份才算
            $score = 68;
            $shortPrefix = true;
        } else {
            if ($yeardiff > 1 && $sc !== $st) continue;

            if ($st !== '' && $sc !== '' && $sc === $st) {
                $score = 72;
            } elseif ($st !== '' && $sc !== '' && mb_strlen_safe($st) > 2
                && (str_contains($st, $sc) || str_contains($sc, $st))) {
                $score = 66 - abs(mb_strlen_safe($st) - mb_strlen_safe($sc)) * 4;
                if ($score < 45) $score = 45;
            } else {
                $A = $st !== '' ? $st : $nt;
                $B = $sc !== '' ? $sc : $nc;
                $maxL = max(mb_strlen_safe($A), mb_strlen_safe($B));
                $minL = min(mb_strlen_safe($A), mb_strlen_safe($B));
                if ($minL >= 4) {
                    if (mb_substr_safe($A, 0, 4) === mb_substr_safe($B, 0, 4)) {
                        $score = 50;
                    } else {
                        $lcs = lcs_len($A, $B);
                        if ($lcs >= 4 && $lcs * 10 >= $minL * 6) {
                            $score = 48 + (int)round($lcs / $minL * 18);
                        } else {
                            // 子序列兜底：容许译名中间多字/少字（「侦探已死」/「侦探已经死了」）
                            $sub = lcs_sub_len($A, $B);
                            if ($sub >= 4 && $sub * 10 >= $maxL * 6) {
                                $score = 45 + (int)round($sub / $maxL * 15);
                            }
                        }
                    }
                }

                // 字符集兜底：词序不同（「JOJO的奇妙冒险 飙马野郎」vs「飙马野郎 JOJO的奇妙冒险」）
                if ($score <= 0 && $yeardiff === 0) {
                    $saU = array_unique(preg_split('//u', $A, -1, PREG_SPLIT_NO_EMPTY));
                    $sbU = array_unique(preg_split('//u', $B, -1, PREG_SPLIT_NO_EMPTY));
                    $inter = count(array_intersect($saU, $sbU));
                    $union  = count(array_merge($saU, $sbU));
                    if ($union > 0 && $inter / $union >= 0.85) {
                        $score = 60;
                    }
                }
            }
        }
        if ($score <= 0) continue;

        $cS = (int)($it['q'] ?? -1);
        if ($tS > 0 && $cS > 0) {
            $score += ($tS === $cS) ? 12 : -8;
        } elseif ($tS > 0 && $cS <= 0) {
            $score -= 5;
        } elseif ($tS <= 0 && $cS > 0) {
            $score -= 8;
        }

        if ($yeardiff === 0) {
            $score += 30;
        } elseif ($yeardiff === 1) {
            $score += 10;
        } elseif ($yeardiff > 1 && $score < 72) {
            $score = 0;
        }

        // 短名开头规则只在同年成立（「双恋」≠「双恋 Alternative」）
        if ($shortPrefix && $yeardiff !== 0) $score = 0;

        if ($score > $bestScore) {
            $bestScore = $score;
            $best = $it;
        }
    }

    return ($best && $bestScore >= 60) ? $best : null;
}

/* ---------- 备用源结果缓存 ---------- */
/*
 * 一次 detail 最多要打 5 次上游搜索（每次约 1s），日番目录 3000+，
 * 不缓存的话详情页会慢到没法看。命中结果缓存 6 小时，
 * 「没匹配到」也缓存 20 分钟，避免反复空跑。
 */
function dmghg_bk_cache_file(string $name, string $year): string {
    return __DIR__ . '/.dmghg-bk/' . md5(mb_strtolower_safe($name) . '#' . $year) . '.json';
}

/** @return array|null null=未命中缓存；数组（可能为空）=缓存结果 */
function dmghg_bk_cache_get(string $name, string $year): ?array {
    $f = dmghg_bk_cache_file($name, $year);
    if (!is_file($f)) return null;
    $raw = @file_get_contents($f);
    if (!is_string($raw) || $raw === '') return null;

    $j = json_decode($raw, true);
    if (!is_array($j) || !isset($j['exp'])) return null;
    if ((int)$j['exp'] < time()) { @unlink($f); return null; }

    return is_array($j['lines'] ?? null) ? $j['lines'] : [];
}

function dmghg_bk_cache_put(string $name, string $year, array $lines): void {
    $f = dmghg_bk_cache_file($name, $year);
    $dir = dirname($f);
    if (!is_dir($dir)) @mkdir($dir, 0755, true);

    @file_put_contents($f, json_encode(
        ['exp' => time() + ($lines ? 21600 : 1200), 'lines' => $lines],
        JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
    ), LOCK_EX);
}

/**
 * 最长公共子序列长度（按 UTF-8 字符计）。
 *
 * 中文译名常在中途多字/少字：
 *   「侦探已死 第二季」 vs dmghg「侦探已经死了。 第二季」
 *   「铁旅 邂逅铁道少女」 vs dmghg「铁旅！meet with 铁道少女」
 * 这类只丢字不加字的情况，子串比不过，子序列能。
 */
function lcs_sub_len(string $a, string $b): int {
    $A = preg_split('//u', $a, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $B = preg_split('//u', $b, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    $la = count($A);
    $lb = count($B);
    if ($la === 0 || $lb === 0) return 0;
    if ($la * $lb > 2500) return 0;   // 太长的不做（避免开销）

    $prev = array_fill(0, $lb + 1, 0);
    for ($i = 1; $i <= $la; $i++) {
        $cur = array_fill(0, $lb + 1, 0);
        $ai = $A[$i - 1];
        for ($j = 1; $j <= $lb; $j++) {
            $cur[$j] = ($ai === $B[$j - 1])
                ? $prev[$j - 1] + 1
                : max($prev[$j], $cur[$j - 1]);
        }
        $prev = $cur;
    }
    return $prev[$lb];
}

/**
 * 给日番找 dmghg 备用线路（南瓜源2）。
 *
 * 用片名去 dmghg 搜索，找到同一部就返回一条 lines 条目。
 *
 * ============ 为什么这么复杂 ============
 *
 * 两个站的译名经常对不上，靠名字硬匹配死路一条：
 *   GiriGiri   「鬼灭之刃 第三季」     dmghg 「鬼灭之刃 刀匠村篇」
 *   GiriGiri   「钻石王牌 第四季 Part 2」
 *              dmghg 「钻石王牌 act2 第二季 第2部分」
 *   GiriGiri   「魔法姐妹露露与莉莉2」  dmghg 「魔法姐妹露露特莉莉 第2部分」
 *   （最后一个只差「与/特」一个字，硬比对永远对不上）
 *
 * 有索引时走 dmghg_cat_match（本地全表扫描，见上面的目录索引注释）；
 * 索引没建好时退回这里的上游搜索。
 *
 * 搜索版策略：逐级降级搜索词 + 「年份/主体词/子串」打分。
 *
 * @param string $name GiriGiri 片名
 * @param string $year GiriGiri 年份
 * @return array lines 条目数组（最多 1 条）
 */
function dmghg_backup_lines(string $name, string $year = ''): array {
    $name = trim($name);
    if ($name === '') return [];

    $cached = dmghg_bk_cache_get($name, $year);
    if ($cached !== null) return $cached;

    $lines = dmghg_backup_lines_calc($name, $year);
    dmghg_bk_cache_put($name, $year, $lines);
    return $lines;
}

function dmghg_backup_lines_calc(string $name, string $year): array {
    // 有索引：本地全表匹配，准且快
    $cat = dmghg_cat_load();
    if ($cat) {
        $hit = dmghg_cat_match($name, $year, $cat);
        if (!$hit) return [];

        $d = dmghg_detail((string)$hit['i']);
        if (!$d || !$d['lines']) return [];

        $out = [];
        foreach ($d['lines'] as $ln) {
            $out[] = ['from' => '南瓜源2', 'episodes' => $ln['episodes']];
        }
        return $out;
    }

    // 索引还没建好：退回上游搜索（会漏、会慢，只是过渡）
    return dmghg_backup_lines_search($name, $year);
}

function dmghg_backup_lines_search(string $name, string $year): array {
    $norm = 'dmghg_norm_name';

    $target  = $norm($name);
    $tSeason = season_num($name);

    // ---------- ① 逐级降级搜索词 ----------
    $base = trim($name);
    $n1   = trim(strip_season_suffix($base));      // 去 季/Part/剧场版…
    $n2   = trim(strip_trailing_num($n1));         // 再去尾部裸序号

    $kwLadder = [$base];
    foreach ([$n1, $n2] as $v) {
        if ($v !== '' && !in_array($v, $kwLadder, true)) $kwLadder[] = $v;
    }

    $first = trim((string)(preg_split('#[\s　]+#u', $n2 ?: $n1 ?: $base)[0] ?? ''));
    if ($first !== '' && !in_array($first, $kwLadder, true)) $kwLadder[] = $first;

    // 前缀兜底：命中就靠它救「只差一字」的译名
    foreach ([6, 4] as $len) {
        $seed = $n2 !== '' ? $n2 : $base;
        if (mb_strlen_safe($seed) > $len) {
            $p = mb_substr_safe($seed, 0, $len);
            if ($p !== '' && !in_array($p, $kwLadder, true)) $kwLadder[] = $p;
        }
    }

    $kwLadder = array_values(array_unique(array_filter(array_map(function ($k) {
        $k = trim((string)$k);
        if ($k === '') return '';
        return mb_strlen_safe($k) > 12 ? mb_substr_safe($k, 0, 12) : $k;
    }, $kwLadder))));

    foreach ($kwLadder as $kw) {
        /**
         * 上游 /pc/video/search 在高频连续请求时会偶发返回 total=0
         * （同一关键词隔几秒再查就正常）。这里最多试 3 次，
         * 否则一次抖动就会导致整部番漏配备用源。
         */
        $res = null;
        foreach ([0, 400000] as $wait) {
            if ($wait > 0) usleep($wait);
            $res = dmghg_list(1, 12, $kw);
            if ($res && $res['list']) break;
        }
        if (!$res || !$res['list']) continue;

        $best = null;
        $bestScore = 0;

        foreach ($res['list'] as $it) {
            $candName = (string)($it['name'] ?? '');
            $cand = $norm($candName);
            if ($cand === '') continue;

            $score = 0;

            if ($cand === $target) {
                $score = 100;
            } else {
                $sa  = $norm(strip_season_suffix($target));
                $sb  = $norm(strip_season_suffix($cand));
                $sa2 = $norm(strip_trailing_num($sa));
                $sb2 = $norm(strip_trailing_num($sb));

                if ($sa !== '' && $sa === $sb) {
                    // 主体词一致 → 同一部番的不同季
                    $score = 72;
                } elseif ($sa2 !== '' && $sa2 === $sb2) {
                    $score = 70;
                } elseif ($sa !== '' && $sb !== '' && mb_strlen_safe($sa) > 2
                    && (str_contains($sa, $sb) || str_contains($sb, $sa))) {
                    $score = 66 - abs(mb_strlen_safe($sa) - mb_strlen_safe($sb)) * 4;
                    if ($score < 45) $score = 45;
                } else {
                    // 最长公共子串兜底（≥60% 且 ≥4 字）
                    $minL = min(mb_strlen_safe($sa2), mb_strlen_safe($sb2));
                    if ($minL >= 4) {
                        $lcs = lcs_len($sa2, $sb2);
                        if ($lcs >= 4 && $lcs * 10 >= $minL * 6) {
                            $score = 48 + (int)round($lcs / $minL * 18);
                        } elseif (mb_substr_safe($sa2, 0, 4) === mb_substr_safe($sb2, 0, 4)) {
                            // 前 4 字完全相同（「公主大人…」这类副标题译法不同的）
                            $score = 50;
                        }
                    }
                }
            }

            // 季度号只做微调，不做硬否。
            // 两个站的季号对不齐（「第四季 Part 2」vs「act2 第二季 第2部分」），
            // 硬卡会把真命中全部毙掉；年份才是主判据。
            $cSeason = season_num($candName);
            if ($tSeason > 0 && $cSeason > 0) {
                $score += ($tSeason === $cSeason) ? 12 : -8;
            } elseif ($tSeason > 0 && $cSeason <= 0) {
                $score -= 5;
            } elseif ($tSeason <= 0 && $cSeason > 0) {
                $score -= 8;
            }

            // 年份校验：最可靠的依据
            $cy = (string)($it['year'] ?? '');
            if ($year !== '' && $cy !== '') {
                $diff = abs((int)$year - (int)$cy);
                if ($diff === 0) {
                    $score += 30;
                } elseif ($diff === 1) {
                    $score += 10;
                } elseif ($score >= 72) {
                    // 片名已经完全对上（字面/去季名后一致），年份差就当上游元数据不准
                } else {
                    $score = 0;   // 其它情况年份差太多直接否掉
                }
            }

            if ($score > $bestScore) {
                $bestScore = $score;
                $best = $it;
            }
        }

        // 阈值 60：同年 + 主体词一致（或高度相似）就过
        if ($best && $bestScore >= 60) {
            $rawId = preg_replace('#^dmghg__#', '', (string)$best['id']);
            if ($rawId === '') continue;

            $d = dmghg_detail($rawId);
            if (!$d || !$d['lines']) continue;

            $out = [];
            foreach ($d['lines'] as $ln) {
                $out[] = ['from' => '南瓜源2', 'episodes' => $ln['episodes']];
            }
            return $out;
        }
    }

    return [];
}

/**
 * mbstring 安全包装。
 *
 * 服务器未必装了 mbstring 扩展，直接调 mb_strlen 会致命错误。
 * 这几个包装在缺扩展时退回单字节函数，保证不崩。
 */
if (!function_exists('mb_strlen_safe')) {
    function mb_strlen_safe(?string $s): int {
        $s = (string)$s;
        return function_exists('mb_strlen') ? mb_strlen($s, 'UTF-8') : strlen($s);
    }
}

if (!function_exists('mb_substr_safe')) {
    function mb_substr_safe(?string $s, int $start, ?int $len = null): string {
        $s = (string)$s;
        if (function_exists('mb_substr')) {
            return $len === null ? mb_substr($s, $start, null, 'UTF-8') : mb_substr($s, $start, $len, 'UTF-8');
        }
        return $len === null ? substr($s, $start) : substr($s, $start, $len);
    }
}

if (!function_exists('mb_strtolower_safe')) {
    function mb_strtolower_safe(?string $s): string {
        $s = (string)$s;
        return function_exists('mb_strtolower') ? mb_strtolower($s, 'UTF-8') : strtolower($s);
    }
}
