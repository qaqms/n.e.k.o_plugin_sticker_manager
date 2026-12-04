"""tools/add_delivery_copies.py：给套图包里超阈值的动图补 WebP 发送副本（真 Pillow，不 skip）。"""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import zipfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
SPEC = importlib.util.spec_from_file_location("sticker_add_delivery_copies", ROOT / "tools" / "add_delivery_copies.py")
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


def _gif(frames: int = 6, edge: int = 64, seed: int = 0) -> bytes:
    images = []
    for index in range(frames):
        image = Image.effect_noise((edge, edge), 64 + index * 10 + seed).convert("RGB")
        images.append(image)
    out = io.BytesIO()
    images[0].save(out, format="GIF", save_all=True, append_images=images[1:], duration=[80] * frames, loop=0)
    return out.getvalue()


def _pack(path: Path, images: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w") as archive:
        rows = [{"file": name, "desc": name} for name in images]
        archive.writestr("manifest.json", json.dumps({"version": 4, "stickers": rows}))
        for name, data in images.items():
            archive.writestr("stickers/" + name, data)
    return path


def test_copy_keeps_timing_and_fits_the_budget():
    data = _gif(frames=8, edge=96)
    payload, report = tool.encode_copy(data, budget=max(4096, len(data) // 2))
    assert len(payload) <= max(4096, len(data) // 2)
    with Image.open(io.BytesIO(payload)) as image:
        assert image.format == "WEBP" and image.n_frames == 8
    assert report["duration_ms"] == 640


def test_only_large_animations_get_copies_and_originals_stay(tmp_path):
    big, small = _gif(frames=10, edge=128, seed=1), _gif(frames=2, edge=16, seed=2)
    static = io.BytesIO()
    Image.effect_noise((256, 256), 80).convert("RGB").save(static, format="PNG")
    source = _pack(tmp_path / "in.zip", {"big.gif": big, "small.gif": small, "still.png": static.getvalue()})
    threshold = len(small) + 1
    assert len(big) > threshold and len(static.getvalue()) > threshold

    report = tool.add_copies(source, tmp_path / "out.zip", threshold=threshold, budget=len(big) // 2, workers=1)

    assert report["made"] == 1 and not report["failed"]
    with zipfile.ZipFile(tmp_path / "out.zip") as archive:
        rows = {row["file"]: row for row in json.loads(archive.read("manifest.json"))["stickers"]}
        assert set(rows["big.gif"]) >= {"delivery_file", "delivery_sha256"}
        assert "delivery_file" not in rows["small.gif"] and "delivery_file" not in rows["still.png"]
        assert archive.read("stickers/big.gif") == big
        copy = archive.read("delivery/" + rows["big.gif"]["delivery_file"])
        assert len(copy) <= len(big) // 2


def test_single_frame_gif_counts_like_the_plugin_does(tmp_path):
    # 插件把所有 GIF 都当动图（只能原样内联），单帧大 GIF 也得有副本，否则面板发图会报太大。
    still = io.BytesIO()
    Image.effect_noise((200, 200), 90).convert("RGB").save(still, format="GIF")
    data = still.getvalue()
    assert tool.needs_copy(data) and not tool.is_animated(data)
    source = _pack(tmp_path / "in.zip", {"still.gif": data})
    report = tool.add_copies(source, tmp_path / "out.zip", threshold=1024, budget=len(data), workers=1)
    assert report["made"] == 1


def test_lossless_is_preferred_when_it_fits():
    data = _gif(frames=4, edge=48, seed=3)
    payload, report = tool.encode_copy(data, budget=10 * 1024 * 1024)
    assert report["quality"] == "lossless" and report["size"] == report["source_size"]
