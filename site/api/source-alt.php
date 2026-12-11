<?php
/**
 * 跨源备用线路（追加到 index.php 的 action 里）
 *
 * 场景：用户在片库（pk）看某部国漫，想在洛雪（mj）找同一部做备用。
 *      反过来也行。
 *
 * 做法：拿片名去对方源搜，同名且年份接近的第一条就是。
 *      返回完整详情（含 lines），前端把它塞进 lines 数组当额外线路。
 */

function find_alt_source(string $name, string $year, string $fromSrc): ?array {
    $name = trim($name);
    if ($name === '') return null;
    $year = (int)$year;

    $candidates = [];

    if ($fromSrc === 'pk') {
        // 在洛雪找
        $j = lxyy_get('/api/proxy.php?action=search&wd=' . rawurlencode($name));
        if ($j) {
            foreach (($j['results'] ?? []) as $x) {
                $s = (string)($x['source'] ?? '');
                if (!in_array($s, LXYY_SOURCES, true)) continue;
                if (!lxyy_is_guoman($x)) continue;
                $candidates[] = ['kind' => 'lxyy', 'row' => $x, 'src' => $s];
            }
        }
    } else {
        // 在片库找
        $html = pk_get(PK_BASE . '/vodsearch/' . rawurlencode($name) . '----------1---.html');
        if ($html !== null) {
            foreach (pk_parse_list($html) as $x) {
                $candidates[] = ['kind' => 'pk', 'row' => $x, 'src' => 'pk'];
            }
        }
    }

    if (!$candidates) return null;

    // 挑名字最像、年份最近的
    $best = null;
    $bestScore = -1;
    foreach ($candidates as $c) {
        $n2 = (string)($c['row']['name'] ?? '');
        if ($n2 === '') continue;
        // 名字相似度：完全一样最高，包含关系次之
        $score = 0;
        if ($n2 === $name) $score += 100;
        elseif (strpos($n2, $name) !== false || strpos($name, $n2) !== false) $score += 50;
        // 年份接近加分
        $y2 = (int)($c['row']['year'] ?? 0);
        if ($year > 0 && $y2 > 0) {
            $d = abs($year - $y2);
            if ($d === 0) $score += 30;
            elseif ($d <= 1) $score += 15;
            elseif ($d <= 3) $score += 5;
        }
        if ($score > $bestScore) { $bestScore = $score; $best = $c; }
    }
    if (!$best || $bestScore < 50) return null;

    // 拉详情
    if ($best['kind'] === 'pk') {
        $v = pk_detail((string)$best['row']['id']);
        if (!$v) return null;
        // 标成「备用」，前端据此显示在切换区
        foreach ($v['lines'] as $i => $ln) {
            $v['lines'][$i]['from'] = '备用 · ' . $ln['from'];
        }
        $v['_altOf'] = 'pk';
        return $v;
    }

    $sid = 'mj__' . $best['src'] . '__' . (string)$best['row']['id'];
    $v = lxyy_detail($sid);
    if (!$v) return null;

    /**
     * 洛雪线路名对用户不友好，做一次翻译 + 去重。
     *
     * 原始名形如 "jlm3u8 · JLHLS" / "jlplayer · JL" / "qilin · QILIN"，
     * 用户只关心「哪家的源、能不能直接播」。
     *
     * 去重原因：洛雪同一部剧会返回多条同源线路
     * （比如三条 "qilin · QILIN"），显示三个一样的按钮没意义。
     */
    $seen = [];
    $kept = [];
    foreach ($v['lines'] as $ln) {
        $raw = (string)($ln['from'] ?? '');
        $low = strtolower($raw);

        /** 内部代号 → 用户能看懂的名字 */
        $NAME_MAP = [
            'qilin'  => '蓝光',
            'fy'     => '官方',
            'mj'     => '4K',
            'jl'     => '直连',
            'md'     => '魔都',
            'ik'     => 'IKUN',
            'dytt'   => '电影天堂',
            '360zy'  => '360',
        ];

        if (strpos($low, 'm3u8') !== false || strpos($low, 'hls') !== false) {
            $name = '洛雪 · 直链';
        } elseif (strpos($low, 'player') !== false) {
            $name = '洛雪 · 解析';
        } else {
            // 取后半段并翻译
            $parts = preg_split('#\s*[·:]\s*#u', $raw);
            $tail = strtolower(trim((string)($parts[1] ?? '')));
            $tailZh = $NAME_MAP[$tail] ?? '';

            if ($tailZh !== '') {
                $name = '洛雪 · ' . $tailZh;
            } elseif ($tail !== '') {
                // 没在映射表里，原样保留但不重复
                $name = '洛雪 · ' . trim((string)($parts[1] ?? ''));
            } else {
                $name = '洛雪';
            }
        }

        // 同名只留第一条（通常集数最全）
        if (isset($seen[$name])) continue;
        $seen[$name] = true;

        $ln['from'] = '备用 · ' . $name;
        $kept[] = $ln;
    }

    if (!$kept) return null;
    $v['lines'] = $kept;
    $v['_altOf'] = 'lxyy';
    return $v;
}
