"""套图包（v0.2.0）：导出/导入的 manifest 协议与 zip 安全门——全部纯函数。

为什么要有"套图包"：主人从别处（自己攒的目录、别人的收藏）拿到一批表情时，
一张张重传会把 v0.1.2 辛苦攒下的描述/标签/分组全部丢掉。包 = **图 + 台账的快照**：
`manifest.json`（条目元数据）+ `stickers/<file>`（图片本体），打成 zip 就是可迁移的套图。

刻意**不兼容** 外部系统的 `memes_data.json` 格式（用户拍板）：
那是别人仓演进中的形状，钉死它 = 把我们的导入面绑在别人版本号上。

zip-slip 纪律（`safe_member_name`）：包内条目名是**不可信输入**——
`../../evil.png` 或绝对路径在解包时会写到库目录外面去。这里只允许"纯文件名"
（不含目录分隔、不含 `..`、不以点开头），图片扩展名由魔数嗅探把关（core.catalog），
manifest 里的 `file` 字段与 zip 条目名要**一致**（同一把安全尺量两遍）。

frozen：本模块零 IO、零 SDK——zip 的读与写在 `services/library.py`。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Mapping

from .catalog import (
    CAPTION_MAX_CHARS,
    GROUP_DESC_MAX_CHARS,
    VISIBLE_TEXT_MAX_CHARS,
    Sticker,
    desc_from_filename,
    normalize_group,
    normalize_optional_text,
    normalize_tags,
    normalize_zone_name,
    validate_desc,
)

# v2（v0.3.0）：条目新增 caption/visible_text。v3（轮 F）：顶层新增 groups（组名→一句话说明，
# “分类=描述”随包迁移）。导入侧从不按版本号硬拒
# （旧 reader 遇新键会自然忽略，新 reader 遇旧包缺键回空），升号只为诚实。
# v4（2026-12-03）：包可以自带收藏区——顶层 `zone`（{name, desc} 或区名）是整包的默认区，
# `zones` 列出多个区的说明，条目与 groups 行可各带 `zone`（区名）。导入时按区名落区：
# 有同名区就进它，没有就新建；没声明区的包照旧落导入时选的区。分类按区独立，同名分类可在不同区并存。
PACK_MANIFEST_VERSION = 4
PACK_MANIFEST_FILENAME = "manifest.json"
# zip 内图片条目的目录前缀。导入时剥掉；导出时必须用同一个。
PACK_DIR_PREFIX = "stickers/"
# 发送用小副本的目录前缀（2026-12-03）：条目带 `delivery_file`（+ 可选 `delivery_sha256`），
# 文件放在 `delivery/<名字>`。只有超过发送预算的动图才需要；没有就照常发原图。
PACK_DELIVERY_PREFIX = "delivery/"
# 官方包的内容版本键（v0.13.0 J-3）：随包携带，库记已应用值，包更新时刷官方区标签。
# 只有官方包写它——`export_pack` 的产物不带（带了就等于拿主人的库当官方库覆写）。
PACK_VERSION_KEY = "pack_version"

# 单个套图包最多收多少张（防一个"手滑打了整盘截图"的 zip 把库淹了）。
# 2026-12-03 从 512 提到 4096：整理好的个人收藏动辄七八百张，拆包导入纯属折腾；
# 导入走批量写盘 + 内存指纹索引（services/library.py），几千张也是线性耗时。
# 导出同受此尺约束，所以整库导出也随之放宽。
PACK_MAX_ENTRIES = 4096


@dataclass(frozen=True)
class PackEntry:
    """manifest 里的一张表情（id 不跨包——导入时重新发号）。"""

    file: str
    desc: str
    tags: list[str] = field(default_factory=list)
    group: str = ""
    sha256: str = ""
    caption: str = ""
    visible_text: str = ""
    legacy_sha256: list[str] = field(default_factory=list)
    # 这张图声明要进的收藏区（区名）；空 = 跟包的默认区，包也没声明就落导入时选的区。
    zone: str = ""
    # 发送用小副本：包内 `delivery/` 下的文件名与它的内容指纹（指纹可缺，缺了只验格式与大小）。
    delivery_file: str = ""
    delivery_sha256: str = ""


def safe_member_name(name: Any) -> str:
    """把 zip 条目名/manifest 里的 file 字段收敛成**安全的纯文件名**；不合法给空串。

    拦的三类（zip-slip 的经典三面）：目录分隔（`/` 或 `\\`）、上跳（`..`）、
    隐藏/盘符（点开头或含冒号）。留下的就是 `abc12.png` 这种一个词的形状。
    """
    if not isinstance(name, str):
        return ""
    raw = name.strip().replace("\\", "/")
    if not raw or ":" in raw:
        return ""
    base = raw.split("/")[-1]
    if not base or base == ".." or base.startswith(".") or "/" in base:
        return ""
    # 再兜一层：Windows 保留名与空白形状不做文件名。
    if base.rstrip() != base or base.rstrip(" ") != base:
        return ""
    return base[:96]


def pack_entry_from_raw(raw: Any) -> PackEntry | None:
    """宽松还原一条 manifest 条目；救不了的回 None（不炸整个包）。

    描述在这里**不设死线**：坏描述回退到文件名清洗（core.catalog.desc_from_filename
    同规则），导入的目标是"图先进来、描述可以后改"，不是复读 add 入口的校验。
    """
    if not isinstance(raw, Mapping):
        return None
    member = safe_member_name(raw.get("file"))
    if not member:
        return None
    desc, desc_error = validate_desc(raw.get("desc"))
    if desc_error:
        desc = desc_from_filename(member)
    digest = raw.get(
        "sha256"
    )  # 局部变量收窄：三元里双调 raw.get(...) 静态侧钉不住类型（同 Sticker.from_dict 的 sha 处理）
    return PackEntry(
        file=member,
        desc=desc,
        tags=normalize_tags(raw.get("tags")),
        group=normalize_group(raw.get("group")),
        sha256=digest if isinstance(digest, str) else "",
        caption=normalize_optional_text(raw.get("caption"), limit=CAPTION_MAX_CHARS),
        visible_text=normalize_optional_text(raw.get("visible_text"), limit=VISIBLE_TEXT_MAX_CHARS),
        legacy_sha256=parse_legacy_digests(raw.get("legacy_sha256")),
        zone=normalize_zone_name(raw.get("zone")),
        delivery_file=safe_member_name(raw.get("delivery_file")),
        delivery_sha256=_digest_or_empty(raw.get("delivery_sha256")),
    )


def _digest_or_empty(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    digest = raw.lower()
    return digest if len(digest) == 64 and all(c in "0123456789abcdef" for c in digest) else ""



def parse_legacy_digests(raw: Any) -> list[str]:
    """包作者声明的"这张图以前的版本"指纹：导入时同样算重复，不再收一份。"""
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for value in raw:
        if not isinstance(value, str):
            continue
        digest = value.lower()
        if len(digest) == 64 and all(char in "0123456789abcdef" for char in digest) and digest not in out:
            out.append(digest)
    return out

def parse_manifest(raw: Any, *, limit: int | None = PACK_MAX_ENTRIES) -> list[PackEntry]:
    """manifest.json 的顶层解析：认不出形状给空列表，能救的按原顺序救。"""
    if not isinstance(raw, Mapping):
        return []
    entries = raw.get("stickers")
    if not isinstance(entries, Iterable) or isinstance(entries, (str, bytes)):
        return []
    out: list[PackEntry] = []
    for item in entries:
        entry = pack_entry_from_raw(item)
        if entry is not None:
            out.append(entry)
        if limit is not None and len(out) >= limit:
            break
    return out


def parse_pack_version(raw: Any) -> int:
    """宽松读顶层 `pack_version`（v0.13.0 J-3 官方包标签下发尺）：非正整数一律 0。

    0 的含义是"这包不带版本尺"——旧包、主人自打的包、`export_pack` 的产物都是 0，
    刷标签的尺据此**什么都不做**，不会把主人的库当成官方库来覆写。
    """
    if not isinstance(raw, Mapping):
        return 0
    value = raw.get(PACK_VERSION_KEY)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return 0
    return value


def _zone_ref(value: Any) -> tuple[str, str]:
    """一个区的引用：区名字符串，或 {name, desc}。回 (区名, 说明)；认不出回 ("", "")。"""
    if isinstance(value, Mapping):
        return normalize_zone_name(value.get("name")), normalize_optional_text(
            value.get("desc"), limit=GROUP_DESC_MAX_CHARS
        )
    return normalize_zone_name(value), ""


def parse_manifest_zones(raw: Any) -> tuple[str, dict[str, str]]:
    """宽松读包自带的收藏区（manifest v4）：回 (整包默认区名, {区名: 说明})。

    顶层 `zone` 是默认区（条目没写 zone 就进它）；`zones` 只补说明，不改默认区。
    旧包两键都没有 → ("", {})：整包照旧落导入时选的区。
    """
    if not isinstance(raw, Mapping):
        return "", {}
    descs: dict[str, str] = {}
    default, desc = _zone_ref(raw.get("zone"))
    if default:
        descs[default] = desc
    listed = raw.get("zones")
    if isinstance(listed, Iterable) and not isinstance(listed, (str, bytes, Mapping)):
        for item in listed:
            name, item_desc = _zone_ref(item)
            if name and not descs.get(name):
                descs[name] = item_desc
    return default, descs


def parse_manifest_zone_groups(raw: Any, default_zone: str = "") -> dict[str, dict[str, str]]:
    """按区读 groups（manifest v4）：{区名: {分类名: 说明}}；行里没写 zone 的归 `default_zone`
    （空串 = 跟着图落到导入时选的区）。同区同名只认第一行，说明硬截到 GROUP_DESC_MAX_CHARS。"""
    if not isinstance(raw, Mapping):
        return {}
    listed = raw.get("groups")
    rows: list[tuple[Any, Any, Any]]
    if isinstance(listed, Mapping):
        rows = [(name, desc, None) for name, desc in listed.items()]
    elif isinstance(listed, Iterable) and not isinstance(listed, (str, bytes)):
        rows = [
            (item.get("name"), item.get("desc"), item.get("zone"))
            for item in listed if isinstance(item, Mapping)
        ]
    else:
        return {}
    out: dict[str, dict[str, str]] = {}
    for name, desc, zone in rows:
        group = normalize_group(name)
        if not group:
            continue
        zone_name = normalize_zone_name(zone) if zone is not None else default_zone
        bucket = out.setdefault(zone_name or "", {})
        if group not in bucket:
            bucket[group] = normalize_optional_text(desc, limit=GROUP_DESC_MAX_CHARS)
    return out


def parse_manifest_groups(raw: Any) -> dict[str, str]:
    """宽松读顶层 groups（轮 F，manifest v3）：支持 [{name,desc}] 或 {name: desc} 两种形状。

    与条目同纪律：只救不拒——坏名字/坏说明跳过；说明硬截到 GROUP_DESC_MAX_CHARS。
    旧包（v2/v1）无此键 → 空字典，不炸。
    """
    if not isinstance(raw, Mapping):
        return {}
    listed = raw.get("groups")
    out: dict[str, str] = {}
    if isinstance(listed, Mapping):
        pairs = list(listed.items())
    elif isinstance(listed, Iterable) and not isinstance(listed, (str, bytes)):
        pairs = [(item.get("name"), item.get("desc")) for item in listed if isinstance(item, Mapping)]
    else:
        return {}
    for name, desc in pairs:
        group = normalize_group(name)
        if not group or group in out:
            continue
        out[group] = normalize_optional_text(desc, limit=GROUP_DESC_MAX_CHARS)
    return out


def sticker_to_manifest_entry(
    sticker: Sticker, zone_name: str = "", delivery: tuple[str, str] | None = None,
) -> dict[str, Any]:
    """导出面的一条：只带迁移有意义的字段。

    刻意不带 id/added_at/use_count——id 每库自分配，台账是"这个收藏间自己的经历"，
    换间房不该继承（否则导入方的一批假时间会污染"最近爱用"排序）。
    `zone_name` 给了就带上区名（v4），导回去能还原到同名区。
    `delivery` = (包内副本文件名, 副本指纹)：这张图有发送用小副本时随包带走。
    """
    entry = {
        "file": sticker.file,
        "desc": sticker.desc,
        "tags": list(sticker.tags),
        "group": sticker.group,
        "sha256": sticker.sha256,
        "caption": sticker.caption,
        "visible_text": sticker.visible_text,
    }
    if zone_name:
        entry["zone"] = zone_name
    if delivery:
        entry["delivery_file"], entry["delivery_sha256"] = delivery
    return entry


def build_manifest(
    stickers: Iterable[Sticker],
    groups: Mapping[str, str] | None = None,
    *,
    zones: Iterable[Mapping[str, Any]] | None = None,
    zone_of: Callable[[Sticker], str] | None = None,
    delivery_of: Callable[[Sticker], tuple[str, str] | None] | None = None,
) -> dict[str, Any]:
    """导出包的 manifest.json 形状（轮 F 起随包携带分组说明）。

    v4：`zones` 是 [{name, desc, groups: {分类: 说明}}]，`zone_of` 把图映射到区名——
    两者都给时每条带 zone、groups 行带 zone，整库导出导回去能按区还原。
    """
    payload: dict[str, Any] = {
        "version": PACK_MANIFEST_VERSION,
        "app": "sticker_manager",
        "stickers": [
            sticker_to_manifest_entry(s, zone_of(s) if zone_of else "", delivery_of(s) if delivery_of else None)
            for s in stickers
        ],
    }
    zone_rows = list(zones or [])
    if zone_rows:
        payload["zones"] = [{"name": z["name"], "desc": z.get("desc", "")} for z in zone_rows]
        group_rows = [
            {"name": name, "desc": desc, "zone": z["name"]}
            for z in zone_rows
            for name, desc in sorted((z.get("groups") or {}).items())
            if desc
        ]
        if group_rows:
            payload["groups"] = group_rows
    elif groups:
        payload["groups"] = [{"name": name, "desc": desc} for name, desc in sorted(groups.items()) if desc]
    return payload
