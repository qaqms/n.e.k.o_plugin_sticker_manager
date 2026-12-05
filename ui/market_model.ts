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
            }));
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
      if (result && "job" in result) {
        jobRef.current = result.job || null;
        setJob(result.job || null);
      }
    } catch (failure) {
      if (mounted.current) setError(describeError(failure));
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

  useEffect(() => {
    if (!isRunning(job)) return;
    const timer = setInterval(() => {
      callAction(surface, "market_status", {})
        .then((result) => { if (mounted.current) applyJob(result?.job || null); })
        .catch(() => undefined);
    }, MARKET_POLL_MS);
    return () => clearInterval(timer);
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
