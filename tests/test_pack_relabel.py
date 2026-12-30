"""重复导入同一个套图包：已有的图跟着包更新标注（2026-12-30）。

钉的事：
1. 图还在包自己的收藏区里：短名/梗义/图中文字/标签/分类都更新，落盘，启停与使用记录不动；
2. 主人改过的字段不动，措辞（desc/caption）绑成一块；包里留空的不覆盖；
3. 图搬到别的区、同一张图在别的包里、包没声明收藏区：都不动；
4. 值没变不算更新；同包重复条目第一条算数；写盘失败整批撤回；
5. 模型识图写的字段被包更新后，不再算模型写的，也不再排队识图。
"""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

from sticker_manager.services.library import Library, LibraryResult
from test_pack_zones import _image, _library, _pack, _zone_id

ZONE = "魔理沙表情包"
OLD = {"file": "a.png", "desc": "抱红围巾卖萌", "caption": "抱着红围巾卖萌，适合撒娇的时候用。",
       "visible_text": "看错的字", "tags": ["围巾", "卖萌"], "group": "比心与撒娇"}
NEW = {"file": "a.png", "desc": "胶带封嘴", "caption": "拿胶带封住自己的嘴，表示不说了。",
       "visible_text": "", "tags": ["不说了", "保密"], "group": "闭麦与说教"}


def _import(library: Library, root: Path, *entries: dict, zone: str = ZONE, images=None, **kwargs) -> tuple[dict, dict]:
    report: dict = {}
    top = {"zone": {"name": zone}} if zone else {}
    pack = _pack(
        root / "p.zip", list(entries), images or [_image("a")] * len(entries),
        groups=[{"name": "闭麦与说教", "desc": "不想说话时用"}], **top,
    )
    return library.import_pack(pack, report=report, **kwargs), report


def _only(library: Library):
    (sticker,) = library.all()
    return sticker


def _labels(sticker) -> dict:
    return {key: getattr(sticker, key) for key in ("desc", "caption", "visible_text", "tags", "group")}


def _wanted(entry: dict) -> dict:
    return {key: value for key, value in entry.items() if key != "file"}


def test_reimport_updates_labels_and_keeps_everything_else(tmp_path):
    library = _library(tmp_path / "lib")
    _import(library, tmp_path, OLD)
    before = _only(library)
    library.update(before.id, disabled=True)
    library.touch_used(before.id, now=123.0)
    used = _only(library)

    summary, report = _import(library, tmp_path, NEW)

    assert summary == {"imported": 0, "duplicates": 1, "rejected": 0, "failed": 0}
    assert report["relabeled"] == 1
    after = _only(_library(tmp_path / "lib"))  # 已落盘
    assert _labels(after) == _wanted(NEW)  # 包里写了梗义，空的图中文字能清掉以前认错的字
    assert replace(after, **_labels(used)) == used
    assert library.group_descs(_zone_id(library, ZONE))["闭麦与说教"] == "不想说话时用"

    _, again = _import(library, tmp_path, NEW)
    assert "relabeled" not in again  # 没变化就不算更新


def test_owner_edits_win_and_words_are_one_block(tmp_path):
    library = _library(tmp_path / "lib")
    _import(library, tmp_path, OLD)
    library.update(_only(library).id, desc="我起的名字")

    assert _import(library, tmp_path, NEW)[1]["relabeled"] == 1

    after = _only(library)
    assert (after.desc, after.caption) == ("我起的名字", OLD["caption"])
    assert (after.tags, after.group) == (NEW["tags"], NEW["group"])


def test_empty_fields_in_the_pack_never_erase_labels(tmp_path):
    library = _library(tmp_path / "lib")
    _import(library, tmp_path, OLD)
    _, report = _import(library, tmp_path, {"file": "a.png", "desc": "", "tags": [], "group": ""})
    assert "relabeled" not in report
    assert _labels(_only(library)) == _wanted(OLD)


def test_only_the_packs_own_zone_is_updated(tmp_path):
    library = _library(tmp_path / "lib")
    home = library.active_zone()
    _import(library, tmp_path, OLD)
    for zone in ("另一个包", ""):  # 同一张图也在别的包里 / 包没声明收藏区
        assert "relabeled" not in _import(library, tmp_path, NEW, zone=zone)[1]
    assert "relabeled" not in _import(library, tmp_path, NEW, honor_pack_zones=False)[1]
    assert _labels(_only(library)) == _wanted(OLD)

    sticker = _only(library)
    library._stickers[sticker.id] = replace(sticker, zone=home, group="")  # 主人搬走了
    assert "relabeled" not in _import(library, tmp_path, NEW)[1]
    assert _only(library).desc == OLD["desc"]


def test_first_entry_wins_when_the_pack_repeats_an_image(tmp_path):
    library = _library(tmp_path / "lib")
    twin = {**OLD, "file": "b.png"}
    summary, report = _import(library, tmp_path, NEW, twin)
    assert (summary["imported"], summary["duplicates"], report.get("relabeled")) == (1, 1, None)
    assert _only(library).desc == NEW["desc"]
    assert "relabeled" not in _import(library, tmp_path, NEW, twin)[1]
    assert _only(library).desc == NEW["desc"]


def test_write_failure_rolls_labels_back(tmp_path, monkeypatch):
    library = _library(tmp_path / "lib")
    _import(library, tmp_path, OLD)
    monkeypatch.setattr(library, "save", lambda: LibraryResult.failure("io_error", "x"))
    _, report = _import(library, tmp_path, NEW)
    assert "relabeled" not in report
    assert _labels(_only(library)) == _wanted(OLD)


def test_pack_labels_replace_model_labels(tmp_path):
    library = _library(tmp_path / "lib")
    _import(library, tmp_path, {**OLD, "caption": ""})
    sticker = _only(library)
    library._stickers[sticker.id] = replace(
        sticker, auto_fields=["tags", "visible_text"], label_state="failed", label_attempts=2, suggested_group="吃与喝",
    )
    _import(library, tmp_path, NEW)
    after = _only(library)
    assert (after.auto_fields, after.label_state, after.label_attempts, after.suggested_group) == ([], "", 0, "")
