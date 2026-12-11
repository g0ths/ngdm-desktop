#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
NGDM 首页三层视差轮播素材自动生成脚本
功能：
  1. 通过 TMDB 免费 API 搜索番剧（自动兼容 TV 番剧与剧场版）
  2. 自动下载无字高清横版背景图 (pic_bg) 与透明标题艺术字 (pic_logo)
  3. 自动下载主视觉海报并用 rembg (isnet-anime 动漫专用模型) 抠出透明前景人物 (pic_fg)
  4. 自动写入 ngdm-app/src/public/hero-featured.json

依赖安装：
  pip install "rembg[cpu]" pillow     # 有 N 卡可改用 pip install "rembg[gpu]" pillow

用法示例：
  set TMDB_API_KEY=你的TMDB_KEY
  python fetch-hero-assets.py --names "葬送的芙莉莲,咒术回战,青之箱,我独自升级"
"""

import argparse
import hashlib
import io
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

TMDB_API_BASE = "https://api.themoviedb.org/3"
TMDB_IMG_ORIG = "https://image.tmdb.org/t/p/original"
TMDB_IMG_W1280 = "https://image.tmdb.org/t/p/w1280"
UA = "NGDM-HeroAssetFetcher/1.0"


def slugify(name: str) -> str:
    ascii_part = re.sub(r"[^a-zA-Z0-9]+", "-", name).strip("-").lower()
    h = hashlib.md5(name.encode("utf-8")).hexdigest()[:8]
    return f"{ascii_part[:24]}-{h}" if ascii_part else f"anime-{h}"


def tmdb_get(path: str, api_key: str, params: dict | None = None) -> dict:
    params = dict(params or {})
    headers = {"User-Agent": UA, "Accept": "application/json"}
    # 自动识别 TMDB v4 Bearer Token (JWT) 或 v3 API Key
    if api_key.count(".") == 2 and len(api_key) > 60:
        headers["Authorization"] = f"Bearer {api_key}"
    else:
        params["api_key"] = api_key

    qs = urllib.parse.urlencode(params)
    url = f"{TMDB_API_BASE}{path}?{qs}" if qs else f"{TMDB_API_BASE}{path}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def download_bytes(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def search_tmdb(name: str, api_key: str) -> tuple[str, int, str] | None:
    # 优先搜 TV 番剧，搜不到再搜剧场版 Movie
    for media_type in ("tv", "movie"):
        for lang in ("zh-CN", "ja-JP"):
            data = tmdb_get(f"/search/{media_type}", api_key, {"query": name, "language": lang})
            results = data.get("results") or []
            if results:
                # 优先挑带日本动画类型 (genre_id 16) 的条目
                anime_hits = [r for r in results if 16 in (r.get("genre_ids") or [])]
                best = anime_hits[0] if anime_hits else results[0]
                title = best.get("name") or best.get("title") or name
                return media_type, int(best["id"]), title
    return None


def pick_best_backdrop(backdrops: list[dict]) -> dict | None:
    if not backdrops:
        return None
    # 优先选无字横图 (iso_639_1 is None)，按宽度与评分排序
    no_lang = [b for b in backdrops if not b.get("iso_639_1")]
    pool = no_lang if no_lang else backdrops
    pool.sort(key=lambda x: (x.get("width", 0) >= 1280, x.get("vote_average", 0), x.get("width", 0)), reverse=True)
    return pool[0]


def pick_best_logo(logos: list[dict]) -> dict | None:
    if not logos:
        return None
    pngs = [l for l in logos if str(l.get("file_path", "")).lower().endswith(".png")]
    pool = pngs if pngs else logos
    lang_rank = {"zh": 4, "ja": 3, "en": 2, None: 1, "": 1}
    pool.sort(
        key=lambda x: (lang_rank.get(x.get("iso_639_1"), 0), x.get("vote_average", 0), x.get("width", 0)),
        reverse=True,
    )
    return pool[0]


def pick_best_poster(posters: list[dict]) -> dict | None:
    if not posters:
        return None
    # 优先无字或日文主视觉海报（人物完整度高，适合抠前景）
    lang_rank = {None: 4, "": 4, "ja": 3, "zh": 2, "en": 1}
    posters.sort(
        key=lambda x: (lang_rank.get(x.get("iso_639_1"), 0), x.get("vote_average", 0), x.get("height", 0)),
        reverse=True,
    )
    return posters[0]


def make_cutout_png(img_bytes: bytes, session) -> bytes:
    from PIL import Image
    from rembg import remove

    out_bytes = remove(img_bytes, session=session)
    im = Image.open(io.BytesIO(out_bytes)).convert("RGBA")
    # 裁掉周围多余透明边，让人物底部贴齐容器下边缘
    bbox = im.getbbox()
    if bbox:
        im = im.crop(bbox)
    # 限制最大高度 1080px，减小前端加载体积
    if im.height > 1080:
        ratio = 1080 / im.height
        im = im.resize((int(im.width * ratio), 1080), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def main():
    parser = argparse.ArgumentParser(description="NGDM 首页三层视差轮播素材自动抓取与抠图工具")
    parser.add_argument("--api-key", default=os.environ.get("TMDB_API_KEY", "a4d6088a217b624e184a34300ec44d3a"), help="TMDB API Key 或 v4 Read Access Token")
    parser.add_argument("--names", required=True, help="逗号分隔的番剧名称，例如：葬送的芙莉莲,咒术回战,青之箱")
    parser.add_argument("--out-dir", default="src/public/hero", help="素材保存目录（默认 src/public/hero）")
    parser.add_argument("--json", dest="json_path", default="src/public/hero-featured.json", help="轮播配置文件路径")
    parser.add_argument("--model", default="isnet-anime", help="rembg 抠图模型（默认 isnet-anime 动漫专用）")
    parser.add_argument("--no-cutout", action="store_true", help="跳过 AI 抠图，仅下载背景图与透明 Logo")
    args = parser.parse_args()

    if not args.api_key:
        print("错误：请通过 --api-key 或环境变量 TMDB_API_KEY 提供 TMDB 免费 API Key。", file=sys.stderr)
        print("申请地址：https://www.themoviedb.org/settings/api", file=sys.stderr)
        sys.exit(1)

    names = [n.strip() for n in re.split(r"[,，\n]+", args.names) if n.strip()]
    if not names:
        print("错误：未提供有效番剧名称。", file=sys.stderr)
        sys.exit(1)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = Path(args.json_path)
    json_path.parent.mkdir(parents=True, exist_ok=True)

    # 加载 rembg 会话（只初始化一次）
    rembg_session = None
    if not args.no_cutout:
        try:
            from rembg import new_session
            print(f"[初始化] 加载动漫抠图模型：{args.model}（首次运行会自动下载模型）…")
            rembg_session = new_session(args.model)
        except ImportError:
            print("[提示] 未安装 rembg / pillow，将跳过前景抠图（仍会下载背景图与透明 Logo）。")
            print('       如需自动抠图请先运行：pip install "rembg[cpu]" pillow')

    # 读取已有 hero-featured.json
    cfg = {
        "_readme": "将每部主打番剧的背景图、前景人物抠图PNG、标题艺术字PNG放到 src/public/hero/ 下，并在 items 数组里按番名关键词匹配即可自动启用三层切场视差。",
        "items": [],
    }
    if json_path.exists():
        try:
            loaded = json.loads(json_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("items"), list):
                cfg = loaded
        except Exception:
            pass

    existing = {str(it.get("match", "")): it for it in cfg["items"] if isinstance(it, dict)}

    for name in names:
        print(f"\n=== 处理：{name} ===")
        try:
            hit = search_tmdb(name, args.api_key)
            if not hit:
                print(f"  [跳过] TMDB 未找到：{name}")
                continue
            media_type, tmdb_id, matched_title = hit
            print(f"  [匹配] TMDB {media_type}/{tmdb_id} → {matched_title}")

            imgs = tmdb_get(
                f"/{media_type}/{tmdb_id}/images",
                args.api_key,
                {"include_image_language": "zh,ja,en,null"},
            )

            slug = slugify(name)
            entry = existing.get(name, {"match": name})

            # 1. 无字横版背景图
            bg = pick_best_backdrop(imgs.get("backdrops") or [])
            if bg and bg.get("file_path"):
                bg_file = out_dir / f"{slug}-bg.jpg"
                bg_file.write_bytes(download_bytes(TMDB_IMG_W1280 + bg["file_path"]))
                entry["pic_bg"] = f"./hero/{bg_file.name}"
                print(f"  [背景] 已保存 → {bg_file}")

            # 2. 透明艺术字 Logo
            logo = pick_best_logo(imgs.get("logos") or [])
            if logo and logo.get("file_path"):
                logo_file = out_dir / f"{slug}-logo.png"
                logo_file.write_bytes(download_bytes(TMDB_IMG_ORIG + logo["file_path"]))
                entry["pic_logo"] = f"./hero/{logo_file.name}"
                print(f"  [Logo] 已保存 → {logo_file}")
            else:
                print("  [Logo] TMDB 暂无透明 Logo，将自动使用文字标题")

            # 3. 动漫专用 AI 抠图前景人物
            if rembg_session is not None:
                poster = pick_best_poster(imgs.get("posters") or [])
                if poster and poster.get("file_path"):
                    print("  [前景] 下载主视觉海报并执行动漫 AI 抠图…")
                    raw = download_bytes(TMDB_IMG_W1280 + poster["file_path"])
                    fg_png = make_cutout_png(raw, rembg_session)
                    fg_file = out_dir / f"{slug}-fg.png"
                    fg_file.write_bytes(fg_png)
                    entry["pic_fg"] = f"./hero/{fg_file.name}"
                    print(f"  [前景] 抠图完成 → {fg_file}")

            existing[name] = entry
        except Exception as e:
            print(f"  [失败] {name}: {e}")

    cfg["items"] = list(existing.values())
    json_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\n完成！已更新配置文件：{json_path}（共 {len(cfg['items'])} 部番剧）")
    print("重新运行 run.bat 构建即可在首页看到三层切场视差效果。")


if __name__ == "__main__":
    main()
