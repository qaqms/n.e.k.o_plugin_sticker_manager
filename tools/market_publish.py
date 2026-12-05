"""把套图包做成表情包市场的上架材料：分片 + 目录 index.json（不联网、不上传）。

市场仓库（qaqms/neko-sticker-packs）的形状：
- 仓库里只放 `index.json`（目录）和 README；包本体不进 git；
- 每个包版本一个发行版，tag = `<id>-v<version>`，附件是 48MiB 一片的分片
  `<id>-v<version>.zip.001…`（Gitee 单个附件有大小上限，GitHub 也更稳）；
- 同一批分片同时挂 GitHub 和 Gitee 的发行版；目录里两处都登记为 sources，插件测速挑快的。

用法：
    python tools/market_publish.py --out ../market \\
        --pack official=../dist/官方表情包.zip --pack official-1=../dist/官方表情包1号.zip \\
        [--version official=1] [--desc official=...] [--revision 1]
        [--credits seio=画师…] [--license seio=仅限非商业使用…]   # 第三方素材必须带署名与许可
        [--gitee-repo seio=mei-sui/neko-sticker-packs2]           # 这个包的 Gitee 分片挂在别的仓库（容量满了换仓）

产出：
    <out>/repo/index.json             → 提交到市场仓库
    <out>/releases/<tag>/<tag>.zip.NNN → 上传到同名发行版（tools/market_upload.py）
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundled_media import open_pack  # noqa: E402

REPO = "qaqms/neko-sticker-packs"
GITEE_REPO = "mei-sui/neko-sticker-packs"
PART_BYTES = 48 * 1024 * 1024
COVER_SIZE = 176
GITHUB = "https://github.com/{repo}/releases/download/{tag}/"
GITEE = "https://gitee.com/{repo}/releases/download/{tag}/"
MIRRORS = ("https://ghfast.top/{url}", "https://gh-proxy.com/{url}", "https://ghproxy.net/{url}")


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def cover_data_url(image: bytes) -> str:
    with Image.open(io.BytesIO(image)) as source:
        source.seek(0)
        frame = source.convert("RGBA")
    frame.thumbnail((COVER_SIZE, COVER_SIZE), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (COVER_SIZE, COVER_SIZE), (0, 0, 0, 0))
    canvas.paste(frame, ((COVER_SIZE - frame.width) // 2, (COVER_SIZE - frame.height) // 2))
    out = io.BytesIO()
    canvas.save(out, format="WEBP", quality=82, method=6)
    return "data:image/webp;base64," + base64.b64encode(out.getvalue()).decode("ascii")


def describe(zip_path: Path, cover: str = "") -> dict:
    with open_pack(zip_path) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        rows = manifest.get("stickers", [])
        zone = manifest.get("zone")
        zone_name = zone.get("name") if isinstance(zone, dict) else (zone if isinstance(zone, str) else "")
        zone_desc = zone.get("desc", "") if isinstance(zone, dict) else ""
        groups = {row.get("group") for row in rows if row.get("group")}
        ordered = sorted(rows, key=lambda row: row.get("file") != cover)  # 指定的封面优先，其余按包内顺序
        cover_url = ""
        for row in ordered:
            try:
                cover_url = cover_data_url(archive.read("stickers/" + row["file"]))
                break
            except Exception:  # noqa: BLE001 - 解不开的图不当封面，换下一张
                continue
    return {"zone": zone_name, "desc": zone_desc, "count": len(rows), "groups": len(groups), "cover": cover_url}


def build(packs: list[tuple[str, Path]], out: Path, *, versions: dict[str, int], descs: dict[str, str],
          covers: dict[str, str], revision: int, repo: str = REPO, gitee_repo: str = GITEE_REPO,
          credits: dict[str, str] | None = None, licenses: dict[str, str] | None = None,
          gitee_repos: dict[str, str] | None = None) -> dict:
    credits, licenses, gitee_repos = credits or {}, licenses or {}, gitee_repos or {}
    entries = []
    for pack_id, zip_path in packs:
        version = versions.get(pack_id, 1)
        tag = f"{pack_id}-v{version}"
        info = describe(zip_path, covers.get(pack_id, ""))
        blob = zip_path.read_bytes()
        release_dir = out / "releases" / tag
        release_dir.mkdir(parents=True, exist_ok=True)
        for stale in release_dir.glob(f"{tag}.zip.*"):
            stale.unlink()
        parts = []
        for number, offset in enumerate(range(0, len(blob), PART_BYTES), 1):
            piece = blob[offset:offset + PART_BYTES]
            name = f"{tag}.zip.{number:03d}"
            (release_dir / name).write_bytes(piece)
            parts.append({"file": name, "bytes": len(piece), "sha256": _sha(piece)})
        entry = {
            "id": pack_id,
            "name": info["zone"] or zip_path.stem,
            "version": version,
            "desc": descs.get(pack_id) or info["desc"],
            "zone": info["zone"],
            "count": info["count"],
            "groups": info["groups"],
            "bytes": len(blob),
            "sha256": _sha(blob),
            "cover": info["cover"],
            "sources": [GITHUB.format(repo=repo, tag=tag),
                        GITEE.format(repo=gitee_repos.get(pack_id, gitee_repo), tag=tag)],
            "parts": parts,
        }
        # 第三方素材的署名与许可：插件卡片上照登（旧版插件不认这两个键，忽略即可）。
        if credits.get(pack_id):
            entry["credits"] = credits[pack_id]
        if licenses.get(pack_id):
            entry["license"] = licenses[pack_id]
        entries.append(entry)
    index = {"schema": 1, "revision": revision, "mirrors": list(MIRRORS), "packs": entries}
    (out / "repo").mkdir(parents=True, exist_ok=True)
    (out / "repo" / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return index


def _pairs(values: list[str], cast=str) -> dict:
    out = {}
    for value in values:
        key, _, rest = value.partition("=")
        if not key or not rest:
            raise SystemExit(f"expected id=value, got {value!r}")
        out[key] = cast(rest)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--pack", action="append", required=True, help="id=path.zip（可多次）")
    parser.add_argument("--version", action="append", default=[], help="id=版本号")
    parser.add_argument("--desc", action="append", default=[], help="id=简介（缺省用包里收藏区的说明）")
    parser.add_argument("--cover", action="append", default=[], help="id=封面用的图文件名（缺省第一张）")
    parser.add_argument("--credits", action="append", default=[], help="id=署名（第三方素材必填：画师、整理者等）")
    parser.add_argument("--license", action="append", default=[], help="id=许可条件（如「仅限非商业使用…」）")
    parser.add_argument("--gitee-repo", action="append", default=[],
                        help=f"id=owner/repo：这个包的 Gitee 分片挂在哪个仓库（缺省 {GITEE_REPO}）")
    parser.add_argument("--revision", type=int, required=True, help="目录版本号，每次发布 +1")
    args = parser.parse_args()
    packs = [(key, Path(value)) for key, value in _pairs(args.pack).items()]
    index = build(packs, args.out, versions=_pairs(args.version, int), descs=_pairs(args.desc),
                  covers=_pairs(args.cover), revision=args.revision,
                  credits=_pairs(args.credits), licenses=_pairs(args.license),
                  gitee_repos=_pairs(args.gitee_repo))
    for pack in index["packs"]:
        print(f"{pack['id']} v{pack['version']}: {pack['count']} 张 · {pack['bytes'] / 1024 / 1024:.1f}MB · "
              f"{len(pack['parts'])} 片")


if __name__ == "__main__":
    main()
