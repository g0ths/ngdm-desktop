<?php
/**
 * 备用动漫源：MacCMS v10 JSON（baofeng 接口）
 *
 * 用途：
 *   主源（GiriGiri 日番 / 动漫共和国国漫）缺集或抽风时，
 *   详情页额外挂一条同名番的备用线路。
 *
 * 节点：三个镜像同一套数据，轮流使用；任意节点失败自动换下一个。
 * 限频：上游连续请求会直接返回空 body，恢复要等 60 秒。
 *       这里统一做 1.2s 间隔 + 节点 60s 冷却，并把结果落盘缓存，
 *       避免每个详情页都去回源。
 */

const MC_NODES = [
    'https://macapi1.com/maccms/json/baofeng/',
    'https://macapi2.com/maccms/json/baofeng/',
    'https://macapi3.top/maccms/json/baofeng/',
];

const MC_MIN_GAP    = 1.2;   // 两次上游请求最小间隔（秒）
const MC_COOL_SEC   = 60;    // 命中限频后该节点冷却时间
const MC_BK_TTL     = 43200; // 备用线路缓存 12 小时
const MC_DETAIL_TTL = 43200; // 详情缓存 12 小时
const MC_SEARCH_TTL = 21600; // 搜索缓存 6 小时

function mc_state_path(): string {
    return __DIR__ . '/.mc-state.json';
}

/**
 * 读写状态文件（节点轮换游标 / 上次请求时间 / 各节点冷却截止时间）。
 *
 * @param callable|null $mutator 在锁内修改状态；返回值作为新状态
 */
function mc_state(?callable $mutator = null): array {
    $p = mc_state_path();
    $fp = @fopen($p, 'c+');
    if (!$fp) return ['next' => 0, 'last' => 0.0, 'cool' => []];

    @flock($fp, LOCK_EX);
    $raw = stream_get_contents($fp);
    $st = json_decode((string)$raw, true);
    if (!is_array($st)) $st = [];
    if (!isset($st['next'])) $st['next'] = 0;
    if (!isset($st['last'])) $st['last'] = 0.0;
    if (!isset($st['cool']) || !is_array($st['cool'])) $st['cool'] = [];

    if ($mutator !== null) {
        $r = $mutator($st);
        if (is_array($r)) $st = $r;
    }

    @ftruncate($fp, 0);
    @rewind($fp);
    @fwrite($fp, json_encode($st, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    @fflush($fp);
    @flock($fp, LOCK_UN);
    @fclose($fp);

    return $st;
}

/**
 * 选一个可用节点并占位（保证全局请求间隔）。
 *
 * @return int|null 节点下标；全部节点都在冷却时返回 null
 */
function mc_reserve_node(): ?int {
    $chosen = null;
    mc_state(function (array $st) use (&$chosen): array {
        $n = count(MC_NODES);
        $now = microtime(true);
        $start = ((int)$st['next']) % $n;

        for ($i = 0; $i < $n; $i++) {
            $idx = ($start + $i) % $n;
            $host = MC_NODES[$idx];
            $until = (float)($st['cool'][$host] ?? 0);
            if ($until > $now) continue;
            unset($st['cool'][$host]);
            $chosen = $idx;
            break;
        }
        if ($chosen === null) return $st;

        // 全局节流：锁内等待，确保并发请求也不会打爆上游
        $wait = MC_MIN_GAP - ($now - (float)$st['last']);
        if ($wait > 0) usleep((int)round($wait * 1000000));

        $st['last'] = microtime(true);
        $st['next'] = ($chosen + 1) % $n;
        return $st;
    });

    return $chosen;
}

function mc_mark_cool(int $idx): void {
    if (!isset(MC_NODES[$idx])) return;
    $host = MC_NODES[$idx];
    mc_state(function (array $st) use ($host): array {
        $st['cool'][$host] = microtime(true) + MC_COOL_SEC;
        return $st;
    });
}

/**
 * 请求上游。
 *
 * @return array|null 解码后的 JSON；失败/限频返回 null
 */
function mc_request(array $params, int $timeout = 12): ?array {
    $headers = [
        'Accept: application/json, text/plain, */*',
        'Accept-Language: zh-CN,zh;q=0.9',
    ];

    $n = count(MC_NODES);
    for ($i = 0; $i < $n; $i++) {
        $idx = mc_reserve_node();
        if ($idx === null) return null; // 全部冷却中，交给缓存兜底

        $url = MC_NODES[$idx] . '?' . http_build_query($params);
        $r = http_get($url, $headers, $timeout);

        // 上游限频时返回空 body（HTTP 200），按失败处理并冷却该节点
        if (!$r || trim((string)$r['body']) === '') {
            mc_mark_cool($idx);
            continue;
        }

        $j = json_decode($r['body'], true);
        if (!is_array($j)) {
            mc_mark_cool($idx);
            continue;
        }

        // code=1 是正常响应（没数据时 list 为空数组）
        if ((int)($j['code'] ?? 0) === 1) return $j;
        return null;
    }

    return null;
}

/** MacCMS 列表/搜索：返回 ['total'=>int,'list'=>array]；失败返回 null */
function mc_search(string $wd, int $page = 1, int $type = 0, int $timeout = 12): ?array {
    $wd = trim($wd);
    if ($wd === '') return null;

    $ck = list_cache_key(['mc' => 's', 'wd' => $wd, 'pg' => $page, 't' => $type]);
    $hit = list_cache_get($ck, MC_SEARCH_TTL);
    if (is_array($hit)) return $hit;

    $params = ['ac' => 'list', 'pg' => max(1, $page), 'wd' => $wd];
    if ($type > 0) $params['t'] = $type;

    $j = mc_request($params, $timeout);
    if (!$j) return null;

    $list = [];
    foreach ((array)($j['list'] ?? []) as $it) {
        if (!is_array($it)) continue;
        $list[] = $it;
    }

    $out = ['total' => (int)($j['total'] ?? count($list)), 'list' => $list];
    list_cache_set($ck, $out);
    return $out;
}

/** MacCMS 详情：返回 vod 数组（播放串已修正 // 前缀）；失败返回 null */
function mc_detail(string $ids): ?array {
    $ids = trim($ids);
    if ($ids === '') return null;

    $ck = list_cache_key(['mc' => 'd', 'ids' => $ids]);
    $hit = list_cache_get($ck, MC_DETAIL_TTL);
    if (is_array($hit) && $hit) return $hit;

    $j = mc_request(['ac' => 'detail', 'ids' => $ids]);
    $v = $j['list'][0] ?? null;
    if (!is_array($v)) return null;

    $v['vod_play_url'] = mc_fix_play_urls((string)($v['vod_play_url'] ?? ''));
    list_cache_set($ck, $v);
    return $v;
}

/** 把播放串里 "//host/..." 补成 "https://host/..." */
function mc_fix_play_urls(string $play): string {
    if ($play === '') return '';
    $play = str_replace('\\/', '/', $play);

    $blocks = [];
    foreach (explode('$$$', $play) as $block) {
        $segs = [];
        foreach (explode('#', $block) as $seg) {
            if ($seg === '') continue;
            $d = strpos($seg, '$');
            if ($d === false) {
                $segs[] = $seg;
                continue;
            }
            $name = substr($seg, 0, $d);
            $url  = trim(substr($seg, $d + 1));
            if (strpos($url, '//') === 0) $url = 'https:' . $url;
            $segs[] = $name . '$' . $url;
        }
        $blocks[] = implode('#', $segs);
    }
    return implode('$$$', $blocks);
}

/** 只保留动漫片（type_id_1=39 动漫片）的条目 */
function mc_is_anime(array $it): bool {
    $t1 = (int)($it['type_id_1'] ?? 0);
    if ($t1 === 39) return true;
    $t  = (int)($it['type_id'] ?? 0);
    return in_array($t, [39, 40, 41, 42, 43, 44], true);
}

/**
 * 抽取片名里的英文关键词（长度 >= 4，过滤 movie/season 这类通用词）。
 * 用于「团子大家族Clannad」这种中外混排片名的兜底匹配。
 */
function mc_latin_tokens(string $s): array {
    if (!preg_match_all('#[A-Za-z][A-Za-z0-9]{2,}#', $s, $m)) return [];

    static $stop = [
        'the' => 1, 'movie' => 1, 'season' => 1, 'part' => 1, 'special' => 1,
        'story' => 1, 'after' => 1, 'ova' => 1, 'oad' => 1, 'tv' => 1,
        'bd' => 1, 'bdrip' => 1, 'web' => 1, 'rip' => 1,
    ];

    $out = [];
    foreach ($m[0] as $t) {
        $lt = strtolower($t);
        if (isset($stop[$lt]) || strlen($lt) < 4) continue;
        if (!in_array($lt, $out, true)) $out[] = $lt;
    }
    usort($out, function ($a, $b) { return strlen($b) - strlen($a); });
    return array_slice($out, 0, 3);
}

/** 两个片名的相似度（0~100，不含年份/季号修正） */
function mc_name_pair_score(string $name, string $candName): int {
    $q = dmghg_norm_name($name);
    $c = dmghg_norm_name($candName);
    if ($q === '' || $c === '') return 0;

    $qBase = dmghg_norm_name(strip_season_suffix($name));
    $cBase = dmghg_norm_name(strip_season_suffix($candName));
    $qCore = dmghg_norm_name(strip_trailing_num(strip_season_suffix($name)));
    $cCore = dmghg_norm_name(strip_trailing_num(strip_season_suffix($candName)));

    if ($q === $c) return 100;
    if ($qBase !== '' && $qBase === $cBase) return 88;
    if ($qCore !== '' && $qCore === $cCore) return 84;

    if (mb_strlen_safe($qBase) > 2 && mb_strlen_safe($cBase) > 2
        && (str_contains($qBase, $cBase) || str_contains($cBase, $qBase))) {
        $score = 64 - abs(mb_strlen_safe($qBase) - mb_strlen_safe($cBase)) * 3;
        return $score < 45 ? 45 : $score;
    }

    $minL = min(mb_strlen_safe($qCore), mb_strlen_safe($cCore));
    if ($minL >= 4) {
        $lcs = lcs_len($qCore !== '' ? $qCore : $qBase, $cCore !== '' ? $cCore : $cBase);
        if ($lcs >= 4 && $lcs * 10 >= $minL * 6) {
            return 46 + (int)round($lcs / $minL * 16);
        }
    }
    return 0;
}

/**
 * 给候选片打分（0~100+）。
 *
 * 两个站译名经常对不上（「Part 2」vs「第二季」），
 * 所以先比名字主体，再靠年份/季号约束。
 * 同时兼容 MacCMS 的 vod_sub（别名）/ vod_en（拼音）。
 */
function mc_match_score(string $name, string $year, array $it): int {
    $cName = html_entity_decode((string)($it['vod_name'] ?? ''), ENT_QUOTES | ENT_HTML5, 'UTF-8');
    if ($cName === '' || mb_strpos($cName, '该内容已下架') !== false) return 0;

    $q = dmghg_norm_name($name);
    if ($q === '') return 0;

    $variants = [$cName];
    foreach (['vod_sub', 'vod_en'] as $fk) {
        $s = html_entity_decode((string)($it[$fk] ?? ''), ENT_QUOTES | ENT_HTML5, 'UTF-8');
        if ($s !== '') $variants[] = $s;
    }

    $best = 0;
    foreach ($variants as $vn) {
        $sc = mc_name_pair_score($name, $vn);
        if ($sc > $best) $best = $sc;
        if ($best >= 100) break;
    }

    // 中外混排片名：中文部分对不上时，用英文关键词在原名/别名里兜底
    if ($best < 70) {
        $tokens = mc_latin_tokens($name);
        foreach ($variants as $vn) {
            $hay = dmghg_norm_name($vn);
            if ($hay === '') continue;
            foreach ($tokens as $tok) {
                if (str_contains($hay, $tok)) { $best = 90; break 2; }
            }
        }
    }

    if ($best <= 0) return 0;

    /**
     * 季号约束：
     *   两边都有且不同 → 直接淘汰（第一季不能挂第二季的源）；
     *   查询没写季、候选是第二季及以后 → 淘汰；
     *   候选没写季（部分站点把多季合在一条）→ 轻降权。
     */
    $qSeason = season_num($name);
    $cSeason = season_num($cName);
    if ($qSeason >= 0 && $cSeason >= 0 && $qSeason !== $cSeason) return 0;
    if ($qSeason < 0 && $cSeason >= 2) return 0;
    if ($qSeason >= 0 && $cSeason < 0) $best -= 12;

    // 年份：两边都有时，差一年内加分，差太多直接淘汰
    $qy = preg_match('#\d{4}#', $year, $m) ? (int)$m[0] : (preg_match('#(\d{4})#', $name, $m2) ? (int)$m2[1] : 0);
    $cy = (int)($it['vod_year'] ?? 0);
    if ($qy > 0 && $cy > 0) {
        $diff = abs($qy - $cy);
        if ($diff > 1) return 0;
        $best += $diff === 0 ? 8 : 2;
    } elseif ($qy > 0 && $cy <= 0) {
        $best -= 4;
    }

    return max(0, $best);
}

/**
 * 按片名找最匹配的 MacCMS 条目。
 *
 * @return array|false|null 条目 / false=请求失败（不要缓存负结果） / null=确实没有
 */
function mc_find_candidate(string $name, string $year, float $budgetSec = 3.0) {
    $name = trim($name);
    if ($name === '') return null;
    // 备用源快速失败：整个候选匹配共享预算，超了就用已有最优
    $deadline = microtime(true) + max(0.5, $budgetSec);

    /**
     * 搜索词顺序：去季主体词 → 归一化（混排名只留中文）→ 英文关键词 → 全名 → 去尾号。
     * 大多数番第一次就能命中，少一次上游请求。
     */
    $kwLadder = [];
    $tokens = mc_latin_tokens($name);
    foreach ([
        strip_season_suffix($name),
        dmghg_norm_name($name),
        $tokens ? $tokens[0] : '',
        $name,
        strip_trailing_num(strip_season_suffix($name)),
    ] as $k) {
        $k = trim((string)$k);
        if ($k !== '' && !in_array($k, $kwLadder, true)) $kwLadder[] = $k;
    }
    $kwLadder = array_slice($kwLadder, 0, 4);

    $okCount = 0;
    $best = null;
    $bestScore = 0;

    foreach ($kwLadder as $kw) {
        if (microtime(true) >= $deadline) break;
        $res = mc_search($kw, 1, 0, 3);
        if ($res === null) continue;
        $okCount++;

        foreach ($res['list'] as $it) {
            if (!is_array($it) || !mc_is_anime($it)) continue;
            $sc = mc_match_score($name, $year, $it);
            if ($sc > $bestScore) {
                $bestScore = $sc;
                $best = $it;
            }
        }

        // 片名本体 + 年份都对上（≥96）才提前结束；
        // 只是同名不同季（88~90）还要继续用全名确认。
        if ($bestScore >= 96) break;
    }

    if ($best !== null && $bestScore >= 70) return $best;
    if ($okCount > 0) return null;   // 上游正常但确实没这部
    return false;                    // 上游全失败：不写负缓存
}

/**
 * 给详情页生成备用线路。
 *
 * @return array lines（可能为空数组）；上游失败时同样返回空数组，但不缓存
 */
function mc_backup_lines(string $name, string $year = '', float $budgetSec = 3.0): array {
    $name = trim($name);
    if ($name === '') return [];

    $norm = dmghg_norm_name($name);
    $qy = preg_match('#\d{4}#', $year, $m) ? (int)$m[0] : 0;
    $ck = list_cache_key(['mc' => 'bk', 'n' => $norm, 'y' => $qy]);

    $hit = list_cache_get($ck, MC_BK_TTL);
    if (is_array($hit)) return $hit;

    $cand = mc_find_candidate($name, $year, $budgetSec);
    if ($cand === false) return [];           // 上游不可用：不写缓存，下次再试
    if ($cand === null) {
        list_cache_set($ck, []);
        return [];
    }

    $ids = (string)($cand['vod_id'] ?? '');
    if ($ids === '') return [];

    /**
     * 列表接口本身就带 vod_play_from / vod_play_url，
     * 能直接用就不再额外请求一次详情（上游限频，能省则省）。
     */
    $from = (string)($cand['vod_play_from'] ?? '');
    $play = (string)($cand['vod_play_url'] ?? '');
    if ($from === '' || $play === '') {
        $d = mc_detail($ids);
        if (!$d) return [];
        $from = (string)($d['vod_play_from'] ?? '');
        $play = (string)($d['vod_play_url'] ?? '');
    } else {
        $play = mc_fix_play_urls($play);
    }

    $lines = parse_play($from, $play);
    if (!$lines) return [];

    // 备用源只挂最多两条线路，避免播放页线路按钮过多
    $lines = array_slice($lines, 0, 2);

    list_cache_set($ck, $lines);
    return $lines;
}
