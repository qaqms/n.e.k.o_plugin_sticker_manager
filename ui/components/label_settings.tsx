// 设置页里的“自动识图”分组（2026-12-04 改版）：导入后要不要自动识别、每天最多识别多少张。
// 上限框改完（失焦或回车）就自动保存；到了上限自动暂停到第二天；免费额度用完同样第二天自动继续。
import { Switch } from "@neko/plugin-ui";
import { useEffect, useState } from "@neko/plugin-ui";
import type { Surface } from "../shared";
import type { LabelControl } from "./label_progress";

const CAP_MIN = 1;
const CAP_MAX = 5000;

export function LabelSettings(props: { surface: Surface; control: LabelControl; disabled?: boolean }) {
  const t = props.surface.t;
  const labeling = props.surface.state?.labeling;
  const configured = Number(labeling?.daily_cap ?? 300);
  const [draft, setDraft] = useState(String(configured));
  useEffect(() => { setDraft(String(configured)); }, [configured]);
  const title = <h2>{t("panel.label.settings_title", { defaultValue: "自动识图" })}</h2>;
  if (!labeling || labeling.status === "unsupported") {
    return (
      <section className="sticker-card sticker-settings-group sticker-label-settings">
        {title}
        <div className="sticker-row">
          <div className="sticker-row-text">
            <span className="sticker-row-hint">
              {t("panel.label.unsupported_sub", { defaultValue: "更新 N.E.K.O 后可用；手动编辑不受影响" })}
            </span>
          </div>
        </div>
      </section>
    );
  }
  const value = Number(draft);
  const valid = Number.isInteger(value) && value >= CAP_MIN && value <= CAP_MAX;
  const busy = !!props.disabled || !!props.control.busy;
  const used = Number(labeling.day_count ?? 0);
  const percent = configured ? Math.min(100, Math.round((used / configured) * 100)) : 0;
  const commit = (raw: string) => {
    const text = String(raw ?? "").trim();
    const next = Number(text);
    setDraft(text);
    if (Number.isInteger(next) && next >= CAP_MIN && next <= CAP_MAX && next !== configured) {
      props.control.run("configure", { daily_cap: next });
    }
  };
  return (
    <section className="sticker-card sticker-settings-group sticker-label-settings">
      {title}
      <div className="sticker-row is-switch">
        <Switch
          checked={labeling.auto_after_import !== false}
          disabled={busy}
          label={t("panel.label.settings_auto", { defaultValue: "导入后自动识图" })}
          onChange={(next: boolean) => { props.control.run("configure", { auto_after_import: !!next }); }}
        />
        <span className="sticker-row-hint">
          {t("panel.label.settings_auto_hint", {
            defaultValue: "用宿主的免费模型补梗义、标签和图中文字；你写过的内容不会被改。",
          })}
        </span>
      </div>
      <div className="sticker-row">
        <div className="sticker-row-text">
          <span className="sticker-row-title">{t("panel.label.settings_cap_title", { defaultValue: "每天最多识别" })}</span>
          <span className="sticker-row-hint">
            {t("panel.label.settings_cap_help", {
              defaultValue: "1–5000 张；到上限自动暂停，第二天继续。一张约 700 token。",
            })}
          </span>
          <div className="sticker-row-meter">
            <div className="sticker-label-bar" role="progressbar" aria-valuemin={0} aria-valuemax={configured} aria-valuenow={used}>
              <i style={{ width: `${percent}%` }} />
            </div>
            <span>
              {t("panel.label.today", { count: used, cap: configured, defaultValue: "今天已用 {count} / {cap}" })}
            </span>
          </div>
          {!valid ? (
            <span className="sticker-row-error" role="alert">
              {t("panel.label.settings_cap_invalid", { defaultValue: "请输入 1–5000 之间的整数" })}
            </span>
          ) : null}
        </div>
        <label className={`sticker-row-control sticker-unit-input${valid ? "" : " is-invalid"}`}>
          <span className="sticker-sr-only">{t("panel.label.settings_cap", { defaultValue: "每天最多识别（张）" })}</span>
          <input
            type="number"
            min={CAP_MIN}
            max={CAP_MAX}
            step={1}
            value={draft}
            aria-invalid={valid ? "false" : "true"}
            disabled={busy}
            onInput={(event: any) => setDraft(String(event.target.value))}
            onChange={(event: any) => commit(String(event.target.value))}
          />
          <span className="sticker-unit">{t("panel.unit.images", { defaultValue: "张" })}</span>
        </label>
      </div>
      {props.control.note ? <p className="sticker-label-note" role="status">{props.control.note}</p> : null}
    </section>
  );
}
