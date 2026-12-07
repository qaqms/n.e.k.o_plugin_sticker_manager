"""官方表情包源文件（仓外分片，见 conftest.OFFICIAL_PACK）走通用套图包通道的端到端门（2026-12-03 起不再随插件内置）。"""

from __future__ import annotations

import json
from pathlib import Path

from conftest import OFFICIAL_PACK, FakeHostContext, build_plugin, requires_official_pack
from sticker_manager.core.catalog import content_sha256, detect_image_format
from sticker_manager.core.configuration import SendSettings, StickerManagerSettings
from sticker_manager.services.bundled_pack import open_pack
from sticker_manager.services.library import Library

ROOT = Path(__file__).resolve().parents[1]
PACK = OFFICIAL_PACK
pytestmark = requires_official_pack


def test_source_pack_originals_and_copies_are_intact():
    assert not PACK.exists(), "Tests must exercise the split source archive"
    with open_pack(PACK) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert len(manifest["stickers"]) == 190
        assert len({row["group"] for row in manifest["stickers"]}) == 22
        for row in manifest["stickers"]:
            original = archive.read("stickers/" + row["file"])
            assert row["sha256"] == content_sha256(original)
            assert detect_image_format(original) == ("gif", "image/gif")
            copy = archive.read("delivery/" + row["delivery_file"])
            assert content_sha256(copy) == row["delivery_sha256"]
            assert detect_image_format(copy) == ("webp", "image/webp")


def test_imported_official_pack_sends_every_sticker_and_export_roundtrips(tmp_path, run_async):
    plugin, host = build_plugin(FakeHostContext(data_root=tmp_path / "library"))
    lib = plugin._library
    assert lib.load().ok
    report: dict = {}
    assert lib.import_pack(PACK, report=report)["imported"] == 190
    assert report["delivery"] == 190
    before = {sticker.id: sticker.sha256 for sticker in lib.all()}
    settings = StickerManagerSettings(enabled=True, send=SendSettings(cooldown_sec=0, recent_dedup_count=0))
    originals = 0
    for sticker in lib.all():
        result = run_async(plugin._sender.send(sticker, lanlan="K", source="tool", settings=settings))
        assert result.ok, (sticker.id, result)
        part = host.push.calls[-1]["parts"][0]
        assert len(part["data"]) <= settings.send.inline_max_bytes
        assert detect_image_format(part["data"])[1] == part["mime"]
        originals += part["mime"] == "image/gif"
        assert lib.get(sticker.id).sha256 == before[sticker.id]
    assert len(host.push.calls) == 190 and not host.images.calls
    assert originals > 40  # 360 KiB 默认预算下，放得下的都发原图
    result, error = lib.export_pack()
    assert not error and result["exported"] == 190
    destination = Library(tmp_path / "reimport")
    assert destination.load().ok
    again: dict = {}
    assert destination.import_pack(Path(result["file"]), report=again) == {
        "imported": 190, "duplicates": 0, "rejected": 0, "failed": 0,
    }
    assert again["delivery"] == 190
    assert {sticker.sha256 for sticker in destination.all()} == set(before.values())
