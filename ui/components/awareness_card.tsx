// 发送设置与运行诊断（2026-12-04 改版）：设置页“发送”分组里的配图概率、发送冷却两行（改完自动保存），
// 以及页尾两个折叠卡（提醒间隔、运行诊断）。三种摆法：
// - settings：只出两行设置 + 提示；
// - advanced：只出折叠卡；
// - status：直接摊开诊断（旧入口保留）。
import {
  Alert,
  Button,
  Inline,
  Slider,
  Text,
  useEffect,
  useRef,
  useState,
} from "@neko/plugin-ui";
import { callAction, extractCode, formatTime, MODEL_FAILURES, SELECTION_FAILURES, selectionHealth } from "../shared";
import type { Surface } from "../shared";


export function AwarenessCard(props: {
  surface: Surface;
  mode: "settings" | "advanced" | "status";
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onRefreshFailed?: () => void;
  onRefreshRecovered?: () => void;
}) {
  const surface = props.surface;
  const t = surface.t;
  const state = surface.state || {};
  const awareness = state.awareness || {};
  const runState = state.run || {};
  const attachmentStatus = String(state.eager_attachment?.status || "idle");
  const replyMode = String(state.reply_completed?.mode || "legacy");
  const hookManaged = replyMode === "pending" || replyMode === "hook";
  // Hook-capable host, but the selection model keeps failing: chat tools send.
  const hookFallback = replyMode === "fallback";
  const fallbackReason = String(state.reply_completed?.fallback_reason || "");
  const usesSelector = hookManaged || state.eagerness === "eager";
  const configuredInterval = awareness.min_interval_sec ?? 60;
  const [intervalDraft, setIntervalDraft] = useState(configuredInterval);
  const configuredProbability = Math.round((state.config?.probability ?? 0.5) * 100);
  const [probabilityDraft, setProbabilityDraft] = useState(configuredProbability);
  const configuredCooldown = state.config?.cooldown_sec ?? 20;
  const [cooldownDraft, setCooldownDraft] = useState(String(configuredCooldown));
  const cooldownValue = Number(cooldownDraft);
  const cooldownValid = cooldownDraft.trim() !== "" && Number.isFinite(cooldownValue)
    && cooldownValue >= 0 && cooldownValue <= 3600;
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState("");
  const [vision, setVision] = useState<any>(null);
  const busyRef = useRef(false);
  const disabled = !!props.disabled || !!pending;
  useEffect(() => {
    setIntervalDraft(configuredInterval);
  }, [configuredInterval]);
  useEffect(() => {
    setCooldownDraft(String(configuredCooldown));
  }, [configuredCooldown]);
  useEffect(() => {
    setProbabilityDraft(configuredProbability);
  }, [configuredProbability]);

  const run = async (action: string, args: Record<string, unknown>) => {
    if (busyRef.current || props.disabled) return;
    busyRef.current = true;
    setPending(action);
    props.onBusyChange?.(true);
    setNote("");
    setFailed(false);
    try {
      const result = await callAction(surface, action, args);
      if (action === "set_reminder_interval") {
        if (result?.min_interval_sec !== undefined) setIntervalDraft(result.min_interval_sec);
        setNote(t("panel.awareness.interval.saved", { defaultValue: "提醒间隔已保存" }));
      } else if (action === "set_send_cooldown") {
        if (result?.cooldown_sec !== undefined) setCooldownDraft(String(result.cooldown_sec));
        setNote(t("panel.send.cooldown.saved", { defaultValue: "发送冷却已保存" }));
      } else if (action === "set_send_probability") {
        if (result?.probability !== undefined) setProbabilityDraft(Math.round(result.probability * 100));
        setNote(t("panel.send.probability.saved", { defaultValue: "配图概率已保存" }));
      } else if (action === "awareness_now" && result) {
        const status = String(result.status || "");
        setNote(t(`panel.awareness.status.${status}`, { defaultValue: status }));
      } else if (action === "test_selection" && result) {
        const status = String(result.status || "");
        setNote(t(`panel.selection.status.${status}`, { defaultValue: status }));
        setFailed(SELECTION_FAILURES.includes(status));
      } else if (action === "test_vision" && result) {
        setVision(result);
        setNote(t(`panel.vision.verdict.${String(result.verdict || result.status || "")}`, {
          defaultValue: String(result.verdict || result.status || ""),
        }));
      } else if (action === "set_every_reply") {
        setNote(t("panel.every_reply.saved", { defaultValue: "配图频率已保存" }));
      }
      try {
        await surface.api.refresh();
        props.onRefreshRecovered?.();
      } catch {
        props.onRefreshFailed?.();
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error ?? "failed");
      const code = extractCode(raw);
      setFailed(true);
      setNote(t(`panel.error.${code}`, { defaultValue: code }));
    } finally {
      busyRef.current = false;
      setPending("");
      props.onBusyChange?.(false);
    }
  };
  const cadence = t(`panel.awareness.cadence.${String(awareness.inject_mode || "interval_n")}`, {
    defaultValue: "提醒门槛 {n} 轮 · 距上次提醒 {since} 轮",
  })
    .replace("{n}", String(awareness.inject_interval_n || 1))
    .replace("{since}", String(awareness.turns_since ?? 0));
  const statusItems = [
    {
      key: "status",
      label: t("panel.awareness.status", { defaultValue: "最近一次" }),
      value: t(`panel.awareness.status.${String(awareness.status || "")}`, {
        defaultValue: awareness.status || "—",
      }),
    },
    {
      key: "target",
      label: t("panel.awareness.target", { defaultValue: "注给" }),
      value: awareness.target || "—",
    },
    {
      key: "next",
      label: t("panel.awareness.next", { defaultValue: "下次最快" }),
      value: `${Math.ceil(awareness.min_next_wait_sec || 0)}s`,
    },
    {
      key: "cadence",
      label: t("panel.awareness.cadenceLabel", { defaultValue: "节奏" }),
      value: cadence,
    },
    {
      key: "driver",
      label: t("panel.awareness.driverLabel", { defaultValue: "驱动" }),
      value: t(`panel.awareness.driver.${String(awareness.driver || "")}`, {
        defaultValue: awareness.driver || "—",
      }),
    },
  ];
  const runItems = [
    { key: "turns", label: t("panel.run.turns", { defaultValue: "她的话轮" }), value: String(runState.turns || 0) },
    { key: "calls", label: t("panel.run.calls", { defaultValue: "她调用工具" }), value: String(runState.tool_calls || 0) },
    { key: "sent", label: t("panel.run.sent", { defaultValue: "发出成功" }), value: String(runState.sent || 0) },
    { key: "refused", label: t("panel.run.refused", { defaultValue: "被拦下" }), value: String(runState.refused || 0) },
    {
      key: "surface",
      label: t("panel.run.surface", { defaultValue: "常驻目录" }),
      value: String(runState.surface_categories || 0) + t("panel.run.surface.unit", { defaultValue: " 类" }),
    },
  ];
  const readouts = (items: Array<{ key: string; label: string; value: string }>) => (
    <dl className="sticker-readouts">
      {items.map((item) => (
        <div key={item.key}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );

  const testSelection = (
    <Button disabled={disabled} onClick={() => { run("test_selection", {}); }}>
      {t("actions.test_selection.label", { defaultValue: "测试选图" })}
    </Button>
  );
  const fallbackNotice = (
    <Alert tone="warning" message={[
      t("panel.attachment.fallback", {
        defaultValue: "选图模型暂不可用，已改由聊天模型通过工具发图；每 10 分钟自动重试，修好后点“测试选图”可立即恢复。",
      }),
      fallbackReason ? t(`panel.selection.status.${fallbackReason}`, { defaultValue: fallbackReason }) : "",
    ].filter(Boolean).join(" ")} />
  );

  const selectionOutcome = (status: string) => {
    if (["registered", "registration_uncertain", "submitted"].includes(status)) {
      return t("panel.selection.recent.handed", { defaultValue: "已交给宿主" });
    }
    if (["no_match", "text_only", "serious_task"].includes(status)) {
      return t("panel.selection.recent.skipped", { defaultValue: "没有贴切的图，跳过" });
    }
    return t(`panel.selection.status.${status}`, { defaultValue: status });
  };
  const recentSelections = (state.reply_completed?.recent || []).slice(0, 10);

  const diagnostics = (
    <div className="sticker-diagnostics">
      <h2 className="sticker-section-title">
        {t("panel.run.title", { defaultValue: "本次运行（重启插件归零）" })}
      </h2>
      {readouts(runItems)}
      {usesSelector ? (
        <><Text>
          {t("panel.attachment.counts", { defaultValue: "补图选图 {attempts} 次 · 已提交 {sent} 张" })
            .replace("{attempts}", String(state.eager_attachment?.attempts || 0))
            .replace("{sent}", String(state.eager_attachment?.sent || 0))}
        </Text>
        <Text>{t(`panel.selection.status.${attachmentStatus}`, { defaultValue: attachmentStatus })}</Text>
        {hookManaged ? testSelection : null}</>
      ) : null}
      {recentSelections.length ? (
        <>
          <h2 className="sticker-section-title">
            {t("panel.selection.recent.title", { defaultValue: "最近选图" })}
          </h2>
          <p className="sticker-muted">
            {t("panel.selection.recent.hint", {
              defaultValue: "选图模型判断的态度和选中的图。不记录聊天内容，重启插件后清空。",
            })}
          </p>
          <ul className="sticker-vision-results">
            {recentSelections.map((item, index) => (
              <li key={`${String(item.at)}-${String(index)}`}>
                <strong>{item.mood || t("panel.selection.recent.no_mood", { defaultValue: "未给出态度" })}</strong>
                {(item.picked ? ` → ${item.picked}${item.group ? `（${item.group}）` : ""}` : "") +
                  ` · ${selectionOutcome(String(item.status || ""))}`}
                <div className="sticker-muted">{formatTime(item.at)}</div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {hookFallback ? <>{fallbackNotice}{testSelection}</> : null}
      <Button disabled={disabled} onClick={() => { run("test_vision", {}); }}>
        {pending === "test_vision"
          ? t("panel.vision.running", { defaultValue: "识图中…（约 10–60 秒）" })
          : t("actions.test_vision.label", { defaultValue: "测试识图" })}
      </Button>
      {vision && Array.isArray(vision.results) ? (
        <ul className="sticker-vision-results">
          {vision.results.map((item: any, index: number) => (
            <li key={String(index)}>
              <strong>{String(item.name || item.kind)}</strong>
              {" · " + String(item.status) + (item.code ? " (" + String(item.code) + ")" : "") +
                " · " + String(item.duration_ms) + " ms" +
                (item.finish ? " · " + String(item.finish) : "") +
                (item.reasoning_tokens ? " · 思考 " + String(item.reasoning_tokens) + " tokens" : "") +
                (item.text_match === true ? " · ✓ 读对文字" : item.text_match === false ? " · ✗ 文字不符" : "")}
              {item.answer ? (
                <div className="sticker-muted">
                  {"读到：" + (item.answer.visible_text || "（无）") + " ｜ " + (item.answer.caption || "") +
                    (item.answer.tags?.length ? " ｜ " + item.answer.tags.join(" / ") : "")}
                </div>
              ) : null}
              {item.raw_head ? (
                <div className="sticker-muted">{"原始回答开头：" + String(item.raw_head)}</div>
              ) : null}
              {item.expected_text ? (
                <div className="sticker-muted">{"应为：" + String(item.expected_text)}</div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {runState.last_call ? (
        <Text>
          {t("panel.run.last", { defaultValue: "最近一次" }) + "：" + runState.last_call +
            (runState.last_reason ? " · " + runState.last_reason : "")}
        </Text>
      ) : null}
      {!hookManaged ? <><h2 className="sticker-section-title">
        {t("panel.awareness.title", { defaultValue: "配图提醒" })}
      </h2>
      {readouts(statusItems)}
      <Inline gap={8}>
        <Button tone="default" disabled={disabled} onClick={() => { run("awareness_now", {}); }}>
          {pending === "awareness_now"
            ? t("panel.awareness.checking", { defaultValue: "检查中…" })
            : t("panel.awareness.button", { defaultValue: "测试提醒" })}
        </Button>
      </Inline></> : <Text>{t("panel.attachment.hook", { defaultValue: "回复后配图" })}</Text>}
    </div>
  );

  const commitProbability = (raw: any) => {
    const next = Math.max(0, Math.min(100, Math.round(Number(raw))));
    setProbabilityDraft(next);
    if (Number.isFinite(next) && next !== configuredProbability) {
      run("set_send_probability", { probability: next / 100 });
    }
  };
  const commitCooldown = (raw: string) => {
    const text = String(raw ?? "").trim();
    const next = Number(text);
    setCooldownDraft(text);
    if (state.config?.every_reply) return;
    if (text !== "" && Number.isFinite(next) && next >= 0 && next <= 3600 && next !== configuredCooldown) {
      run("set_send_cooldown", { cooldown_sec: next });
    }
  };
  const probabilityHint = probabilityDraft === 0
    ? t("panel.send.probability.off", { defaultValue: "不自动配图" })
    : probabilityDraft === 100
      ? t("panel.send.probability.every", { defaultValue: "每轮都选图" })
      : t("panel.send.probability.hint", {
          defaultValue: "每条回复有多大机会配一张图。现在约每 {turns} 轮一张。",
        }).replace("{percent}", String(probabilityDraft))
          .replace("{turns}", String(Math.round(100 / probabilityDraft * 10) / 10));
  const selectorAlert = hookFallback ? fallbackNotice
    : usesSelector && attachmentStatus === "model_unbound" ? (
      <Alert tone="info" message={t("panel.attachment.unbound", {
        defaultValue: "“回复配图选图”没有可用的模型绑定。请在插件管理的模型配置中为它选择“使魔模型”槽位。",
      })} />
    ) : usesSelector && attachmentStatus === "model_unavailable" ? (
      <Alert tone="info" message={t("panel.attachment.unavailable", {
        defaultValue: "选图模型暂不可用，请检查网络与宿主模型连接。",
      })} />
    ) : usesSelector && MODEL_FAILURES.includes(attachmentStatus) ? (
      <Alert tone="info" message={t(`panel.selection.status.${attachmentStatus}`, { defaultValue: attachmentStatus })} />
    ) : usesSelector && ["model_timeout", "model_truncated", "invalid_result"].includes(attachmentStatus) ? (
      <Alert tone="warning" message={t(`panel.selection.status.${attachmentStatus}`, { defaultValue: attachmentStatus })} />
    ) : null;
  const feedback = note
    ? failed
      ? <Alert tone="danger" message={note} />
      : <p className="sticker-save-note" role="status">{note}</p>
    : null;

  if (props.mode === "settings") {
    return (
      <div className="sticker-settings-rows">
        <div className="sticker-row">
          <div className="sticker-row-text">
            <span className="sticker-row-title">{t("fields.send_probability", { defaultValue: "配图概率" })}</span>
            <span className="sticker-row-hint">{probabilityHint}</span>
          </div>
          <label className="sticker-row-control sticker-range">
            <span className="sticker-sr-only">{t("fields.send_probability", { defaultValue: "配图概率" })}</span>
            <input
              type="range"
              min={0}
              max={100}
              step={10}
              value={String(probabilityDraft)}
              disabled={disabled}
              style={{ background: `linear-gradient(to right, var(--primary) ${probabilityDraft}%, rgba(148,163,184,.3) ${probabilityDraft}%)` }}
              onInput={(event: any) => setProbabilityDraft(Number(event.target.value))}
              onChange={(event: any) => commitProbability(event.target.value)}
            />
            <b>{`${probabilityDraft}%`}</b>
          </label>
        </div>
        <div className="sticker-row">
          <div className="sticker-row-text">
            <span className="sticker-row-title">{t("panel.send.cooldown.title", { defaultValue: "发送冷却" })}</span>
            <span className="sticker-row-hint">
              {state.config?.every_reply
                ? t("panel.send.cooldown.every_reply", { defaultValue: "每条回复都配图时不限制冷却。" })
                : t("panel.send.cooldown.range", { defaultValue: "发出一张后至少隔多久再发。0 为不限制，最多 3600 秒。" })}
            </span>
            {!cooldownValid ? (
              <span className="sticker-row-error" role="alert">
                {t("panel.send.cooldown.invalid", { defaultValue: "请输入 0–3600 之间的数字" })}
              </span>
            ) : null}
          </div>
          <label className={`sticker-row-control sticker-unit-input${cooldownValid ? "" : " is-invalid"}`}>
            <span className="sticker-sr-only">{t("fields.cooldown_sec", { defaultValue: "发送冷却（秒）" })}</span>
            <input
              type="number"
              min={0}
              max={3600}
              step={1}
              value={cooldownDraft}
              aria-invalid={cooldownValid ? "false" : "true"}
              disabled={disabled || !!state.config?.every_reply}
              onInput={(event: any) => setCooldownDraft(String(event.target.value))}
              onChange={(event: any) => commitCooldown(String(event.target.value))}
            />
            <span className="sticker-unit">{t("panel.unit.seconds", { defaultValue: "秒" })}</span>
          </label>
        </div>
        {selectorAlert}
        {usesSelector && attachmentStatus === "selecting" ? (
          <p className="sticker-save-note">{t("panel.attachment.selecting", { defaultValue: "正在为本轮回复选图…" })}</p>
        ) : null}
        {feedback}
      </div>
    );
  }
  if (props.mode === "advanced") {
    const health = selectionHealth(state, t);
    return (
      <div className="sticker-settings-folds">
        {feedback}
        {!hookManaged ? (
          <details className="sticker-card sticker-fold">
            <summary>
              {t("panel.settings.advanced", { defaultValue: "高级设置" })}
              <span className="sticker-fold-sub">{t("panel.settings.advanced_sub", { defaultValue: "配图提醒的间隔" })}</span>
            </summary>
            <div className="sticker-fold-body">
              <Slider
                value={intervalDraft}
                min={0}
                max={60}
                step={1}
                showValue
                disabled={disabled}
                onChange={setIntervalDraft}
              />
              <Inline gap={12} wrap>
                <Text>
                  {intervalDraft === 0
                    ? t("panel.awareness.interval.off", { defaultValue: "提醒无时间限制" })
                    : t("panel.awareness.interval.seconds", {
                      defaultValue: "提醒最少间隔 {seconds} 秒",
                    }).replace("{seconds}", String(intervalDraft))}
                </Text>
                <Button
                  tone="default"
                  disabled={disabled || intervalDraft === configuredInterval}
                  onClick={() => {
                    run("set_reminder_interval", { min_interval_sec: intervalDraft });
                  }}
                >
                  {pending === "set_reminder_interval"
                    ? t("panel.awareness.interval.saving", { defaultValue: "保存中" })
                    : t("panel.awareness.interval.save", { defaultValue: "保存" })}
                </Button>
              </Inline>
            </div>
          </details>
        ) : null}
        <details className="sticker-card sticker-fold">
          <summary>
            {t("panel.settings.diagnostics", { defaultValue: "运行诊断" })}
            <span className="sticker-fold-sub">
              {state.enabled
                ? t("panel.settings.diagnostics_sub", {
                    label: health.label,
                    defaultValue: "选图{label} · 展开看详情",
                  })
                : t("panel.settings.diagnostics_off", { defaultValue: "展开看详情" })}
            </span>
          </summary>
          <div className="sticker-fold-body">{diagnostics}</div>
        </details>
      </div>
    );
  }
  return (
    <div className="sticker-settings">
      {feedback}
      {diagnostics}
    </div>
  );
}
