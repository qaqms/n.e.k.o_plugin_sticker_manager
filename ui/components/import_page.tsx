// 导入页（2026-12-04 五模块改版）：一张大拖放卡，底栏是“放到 [区] / [分类]”和“导入后自动识图”开关；
// 导入完成后结果卡就在下面，识图进度接在里面；最下面两张小卡是导出套图包、体检与修复。
import { Button, Select, Switch } from "@neko/plugin-ui";
import { useState } from "@neko/plugin-ui";
import { useFileDrop } from "../file_drop";
import { categoryOptions } from "../shared";
import type { Surface, ZoneInfo } from "../shared";
import { LabelProgress } from "./label_progress";
import type { LabelControl } from "./label_progress";

export function ImportPage(props: {
  surface: Surface;
  zones: ZoneInfo[];
  view: string;
  activeZone: string;
  disabled?: boolean;
  uploading: boolean;
  zipInputRef: any;
  labelControl: LabelControl;
  lastImport: null | { imported: number; duplicates: number; relabeled?: number; skipped: number; failed: number; queued: number };
  onSwitchZone: (zoneId: string) => void;
  onImportFiles: (files: any, group: string) => void;
  onShowLibrary: () => void;
  onShowFailed?: () => void;
  onGoSettings?: () => void;
  onExport: () => void;
  onRepair: () => void;
}) {
  const t = props.surface.t;
  const labeling = props.surface.state?.labeling;
  const labelSupported = !!labeling && String(labeling.status || "") !== "unsupported";
  const autoLabel = labelSupported && labeling?.auto_after_import !== false;
  const [group, setGroup] = useState("");
  const options = categoryOptions(props.surface, t, props.view);
  const target = options.some((option) => option.value === group) ? group : "";
  const drop = useFileDrop((files) => props.onImportFiles(files, target), !!props.disabled);
  const zoneLabel = (zone: ZoneInfo) => String(zone.name || zone.id) + (zone.id === props.activeZone
    ? t("panel.import.zone_in_use", { defaultValue: " · 猫娘正在用" })
    : "");
  const result = props.lastImport;
  const pick = () => {
    if (!props.disabled && !props.uploading) props.zipInputRef.current?.click();
  };
  return (
    <div className="sticker-import-page">
      <div className="sticker-page-head">
        <div>
          <h1 className="sticker-page-title">{t("panel.import.title", { defaultValue: "导入" })}</h1>
          <p className="sticker-page-sub">
            {t("panel.import.sub", { defaultValue: "把自己存的图片或别人分享的 zip 套图包放进收藏区。" })}
          </p>
        </div>
      </div>
      <section className="sticker-card sticker-drop-card">
        <div
          role="button"
          tabIndex={props.disabled || props.uploading ? -1 : 0}
          aria-disabled={props.disabled || props.uploading ? "true" : "false"}
          className={`sticker-dropzone${drop.dragging ? " is-file-dragging" : ""}`}
          onClick={pick}
          onKeyDown={(event: any) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              pick();
            }
          }}
          {...drop.handlers}
        >
          <span className="sticker-dropzone-icon" data-icon="upload" aria-hidden="true" />
          <strong className="sticker-dropzone-title">
            {props.uploading
              ? t("panel.upload.busy", { defaultValue: "上传中…" })
              : t("panel.import.drop_title", { defaultValue: "把图片或 zip 套图包拖到这里" })}
          </strong>
          <span className="sticker-muted">
            {t("panel.import.drop_hint", {
              defaultValue: "或点击选择文件 · PNG、JPG、GIF、WebP，一次最多 64 张；zip 最多 4096 张、1GiB · 重复的图自动跳过",
            })}
          </span>
        </div>
        <input
          ref={props.zipInputRef}
          type="file"
          accept=".zip,application/zip,image/png,image/jpeg,image/gif,image/webp"
          multiple
          disabled={props.disabled}
          style={{ display: "none" }}
          onChange={(event: any) => {
            props.onImportFiles(event.target && event.target.files, target);
            event.target.value = "";
          }}
        />
        <div className="sticker-drop-bar">
          <span className="sticker-muted">{t("panel.import.put_to", { defaultValue: "放到" })}</span>
          <label className="sticker-drop-select">
            <span className="sticker-sr-only">{t("panel.import.zone_short", { defaultValue: "收藏区" })}</span>
            <Select
              value={props.view}
              disabled={props.disabled}
              options={props.zones.map((zone) => ({ value: zone.id, label: zoneLabel(zone) }))}
              onChange={(next: any) => props.onSwitchZone(String(next ?? ""))}
            />
          </label>
          <span className="sticker-drop-sep" aria-hidden="true">/</span>
          <label className="sticker-drop-select">
            <span className="sticker-sr-only">{t("panel.import.group", { defaultValue: "分类" })}</span>
            <Select
              value={target}
              disabled={props.disabled}
              options={options}
              onChange={(next: any) => setGroup(String(next ?? ""))}
            />
          </label>
          <div className="sticker-drop-auto">
            {labelSupported ? (
              <Switch
                checked={autoLabel}
                disabled={props.disabled || !!props.labelControl.busy}
                label={t("panel.import.auto_label", { defaultValue: "导入后自动识图，补梗义和标签" })}
                onChange={(next: boolean) => { props.labelControl.run("configure", { auto_after_import: !!next }); }}
              />
            ) : (
              <span className="sticker-muted">
                {t("panel.import.auto_label_unsupported", {
                  defaultValue: "当前宿主不支持自动识图，导入后可点开图片手动补。",
                })}
              </span>
            )}
          </div>
        </div>
        <p className="sticker-drop-note">
          {t("panel.import.target_hint", {
            defaultValue: "自带收藏区的套图包会放进它自己的区（没有就新建），不会混进这里。",
          })}
        </p>
      </section>
      {result ? (
        <section className="sticker-card sticker-import-result" aria-live="polite">
          <div className="sticker-import-result-line">
            <span className="sticker-todo-icon is-ok" data-icon="check" aria-hidden="true" />
            <div className="sticker-todo-text">
              <strong>
                {t("panel.import.result", {
                  count: result.imported,
                  duplicates: result.duplicates,
                  defaultValue: "导入了 {count} 张，跳过重复 {duplicates} 张",
                })}
              </strong>
              {result.relabeled ? (
                <small>
                  {t("panel.import.result_relabeled", {
                    count: result.relabeled,
                    defaultValue: "其中 {count} 张更新了标注，你改过的内容没动",
                  })}
                </small>
              ) : null}
              {result.skipped || result.failed ? (
                <small>
                  {t("panel.import.result_sub", {
                    skipped: result.skipped,
                    failed: result.failed,
                    defaultValue: "超限或不支持 {skipped} 张 · 失败 {failed} 张",
                  })}
                </small>
              ) : null}
            </div>
            <Button tone="default" disabled={props.disabled} onClick={props.onShowLibrary}>
              {t("panel.import.go_library", { defaultValue: "在管理里查看" })}
            </Button>
          </div>
          <LabelProgress
            surface={props.surface}
            control={props.labelControl}
            variant="inline"
            disabled={props.disabled}
            onShowFailed={props.onShowFailed}
            onGoSettings={props.onGoSettings}
          />
        </section>
      ) : null}
      <div className="sticker-maintenance">
        <section className="sticker-card sticker-maintenance-card">
          <div className="sticker-maintenance-text">
            <h2 className="sticker-card-title">{t("panel.export.button", { defaultValue: "导出套图包" })}</h2>
            <p className="sticker-muted">
              {t("panel.import.export_hint", {
                defaultValue: "把整个收藏连同梗义、标签、分类打成 zip，用来备份或分享。",
              })}
            </p>
          </div>
          <Button tone="default" disabled={props.disabled} onClick={props.onExport}>
            {t("panel.export.short", { defaultValue: "导出" })}
          </Button>
        </section>
        <section className="sticker-card sticker-maintenance-card">
          <div className="sticker-maintenance-text">
            <h2 className="sticker-card-title">{t("panel.repair.button", { defaultValue: "体检与修复" })}</h2>
            <p className="sticker-muted">
              {t("panel.import.repair_hint", {
                defaultValue: "找出丢失的文件和对不上的记录，能修的自动修好。",
              })}
            </p>
          </div>
          <Button tone="default" disabled={props.disabled} onClick={props.onRepair}>
            {t("panel.repair.short", { defaultValue: "开始体检" })}
          </Button>
        </section>
      </div>
    </div>
  );
}
