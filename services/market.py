"""表情包市场（2026-12-03）：从公开目录浏览套图包，一键下载、校验、导入。

托管：目录 `index.json` 和包的分片放在单独的仓库（qaqms/neko-sticker-packs）——分片挂在 GitHub Release，
也可以同时挂 Gitee 等国内源；源只是目录里多登记几个地址，插件不认死任何一家。

线路自动选（不猜“在国内还是国外”，谁快用谁）：
1. 目录：直连 GitHub、jsDelivr、Gitee、公共 GitHub 加速镜像一起去取，取到的里面选 `revision` 最新的；
2. 下载前测速：每条候选线路先要一小段（256KiB），量出速度，连不上/不支持分段的剔掉；
3. 分段并行：包按 4MiB 分段，同时从最快的几条线路拉（速度 ÷ 在途数 打分，快的多拉），
   一条线失败或超时就换线重下这一段；同一条线连错 3 次就停用；
4. 校验：每个分片下完按目录里的 sha256 校验，整包再校验一次；对不上的分片重下一遍，第二次还错就报错。
   镜像是第三方的，返回什么都进不了图库——只有指纹对得上的字节才会被导入；
5. 断点续传：下完的分段记在 progress.json，暂停/重启后接着下；
6. 分片在本地按 bundled_pack 的拆包格式落盘（`pack.zip.partNNN` + `pack.zip.parts.json`），
   直接交给 Library.import_pack，不再拼一份完整 zip（省一倍磁盘）。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import shutil
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

REPO = "qaqms/neko-sticker-packs"
GITEE_REPO = "mei-sui/neko-sticker-packs"  # 国内源：同一批文件的 Gitee 镜像仓库
INDEX_URLS = (
    f"https://raw.githubusercontent.com/{REPO}/main/index.json",
    f"https://cdn.jsdelivr.net/gh/{REPO}@main/index.json",
    f"https://fastly.jsdelivr.net/gh/{REPO}@main/index.json",
    f"https://gitee.com/{GITEE_REPO}/raw/main/index.json",
)
# 公共 GitHub 加速（前缀式：把整条 GitHub 地址接在后面）。第三方、时好时坏，所以目录里也能带一份新的名单。
DEFAULT_MIRRORS = (
    "https://ghfast.top/{url}",
    "https://gh-proxy.com/{url}",
    "https://ghproxy.net/{url}",
)
GITHUB_HOSTS = frozenset({"github.com", "raw.githubusercontent.com", "objects.githubusercontent.com"})

INDEX_MAX_BYTES = 2 * 1024 * 1024
INDEX_TTL_SEC = 600.0
INDEX_TIMEOUT_SEC = 10.0
INDEX_GRACE_SEC = 1.5  # 第一份目录到手后，再等别的线路这么久，挑 revision 最新的
PROBE_BYTES = 256 * 1024
PROBE_TIMEOUT_SEC = 10.0
PROBE_GRACE_SEC = 2.5  # 第一条线路测完后，再等其余线路这么久
SEGMENT_BYTES = 4 * 1024 * 1024
CONCURRENCY = 4
MIN_SEGMENT_SPEED = 48 * 1024  # 一段 4MiB 按这个速度算出的时限内没下完就换线
SEGMENT_ATTEMPTS = 6
SOURCE_STRIKES = 3
PART_MAX_BYTES = 64 * 1024 * 1024  # 与 bundled_pack.MAX_PART_BYTES 一致
PACK_MAX_BYTES = 1024 * 1024 * 1024
FREE_SPACE_FACTOR = 2.5  # 分片 + 导入时解出的图片

_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,40}")
_FILE = re.compile(r"[A-Za-z0-9._-]{1,100}")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_COVER = re.compile(r"data:image/(?:webp|jpeg|png);base64,[A-Za-z0-9+/=]+")


class _StreamDone(Exception):
    """整片流下载时，要的段已经全落盘（或被分段线路偷走）：提前收手。"""


class MarketError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


# ----------------------------------------------------------------------------
# 目录
# ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Part:
    file: str
    bytes: int
    sha256: str


@dataclass(frozen=True)
class PackInfo:
    id: str
    name: str
    version: int
    desc: str
    zone: str
    count: int
    groups: int
    bytes: int
    sha256: str
    cover: str
    sources: tuple[str, ...]
    parts: tuple[Part, ...]
    # 第三方素材的署名与许可（卡片上照登）：转载别人的图要原样带上作者和授权条件。
    credits: str = ""
    license: str = ""

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id, "name": self.name, "version": self.version, "desc": self.desc, "zone": self.zone,
            "count": self.count, "groups": self.groups, "bytes": self.bytes, "cover": self.cover,
            "credits": self.credits, "license": self.license,
        }


@dataclass(frozen=True)
class Index:
    revision: int
    packs: tuple[PackInfo, ...]
    mirrors: tuple[str, ...]
    origin: str = ""

    def get(self, pack_id: str) -> PackInfo | None:
        return next((pack for pack in self.packs if pack.id == pack_id), None)


def _int(value: Any, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise MarketError("market_index_invalid")
    return value


def _text(value: Any, limit: int, *, required: bool = True) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise MarketError("market_index_invalid")
    return value.strip()


def _https(value: Any) -> str:
    text = _text(value, 300)
    parsed = urlsplit(text)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise MarketError("market_index_invalid")
    return text


def parse_index(raw: Any) -> Index:
    """目录是外来数据：每个字段都按形状和上限校验，不合格整份不用（宁可换一条线路取）。"""
    if not isinstance(raw, dict) or raw.get("schema") != 1 or not isinstance(raw.get("packs"), list):
        raise MarketError("market_index_invalid")
    if len(raw["packs"]) > 64:
        raise MarketError("market_index_invalid")
    mirrors = raw.get("mirrors", [])
    if not isinstance(mirrors, list) or len(mirrors) > 8:
        raise MarketError("market_index_invalid")
    clean_mirrors = []
    for mirror in mirrors:
        text = _https(mirror)
        if text.count("{url}") != 1 or not text.endswith("{url}"):
            raise MarketError("market_index_invalid")
        clean_mirrors.append(text)
    packs: list[PackInfo] = []
    for row in raw["packs"]:
        if not isinstance(row, dict):
            raise MarketError("market_index_invalid")
        pack_id = _text(row.get("id"), 41)
        if not _ID.fullmatch(pack_id) or any(p.id == pack_id for p in packs):
            raise MarketError("market_index_invalid")
        sources = row.get("sources")
        if not isinstance(sources, list) or not 1 <= len(sources) <= 8:
            raise MarketError("market_index_invalid")
        bases = tuple(_https(base) for base in sources)
        if not all(base.endswith("/") for base in bases):
            raise MarketError("market_index_invalid")
        parts_raw = row.get("parts")
        if not isinstance(parts_raw, list) or not 1 <= len(parts_raw) <= 64:
            raise MarketError("market_index_invalid")
        parts = []
        for part in parts_raw:
            if not isinstance(part, dict):
                raise MarketError("market_index_invalid")
            name = _text(part.get("file"), 100)
            digest = _text(part.get("sha256"), 64)
            if not _FILE.fullmatch(name) or name in {".", ".."} or not _DIGEST.fullmatch(digest):
                raise MarketError("market_index_invalid")
            parts.append(Part(name, _int(part.get("bytes"), 1, PART_MAX_BYTES), digest))
        total = _int(row.get("bytes"), 1, PACK_MAX_BYTES)
        digest = _text(row.get("sha256"), 64)
        if sum(p.bytes for p in parts) != total or not _DIGEST.fullmatch(digest):
            raise MarketError("market_index_invalid")
        cover = row.get("cover") or ""
        if cover and (not isinstance(cover, str) or len(cover) > 300_000 or not _COVER.fullmatch(cover)):
            raise MarketError("market_index_invalid")
        packs.append(PackInfo(
            id=pack_id,
            name=_text(row.get("name"), 40),
            version=_int(row.get("version"), 1, 1_000_000),
            desc=_text(row.get("desc"), 500, required=False),
            zone=_text(row.get("zone"), 40, required=False),
            count=_int(row.get("count", 0), 0, 100_000),
            groups=_int(row.get("groups", 0), 0, 10_000),
            bytes=total, sha256=digest, cover=cover, sources=bases, parts=tuple(parts),
            credits=_text(row.get("credits"), 300, required=False),
            license=_text(row.get("license"), 300, required=False),
        ))
    revision = raw.get("revision", 0)
    return Index(
        revision=revision if type(revision) is int and revision >= 0 else 0,
        packs=tuple(packs),
        mirrors=tuple(clean_mirrors),
    )


def candidate_urls(url: str, mirrors: tuple[str, ...]) -> list[str]:
    """一条地址 → 直连 + （GitHub 地址才有的）各加速镜像。"""
    out = [url]
    if (urlsplit(url).hostname or "") in GITHUB_HOSTS:
        out.extend(template.replace("{url}", url) for template in mirrors)
    return list(dict.fromkeys(out))


def route_label(url: str) -> str:
    return urlsplit(url).hostname or url


# ----------------------------------------------------------------------------
# 下载任务
# ----------------------------------------------------------------------------


@dataclass
class Source:
    base: str
    label: str
    speed: float = 0.0  # bytes/s，指数平滑
    inflight: int = 0
    strikes: int = 0
    # False：这条线路不认 Range（Gitee 附件就是），只能整片下——不拆段并行，按片整条流下来边下边落盘。
    ranged: bool = True

    @property
    def alive(self) -> bool:
        return self.strikes < SOURCE_STRIKES

    def record(self, size: int, seconds: float) -> None:
        sample = size / max(seconds, 1e-3)
        self.speed = sample if self.speed <= 0 else self.speed * 0.6 + sample * 0.4
        self.strikes = 0


@dataclass
class Job:
    pack: PackInfo
    state: str = "probing"  # probing / downloading / verifying / importing / done / error / paused
    done: int = 0
    error: str = ""
    routes: list[str] = field(default_factory=list)
    summary: dict[str, Any] = field(default_factory=dict)
    started: float = field(default_factory=time.monotonic)
    _window: deque = field(default_factory=lambda: deque(maxlen=64))

    def tick(self, now: float | None = None) -> None:
        self._window.append((time.monotonic() if now is None else now, self.done))

    def speed(self) -> float:
        if len(self._window) < 2:
            return 0.0
        (t0, d0), (t1, d1) = self._window[0], self._window[-1]
        while len(self._window) > 2 and t1 - self._window[0][0] > 4.0:
            self._window.popleft()
            t0, d0 = self._window[0]
        return (d1 - d0) / (t1 - t0) if t1 > t0 else 0.0

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.pack.id, "name": self.pack.name, "version": self.pack.version,
            "state": self.state, "done": self.done, "total": self.pack.bytes,
            "speed": round(self.speed()), "routes": list(self.routes), "error": self.error,
            "summary": dict(self.summary),
        }


Importer = Callable[[Path, PackInfo], Awaitable[dict[str, Any]]]
ClientFactory = Callable[[], httpx.AsyncClient]


def _default_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        follow_redirects=True,
        timeout=httpx.Timeout(15.0, connect=8.0),
        headers={"User-Agent": "neko-sticker-manager-market"},
        limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
    )


class Market:
    def __init__(
        self,
        root: Path,
        *,
        importer: Importer,
        zones: Callable[[], list[str]],
        client_factory: ClientFactory = _default_client,
        index_urls: tuple[str, ...] = INDEX_URLS,
        mirrors: tuple[str, ...] = DEFAULT_MIRRORS,
        logger: Any = None,
    ):
        self._root = Path(root)
        self._importer = importer
        self._zones = zones
        self._client_factory = client_factory
        self._index_urls = index_urls
        self._mirrors = mirrors
        self._logger = logger
        self._index: Index | None = None
        self._index_at = 0.0
        self._index_lock = asyncio.Lock()
        self._job: Job | None = None
        self._task: asyncio.Task | None = None

    # -- 状态 ---------------------------------------------------------------

    def _log(self, message: str) -> None:
        if self._logger is not None:
            try:
                self._logger.info("market: " + message)
            except Exception:
                pass

    @property
    def installed_path(self) -> Path:
        return self._root / "installed.json"

    def installed(self) -> dict[str, dict[str, Any]]:
        try:
            data = json.loads(self.installed_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return {k: v for k, v in data.items() if isinstance(v, dict)} if isinstance(data, dict) else {}

    def _mark_installed(self, pack: PackInfo, summary: dict[str, Any]) -> None:
        data = self.installed()
        data[pack.id] = {
            "version": pack.version, "sha256": pack.sha256, "zone": pack.zone, "at": time.time(),
            "imported": int(summary.get("imported", 0)), "duplicates": int(summary.get("duplicates", 0)),
        }
        self._root.mkdir(parents=True, exist_ok=True)
        tmp = self.installed_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.installed_path)

    def _staging(self, pack: PackInfo) -> Path:
        return self._root / "downloads" / f"{pack.id}-v{pack.version}"

    def _partial_done(self, pack: PackInfo) -> int:
        try:
            progress = json.loads((self._staging(pack) / "progress.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return 0
        if not isinstance(progress, dict) or progress.get("sha256") != pack.sha256:
            return 0
        sizes = {f"{i}:{offset}": min(SEGMENT_BYTES, part.bytes - offset)
                 for i, part in enumerate(pack.parts) for offset in range(0, part.bytes, SEGMENT_BYTES)}
        return sum(sizes.get(key, 0) for key in progress.get("done", []) if isinstance(key, str))

    def status_of(self, pack: PackInfo) -> dict[str, Any]:
        row = pack.public()
        record = self.installed().get(pack.id)
        zone_alive = not pack.zone or pack.zone in set(self._zones())
        if self._job is not None and self._job.pack.id == pack.id and self._job.state not in {"done", "error", "paused"}:
            row["status"] = "running"
        elif record and zone_alive and int(record.get("version", 0)) >= pack.version:
            row["status"] = "installed"
        elif record and zone_alive:
            row["status"] = "update"
            row["installed_version"] = int(record.get("version", 0))
        else:
            partial = self._partial_done(pack)
            row["status"] = "paused" if partial else "available"
            if partial:
                row["partial"] = partial
        return row

    def job(self) -> dict[str, Any] | None:
        if self._job is None:
            return None
        self._job.tick()
        return self._job.snapshot()

    # -- 目录 ---------------------------------------------------------------

    async def index(self, *, refresh: bool = False) -> Index:
        async with self._index_lock:
            if self._index is not None and not refresh and time.monotonic() - self._index_at < INDEX_TTL_SEC:
                return self._index
            self._index = await self._fetch_index()
            self._index_at = time.monotonic()
            return self._index

    async def _fetch_index(self) -> Index:
        urls: list[str] = []
        for url in self._index_urls:
            urls.extend(candidate_urls(url, self._mirrors))
        found: list[Index] = []

        async def fetch(client: httpx.AsyncClient, url: str) -> None:
            async with client.stream("GET", url, timeout=INDEX_TIMEOUT_SEC) as response:
                if response.status_code != 200:
                    return
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > INDEX_MAX_BYTES:
                        return
            parsed = parse_index(json.loads(bytes(body).decode("utf-8")))
            found.append(Index(parsed.revision, parsed.packs, parsed.mirrors, origin=route_label(url)))

        async with self._client_factory() as client:
            tasks = [asyncio.create_task(fetch(client, url)) for url in urls]
            try:
                deadline = time.monotonic() + INDEX_TIMEOUT_SEC
                pending = set(tasks)
                grace_end: float | None = None
                while pending:
                    end = deadline if grace_end is None else min(deadline, grace_end)
                    timeout = end - time.monotonic()
                    if timeout <= 0:
                        break
                    done, pending = await asyncio.wait(pending, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.exception()  # 失败的线路静默略过
                    if found and grace_end is None:
                        grace_end = time.monotonic() + INDEX_GRACE_SEC
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        if not found:
            raise MarketError("market_unreachable")
        best = max(found, key=lambda item: item.revision)
        mirrors = tuple(dict.fromkeys(best.mirrors + self._mirrors))
        self._log(f"index revision={best.revision} packs={len(best.packs)} via={best.origin}")
        return Index(best.revision, best.packs, mirrors, best.origin)

    async def listing(self, *, refresh: bool = False) -> dict[str, Any]:
        index = await self.index(refresh=refresh)
        return {
            "packs": [self.status_of(pack) for pack in index.packs],
            "revision": index.revision, "via": index.origin, "job": self.job(),
        }

    # -- 安装 ---------------------------------------------------------------

    async def install(self, pack_id: str) -> dict[str, Any]:
        if self._task is not None and not self._task.done():
            raise MarketError("market_busy")
        index = await self.index()
        pack = index.get(pack_id) if isinstance(pack_id, str) else None
        if pack is None:
            raise MarketError("market_pack_unknown")
        # 已装好的同版本包不再下一遍（2026-12-05 实机：装完后面板刷新目录超时，卡片还显示
        # 「下载并导入」，又被点了一次，把 165 张整套重下、全按重复跳过，记录也被改成 imported=0）。
        if self.status_of(pack)["status"] == "installed":
            raise MarketError("market_already_installed")
        staging = self._staging(pack)
        try:
            self._root.mkdir(parents=True, exist_ok=True)
            free = shutil.disk_usage(self._root).free
        except OSError:
            free = None
        if free is not None and free < pack.bytes * FREE_SPACE_FACTOR - self._partial_done(pack):
            raise MarketError("upload_no_space")
        self._job = Job(pack=pack)
        self._job.tick()
        self._task = asyncio.create_task(self._run(self._job, index, staging))
        return self._job.snapshot()

    async def cancel(self, *, discard: bool = False, pack_id: str = "") -> bool:
        """停下当前下载（已下的保留，下次接着下）；discard 连已下的一起删。
        pack_id：重启后没有在跑的任务，也能按目录里的包删掉上次留下的半截。"""
        task, job = self._task, self._job
        stopped = False
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            stopped = True
        if job is not None and job.state not in {"done", "error"}:
            job.state = "paused"
        if discard:
            packs = [job.pack] if job is not None else []
            if pack_id and self._index is not None and (found := self._index.get(pack_id)) is not None:
                packs.append(found)
            for pack in packs:
                await asyncio.to_thread(shutil.rmtree, self._staging(pack), True)
            if job is not None and job.state == "paused":
                self._job = None
        return stopped

    async def close(self) -> None:
        await self.cancel()

    async def _run(self, job: Job, index: Index, staging: Path) -> None:
        try:
            async with self._client_factory() as client:
                await self._download(client, job, index, staging)
            job.state = "importing"
            summary = await self._importer(staging / "pack.zip", job.pack)
            job.summary = summary
            await asyncio.to_thread(self._mark_installed, job.pack, summary)
            await asyncio.to_thread(shutil.rmtree, staging, True)
            job.state = "done"
            self._log(f"installed {job.pack.id} v{job.pack.version}: {summary}")
        except asyncio.CancelledError:
            job.state = "paused"
            raise
        except MarketError as error:
            job.state, job.error = "error", error.code
            self._log(f"install {job.pack.id} failed: {error.code}")
        except Exception as error:  # noqa: BLE001 - 落成可读的错误码，详情进日志
            job.state, job.error = "error", "market_download_failed"
            self._log(f"install {job.pack.id} failed: {type(error).__name__}: {error}")

    # -- 下载 ---------------------------------------------------------------

    async def _probe(self, client: httpx.AsyncClient, base: str, first: Part) -> Source | None:
        url = base + first.file
        size = min(PROBE_BYTES, first.bytes)
        started = time.monotonic()
        try:
            async with client.stream(
                "GET", url, headers={"Range": f"bytes=0-{size - 1}"}, timeout=PROBE_TIMEOUT_SEC,
            ) as response:
                if response.status_code == 206:
                    ranged = True
                elif response.status_code == 200 and response.headers.get("content-length") in (None, str(first.bytes)):
                    ranged = False  # 不认 Range、回整个文件：还能整片下，测个开头的速度
                else:
                    return None
                got = 0
                async for chunk in response.aiter_bytes():
                    got += len(chunk)
                    if got >= size:
                        break
        except (httpx.HTTPError, OSError):
            return None
        if got < size:
            return None
        source = Source(base=base, label=route_label(url), ranged=ranged)
        source.record(got, time.monotonic() - started)
        return source

    async def _sources(self, client: httpx.AsyncClient, job: Job, index: Index) -> list[Source]:
        bases: list[str] = []
        for base in job.pack.sources:
            bases.extend(candidate_urls(base, index.mirrors))
        first = job.pack.parts[0]
        # 不等最慢的那条超时：第一条线路测完后再给其余的 PROBE_GRACE_SEC，没测完的这次不用
        # （实测要等满 10 秒的超时，开下前白白空转十几秒）。
        tasks = [asyncio.create_task(self._probe(client, base, first)) for base in bases]
        found: list[Source] = []
        try:
            deadline = time.monotonic() + PROBE_TIMEOUT_SEC + 5
            grace_end: float | None = None
            pending = set(tasks)
            while pending:
                end = deadline if grace_end is None else min(deadline, grace_end)
                timeout = end - time.monotonic()
                if timeout <= 0:
                    break
                done, pending = await asyncio.wait(pending, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    if task.exception() is None and task.result() is not None:  # 测速里任何意外都只算这条线不可用
                        found.append(task.result())
                if found and grace_end is None:
                    grace_end = time.monotonic() + PROBE_GRACE_SEC
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        sources = sorted(found, key=lambda s: s.speed, reverse=True)
        if not sources:
            raise MarketError("market_unreachable")
        self._log("routes: " + ", ".join(f"{s.label}={s.speed / 1024:.0f}KiB/s" for s in sources))
        return sources

    @staticmethod
    def _pick(sources: list[Source], tried: set[str], *, whole_ok: bool = True) -> Source | None:
        alive = [s for s in sources if s.alive and (whole_ok or s.ranged)]
        fresh = [s for s in alive if s.base not in tried] or alive
        if not fresh:
            return None
        return max(fresh, key=lambda s: s.speed / (1 + s.inflight))

    async def _fetch_segment(self, client: httpx.AsyncClient, source: Source, part: Part, offset: int,
                             length: int) -> bytes:
        url = source.base + part.file
        headers = {"Range": f"bytes={offset}-{offset + length - 1}"}
        async with client.stream("GET", url, headers=headers) as response:
            if response.status_code != 206:
                raise MarketError("market_range_unsupported")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > length:
                    raise MarketError("market_segment_size")
        if len(body) != length:
            raise MarketError("market_segment_size")
        return bytes(body)

    async def _stream_part(self, client: httpx.AsyncClient, source: Source, part: Part,
                           on_segment: Callable[[int, bytes], Awaitable[None]]) -> None:
        """整片流式下载（给不认 Range 的线路）：每凑满一段（SEGMENT_BYTES）交给 on_segment(offset, data)。"""
        async with client.stream("GET", source.base + part.file) as response:
            if response.status_code != 200:
                raise MarketError("market_download_failed")
            buffer = bytearray()
            offset = 0
            async for chunk in response.aiter_bytes():
                buffer.extend(chunk)
                if offset + len(buffer) > part.bytes:
                    raise MarketError("market_segment_size")
                while len(buffer) >= SEGMENT_BYTES:
                    await on_segment(offset, bytes(buffer[:SEGMENT_BYTES]))
                    del buffer[:SEGMENT_BYTES]
                    offset += SEGMENT_BYTES
            if offset + len(buffer) != part.bytes:
                raise MarketError("market_segment_size")
            if buffer:
                await on_segment(offset, bytes(buffer))

    async def _download(self, client: httpx.AsyncClient, job: Job, index: Index, staging: Path) -> None:
        pack = job.pack
        await asyncio.to_thread(staging.mkdir, parents=True, exist_ok=True)
        progress_path = staging / "progress.json"
        done: set[str] = set()
        try:
            saved = json.loads(progress_path.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("sha256") == pack.sha256:
                done = {key for key in saved.get("done", []) if isinstance(key, str)}
        except (OSError, ValueError):
            pass
        paths = [staging / f"pack.zip.part{i:03d}" for i in range(1, len(pack.parts) + 1)]

        def prepare() -> None:
            for path, part in zip(paths, pack.parts):
                if not path.is_file() or path.stat().st_size != part.bytes:
                    with path.open("wb") as handle:
                        handle.truncate(part.bytes)
                    done.difference_update({k for k in list(done) if k.startswith(f"{paths.index(path)}:")})
            manifest = {
                "schema_version": 1, "size": pack.bytes, "sha256": pack.sha256,
                "parts": [{"name": p.name, "size": part.bytes, "sha256": part.sha256}
                          for p, part in zip(paths, pack.parts)],
            }
            (staging / "pack.zip.parts.json").write_text(json.dumps(manifest), encoding="utf-8")

        await asyncio.to_thread(prepare)
        sources = await self._sources(client, job, index)
        job.state = "downloading"

        def save_progress() -> None:
            tmp = progress_path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"sha256": pack.sha256, "done": sorted(done)}), encoding="utf-8")
            tmp.replace(progress_path)

        def write(path: Path, offset: int, data: bytes) -> None:
            with path.open("r+b") as handle:
                handle.seek(offset)
                handle.write(data)

        def digest(path: Path) -> str:
            hasher = hashlib.sha256()
            with path.open("rb") as handle:
                while chunk := handle.read(1024 * 1024):
                    hasher.update(chunk)
            return hasher.hexdigest()

        used: set[str] = set()

        save_lock = asyncio.Lock()
        last_save = [0.0]

        async def persist(*, force: bool = False) -> None:
            # 多个分段并发完成：串行落盘、最多每秒一次（Windows 上并发 replace 同一文件会撞锁）。
            async with save_lock:
                if force or time.monotonic() - last_save[0] >= 1.0:
                    await asyncio.to_thread(save_progress)
                    last_save[0] = time.monotonic()

        async def land(i: int, offset: int, length: int, data: bytes, source: Source) -> None:
            await asyncio.to_thread(write, paths[i], offset, data)
            done.add(f"{i}:{offset}")
            job.done += length
            used.add(source.label)
            job.routes = sorted(used)
            job.tick()
            await persist()

        async def run(segments: list[tuple[int, int, int]], pool: list[Source]) -> None:
            queue: deque = deque(segments)
            # 整片线路正在流的片：{"i", "segs": 还没落盘的 offset → length, "at": 正在收的那段的 offset}。
            # 队列空了的 worker 从这里「偷」最靠后的段走分段线路——慢的整片线路不会拖住收尾。
            claims: list[dict[str, Any]] = []

            def steal() -> tuple[int, int, int] | None:
                if not any(s.alive and s.ranged for s in pool):
                    return None
                best = None
                for claim in claims:
                    ahead = [o for o in claim["segs"] if o > claim["at"]]
                    if ahead and (best is None or len(ahead) > best[1]):
                        best = (claim, len(ahead), max(ahead))
                if best is None:
                    return None
                claim, _, offset = best
                return claim["i"], offset, claim["segs"].pop(offset)

            async def whole(source: Source, i: int, claimed: dict[int, int]) -> None:
                """从整片线路下第 i 片，只落 claimed 里还在的段；被偷光了就提前收手；失败时没落的段放回队首。"""
                part = pack.parts[i]
                claim: dict[str, Any] = {"i": i, "segs": claimed, "at": 0}
                landed = 0

                async def on_segment(offset: int, data: bytes) -> None:
                    nonlocal landed
                    claim["at"] = offset + SEGMENT_BYTES
                    length = claimed.pop(offset, None)
                    if length is not None:  # None：早下好了（续传）或被分段线路偷走了，流过去即可
                        await land(i, offset, length, data, source)
                        landed += length
                    if not claimed:
                        raise _StreamDone

                claims.append(claim)
                source.inflight += 1
                started = time.monotonic()
                try:
                    await asyncio.wait_for(self._stream_part(client, source, part, on_segment),
                                           timeout=max(30.0, part.bytes / MIN_SEGMENT_SPEED))
                except _StreamDone:
                    pass
                except (httpx.HTTPError, OSError, MarketError, asyncio.TimeoutError) as error:
                    if not landed:
                        source.strikes += 1
                    self._log(f"route {source.label} part={i} stopped after {landed} bytes: {type(error).__name__}")
                    queue.extendleft(reversed([(i, offset, length) for offset, length in sorted(claimed.items())]))
                    claimed.clear()
                    return
                finally:
                    source.inflight -= 1
                    claims.remove(claim)
                if landed:
                    source.record(landed, time.monotonic() - started)

            async def worker() -> None:
                while True:
                    if queue:
                        i, offset, length = queue.popleft()
                    elif (stolen := steal()) is not None:
                        i, offset, length = stolen
                    else:
                        return
                    tried: set[str] = set()
                    for _ in range(SEGMENT_ATTEMPTS):
                        # 整片线路要把这一片整条流一遍：只在这片还一段没下、也没别的段在下时用它，
                        # 免得为了补一两段重下 48MiB——除非只剩整片线路可用。
                        siblings = [seg for seg in queue if seg[0] == i]
                        untouched = len(siblings) + 1 == len(segments_of(i))
                        only_whole = not any(s.alive and s.ranged for s in pool)
                        source = self._pick(pool, tried, whole_ok=untouched or only_whole)
                        if source is None:
                            raise MarketError("market_unreachable")
                        if not source.ranged:
                            for seg in siblings:
                                queue.remove(seg)
                            await whole(source, i, {offset: length, **{seg[1]: seg[2] for seg in siblings}})
                            break
                        tried.add(source.base)
                        source.inflight += 1
                        started = time.monotonic()
                        try:
                            data = await asyncio.wait_for(
                                self._fetch_segment(client, source, pack.parts[i], offset, length),
                                timeout=max(30.0, length / MIN_SEGMENT_SPEED),
                            )
                        except (httpx.HTTPError, OSError, MarketError, asyncio.TimeoutError):
                            source.strikes += 1
                            continue
                        finally:
                            source.inflight -= 1
                        source.record(length, time.monotonic() - started)
                        await land(i, offset, length, data, source)
                        break
                    else:
                        raise MarketError("market_download_failed")

            workers = [asyncio.create_task(worker()) for _ in range(min(CONCURRENCY, max(1, len(queue))))]
            try:
                await asyncio.gather(*workers)
            finally:
                for task in workers:
                    task.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
                await asyncio.shield(persist(force=True))

        def segments_of(i: int) -> list[tuple[int, int, int]]:
            size = pack.parts[i].bytes
            return [(i, offset, min(SEGMENT_BYTES, size - offset)) for offset in range(0, size, SEGMENT_BYTES)]

        def forget(i: int) -> None:
            done.difference_update({key for key in list(done) if key.startswith(f"{i}:")})

        everything = [seg for i in range(len(pack.parts)) for seg in segments_of(i)]
        job.done = sum(length for i, offset, length in everything if f"{i}:{offset}" in done)
        job.tick()
        await run([seg for seg in everything if f"{seg[0]}:{seg[1]}" not in done], sources)

        job.state = "verifying"
        bad = [i for i, (path, part) in enumerate(zip(paths, pack.parts))
               if await asyncio.to_thread(digest, path) != part.sha256]
        # 有分片对不上：多半是某条镜像回了坏字节，但并行下载分不清是哪条。
        # 逐片改成「只从一条线路下整片」，对不上就停用那条线路、换下一条。
        for i in bad:
            self._log(f"checksum mismatch part={i}; retrying one route at a time")
            for source in sorted((s for s in sources if s.alive), key=lambda s: s.speed, reverse=True):
                forget(i)
                job.done = sum(length for k, offset, length in everything if f"{k}:{offset}" in done)
                job.state = "downloading"
                await persist(force=True)
                try:
                    await run(segments_of(i), [source])
                except MarketError:
                    continue
                job.state = "verifying"
                if await asyncio.to_thread(digest, paths[i]) == pack.parts[i].sha256:
                    break
                source.strikes = SOURCE_STRIKES
                self._log(f"route {source.label} served bad bytes; disabled")
            else:
                forget(i)
                await persist(force=True)
                raise MarketError("market_checksum")
