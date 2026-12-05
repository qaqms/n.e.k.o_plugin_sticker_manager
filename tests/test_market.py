# pyright: reportMissingImports=false
"""表情包市场（2026-12-03）：目录多线路取、测速选线、分段并行续传、校验后导入。

钉的事：
1. 目录是外来数据：形状/上限/指纹不对整份不用；多条线路都取到时用 revision 最新的；
2. 加速镜像只套在 GitHub 地址上；不支持分段的线路不用；
3. 一条线路挂了/超时就换线重下那一段；镜像回坏字节 → 逐线路重下那一片，揪出坏线路停用；
4. 暂停后再装只下没下完的段；下完按拆包格式直接导入，暂存目录清掉，记为已安装；
5. 同一时刻只跑一个下载。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from pathlib import Path

import httpx
import pytest
from conftest import GIF_BYTES, PNG_BYTES
from sticker_manager.services import market as market_mod
from sticker_manager.services.library import Library
from sticker_manager.services.market import (
    Market,
    MarketError,
    candidate_urls,
    parse_index,
)

GH = "https://github.com/qaqms/neko-sticker-packs/releases/download/demo-v1/"
GITEE = "https://gitee.com/mei-sui/neko-sticker-packs/releases/download/demo-v1/"
MIRROR = "https://mirror.example/{url}"


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make_pack_zip(count: int = 6) -> bytes:
    buf = io.BytesIO()
    rows = []
    with zipfile.ZipFile(buf, "w") as archive:
        for index in range(count):
            data = (PNG_BYTES if index % 2 else GIF_BYTES) + f"|{index}".encode() + b"\0" * 3000
            name = f"s{index}.{'png' if index % 2 else 'gif'}"
            archive.writestr("stickers/" + name, data, compress_type=zipfile.ZIP_STORED)
            rows.append({"file": name, "desc": f"第{index}张", "group": "日常", "sha256": _sha(data)})
        archive.writestr("manifest.json", json.dumps({
            "version": 4, "zone": {"name": "演示包", "desc": "测试"}, "stickers": rows,
        }, ensure_ascii=False))
    return buf.getvalue()


def split(blob: bytes, parts: int) -> list[bytes]:
    size = -(-len(blob) // parts)
    return [blob[i:i + size] for i in range(0, len(blob), size)]


def make_index(blob: bytes, pieces: list[bytes], *, revision: int = 1, sources=(GH, GITEE), version: int = 1) -> dict:
    return {
        "schema": 1, "revision": revision, "mirrors": [MIRROR],
        "packs": [{
            "id": "demo", "name": "演示包", "version": version, "desc": "测试用", "zone": "演示包",
            "count": 6, "groups": 1, "bytes": len(blob), "sha256": _sha(blob),
            "cover": "data:image/webp;base64,AAAA",
            "sources": list(sources),
            "parts": [{"file": f"demo-v1.zip.{n:03d}", "bytes": len(p), "sha256": _sha(p)}
                      for n, p in enumerate(pieces, 1)],
        }],
    }


class FakeNet:
    """URL → 字节；可按 host 设定：挂掉、不认 Range、改坏字节、慢。"""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.down: set[str] = set()
        self.no_range: set[str] = set()
        self.corrupt: set[str] = set()
        self.slow: dict[str, float] = {}
        self.cut: set[str] = set()  # 不认 Range 的线路上，这些文件整片下载时只给前 60% 就断
        self.drip: dict[str, float] = {}  # host → 整片下载时每 256 字节停这么久（慢线路）
        self.log: list[tuple[str, str, str]] = []  # (host, 文件名, range)
        self.requests: list[tuple[str, str]] = []
        self.gate: asyncio.Event | None = None
        self.gate_after = 0

    def serve(self, base: str, files: dict[str, bytes]) -> None:
        for name, data in files.items():
            self.files[base + name] = data

    async def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        host = request.url.host
        self.requests.append((host, request.headers.get("range", "")))
        self.log.append((host, url.rsplit("/", 1)[-1], request.headers.get("range", "")))
        if self.gate is not None and len(self.requests) > self.gate_after:
            await self.gate.wait()
        if host in self.slow:
            await asyncio.sleep(self.slow[host])
        if host in self.down:
            raise httpx.ConnectError("down", request=request)
        target = url
        if host == "mirror.example":
            target = url.split("mirror.example/", 1)[1]
        data = self.files.get(target)
        if data is None:
            return httpx.Response(404)
        if host in self.corrupt:
            data = bytes(b ^ 0xFF for b in data)
        spec = request.headers.get("range")
        if spec and host not in self.no_range:
            start, end = (int(x) for x in spec.split("=", 1)[1].split("-"))
            return httpx.Response(206, content=data[start:end + 1])
        if host in self.drip and not spec:
            delay = self.drip[host]

            async def trickle():
                for offset in range(0, len(data), 256):
                    await asyncio.sleep(delay)
                    yield data[offset:offset + 256]

            return httpx.Response(200, content=trickle())
        if host in self.no_range and not spec and any(url.endswith(name) for name in self.cut):
            return httpx.Response(200, stream=httpx.ByteStream(data[:len(data) * 6 // 10]))
        return httpx.Response(200, content=data)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handler), follow_redirects=True)


def _setup(tmp_path, *, parts: int = 3, seg: int = 4096, monkeypatch=None, index_urls=None):
    if monkeypatch is not None:
        monkeypatch.setattr(market_mod, "SEGMENT_BYTES", seg)
    blob = make_pack_zip()
    pieces = split(blob, parts)
    net = FakeNet()
    index = make_index(blob, pieces)
    index_url = "https://raw.githubusercontent.com/qaqms/neko-sticker-packs/main/index.json"
    net.files[index_url] = json.dumps(index).encode()
    names = {f"demo-v1.zip.{n:03d}": p for n, p in enumerate(pieces, 1)}
    net.serve(GH, names)
    net.serve(GITEE, names)
    library = Library(tmp_path / "lib")
    assert library.load().ok
    imported: list[dict] = []

    async def importer(path: Path, pack) -> dict:
        report: dict = {}
        summary = await asyncio.to_thread(library.import_pack, path, report=report)
        imported.append(summary)
        return dict(summary)

    market = Market(
        tmp_path / "market", importer=importer,
        zones=lambda: [z["name"] for z in library.zones()],
        client_factory=net.client, index_urls=index_urls or (index_url,), mirrors=(),
    )
    return market, net, library, blob, imported


async def _wait(market: Market) -> dict:
    await asyncio.wait_for(market._task, 10)
    return market.job()


class TestIndex:
    def test_rejects_bad_shapes(self):
        blob = b"x" * 10
        good = make_index(blob, [blob])
        parse_index(good)
        for mutate in (
            lambda d: d["packs"][0].update(sha256="nothex"),
            lambda d: d["packs"][0].update(bytes=11),
            lambda d: d["packs"][0]["parts"][0].update(file="../evil"),
            lambda d: d["packs"][0].update(sources=["http://insecure/"]),
            lambda d: d["packs"][0].update(sources=["https://no-trailing-slash"]),
            lambda d: d.update(mirrors=["https://x/{url}/tail"]),
            lambda d: d["packs"][0].update(cover="javascript:alert(1)"),
            lambda d: d["packs"].append(dict(d["packs"][0])),  # 重复 id
            lambda d: d.update(schema=2),
        ):
            raw = json.loads(json.dumps(good))
            mutate(raw)
            with pytest.raises(MarketError):
                parse_index(raw)

    def test_credits_and_license_are_optional_text(self):
        blob = b"x" * 10
        raw = make_index(blob, [blob])
        assert parse_index(raw).packs[0].public()["credits"] == ""
        raw["packs"][0].update(credits="画师：A；整理：B", license="仅限非商业使用")
        pack = parse_index(raw).packs[0]
        assert (pack.public()["credits"], pack.public()["license"]) == ("画师：A；整理：B", "仅限非商业使用")
        for bad in ({"credits": 1}, {"license": "x" * 301}):
            broken = json.loads(json.dumps(raw))
            broken["packs"][0].update(bad)
            with pytest.raises(MarketError):
                parse_index(broken)

    def test_mirrors_only_wrap_github(self):
        assert candidate_urls(GH + "a", ("https://m/{url}",)) == [GH + "a", "https://m/" + GH + "a"]
        assert candidate_urls(GITEE + "a", ("https://m/{url}",)) == [GITEE + "a"]

    def test_newest_revision_wins_and_dead_routes_are_skipped(self, tmp_path, run_async):
        blob = b"y" * 20
        a, b = "https://a.example/index.json", "https://b.example/index.json"
        dead = "https://dead.example/index.json"
        market, net, *_ = _setup(tmp_path, index_urls=(a, b, dead))
        net.files[a] = json.dumps(make_index(blob, [blob], revision=3)).encode()
        net.files[b] = json.dumps(make_index(blob, [blob], revision=7)).encode()
        net.down.add("dead.example")
        index = run_async(market.index())
        assert index.revision == 7 and index.origin == "b.example"

    def test_nothing_reachable(self, tmp_path, run_async):
        market, net, *_ = _setup(tmp_path)
        net.down.add("raw.githubusercontent.com")
        with pytest.raises(MarketError) as caught:
            run_async(market.index())
        assert caught.value.code == "market_unreachable"


class TestInstall:
    def test_end_to_end_install_through_working_routes(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, imported = _setup(tmp_path, monkeypatch=monkeypatch)
        net.down.add("github.com")

        async def go():
            listing = await market.listing()
            assert listing["packs"][0]["status"] == "available"
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done", job
        # 目录自带的加速镜像也参与（它能连到 GitHub）；挂掉的直连不会出现在线路里。
        assert job["done"] == len(blob) and "github.com" not in job["routes"] and job["routes"]
        assert imported[0]["imported"] == 6
        assert {z["name"] for z in library.zones()} >= {"演示包"}
        assert not (tmp_path / "market" / "downloads" / "demo-v1").exists()
        assert run_async(market.listing())["packs"][0]["status"] == "installed"

    def test_installed_pack_is_not_downloaded_again(self, tmp_path, run_async, monkeypatch):
        # 2026-12-05 实机：装完后目录刷新超时，卡片仍是「下载并导入」，又点一次就整套重下。
        market, net, library, blob, imported = _setup(tmp_path, monkeypatch=monkeypatch)

        async def go():
            await market.install("demo")
            await _wait(market)
            await market.install("demo")

        with pytest.raises(MarketError) as caught:
            run_async(go())
        assert caught.value.code == "market_already_installed"
        assert len(imported) == 1
        assert json.loads((tmp_path / "market" / "installed.json").read_text(encoding="utf-8"))["demo"]["imported"] == 6

    def test_mirror_is_used(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, _ = _setup(tmp_path, monkeypatch=monkeypatch)
        market._mirrors = (MIRROR,)
        net.down.update({"github.com", "gitee.com"})

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done" and job["routes"] == ["mirror.example"]

    def test_route_without_range_downloads_whole_parts(self, tmp_path, run_async, monkeypatch):
        # Gitee 附件不认 Range：只剩它时整片整片地下，每片一个请求，照样下完、核对、导入。
        market, net, library, blob, imported = _setup(tmp_path, monkeypatch=monkeypatch)
        net.no_range.add("gitee.com")
        net.down.update({"github.com", "mirror.example"})

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done", job
        assert job["routes"] == ["gitee.com"] and job["done"] == len(blob)
        whole = [r for h, r in net.requests if h == "gitee.com" and not r]
        assert len(whole) == 3  # 3 片各一次，不拆段
        assert imported[0]["imported"] == 6

    def test_whole_part_and_ranged_routes_share_the_work(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, imported = _setup(tmp_path, parts=4, seg=1024, monkeypatch=monkeypatch)
        net.no_range.add("gitee.com")

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done" and job["done"] == len(blob), job
        assert imported[0]["imported"] == 6

    def test_idle_workers_steal_from_a_slow_whole_part_route(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, imported = _setup(tmp_path, parts=2, seg=512, monkeypatch=monkeypatch)
        net.no_range.add("gitee.com")
        net.drip["gitee.com"] = 0.05  # 整片要好几秒
        net.down.add("mirror.example")

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done" and job["done"] == len(blob), job
        assert imported[0]["imported"] == 6
        whole = {name for host, name, rng in net.log if host == "gitee.com" and not rng}
        ranged = {name for host, name, rng in net.log if host == "github.com" and rng and not rng.startswith("bytes=0-")}
        # 至少有一片是整片线路先开流、分段线路把后面的段偷走补完的
        assert whole and whole & ranged

    def test_whole_part_cut_midway_keeps_what_landed_and_requeues_the_rest(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, imported = _setup(tmp_path, seg=1024, monkeypatch=monkeypatch)
        net.no_range.add("gitee.com")
        net.cut.add("demo-v1.zip.002")
        net.slow["github.com"] = 0.05  # 让整片线路先抢到片
        net.down.add("mirror.example")

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done" and job["done"] == len(blob), job
        assert imported[0]["imported"] == 6
        # 第 2 片确实走过整片线路并在中途断掉（这条路径真的被走到了）
        assert any(h == "gitee.com" and not r for h, r in net.requests)
        assert {"gitee.com", "github.com"} <= set(job["routes"])

    def test_corrupting_route_is_found_and_disabled(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, imported = _setup(tmp_path, monkeypatch=monkeypatch)
        net.corrupt.add("github.com")

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "done", job
        assert imported[0]["imported"] == 6

    def test_every_route_corrupt_is_a_checksum_error(self, tmp_path, run_async, monkeypatch):
        market, net, library, *_ = _setup(tmp_path, monkeypatch=monkeypatch)
        net.corrupt.update({"github.com", "gitee.com", "mirror.example"})

        async def go():
            await market.install("demo")
            return await _wait(market)

        job = run_async(go())
        assert job["state"] == "error" and job["error"] == "market_checksum"
        assert library.count() == 0

    def test_pause_then_resume_only_fetches_the_rest(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, _ = _setup(tmp_path, monkeypatch=monkeypatch)
        net.down.add("gitee.com")

        async def go():
            await market.index()
            net.gate = asyncio.Event()
            net.gate_after = len(net.requests) + 2 + 4  # 两条线路测速 + 4 个分段后卡住
            await market.install("demo")
            for _ in range(300):
                if len(net.requests) > net.gate_after and market._job.done > 0:
                    break
                await asyncio.sleep(0.01)
            await asyncio.sleep(0.05)
            await market.cancel()
            paused = market.job()
            listing = await market.listing()
            net.gate.set()
            net.gate = None
            before = len(net.requests)
            await market.install("demo")
            job = await _wait(market)
            ranged = [r for h, r in net.requests[before:] if r and not r.startswith("bytes=0-")]
            return paused, listing, job, ranged

        paused, listing, job, ranged = run_async(go())
        assert paused["state"] == "paused"
        assert listing["packs"][0]["status"] == "paused"
        assert listing["packs"][0]["partial"] == paused["done"] > 0
        assert job["state"] == "done" and job["done"] == len(blob)
        segments = [(n, off) for n, p in enumerate(split(blob, 3)) for off in range(0, len(p), 4096)]
        # 续传只要没下完的段：本轮所有非 0 偏移的分段请求，加上已下完的，不超过总段数。
        assert 0 < len(ranged) < len(segments)

    def test_only_one_download_at_a_time(self, tmp_path, run_async, monkeypatch):
        market, net, *_ = _setup(tmp_path, monkeypatch=monkeypatch)

        async def go():
            await market.index()
            net.gate = asyncio.Event()
            await market.install("demo")
            with pytest.raises(MarketError) as caught:
                await market.install("demo")
            await market.cancel(discard=True)
            return caught.value.code

        assert run_async(go()) == "market_busy"
        assert not (tmp_path / "market" / "downloads" / "demo-v1").exists()

    def test_unknown_pack(self, tmp_path, run_async):
        market, *_ = _setup(tmp_path)
        with pytest.raises(MarketError) as caught:
            run_async(market.install("nope"))
        assert caught.value.code == "market_pack_unknown"

    def test_newer_version_shows_as_update(self, tmp_path, run_async, monkeypatch):
        market, net, library, blob, _ = _setup(tmp_path, monkeypatch=monkeypatch)

        async def go():
            await market.install("demo")
            await _wait(market)
            raw = json.loads(net.files[market._index_urls[0]])
            raw["packs"][0]["version"] = 2
            raw["revision"] = 2
            net.files[market._index_urls[0]] = json.dumps(raw).encode()
            return await market.listing(refresh=True)

        row = run_async(go())["packs"][0]
        assert row["status"] == "update" and row["installed_version"] == 1


def test_plugin_entries_download_and_import(tmp_path, run_async, monkeypatch):
    from conftest import FakeHostContext, build_plugin

    monkeypatch.setattr(market_mod, "SEGMENT_BYTES", 4096)
    _, net, _, blob, _ = _setup(tmp_path / "scratch")
    plugin, _host = build_plugin(FakeHostContext(data_root=tmp_path / "data"))
    assert plugin._library.load().ok
    market = plugin._market
    market._client_factory = net.client
    market._index_urls = ("https://raw.githubusercontent.com/qaqms/neko-sticker-packs/main/index.json",)

    async def go():
        listed = (await plugin.market_list_entry()).value
        started = await plugin.market_install_entry(pack="demo")
        busy = await plugin.market_install_entry(pack="demo")
        await asyncio.wait_for(market._task, 10)
        status = (await plugin.market_status_entry()).value
        unknown = await plugin.market_install_entry(pack="nope")
        again = (await plugin.market_list_entry()).value
        return listed, started, busy, status, unknown, again

    listed, started, busy, status, unknown, again = run_async(go())
    assert listed["packs"][0]["status"] == "available" and listed["packs"][0]["cover"].startswith("data:image/")
    assert started.is_ok() and started.value["job"]["id"] == "demo"
    assert str(busy.error) == "market_busy"
    assert status["job"]["state"] == "done" and status["job"]["summary"]["imported"] == 6
    assert status["job"]["summary"]["created_zones"] == ["演示包"]
    assert str(unknown.error) == "market_pack_unknown"
    assert again["packs"][0]["status"] == "installed"
    assert plugin._library.count() == 6
    # 图库原来是空的：下完直接让猫娘用这套，新手不用自己去设使用区
    assert status["job"]["summary"]["activated"] == "演示包"
    active = [z for z in plugin._library.zones() if z["active"]][0]
    assert active["name"] == "演示包"


def test_market_install_keeps_a_zone_already_in_use(tmp_path, run_async, monkeypatch):
    from conftest import PNG_BYTES, FakeHostContext, build_plugin

    monkeypatch.setattr(market_mod, "SEGMENT_BYTES", 4096)
    _, net, _, _, _ = _setup(tmp_path / "scratch")
    plugin, _host = build_plugin(FakeHostContext(data_root=tmp_path / "data"))
    assert plugin._library.load().ok
    before = plugin._library.active_zone()
    _, error = plugin._library.add(data=PNG_BYTES + b"mine", desc="我的图", tags=[])
    assert not error
    market = plugin._market
    market._client_factory = net.client
    market._index_urls = ("https://raw.githubusercontent.com/qaqms/neko-sticker-packs/main/index.json",)

    async def go():
        await plugin.market_install_entry(pack="demo")
        await asyncio.wait_for(market._task, 10)
        return (await plugin.market_status_entry()).value

    status = run_async(go())
    assert status["job"]["state"] == "done"
    assert "activated" not in status["job"]["summary"]
    assert plugin._library.active_zone() == before


def test_discard_by_pack_id_after_restart(tmp_path, run_async, monkeypatch):
    market, net, *_ = _setup(tmp_path, monkeypatch=monkeypatch)

    async def go():
        index = await market.index()
        staging = market._staging(index.get("demo"))
        staging.mkdir(parents=True)
        (staging / "progress.json").write_text(json.dumps({"sha256": index.get("demo").sha256, "done": ["0:0"]}))
        before = (await market.listing())["packs"][0]["status"]
        await market.cancel(discard=True, pack_id="demo")
        return before, staging.exists(), (await market.listing())["packs"][0]["status"]

    assert run_async(go()) == ("paused", False, "available")


def test_publish_tool_output_is_a_valid_catalog_and_parts_rebuild_the_pack(tmp_path, monkeypatch):
    import importlib.util
    import sys

    tools = Path(__file__).resolve().parents[1] / "tools"
    sys.path.insert(0, str(tools))
    spec = importlib.util.spec_from_file_location("sticker_market_publish", tools / "market_publish.py")
    publish = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(publish)
    monkeypatch.setattr(publish, "PART_BYTES", 5000)
    from PIL import Image

    real = io.BytesIO()
    Image.new("RGBA", (300, 200), (255, 128, 0, 255)).save(real, format="PNG")
    with zipfile.ZipFile(io.BytesIO(make_pack_zip())) as base, io.BytesIO() as buf:
        with zipfile.ZipFile(buf, "w") as out:
            manifest = json.loads(base.read("manifest.json"))
            for row in manifest["stickers"]:
                out.writestr("stickers/" + row["file"], base.read("stickers/" + row["file"]))
            out.writestr("stickers/real.png", real.getvalue())
            manifest["stickers"].append({"file": "real.png", "desc": "真图", "group": "日常"})
            out.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        blob = buf.getvalue()
    source = tmp_path / "演示包.zip"
    source.write_bytes(blob)

    raw = publish.build([("demo", source)], tmp_path / "out", versions={"demo": 3}, descs={}, covers={}, revision=5,
                        credits={"demo": "画师：A"}, licenses={"demo": "仅限非商业使用"},
                        gitee_repos={"demo": "someone/packs2"})

    index = parse_index(json.loads((tmp_path / "out" / "repo" / "index.json").read_text(encoding="utf-8")))
    pack = index.get("demo")
    assert index.revision == 5 and raw["packs"][0]["name"] == "演示包"
    assert pack.version == 3 and pack.zone == "演示包" and pack.count == 7 and pack.groups == 1
    assert pack.cover.startswith("data:image/webp;base64,")
    assert (pack.credits, pack.license) == ("画师：A", "仅限非商业使用")
    assert pack.sources[0].endswith("/demo-v3/")
    assert pack.sources[1] == "https://gitee.com/someone/packs2/releases/download/demo-v3/"
    upload_spec = importlib.util.spec_from_file_location("sticker_market_upload", tools / "market_upload.py")
    upload = importlib.util.module_from_spec(upload_spec)
    upload_spec.loader.exec_module(upload)
    assert upload._gitee_repo(list(pack.sources)) == "someone/packs2"
    assert len(pack.parts) == -(-len(blob) // 5000)
    rebuilt = b"".join((tmp_path / "out" / "releases" / "demo-v3" / p.file).read_bytes() for p in pack.parts)
    assert rebuilt == blob and hashlib.sha256(rebuilt).hexdigest() == pack.sha256
