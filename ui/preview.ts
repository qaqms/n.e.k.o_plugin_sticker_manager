// 预览子系统（v0.10.1 拆分自 panel.tsx，尺没动）：缓存 + 懒加载调度 + 取图 hook。
//
// —— 预览懒加载调度（轮 G-2）——
// 视口决定“看得见才拉”，全局并发尺限同时 2 张：单张预览是分段的串行调用，
// 几百格的图墙一次性开跑会踩挤插件子进程。拿不到 IntersectionObserver 就直接排队，
// 宁多拉不漏图。
//
// 预览取图（格子与聚焦卡共用同一套调度）：单张预览是分段的串行调用（宿主回包单帧上限≈4.56MiB，
// 实机超时钉的坑——DESIGN.md 陷阱 14）；循环有护栏，坏协议不许无限转；失败记空串，避免坏图重试风暴。
//
// v0.17.2 加了一档 kind="thumb"：**墙上的格子取 256px 缩略图，点开的聚焦卡才取原图**。
// 之前两者共用原图，实机账是官方区 190 张 ≈34.7MB（base64 后 ≈46MB）过控制通道、
// 并发 2 —— 排在后面的格子等过 30s 就是"加载图片超时"，每张一行 SDK 的 TRIGGER 日志
// 就是"日志刷屏"（当天 363 行里 313 行是 preview）。同一根因的两面，一起修。
// 代价（主人拍板接受）：动图在格子里只显示第一帧。
//
// 2026-12-03 批量取缩略图：一张一次的 preview 实测每秒只拉得到约 15 张（并发 2），七百张的区要拉 45 秒；
// 更要命的是宿主的面板运行时没有局部重绘，每到一张图（每次 setState）都把整页从根上重新比对一遍——
// 每秒十几次整页重绘，点页面就卡。现在墙上格子的请求先攒一拍（同一帧里进视口的一起），
// 走 preview_batch 一次拉几十张，结果在同一个同步段里分发给各格子，整批只触发一次重绘。

import { useEffect, useRef, useState } from "@neko/plugin-ui";
import { callAction } from "./shared";
import type { Surface } from "./shared";

// 预览缓存：`档位:id` -> dataUrl。失败记空串，避免每张坏图都重试一轮。
// 档位必须进键：同一张图的缩略图与原图是两个不同的 dataUrl，
// 共用一个键会让"先看过格子"的聚焦卡拿到糊图（或反过来让格子去等原图）。
const previewCache: Record<string, string> = {};

function cacheKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

export function primeStickerPreview(id: string, dataUrl: string) {
  // Small imported images are already in memory; avoid fetching them again.
  if (!id || !dataUrl.startsWith("data:image/") || dataUrl.length > 384 * 1024) return;
  previewCache[cacheKey("thumb", id)] = dataUrl;
  previewCache[cacheKey("full", id)] = dataUrl;
}

const PREVIEW_CONCURRENCY = 2;
let previewActive = 0;
const previewWaiters: Array<() => Promise<void>> = [];
type PreviewRequest = {
  listeners: Set<(dataUrl: string) => void>;
};
const previewRequests = new Map<string, PreviewRequest>();

function pumpPreviewQueue() {
  while (previewActive < PREVIEW_CONCURRENCY && previewWaiters.length > 0) {
    const task = previewWaiters.shift();
    if (!task) {
      continue;
    }
    previewActive += 1;
    const settle = () => {
      previewActive -= 1;
      pumpPreviewQueue();
    };
    task().then(settle, settle);
  }
}

function queuePreview(task: () => Promise<void>, priority: boolean = false) {
  if (priority) previewWaiters.unshift(task);
  else previewWaiters.push(task);
  pumpPreviewQueue();
}

function requestPreview(
  surface: Surface,
  id: string,
  kind: string,
  priority: boolean,
  complete: (dataUrl: string) => void,
): () => void {
  const key = cacheKey(kind, id);
  // A reopened detail joins its unfinished request instead of fetching the same chunks twice.
  const existing = previewRequests.get(key);
  if (existing) {
    existing.listeners.add(complete);
    return () => {
      existing.listeners.delete(complete);
    };
  }
  const request: PreviewRequest = { listeners: new Set([complete]) };
  previewRequests.set(key, request);
  if (kind === "thumb" && !priority) {
    thumbPending.set(id, request);
    if (thumbPending.size >= THUMB_BATCH_MAX) {
      if (thumbFlushTimer !== null) {
        clearTimeout(thumbFlushTimer);
        thumbFlushTimer = null;
      }
      flushThumbBatch(surface);
    } else {
      scheduleThumbFlush(surface);
    }
  } else {
    fetchSingle(surface, id, kind, request, priority);
  }
  return () => {
    request.listeners.delete(complete);
  };
}

function fetchSingle(
  surface: Surface,
  id: string,
  kind: string,
  request: PreviewRequest,
  priority: boolean,
) {
  const key = cacheKey(kind, id);
  queuePreview(async () => {
    if (request.listeners.size === 0) {
      previewRequests.delete(key);
      return;
    }
    let dataUrl = "";
    try {
      let offset = 0;
      let mime = "";
      const parts: string[] = [];
      for (let guard = 0; guard < 16; guard += 1) {
        const args: Record<string, any> = { id, offset };
        if (kind === "thumb") args.kind = "thumb";
        const result = await callAction(surface, "preview", args);
        if (!result) break;
        mime = String(result.mime || mime);
        parts.push(String(result.chunk_base64 || ""));
        if (result.done) {
          dataUrl = `data:${mime};base64,${parts.join("")}`;
          break;
        }
        const next = Number(result.next_offset || 0);
        if (next <= offset) break;
        offset = next;
      }
    } catch {
      dataUrl = "";
    }
    deliver(key, request, dataUrl);
  }, priority);
}

// —— 缩略图批量通道 ——
// 等待中的缩略图请求：id -> 这一格的请求（监听者为空 = 格子已卸载/滚走，取前跳过）。
const THUMB_BATCH_MAX = 48;
const THUMB_BATCH_DELAY_MS = 16;
const thumbPending = new Map<string, PreviewRequest>();
let thumbFlushTimer: any = null;

function deliver(key: string, request: PreviewRequest, dataUrl: string) {
  previewCache[key] = dataUrl;
  previewRequests.delete(key);
  request.listeners.forEach((listener) => listener(dataUrl));
}

function scheduleThumbFlush(surface: Surface) {
  if (thumbFlushTimer !== null) return;
  thumbFlushTimer = setTimeout(() => {
    thumbFlushTimer = null;
    flushThumbBatch(surface);
  }, THUMB_BATCH_DELAY_MS);
}

function flushThumbBatch(surface: Surface) {
  // 取一批还有人等着的；没人等的直接丢（下次滚回来会重新排）。
  const batch: Array<[string, PreviewRequest]> = [];
  for (const [id, request] of Array.from(thumbPending.entries())) {
    thumbPending.delete(id);
    if (request.listeners.size === 0) {
      previewRequests.delete(cacheKey("thumb", id));
      continue;
    }
    batch.push([id, request]);
    if (batch.length >= THUMB_BATCH_MAX) break;
  }
  if (thumbPending.size) scheduleThumbFlush(surface);
  if (!batch.length) return;
  queuePreview(async () => {
    const live = batch.filter(([, request]) => request.listeners.size > 0);
    batch.forEach(([id, request]) => {
      if (request.listeners.size === 0) previewRequests.delete(cacheKey("thumb", id));
    });
    if (!live.length) return;
    let result: any = null;
    try {
      result = await callAction(surface, "preview_batch", { ids: live.map(([id]) => id) });
    } catch {
      result = null;
    }
    const byId = new Map(live);
    const leftovers: string[] = [];
    if (result && Array.isArray(result.items)) {
      // 同一个同步段里分发：几十个格子的 setState 合并成一次整页重绘。
      result.items.forEach((item: any) => {
        const id = String(item?.id || "");
        const request = byId.get(id);
        if (!request) return;
        byId.delete(id);
        deliver(cacheKey("thumb", id), request, `data:${String(item.mime || "image/jpeg")};base64,${String(item.chunk_base64 || "")}`);
      });
      (Array.isArray(result.missing) ? result.missing : []).forEach((id: any) => {
        const request = byId.get(String(id));
        if (!request) return;
        byId.delete(String(id));
        deliver(cacheKey("thumb", String(id)), request, "");
      });
      // 放不下这一包的：重新排进下一批。
      (Array.isArray(result.deferred) ? result.deferred : []).forEach((id: any) => {
        const request = byId.get(String(id));
        if (!request) return;
        byId.delete(String(id));
        thumbPending.set(String(id), request);
      });
      if (thumbPending.size) scheduleThumbFlush(surface);
    }
    // 做不出缩略图的（fallback）、或整批调用失败的：退回老的单张通道（服务端会回原图分段）。
    byId.forEach((_request, id) => leftovers.push(id));
    leftovers.forEach((id) => {
      const request = byId.get(id);
      if (request) fetchSingle(surface, id, "thumb", request, false);
    });
  });
}

const tileHandlers: Map<any, () => void> = new Map();
let sharedObserver: any = null;

function observePreview(el: any, enter: () => void): () => void {
  const Ctor: any = (globalThis as any).IntersectionObserver;
  if (!Ctor || !el) {
    queuePreview(async () => {
      enter();
    });
    return () => {};
  }
  if (!sharedObserver) {
    sharedObserver = new Ctor(
      (entries: any[]) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) {
            return;
          }
          const handler = tileHandlers.get(entry.target);
          if (handler) {
            tileHandlers.delete(entry.target);
            sharedObserver.unobserve(entry.target);
            handler();
          }
        });
      },
      { rootMargin: "240px 0px" },
    );
  }
  tileHandlers.set(el, enter);
  sharedObserver.observe(el);
  return () => {
    tileHandlers.delete(el);
    if (sharedObserver) {
      sharedObserver.unobserve(el);
    }
  };
}

export function useStickerPreview(
  surface: Surface,
  id: string,
  auto: boolean,
  kind: string = "full",
) {
  const key = cacheKey(kind, id);
  const [preview, setPreview] = useState<string>(previewCache[key] || "");
  const [loading, setLoading] = useState<boolean>(
    previewCache[key] === undefined,
  );
  const [attempt, setAttempt] = useState(0);
  const boxRef = useRef<any>(null);
  const pendingRef = useRef({ key, pending: false });
  const retryKeyRef = useRef("");

  useEffect(() => {
    let alive = true;
    let releaseRequest = () => {};
    const manual = retryKeyRef.current === key;
    retryKeyRef.current = "";
    pendingRef.current = { key, pending: previewCache[key] === undefined };
    setPreview(previewCache[key] || "");
    setLoading(previewCache[key] === undefined);
    if (previewCache[key] !== undefined) {
      return undefined;
    }
    const load = () => {
      if (!alive) return;
      releaseRequest = requestPreview(surface, id, kind, auto, (dataUrl) => {
        if (!alive) return;
        pendingRef.current.pending = false;
        setPreview(dataUrl);
        setLoading(false);
      });
    };
    if (auto || manual) {
      // 用户点开的原图先于未开始的缩略图；并发与分段协议不变。
      load();
      return () => {
        alive = false;
        releaseRequest();
      };
    }
    // 墙上的格子：滚进视口（提前 240px）才排队；卸载后未开始的任务跳过。
    const stop = observePreview(boxRef.current, load);
    return () => {
      alive = false;
      stop();
      releaseRequest();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, kind, attempt]);

  const retry = () => {
    if (pendingRef.current.key !== key || pendingRef.current.pending || preview) return;
    pendingRef.current.pending = true;
    retryKeyRef.current = key;
    delete previewCache[key];
    setLoading(true);
    setAttempt((current) => current + 1);
  };
  const onError = () => {
    if (pendingRef.current.key !== key || pendingRef.current.pending || !preview) return;
    if (previewCache[key] === preview) previewCache[key] = "";
    setPreview("");
    setLoading(false);
  };

  return { preview, loading, boxRef, retry, onError };
}
