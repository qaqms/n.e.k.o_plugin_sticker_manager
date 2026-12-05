// 概览（2026-12-04 五模块改版）：顶上一张主卡回答“她在用哪套、开没开”，下面三个数字，
// 再是“待处理”和“最近发出”两栏。写操作只有总开关、测试选图和识图按钮，其余按钮都只是跳页。
// 2026-12-03：猫娘正在用的区里还没有能用的图时，顶上先放三步新手引导——
// ① 挑一套（市场卡片就嵌在这里，点了直接下）② 下完自动让她用上 ③ 打开开关、测试选图。
import { Alert, Button, useRef, useState } from "@neko/plugin-ui";
import { MarketPage } from "./market_page";
import type { MarketModel } from "../market_model";
import { useStickerPreview } from "../preview";
import { LabelProgress } from "./label_progress";
import type { LabelControl } from "./label_progress";
import { callAction, extractCode, labelingVisible, needsDescription, selectionHealth, SELECTION_FAILURES } from "../shared";
import type { StickerRow, Surface } from "../shared";

const RECENT_LIMIT = 8;

export function OverviewPage(props: {
  surface: Surface;
  labelControl: LabelControl;
  onShowFailed?: () => void;
  onGoSettings?: () => void;
  disabled?: boolean;
  onOpenSticker: (id: string) => void;
  onShowMissing: () => void;
  onGo: (tab: string) => void;
  onRefreshFailed?: () => void;
  onRefreshRecovered?: () => void;
  onToggleEnabled?: (next: boolean) => void;
  onboarding?: boolean;
  market?: MarketModel;
  onOpenZone?: (zoneId: string) => void;
  onActivateZone?: (zoneId: string) => void;
}) {
  const surface = props.surface;
  const t = surface.t;
  const state = surface.state || {};
  const [note, setNote] = useState("");
  const [failed, setFailed] = useState(false);
  const [testing, setTesting] = useState(false);
  const busyRef = useRef(false);
  const health = selectionHealth(state, t);
  const stickers = state.stickers || [];
  const zones = state.zones || [];
  const activeId = String(state.active_zone || "");
  const active = zones.filter((zone) => zone.id === activeId)[0];
  const activeRows = stickers.filter((row) => String(row.zone || "") === activeId);
  const activeGroups = (state.groups || []).filter((group) => String(group.zone || "") === activeId);
  // 排队中、正在识别的图已经在补了，不再算进“需要处理”。
  const missing = activeRows.filter((row) =>
    !row.disabled && needsDescription(row) && row.label_state !== "queued" && row.label_state !== "working",
  ).length;
  const canLabel = String(state.labeling?.status || "") !== "unsupported" && !!state.labeling;
  const probability = Math.round((state.config?.probability ?? 0.5) * 100);
  const run = state.run || {};
  const attachment = state.eager_attachment || {};

  const seen: Record<string, boolean> = {};
  const recent: StickerRow[] = [];
  (state.usage || []).forEach((entry) => {
    const id = String(entry?.id || "");
    if (!id || entry?.ok === false || seen[id] || recent.length >= RECENT_LIMIT) return;
    const row = stickers.filter((item) => item.id === id)[0];
    if (!row) return;
    seen[id] = true;
    recent.push(row);
  });

  const testSelection = async () => {
    if (busyRef.current || props.disabled) return;
    busyRef.current = true;
    setTesting(true);
    setNote("");
    setFailed(false);
    try {
      const result = await callAction(surface, "test_selection", {});
      const status = String(result?.status || "");
      setNote(t(`panel.selection.status.${status}`, { defaultValue: status }));
      setFailed(SELECTION_FAILURES.includes(status));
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
      setTesting(false);
    }
  };

  const probabilityHint = probability === 0
    ? t("panel.send.probability.off", { defaultValue: "不自动配图" })
    : probability === 100
      ? t("panel.send.probability.every", { defaultValue: "每轮都选图" })
      : t("panel.overview.probability_hint", {
          turns: String(Math.round(100 / probability * 10) / 10),
          defaultValue: "约每 {turns} 轮一张",
        });

  const name = state.lanlan || t("panel.guide.her", { defaultValue: "猫娘" });
  const usableRows = activeRows.filter((row) => !row.disabled);
  const hasImages = usableRows.length > 0;
  const guide = !!props.onboarding;
  const testButton = (
    <Button disabled={!!props.disabled || testing} onClick={() => { testSelection(); }}>
      {testing
        ? t("panel.overview.testing", { defaultValue: "测试中…" })
        : t("actions.test_selection.label", { defaultValue: "测试选图" })}
    </Button>
  );

  // 待处理：每条一行，图标 + 一句话 + 按钮。识图进度条也排在这里（LabelProgress 的 row 摆法）。
  const todo: Array<{ key: string; icon: string; tone: string; title: string; sub?: string; action?: any }> = [];
  if (!state.enabled && !guide) {
    todo.push({
      key: "off",
      icon: "power",
      tone: "warn",
      title: t("panel.overview.todo.off_title", { defaultValue: "发表情包已关闭" }),
      sub: t("panel.overview.todo.off", { defaultValue: "猫娘现在不会发图。" }),
      action: props.onToggleEnabled ? (
        <Button tone="primary" disabled={!!props.disabled} onClick={() => { props.onToggleEnabled?.(true); }}>
          {t("panel.overview.todo.off_action", { defaultValue: "打开" })}
        </Button>
      ) : null,
    });
  }
  if (health.tone === "warn") {
    todo.push({
      key: "selection",
      icon: "alert",
      tone: "danger",
      title: `${t("panel.overview.selection", { defaultValue: "选图" })} · ${health.label}`,
      sub: health.detail,
      action: health.canTest ? testButton : null,
    });
  }
  if (missing > 0) {
    todo.push({
      key: "missing",
      icon: "lines",
      tone: "warn",
      title: t("panel.overview.todo.missing_title", {
        count: missing,
        defaultValue: "{count} 张图还没有梗义和标签",
      }),
      sub: t("panel.overview.todo.missing", { defaultValue: "选图模型只能看到文件名，很难选中它们。" }),
      action: canLabel ? (
        <div className="sticker-todo-actions">
          <Button disabled={!!props.disabled} onClick={props.onShowMissing}>
            {t("panel.overview.todo.missing_manual", { defaultValue: "手动补" })}
          </Button>
          <Button
            tone="primary"
            disabled={!!props.disabled || !!props.labelControl.busy}
            onClick={() => { props.labelControl.run("start", { zone: activeId }); }}
          >
            {t("panel.overview.todo.missing_auto", { defaultValue: "自动识图" })}
          </Button>
        </div>
      ) : (
        <Button disabled={!!props.disabled} onClick={props.onShowMissing}>
          {t("panel.overview.todo.missing_go", { defaultValue: "去补描述" })}
        </Button>
      ),
    });
  }
  if (!activeRows.length && !guide) {
    todo.push({
      key: "empty",
      icon: "box",
      tone: "",
      title: t("panel.overview.todo.empty_title", { defaultValue: "使用区里还没有图" }),
      sub: t("panel.overview.todo.empty", { defaultValue: "去市场挑一套，或导入自己的图片。" }),
      action: (
        <div className="sticker-todo-actions">
          <Button tone="primary" disabled={!!props.disabled} onClick={() => props.onGo("market")}>
            {t("panel.overview.todo.market_go", { defaultValue: "去市场" })}
          </Button>
          <Button disabled={!!props.disabled} onClick={() => props.onGo("import")}>
            {t("panel.overview.todo.import_go", { defaultValue: "去导入" })}
          </Button>
        </div>
      ),
    });
  }
  const labelRow = labelingVisible(state.labeling) ? (
    <LabelProgress
      surface={surface}
      control={props.labelControl}
      variant="row"
      disabled={props.disabled}
      onShowFailed={props.onShowFailed}
      onGoSettings={props.onGoSettings}
    />
  ) : null;
  const hasTodo = !!labelRow || todo.length > 0;

  const stepClass = (done: boolean, current: boolean) =>
    `sticker-step${done ? " is-done" : current ? " is-current" : ""}`;
  const stepNum = (n: number, done: boolean) => (
    <span className="sticker-step-num" aria-hidden="true">{done ? "✓" : String(n)}</span>
  );
  const heroMeta = [
    t("panel.overview.zone_sub", {
      count: activeRows.length,
      groups: activeGroups.length,
      defaultValue: "{count} 张 · {groups} 个分类",
    }),
    state.enabled ? `${t("panel.overview.selection", { defaultValue: "选图" })}${health.label}` : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="sticker-overview">
      {note ? <Alert tone={failed ? "danger" : "info"} message={note} /> : null}
      {props.labelControl.note && !labelRow ? (
        <p className="sticker-label-note" role="status">{props.labelControl.note}</p>
      ) : null}
      {guide ? (
        <section className="sticker-card sticker-guide" aria-label={t("panel.guide.title", { name, defaultValue: "三步让{name}在聊天里发表情包" })}>
          <h2 className="sticker-guide-title">
            {t("panel.guide.title", { name, defaultValue: "三步让{name}在聊天里发表情包" })}
          </h2>
          <ol className="sticker-steps">
            <li className={stepClass(hasImages, !hasImages)}>
              {stepNum(1, hasImages)}
              <div className="sticker-step-body">
                <h3 className="sticker-section-title">{t("panel.guide.pick", { defaultValue: "挑一套表情包" })}</h3>
                {hasImages ? (
                  <p className="sticker-muted">
                    {t("panel.guide.picked", {
                      count: usableRows.length,
                      zone: active?.name || "—",
                      defaultValue: "「{zone}」里有 {count} 张可用的图。",
                    })}
                  </p>
                ) : props.market ? (
                  <MarketPage
                    surface={surface}
                    model={props.market}
                    disabled={props.disabled}
                    compact
                    zones={zones}
                    onOpenZone={props.onOpenZone}
                    onActivateZone={props.onActivateZone}
                  />
                ) : null}
                {hasImages ? null : (
                  <p className="sticker-muted">
                    {t("panel.guide.own", { defaultValue: "也可以用自己的图片或 zip 套图包。" })}
                    {" "}
                    <Button disabled={!!props.disabled} onClick={() => props.onGo("import")}>
                      {t("panel.guide.own_go", { defaultValue: "导入自己的" })}
                    </Button>
                  </p>
                )}
              </div>
            </li>
            <li className={stepClass(hasImages, false)}>
              {stepNum(2, hasImages)}
              <div className="sticker-step-body">
                <h3 className="sticker-section-title">
                  {t("panel.guide.use", { name, defaultValue: "下完自动让{name}用上" })}
                </h3>
                <p className="sticker-muted">
                  {t("panel.guide.use_hint", {
                    defaultValue: "第一套表情包下好就直接用，不用自己设置。以后可以在管理里换成别的。",
                  })}
                </p>
              </div>
            </li>
            <li className={stepClass(hasImages && !!state.enabled, hasImages)}>
              {stepNum(3, hasImages && !!state.enabled)}
              <div className="sticker-step-body">
                <h3 className="sticker-section-title">
                  {t("panel.guide.chat", { defaultValue: "打开开关，去聊天里试试" })}
                </h3>
                <div className="sticker-todo-actions">
                  {!state.enabled && props.onToggleEnabled ? (
                    <Button tone="primary" disabled={!!props.disabled} onClick={() => { props.onToggleEnabled?.(true); }}>
                      {t("panel.guide.enable", { name, defaultValue: "让{name}发表情包" })}
                    </Button>
                  ) : null}
                  {hasImages && state.enabled && health.canTest ? testButton : null}
                </div>
              </div>
            </li>
          </ol>
        </section>
      ) : (
        <section className="sticker-card sticker-hero" aria-label={t("panel.overview.hero", { defaultValue: "正在用的收藏区" })}>
          <div className="sticker-hero-stack" aria-hidden="true">
            {[0, 1, 2].map((index) => (
              <HeroThumb key={`hero-${index}`} surface={surface} row={usableRows[index]} />
            ))}
          </div>
          <div className="sticker-hero-body">
            <span className="sticker-hero-kicker">
              {t("panel.overview.kicker", { name, defaultValue: "{name} 正在用的收藏区" })}
            </span>
            <h2 className="sticker-hero-name">{active?.name || "—"}</h2>
            <span className={`sticker-hero-meta${health.tone === "warn" ? " is-warn" : ""}`}>{heroMeta}</span>
          </div>
          <div className="sticker-hero-actions">
            {state.enabled && health.canTest ? testButton : null}
            {props.onToggleEnabled ? (
              <button
                type="button"
                role="switch"
                aria-checked={state.enabled ? "true" : "false"}
                className={`sticker-power${state.enabled ? " is-on" : ""}`}
                disabled={!!props.disabled}
                onClick={() => { props.onToggleEnabled?.(!state.enabled); }}
              >
                {t("panel.overview.power", { defaultValue: "发表情包" })}
                <span className="sticker-power-knob" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </section>
      )}

      {guide && !hasImages ? null : (
        <div className="sticker-stats">
          <div className="sticker-card sticker-stat">
            <span className="sticker-stat-label">{t("fields.send_probability", { defaultValue: "配图概率" })}</span>
            <span className="sticker-stat-value">{`${probability}%`}</span>
            <span className="sticker-stat-sub">{probabilityHint}</span>
          </div>
          <div className="sticker-card sticker-stat">
            <span className="sticker-stat-label">{t("panel.overview.sent", { defaultValue: "本次已发出" })}</span>
            <span className="sticker-stat-value">{String(run.sent || attachment.sent || 0)}</span>
            <span className="sticker-stat-sub">
              {t("panel.overview.run", {
                turns: run.turns || 0,
                attempts: attachment.attempts || 0,
                defaultValue: "{turns} 轮对话 · 选图 {attempts} 次",
              })}
            </span>
          </div>
          <div className="sticker-card sticker-stat">
            <span className="sticker-stat-label">{t("panel.overview.library", { defaultValue: "全部收藏" })}</span>
            <span className="sticker-stat-value">{String(state.counts?.total ?? stickers.length)}</span>
            <span className="sticker-stat-sub">
              {t("panel.overview.library_sub", {
                enabled: state.counts?.enabled ?? 0,
                sent: state.counts?.sent_total ?? 0,
                defaultValue: "可用 {enabled} · 累计发出 {sent}",
              })}
            </span>
          </div>
        </div>
      )}

      {/* 引导在场时，空的“待处理 / 最近发出”只会和引导打架（“一切正常”），先不显示 */}
      {guide && !hasTodo && !recent.length ? null : (
        <div className="sticker-overview-cols">
          {guide && !hasTodo ? null : (
            <section className="sticker-card sticker-overview-todo">
              <div className="sticker-card-head">
                <h2 className="sticker-card-title">{t("panel.overview.todo", { defaultValue: "待处理" })}</h2>
              </div>
              {hasTodo ? (
                <ul className="sticker-todo">
                  {labelRow}
                  {todo.map((item) => (
                    <li key={item.key} className="sticker-todo-row">
                      <span className={`sticker-todo-icon${item.tone ? ` is-${item.tone}` : ""}`} data-icon={item.icon} aria-hidden="true" />
                      <div className="sticker-todo-text">
                        <strong>{item.title}</strong>
                        {item.sub ? <small>{item.sub}</small> : null}
                      </div>
                      {item.action || null}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="sticker-todo-row">
                  <span className="sticker-todo-icon is-ok" data-icon="check" aria-hidden="true" />
                  <div className="sticker-todo-text">
                    <strong>{t("panel.overview.todo.none", { defaultValue: "一切正常，没有要处理的事。" })}</strong>
                  </div>
                </div>
              )}
            </section>
          )}
          {guide && !recent.length ? null : (
            <section className="sticker-card sticker-overview-recent">
              <div className="sticker-card-head">
                <h2 className="sticker-card-title">{t("panel.overview.recent", { defaultValue: "最近发出" })}</h2>
              </div>
              {recent.length ? (
                <div className="sticker-recent">
                  {recent.map((row) => (
                    <RecentThumb key={row.id} surface={surface} row={row} onOpen={() => props.onOpenSticker(row.id)} />
                  ))}
                </div>
              ) : (
                <p className="sticker-muted">{t("panel.overview.recent_none", { defaultValue: "还没有发过图。" })}</p>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

// 放在导出之后：旧版宿主（2026-10 Steam 版）的模块拼接器会把 JSX 闭合标签里的“/”
// 当成正则开头，排在 JSX 后面的 export 就漏剥，整个面板语法错误、显示空白。
function HeroThumb(props: { key?: string; surface: Surface; row?: StickerRow }) {
  return props.row
    ? <HeroImage surface={props.surface} id={props.row.id} />
    : <div className="sticker-hero-thumb" />;
}

function HeroImage(props: { surface: Surface; id: string }) {
  const { preview, boxRef } = useStickerPreview(props.surface, props.id, false, "thumb");
  return (
    <div className="sticker-hero-thumb" ref={boxRef}>
      {preview ? <img src={preview} alt="" /> : null}
    </div>
  );
}

function RecentThumb(props: { key?: string; surface: Surface; row: StickerRow; onOpen: () => void }) {
  const { preview, boxRef } = useStickerPreview(props.surface, props.row.id, false, "thumb");
  const name = props.row.desc || props.row.caption || props.row.id;
  return (
    <div className="sticker-recent-item" ref={boxRef}>
      <button
        type="button"
        aria-label={props.surface.t("panel.tile.open", { name, defaultValue: "查看：{name}" })}
        onClick={props.onOpen}
      >
        {preview ? <img src={preview} alt={name} /> : <span aria-hidden="true">…</span>}
      </button>
    </div>
  );
}
