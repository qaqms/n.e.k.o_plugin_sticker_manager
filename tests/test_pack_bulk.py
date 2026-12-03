"""大包导入的批量纪律（2026-12-03）：攒批写盘、内存指纹索引、写盘失败回滚、磁盘余量预检、导出不重压。"""

from __future__ import annotations

import json
import math
import zipfile
from pathlib import Path

from conftest import PNG_BYTES
from sticker_manager.services.library import (
    PACK_COMMIT_EVERY,
    UPLOAD_FREE_SPACE_FACTOR,
    Library,
    LibraryResult,
)


def _library(root: Path, **kwargs) -> Library:
    library = Library(root, **kwargs)
    assert library.load().ok
    return library


def _image(index: int) -> bytes:
    # 同一个 PNG 头 + 不同尾巴：魔数仍认 PNG，内容指纹各不相同。
    return PNG_BYTES + f"#{index}".encode()


def _pack(path: Path, images: list[bytes], *, group: str = "", groups: dict[str, str] | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    entries = [{"file": f"image-{i}.png", "desc": f"图 {i}", "group": group} for i in range(len(images))]
    manifest: dict = {"version": 3, "stickers": entries}
    if groups:
        manifest["groups"] = [{"name": k, "desc": v} for k, v in groups.items()]
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        for entry, data in zip(entries, images):
            archive.writestr("stickers/" + entry["file"], data)
    return path


def test_large_pack_writes_catalog_in_batches(tmp_path):
    saves: list[int] = []
    library = _library(tmp_path / "lib", on_saved=lambda: saves.append(1))
    count = PACK_COMMIT_EVERY * 2 + 5
    pack = _pack(tmp_path / "big.zip", [_image(i) for i in range(count)])

    summary = library.import_pack(pack)

    assert summary == {"imported": count, "duplicates": 0, "rejected": 0, "failed": 0}
    # 旧实现每张写一次（count 次）；现在每 PACK_COMMIT_EVERY 张一次，收尾一次。
    assert len(saves) == math.ceil(count / PACK_COMMIT_EVERY)
    assert library._sha_index is None  # 索引只活在导入期间
    reloaded = _library(tmp_path / "lib")
    assert reloaded.count() == count


def test_group_registration_rides_on_the_final_commit(tmp_path):
    saves: list[int] = []
    library = _library(tmp_path / "lib", on_saved=lambda: saves.append(1))
    pack = _pack(tmp_path / "g.zip", [_image(i) for i in range(3)], group="开心", groups={"开心": "高兴时用"})

    summary = library.import_pack(pack)

    assert summary["imported"] == 3
    assert len(saves) == 1  # 条目与分类登记一次写完
    reloaded = _library(tmp_path / "lib")
    assert reloaded.group_descs().get("开心") == "高兴时用"


def test_duplicates_are_caught_inside_the_pack_and_against_the_library(tmp_path):
    library = _library(tmp_path / "lib")
    existing, error = library.add(data=_image(0), desc="已有", tags=[])
    assert error == "" and existing is not None
    pack = _pack(tmp_path / "d.zip", [_image(0), _image(1), _image(1), _image(2)])

    summary = library.import_pack(pack)

    assert summary == {"imported": 2, "duplicates": 2, "rejected": 0, "failed": 0}
    assert library.count() == 3


def test_failed_commit_rolls_back_entries_and_files(tmp_path):
    library = _library(tmp_path / "lib")
    library.save = lambda: LibraryResult.failure("library_io_error", "catalog_write_failed")  # type: ignore[method-assign]
    pack = _pack(tmp_path / "f.zip", [_image(i) for i in range(5)])

    summary = library.import_pack(pack)

    assert summary == {"imported": 0, "duplicates": 0, "rejected": 0, "failed": 5}
    assert library.count() == 0
    leftovers = list(library.stickers_dir.glob("*")) if library.stickers_dir.exists() else []
    assert leftovers == []


def test_failed_commit_keeps_earlier_committed_batches(tmp_path):
    library = _library(tmp_path / "lib")
    real_save = library.save
    calls = {"n": 0}

    def flaky_save():
        calls["n"] += 1
        return real_save() if calls["n"] == 1 else LibraryResult.failure("library_io_error", "catalog_write_failed")

    library.save = flaky_save  # type: ignore[method-assign]
    count = PACK_COMMIT_EVERY + 7
    summary = library.import_pack(_pack(tmp_path / "p.zip", [_image(i) for i in range(count)]))

    assert summary == {"imported": PACK_COMMIT_EVERY, "duplicates": 0, "rejected": 0, "failed": 7}
    assert library.count() == PACK_COMMIT_EVERY
    assert len(list(library.stickers_dir.glob("*"))) == PACK_COMMIT_EVERY


def test_upload_start_checks_free_space_for_zips(tmp_path, monkeypatch):
    library = _library(tmp_path / "lib")
    size = 10 * 1024 * 1024
    monkeypatch.setattr(library, "_free_bytes", lambda: int(size * UPLOAD_FREE_SPACE_FACTOR) - 1)
    sid, error = library.upload_start("big.zip", size=size)
    assert sid == "" and error == "upload_no_space"

    monkeypatch.setattr(library, "_free_bytes", lambda: None)  # 查不到余量：放行
    sid, error = library.upload_start("big.zip", size=size)
    assert error == "" and sid


def test_free_bytes_probes_an_existing_ancestor(tmp_path):
    library = Library(tmp_path / "not" / "yet" / "created")
    free = library._free_bytes()
    assert isinstance(free, int) and free > 0


def test_export_stores_images_without_recompressing(tmp_path):
    library = _library(tmp_path / "lib")
    for i in range(3):
        library.add(data=_image(i), desc=f"图{i}", tags=[])

    result, error = library.export_pack(now=1.0)

    assert error == ""
    with zipfile.ZipFile(result["file"]) as archive:
        kinds = {info.filename: info.compress_type for info in archive.infolist()}
    assert kinds["manifest.json"] == zipfile.ZIP_DEFLATED
    assert {kinds[name] for name in kinds if name.startswith("stickers/")} == {zipfile.ZIP_STORED}
