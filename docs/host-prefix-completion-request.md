# 功能建议：插件模型网关支持 DeepSeek 前缀续写（assistant 消息的 `prefix: true`）

我们在开发 N.E.K.O 表情包插件（`sticker_manager`）。它在每轮回复结束后，通过插件模型网关（`/api/models/v1/chat/completions`）请模型选一张表情包。

## 现象

插件的选图请求在消息末尾预填一条助手消息 `{"choice":`，让模型直接续写序号、跳过思考。0.9.6 时免费使魔模型实测思考 0 token、1.2–2.6 秒。

现在免费使魔模型 `free-agent-model`（`https://www.lanlan.tech/text/v1`）的后端换成了 DeepSeek，这条预填不起作用了。DeepSeek 只在末尾助手消息带 `"prefix": true` 时才续写（[对话前缀续写](https://api-docs.deepseek.com/zh-cn/guides/chat_prefix_completion/)）。不带这个字段时，它把这条消息当成历史，照样先思考，再从头输出完整 JSON。

2026-12-06 直接请求该端点，每种方式 3 次，提示词和候选与插件相同：

| 请求 | 耗时 | 推理 token | 输出 |
|---|---|---|---|
| 不预填 | 1.7–1.9 秒 | 107–177 | `{"choice":1}` |
| 预填，不带 `prefix`（插件现状） | 1.6–2.0 秒 | 104–156 | `{"choice":1}`（从头重写） |
| 预填 + `"prefix": true` | **0.8–1.0 秒** | **0** | `1}` |
| `thinking: {"type": "disabled"}`，不预填 | 1.6–3.4 秒 | 81–513 | 该端点忽略这个开关 |

测试宿主（20261123 版）里实际的选图耗时是 2.5–5.3 秒，completion 178–589 token，输出却只有 12–21 个字符，多出的 token 都是思考。

## 卡点

`plugin/server/model_gateway/request.py` 的 `_messages` 只接受 `role/content/name/tool_call_id` 和 `_ASSISTANT_HISTORY_FIELDS`，所以带 `prefix` 的消息在本地就会被拒，返回 400 `unsupported_parameter`。截至 2026-11-25，上游 `main` 也是这样。插件绕不过这一层。

## 希望提供的能力

- **只对最后一条消息**放行 `"prefix": true`，且这条消息的 role 必须是 `assistant`、content 必须是非空字符串。其他位置或其他取值仍然拒绝。转发时原样带给上游。
- 可选：免费使魔模型（`free-agent-model`）也登记思考开关，像 `free-model` 那样登记进 `MODELS_EXTRA_BODY_MAP`。不过实测该端点不认 `thinking.type`，所以这一条优先级低。
- 官方 DeepSeek（`api.deepseek.com`）按文档要求走 `/beta` 地址才支持前缀续写。宿主是否给这类插槽改地址，或者遇到 `prefix` 时改走 beta，请宿主自己决定。不改也行，插件会自动降级。

## 插件侧已做的兼容（无需宿主配合也不会出错）

插件按这个顺序请求，每被拒绝一次就降一级，并在本次运行内保持：

1. 预填 + `prefix: true`
2. 普通预填
3. 不预填

降级的重发和首次请求共用 12 秒的选图上限。网关在本地拒绝时不消耗上游额度，所以在现在的宿主上，每次插件启动只多一次本地 400，之后和原来一样。宿主放行后，插件不用改就能拿到 0 思考、约 1 秒的选图。

## 协作意向

想先确认这个方向是否适合宿主。确认后，我们可以提交网关校验的实现和回归测试 PR。
