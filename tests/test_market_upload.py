"""tools/market_upload.py 的 Gitee 部分：几片同时直连传、断了能接着传、不传重复。不碰网络。"""

from __future__ import annotations

import importlib.util
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

TOKEN = "test-gitee-token"
TAG = "demo-v2"


class FakeGitee:
    """线上那一头：发行版接口走 httpx，附件走 curl。`replies` 按文件名排好前几次的回应。"""

    def __init__(self) -> None:
        self.release: dict | None = {"id": 7}
        self.assets: list[dict] = []
        self.replies: dict[str, list[str]] = {}
        self.sent: list[str] = []
        self.commands: list[list[str]] = []
        self.client_options: list[dict] = []
        self.lock = threading.Lock()
        self.gate: threading.Barrier | None = None

    def handle(self, request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == f"token {TOKEN}"
        assert TOKEN not in str(request.url)
        if request.method == "POST":
            self.release = {"id": 7}
            return httpx.Response(201, json=self.release)
        if request.url.path.endswith("/attach_files"):
            return httpx.Response(200, json=self.assets)
        return httpx.Response(200, json=self.release)

    def client(self, **options) -> httpx.Client:
        self.client_options.append(options)
        return httpx.Client(transport=httpx.MockTransport(self.handle), **options)

    def curl(self, command: list[str], **options) -> subprocess.CompletedProcess:
        name = next(a for a in command if a.startswith("file=@")).removeprefix("file=@")
        size = (Path(options["cwd"]) / name).stat().st_size
        assert options["input"] == f'form-string = "access_token={TOKEN}"\n'
        if self.gate is not None:
            self.gate.wait(timeout=10)
        with self.lock:
            self.sent.append(name)
            self.commands.append(command)
            reply = self.replies.get(name, []).pop(0) if self.replies.get(name) else "201"
            if reply in ("201", "lost"):
                self.assets.append({"name": name, "size": size})
        if reply == "lost":  # 传上去了，回应没收到
            return subprocess.CompletedProcess(command, 28, stdout="\n000", stderr="curl: (28) timed out")
        return subprocess.CompletedProcess(command, 0, stdout=f"said {TOKEN}\n{reply}", stderr="")


@pytest.fixture
def gitee(monkeypatch):
    path = Path(__file__).resolve().parents[1] / "tools" / "market_upload.py"
    spec = importlib.util.spec_from_file_location("sticker_market_upload_gitee", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    fake = FakeGitee()
    monkeypatch.setattr(module, "httpx", SimpleNamespace(Client=fake.client, HTTPError=httpx.HTTPError))
    monkeypatch.setattr(module, "subprocess", SimpleNamespace(run=fake.curl))
    monkeypatch.setattr(module, "GITEE_RETRY_SEC", 0)
    monkeypatch.setenv("GITEE_TOKEN", TOKEN)
    return module, fake


@pytest.fixture
def parts(tmp_path) -> list[Path]:
    files = [tmp_path / f"{TAG}.zip.{n:03d}" for n in (1, 2, 3)]
    for n, path in enumerate(files, 1):
        path.write_bytes(b"x" * n * 10)
    return files


def _upload(module, files, **options) -> None:
    module.upload_gitee(TAG, files, "演示包 v2", repo="someone/packs2", **{"apply": True, "parallel": 3, **options})


def test_parts_go_up_at_the_same_time_and_direct(gitee, parts, capsys):
    module, fake = gitee
    fake.release = None  # 发行版还没有：先建
    fake.gate = threading.Barrier(3)  # 三片没有同时在传就会超时
    _upload(module, parts)
    assert sorted(fake.sent) == [p.name for p in parts]
    assert fake.client_options[0]["trust_env"] is False
    for command in fake.commands:
        assert command[command.index("--noproxy") + 1] == "*"
        assert not any(TOKEN in part for part in command)
    assert "complete (3 files)" in capsys.readouterr().out


def test_rerun_only_sends_what_is_missing(gitee, parts):
    module, fake = gitee
    fake.assets = [{"name": p.name, "size": p.stat().st_size} for p in parts[:2]]
    _upload(module, parts)
    assert fake.sent == [parts[2].name]


def test_different_file_online_stops_before_sending(gitee, parts):
    module, fake = gitee
    fake.assets = [{"name": parts[0].name, "size": 999}]
    with pytest.raises(SystemExit, match=r"zip\.001"):
        _upload(module, parts)
    assert fake.sent == []


def test_server_error_is_retried(gitee, parts):
    module, fake = gitee
    fake.replies = {parts[1].name: ["502", "201"]}
    _upload(module, parts)
    assert fake.sent.count(parts[1].name) == 2


def test_lost_reply_does_not_upload_twice(gitee, parts):
    module, fake = gitee
    fake.replies = {parts[0].name: ["lost"]}
    _upload(module, parts)
    assert fake.sent.count(parts[0].name) == 1
    assert len(fake.assets) == 3


def test_rejection_stops_the_rest_and_hides_the_token(gitee, parts, capsys):
    module, fake = gitee
    fake.replies = {parts[0].name: ["403"]}
    with pytest.raises(SystemExit) as error:
        _upload(module, parts, parallel=1)
    assert fake.sent == [parts[0].name]  # 不重试，后面的也不再传
    assert "HTTP 403" in str(error.value)
    assert TOKEN not in str(error.value) + capsys.readouterr().out


def test_dry_run_and_missing_token_touch_nothing(gitee, parts, monkeypatch):
    module, fake = gitee
    _upload(module, parts, apply=False)
    monkeypatch.delenv("GITEE_TOKEN")
    with pytest.raises(SystemExit, match="GITEE_TOKEN"):
        _upload(module, parts)
    assert fake.sent == [] and fake.client_options == []
