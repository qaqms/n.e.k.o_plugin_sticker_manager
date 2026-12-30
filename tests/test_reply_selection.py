"""Retrieval, compact requests and strict choice validation for completed replies."""

import json
from dataclasses import replace

import pytest
from conftest import official_pack
from sticker_manager.core.attachment_selection import (
    DIRECTORY_MAX_CHARS,
    directory_rows,
    parse_reply_selection,
    reply_selection_prompt,
    selection_candidates,
    selection_directory,
    selection_message,
    selection_mood,
)
from sticker_manager.core.catalog import Sticker
from sticker_manager.core.pack import parse_manifest_groups
from sticker_manager.services.bundled_pack import open_pack


@pytest.mark.parametrize(("reply", "expected"), [
    ("这件事我记下来了，下次一定不会忘记。", {"111", "112"}),
    ("晚安啦，我也准备早点睡了。", {"144", "145", "146", "147"}),
    ("我陪着你，慢慢来，不用一个人硬撑。", {"102", "117"}),
    ("我没听懂，脑子被你绕晕了。", {"047", "052", "053", "057"}),
    ("谢谢你愿意告诉我，收到你的心意啦。", {"004", "102"}),
    ("我才没有生气呢，就是有一点点气鼓鼓！", {"007"}),
    ("好期待明天见到你呀。", {"150", "151"}),
    ("我不开心，今天真的很难过。", {"037", "038"}),
    ("我帮你加油，你一定可以的！", {"027", "092"}),
    ("这太好笑了，哈哈哈哈！", {"089"}),
])
def test_bundled_sentence_cases_recall_a_relevant_candidate(reply, expected):
    with open_pack(official_pack()) as archive:
        manifest = json.loads(archive.read("manifest.json"))
    pool = [Sticker.from_dict({**row, "id": row["file"].split("_", 1)[0]}) for row in manifest["stickers"]]
    rows = selection_candidates(pool, reply, set(), parse_manifest_groups(manifest))[:16]
    assert expected & {row["id"] for row in rows}


def test_full_sentence_retrieval_recalls_an_attitude_beyond_fixed_common_moods():
    pool = [
        Sticker("a", "a.png", "", caption="自己开心地笑。", group="开心"),
        Sticker("b", "b.png", "", caption="自己害羞地低头。", group="害羞"),
        Sticker("c", "c.png", "", caption="认真记录对方说的话，记下来避免忘记。", tags=["记录", "记下来"], group="记录"),
    ]
    rows = selection_candidates(pool, "这件事我记下来了，下次一定不会忘记。", set(), {})
    assert rows[0]["id"] == "c"


def test_sentence_retrieval_covers_reply_ending_and_spaced_languages():
    pool = [
        Sticker("rest", "r.png", "", caption="自己犯困，准备休息，晚安。"),
        Sticker("smile", "s.png", "", caption="自己开心地笑。"),
        Sticker("thanks", "t.png", "", caption="Thank you for your help.", tags=["grateful", "thanks"]),
    ]
    assert selection_candidates(pool, "这是前面较长的聊天内容。" * 35 + "晚安，早点休息吧。", set(), {})[0]["id"] == "rest"
    assert selection_candidates(pool, "I'm grateful for your help today.", set(), {})[0]["id"] == "thanks"


def test_every_reply_keeps_recent_relevant_picture_instead_of_forcing_an_unrelated_one():
    pool = [
        Sticker("rest", "r.png", "", caption="自己犯困，准备休息，晚安。"),
        Sticker("weapon", "w.png", "", caption="举刀威胁对方，强烈警告。"),
    ]
    rows = selection_candidates(pool, "晚安，早点休息吧。", {"rest"}, {}, allow_recent=True)
    assert rows[0]["id"] == "rest" and rows[0]["recent"] is True
    assert [row["id"] for row in selection_candidates(pool, "晚安", {"rest"}, {})] == ["weapon"]


def test_retrieval_observes_library_annotation_changes_and_disabled_images():
    picture = Sticker("one", "1.png", "", caption="表示认真记录。")
    other = Sticker("two", "2.png", "", caption="开心大笑。")
    assert selection_candidates([picture, other], "认真记录", set(), {})[0]["id"] == "one"
    picture = replace(picture, caption="自己犯困，晚安。")
    other = replace(other, caption="认真记录下来了。")
    assert selection_candidates([picture, other], "认真记录", set(), {})[0]["id"] == "two"
    other = replace(other, disabled=True)
    assert [row["id"] for row in selection_candidates([picture, other], "认真记录", set(), {})] == ["one"]


def test_candidate_diversity_is_not_limited_to_a_fixed_emotion_list():
    pool = [
        Sticker(str(index), f"{index}.png", "", caption="测试分类的表情。", group=f"group-{index}")
        for index in range(16)
    ]
    assert len({row["group"] for row in selection_candidates(pool, "无字词重合", set(), {})[:16]}) == 16


def _library(count, *, groups=4, tags=3):
    return [
        Sticker(
            str(index), f"{index}.png", f"动作{index}", caption=f"自己做动作{index}，不用于难过时。",
            tags=[f"标签{index}{letter}" for letter in "甲乙丙丁"[:tags]], group=f"分类{index % groups}",
        )
        for index in range(count)
    ]


def test_directory_lists_every_sendable_image_even_without_a_shared_word():
    pool = _library(165)
    pool[7] = replace(pool[7], disabled=True)
    rows = directory_rows(pool, "完全没有重合字词", {"9"}, {"分类0": "说明"})
    assert {row["id"] for row in rows} == {s.id for s in pool} - {"7", "9"}
    # Categories stay together, so numbering follows the rendered text.
    assert [row["group"] for row in rows] == sorted(row["group"] for row in rows)
    text = selection_directory(rows)
    assert text.count("【") == 4 and "【分类0】说明" in text
    assert f"{len(rows)} {rows[-1]['description']}（" in text


def test_directory_trims_detail_before_it_drops_images():
    small = selection_directory(directory_rows(_library(20), "回复", set(), {}))
    assert "不用于难过时" in small and "标签0甲" in small
    medium = directory_rows(_library(250), "回复", set(), {})
    text = selection_directory(medium)
    assert len(medium) == 250 and len(text) <= DIRECTORY_MAX_CHARS
    assert "标签0甲" in text and "不用于难过时" not in text
    large = directory_rows(_library(690), "回复", set(), {})
    assert len(large) == 690 and len(selection_directory(large)) <= DIRECTORY_MAX_CHARS


def test_oversized_library_keeps_the_relevant_image_and_every_category():
    pool = _library(3000, groups=30)
    pool[2999] = replace(pool[2999], desc="掏小本本记录", tags=["记录", "记下来"], caption="把对方说的话记下来。")
    rows = directory_rows(pool, "好，我都记下来了。", set(), {})
    assert len(rows) < 3000 and "2999" in {row["id"] for row in rows}
    assert len({row["group"] for row in rows}) == 30
    assert len(selection_directory(rows)) <= DIRECTORY_MAX_CHARS


def test_directory_marks_recent_images_only_when_reuse_is_allowed():
    pool = _library(3)
    assert "1" not in {row["id"] for row in directory_rows(pool, "回复", {"1"}, {})}
    rows = directory_rows(pool, "回复", {"1"}, {}, allow_recent=True)
    assert selection_directory(rows).count("近期发过") == 1


def test_untagged_images_are_described_by_their_caption():
    rows = directory_rows([Sticker("a", "a.png", "IMG 01", caption="自己开心地\n转圈")], "回复", set(), {})
    text = selection_directory(rows)
    assert "1 IMG 01（自己开心地 转圈）" in text and "【未分组】" in text


def test_message_keeps_older_requests_and_does_not_repeat_the_reply():
    history = [
        {"role": "user_message", "text": "以前的要求也要保留，不要用嘲讽图。"},
        {"role": "assistant_message", "text": "我记下来了。"},
    ]
    message = selection_message("我记下来了。", history, directory_rows(_library(2), "", set(), {}))
    assert "不要用嘲讽图" in message and message.count("我记下来了。") == 1
    assert len(history) == 2


def test_prompt_asks_for_attitude_first_and_allows_skipping_in_both_modes():
    normal, every = (reply_selection_prompt(every_reply=value) for value in (False, True))
    for prompt in (normal, every):
        assert prompt.index('"mood"') < prompt.index('"choice":序号')
        assert "choice 填 0 表示不配图" in prompt and "纯文字" in prompt
    assert "没有贴切的图" in normal and "没有贴切的图" not in every and "每轮配图" in every


def test_attitude_answer_resolves_choice_and_mood_is_bounded():
    rows = [{"id": "a"}, {"id": "b"}]
    assert parse_reply_selection('{"mood":"安慰对方","choice":2}', rows) == ("b", "selected")
    assert parse_reply_selection('{"mood":"讲解","choice":0}', rows) == ("", "no_match")
    assert parse_reply_selection('{"mood":"开心","choice":3}', rows) == ("", "invalid_result")
    assert selection_mood('{"mood":"安慰\\n对方","choice":2}') == "安慰 对方"
    assert len(selection_mood(json.dumps({"mood": "长" * 99, "choice": 1}))) == 16
    assert selection_mood('{"mood":5}') == selection_mood("[]") == selection_mood(None) == ""


@pytest.mark.parametrize("content", [
    '{"choice":-1}', '{"choice":3}', '{"choice":true}', '{"choice":1.0}',
    '{"choice":"1"}', '{"choice":null}', '{"choice":1,"reason":"selected"}',
    '{"choice":"unknown"}', '```json\n{"choice":1}\n```', "[]",
])
def test_compact_choices_cannot_select_outside_the_current_candidates(content):
    assert parse_reply_selection(content, [{"id": "a"}, {"id": "b"}]) == ("", "invalid_result")


def test_zero_choice_is_the_skip_answer():
    # 0 never selects a candidate; it is how the prompt says "no image".
    assert parse_reply_selection('{"choice":0}', [{"id": "a"}, {"id": "b"}]) == ("", "no_match")


@pytest.mark.parametrize(("content", "expected"), [
    ('{"choice":2}', ("b", "selected")),
    ('{"choice":"no_match"}', ("", "no_match")),
    ('{"choice":"text_only"}', ("", "text_only")),
    ('{"choice":"serious_task"}', ("", "serious_task")),
    ('{"decision":"send","sticker_id":"a","reason":"selected"}', ("a", "selected")),
])
def test_compact_choices_resolve_exact_candidate_or_known_skip(content, expected):
    assert parse_reply_selection(content, [{"id": "a"}, {"id": "b"}]) == expected
