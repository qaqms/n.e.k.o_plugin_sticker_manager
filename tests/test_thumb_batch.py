# pyright: reportMissingImports=false
"""图墙批量取图 + 后台预热（2026-12-03 性能轮）。

来由：官方包一次进来 688 张，图墙一格一次 `preview` 往返（并发 2，实测每秒约 15 张），
每到一张面板整棵树重绘一次，翻到新区要等四十多秒、期间点哪都卡。

钉的事：
1. `preview_batch` 一次回一批：缺的进 missing、渲不出的进 fallback（面板逐张回原图）、
   超出字节预算的进 deferred（面板下一批再要），至少回一张；
2. `thumbs_for` 命中缓存不读原图，没缓存的并行现做；
3. `warm_thumbs` 只做缺的、做不出的本进程不再重试、能随时叫停；
4. `thumb_for` 不拿图库锁：渲图期间别的写操作照样能进。
"""

from __future__ import annotations

import base64
import threading
from typing import Any

from conftest import PNG_BYTES, FakeConfig, FakeHostContext, build_plugin
from sticker_manager.core.thumbs import thumb_filename
from sticker_manager.services.library import Library

_FAKE_JPEG = b"\xff\xd8\xff" + b"j" * 40


def _library(tmp_path, count: int = 3) -> tuple[Library, list]:
    library = Library(tmp_path / "lib")
    assert library.load(force=True).ok
    stickers = []
    for index in range(count):
        sticker, error = library.add(data=PNG_BYTES + f"|{index}".encode(), desc=f"图{index}", tags=[])
        assert error == ""
        stickers.append(sticker)
    return library, stickers


def _fake_build(library: Library, record: list[str], blob_of=lambda data: _FAKE_JPEG):
    original = library.thumb_for

    def fake(sticker, *, build=None):
        def build_one(data: bytes):
            record.append(sticker.id)
            return blob_of(data)

        return original(sticker, build=build_one)

    library.thumb_for = fake  # type: ignore[method-assign]


class TestThumbsFor:
    def test_cached_ones_skip_the_original_and_misses_are_built(self, tmp_path):
        library, stickers = _library(tmp_path, 4)
        made: list[str] = []
        _fake_build(library, made)
        library.thumb_for(stickers[0])
        library.image_path(stickers[0]).unlink()  # 命中缓存还读原图就会变成 None
        made.clear()

        out = library.thumbs_for(stickers)

        assert out == {s.id: _FAKE_JPEG for s in stickers}
        assert sorted(made) == sorted(s.id for s in stickers[1:])
        assert {p.name for p in library.thumbs_dir.iterdir()} == {thumb_filename(s.sha256) for s in stickers}

    def test_unbuildable_ones_come_back_as_none(self, tmp_path):
        library, stickers = _library(tmp_path, 2)
        _fake_build(library, [], blob_of=lambda data: None)
        assert library.thumbs_for(stickers) == {stickers[0].id: None, stickers[1].id: None}

    def test_no_stray_temp_files_after_parallel_builds(self, tmp_path):
        library, stickers = _library(tmp_path, 8)
        _fake_build(library, [])
        library.thumbs_for(stickers, workers=4)
        assert not [p for p in library.thumbs_dir.iterdir() if p.name.endswith(".tmp")]


class TestWarmThumbs:
    def test_only_missing_ones_are_built_and_failures_are_not_retried(self, tmp_path):
        library, stickers = _library(tmp_path, 3)
        made: list[str] = []
        bad = stickers[2].id
        _fake_build(library, made)
        library.thumb_for(stickers[0])
        made.clear()
        original = library.thumb_for

        def picky(sticker, *, build=None):
            return None if sticker.id == bad else original(sticker)

        library.thumb_for = picky  # type: ignore[method-assign]

        assert [s.id for s in library.missing_thumbs()] == [stickers[1].id, bad]
        assert library.warm_thumbs() == 1
        assert made == [stickers[1].id]
        assert library.missing_thumbs() == []  # 渲不出的那张记下了，不会每轮都重试
        assert library.warm_thumbs() == 0

    def test_stop_event_halts_before_the_next_image(self, tmp_path):
        library, _ = _library(tmp_path, 3)
        made: list[str] = []
        _fake_build(library, made)
        stop = threading.Event()
        stop.set()
        assert library.warm_thumbs(stop) == 0
        assert made == []


def test_thumb_render_does_not_hold_the_library_lock(tmp_path):
    library, stickers = _library(tmp_path, 1)
    entered, release = threading.Event(), threading.Event()

    def slow_build(data: bytes):
        entered.set()
        assert release.wait(5.0)
        return _FAKE_JPEG

    worker = threading.Thread(target=lambda: library.thumb_for(stickers[0], build=slow_build))
    worker.start()
    try:
        assert entered.wait(5.0)
        # 渲图还没完，新图照样能入库（以前整段持锁，这里会一直等）。
        added: dict[str, Any] = {}
        adder = threading.Thread(target=lambda: added.update(r=library.add(data=PNG_BYTES + b"|new", desc="新", tags=[])))
        adder.start()
        adder.join(5.0)
        assert not adder.is_alive() and added["r"][1] == ""
    finally:
        release.set()
        worker.join(5.0)


class TestPreviewBatchEntry:
    def _plugin(self, tmp_path, count: int = 3):
        host = FakeHostContext(data_root=tmp_path, config=FakeConfig(data={"sticker_manager": {"enabled": True}}))
        plugin, host = build_plugin(host)
        library = plugin._library
        assert library.load(force=True).ok
        stickers = []
        for index in range(count):
            sticker, error = library.add(data=PNG_BYTES + f"|{index}".encode(), desc=f"图{index}", tags=[])
            assert error == ""
            stickers.append(sticker)
        return plugin, stickers

    def test_items_missing_and_fallback(self, tmp_path, run_async):
        plugin, stickers = self._plugin(tmp_path, 3)
        blobs = {stickers[0].id: b"\xff\xd8A", stickers[1].id: None, stickers[2].id: b"\xff\xd8C"}
        plugin._library.thumbs_for = lambda rows, **_: {s.id: blobs[s.id] for s in rows}  # type: ignore[method-assign]

        ids = [stickers[0].id, "nope", stickers[1].id, stickers[2].id, stickers[0].id]
        payload = run_async(plugin.preview_batch_entry(ids=ids)).value

        assert payload["missing"] == ["nope"]
        assert payload["fallback"] == [stickers[1].id]
        assert payload["deferred"] == []
        assert [(i["id"], base64.b64decode(i["chunk_base64"])) for i in payload["items"]] == [
            (stickers[0].id, b"\xff\xd8A"), (stickers[2].id, b"\xff\xd8C"),
        ]
        assert {i["mime"] for i in payload["items"]} == {"image/jpeg"}

    def test_byte_budget_defers_the_rest_but_always_sends_one(self, tmp_path, run_async, monkeypatch):
        plugin, stickers = self._plugin(tmp_path, 3)
        monkeypatch.setattr("sticker_manager.PREVIEW_BATCH_BYTES", 100)
        plugin._library.thumbs_for = lambda rows, **_: {s.id: b"x" * 150 for s in rows}  # type: ignore[method-assign]

        payload = run_async(plugin.preview_batch_entry(ids=[s.id for s in stickers])).value

        assert [i["id"] for i in payload["items"]] == [stickers[0].id]
        assert payload["deferred"] == [stickers[1].id, stickers[2].id]

    def test_garbage_input_is_an_empty_batch(self, tmp_path, run_async):
        plugin, _ = self._plugin(tmp_path, 0)
        payload = run_async(plugin.preview_batch_entry(ids="not-a-list")).value
        assert payload["items"] == [] and payload["missing"] == []

    def test_real_thumbs_round_trip(self, tmp_path, run_async):
        plugin, stickers = self._plugin(tmp_path, 2)
        _fake_build(plugin._library, [])
        payload = run_async(plugin.preview_batch_entry(ids=[s.id for s in stickers])).value
        assert [base64.b64decode(i["chunk_base64"]) for i in payload["items"]] == [_FAKE_JPEG, _FAKE_JPEG]
