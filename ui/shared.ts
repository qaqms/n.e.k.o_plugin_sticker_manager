// 面板共享层（v0.10.1 拆分）：类型 + 常量 + 纯函数——两处以上都要用的东西。
//
// 为什么单独成文件：`ui/panel.tsx` 曾长到 1924 行，骨架和每一块都焊死在同一文件里；
// 拆分后骨架留在 panel.tsx，可视模块在 ui/components/**，库卡的动作状态在
// library_model.ts，预览子系统在 preview.ts——这里只放**两边都要用**的东西
// （对偶性纪律：两处需要的逻辑只写一遍）。
//
// hosted-tsx 约束照旧适用于本文件：只 import `@neko/plugin-ui` 与相对路径；
// 只用具名导出；门面永远写成 `props.xxx.api` / `surface.api` 的成员访问形态，
// 绝不把它赋给别的标识符（检查器是文本级的，见 DESIGN.md 陷阱 7）。

import { useRef } from "@neko/plugin-ui"
import type { PluginSurfaceProps } from "@neko/plugin-ui"

export type Translate = (key: string, params?: Record<string, unknown>) => string

export type StickerRow = {
  id: string;
  file?: string;
  zone?: string;
  desc?: string;
  tags?: string[];
  disabled?: boolean;
  added_at?: number;
  use_count?: number;
  last_used_at?: number;
  group?: string;
  caption?: string;
  visible_text?: string;
  // 自动识图（第 2 阶段）：排队状态、模型写的字段、主人改过的字段、模型建议的分类。
  label_state?: string;
  label_attempts?: number;
  auto_fields?: string[];
  owner_edited?: string[];
  suggested_group?: string;
};

// 后台识图队列的读数（services/auto_label.py AutoLabeler.snapshot）。
export type LabelingState = {
  status?: string; // idle | running | paused | finished | unsupported
  reason?: string; // user | quota | daily_cap | model | failures | unsupported | pil_unavailable
  queued?: number;
  working_id?: string;
  failed_total?: number;
  run?: { total?: number; done?: number; failed?: number; started_at?: number; finished_at?: number } | null;
  eta_sec?: number;
  day_count?: number;
  daily_cap?: number;
  auto_after_import?: boolean;
  last_error?: string;
};

export type AwarenessState = {
  status?: string;
  target?: string;
  last_inject_at?: number | null;
  min_next_wait_sec?: number;
  // v0.16.0：注入改由用户轮次驱动。driver = "bus"（轮次源活着）| "unavailable"
  // （总线读不通，已退回挂钟）——面板只读展示，旋钮在配置文件里。
  driver?: string;
  inject_mode?: string;
  inject_interval_n?: number;
  min_interval_sec?: number;
  // 攒了几轮（后端挑好的单值：最近注入的那张卡，没注过就取攒得最多的）。
  turns_since?: number;
  turns_since_inject?: Record<string, number>;
};

export type GroupInfo = {
  name: string;
  count?: number;
  desc?: string;
  // J-1：分类住哪个区（后端永远带；全库分类名唯一，zone 只是归属）。
  zone?: string;
};

// J-1：区（分类的上层）。active = 她在用的那个区；非激活区对她整体隐形。
export type ZoneInfo = {
  id: string;
  name: string;
  desc?: string;
  active?: boolean;
  total?: number;
};

// 轮 I（分类优先）：浏览与收图都以分类为单位——一个分类一个区块，
// 收图入口在区块头上（目标分类就是这一块）；`total` 是服务端张数（搜索会筛掉行，
// 但删分类的确认必须摊真实的数）。
export type Section = {
  key: string;
  name: string;
  desc: string;
  rows: StickerRow[];
  total: number;
  // 真正的分类名（只有它能进服务端参数）：`key` 另当 React 键与“未分组”哨兵，
  // 拿它当组名会让一叠语义建在一个字面量上（主人真给分类起名 `__none__` 就撞）。
  group: string;
  editable: boolean;
};

export type RunState = {
  turns?: number;
  tool_calls?: number;
  sent?: number;
  refused?: number;
  last_call?: string;
  last_reason?: string;
  running_sec?: number;
  surface_chars?: number;
  surface_categories?: number;
  surface_tier?: string;
};

export type SelectionRecord = {
  at?: number; role?: string; mood?: string; id?: string; picked?: string; group?: string; status?: string;
};

export type State = {
  enabled?: boolean;
  eager_attachment?: { status?: string; attempts?: number; sent?: number; reply_gap?: number };
  reply_completed?: {
    mode?: string; status?: string; received?: number; attempts?: number; registered?: number; sent?: number;
    fallback_reason?: string;
    // 最近的选图记录（新的在前，重启清空）：只有态度和所选图片，没有聊天内容。
    recent?: SelectionRecord[];
    model_result?: {
      candidate_count?: number; duration_ms?: number; finish_reason?: string;
      output_chars?: number; completion_tokens?: number | null;
      max_tokens?: number; reasoning_tokens?: number | null; has_reasoning?: boolean;
    };
  };
  // v0.14.0：配表情积极度当前档（面板 Select 的回填源）。
  eagerness?: string;
  lanlan?: string;
  // v0.17.1 观测轮：本次运行读数。内存态、重启归零——所以展示位必须写"本次运行"，
  // 摆成"今日累计"就是假账（分母只覆盖开机到现在的这一段）。
  run?: RunState;  counts?: {
    total?: number;
    enabled?: number;
    sent_total?: number;
    groups?: number;
  };
  stickers?: StickerRow[];
  groups?: GroupInfo[];
  // J-1：区的脸面（tab 序）与她的世界窗口。usage/inbox 后端仍发，面板不展示。
  zones?: ZoneInfo[];
  active_zone?: string;
  // 使用台账（新的在前）：概览页“最近发出”只读 ok 且仍在库里的 id。收件箱面板不展示。
  usage?: Array<{ at?: number; id?: string; lanlan?: string; source?: string; ok?: boolean }>;
  awareness?: AwarenessState;
  labeling?: LabelingState;
  config?: {
    cooldown_sec?: number;
    eager_attachment_turns?: number;
    every_reply?: boolean;
    inline_max_bytes?: number;
    catalog_limit_for_model?: number;
    recent_dedup_count?: number;
    probability?: number;
    probability_reuse_sec?: number;
    awareness_enabled?: boolean;
    awareness_interval_sec?: number;
  };
  error_code?: string;
};

export type Surface = PluginSurfaceProps<State>;

// Model gateway failures the user can act on (see core/attachment_selection.py).
export const MODEL_FAILURES = [
  "model_unbound", "model_unavailable", "host_model_unconfigured", "host_model_unsupported",
  "model_quota_exceeded", "model_defaults_incompatible",
];
export const SELECTION_FAILURES = MODEL_FAILURES.concat(["model_timeout", "model_truncated", "invalid_result"]);

// 选图模型只看文字：没有梗义也没有标签的图只剩文件名式的描述，几乎选不中。
export function needsDescription(row: StickerRow): boolean {
  return !String(row.caption || "").trim() && !(row.tags || []).length;
}

// 概览与顶栏共用的选图健康度：一个词说清“插件现在怎么发图、要不要主人动手”。
export function selectionHealth(state: State, t: Translate): {
  tone: "ok" | "warn" | "off";
  label: string;
  sub: string;
  detail: string;
  canTest: boolean;
} {
  const mode = String(state.reply_completed?.mode || "legacy");
  const status = String(state.eager_attachment?.status || "");
  if (!state.enabled) {
    return {
      tone: "off",
      label: t("panel.health.off", { defaultValue: "已关闭" }),
      sub: t("panel.health.off_sub", { defaultValue: "不会发图" }),
      detail: "",
      canTest: false,
    };
  }
  if (mode === "fallback") {
    const reason = String(state.reply_completed?.fallback_reason || "");
    return {
      tone: "warn",
      label: t("panel.health.fallback", { defaultValue: "已降级" }),
      sub: t("panel.health.fallback_sub", { defaultValue: "聊天模型用工具发图" }),
      detail: [
        t("panel.attachment.fallback", {
          defaultValue: "选图模型暂不可用，已改由聊天模型通过工具发图；每 10 分钟自动重试，修好后点“测试选图”可立即恢复。",
        }),
        reason ? t(`panel.selection.status.${reason}`, { defaultValue: reason }) : "",
      ].filter(Boolean).join(" "),
      canTest: true,
    };
  }
  if (mode === "hook" || mode === "pending") {
    if (MODEL_FAILURES.includes(status)) {
      return {
        tone: "warn",
        label: t("panel.health.attention", { defaultValue: "需要处理" }),
        sub: t("panel.health.hook_sub", { defaultValue: "回复后选图" }),
        detail: t(`panel.selection.status.${status}`, { defaultValue: status }),
        canTest: true,
      };
    }
    const ms = Number(state.reply_completed?.model_result?.duration_ms || 0);
    return {
      tone: "ok",
      label: t("panel.health.ok", { defaultValue: "正常" }),
      sub: ms > 0
        ? t("panel.health.hook_last", {
            seconds: (ms / 1000).toFixed(1),
            defaultValue: "回复后选图 · 上次 {seconds} 秒",
          })
        : t("panel.health.hook_sub", { defaultValue: "回复后选图" }),
      detail: "",
      canTest: true,
    };
  }
  return {
    tone: "ok",
    label: t("panel.health.ok", { defaultValue: "正常" }),
    sub: t("panel.health.legacy_sub", { defaultValue: "聊天模型用工具发图" }),
    detail: "",
    canTest: false,
  };
}

// 识图进行中、暂停或刚完成时才需要占位置；空闲时整条不出现。
export function labelingVisible(labeling: LabelingState | undefined): boolean {
  const status = String(labeling?.status || "");
  if (status === "unsupported") return Number(labeling?.queued || 0) > 0;
  return status === "running" || status === "paused" || status === "finished";
}

// 剩余时间说成人话：不到一分钟 / 约 N 分钟 / 约 N 小时。
export function formatEta(t: Translate, seconds: number | undefined): string {
  const value = Number(seconds || 0);
  if (value <= 0) return "";
  if (value < 60) return t("panel.label.eta_soon", { defaultValue: "不到 1 分钟" });
  if (value < 3600) {
    return t("panel.label.eta_min", { minutes: Math.round(value / 60), defaultValue: "约 {minutes} 分钟" });
  }
  return t("panel.label.eta_hour", {
    hours: Math.round(value / 360) / 10,
    defaultValue: "约 {hours} 小时",
  });
}

// 批量通道单次上限：防一次拖几百张把插件子进程堆满 base64；超出部分如实报数。
export const MAX_BATCH_FILES = 64;
// 与 core.catalog.MAX_STICKER_BYTES 同数（iframe 碰不到 Python，跨运行时重复）。
export const MAX_STICKER_BYTES = 8 * 1024 * 1024;

// 长任务（导入/导出/套图包收尾）服务端 timeout=120s，但宿主桥接客户端默认只等 30s
//（runtime.js 实测）——不对齐的话大包导入服务端在继续、面板先报假失败。这些调用显式传 opts。
export const LONG_CALL = { timeoutMs: 120000 };
// 套图包导入收尾（单包可到 4096 张 / 1GiB）：与服务端 import_upload_finish 的 600s 对齐。
export const PACK_IMPORT_CALL = { timeoutMs: 600000 };
// 分块上传单块：服务端一块 ~20ms，但宿主页面/iframe 主线程偶尔会卡住整段（2026-12-03 实测
// 424MB 套图包传到第 21 块，请求根本没出 iframe，30s 后报 "Hosted surface request timed out"）。
// 放宽到 60s，再配合 uploadChunk 的同块重试（服务端认得原样重发的上一块）。
export const UPLOAD_CHUNK_CALL = { timeoutMs: 60000 };
export const UPLOAD_CHUNK_ATTEMPTS = 4;

export function parseBatchTags(value: unknown): string[] {
  const parts = typeof value === "string" ? value.split(/[,，、]/) : Array.isArray(value) ? value : [];
  const tags = parts.filter((tag) => typeof tag === "string").map((tag) => tag.trim())
    .filter((tag) => tag && Array.from(tag).length <= 24);
  return tags.filter((tag, index) =>
    tags.findIndex((other) => other.toLowerCase() === tag.toLowerCase()) === index,
  ).slice(0, 12);
}

// Only a complete error code or a final colon-delimited code is translatable.
// Ordinary host messages must remain readable instead of becoming "action".
export function extractCode(raw: string): string {
  const message = raw.trim();
  const match = message.match(/(?:^|:\s*)([a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/);
  return match ? match[1] : message;
}

export function readAsDataUrl(file: any): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(String(reader.result || ""));
    };
    reader.onerror = () => {
      resolve("");
    };
    reader.readAsDataURL(file);
  });
}

export function formatTime(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return "—";
  return new Date(seconds * 1000).toLocaleString();
}

export function dataUrlToBase64(value: string): string {
  const comma = value.indexOf(",");
  return comma >= 0 ? value.slice(comma + 1) : value;
}

// 动作调用返回信封 `{plugin_id, action_id, result}`，真正的返回值在 `.result`。
export async function callAction(
  surface: Surface,
  actionId: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number },
): Promise<any> {
  try {
    const envelope = await surface.api.call(actionId, args, options);
    return envelope ? envelope.result : null;
  } catch (error) {
    const code = error && typeof error === "object" ? (error as any).code : null;
    if (typeof code === "string" && /^PLUGIN_[A-Z0-9_]+$/.test(code)) {
      throw new Error(code.toLowerCase());
    }
    throw error;
  }
}

// 轮 I：逐图归类只能从已有分类里挑（要新名字请先「新建分类」）。
// 为什么不用输入框：手打一个新名字会静默立一个没说明的隐式分类，
// 把“先分类、后收图”的模型戳穿；选项首位是空值 = 未分组（批量也能把图迁出来）。
// J-1：只列**这个区**的分类——图跟着分类走，选项跨区就会把图捐到别的世界。
export function categoryOptions(
  surface: Surface,
  t: Translate,
  zone: string,
): any[] {
  const listed: GroupInfo[] = (surface.state && surface.state.groups) || [];
  const options: any[] = [
    {
      value: "",
      label: t("panel.group.none", { defaultValue: "未分组" }),
    },
  ];
  listed.forEach((info: GroupInfo) => {
    const name = String((info && info.name) || "");
    if (name && String(info.zone || "") === zone) {
      options.push({ value: name, label: name });
    }
  });
  return options;
}

// 搜索语义：组名/组说明命中→整组都在；否则只留命中的图。
// **轮 I 反转 v0.8.0 的“空区块不出现”**：零张的分类必须显示（否则建完就消失，
// 等于没建）——但仅限“这个分类本来就没图”，搜索筛空的有图分类仍不出现。
export function buildSections(
  stickers: StickerRow[],
  groups: GroupInfo[],
  term: string,
  t: Translate,
  zone: string,
): Section[] {
  const rowMatches = (row: StickerRow): boolean => {
    if (!term) {
      return true;
    }
    const haystack = [
      row.id,
      row.desc || "",
      (row.tags || []).join(" "),
      row.group || "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.indexOf(term) >= 0;
  };
  const sections: Section[] = [];
  // J-1：区块只在**当前区**里长出来：分类按归属筛，图按 zone 筛。
  groups
    .filter((info: GroupInfo) => String(info.zone || "") === zone)
    .forEach((info: GroupInfo) => {
      const catHit =
        !term ||
        `${info.name} ${info.desc || ""}`.toLowerCase().indexOf(term) >= 0;
      const rows = stickers.filter(
        (row) =>
          String(row.zone || "") === zone &&
          row.group === info.name &&
          (catHit || rowMatches(row)),
      );
      const total = info.count ?? 0;
      if (rows.length || (catHit && !total)) {
        sections.push({
          key: info.name,
          name: info.name,
          desc: info.desc || "",
          rows,
          total,
          group: info.name,
          editable: true,
        });
      }
    });
  const ungrouped = stickers.filter(
    (row) => String(row.zone || "") === zone && !row.group && rowMatches(row),
  );
  if (ungrouped.length) {
    sections.push({
      key: "__none__",
      name: t("panel.group.none", { defaultValue: "未分组" }),
      desc: "",
      rows: ungrouped,
      total: ungrouped.length,
      group: "",
      editable: false,
    });
  }
  return sections;
}

// 按依赖缓存一个算出来的值（只靠 useRef，不依赖宿主是否提供 useMemo）。
// 宿主运行时每次 setState 都整页重绘：图墙几百张图的分组若每次重算，缩略图陆续到达时就会一卡一卡。
export function useStableMemo<T>(compute: () => T, deps: unknown[]): T {
  const box = useRef<{ deps: unknown[] | null; value: T | undefined }>({ deps: null, value: undefined });
  const previous = box.current.deps;
  const changed = !previous || previous.length !== deps.length ||
    deps.some((dep, index) => !Object.is(dep, previous[index]));
  if (changed) {
    box.current = { deps: deps.slice(), value: compute() };
  }
  return box.current.value as T;
}
