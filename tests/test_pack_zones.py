"""套图包自带收藏区 + 分类按区独立（2026-12-03，manifest v4 / catalog v4）。

钉的事：
1. 包声明了区就按区名落区：没有同名区就新建，有就进它；激活区不动；
2. 重导同一个包只计重复，不会多出新区；整包都是重复图也不建空区；新建的区一张没收下就撤掉；
3. 与别的区同名的分类照常收下，两边各管各的说明；
4. 整库导出带区名，导进空库按区还原；官方播种无视包里的区声明；
5. v3 旧库（扁平 groups + group_zone）迁到按区分桶，并顺带写降级兜底的扁平键。
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

from conftest import PNG_BYTES
from sticker_manager.services.library import Library


def _library(root: Path) -> Library:
    library = Library(root)
    assert library.load().ok
    return library


def _image(tag: str) -> bytes:
    return PNG_BYTES + f"#{tag}".encode()


def _pack(path: Path, entries: list[dict], images: list[bytes], **top) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    manifest = {"version": 4, "stickers": entries, **top}
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        for entry, data in zip(entries, images):
            archive.writestr("stickers/" + entry["file"], data)
    return path


def _official_style_pack(path: Path, count: int = 3, *, tag: str = "q") -> Path:
    entries = [{"file": f"{tag}{i}.png", "desc": f"图{i}", "group": "开心与庆祝"} for i in range(count)]
    return _pack(
        path, entries, [_image(f"{tag}{i}") for i in range(count)],
        zone={"name": "官方表情包1号", "desc": "整理好的 QQ 收藏"},
        groups=[{"name": "开心与庆祝", "desc": "包里的说法"}],
    )


def _zone_id(library: Library, name: str) -> str:
    return next((z["id"] for z in library.zones() if z["name"] == name), "")


def test_declared_zone_is_created_and_receives_the_whole_pack(tmp_path):
    library = _library(tmp_path / "lib")
    home = library.active_zone()
    assert library.create_group("开心与庆祝", "主人自己的说法") == (True, "")  # 当前区已有同名分类
    report: dict = {}

    summary = library.import_pack(_official_style_pack(tmp_path / "p.zip"), zone=home, report=report)

    assert summary == {"imported": 3, "duplicates": 0, "rejected": 0, "failed": 0}
    zone = _zone_id(library, "官方表情包1号")
    assert zone and zone != home
    assert report == {"zones": ["官方表情包1号"], "created_zones": ["官方表情包1号"], "delivery": 0}
    assert library.active_zone() == home  # 不替她切世界
    assert all(library.zone_of_sticker(s) == zone for s in library.all())
    assert next(z for z in library.zones() if z["id"] == zone)["desc"] == "整理好的 QQ 收藏"
    # 同名分类两边各管各的
    assert library.group_descs(zone) == {"开心与庆祝": "包里的说法"}
    assert library.group_descs(home) == {"开心与庆祝": "主人自己的说法"}
    reloaded = _library(tmp_path / "lib")
    assert reloaded.group_descs(zone) == {"开心与庆祝": "包里的说法"}
    assert reloaded.count() == 3


def test_reimport_counts_duplicates_and_creates_no_second_zone(tmp_path):
    library = _library(tmp_path / "lib")
    pack = _official_style_pack(tmp_path / "p.zip")
    library.import_pack(pack)
    zones_before = library.zones()
    report: dict = {}

    again = library.import_pack(pack, report=report)

    assert again == {"imported": 0, "duplicates": 3, "rejected": 0, "failed": 0}
    assert [z["id"] for z in library.zones()] == [z["id"] for z in zones_before]
    assert report == {"zones": ["官方表情包1号"], "created_zones": [], "delivery": 0}


def test_existing_zone_with_the_same_name_is_reused_and_desc_only_filled_if_empty(tmp_path):
    library = _library(tmp_path / "lib")
    existing, error = library.create_zone("官方表情包1号")
    assert not error

    library.import_pack(_official_style_pack(tmp_path / "p.zip"))

    assert len(library.zones()) == 2
    assert all(library.zone_of_sticker(s) == existing for s in library.all())
    assert next(z for z in library.zones() if z["id"] == existing)["desc"] == "整理好的 QQ 收藏"
    assert library.set_zone_desc(existing, "主人写的") == (True, "")
    library.import_pack(_official_style_pack(tmp_path / "p2.zip", tag="r"))
    assert next(z for z in library.zones() if z["id"] == existing)["desc"] == "主人写的"


def test_all_duplicate_pack_does_not_leave_an_empty_zone(tmp_path):
    library = _library(tmp_path / "lib")
    for i in range(3):
        assert not library.add(data=_image(f"q{i}"), desc="早就有了", tags=[])[1]

    summary = library.import_pack(_official_style_pack(tmp_path / "p.zip"))

    assert summary == {"imported": 0, "duplicates": 3, "rejected": 0, "failed": 0}
    assert not _zone_id(library, "官方表情包1号")


def test_created_zone_is_withdrawn_when_nothing_lands(tmp_path):
    library = _library(tmp_path / "lib")
    pack = _pack(
        tmp_path / "bad.zip", [{"file": "x.png", "desc": "坏图"}], [b"not an image at all"],
        zone="坏包区",
    )

    summary = library.import_pack(pack)

    assert summary == {"imported": 0, "duplicates": 0, "rejected": 1, "failed": 0}
    assert not _zone_id(library, "坏包区")
    assert not _zone_id(_library(tmp_path / "lib"), "坏包区")


def test_per_entry_zones_split_one_pack_across_zones(tmp_path):
    library = _library(tmp_path / "lib")
    home = library.active_zone()
    entries = [
        {"file": "a.png", "desc": "甲", "group": "晚安", "zone": "夜间"},
        {"file": "b.png", "desc": "乙", "group": "晚安", "zone": "白天"},
        {"file": "c.png", "desc": "丙"},  # 没写区、包也没默认区 → 落导入时选的区
    ]
    pack = _pack(
        tmp_path / "m.zip", entries, [_image("a"), _image("b"), _image("c")],
        zones=[{"name": "夜间", "desc": "睡前"}, {"name": "白天", "desc": ""}],
        groups=[{"name": "晚安", "desc": "夜里说", "zone": "夜间"}, {"name": "晚安", "desc": "午睡说", "zone": "白天"}],
    )

    assert library.import_pack(pack)["imported"] == 3

    night, day = _zone_id(library, "夜间"), _zone_id(library, "白天")
    by_desc = {s.desc: library.zone_of_sticker(s) for s in library.all()}
    assert by_desc == {"甲": night, "乙": day, "丙": home}
    assert library.group_descs(night) == {"晚安": "夜里说"}
    assert library.group_descs(day) == {"晚安": "午睡说"}
    assert next(z for z in library.zones() if z["id"] == night)["desc"] == "睡前"


def test_whole_library_export_restores_zones_in_a_fresh_library(tmp_path):
    src = _library(tmp_path / "src")
    home = src.active_zone()
    other, _ = src.create_zone("第二区", "另一个世界")
    assert src.create_group("晚安", "这边", zone=home) == (True, "")
    assert src.create_group("晚安", "那边", zone=other) == (True, "")
    assert not src.add(data=_image("h"), desc="这边图", tags=[], group="晚安", zone=home)[1]
    assert not src.add(data=_image("o"), desc="那边图", tags=[], group="晚安", zone=other)[1]
    result, error = src.export_pack(now=1.0)
    assert not error

    dst = _library(tmp_path / "dst")
    assert dst.import_pack(Path(result["file"]))["imported"] == 2

    dst_home, dst_other = _zone_id(dst, "自制区"), _zone_id(dst, "第二区")
    assert dst_home == dst.active_zone() and dst_other
    by_desc = {s.desc: dst.zone_of_sticker(s) for s in dst.all()}
    assert by_desc == {"这边图": dst_home, "那边图": dst_other}
    assert dst.group_descs(dst_home) == {"晚安": "这边"}
    assert dst.group_descs(dst_other) == {"晚安": "那边"}
    assert next(z for z in dst.zones() if z["id"] == dst_other)["desc"] == "另一个世界"


def test_honor_pack_zones_false_keeps_everything_in_the_given_zone(tmp_path):
    library = _library(tmp_path / "lib")
    target, _ = library.create_zone("指定区")

    summary = library.import_pack(_official_style_pack(tmp_path / "p.zip"), zone=target, honor_pack_zones=False)

    assert summary["imported"] == 3
    assert not _zone_id(library, "官方表情包1号")
    assert all(library.zone_of_sticker(s) == target for s in library.all())
    assert library.group_descs(target) == {"开心与庆祝": "包里的说法"}


def test_upload_finish_reports_the_zones_a_pack_landed_in(tmp_path):
    library = _library(tmp_path / "lib")
    data = _official_style_pack(tmp_path / "p.zip").read_bytes()
    sid, error = library.upload_start("官方表情包1号.zip", size=len(data))
    assert not error
    assert library.upload_append(sid, 0, data) == ""

    summary, error = library.upload_finish(sid, zone=library.active_zone())

    assert not error
    assert summary["imported"] == 3
    assert summary["zones"] == ["官方表情包1号"] and summary["created_zones"] == ["官方表情包1号"]


def test_v3_catalog_migrates_categories_into_their_zones(tmp_path):
    root = tmp_path / "lib"
    (root / "stickers").mkdir(parents=True)
    for sid in ("aaaaaaaaaa", "bbbbbbbbbb"):
        (root / "stickers" / f"{sid}.png").write_bytes(_image(sid))
    (root / "catalog.json").write_text(json.dumps({
        "version": 3,
        "stickers": [
            {"id": "aaaaaaaaaa", "file": "aaaaaaaaaa.png", "desc": "甲", "group": "日常", "zone": "z1"},
            # 旧语义：分类住哪区图就在哪区——条目上记错的 zone 以分类的家为准
            {"id": "bbbbbbbbbb", "file": "bbbbbbbbbb.png", "desc": "乙", "group": "战斗", "zone": "z1"},
        ],
        "groups": {"日常": "平时用", "战斗": "打架用"},
        "zones": [{"id": "z1", "name": "自制区", "desc": ""}, {"id": "z2", "name": "战斗夜", "desc": ""}],
        "active_zone": "z1",
        "group_zone": {"日常": "z1", "战斗": "z2"},
    }, ensure_ascii=False), encoding="utf-8")

    library = _library(root)

    assert library.group_descs("z1") == {"日常": "平时用"}
    assert library.group_descs("z2") == {"战斗": "打架用"}
    assert library.zone_of_sticker(library.get("bbbbbbbbbb")) == "z2"
    saved = json.loads((root / "catalog.json").read_text(encoding="utf-8"))
    assert saved["version"] == 4
    assert saved["zone_groups"] == {"z1": {"日常": "平时用"}, "z2": {"战斗": "打架用"}}
    assert saved["group_zone"] == {"日常": "z1", "战斗": "z2"}  # 降级兜底
    assert next(s for s in saved["stickers"] if s["id"] == "bbbbbbbbbb")["zone"] == "z2"
