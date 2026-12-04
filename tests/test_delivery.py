"""套图包发送副本（2026-12-03）：原官方包专属的 delivery 机制推广到所有套图包。

钉的事：
1. 原图放得下就发原图；动图超了这条通道的预算才换副本，收藏里的原图一个字节不动；
2. 导入时副本按原图指纹存进库；认出是重复图（含包作者声明的旧版指纹）也补上副本；
3. 副本必须是 WebP、不超上限、声明的指纹对得上，否则当作没有副本，图照收；
4. 整库导出带上副本，导进别的库还原；体检回收失主的副本。
"""

from __future__ import annotations

import json
import zipfile
from dataclasses import replace
from pathlib import Path

from conftest import GIF_BYTES, PNG_BYTES, FakeHostContext, build_plugin
from sticker_manager.core.catalog import content_sha256
from sticker_manager.core.configuration import SendSettings, StickerManagerSettings
from sticker_manager.services.library import Library
from test_media import animated_webp

BIG_GIF = GIF_BYTES + b"x" * (400 * 1024)  # 超过普通通道默认的 360 KiB


def make_pack(path, original, variant, *, corrupt=False, legacy=None, delivery_name="send.webp", **top):
    row = {
        "file": "big.gif", "desc": "大动图", "sha256": content_sha256(original),
        "delivery_file": delivery_name,
        "delivery_sha256": "0" * 64 if corrupt else content_sha256(variant),
    }
    if legacy:
        row["legacy_sha256"] = list(legacy)
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("manifest.json", json.dumps({"version": 4, "stickers": [row], **top}))
        archive.writestr("stickers/big.gif", original)
        archive.writestr("delivery/" + delivery_name, variant)
    return path


def _plugin(tmp_path):
    plugin, host = build_plugin(FakeHostContext(data_root=tmp_path / "library"))
    assert plugin._library.load().ok
    return plugin, host


def _settings(**send) -> StickerManagerSettings:
    return StickerManagerSettings(enabled=True, send=SendSettings(cooldown_sec=0, recent_dedup_count=0, **send))


def test_imported_copy_is_sent_but_the_original_stays(tmp_path, run_async):
    plugin, host = _plugin(tmp_path)
    variant = animated_webp()
    report: dict = {}
    summary = plugin._library.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, variant), report=report)
    assert summary["imported"] == 1 and report["delivery"] == 1
    sticker = plugin._library.all()[0]

    result = run_async(plugin._sender.send(sticker, lanlan="K", source="tool", settings=_settings()))

    assert result.ok
    assert host.push.calls[0]["parts"][0] == {"type": "image", "data": variant, "mime": "image/webp"}
    assert plugin._library.image_path(sticker).read_bytes() == BIG_GIF
    assert not host.images.calls


def test_original_that_fits_is_sent_even_when_a_copy_exists(tmp_path, run_async):
    plugin, host = _plugin(tmp_path)
    original = GIF_BYTES + b"x" * (300 * 1024)
    plugin._library.import_pack(make_pack(tmp_path / "p.zip", original, animated_webp()))
    sticker = plugin._library.all()[0]
    assert plugin._library.has_delivery(sticker)

    assert run_async(plugin._sender.send(sticker, lanlan="K", source="tool", settings=_settings())).ok

    assert host.push.calls[0]["parts"][0]["data"] == original


def test_copy_larger_than_the_channel_budget_is_not_used(tmp_path, run_async):
    plugin, host = _plugin(tmp_path)
    variant = animated_webp()
    plugin._library.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, variant))
    sticker = plugin._library.all()[0]

    result = run_async(plugin._sender.send(
        sticker, lanlan="K", source="tool", settings=_settings(inline_max_bytes=16 * 1024),
    ))

    if len(variant) > 16 * 1024:
        assert not result.ok and result.code == "sticker_too_large"
    else:
        assert result.ok and host.push.calls[0]["parts"][0]["data"] == variant


def test_reimport_adds_copies_to_images_already_in_the_library(tmp_path):
    library = Library(tmp_path / "lib")
    assert library.load().ok
    sticker, error = library.add(data=BIG_GIF, desc="早就有了", tags=[])
    assert not error and not library.has_delivery(sticker)
    report: dict = {}

    summary = library.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp()), report=report)

    assert summary == {"imported": 0, "duplicates": 1, "rejected": 0, "failed": 0}
    assert report["delivery"] == 1 and library.delivery_for(sticker) == animated_webp()
    again: dict = {}
    library.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp()), report=again)
    assert again["delivery"] == 0  # 已有副本不重写


def test_declared_old_version_counts_as_duplicate_and_gets_the_copy(tmp_path):
    library = Library(tmp_path / "lib")
    assert library.load().ok
    old_bytes = GIF_BYTES + b"old version"
    old, error = library.add(data=old_bytes, desc="旧版", tags=[])
    assert not error
    pack = make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp(), legacy=[content_sha256(old_bytes)])

    summary = library.import_pack(pack)

    assert summary["duplicates"] == 1 and library.count() == 1
    assert library.delivery_for(old) == animated_webp()


def test_bad_copies_are_ignored_but_the_image_still_lands(tmp_path):
    library = Library(tmp_path / "lib")
    assert library.load().ok
    library.import_pack(make_pack(tmp_path / "a.zip", BIG_GIF, animated_webp(), corrupt=True))
    library.import_pack(make_pack(tmp_path / "b.zip", BIG_GIF + b"2", PNG_BYTES))  # 不是 WebP
    library.import_pack(make_pack(tmp_path / "c.zip", BIG_GIF + b"3", animated_webp(), delivery_name="../x.webp"))
    assert library.count() == 3
    assert not any(library.has_delivery(s) for s in library.all())
    assert not library.delivery_dir.exists() or not list(library.delivery_dir.iterdir())


def test_export_carries_copies_and_a_fresh_library_restores_them(tmp_path):
    src = Library(tmp_path / "src")
    assert src.load().ok
    src.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp()))
    result, error = src.export_pack(now=1.0)
    assert not error
    with zipfile.ZipFile(result["file"]) as archive:
        row = json.loads(archive.read("manifest.json"))["stickers"][0]
        assert archive.read("delivery/" + row["delivery_file"]) == animated_webp()

    dst = Library(tmp_path / "dst")
    assert dst.load().ok
    report: dict = {}
    assert dst.import_pack(Path(result["file"]), report=report)["imported"] == 1
    assert report["delivery"] == 1 and dst.delivery_for(dst.all()[0]) == animated_webp()


def test_repair_purges_copies_whose_image_is_gone(tmp_path):
    library = Library(tmp_path / "lib")
    assert library.load().ok
    library.import_pack(make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp()))
    sticker = library.all()[0]
    keep = library.delivery_dir / "notes.txt"
    keep.write_text("not ours", encoding="utf-8")
    assert library.repair()["purged_files"] == 0
    assert library.remove(sticker.id) == ""

    library.repair()

    assert not library.delivery_dir.joinpath(f"{sticker.sha256}.webp").exists()
    assert keep.is_file()


def test_upload_finish_reports_the_copies(tmp_path):
    library = Library(tmp_path / "lib")
    assert library.load().ok
    data = make_pack(tmp_path / "p.zip", BIG_GIF, animated_webp()).read_bytes()
    sid, error = library.upload_start("p.zip", size=len(data))
    assert not error and library.upload_append(sid, 0, data) == ""
    summary, error = library.upload_finish(sid, zone=library.active_zone())
    assert not error and summary["delivery"] == 1


def test_default_channel_budget_is_the_largest_safe_value():
    # 宿主普通通道整条 512 KiB（base64 后）：360 KiB 原图 → 480 KiB，是插件允许的最大值，也是默认值。
    assert StickerManagerSettings().send.inline_max_bytes == 360 * 1024
    assert replace(StickerManagerSettings().send, inline_max_bytes=1).inline_max_bytes == 1
