"""把官方表情包源文件（仓外 market/src/official/ 分片，见 bundled_media.OFFICIAL_SOURCE）导出成用户导入用的「官方表情包.zip」。

2026-12-03 起插件不再内置这批图：源文件留在仓库里给测试和标签维护用（review/update_official_labels），
发给用户的是这个工具产出的独立套图包——和「官方表情包1号」同一种形状：自带收藏区、分好类、逐张梗义，
超过 360KiB 的动图附带发送副本。

做的事：
1. manifest 改成 v4：顶层 `zone` = {name: 官方表情包, desc}，去掉只对旧内置播种有意义的字段
   （asset_id / source_* / pack_version / media_*）；保留 `legacy_sha256`，老用户再导一次只计重复、补副本；
2. 原图原样（STORED），副本按 tools/add_delivery_copies.py 的画质优先策略重新生成
   （旧副本是 240px 上限、250KiB 预算，新副本尽量保持原尺寸、预算 350KiB）。

用法：
    python tools/export_official_pack.py [--out ../dist/官方表情包.zip] [--keep-old-copies]
"""

from __future__ import annotations

import argparse
import json
import os
import tempfile
import zipfile
from pathlib import Path

from add_delivery_copies import add_copies
from bundled_media import OFFICIAL_SOURCE, open_pack

ROOT = Path(__file__).resolve().parents[1]
SOURCE = OFFICIAL_SOURCE
PACK_NAME = "官方表情包"
ZONE_DESC = "表情包管理插件整理好的 190 张官方收藏（原先随插件内置），分好 22 类、逐张写了梗义；大动图附带发送副本。"
KEEP_FIELDS = (
    "file", "desc", "tags", "group", "sha256", "caption", "visible_text",
    "legacy_sha256", "delivery_file", "delivery_sha256",
)


def export(out: Path, *, rebuild_copies: bool = True) -> dict:
    out.parent.mkdir(parents=True, exist_ok=True)
    fd, stage_name = tempfile.mkstemp(prefix="official-stage.", suffix=".zip", dir=out.parent)
    os.close(fd)
    stage = Path(stage_name)
    try:
        with open_pack(SOURCE) as source, zipfile.ZipFile(stage, "w") as staged:
            raw = json.loads(source.read("manifest.json"))
            rows = []
            for row in raw["stickers"]:
                clean = {key: row[key] for key in KEEP_FIELDS if key in row and row[key] not in ("", [], None)}
                if rebuild_copies:
                    clean.pop("delivery_file", None)
                    clean.pop("delivery_sha256", None)
                rows.append(clean)
            manifest = {
                "version": 4,
                "app": "sticker_manager",
                "zone": {"name": PACK_NAME, "desc": ZONE_DESC},
                "groups": [{"name": g["name"], "desc": g.get("desc", "")} for g in raw.get("groups", [])],
                "stickers": rows,
            }
            staged.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2),
                            compress_type=zipfile.ZIP_DEFLATED)
            for row in rows:
                staged.writestr("stickers/" + row["file"], source.read("stickers/" + row["file"]),
                                compress_type=zipfile.ZIP_STORED)
                if row.get("delivery_file"):
                    staged.writestr("delivery/" + row["delivery_file"], source.read("delivery/" + row["delivery_file"]),
                                    compress_type=zipfile.ZIP_STORED)
        report = add_copies(stage, out, rebuild=rebuild_copies)
    finally:
        stage.unlink(missing_ok=True)
    report["file"] = str(out)
    report["bytes"] = out.stat().st_size
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Export the official sticker pack for import")
    parser.add_argument("--out", type=Path, default=ROOT.parent / "dist" / f"{PACK_NAME}.zip")
    parser.add_argument("--keep-old-copies", action="store_true", help="沿用源包里的旧副本，不重新生成")
    args = parser.parse_args()
    print(json.dumps(export(args.out, rebuild_copies=not args.keep_old_copies), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
