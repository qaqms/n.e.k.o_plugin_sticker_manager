"""把 market_publish.py 产出的分片传到市场仓库的发行版：GitHub + Gitee 一起挂。

默认只打印要做的事（dry run）；加 --yes 才真的上传。

- GitHub：直接调 REST API，令牌取 GITHUB_TOKEN / GH_TOKEN，没有就用 `gh auth token`（gh 已登录即可）：
  发行版不存在就建草稿，一片一片传（大小一致的跳过、不一致的重传），传完才发布；
- Gitee：用 Gitee OpenAPI v5，令牌从环境变量 GITEE_TOKEN 读（gitee.com → 设置 → 私人令牌，勾 projects）。
  发行版不存在就建（同时建 tag），几片同时直连上传（不走代理）；已有同名且大小一致的附件跳过，断了重跑会接着传。

目录 index.json 不在这里传：它在 <out>/repo/ 里，提交推送到两个仓库的 main 分支即可。

用法：
    python tools/market_upload.py --out ../market [--tag official-v1 ...] [--github] [--gitee] --yes
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

REPO = "qaqms/neko-sticker-packs"
GITEE_REPO = "mei-sui/neko-sticker-packs"
GITEE_API = "https://gitee.com/api/v5"
GITEE_ATTEMPTS = 3
GITEE_RETRY_SEC = 5.0


def _release_files(out: Path, tag: str) -> list[Path]:
    files = sorted((out / "releases" / tag).glob(f"{tag}.zip.*"))
    if not files:
        raise SystemExit(f"no parts for {tag} under {out / 'releases' / tag}")
    return files


def _github_token() -> str:
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if not token:
        token = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True).stdout.strip()
    return token


def upload_github(tag: str, files: list[Path], title: str, *, repo: str, apply: bool, parallel: int = 1,
                  body: str = "") -> None:
    """GitHub REST API 管发行版，curl 传数据（gh release create 在代理环境下实测会卡住不传）：一片一片传、打印进度；
    已有同名且大小一致的附件跳过，大小不对的删掉重传；全部传完再把草稿发布出去。"""
    print(f"github: release {tag} on {repo} ({len(files)} files)")
    if not apply:
        return
    headers = {"Authorization": f"token {_github_token()}", "Accept": "application/vnd.github+json"}
    api = f"https://api.github.com/repos/{repo}"
    with httpx.Client(headers=headers, timeout=httpx.Timeout(60.0, write=900.0), follow_redirects=True) as client:
        release = next((r for r in client.get(f"{api}/releases", params={"per_page": 100}).json()
                        if r.get("tag_name") == tag), None)
        if release is None:
            created = client.post(f"{api}/releases", json={
                "tag_name": tag, "target_commitish": "main", "name": title, "body": body or title, "draft": True,
            })
            created.raise_for_status()
            release = created.json()
        assets = {a["name"]: a for a in client.get(f"{api}/releases/{release['id']}/assets",
                                                     params={"per_page": 100}).json()}
        todo = []
        for path in files:
            size = path.stat().st_size
            have = assets.get(path.name)
            if have and have.get("size") == size and have.get("state") == "uploaded":
                print("  skip", path.name)
                continue
            if have:  # 上次没传完（state=starter）或大小不对：删掉重传
                client.delete(f"{api}/releases/assets/{have['id']}").raise_for_status()
            todo.append(path)

        def send(path: Path) -> str:
            size = path.stat().st_size
            started = time.monotonic()
            # 数据交给 curl：同一个代理下 httpx 流式上传实测只有 0.1MB/s；代理按连接限速时多片并行能叠起来。
            code = subprocess.run(
                ["curl", "-sS", "-o", os.devnull, "-w", "%{http_code}", "-m", "3600",
                 "-H", f"Authorization: {headers['Authorization']}",
                 "-H", "Content-Type: application/octet-stream", "--data-binary", f"@{path}",
                 f"https://uploads.github.com/repos/{repo}/releases/{release['id']}/assets?name={path.name}"],
                capture_output=True, text=True,
            ).stdout.strip()
            if code != "201":
                raise SystemExit(f"upload {path.name} failed: HTTP {code or 'error'}")
            seconds = time.monotonic() - started
            return (f"  sent {path.name} {size / 1024 / 1024:.1f}MB in {seconds:.0f}s "
                    f"({size / 1024 / 1024 / max(seconds, 0.1):.2f}MB/s)")

        with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
            for line in pool.map(send, todo):
                print(line, flush=True)
        if release.get("draft"):
            client.patch(f"{api}/releases/{release['id']}", json={"draft": False}).raise_for_status()
            print("  published")


def upload_gitee(tag: str, files: list[Path], title: str, *, repo: str, apply: bool, parallel: int = 1,
                 body: str = "") -> None:
    """几片同时直连上传：一片一片用 httpx 传实测只有约 0.36MB/s，四片 curl 并行约 6MB/s（2026-12-30）。
    已有同名且大小一致的附件跳过；全部传完再列一遍附件，数量和大小都对才算成功。"""
    token = os.environ.get("GITEE_TOKEN", "")
    print(f"gitee: release {tag} on {repo} ({len(files)} files)")
    if not apply:
        return
    if not token:
        raise SystemExit("set GITEE_TOKEN first")
    api = f"{GITEE_API}/repos/{repo}/releases"
    # Gitee 在国内，不走代理（trust_env=False / --noproxy）
    with httpx.Client(headers={"Authorization": f"token {token}"}, timeout=60.0, trust_env=False) as client:
        found = client.get(f"{api}/tags/{tag}")
        release = found.json() if found.status_code == 200 and found.content.strip() not in (b"", b"null") else None
        if not release:
            created = client.post(api, data={
                "tag_name": tag, "name": title, "body": body or title, "target_commitish": "main",
            })
            created.raise_for_status()
            release = created.json()
        attach = f"{api}/{release['id']}/attach_files"

        def sizes() -> dict[str, int]:
            listed = client.get(attach, params={"per_page": 100})
            listed.raise_for_status()
            return {row.get("name"): row.get("size") for row in listed.json()}

        have = sizes()
        wrong = [p.name for p in files if p.name in have and have[p.name] != p.stat().st_size]
        if wrong:  # 不自动删线上的附件，让人先看一眼
            raise SystemExit(f"gitee already has a different file, delete it on the release page first: {', '.join(wrong)}")
        todo = []
        for path in files:
            if path.name in have:
                print("  skip", path.name)
            else:
                todo.append(path)
        rejected = threading.Event()

        def send(path: Path) -> str:
            """传成返回空串，没传成返回原因。"""
            size, reason = path.stat().st_size, "not started"
            for attempt in range(GITEE_ATTEMPTS):
                if rejected.is_set():
                    return reason
                if attempt:
                    time.sleep(GITEE_RETRY_SEC)
                    try:
                        if sizes().get(path.name) == size:  # 其实传上去了，只是没等到回应；再传会多出一份
                            print(f"  sent {path.name} (confirmed after a lost reply)", flush=True)
                            return ""
                    except httpx.HTTPError as error:  # 查不到就先不传，免得重复
                        reason = type(error).__name__
                        continue
                started = time.monotonic()
                # 令牌走 stdin，不出现在进程命令行里；用相对文件名，免得路径里的字符被 -F 当成语法
                result = subprocess.run(
                    ["curl", "-sS", "--noproxy", "*", "-m", "3600", "-K", "-", "-w", "\n%{http_code}",
                     "-F", f"file=@{path.name}", attach],
                    input=f'form-string = "access_token={token}"\n', cwd=path.parent,
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                )
                reply, _, code = result.stdout.rpartition("\n")
                if code == "201":
                    seconds = time.monotonic() - started
                    print(f"  sent {path.name} {size / 1024 / 1024:.1f}MB in {seconds:.0f}s "
                          f"({size / 1024 / 1024 / max(seconds, 0.1):.2f}MB/s)", flush=True)
                    return ""
                reason = f"HTTP {code or 'error'} {(reply or result.stderr).strip()[:200]}".replace(token, "***")
                if code.startswith("4") and code not in ("408", "429"):  # 令牌、容量之类的问题，重试也没用
                    rejected.set()
                    return reason
                print(f"  retry {path.name}: {reason}", flush=True)
            return reason

        with ThreadPoolExecutor(max_workers=max(1, parallel)) as pool:
            failed = {path.name: reason for path, reason in zip(todo, pool.map(send, todo)) if reason}
        if failed:
            raise SystemExit("gitee upload failed (run again to continue): "
                             + "; ".join(f"{name} {reason}" for name, reason in failed.items()))
        have = sizes()
        missing = [p.name for p in files if have.get(p.name) != p.stat().st_size]
        if missing:
            raise SystemExit(f"gitee release {tag} is incomplete: {', '.join(missing)}")
        print(f"  complete ({len(files)} files)")


def _gitee_repo(sources: list[str]) -> str:
    for base in sources:
        if base.startswith("https://gitee.com/") and "/releases/download/" in base:
            return base[len("https://gitee.com/"):].split("/releases/download/", 1)[0]
    return ""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--tag", action="append", default=[], help="只传这些 tag（缺省传目录里所有包）")
    parser.add_argument("--github", action="store_true")
    parser.add_argument("--gitee", action="store_true")
    parser.add_argument("--repo", default=REPO)
    parser.add_argument("--gitee-repo", default="", help="缺省按目录里这个包登记的 Gitee 地址")
    parser.add_argument("--parallel", type=int, default=4, help="每个发行版同时传几片（按连接限速时调大）")
    parser.add_argument("--yes", action="store_true", help="真的上传（不加只打印）")
    args = parser.parse_args()
    index = json.loads((args.out / "repo" / "index.json").read_text(encoding="utf-8"))
    targets = {f"{p['id']}-v{p['version']}": p["name"] for p in index["packs"]}
    # 第三方授权包的署名和许可也写进发行版说明，直接打开发行版页面的人也能看到
    notes = {f"{p['id']}-v{p['version']}": "\n\n".join(
        line for line in (f"署名：{p['credits']}" if p.get("credits") else "",
                          f"许可：{p['license']}" if p.get("license") else "") if line)
        for p in index["packs"]}
    # 每个包的 Gitee 仓库以目录登记为准（旧仓库容量满后，新包挂在别的仓库）
    gitee_repos = {f"{p['id']}-v{p['version']}": _gitee_repo(p.get("sources", [])) for p in index["packs"]}
    tags = args.tag or list(targets)
    both = not args.github and not args.gitee
    for tag in tags:
        files = _release_files(args.out, tag)
        title = f"{targets.get(tag, tag)} {tag.rsplit('-v', 1)[-1] and 'v' + tag.rsplit('-v', 1)[-1]}"
        body = "\n\n".join(part for part in (title, notes.get(tag, "")) if part)
        if args.github or both:
            upload_github(tag, files, title, repo=args.repo, apply=args.yes, parallel=args.parallel, body=body)
        if args.gitee or both:
            upload_gitee(tag, files, title, repo=args.gitee_repo or gitee_repos.get(tag) or GITEE_REPO,
                         apply=args.yes, parallel=args.parallel, body=body)
    if not args.yes:
        print("dry run — add --yes to upload")


if __name__ == "__main__":
    main()
