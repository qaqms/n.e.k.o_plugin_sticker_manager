// 表情包市场页的状态与动作（2026-12-03）。呈现在 components/market_page.tsx。
//
// - 打开市场页才去取目录（服务端多线路取、缓存 10 分钟）；「刷新目录」跳过缓存；
// - 下载在插件后台跑，面板每秒问一次 market_status 画进度；离开市场页也不打断下载，回来接着看；
// - 下完（done）刷新面板数据——新区、新图马上出现在图库。

import { useEffect, useRef, useState } from "@neko/plugin-ui";
import { callAction, extractCode } from "./shared";
import type { Surface } from "./shared";

export const MARKET_POLL_MS = 1000;
const RUNNING = new Set(["probing", "downloading", "verifying", "importing"]);

export type MarketPack = {
  id: string;
  name: string;
  version: number;
  desc?: string;
  zone?: string;
  count?: number;
  groups?: number;
  bytes: number;
  cover?: string;
  credits?: string;
  license?: string;
  status: "available" | "installed" | "update" | "paused" | "running";
  partial?: number;
  installed_version?: number;
};

export type MarketJob = {
  id: string;
  name: string;
  version: number;
  state: string;
  done: number;
  total: number;
  speed: number;
  routes: string[];
  error: string;
  summary: Record<string, any>;
};

export function isRunning(job: MarketJob | null | undefined): boolean {
  return !!job && RUNNING.has(String(job.state));
}

export function formatBytes(value: number): string {
  const n = Math.max(0, Number(value) || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function useMarketModel(surface: Surface, active: boolean) {
  const t = surface.t;
  const [packs, setPacks] = useState<MarketPack[]>([]);
  const [via, setVia] = useState("");
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [job, setJob] = useState<MarketJob | null>(null);
  const jobRef = useRef<MarketJob | null>(null);
  const mounted = useRef(true);
  const loadedRef = useRef(false);

  const describeError = (raw: unknown) => {
    const code = extractCode(raw instanceof Error ? raw.message : String(raw ?? "failed"));
    return t(`panel.market.error.${code}`, { defaultValue: t(`panel.error.${code}`, { defaultValue: code }) });
  };

  const applyJob = (next: MarketJob | null) => {
    const previous = jobRef.current;
    jobRef.current = next;
    setJob(next);
    if (next && previous && isRunning(previous) && !isRunning(next)) {
      if (next.state === "done") {
        // 先就地把卡片标成已安装：接下来的目录刷新要是超时（宿主每次动作都先拼整份面板上下文，
        // 刚导入完最慢），卡片也不会还挂着「下载并导入」让人再点一遍（2026-12-05 实机）。
        setPacks((list) => list.map((pack) => (pack.id === next.id ? { ...pack, status: "installed" } : pack)));
        const s = next.summary || {};
        setNote(s.activated
          ? t("panel.market.done_activated", {
              name: next.name,
              imported: s.imported ?? 0,
              defaultValue: "「{name}」已导入 {imported} 张，猫娘现在就用这套",
            })
          : t("panel.market.done", {
              name: next.name,
              imported: s.imported ?? 0,
              duplicates: s.duplicates ?? 0,
              defaultValue: "「{name}」已导入：收进 {imported} 张，重复跳过 {duplicates} 张",
            }) + (Number(s.relabeled) > 0
              ? t("panel.upload.relabeled", {
                  count: Number(s.relabeled), defaultValue: "；{count} 张已有的图更新了标注",
                })
              : ""));
        surface.api.refresh().catch(() => undefined);
      } else if (next.state === "error") {
        setNote(t("panel.market.failed", {
          name: next.name, reason: describeError(next.error), defaultValue: "「{name}」下载失败：{reason}",
        }));
      }
      load(false);
    }
  };

  const load = async (refresh: boolean) => {
    setLoading(true);
    setError("");
    try {
      const result = await callAction(surface, "market_list", { refresh });
      if (!mounted.current) return;
      setPacks(Array.isArray(result?.packs) ? result.packs : []);
      setVia(String(result?.via || ""));
      setLoaded(true);
      loadedRef.current = true;
      if (result && "job" in result) {
        jobRef.current = result.job || null;
        setJob(result.job || null);
      }
    } catch (failure) {
      if (!mounted.current) return;
      // 已经有一份目录在手：刷新失败只提示一句，列表照旧可用；头一回就没取到才报错。
      if (loadedRef.current) {
        // 刚下完时那句「已导入…」更要紧，别被这句盖掉。
        const stale = t("panel.market.stale", {
          reason: describeError(failure),
          defaultValue: "目录刷新没成功（{reason}），下面是上次取到的结果",
        });
        setNote((current) => current || stale);
      } else {
        setError(describeError(failure));
      }
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (active && !loaded && !loading) load(false);
  }, [active, loaded]);

  // 上一次问完再隔 MARKET_POLL_MS 问下一次：宿主每个动作都要先拼一遍面板上下文，
  // 定时器硬打每秒一发时，慢下来的请求会越堆越多，把后面的「市场目录」挤到超时。
  useEffect(() => {
    if (!isRunning(job)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      timer = setTimeout(() => {
        callAction(surface, "market_status", {})
          .then((result) => { if (mounted.current && !stopped) applyJob(result?.job || null); })
          .catch(() => undefined)
          .finally(() => { if (!stopped) tick(); });
      }, MARKET_POLL_MS);
    };
    tick();
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); };
  }, [job ? job.state : "", job ? job.id : ""]);

  const run = async (op: string, action: string, args: Record<string, unknown>) => {
    if (busy) return;
    setBusy(op);
    setNote("");
    try {
      const result = await callAction(surface, action, args);
      if (result && "job" in result) applyJob(result.job || null);
      if (action === "market_cancel") await load(false);
    } catch (failure) {
      setNote(t("panel.market.failed_short", { reason: describeError(failure), defaultValue: "操作失败：{reason}" }));
    } finally {
      if (mounted.current) setBusy("");
    }
  };

  return {
    packs, via, loading, loaded, error, note, busy, job,
    refresh: () => load(true),
    install: (id: string) => run(`install:${id}`, "market_install", { pack: id }),
    pause: () => run("pause", "market_cancel", {}),
    discard: (id: string) => run(`discard:${id}`, "market_cancel", { discard: true, pack: id }),
  };
}

export type MarketModel = ReturnType<typeof useMarketModel>;
