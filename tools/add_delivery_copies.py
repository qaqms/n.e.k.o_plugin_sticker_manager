"""给套图包里的大动图补「发送用小副本」（WebP），产出一个新包；源包不动。

为什么要副本：宿主普通推送通道单条上限 512KiB（base64 之后，约合 360KiB 原图），动图又只能原样内联
（走上传会被压成 JPEG、动画没了）。所以超过 360KiB 的动图在面板发图、后台发图这些路径上发不出去，
插件发图时会换成包里随附的 WebP 副本——收藏里存的仍是原图。

画质优先：先保持原尺寸、从高质量往下试，放不下才逐级缩小；帧数和时长必须保持不变。
副本预算默认 350KiB（插件收副本的上限是 360KiB，留一点余量）。

用法：
    python tools/add_delivery_copies.py 输入.zip 输出.zip [--threshold 368640] [--budget 358400] [--rebuild]

- 原图不超过 --threshold 的不做副本（它们在默认预算下直接发原图）；只给 GIF（含单帧）和动画 WebP/APNG 做，
  静态图超预算会走宿主上传；
- 已经带副本的条目默认保留旧副本，--rebuild 时对超阈值的重新生成；
- 需要 Pillow（带 WebP 动图支持）。
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import tempfile
import zipfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundled_media import open_pack  # noqa: E402

THRESHOLD = 360 * 1024
BUDGET = 350 * 1024
QUALITIES = (92, 30)  # 质量搜索区间：高 → 低
SCALES = (1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.42, 0.35)


def _frames(data: bytes) -> tuple[list[Image.Image], list[int], int]:
    frames, durations = [], []
    with Image.open(io.BytesIO(data)) as image:
        loop = image.info.get("loop", 0)
        for index in range(getattr(image, "n_frames", 1)):
            image.seek(index)
            image.load()
            frame = image.convert("RGBA")
            duration = int(image.info.get("duration", 100) or 100)
            if durations and frame.tobytes() == frames[-1].tobytes():
                durations[-1] += duration  # 相邻相同帧合并：动作与时长都不变
            else:
                frames.append(frame)
                durations.append(duration)
    return frames, durations, loop


def needs_copy(data: bytes) -> bool:
    """和插件发图的判断一致（core/media.preserves_animation）：GIF 一律只能原样内联（不看帧数），
    动画 WebP / APNG 同理；静态图超预算会走宿主上传，不需要副本。"""
    return data[:4] == b"GIF8" or is_animated(data)


def is_animated(data: bytes) -> bool:
    try:
        with Image.open(io.BytesIO(data)) as image:
            return bool(getattr(image, "is_animated", False)) and image.n_frames > 1
    except Exception:  # noqa: BLE001
        return False


def _encode(frames: list[Image.Image], durations: list[int], loop: int, quality: int, *, lossless: bool = False) -> bytes:
    out = io.BytesIO()
    frames[0].save(
        out, format="WEBP", save_all=True, append_images=frames[1:], duration=durations,
        loop=loop, quality=quality, method=4, minimize_size=False, allow_mixed=False, lossless=lossless,
    )
    return out.getvalue()


def encode_copy(data: bytes, budget: int = BUDGET) -> tuple[bytes, dict]:
    """原图 → 放得进 budget 的最高画质 WebP 动图；放不下抛 ValueError。

    搜索：先试原尺寸**无损**——放得下就用它（和原图像素完全一致，旧官方副本有一部分就是这样）；
    放不下再从原尺寸起，每档尺寸先用最低质量试一次——放不下就直接缩一档；放得下再在质量上二分，
    找放得下的最高质量。一张图通常 5～7 次编码。
    """
    frames, durations, loop = _frames(data)
    width, height = frames[0].size
    total = sum(durations)
    lossless = _encode(frames, durations, loop, 100, lossless=True)
    if len(lossless) <= budget:
        _, back, back_loop = _frames(lossless)
        if len(frames) == 1 or (sum(back) == total and back_loop == loop):
            return lossless, {
                "source_bytes": len(data), "bytes": len(lossless), "size": [width, height],
                "source_size": [width, height], "quality": "lossless", "frames": len(frames), "duration_ms": total,
            }
    low_q, high_q = QUALITIES[-1], QUALITIES[0]
    for scale in SCALES:
        size = (max(1, round(width * scale)), max(1, round(height * scale)))
        scaled = [f if f.size == size else f.resize(size, Image.Resampling.LANCZOS) for f in frames]
        best = _encode(scaled, durations, loop, low_q)
        if len(best) > budget:
            continue
        best_q, lo, hi = low_q, low_q + 1, high_q
        while lo <= hi:
            mid = (lo + hi) // 2
            payload = _encode(scaled, durations, loop, mid)
            if len(payload) <= budget:
                best, best_q, lo = payload, mid, mid + 1
            else:
                hi = mid - 1
        _, back, back_loop = _frames(best)
        if len(frames) > 1 and (sum(back) != total or back_loop != loop):  # 单帧图没有时长/循环可言
            raise ValueError(f"timing changed: {total} -> {sum(back)}")
        return best, {
            "source_bytes": len(data), "bytes": len(best), "size": list(size),
            "source_size": [width, height], "quality": best_q, "frames": len(frames), "duration_ms": total,
        }
    raise ValueError("cannot fit within the copy budget")


def _job(task: tuple[str, bytes, int]) -> tuple[str, bytes | None, dict]:
    name, data, budget = task
    try:
        payload, report = encode_copy(data, budget)
        return name, payload, report
    except Exception as error:  # noqa: BLE001 - 单张失败只记下，不拖整包
        return name, None, {"error": str(error)}


def add_copies(source: Path, target: Path, *, threshold: int = THRESHOLD, budget: int = BUDGET,
               rebuild: bool = False, workers: int | None = None) -> dict:
    with open_pack(source) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        rows = manifest.get("stickers", [])
        tasks: list[tuple[str, bytes, int]] = []
        for row in rows:
            data = archive.read("stickers/" + row["file"])
            if len(data) <= threshold or not needs_copy(data):
                continue
            if row.get("delivery_file") and not rebuild:
                continue
            tasks.append((row["file"], data, budget))
        made: dict[str, tuple[bytes, dict]] = {}
        failed: dict[str, str] = {}
        count = workers or max(1, (os.cpu_count() or 2) - 1)
        if count == 1:
            results = map(_job, tasks)
        else:
            pool = ProcessPoolExecutor(max_workers=count)
            results = pool.map(_job, tasks)
        try:
            for name, payload, report in results:
                if payload is None:
                    failed[name] = report["error"]
                else:
                    made[name] = (payload, report)
        finally:
            if count != 1:
                pool.shutdown()
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=target.name + ".", suffix=".tmp", dir=target.parent)
        os.close(fd)
        tmp = Path(tmp_name)
        try:
            kept_names: set[str] = set()
            with zipfile.ZipFile(tmp, "w") as out:
                for row in rows:
                    if row["file"] in made:
                        payload, _ = made[row["file"]]
                        row["delivery_file"] = Path(row["file"]).stem + ".webp"
                        row["delivery_sha256"] = hashlib.sha256(payload).hexdigest()
                    elif row.get("delivery_file"):
                        kept_names.add(row["delivery_file"])
                manifest["stickers"] = rows
                out.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2),
                             compress_type=zipfile.ZIP_DEFLATED)
                for row in rows:
                    out.writestr("stickers/" + row["file"], archive.read("stickers/" + row["file"]),
                                 compress_type=zipfile.ZIP_STORED)
                for row in rows:
                    if row["file"] in made:
                        out.writestr("delivery/" + row["delivery_file"], made[row["file"]][0],
                                     compress_type=zipfile.ZIP_STORED)
                    elif row.get("delivery_file") in kept_names:
                        out.writestr("delivery/" + row["delivery_file"], archive.read("delivery/" + row["delivery_file"]),
                                     compress_type=zipfile.ZIP_STORED)
                        kept_names.discard(row["delivery_file"])
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)
    reports = [report for _, report in made.values()]
    return {
        "entries": len(rows), "candidates": len(tasks), "made": len(made), "failed": failed,
        "full_size": sum(1 for r in reports if r["size"] == r["source_size"]),
        "max_bytes": max((r["bytes"] for r in reports), default=0),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("--threshold", type=int, default=THRESHOLD)
    parser.add_argument("--budget", type=int, default=BUDGET)
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--workers", type=int, default=None)
    args = parser.parse_args()
    if args.source.resolve() == args.target.resolve():
        raise SystemExit("source and target must differ")
    report = add_copies(args.source, args.target, threshold=args.threshold, budget=args.budget,
                        rebuild=args.rebuild, workers=args.workers)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
