"""重复导入同一个套图包时，哪些标注可以跟着包更新（纯函数、零 IO）。

判断和 IO 分开：这里只算"这张图要改什么"，读 zip、写 catalog 在 `services/library.py`。

三条尺（都指向同一件事：包不消主人的话）：
1. 只按**内容指纹**配对（由调用方做），文件名不算——文件在库里早就是 `<id>.<ext>`；
2. 主人手改过的**字段**让位（`owner_edited` 记的是字段名列表）——措辞（desc/caption）
   绑成一整块让位，分类与标签照更新；整条跳过会让这张永远拿不到新分类；
3. 包里留空的字段不覆盖库里已有的，值真变了才进补丁。
"""

from __future__ import annotations

from typing import Any

from .catalog import Sticker, desc_from_filename
from .pack import PackEntry

# 能更新的文本字段。刻意不含 file/disabled/zone/id/台账——包只供给"这张图是什么"，
# 启停、搬家、使用记录都是主人和她在这间收藏间里长出来的经历。
REFRESHABLE_FIELDS: tuple[str, ...] = ("desc", "caption", "visible_text", "group", "tags")

# 措辞是一个整体（v0.13.0 定尺）：目录行正文走 caption > desc 的回落尺，
# 主人碰过 desc 却照样更新 caption，她的话就只是"没被覆盖但永远不露面"——
# 那还是消音。所以碰过两者之一，两者都归主人；分类和标签照更新。
WORD_FIELDS: frozenset[str] = frozenset({"desc", "caption"})


def protected_fields(sticker: Sticker) -> set[str]:
    """这张图上包不许动的字段。"""
    touched = set(sticker.owner_edited)
    if touched & WORD_FIELDS:
        touched |= WORD_FIELDS
    return touched


def label_patch(sticker: Sticker, entry: PackEntry) -> dict[str, Any]:
    """把包里这一条的标注更新到库里这张图上要改什么；空字典 = 不用动。

    包里留空的字段跳过（没写短名时解析器会拿文件名顶上，那也算没写），只有一个例外：包写了 caption（逐张看过图）时，空的 `visible_text`
    表示"图里没有字"，可以清掉以前认错的字。
    """
    keep = protected_fields(sticker)
    patch: dict[str, Any] = {}
    for name in REFRESHABLE_FIELDS:
        want: Any = getattr(entry, name)
        if name == "tags":
            want = list(want)
        if name == "desc" and want == desc_from_filename(entry.file):
            continue
        if name in keep or (not want and not (name == "visible_text" and entry.caption)):
            continue
        if getattr(sticker, name) != want:
            patch[name] = want
    if not patch:
        return {}
    if set(sticker.auto_fields) & set(patch):
        patch["auto_fields"] = sorted(set(sticker.auto_fields) - set(patch))  # 现在是包写的，不算模型写的
    if "caption" in patch and sticker.label_state in {"queued", "failed"}:
        patch.update(label_state="", label_attempts=0)  # 已经有梗义了，不用再识图
    if "group" in patch and sticker.suggested_group:
        patch["suggested_group"] = ""
    return patch
