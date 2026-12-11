<?php
/**
 * 洛雪 4K 源（mj / 4k60帧）
 *
 * 为什么单独做一个源：
 *   - 画质 1080P 高码率
 *   - 分片带 CORS:*，浏览器可直连
 *   - 但分片伪装成 PNG：前 181 字节是 28×28 假图，之后才是 TS
 *
 * 数据来自 tv.lxyy.club 的聚合接口（它整合了 8 个采集站）。
 *
 * 关键接口：
 *   /api/proxy.php?action=search&wd=<kw>          搜索（返回全部源）
 *   /api/proxy.php?action=search&wd=<kw>&source=mj 只搜 mj 源
 *   /api/proxy.php?action=detail&id=<id>&source=mj  详情（含 m3u8 直链）
 */

declare(strict_types=1);

const LXYY_BASE = 'https://tv.lxyy.club';
/** 洛雪4K 官方解析接口（qilin 官采蓝光用的就是这个） */
const QLP_BASE = 'https://svip.qlplayer.cyou';

/**
 * 可用的采集源。
 *
 * qilin「官采蓝光」/ fy「官方源」：给的是 v.qq.com 页面链接，过 qlplayer 解析。
 *   实测 qilin 1253 kbps、分片来自 migu.cn CDN 17MB/s。
 *   代价：URL 只有 15 秒有效期，必须实时解析。
 *
 * 其余源直接给 m3u8，做备用。
 */
const LXYY_SOURCES = ['qilin', 'fy', 'mj', 'jl', 'md', 'ik'];
/** 这些源的地址是平台页面，播放前要过 qlplayer */
const LXYY_RESOLVE_SOURCES = ['qilin', 'fy'];
const LXYY_SOURCE = 'qilin';   // 默认主源：官采蓝光

function lxyy_headers(): array {
    return [
        'User-Agent: ' . USER_AGENT,
        'Referer: ' . LXYY_BASE . '/',
        'Origin: ' . LXYY_BASE,
        'Accept: application/json, text/plain, */*',
    ];
}

/**
 * 拉 lxyy 接口。
 *
 * 超时默认 25 秒：实测源站单次搜索 0.2~12 秒，波动极大。
 * 之前设 20 秒，遇到慢查询就拿不到数据。
 */
function lxyy_get(string $path, int $timeout = 25): ?array {
    $r = http_get(LXYY_BASE . $path, lxyy_headers(), $timeout);
    if (!$r || (int)($r['code'] ?? 0) !== 200) return null;
    $j = json_decode($r['body'], true);
    return is_array($j) ? $j : null;
}

/**
 * 用洛雪4K 官方接口解析一个 v.qq.com 页面链接。
 *
 * 流程（两步，实测 500~1100ms）：
 *   1. GET {QLP}/?url=<腾讯页>
 *      从返回 HTML 的 playerConfig.apiToken 里取加密 token
 *   2. GET {QLP}/api/resolve.php?token=<token>
 *      返回 {"code":200,"url":"https://img.ruyijx.com/m3u8/xxx.m3u8","type":"m3u8"}
 *
 * 关键限制：拿到的 m3u8 地址只有 15 秒有效期（实测 +15s 就 404），
 * 所以不能缓存，必须每次播放前实时解析。
 */
function qlp_resolve(string $qqUrl): ?string {
    // 1) 取 token
    $h = [
        'User-Agent: ' . USER_AGENT,
        'Referer: ' . LXYY_BASE . '/',
        'Accept: text/html,application/xhtml+xml',
        'Accept-Language: zh-CN,zh;q=0.9',
    ];
    $r = http_get(QLP_BASE . '/?url=' . rawurlencode($qqUrl), $h, 20);
    if (!$r || (int)($r['code'] ?? 0) !== 200) return null;

    $html = (string)($r['body'] ?? '');
    if (!preg_match('/apiToken\s*:\s*"([^"]+)"/', $html, $m)) return null;
    $token = $m[1];

    // 2) 解析
    $h2 = [
        'User-Agent: ' . USER_AGENT,
        'Referer: ' . QLP_BASE . '/?url=' . rawurlencode($qqUrl),
        'Accept: application/json, text/plain, */*',
        'X-Requested-With: XMLHttpRequest',
    ];
    $r2 = http_get(QLP_BASE . '/api/resolve.php?token=' . rawurlencode($token), $h2, 35);
    if (!$r2 || (int)($r2['code'] ?? 0) !== 200) return null;

    $j = json_decode((string)($r2['body'] ?? ''), true);
    if (!is_array($j) || (int)($j['code'] ?? 0) !== 200) return null;

    $url = (string)($j['url'] ?? '');
    return preg_match('#^https?://#i', $url) ? $url : null;
}

/** 转成前端统一格式 */
function lxyy_tidy(array $x): array {
    /**
     * id 格式：mj__<provider>__<rawId>，例如 "mj__jl__630310400484573186"
     *
     * 前缀 mj 表示「走洛雪这一路」，第二段是 lxyy 内部的采集源，
     * 第三段是那个源里的原始 id。前端只认最外层的 mj，
     * 后端 lxyy_detail 再拆出 provider 和 rawId。
     */
    $prov = (string)($x['_src'] ?? $x['source'] ?? LXYY_SOURCE);
    $rawId = (string)($x['id'] ?? '');

    return [
        'id'       => 'mj__' . $prov . '__' . $rawId,
        'name'     => trim((string)($x['name'] ?? '')),
        'sub'      => '',
        'pic'      => (string)($x['pic'] ?? ''),
        'slide'    => '',
        'remarks'  => preg_replace('/\s+/', ' ', (string)($x['remarks'] ?? '')),
        'year'     => (string)($x['year'] ?? ''),
        'area'     => (string)($x['area'] ?? ''),
        'typeName' => (string)($x['type'] ?? ''),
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
        'src'      => 'mj',
        'provider' => $prov,
    ];
}

/**
 * 纯读缓存补 year/pic —— 不发任何网络请求。
 *
 * 列表接口要快，所以这里只查 lxyy-meta.json 里已有的数据。
 * 缺的留给 lxyy_bg_build 在后台慢慢补。
 */
function lxyy_apply_meta_cache(array $rows): array {
    if (!$rows) return $rows;

    static $cache = null;
    if ($cache === null) {
        $cache = [];
        $f = dirname(__DIR__) . '/lxyy-meta.json';
        if (is_file($f)) {
            $raw = @file_get_contents($f);
            if ($raw) {
                $t = json_decode($raw, true);
                if (is_array($t)) $cache = $t;
            }
        }
    }

    foreach ($rows as $i => $r) {
        $key = (string)($r['id'] ?? '');
        if ($key === '' || !isset($cache[$key]) || !is_array($cache[$key])) continue;
        $c = $cache[$key];
        if (empty($r['pic']) && !empty($c['pic']))   $rows[$i]['pic']  = $c['pic'];
        if (empty($r['year']) && !empty($c['year'])) $rows[$i]['year'] = $c['year'];
    }

    return $rows;
}

/**
 * 并发补封面 + 年份。
 *
 * 问题：lxyy 的搜索接口 pic 和 year 都是空的，只有 detail 接口有。
 *      列表页逐个拉详情要 10 秒以上。
 * 解决：curl_multi 并发拉，压到 1-2 秒。
 *
 * 拿到的写进 lxyy-meta.json 缓存，下次直接读，零延迟。
 */
function lxyy_fill_pics(array $rows): array {
    if (!$rows) return $rows;

    $cacheFile = dirname(__DIR__) . '/lxyy-meta.json';
    $cache = [];
    if (is_file($cacheFile)) {
        $raw = @file_get_contents($cacheFile);
        if ($raw) { $t = json_decode($raw, true); if (is_array($t)) $cache = $t; }
    }

    $need = [];
    foreach ($rows as $i => $r) {
        if (!empty($r['pic']) && !empty($r['year'])) continue;
        $key = (string)($r['id'] ?? '');
        if ($key === '') continue;

        $c = $cache[$key] ?? null;
        if (is_array($c)) {
            if (empty($r['pic']) && !empty($c['pic']))   $rows[$i]['pic']  = $c['pic'];
            if (empty($r['year']) && !empty($c['year'])) $rows[$i]['year'] = $c['year'];
        }
        // 之前试过但拉不到（标记 miss），不再重试，避免每次翻页都卡
        if (isset($cache[$key]['miss'])) continue;

        if (empty($rows[$i]['pic']) || empty($rows[$i]['year'])) {
            $need[$key] = $i;
            if (count($need) >= 6) break;   // 单次最多并发 12 个
        }
    }

    if (!$need) return $rows;

    $mh = curl_multi_init();
    $handles = [];
    foreach ($need as $key => $idx) {
        $parts = explode('__', $key);
        $prov = count($parts) >= 3 ? $parts[1] : LXYY_SOURCE;
        $rawId = count($parts) >= 3 ? implode('__', array_slice($parts, 2)) : (count($parts) === 2 ? $parts[1] : $key);

        $url = LXYY_BASE . '/api/proxy.php?action=detail&id=' . rawurlencode($rawId) . '&source=' . rawurlencode($prov);
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => 20,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_ENCODING       => '',
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => lxyy_headers(),
        ]);
        curl_multi_add_handle($mh, $ch);
        $handles[$key] = $ch;
    }

    $running = null;
    do {
        curl_multi_exec($mh, $running);
        curl_multi_select($mh, 0.4);
    } while ($running > 0);

    foreach ($handles as $key => $ch) {
        $body = curl_multi_getcontent($ch);
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        if (!isset($cache[$key]) || !is_array($cache[$key])) $cache[$key] = [];

        if (!$body) {
            $cache[$key]['miss'] = 1;
            continue;
        }

        $j = json_decode((string)$body, true);
        $d = $j['details'][0] ?? null;
        if (!$d) {
            $cache[$key]['miss'] = 1;
            continue;
        }

        $idx = $need[$key];
        $pic  = (string)($d['pic'] ?? '');
        $year = (string)($d['year'] ?? '');

        if ($pic !== '' && empty($rows[$idx]['pic']))   $rows[$idx]['pic']  = $pic;
        if ($year !== '' && empty($rows[$idx]['year'])) $rows[$idx]['year'] = $year;

        if ($pic !== '')  $cache[$key]['pic']  = $pic;
        if ($year !== '') $cache[$key]['year'] = $year;
        // 两个都拿不到才算 miss
        if ($pic === '' && $year === '') $cache[$key]['miss'] = 1;
    }
    curl_multi_close($mh);

    if (count($cache)) {
        @file_put_contents($cacheFile, json_encode($cache, JSON_UNESCAPED_UNICODE), LOCK_EX);
    }

    return $rows;
}

/** 判定是不是国漫。lxyy 的 type 字段里动漫类只有这几种写法。 */
function lxyy_is_guoman(array $x): bool {
    $t = (string)($x['type'] ?? '');
    if ($t === '动漫') return true;
    // 「国创（B站）」这类，用 strpos 不用 mb_strpos（服务器可能没 mbstring）
    if ($t !== '' && (strpos($t, '国创') !== false || strpos($t, '动漫') !== false)) return true;

    // type 缺失时看分类名兜底
    $c = (string)($x['categoryName'] ?? '');
    return $c === '国产动漫' || $c === '动漫';
}

/**
 * 热词库。
 *
 * lxyy 只有搜索接口，没有分类列表。首页那批内容靠这张表轮流搜出来。
 * 关键词覆盖：头部大IP / 玄幻修仙 / 热血战斗 / 古风 / 科幻 / 日常
 * 目标：跑完一轮能凑够 200 部不重复的国漫。
 */
function lxyy_hot_words(): array {
    return [
        // 头部大 IP
        '斗罗', '斗破', '凡人', '吞噬', '遮天', '仙逆', '完美世界', '神印王座',
        '武动乾坤', '大主宰', '元尊', '沧元图', '星辰变', '盘龙', '雪鹰领主',
        '修罗武神', '万相之王', '圣墟', '深空彼岸', '夜的命名术',
        // 修仙玄幻
        '剑来', '诛仙', '凡人修仙', '一世之尊', '诡秘之主', '择天记',
        '武庚纪', '武神', '万界', '仙武', '神墓', '龙蛇演义',
        '牧神记', '光阴之外', '赤心巡天', '仙工开物', '斩神',
        // 热血战斗
        '灵笼', '一人之下', '刺客伍六七', '雾山五行', '时光代理人',
        '镖人', '大理寺', '狐妖小红娘', '镇魂街', '少年歌行',
        '百妖谱', '罗小黑', '非人哉', '汉化日记', '万圣街',
        // 科幻/机甲
        '三体', '残次品', '末日', '机神', '未来', '黎明之剑',
        // 古风/武侠
        '秦时明月', '天行九歌', '画江湖', '侠岚',
        '少年白马', '雪中悍刀行', '剑王朝', '山河剑心',
        // 都市/日常/搞笑
        '大王饶命', '开局', '重生', '系统',
        '修真', '聊天群', '奶爸', '神级', '全能',
        // 2024-2026 新番
        '大奉打更人', '明日方舟', '鸣潮', '诡秘',
        '灵剑尊', '逆天邪神', '武神主宰', '绝世唐门',
        '西行纪', '武双姝', '山海经', '大鱼海棠',
        '龙族', '斗罗大陆', '无限世界', '第一序列',
        '修真聊天群', '我为邪帝', '她的微笑', '诸天',
        '武炼巅峰', '不灭神王', '神藏', '天道图书馆',
        '大梦主', '大道朝天', '我在精神病院学斩神',
    ];
}

/**
 * 从热词逐个搜国漫，分页构建池子。
 *
 * 为什么分批：一次搜 70 个词要 70 秒，PHP 会超时、用户也等不了。
 * 改成每次只跑 $chunk 个词，把进度存在文件里，
 * 前端反复请求就能一点点把池子喂大。
 *
 * @param int $chunk 这次跑几个词
 * @return array{items:array, done:bool, cursor:int}
 */
function lxyy_build_pool(int $chunk = 12): array {
    $poolFile  = dirname(__DIR__) . '/lxyy-pool.json';
    $stateFile = dirname(__DIR__) . '/lxyy-pool-state.json';

    $words = lxyy_hot_words();
    $total = count($words);

    // 读已有池子和进度
    $all = [];
    $byName = [];
    $cursor = 0;
    $ts = 0;

    if (is_file($poolFile)) {
        $raw = @file_get_contents($poolFile);
        if ($raw) {
            $c = json_decode($raw, true);
            if (is_array($c)) {
                $all = $c['items'] ?? [];
                $ts = (int)($c['ts'] ?? 0);
                foreach ($all as $x) $byName[(string)($x['name'] ?? '')] = true;
            }
        }
    }
    if (is_file($stateFile)) {
        $raw = @file_get_contents($stateFile);
        if ($raw) {
            $s = json_decode($raw, true);
            if (is_array($s)) $cursor = (int)($s['cursor'] ?? 0);
        }
    }

    // 池子过期（超过 6 小时）或已够 200 部 → 从头来
    if ($ts > 0 && time() - $ts > 21600) {
        $all = []; $byName = []; $cursor = 0;
    }
    if ($cursor >= $total) {
        return ['items' => $all, 'done' => true, 'cursor' => $cursor];
    }

    // 记住已有的元数据（year/pic），新增条目时不要把它们冲掉
    $metaMap = [];
    foreach ($all as $x) {
        $s0 = (string)($x['_src'] ?? '');
        $k = $s0 . '__' . (string)($x['id'] ?? '');
        if ($k === '__') continue;
        $metaMap[$k] = ['year' => $x['year'] ?? '', 'pic' => $x['pic'] ?? ''];
    }

    // 这一批词
    $batch = array_slice($words, $cursor, $chunk);
    $batchOk = true;
    $mh = curl_multi_init();
    $hs = [];
    foreach ($batch as $kw) {
        $url = LXYY_BASE . '/api/proxy.php?action=search&wd=' . rawurlencode($kw);
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            /**
             * 源站单次搜索实测 0.2~12 秒（波动极大，偶发慢查询）。
             * 超时设 12 会卡在边界上导致大量空结果，
             * 给到 25 秒留足余量。
             */
            CURLOPT_TIMEOUT        => 25,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_SSL_VERIFYPEER => false,
            CURLOPT_SSL_VERIFYHOST => false,
            CURLOPT_ENCODING       => '',
            CURLOPT_USERAGENT      => USER_AGENT,
            CURLOPT_HTTPHEADER     => lxyy_headers(),
        ]);
        curl_multi_add_handle($mh, $ch);
        $hs[] = $ch;
    }
    $run = null;
    do { curl_multi_exec($mh, $run); curl_multi_select($mh, 0.3); } while ($run > 0);

    foreach ($hs as $ch) {
        $body = curl_multi_getcontent($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_multi_remove_handle($mh, $ch);
        if (PHP_VERSION_ID < 80000) curl_close($ch);

        /**
         * 失败时不推进 cursor —— 让这个批次下次重试。
         * 之前不看结果就推进，源站一慢整批词就永久丢失。
         */
        if (!$body || $httpCode !== 200) {
            $batchOk = false;
            continue;
        }

        $j = json_decode((string)$body, true);
        if (!is_array($j)) {
            $batchOk = false;
            continue;
        }

        foreach (($j['results'] ?? []) as $x) {
            $s = (string)($x['source'] ?? '');
            if (!in_array($s, LXYY_SOURCES, true)) continue;
            if (!lxyy_is_guoman($x)) continue;
            $name = trim((string)($x['name'] ?? ''));
            if ($name === '' || isset($byName[$name])) continue;
            $byName[$name] = true;
            $x['_src'] = $s;
            // 保留之前补到的 year/pic
            $idk = $s . '__' . (string)($x['id'] ?? '');
            if (isset($metaMap[$idk])) {
                if (!empty($metaMap[$idk]['year'])) $x['year'] = $metaMap[$idk]['year'];
                if (!empty($metaMap[$idk]['pic']))  $x['pic']  = $metaMap[$idk]['pic'];
            }
            $all[] = $x;
        }
    }
    curl_multi_close($mh);

    /**
     * 只有整批都成功才推进 cursor。
     * 有任何一个词失败就停在这里，下次重试。
     * 否则源站一抖动，这批词就永久跳过了。
     */
    if ($batchOk) {
        $cursor += count($batch);
    }
    $done = $cursor >= $total;

    @file_put_contents($poolFile, json_encode([
        'ts' => $ts ?: time(),
        'items' => $all,
    ], JSON_UNESCAPED_UNICODE), LOCK_EX);
    @file_put_contents($stateFile, json_encode(['cursor' => $cursor]), LOCK_EX);

    return ['items' => $all, 'done' => $done, 'cursor' => $cursor];
}

/**
 * 后台建池（不阻塞用户）。
 *
 * 服务器没有 cron，但有 fastcgi_finish_request。
 *
 * 实测约束：
 *   - 源站单次搜索 12~14 秒（并发也快不了）
 *   - max_execution_time 300 秒
 *   - 所以一次最多搜 15~20 个词
 *
 * 策略：小批串行，每批 5 个词，4 批约 60~70 秒，
 *      留足余量，下次访问再继续。
 */
function lxyy_bg_build(int $budget = 240): void {
    if (!function_exists('fastcgi_finish_request')) return;

    @ignore_user_abort(true);
    @set_time_limit($budget + 60);
    fastcgi_finish_request();

    $t0 = microtime(true);

    /**
     * 任务优先级：
     *   1. 池子还没建完 → 继续搜热词（这是内容，最重要）
     *   2. 池子够了但缺封面 → 补元数据
     * 两者都在预算内做。
     */
    $rounds = 0;
    while (microtime(true) - $t0 < $budget * 0.6 && $rounds < 6) {
        $rounds++;
        $built = lxyy_build_pool(5);
        if ($built['done']) break;
        usleep(300000);
    }

    // 剩余预算用来补封面/年份
    $poolFile = dirname(__DIR__) . '/lxyy-pool.json';
    while (microtime(true) - $t0 < $budget) {
        if (!is_file($poolFile)) break;
        $raw = @file_get_contents($poolFile);
        $c = $raw ? json_decode($raw, true) : null;
        if (!is_array($c) || empty($c['items'])) break;

        $items = $c['items'];
        $miss = [];
        foreach ($items as $x) {
            if (!empty($x['year']) && !empty($x['pic'])) continue;
            $miss[] = $x;
            if (count($miss) >= 8) break;   // 每轮 8 个，避免单次太久
        }
        if (!$miss) break;   // 全补完了

        $tidied = array_map('lxyy_tidy', $miss);
        lxyy_fill_pics($tidied);

        // 把结果合并回池子文件
        $map = [];
        foreach ($tidied as $t) {
            $map[(string)$t['id']] = ['year' => $t['year'] ?? '', 'pic' => $t['pic'] ?? ''];
        }
        $changed = false;
        foreach ($items as $i => $x) {
            $k = (string)($x['id'] ?? '');
            if (!isset($map[$k])) continue;
            if (empty($x['year']) && !empty($map[$k]['year'])) { $items[$i]['year'] = $map[$k]['year']; $changed = true; }
            if (empty($x['pic']) && !empty($map[$k]['pic']))   { $items[$i]['pic']  = $map[$k]['pic'];  $changed = true; }
        }
        if ($changed) {
            $c['items'] = $items;
            @file_put_contents($poolFile, json_encode($c, JSON_UNESCAPED_UNICODE), LOCK_EX);
        }
        usleep(200000);
    }
}

/**
 * 洛雪列表。
 *
 * 关键词为空 → 从热词池里分页取（每页 24，能一直翻到 200 部）
 * 有关键词   → 直接搜，过滤国漫
 */
function lxyy_list(int $page, int $limit, string $wd = ''): array {
    if ($wd === '') {
        /**
         * 只读池子，不在请求里建池 —— 建池放后台做。
         *
         * 之前是每次请求同步跑一批热词，导致：
         *   首次 24 秒，翻页 10~20 秒，用户等不了。
         *
         * 现在：
         *   请求 → 立刻返回已有数据（毫秒级）
         *   响应发出后 → 后台继续建池
         *   下次访问 → 池子更大
         */
        $poolFile = dirname(__DIR__) . '/lxyy-pool.json';
        $pool = [];
        $cursor = 0;
        $wordsTotal = count(lxyy_hot_words());

        if (is_file($poolFile)) {
            $raw = @file_get_contents($poolFile);
            $c = $raw ? json_decode($raw, true) : null;
            if (is_array($c)) {
                $pool = $c['items'] ?? [];
                // 超过 6 小时就当作过期，重新建
                if ((int)($c['ts'] ?? 0) > 0 && time() - (int)$c['ts'] > 21600) {
                    $pool = [];
                }
            }
        }
        $stateFile = dirname(__DIR__) . '/lxyy-pool-state.json';
        if (is_file($stateFile)) {
            $raw = @file_get_contents($stateFile);
            $s = $raw ? json_decode($raw, true) : null;
            if (is_array($s)) $cursor = (int)($s['cursor'] ?? 0);
        }
        $done = $cursor >= $wordsTotal;

        if (!$pool) {
            // 池子空的：先返回占位，由 index.php 在输出后触发后台建池
            return ['ok' => true, 'page' => $page, 'pagecount' => 1, 'total' => 0,
                    'pageSize' => 1, 'list' => [], 'src' => 'mj', 'building' => true,
                    '_bg_build' => true];
        }

        $total = min(count($pool), 200);   // 上限 200 部

        /**
         * 只从缓存补 year/pic，不发网络请求。
         *
         * 之前这里会同步拉 24 个详情，每个 12 秒 → 首屏 5~12 秒。
         * 现在改成纯读缓存：有就用，没有就留空，
         * 由 lxyy_bg_build 在响应发出后慢慢补。
         */
        $pool = lxyy_apply_meta_cache($pool);

        /**
         * 排序：最新的排前面，但直链源优先。
         *
         * qilin/fy 给的是平台页面链接，要过 qlplayer 解析，
         * 解析失败率不低（尤其优酷/爱奇艺的片子）。
         * jl/md/ik/mj 直接给 m3u8，点了就能播。
         *
         * 所以同一年份内，把直链源排前面，用户少踩坑。
         */
        $directSources = ['jl', 'mj', 'md', 'ik'];
        usort($pool, function ($a, $b) use ($directSources) {
            $ya = (int)($a['year'] ?? 0);
            $yb = (int)($b['year'] ?? 0);
            if ($ya !== $yb) return $yb <=> $ya;

            // 同年份：直链源优先
            $da = in_array((string)($a['_src'] ?? ''), $directSources, true) ? 0 : 1;
            $db = in_array((string)($b['_src'] ?? ''), $directSources, true) ? 0 : 1;
            if ($da !== $db) return $da <=> $db;

            $ra = strpos((string)($a['remarks'] ?? ''), '更新') !== false ? 1 : 0;
            $rb = strpos((string)($b['remarks'] ?? ''), '更新') !== false ? 1 : 0;
            return $rb <=> $ra;
        });

        $slice = array_slice($pool, ($page - 1) * $limit, $limit);
        // 纯内存转换，不联网
        $slice = array_map('lxyy_tidy', $slice);

        /**
         * 池子没建完、或者还有缺封面 → 让 index.php 在输出后触发后台补齐。
         */
        $missingMeta = 0;
        foreach ($pool as $x) {
            if (empty($x['year']) || empty($x['pic'])) $missingMeta++;
        }
        $wantBg = (!$done || $missingMeta > 0);

        return [
            'ok' => true,
            'page' => $page,
            'pagecount' => max(1, (int)ceil($total / max(1, $limit))),
            'total' => $total,
            'pageSize' => $limit,
            'list' => $slice,
            'src' => 'mj',
            'building' => !$done,
            'poolSize' => count($pool),
            '_bg_build' => $wantBg,
        ];
    }

    /**
     * 搜索结果缓存（10 分钟）。
     *
     * 源站未命中缓存时要 12 秒，命中只要 100ms。
     * 加一层本地缓存，同一个词 10 分钟内不再打扰源站。
     */
    $cacheFile = dirname(__DIR__) . '/lxyy-search-cache.json';
    $ck = md5(mb_strtolower($wd));
    if (is_file($cacheFile)) {
        $raw = @file_get_contents($cacheFile);
        $cc = $raw ? json_decode($raw, true) : null;
        if (is_array($cc) && isset($cc[$ck]) && ($cc[$ck]['ts'] ?? 0) > time() - 600) {
            $cached = $cc[$ck]['data'] ?? null;
            if (is_array($cached)) {
                $pageRows = lxyy_apply_meta_cache($cached);
                return [
                    'ok' => true, 'page' => 1, 'pagecount' => 1,
                    'total' => count($pageRows), 'pageSize' => count($pageRows),
                    'list' => $pageRows, 'src' => 'mj', '_cached' => true,
                ];
            }
        }
    }

    // 搜索：不指定 source，拿全部源结果再过滤
    $j = lxyy_get('/api/proxy.php?action=search&wd=' . rawurlencode($wd));
    if (!$j) return ['ok' => false, 'error' => '洛雪源不可达'];

    $rows = [];
    $byName = [];
    foreach (($j['results'] ?? []) as $x) {
        $s = (string)($x['source'] ?? '');
        if (!in_array($s, LXYY_SOURCES, true)) continue;
        if (!lxyy_is_guoman($x)) continue;
        $nameKey = (string)($x['name'] ?? '');
        if ($nameKey === '' || isset($byName[$nameKey])) continue;
        $byName[$nameKey] = true;
        $x['_src'] = $s;
        $rows[] = $x;
    }

    $pageRows = array_map('lxyy_tidy', $rows);

    // 存缓存（只存原始结果，封面走 meta 缓存单独补）
    $cc = is_file($cacheFile) ? (json_decode((string)@file_get_contents($cacheFile), true) ?: []) : [];
    $cc[$ck] = ['ts' => time(), 'data' => $pageRows];
    // 只保留最近 200 个词
    if (count($cc) > 200) {
        uasort($cc, fn($a, $b) => ($b['ts'] ?? 0) <=> ($a['ts'] ?? 0));
        $cc = array_slice($cc, 0, 200, true);
    }
    @file_put_contents($cacheFile, json_encode($cc, JSON_UNESCAPED_UNICODE), LOCK_EX);

    $pageRows = lxyy_apply_meta_cache($pageRows);

    return [
        'ok' => true,
        'page' => 1,
        'pagecount' => 1,
        'total' => count($pageRows),
        'pageSize' => count($pageRows),
        'list' => $pageRows,
        'src' => 'mj',
    ];
}

/**
 * 详情。
 *
 * 返回的 episodes 结构：
 *   details[0].episodes[0].episodes = [{name, url}]  ← url 是 m3u8 直链
 *
 * m3u8 里的分片伪装成 .png，剥离逻辑在前端 hls.js 的 fLoader 里做
 * （和解压 4kvm 时同一套办法）。
 */
function lxyy_detail(string $id): ?array {
    /**
     * id 格式：mj__<provider>__<rawId>，例如 "mj__jl__630310400484573186"
     * 兼容旧格式：
     *   "mj__31734"    → provider 缺失，用默认
     *   "31734"        → 全缺失，用默认
     */
    $parts = explode('__', $id);
    $provider = LXYY_SOURCE;
    $rawId = $id;

    if (count($parts) >= 3) {
        // mj__jl__630310...
        $provider = $parts[1];
        $rawId = implode('__', array_slice($parts, 2));
    } elseif (count($parts) === 2) {
        // mj__31734
        $rawId = $parts[1];
    }

    if (!in_array($provider, LXYY_SOURCES, true)) $provider = LXYY_SOURCE;

    $j = lxyy_get('/api/proxy.php?action=detail&id=' . rawurlencode($rawId) . '&source=' . $provider, 25);
    if (!$j) return null;
    $d = $j['details'][0] ?? null;
    if (!$d) return null;

    $d['_src'] = $provider;
    $out = lxyy_tidy($d);
    $out['content'] = strip_tags_safe((string)($d['content'] ?? ''));
    $out['director'] = (string)($d['director'] ?? '');

    // 线路
    $lines = [];
    foreach (($d['episodes'] ?? []) as $li => $line) {
        $eps = [];
        foreach (($line['episodes'] ?? []) as $e) {
            $u = trim((string)($e['url'] ?? ''));
            if (!preg_match('#^https?://#i', $u)) continue;
            $eps[] = ['name' => (string)($e['name'] ?? ('第' . (count($eps) + 1) . '集')), 'url' => $u];
        }
        if ($eps) {
            $label = $line['group'] ?? '洛雪';
            $lines[] = ['from' => '南瓜源1', 'episodes' => $eps];
        }
    }
    $out['lines'] = $lines;
    $out['related'] = [];
    // 告诉前端：这条线的地址需要二次解析（官采/官方源给的是平台页面链接）
    $out['needResolve'] = in_array($provider, LXYY_RESOLVE_SOURCES, true);

    // TMDB 元数据
    if (function_exists('tmdb_meta')) {
        $m = tmdb_meta('mj:' . $rawId, (string)$out['name'], (string)($out['year'] ?? ''));
        if ($m) $out['tmdb'] = $m;
    }

    return $out;
}

/**
 * 老番兜底：MacCMS 没有可用条目时，用洛雪按片名补一条备用线路。
 *
 * 只取直连采集源（mj/jl/md/ik），qilin/fy 给的是平台页面，需要额外解析，跳过。
 * 结果缓存 6 小时（搜不到也缓存，避免每次都等慢接口）。
 */
function lxyy_backup_lines(string $name, string $year, float $budgetSec = 3.0): array {
    $name = trim($name);
    if ($name === '') return [];
    // 备用源快速失败：整个关键词链共享预算
    $deadline = microtime(true) + max(0.5, $budgetSec);

    $key = 'lxyy_backup2_' . md5($name . '|' . $year);
    $hit = list_cache_get($key, 6 * 3600);
    if (is_array($hit)) return $hit;

    $keywords = [];
    if (function_exists('strip_season_suffix')) $keywords[] = strip_season_suffix($name);
    if (function_exists('dmghg_norm_name')) $keywords[] = dmghg_norm_name($name);
    if (function_exists('mc_latin_tokens')) {
        $tokens = mc_latin_tokens($name);
        if ($tokens) $keywords[] = $tokens[0];
    }
    $keywords[] = $name;
    $keywords = array_slice(array_values(array_unique(array_filter(array_map('trim', $keywords)))), 0, 4);

    $rows = [];
    foreach ($keywords as $kw) {
        if (microtime(true) >= $deadline) break;
        $kw = trim((string)$kw);
        if ($kw === '') continue;
        $j = lxyy_get('/api/proxy.php?action=search&wd=' . rawurlencode($kw), 3);
        if (!$j) continue;
        foreach (($j['results'] ?? []) as $x) {
            $src = (string)($x['source'] ?? '');
            if (!in_array($src, LXYY_SOURCES, true)) continue;
            if (in_array($src, LXYY_RESOLVE_SOURCES, true)) continue;
            $n = trim((string)($x['name'] ?? ''));
            if ($n === '') continue;
            $rows[$n . '|' . $src . '|' . (string)($x['id'] ?? '')] = $x;
        }
        if (count($rows) >= 12) break;
    }

    $best = null;
    $bestScore = 0;
    // 同分时优先选站点已在用的直连源；jl 的 smart.m3u8 分片过碎，放最后
    $pref = ['mj' => 6, 'md' => 5, 'ik' => 4, 'jl' => 3];
    foreach ($rows as $x) {
        $sc = mc_match_score($name, $year, [
            'vod_name' => (string)($x['name'] ?? ''),
            'vod_year' => (string)($x['year'] ?? ''),
        ]);
        if ($sc <= 0) continue;
        $sc += $pref[(string)($x['source'] ?? '')] ?? 0;
        if ($sc > $bestScore) {
            $bestScore = $sc;
            $best = $x;
        }
    }

    if (!$best || $bestScore < 70) {
        list_cache_set($key, []);
        return [];
    }

    $d = lxyy_detail('mj__' . (string)$best['source'] . '__' . (string)$best['id']);
    $out = [];
    foreach (($d['lines'] ?? []) as $line) {
        $eps = [];
        foreach (($line['episodes'] ?? []) as $e) {
            $u = trim((string)($e['url'] ?? ''));
            // 只保留能直连播放的地址；/s/xxx 这类分享页播不了，跳过
            if (!preg_match('#^https?://[^\s]+\.(m3u8|mp4|flv)(\?|$)#i', $u)) continue;
            $eps[] = ['name' => (string)($e['name'] ?? ('第' . (count($eps) + 1) . '集')), 'url' => $u];
        }
        if ($eps) {
            $out[] = ['from' => '南瓜源' . (count($out) + 1), 'episodes' => $eps];
            if (count($out) >= 2) break;
        }
    }

    list_cache_set($key, $out);
    return $out;
}
