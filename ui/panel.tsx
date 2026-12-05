// Hosted TSX 面板骨架（0.9.7 重构）：概览 / 图库 / 导入 / 设置 四个标签页。
// 图库是“左侧目录 + 中间网格 + 右侧详情”：宽面板里详情摆在网格旁边，
// 窄面板里详情替换图库工作区（浏览条件与选择都留在 library_model 里，不随详情卸载）。
import {
  Alert,
  Button,
  EmptyState,
  Page,
  SegmentedControl,
  Stack,
  StatusBadge,
  Switch,
  Text,
  useEffect,
  useElementSize,
  useRef,
  useState,
} from "@neko/plugin-ui";
import { AwarenessCard } from "./components/awareness_card";
import { BatchBar } from "./components/batch_bar";
import { CategoryNav, FAILED_FILTER, MISSING_FILTER } from "./components/category_nav";
import { CategorySection } from "./components/category_section";
import { FocusCard } from "./components/focus_card";
import { ImportPage } from "./components/import_page";
import { MarketPage } from "./components/market_page";
import { LABEL_POLL_MS, LabelProgress, useLabelControl } from "./components/label_progress";
import { LabelSettings } from "./components/label_settings";
import { LibraryToolbar } from "./components/library_toolbar";
import { OverviewPage } from "./components/overview";
import { ZoneBar } from "./components/zone_bar";
import { useLibraryModel } from "./library_model";
import { useMarketModel } from "./market_model";
import { useFileDrop } from "./file_drop";
import { buildSections, callAction, extractCode, needsDescription, selectionHealth, useStableMemo } from "./shared";
import type { Surface } from "./shared";

// 图墙每批画多少格（宽屏一屏约 40–60 格，留两三屏的余量）。
const TILE_PAGE = 120;

// 面板宽到能并排放下目录、网格和详情时，详情才摆到旁边。
const SIDE_DETAIL_MIN_WIDTH = 960;
const MIN_REAL_WIDTH = 200;

// 模块页签与卡片里的线条图标：宿主渲染器不支持 <svg> 元素，用 CSS 遮罩画（currentColor 着色，深浅色都跟着走）。
// 源码里不能出现“<”+“/”或“/”+“>”连写（旧宿主模块拼接器会把它当正则开头，见 tests/test_hosted_ui_module_layout.py），
// 所以图形用小写法描述，运行时再拼成 SVG：path:d | circle:cx,cy,r | rect:x,y,w,h（圆角 1.5）。
const SELF_CLOSE = "/" + ">";
const SHAPE = (spec: string) => {
  const kind = spec.slice(0, spec.indexOf(":"));
  const arg = spec.slice(spec.indexOf(":") + 1);
  const n = arg.split(",");
  if (kind === "circle") return `<circle cx='${n[0]}' cy='${n[1]}' r='${n[2]}'${SELF_CLOSE}`;
  if (kind === "rect") return `<rect x='${n[0]}' y='${n[1]}' width='${n[2]}' height='${n[3]}' rx='1.5'${SELF_CLOSE}`;
  return `<path d='${arg}'${SELF_CLOSE}`;
};
const ICON = (...shapes: string[]) =>
  `url("data:image/svg+xml;utf8,<svg xmlns='http:${"/"}${"/"}www.w3.org${"/"}2000${"/"}svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${shapes.map(SHAPE).join("")}<${"/"}svg>")`;
const ICONS: Record<string, string> = {
  home: ICON("path:M3 11l9-7 9 7", "path:M5 10v10h14V10"),
  store: ICON("path:M4 8h16l-1.5 4h-13z", "path:M5.5 12v8h13v-8", "path:M10 20v-4h4v4", "path:M7 8l1-4h8l1 4"),
  grid: ICON("rect:3.5,3.5,7,7", "rect:13.5,3.5,7,7", "rect:3.5,13.5,7,7", "rect:13.5,13.5,7,7"),
  import: ICON("path:M12 4v11", "path:M7 10l5 5 5-5", "path:M4 20h16"),
  upload: ICON("path:M12 16V5", "path:M7 10l5-5 5 5", "path:M4 20h16"),
  gear: ICON("circle:12,12,3", "path:M12 2.5v2.5M12 19v2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M2.5 12H5M19 12h2.5M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8"),
  refresh: ICON("path:M20 11a8 8 0 1 0-2.3 5.7", "path:M20 4v7h-7"),
  clock: ICON("circle:12,12,8.5", "path:M12 7.5V12l3 2"),
  lines: ICON("path:M5 7h14M5 12h10M5 17h7"),
  alert: ICON("circle:12,12,8.5", "path:M12 8v4.5", "path:M12 16h.01"),
  power: ICON("path:M12 3.5v8", "path:M7 6.5a7 7 0 1 0 10 0"),
  check: ICON("path:M5 12.5l4.5 4.5L19 7.5"),
  box: ICON("path:M4 8l8-4 8 4v8l-8 4-8-4z", "path:M4 8l8 4 8-4M12 12v8"),
  tool: ICON("path:M14.5 5.5a4 4 0 0 0 4.9 4.9L20 11l-9 9-3.5.5L8 17l9-9"),
};
const TAB_ICONS = ["home", "store", "grid", "import", "gear"];

const PANEL_STYLES = `
.sticker-page { max-width:1280px; margin:0 auto; }
.sticker-panel { display:grid; gap:18px; min-width:0; }
.sticker-panel * { letter-spacing:0; }
.sticker-panel .neko-button { border-radius:8px; box-shadow:none; font-size:13px; white-space:normal; overflow-wrap:anywhere; }
${Object.keys(ICONS).map((name) => `.sticker-panel [data-icon="${name}"] { --sticker-icon:${ICONS[name]}; }`).join("\n")}
${TAB_ICONS.map((name, index) => `.sticker-nav .neko-segmented-button:nth-child(${index + 1}) { --sticker-icon:${ICONS[name]}; }`).join("\n")}
.sticker-icon,.sticker-nav .neko-segmented-button::before,.sticker-icon-button::before,.sticker-todo-icon::before,.sticker-dropzone-icon::before { content:""; display:inline-block; flex:none; width:16px; height:16px; background:currentColor; -webkit-mask:var(--sticker-icon) center / contain no-repeat; mask:var(--sticker-icon) center / contain no-repeat; }
.sticker-card { background:var(--surface-strong); border:1px solid var(--border); border-radius:16px; min-width:0; }
.sticker-card-title { margin:0; font-size:15px; line-height:1.5; font-weight:700; }
.sticker-page-head { display:flex; align-items:flex-end; justify-content:space-between; flex-wrap:wrap; gap:8px 16px; min-width:0; }
.sticker-page-title { margin:0; font-size:20px; line-height:1.4; font-weight:700; }
.sticker-page-sub { margin:2px 0 0; font-size:13px; color:var(--muted); }
.sticker-icon-button.neko-button { width:34px; height:34px; padding:0; display:inline-flex; align-items:center; justify-content:center; }
.sticker-panel .neko-switch .neko-checkbox { -webkit-appearance:none; appearance:none; position:relative; flex:none; width:40px; height:24px; margin:0; border:0; border-radius:999px; background:rgba(148,163,184,.5); cursor:pointer; transition:background 150ms ease; }
.sticker-panel .neko-switch .neko-checkbox::after { content:""; position:absolute; top:3px; left:3px; width:18px; height:18px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(15,23,42,.2); transition:left 150ms ease; }
.sticker-panel .neko-switch .neko-checkbox:checked { background:var(--primary); }
.sticker-panel .neko-switch .neko-checkbox:checked::after { left:19px; }
.sticker-panel .neko-switch .neko-checkbox:disabled { opacity:.55; cursor:default; }
.sticker-panel .neko-button[data-tone="default"] { color:var(--text); background:transparent; border-color:var(--border); }
.sticker-panel .neko-button.is-pressed { background:var(--primary); border-color:var(--primary); color:#fff; }
.sticker-panel .neko-button:hover { transform:none; box-shadow:none; }
.sticker-panel .neko-input,.sticker-panel .neko-select { max-width:100%; border-radius:6px; }
.sticker-panel .neko-field { min-width:0; }
.sticker-panel .neko-text { overflow-wrap:anywhere; }
.sticker-panel :is(button,summary,input,select):focus-visible { outline:2px solid var(--primary); outline-offset:2px; }
.sticker-sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
.sticker-muted { margin:0; font-size:12px; color:var(--muted); line-height:1.6; }
.sticker-header-status { display:flex; align-items:center; flex-wrap:wrap; gap:8px 12px; font-size:12px; color:var(--muted); }
/* 2026-12-05 面板改版：五个模块（概览 / 市场 / 管理 / 导入 / 设置）放进一条白色胶囊导航，右侧一枚状态标签 */
.sticker-navbar { display:flex; align-items:center; flex-wrap:wrap; gap:4px 12px; padding:4px; background:var(--surface-strong); border:1px solid var(--border); border-radius:12px; min-width:0; }
.sticker-nav.neko-segmented { width:auto; flex:1 1 auto; display:flex; gap:2px; padding:0; border:0; border-radius:0; background:transparent; overflow-x:auto; min-width:0; }
.sticker-nav .neko-segmented-button { flex:0 0 auto; display:inline-flex; align-items:center; gap:7px; padding:7px 14px; border:0; border-radius:8px; background:transparent; color:var(--muted); font-size:14px; box-shadow:none; }
.sticker-nav .neko-segmented-button:hover { color:var(--text); background:rgba(148,163,184,.12); }
.sticker-nav .neko-segmented-button.is-active { background:rgba(64,158,255,.12); color:var(--primary); font-weight:600; box-shadow:none; }
.sticker-navbar .sticker-header-status { margin-left:auto; padding:0 6px; }
/* market */
.sticker-market-page { display:flex; flex-direction:column; gap:16px; min-width:0; }
.sticker-market-tools { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sticker-market-filter.neko-segmented { width:auto; display:flex; gap:2px; padding:3px; border:0; border-radius:10px; background:rgba(148,163,184,.16); }
.sticker-market-filter .neko-segmented-button { flex:0 0 auto; padding:4px 12px; border:0; border-radius:8px; background:transparent; color:var(--muted); font-size:13px; box-shadow:none; }
.sticker-market-filter .neko-segmented-button.is-active { background:var(--surface-strong); color:var(--text); font-weight:600; box-shadow:0 1px 2px rgba(15,23,42,.08); }
.sticker-market-via { margin:0; font-size:12px; color:var(--muted); }
.sticker-market-note { margin:0; font-size:13px; }
.sticker-market-error { margin:0; font-size:13px; color:var(--danger); }
.sticker-market-list { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr)); gap:16px; }
.sticker-market-card { display:flex; flex-direction:column; overflow:hidden; }
.sticker-market-card.is-running { border-color:rgba(64,158,255,.55); }
.sticker-market-art { position:relative; aspect-ratio:4 / 3; display:flex; align-items:center; justify-content:center; background:rgba(148,163,184,.12); }
.sticker-market-cover { width:72%; height:86%; object-fit:contain; }
.sticker-market-flag { position:absolute; top:10px; left:10px; padding:1px 10px; border-radius:999px; border:1px solid var(--border); background:var(--surface-strong); color:var(--muted); font-size:12px; font-weight:600; }
.sticker-market-flag.is-using { border-color:transparent; background:var(--success); color:#fff; }
.sticker-market-body { flex:1; display:flex; flex-direction:column; gap:6px; padding:14px 16px 16px; min-width:0; }
.sticker-market-name { margin:0; font-size:16px; line-height:1.4; font-weight:700; }
.sticker-market-meta,.sticker-market-routes { font-size:12px; color:var(--muted); }
.sticker-market-desc { margin:0; font-size:13px; line-height:1.55; color:var(--muted); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.sticker-market-credits { font-size:12px; color:var(--muted); }
.sticker-market-credits > summary { width:fit-content; cursor:pointer; }
.sticker-market-credits p { margin:6px 0 0; line-height:1.55; overflow-wrap:anywhere; }
.sticker-market-progress { display:flex; flex-direction:column; gap:4px; }
.sticker-market-progress .sticker-label-bar { flex:none; height:6px; }
.sticker-market-stage { font-size:12px; color:var(--primary); font-weight:600; }
.sticker-market-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:auto; padding-top:6px; }
.sticker-market-page.is-compact .sticker-market-list { grid-template-columns:repeat(auto-fill,minmax(min(100%,200px),1fr)); gap:12px; }
.sticker-market-page.is-compact .sticker-market-art { aspect-ratio:16 / 10; }
.sticker-section-title { margin:0; font-size:15px; line-height:1.5; }
.sticker-sticky { position:sticky; top:0; z-index:3; display:grid; gap:8px; padding:8px 0; background:var(--bg); border-bottom:1px solid var(--border); min-width:0; }
.sticker-feedback { display:flex; align-items:center; flex-wrap:wrap; gap:8px; font-size:13px; min-width:0; }
.sticker-feedback .neko-text { max-height:72px; overflow:auto; font-size:13px; }
.sticker-select-hint { margin:0; font-size:13px; color:var(--muted); }
.sticker-block { display:grid; gap:10px; min-width:0; padding-top:14px; border-top:1px solid var(--border); }
.sticker-block-head { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 12px; justify-content:space-between; }
/* overview */
.sticker-overview { display:grid; gap:16px; min-width:0; }
.sticker-hero { display:flex; align-items:center; flex-wrap:wrap; gap:16px 24px; padding:22px 26px; }
.sticker-hero-stack { display:flex; flex:none; }
.sticker-hero-thumb { width:68px; height:68px; box-sizing:border-box; border:3px solid var(--surface-strong); border-radius:16px; overflow:hidden; background:rgba(148,163,184,.14); display:flex; align-items:center; justify-content:center; color:var(--muted); }
.sticker-hero-thumb + .sticker-hero-thumb { margin-left:-22px; }
.sticker-hero-thumb img { width:100%; height:100%; object-fit:cover; display:block; }
.sticker-hero-body { flex:1 1 240px; display:grid; gap:2px; min-width:0; }
.sticker-hero-kicker,.sticker-hero-meta { font-size:13px; color:var(--muted); overflow-wrap:anywhere; }
.sticker-hero-name { margin:0; font-size:22px; line-height:1.35; font-weight:700; overflow-wrap:anywhere; }
.sticker-hero-meta.is-warn { color:var(--warning); }
.sticker-hero-actions { display:flex; align-items:center; flex-wrap:wrap; gap:10px; }
.sticker-power { display:inline-flex; align-items:center; gap:10px; padding:7px 10px 7px 14px; border:1px solid var(--border); border-radius:10px; background:var(--surface-strong); color:var(--text); font:inherit; font-size:13px; font-weight:600; cursor:pointer; }
.sticker-power.is-on { border-color:var(--primary); background:var(--primary); color:#fff; }
.sticker-power:disabled { opacity:.6; cursor:default; }
.sticker-power-knob { display:flex; justify-content:flex-start; width:34px; height:20px; box-sizing:border-box; padding:2px; border-radius:999px; background:rgba(148,163,184,.45); }
.sticker-power.is-on .sticker-power-knob { justify-content:flex-end; background:rgba(255,255,255,.35); }
.sticker-power-knob::after { content:""; width:16px; height:16px; border-radius:50%; background:#fff; }
.sticker-stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr)); gap:14px; }
.sticker-stat { display:grid; gap:2px; align-content:start; padding:14px 20px; min-width:0; }
.sticker-stat-label { font-size:13px; color:var(--muted); }
.sticker-stat-value { font-size:26px; font-weight:700; line-height:1.35; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.sticker-stat-sub { font-size:12px; color:var(--muted); overflow-wrap:anywhere; }
.sticker-overview-cols { display:flex; flex-wrap:wrap; align-items:stretch; gap:14px; min-width:0; }
.sticker-overview-todo { flex:3 1 420px; display:grid; align-content:start; gap:2px; padding:18px 22px; }
.sticker-overview-recent { flex:2 1 280px; display:grid; align-content:start; gap:12px; padding:18px 22px; }
.sticker-card-head { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:4px 12px; }
.sticker-todo { display:grid; list-style:none; margin:0; padding:0; min-width:0; }
.sticker-todo-row { display:flex; align-items:center; flex-wrap:wrap; gap:10px 14px; padding:12px 0; border-bottom:1px solid var(--border); min-width:0; font-size:13px; }
.sticker-todo-row:last-child { border-bottom:0; padding-bottom:4px; }
.sticker-todo-icon { flex:none; width:34px; height:34px; border-radius:10px; display:flex; align-items:center; justify-content:center; background:rgba(64,158,255,.12); color:var(--primary); }
.sticker-todo-icon.is-warn { background:rgba(230,162,60,.14); color:var(--warning); }
.sticker-todo-icon.is-danger { background:rgba(245,108,108,.13); color:var(--danger); }
.sticker-todo-icon.is-ok { background:rgba(103,194,58,.14); color:var(--success); }
.sticker-todo-text { flex:1 1 220px; display:grid; gap:2px; min-width:0; }
.sticker-todo-text strong { font-weight:600; overflow-wrap:anywhere; }
.sticker-todo-text small { font-size:12px; color:var(--muted); overflow-wrap:anywhere; }
.sticker-todo-text .sticker-label-bar { flex:none; width:100%; height:6px; margin-top:6px; }
.sticker-todo-actions { display:flex; flex-wrap:wrap; gap:6px; }
.sticker-todo-actions .neko-button { padding:5px 12px; font-size:12px; }
.sticker-recent { display:grid; grid-template-columns:repeat(auto-fill,minmax(64px,1fr)); gap:10px; }
.sticker-recent-item { aspect-ratio:1; border-radius:12px; overflow:hidden; background:rgba(148,163,184,.12); }
.sticker-recent-item button { width:100%; height:100%; padding:0; border:0; background:transparent; cursor:pointer; display:flex; align-items:center; justify-content:center; color:var(--muted); }
.sticker-recent-item img { width:100%; height:100%; object-fit:cover; display:block; }
/* auto label */
.sticker-label-strip { display:flex; align-items:center; flex-wrap:wrap; gap:8px 12px; padding:8px 12px; border:1px solid var(--border); border-radius:8px; min-width:0; font-size:13px; }
.sticker-label-strip.is-running { border-color:var(--primary); }
.sticker-label-strip.is-paused { border-color:var(--warning); }
.sticker-label-strip.is-halt { border-color:var(--warning); background:rgba(232,162,58,.10); }
.sticker-label-strip.is-done { border-color:var(--success); background:rgba(92,199,119,.10); }
.sticker-label-title { font-weight:600; overflow-wrap:anywhere; }
.sticker-label-meta { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
.sticker-label-bar { flex:1 1 140px; min-width:100px; height:8px; border-radius:999px; background:var(--surface); overflow:hidden; }
.sticker-label-bar > i { display:block; height:100%; border-radius:999px; background:var(--primary); transition:width 300ms ease; }
.sticker-label-strip.is-paused .sticker-label-bar > i,.sticker-label-card.is-paused .sticker-label-bar > i { background:var(--warning); }
.sticker-label-actions { display:flex; flex-wrap:wrap; gap:6px; margin-left:auto; }
.sticker-label-actions .neko-button { padding:4px 10px; font-size:12px; }
.sticker-label-note { margin:0; flex-basis:100%; font-size:12px; color:var(--danger); }
.sticker-label-card { display:grid; grid-template-columns:auto minmax(0,1fr); gap:14px; align-items:center; padding:14px 16px; border:1px solid var(--primary); border-radius:10px; min-width:0; }
.sticker-label-card.is-paused,.sticker-label-card.is-halt { border-color:var(--warning); }
.sticker-label-card.is-done { border-color:var(--success); }
.sticker-label-card-body { display:grid; gap:8px; min-width:0; grid-column:-2 / -1; }
.sticker-label-card .sticker-label-bar { flex:none; height:10px; }
.sticker-label-card .sticker-label-actions { margin-left:0; }
.sticker-label-now { width:76px; height:76px; border-radius:8px; border:2px solid var(--primary); overflow:hidden; display:flex; align-items:center; justify-content:center; background:var(--surface); color:var(--muted); }
.sticker-label-now img { width:100%; height:100%; object-fit:scale-down; display:block; }
.sticker-label-nums { display:flex; flex-wrap:wrap; gap:4px 16px; font-size:12px; color:var(--muted); font-variant-numeric:tabular-nums; }
/* library */
.sticker-library { display:grid; gap:12px; min-width:0; }
.sticker-library-body { display:grid; grid-template-columns:200px minmax(0,1fr); grid-template-areas:"nav head" "nav browse"; grid-template-rows:auto 1fr; gap:12px 16px; align-items:start; min-width:0; }
.sticker-library.has-detail .sticker-library-body { grid-template-columns:200px minmax(0,1fr) minmax(280px,340px); grid-template-areas:"nav head detail" "nav browse detail"; }
.sticker-library-body > .sticker-sidebar,.sticker-library-body > .sticker-catnav { grid-area:nav; }
.sticker-library-body > .sticker-zonehead-wrap { grid-area:head; }
.sticker-library-body > .sticker-browse { grid-area:browse; }
.sticker-library-body > .sticker-detail-col { grid-area:detail; }
.sticker-catnav { display:grid; gap:2px; align-content:start; position:sticky; top:0; max-height:100vh; overflow:auto; padding-right:4px; min-width:0; }
.sticker-nav-item { display:flex; justify-content:space-between; align-items:center; gap:8px; width:100%; padding:6px 8px; border:0; border-radius:6px; background:transparent; color:var(--text); font:inherit; font-size:13px; line-height:1.4; text-align:left; cursor:pointer; }
.sticker-nav-item:hover { background:var(--surface); }
.sticker-nav-item[aria-current="true"] { background:var(--surface); color:var(--primary); font-weight:600; }
.sticker-nav-item.is-attention .sticker-nav-name { color:var(--warning); }
.sticker-nav-item.is-danger .sticker-nav-name { color:var(--danger); }
.sticker-nav-item.is-create { color:var(--muted); }
.sticker-nav-item:disabled { opacity:.5; cursor:default; }
.sticker-nav-name { min-width:0; overflow-wrap:anywhere; }
.sticker-nav-count { flex-shrink:0; font-size:11px; color:var(--muted); font-variant-numeric:tabular-nums; }
.sticker-browse { display:grid; gap:14px; min-width:0; align-content:start; }
.sticker-browse.is-file-dragging,.sticker-category.is-file-dragging,.sticker-dropzone.is-file-dragging { outline:2px dashed var(--primary); outline-offset:4px; background:var(--surface); }
.sticker-detail-col { position:sticky; top:0; max-height:100vh; overflow:auto; padding:16px; background:var(--surface-strong); border:1px solid var(--border); border-radius:16px; min-width:0; box-sizing:border-box; }
.sticker-sidebar { display:grid; gap:2px; align-content:start; position:sticky; top:0; max-height:100vh; overflow:auto; padding:10px; background:var(--surface-strong); border:1px solid var(--border); border-radius:14px; min-width:0; box-sizing:border-box; }
.sticker-sidebar .sticker-catnav { position:static; max-height:none; overflow:visible; padding-right:0; }
.sticker-zonelist { display:grid; gap:2px; padding-bottom:10px; margin-bottom:6px; border-bottom:1px solid var(--border); min-width:0; }
.sticker-side-title { margin:4px 8px 2px; font-size:12px; font-weight:600; color:var(--muted); }
.sticker-side-hint { margin:0 8px 4px; font-size:11px; color:var(--muted); }
.sticker-zone-item { justify-content:flex-start; }
.sticker-zone-item .sticker-nav-name { flex:1; }
.sticker-zone-dot { flex:none; width:8px; height:8px; border-radius:50%; border:1.5px solid var(--border); }
.sticker-zone-dot.is-live { border-color:var(--success); background:var(--success); }
.sticker-newform { display:grid; gap:6px; padding:8px; margin:2px 0; border:1px solid var(--primary); border-radius:8px; min-width:0; }
.sticker-newform .neko-input { width:100%; }
.sticker-newform-actions { display:flex; justify-content:flex-end; gap:6px; }
.sticker-newform-actions .neko-button { padding:4px 10px; font-size:12px; }
.sticker-zonehead-wrap { display:grid; gap:6px; padding-bottom:10px; border-bottom:1px solid var(--border); min-width:0; }
.sticker-zonehead { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; min-width:0; }
.sticker-zonehead-name { margin:0; font-size:18px; line-height:1.4; overflow-wrap:anywhere; min-width:0; }
.sticker-zonehead-sub { font-size:13px; color:var(--muted); }
.sticker-zonehead-desc { margin:0; font-size:13px; color:var(--muted); overflow-wrap:anywhere; }
.sticker-zone-live { padding:1px 10px; border-radius:999px; font-size:12px; font-weight:600; color:var(--success); background:rgba(92,199,119,.14); }
.sticker-zone-select { display:none; flex:1 1 200px; min-width:0; }
.sticker-zone-select .neko-select { width:100%; }
.sticker-zonehead .sticker-zone-more { width:auto; margin-left:auto; }
.sticker-zone-more > summary { list-style:none; display:flex; align-items:center; justify-content:center; width:30px; height:30px; padding:0; border-radius:8px; color:var(--muted); font-size:18px; line-height:1; }
.sticker-zone-more > summary::-webkit-details-marker { display:none; }
.sticker-zone-more > summary:hover,.sticker-zone-more[open] > summary { background:rgba(148,163,184,.16); color:var(--text); }
.sticker-zonehead .sticker-zone-more[open] { width:100%; }
.sticker-zone-more[open] > summary { margin-left:auto; }
.sticker-toolbar { display:grid; gap:10px; min-width:0; }
.sticker-search { display:grid; grid-template-columns:minmax(0,1fr) auto auto; align-items:center; gap:8px; }
.sticker-search .neko-input { height:38px; border-radius:10px; }
.sticker-search .neko-button { height:38px; padding:0 14px; border-radius:10px; }
.sticker-search > * { min-width:0; }
.sticker-category { display:grid; gap:8px; min-width:0; }
.sticker-category + .sticker-category { padding-top:14px; }
.sticker-category-header { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.sticker-category-name { flex:1 1 160px; min-width:0; margin:0; font-size:15px; line-height:1.5; font-weight:700; overflow-wrap:anywhere; display:flex; align-items:baseline; gap:8px; }
.sticker-category-count { font-size:12px; font-weight:400; color:var(--muted); font-variant-numeric:tabular-nums; }
.sticker-category-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.sticker-category-actions .neko-button { padding:5px 10px; font-size:12px; }
.sticker-category-desc { margin:-4px 0 0; font-size:12px; line-height:1.6; color:var(--muted); overflow-wrap:anywhere; }
.sticker-category-desc.is-empty { font-style:italic; }
/* 收起来的操作菜单（分类“⋯”）：点开浮在标题行右下 */
.sticker-kebab { position:relative; }
.sticker-kebab > summary { list-style:none; display:flex; align-items:center; justify-content:center; width:30px; height:30px; border-radius:8px; color:var(--muted); font-size:18px; line-height:1; cursor:pointer; }
.sticker-kebab > summary::-webkit-details-marker { display:none; }
.sticker-kebab > summary:hover,.sticker-kebab[open] > summary { background:rgba(148,163,184,.16); color:var(--text); }
.sticker-kebab-menu { position:absolute; right:0; top:34px; z-index:6; display:grid; gap:2px; min-width:150px; padding:6px; background:var(--surface-strong); border:1px solid var(--border); border-radius:12px; box-shadow:var(--shadow-soft); }
.sticker-kebab-menu .neko-button { width:100%; justify-content:flex-start; text-align:left; border-color:transparent !important; background:transparent; padding:7px 10px; }
.sticker-kebab-menu .neko-button:hover { background:rgba(148,163,184,.14); }
.sticker-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,112px),1fr)); gap:10px; min-width:0; }
.sticker-more { display:flex; justify-content:center; padding:12px 0 4px; }
.sticker-grid > * { width:100%; max-width:176px; min-width:0; }
.sticker-tile { transition:border-color 120ms ease,background 120ms ease; }
.sticker-tile:hover { border-color:var(--primary) !important; }
.sticker-field-mark { padding:0 6px; border-radius:4px; font-size:11px; font-weight:600; line-height:18px; background:var(--surface); color:var(--muted); }
.sticker-field-mark.is-auto { background:rgba(122,90,245,.16); color:#7a5af5; }
.sticker-suggest { display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:8px 12px; border-radius:8px; background:rgba(122,90,245,.10); font-size:13px; min-width:0; }
.sticker-suggest > span { flex:1 1 160px; min-width:0; overflow-wrap:anywhere; }
.sticker-suggest .neko-button { padding:4px 10px; font-size:12px; }
.sticker-tile-label { position:absolute; top:4px; left:4px; z-index:1; padding:0 5px; border-radius:4px; font-size:11px; font-weight:600; line-height:18px; pointer-events:none; }
.sticker-tile-label.is-queued { background:var(--bg); color:var(--muted); border:1px solid var(--border); }
.sticker-tile-label.is-working { background:var(--primary); color:#fff; }
.sticker-tile-label.is-failed { background:var(--danger); color:#fff; }
.sticker-tile-label.is-auto { background:rgba(122,90,245,.16); color:#7a5af5; }
.sticker-menu { width:100%; min-width:0; }
.sticker-menu > summary { width:fit-content; padding:6px 2px; color:var(--muted); cursor:pointer; font-size:13px; }
.sticker-menu[open] > summary { color:var(--text); }
.sticker-menu-body { display:grid; gap:10px; padding:8px 0 0; min-width:0; }
.sticker-menu-actions { display:flex; flex-wrap:wrap; gap:8px; }
.sticker-collection-count { margin:0; font-size:12px; color:var(--muted); line-height:1.6; }
.sticker-batch { display:grid; gap:6px; min-width:0; }
.sticker-batch-main { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:8px; align-items:center; }
.sticker-batch-move { display:grid; grid-template-columns:minmax(0,1fr) auto auto; gap:6px; min-width:0; align-items:center; }
.sticker-batch .neko-button { padding:7px 10px; font-size:12px; }
.sticker-batch-count { margin:0; font-size:13px; line-height:1.5; overflow-wrap:anywhere; }
.sticker-batch-more { max-height:min(220px,40vh); overflow:auto; padding:8px 0 0; }
.sticker-batch .sticker-menu > summary { padding:4px 2px; }
/* guide（概览新手引导） */
.sticker-guide { display:grid; gap:14px; padding:20px 24px; min-width:0; }
.sticker-guide-title { margin:0; font-size:18px; line-height:1.5; font-weight:700; }
.sticker-steps { list-style:none; margin:0; padding:0; display:grid; gap:10px; min-width:0; }
.sticker-step { display:grid; grid-template-columns:28px minmax(0,1fr); gap:12px; padding:14px 16px; border:1px solid var(--border); border-radius:12px; min-width:0; }
.sticker-step.is-current { border-color:var(--primary); background:rgba(64,158,255,.04); }
.sticker-step.is-done { padding-top:10px; padding-bottom:10px; }
.sticker-step.is-done .sticker-step-num { color:var(--success); background:rgba(103,194,58,.14); }
.sticker-step-num { width:28px; height:28px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:13px; color:var(--primary); background:rgba(64,158,255,.12); }
.sticker-step-body { display:grid; gap:8px; min-width:0; }
/* import */
.sticker-import-page { display:flex; flex-direction:column; gap:16px; min-width:0; }
.sticker-drop-card { display:flex; flex-direction:column; overflow:hidden; }
.sticker-dropzone { display:flex; flex-direction:column; align-items:center; gap:10px; margin:16px; padding:40px 24px; text-align:center; border:1.5px dashed rgba(64,158,255,.6); border-radius:14px; background:rgba(64,158,255,.04); color:var(--text); cursor:pointer; min-width:0; transition:background 150ms ease,border-color 150ms ease; }
.sticker-dropzone:hover { background:rgba(64,158,255,.08); border-color:var(--primary); }
.sticker-dropzone[aria-disabled="true"] { opacity:.6; cursor:default; }
.sticker-dropzone .sticker-muted { font-size:13px; color:var(--muted); }
.sticker-dropzone-title { font-size:17px; font-weight:700; }
.sticker-dropzone-icon { width:56px; height:56px; border-radius:16px; display:flex; align-items:center; justify-content:center; background:rgba(64,158,255,.12); color:var(--primary); }
.sticker-dropzone-icon::before { width:26px; height:26px; }
.sticker-drop-bar { display:flex; align-items:center; flex-wrap:wrap; gap:10px 12px; padding:14px 20px; border-top:1px solid var(--border); background:var(--surface); font-size:13px; }
.sticker-drop-select { display:flex; min-width:0; flex:0 1 220px; }
.sticker-drop-select .neko-select { width:100%; min-width:0; height:34px; border-radius:10px; font-size:13px; }
.sticker-drop-sep { color:var(--muted); }
.sticker-drop-auto { margin-left:auto; display:flex; align-items:center; min-width:0; }
.sticker-drop-note { margin:0; padding:0 20px 14px; background:var(--surface); font-size:12px; color:var(--muted); }
.sticker-import-result { display:grid; gap:10px; padding:16px 20px; border-color:rgba(103,194,58,.55); }
.sticker-import-result-line { display:flex; flex-wrap:wrap; align-items:center; gap:10px 14px; min-width:0; }
.sticker-maintenance { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr)); gap:16px; }
.sticker-maintenance-card { display:flex; align-items:center; gap:14px; padding:18px 20px; }
.sticker-maintenance-text { flex:1; display:grid; gap:2px; min-width:0; }
.sticker-maintenance-text .sticker-muted { font-size:12px; }
/* settings */
.sticker-settings-page { display:flex; flex-direction:column; gap:16px; width:100%; max-width:760px; margin:0 auto; min-width:0; }
.sticker-save-hint { font-size:12px; color:var(--muted); }
.sticker-settings-group { padding:4px 24px; }
.sticker-settings-group > h2 { margin:16px 0 0; font-size:13px; font-weight:600; color:var(--muted); }
.sticker-settings-rows { display:grid; min-width:0; }
.sticker-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px 16px; padding:16px 0; border-bottom:1px solid var(--border); min-width:0; }
.sticker-settings-group > .sticker-row:last-child,.sticker-settings-rows > .sticker-row:last-of-type { border-bottom:0; }
.sticker-settings-group > .sticker-settings-rows:not(:last-child) > .sticker-row:last-of-type { border-bottom:1px solid var(--border); }
.sticker-row-text { flex:1 1 240px; display:grid; gap:2px; min-width:0; }
.sticker-row-title { font-size:14px; font-weight:600; color:var(--text); }
.sticker-row-hint { font-size:12px; color:var(--muted); line-height:1.6; overflow-wrap:anywhere; }
.sticker-row-error { font-size:12px; color:var(--danger); }
.sticker-row-control { flex:none; display:flex; align-items:center; }
.sticker-row.is-switch { display:grid; gap:2px; }
.sticker-row.is-switch .neko-switch { display:flex; flex-direction:row-reverse; align-items:center; justify-content:space-between; gap:16px; font-size:14px; font-weight:600; color:var(--text); cursor:pointer; }
.sticker-row-meter { display:flex; align-items:center; gap:10px; margin-top:8px; font-size:12px; color:var(--muted); }
.sticker-row-meter .sticker-label-bar { flex:0 1 200px; min-width:80px; height:6px; }
.sticker-row-meter .sticker-label-bar,.sticker-todo-text .sticker-label-bar,.sticker-market-progress .sticker-label-bar { background:rgba(148,163,184,.22); }
.sticker-range { flex:0 1 280px; gap:12px; min-width:180px; }
.sticker-range input { flex:1; min-width:0; height:6px; margin:0; border-radius:999px; -webkit-appearance:none; appearance:none; background:rgba(148,163,184,.3); outline:none; cursor:pointer; }
.sticker-range input::-webkit-slider-thumb { -webkit-appearance:none; width:18px; height:18px; border-radius:50%; background:#fff; border:2px solid var(--primary); box-shadow:0 1px 3px rgba(15,23,42,.2); }
.sticker-range input::-moz-range-thumb { width:14px; height:14px; border-radius:50%; background:#fff; border:2px solid var(--primary); }
.sticker-range input:focus-visible { box-shadow:0 0 0 3px rgba(64,158,255,.2); }
.sticker-range input:disabled { opacity:.5; cursor:default; }
.sticker-range b { width:44px; text-align:right; font-variant-numeric:tabular-nums; }
.sticker-unit-input { height:36px; box-sizing:border-box; border:1px solid var(--border); border-radius:10px; overflow:hidden; background:var(--surface-strong); }
.sticker-unit-input:focus-within { border-color:var(--primary); box-shadow:0 0 0 3px rgba(64,158,255,.15); }
.sticker-unit-input.is-invalid { border-color:var(--danger); }
.sticker-unit-input input { width:72px; height:100%; box-sizing:border-box; border:0; padding:0 10px; background:transparent; color:var(--text); font:inherit; font-size:13px; text-align:right; outline:none; }
.sticker-unit { height:100%; display:flex; align-items:center; padding:0 10px; background:var(--surface); color:var(--muted); font-size:12px; }
.sticker-save-note { margin:0 0 12px; font-size:12px; color:var(--success); }
.sticker-settings-rows .neko-alert { margin:0 0 12px; }
.sticker-settings-folds { display:grid; gap:16px; min-width:0; }
.sticker-fold { padding:16px 24px; }
.sticker-fold > summary { display:flex; align-items:center; justify-content:space-between; gap:12px; font-weight:600; cursor:pointer; list-style:none; }
.sticker-fold > summary::-webkit-details-marker { display:none; }
.sticker-fold > summary::after { content:"›"; order:3; color:var(--muted); font-size:18px; line-height:1; transition:transform 150ms ease; }
.sticker-fold[open] > summary::after { transform:rotate(90deg); }
.sticker-fold-sub { margin-left:auto; font-size:12px; font-weight:400; color:var(--muted); }
.sticker-fold-body { display:grid; gap:14px; padding-top:16px; min-width:0; }
.sticker-settings { display:grid; gap:16px; min-width:0; }
.sticker-diagnostics { display:grid; gap:14px; min-width:0; }
.sticker-readouts { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr)); gap:12px 20px; margin:0; min-width:0; }
.sticker-readouts > div { display:grid; gap:2px; min-width:0; }
.sticker-readouts dt { font-size:12px; color:var(--muted); }
.sticker-readouts dd { margin:0; font-size:13px; line-height:1.5; overflow-wrap:anywhere; }
@media (max-width:720px) {
  .sticker-library-body,.sticker-library.has-detail .sticker-library-body { grid-template-columns:minmax(0,1fr); grid-template-areas:"head" "nav" "browse" "detail"; grid-template-rows:auto; }
  .sticker-sidebar { position:static; max-height:none; overflow:visible; padding-right:0; grid-template-columns:minmax(0,1fr); }
  .sticker-sidebar .sticker-catnav { overflow-x:auto; }
  .sticker-zonelist,.sticker-side-title { display:none; }
  .sticker-zone-select { display:block; }
  .sticker-zonehead-name { display:none; }
  .sticker-catnav { position:static; max-height:none; display:flex; gap:6px; overflow-x:auto; padding:0 0 4px; }
  .sticker-nav-item { width:auto; flex:0 0 auto; white-space:nowrap; border:1px solid var(--border); border-radius:999px; padding:4px 10px; }
  .sticker-nav-name { overflow-wrap:normal; }
}
@media (max-width:480px) {
  .sticker-page.neko-page { padding:12px; }
  .sticker-panel .neko-button { padding:7px 10px; font-size:13px; }
  .sticker-batch-main { grid-template-columns:1fr auto; gap:6px; }
  .sticker-grid { grid-template-columns:repeat(auto-fill,minmax(min(100%,88px),1fr)); }
  .sticker-dropzone { margin:12px; padding:24px 14px; }
  .sticker-drop-auto { margin-left:0; }
  .sticker-settings-group,.sticker-fold { padding-left:16px; padding-right:16px; }
  .sticker-hero { padding:18px; }
  .sticker-navbar .sticker-header-status { margin-left:0; }
  .sticker-nav.neko-segmented { flex-basis:100%; justify-content:space-between; }
  .sticker-nav .neko-segmented-button { flex-direction:column; gap:2px; padding:6px 4px; flex:1 1 0; min-width:0; font-size:12px; }
}
`;

// 五个模块（2026-12-04 改版，设计稿见 Claude Design“表情包面板五模块”）：
// 概览 / 市场 / 管理 / 导入 / 设置。每个模块一件事，导航条上带图标，右侧一枚状态胶囊。
const TABS = ["overview", "market", "library", "import", "settings"];
const TAB_LABELS: Record<string, string> = {
  overview: "概览", market: "市场", library: "管理", import: "导入", settings: "设置",
};

export default function Panel(props: Surface) {
  const state = props.state || {};
  const t = props.t;
  const lib = useLibraryModel(props);
  const labelControl = useLabelControl(props, {
    onRefreshFailed: lib.reportRefreshFailure,
    onRefreshRecovered: lib.clearRefreshFailure,
  });
  const labelStatus = String(state.labeling?.status || "");
  const panelRef = useRef<any>(null);
  const size = useElementSize(panelRef);
  // A hidden iframe (or a full-page capture) briefly reports a zero or tiny width
  // (26px seen in Chrome); keep the last real width so an open side detail does not
  // jump to the page layout. No real host panel is narrower than MIN_REAL_WIDTH.
  const lastWidthRef = useRef(0);
  if (Number(size?.width || 0) >= MIN_REAL_WIDTH) lastWidthRef.current = Number(size.width);
  const wide = lastWidthRef.current >= SIDE_DETAIL_MIN_WIDTH;
  const [viewTab, setViewTab] = useState("overview");
  const stickerRows = state.stickers || [];
  const activeZoneId = String(state.active_zone || "");
  // 新手引导：猫娘正在用的区里还没有能用的图，或者总开关没开——首页先教“挑一套 → 自动用上 → 打开开关”。
  // 只有第 1 步还没完成（真要挑包）时首页才去取市场目录；平时打开首页不联网。
  const hasUsable = stickerRows.some((row) => !row.disabled && String(row.zone || "") === activeZoneId);
  const onboarding = !hasUsable || !state.enabled;
  const market = useMarketModel(props, viewTab === "market" || (viewTab === "overview" && !hasUsable));
  const [categoryFilter, setCategoryFilter] = useState("");
  // 图墙分批渲染（2026-12-03）：宿主运行时每次 setState 都整页重新比对，格子越多每次越慢——
  // 先画前 TILE_PAGE 张，滚到底部再接着画；切区/换筛选/改搜索词从头来。
  const [tileLimit, setTileLimit] = useState(TILE_PAGE);
  const moreRef = useRef<any>(null);
  const pendingFilterRef = useRef<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchNote, setSwitchNote] = useState("");
  const [settingsBusy, setSettingsBusy] = useState(false);
  const switchBusyRef = useRef(false);
  const operationBusy = !!lib.pending || switchBusy || settingsBusy;
  const managementBusy = operationBusy || !!lib.refreshFailed;
  const groupOf = (filter: string) => (filter.indexOf("group:") === 0 ? filter.slice(6) : "");
  const drop = useFileDrop(
    (files) => { lib.importDroppedFiles(files, groupOf(categoryFilter)); },
    managementBusy,
  );
  const stickers = state.stickers || [];
  const groups = state.groups || [];
  const zones = lib.zonesList;
  const view = lib.view;
  const term = lib.query.trim().toLowerCase();
  const sectionValue = (group: string) => `group:${group}`;
  // 分区计算按数据缓存：缩略图陆续到达引起的整页重绘不再每次把几百张图重新分一遍组。
  const allSections = useStableMemo(() => buildSections(stickers, groups, "", t, view), [stickers, groups, view]);
  const matchingSections = useStableMemo(
    () => (term ? buildSections(stickers, groups, term, t, view) : allSections),
    [stickers, groups, term, view, allSections],
  );
  const missingRows = (rows: typeof stickers) => rows.filter((row) => !row.disabled && needsDescription(row));
  const failedRows = (rows: typeof stickers) => rows.filter((row) => row.label_state === "failed");
  const sections = categoryFilter === MISSING_FILTER || categoryFilter === FAILED_FILTER
    ? matchingSections
        .map((section) => ({
          ...section,
          rows: categoryFilter === MISSING_FILTER ? missingRows(section.rows) : failedRows(section.rows),
        }))
        .filter((section) => section.rows.length)
    : categoryFilter
      ? matchingSections.filter((section) => sectionValue(section.group) === categoryFilter)
      : matchingSections;
  const visibleIds = sections.flatMap((section) => section.rows.map((row) => row.id));
  // 每个分区这一轮画几张：按顺序分 tileLimit 的额度，额度用完的分区先不画（空分类在额度内照常显示）。
  let tileBudget = tileLimit;
  const sectionLimits = sections.map((section, index) => {
    const show = index === 0 || tileBudget > 0;
    const limit = Math.max(0, Math.min(section.rows.length, tileBudget));
    tileBudget -= limit;
    return show ? limit : -1;
  });
  const hiddenTiles = Math.max(0, visibleIds.length - tileLimit);
  const matchingIds = matchingSections.flatMap((section) => section.rows.map((row) => row.id));
  const hiddenSelected = lib.selected.filter((id) => visibleIds.indexOf(id) < 0).length;
  const zoneRows = stickers.filter((row) => String(row.zone || "") === view);
  const zoneTotal = zoneRows.length;
  const missingTotal = missingRows(zoneRows).length;
  const failedTotal = failedRows(zoneRows).length;
  const health = selectionHealth(state, t);
  const focusRow = lib.focus
    ? stickers.filter((row) => row.id === lib.focus && matchingIds.indexOf(row.id) >= 0)[0] || null
    : null;
  const sideDetail = !!focusRow && wide && viewTab === "library";

  useEffect(() => {
    const next = pendingFilterRef.current;
    pendingFilterRef.current = null;
    setCategoryFilter(next || "");
  }, [view]);
  useEffect(() => {
    if (categoryFilter.indexOf("group:") === 0 &&
        !allSections.some((section) => sectionValue(section.group) === categoryFilter)) {
      setCategoryFilter("");
    }
  }, [categoryFilter, view, state.groups, state.stickers]);
  useEffect(() => {
    if (lib.focus && !focusRow) lib.closeFocus();
  }, [lib.focus, focusRow]);
  useEffect(() => {
    setTileLimit(TILE_PAGE);
  }, [view, categoryFilter, term, viewTab]);
  // 底部哨兵滚进视口（提前 600px）就再画一批；每次额度变了重新观察，仍在视口里会立刻再触发一次。
  useEffect(() => {
    const Ctor: any = (globalThis as any).IntersectionObserver;
    const el = moreRef.current;
    if (!Ctor || !el || hiddenTiles <= 0) return undefined;
    const observer = new Ctor((entries: any[]) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        setTileLimit((current: number) => current + TILE_PAGE);
      }
    }, { rootMargin: "600px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [tileLimit, hiddenTiles > 0, view, categoryFilter, term, viewTab]);
  // 识图进行中每 2 秒刷新一次进度；面板藏起来或别的操作在跑时跳过这一拍，空闲时不轮询。
  useEffect(() => {
    if (labelStatus !== "running") return;
    const timer = setInterval(() => {
      if (document.hidden || lib.pending || labelControl.busy) return;
      props.api.refresh().catch(() => {});
    }, LABEL_POLL_MS);
    return () => clearInterval(timer);
  }, [labelStatus, lib.pending, labelControl.busy]);

  const changeEnabled = async (next: boolean) => {
    if (switchBusyRef.current || managementBusy) return;
    switchBusyRef.current = true;
    setSwitchBusy(true);
    setSwitchNote("");
    let saved = false;
    try {
      await callAction(props, "switch", { enabled: next });
      saved = true;
      await props.api.refresh();
      lib.clearRefreshFailure();
    } catch (error) {
      if (saved) {
        lib.reportRefreshFailure();
      } else {
        const raw = error instanceof Error ? error.message : String(error ?? "failed");
        const code = extractCode(raw);
        setSwitchNote(t(`panel.error.${code}`, { defaultValue: code }));
      }
    } finally {
      switchBusyRef.current = false;
      setSwitchBusy(false);
    }
  };
  const openSticker = (id: string) => {
    if (selecting) return;
    lib.openFocus(id, wide ? "side" : "page");
  };
  const goToFilter = (zoneId: string, filter: string) => {
    setViewTab("library");
    if (zoneId && zoneId !== view) {
      pendingFilterRef.current = filter;
      lib.setViewZone(zoneId);
    } else {
      setCategoryFilter(filter);
    }
  };
  const openZone = (zoneId: string) => {
    setSelecting(false);
    setCategoryFilter("");
    lib.setQuery("");
    setViewTab("library");
    if (zoneId && zoneId !== view) lib.setViewZone(zoneId);
  };
  const showFailed = () => {
    const failed = stickers.filter((row) => row.label_state === "failed");
    const inView = failed.some((row) => String(row.zone || "") === view);
    goToFilter(inView || !failed.length ? view : String(failed[0].zone || ""), FAILED_FILTER);
  };
  const openFromOverview = (id: string) => {
    const row = stickers.filter((item) => item.id === id)[0];
    if (!row) return;
    setSelecting(false);
    setViewTab("library");
    setCategoryFilter("");
    lib.setQuery("");
    if (String(row.zone || "") !== view) lib.setViewZone(String(row.zone || ""));
    lib.openFocus(id, wide ? "side" : "page");
  };
  const toggleSelecting = () => {
    if (selecting) {
      setSelecting(false);
      lib.clearSelection();
    } else {
      if (lib.focus) lib.closeFocus();
      setSelecting(true);
    }
  };

  if (focusRow && !sideDetail && viewTab === "library") {
    return (
      <Page className="sticker-page" title={t("panel.focus.title", { defaultValue: "表情详情" })}>
        <style>{PANEL_STYLES}</style>
        <FocusCard
          key={focusRow.id}
          surface={props}
          row={focusRow}
          layout="page"
          onExit={lib.closeFocus}
          onRefreshFailed={lib.reportRefreshFailure}
          onRefreshRecovered={lib.clearRefreshFailure}
        />
      </Page>
    );
  }

  const showSticky = (viewTab === "library" && (lib.selected.length || selecting)) ||
    !!lib.pending || !!lib.libraryNote || !!lib.refreshFailed;

  return (
    // 不传 title：宿主页头已写“表情包管理”；角色名并进下方开关，不再独占一行。
    <Page className="sticker-page">
      <style>{PANEL_STYLES}</style>
      <div className="sticker-panel" ref={panelRef}>
        {state.error_code ? (
          <Alert tone="danger" message={t(`panel.error.${state.error_code}`, { defaultValue: state.error_code })} />
        ) : null}
        {switchNote ? <Alert tone="danger" message={switchNote} /> : null}
        <div className="sticker-navbar">
          <SegmentedControl
            className="sticker-nav"
            value={viewTab}
            disabled={operationBusy}
            options={TABS.map((value) => ({
              value,
              label: t(`panel.view.${value}`, {
                defaultValue: TAB_LABELS[value] || value,
              }),
            }))}
            onChange={(next: any) => setViewTab(String(next))}
          />
          <div className="sticker-header-status">
            <StatusBadge
              tone={!state.enabled
                ? "default"
                : health.tone === "warn" ? "warning" : "success"}
              label={!state.enabled
                ? t("panel.switch.off_badge", { defaultValue: "发表情包已关闭" })
                : health.tone === "warn"
                  ? `${t("panel.overview.selection", { defaultValue: "选图" })} · ${health.label}`
                  : t("panel.status.on", {
                      name: state.lanlan || t("panel.guide.her", { defaultValue: "猫娘" }),
                      defaultValue: "{name} 发表情包中",
                    })}
            />
          </div>
        </div>
        {/* 识图进度条只挂在管理页顶上；概览把它排进“待处理”，导入页接在结果卡里 */}
        {viewTab === "library" ? (
          <LabelProgress
            surface={props}
            control={labelControl}
            variant="strip"
            disabled={managementBusy}
            onShowFailed={showFailed}
            onGoSettings={() => setViewTab("settings")}
          />
        ) : null}
        {showSticky ? (
          <div className="sticker-sticky">
            {viewTab === "library" && lib.selected.length ? (
              <BatchBar
                surface={props}
                selected={lib.selected}
                hiddenCount={hiddenSelected}
                zone={view}
                disabled={managementBusy}
                batchTags={lib.batchTags}
                setBatchTags={lib.setBatchTags}
                batchGroup={lib.batchGroup}
                setBatchGroup={lib.setBatchGroup}
                onRun={(patch) => { lib.runBatch(patch); }}
                onDelete={() => { lib.batchDelete(hiddenSelected); }}
                onClear={lib.clearSelection}
                onClearHidden={() => lib.clearHiddenSelection(visibleIds)}
              />
            ) : viewTab === "library" && selecting ? (
              <p className="sticker-select-hint">
                {t("panel.select.hint", { defaultValue: "点图片勾选，可批量移动、加删标签、停用或删除。" })}
              </p>
            ) : null}
            {lib.libraryNote || lib.pending || lib.refreshFailed ? (
              <div className="sticker-feedback" role="status" aria-live="polite">
                <Text>
                  {lib.libraryNote || t("panel.action.pending", { defaultValue: "处理中…" })}
                </Text>
                {lib.refreshFailed ? (
                  <Button disabled={operationBusy} onClick={() => { lib.retryRefresh(); }}>
                    {t("panel.refresh.retry", { defaultValue: "重试刷新" })}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {viewTab === "overview" ? (
          <OverviewPage
            surface={props}
            labelControl={labelControl}
            onShowFailed={showFailed}
            onGoSettings={() => setViewTab("settings")}
            disabled={managementBusy}
            onOpenSticker={openFromOverview}
            onShowMissing={() => goToFilter(lib.activeZone, MISSING_FILTER)}
            onGo={(tab) => setViewTab(tab)}
            onToggleEnabled={(next) => { changeEnabled(next); }}
            onboarding={onboarding}
            market={market}
            onOpenZone={openZone}
            onActivateZone={(zoneId) => { lib.activateZone(zoneId); }}
            onRefreshFailed={lib.reportRefreshFailure}
            onRefreshRecovered={lib.clearRefreshFailure}
          />
        ) : null}
        {viewTab === "library" ? (
          <div className={`sticker-library${sideDetail ? " has-detail" : ""}`}>
            <div className="sticker-library-body">
              <ZoneBar
                surface={props}
                zones={zones}
                view={view}
                activeZone={lib.activeZone}
                categories={allSections.filter((section) => section.editable).length}
                pending={managementBusy ? lib.pending || "external" : ""}
                onSwitch={lib.setViewZone}
                onCreate={lib.createZone}
                onRename={lib.renameZone}
                onSetDesc={lib.setZoneDesc}
                onActivate={lib.activateZone}
                onRemove={lib.removeZone}
              />
              <CategoryNav
                surface={props}
                sections={allSections}
                total={zoneTotal}
                missing={missingTotal}
                failed={failedTotal}
                value={categoryFilter}
                disabled={managementBusy}
                zones={zones}
                view={view}
                activeZone={lib.activeZone}
                onSwitchZone={lib.setViewZone}
                onCreateZone={lib.createZone}
                onChange={(next) => setCategoryFilter(next)}
                onCreate={() => { lib.setCreating(true); }}
              />
              <div className={`sticker-browse${drop.dragging ? " is-file-dragging" : ""}`} {...drop.handlers}>
                <LibraryToolbar
                  surface={props}
                  query={lib.query}
                  setQuery={lib.setQuery}
                  creating={lib.creating}
                  collectBusy={lib.collectBusy}
                  disabled={managementBusy}
                  searchDisabled={operationBusy}
                  selecting={selecting}
                  newName={lib.newName}
                  setNewName={lib.setNewName}
                  newDesc={lib.newDesc}
                  setNewDesc={lib.setNewDesc}
                  imgInputRef={lib.imgInputRef}
                  onToggleSelecting={toggleSelecting}
                  onCreate={lib.createCategory}
                  onCancelCreate={lib.cancelCreate}
                  onImageFiles={(files) => { lib.chooseCollectedFiles(files); }}
                  onAddImages={() => lib.collectInto(groupOf(categoryFilter))}
                />
                <p className="sticker-collection-count">
                  {categoryFilter === FAILED_FILTER
                    ? t("panel.library.failed_hint", {
                        count: visibleIds.length,
                        defaultValue: "{count} 张图自动识图没成功。可以点上方的“重试失败的”，或点开一张手动补。",
                      })
                    : categoryFilter === MISSING_FILTER
                    ? t("panel.library.missing_hint", {
                        count: visibleIds.length,
                        defaultValue: "{count} 张图没有梗义和标签。点开一张，在详情里补上它在聊天中表达什么。",
                      })
                    : t("panel.library.visible", {
                        visible: visibleIds.length,
                        total: zoneTotal,
                        categories: sections.length,
                        defaultValue: "显示 {visible} / {total} 张 · {categories} 个分类",
                      })}
                </p>
                {sections.length === 0 ? (
                  <Stack gap={8}>
                    <EmptyState
                      title={term || categoryFilter
                        ? t("panel.filter.empty_title", { defaultValue: "当前筛选没有命中" })
                        : t("panel.cat.empty_title", { defaultValue: "还没有分类" })}
                    />
                    {!term && !categoryFilter && !allSections.length ? (
                      <Button disabled={managementBusy} onClick={() => { lib.setCreating(true); }}>
                        {t("panel.group.new_button", { defaultValue: "新建分类" })}
                      </Button>
                    ) : null}
                  </Stack>
                ) : sections.map((section, index) => sectionLimits[index] < 0 ? null : (
                  <CategorySection
                    key={section.key}
                    surface={props}
                    section={section}
                    limit={sectionLimits[index]}
                    selected={lib.selected}
                    selecting={selecting}
                    activeId={sideDetail ? lib.focus : ""}
                    collectBusy={lib.collectBusy}
                    disabled={managementBusy}
                    descEditing={lib.descEditing}
                    descDraft={lib.descDraft}
                    onToggleSelect={lib.toggleSelected}
                    onOpen={openSticker}
                    onCollect={() => lib.collectInto(section.group)}
                    onDropFiles={(files) => { lib.importDroppedFiles(files, section.group); }}
                    onSelectAll={() => lib.selectSection(section.rows)}
                    onToggleDescEditing={() => {
                      lib.setDescEditing(lib.descEditing === section.group ? "" : section.group);
                      lib.setDescDraft(section.desc);
                    }}
                    setDescDraft={lib.setDescDraft}
                    onSaveDesc={lib.saveGroupDesc}
                    onCancelDesc={() => lib.setDescEditing("")}
                    onRemoveCategory={() => { lib.removeCategory(section); }}
                  />
                ))}
                {hiddenTiles > 0 ? (
                  <div ref={moreRef} className="sticker-more">
                    <Button onClick={() => setTileLimit((current: number) => current + TILE_PAGE)}>
                      {t("panel.library.show_more", {
                        count: hiddenTiles,
                        defaultValue: "显示更多（还有 {count} 张）",
                      })}
                    </Button>
                  </div>
                ) : null}
              </div>
              {sideDetail && focusRow ? (
                <aside className="sticker-detail-col">
                  <FocusCard
                    key={focusRow.id}
                    surface={props}
                    row={focusRow}
                    layout="side"
                    onExit={lib.closeFocus}
                    onRefreshFailed={lib.reportRefreshFailure}
                    onRefreshRecovered={lib.clearRefreshFailure}
                  />
                </aside>
              ) : null}
            </div>
          </div>
        ) : null}
        {viewTab === "market" ? (
          <MarketPage
            surface={props}
            model={market}
            disabled={managementBusy}
            zones={zones}
            onOpenZone={openZone}
            onActivateZone={(zoneId) => { lib.activateZone(zoneId); }}
          />
        ) : null}
        {viewTab === "import" ? (
          <ImportPage
            surface={props}
            labelControl={labelControl}
            lastImport={lib.lastImport}
            onShowLibrary={() => { setCategoryFilter(""); setViewTab("library"); }}
            onShowFailed={showFailed}
            onGoSettings={() => setViewTab("settings")}
            zones={zones}
            view={view}
            activeZone={lib.activeZone}
            disabled={managementBusy}
            uploading={lib.uploading}
            zipInputRef={lib.zipInputRef}
            onSwitchZone={lib.setViewZone}
            onImportFiles={(files, group) => { lib.importDroppedFiles(files, group); }}
            onExport={() => { lib.exportPack(); }}
            onRepair={() => { lib.repair(); }}
          />
        ) : null}
        {viewTab === "settings" ? (
          <div className="sticker-settings-page">
            <div className="sticker-page-head">
              <h1 className="sticker-page-title">{t("panel.view.settings", { defaultValue: "设置" })}</h1>
              <span className="sticker-save-hint">{t("panel.settings.autosave", { defaultValue: "改动会自动保存" })}</span>
            </div>
            <section className="sticker-card sticker-settings-group">
              <h2>{t("panel.settings.send", { defaultValue: "发送" })}</h2>
              <div className="sticker-row is-switch">
                <Switch
                  checked={!!state.enabled}
                  disabled={managementBusy}
                  label={state.lanlan
                    ? t("panel.switch.named", { name: state.lanlan, defaultValue: "{name} 发表情包" })
                    : t("panel.switch.compact", { defaultValue: "猫娘发表情包" })}
                  onChange={changeEnabled}
                />
                <span className="sticker-row-hint">
                  {t("panel.switch.hint", { defaultValue: "总开关。关掉后猫娘不看目录也不发图，收藏照常整理。" })}
                </span>
              </div>
              <AwarenessCard
                surface={props}
                mode="settings"
                disabled={!!lib.pending || switchBusy || lib.refreshFailed}
                onBusyChange={setSettingsBusy}
                onRefreshFailed={lib.reportRefreshFailure}
                onRefreshRecovered={lib.clearRefreshFailure}
              />
            </section>
            <LabelSettings surface={props} control={labelControl} disabled={managementBusy} />
            <AwarenessCard
              surface={props}
              mode="advanced"
              disabled={!!lib.pending || switchBusy || lib.refreshFailed}
              onBusyChange={setSettingsBusy}
              onRefreshFailed={lib.reportRefreshFailure}
              onRefreshRecovered={lib.clearRefreshFailure}
            />
          </div>
        ) : null}
      </div>
    </Page>
  );
}
