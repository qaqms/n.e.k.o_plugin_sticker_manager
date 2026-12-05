// 表情包市场（2026-12-03）：公开目录里的套图包，一键下载导入。
// 一张卡 = 封面 + 名字/简介 + 张数·分类·体积 + 状态按钮；正在下的那张卡带进度条、速度、所用线路。
// 装好以后卡片原地变成“猫娘正在用 / 让猫娘用这套 / 去图库看看”，不用再去别处找它进了哪个区。
// 「获取表情包」页整页用；首页新手引导里用 compact（不带标题说明，只列卡片）。
import { Button, StatusBadge } from "@neko/plugin-ui";
import { formatBytes, isRunning } from "../market_model";
import type { MarketModel, MarketPack } from "../market_model";
import type { Surface, ZoneInfo } from "../shared";

const STAGE_LABELS: Record<string, string> = {
  probing: "正在测速选线路…",
  downloading: "下载中",
  verifying: "正在校验…",
  importing: "下载完成，正在导入…",
};

export function MarketPage(props: {
  surface: Surface;
  model: MarketModel;
  disabled?: boolean;
  compact?: boolean;
  zones?: ZoneInfo[];
  onOpenZone?: (zoneId: string) => void;
  onActivateZone?: (zoneId: string) => void;
}) {
  const t = props.surface.t;
  const m = props.model;
  const job = m.job;
  const anyRunning = isRunning(job);
  const blocked = !!props.disabled || !!m.busy;

  // 包装进了哪个区：按包声明的收藏区名找（没声明就是包名）；用户删掉或改了名就找不到，只显示“已安装”。
  const zoneOf = (pack: MarketPack) => {
    const name = pack.zone || pack.name;
    return (props.zones || []).filter((zone) => zone.name === name)[0] || null;
  };

  const meta = (pack: MarketPack) => [
    pack.count ? t("panel.market.count", { count: pack.count, defaultValue: "{count} 张" }) : "",
    pack.groups ? t("panel.market.groups", { count: pack.groups, defaultValue: "{count} 类" }) : "",
    formatBytes(pack.bytes),
    `v${pack.version}`,
  ].filter(Boolean).join(" · ");

  const progress = (pack: MarketPack) => {
    if (!job || job.id !== pack.id || !isRunning(job)) return null;
    const percent = job.total ? Math.min(100, Math.floor((job.done / job.total) * 100)) : 0;
    const stage = t(`panel.market.stage.${job.state}`, { defaultValue: STAGE_LABELS[job.state] || job.state });
    const detail = job.state === "downloading"
      ? t("panel.market.progress", {
          percent,
          done: formatBytes(job.done),
          total: formatBytes(job.total),
          speed: formatBytes(job.speed),
          defaultValue: "{percent}% · {done} / {total} · {speed}/s",
        })
      : "";
    return (
      <div className="sticker-market-progress">
        <div className="sticker-label-bar" role="progressbar" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.done}>
          <i style={{ width: `${percent}%` }} />
        </div>
        <span className="sticker-market-stage" role="status">{detail ? `${stage} ${detail}` : stage}</span>
        {job.routes && job.routes.length ? (
          <span className="sticker-market-routes">
            {t("panel.market.routes", { routes: job.routes.join("、"), defaultValue: "线路：{routes}" })}
          </span>
        ) : null}
      </div>
    );
  };

  const actions = (pack: MarketPack) => {
    const running = !!job && job.id === pack.id && isRunning(job);
    if (running) {
      return [
        <Button key="pause" disabled={blocked} onClick={m.pause}>
          {t("panel.market.pause", { defaultValue: "暂停" })}
        </Button>,
      ];
    }
    if (pack.status === "installed") {
      const zone = zoneOf(pack);
      if (!zone) {
        return [<StatusBadge key="ok" tone="success" label={t("panel.market.installed", { defaultValue: "已安装" })} />];
      }
      const out = zone.active
        ? [<StatusBadge key="using" tone="success" label={t("panel.market.in_use", { defaultValue: "猫娘正在用" })} />]
        : [
            <Button key="use" tone="primary" disabled={blocked} onClick={() => { props.onActivateZone?.(zone.id); }}>
              {t("panel.market.use", { defaultValue: "让猫娘用这套" })}
            </Button>,
          ];
      if (props.onOpenZone) {
        out.push(
          <Button key="open" disabled={blocked} onClick={() => { props.onOpenZone?.(zone.id); }}>
            {t("panel.market.open", { defaultValue: "去图库看看" })}
          </Button>,
        );
      }
      return out;
    }
    const label = pack.status === "update"
      ? t("panel.market.update", { version: pack.version, defaultValue: "更新到 v{version}" })
      : pack.status === "paused"
        ? t("panel.market.resume", {
            percent: pack.bytes ? Math.floor(((pack.partial || 0) / pack.bytes) * 100) : 0,
            defaultValue: "继续下载（已下 {percent}%）",
          })
        : t("panel.market.install", { defaultValue: "下载并导入" });
    const out = [
      <Button key="go" tone="primary" disabled={blocked || anyRunning} onClick={() => { m.install(pack.id); }}>
        {label}
      </Button>,
    ];
    if (pack.status === "paused") {
      out.push(
        <Button key="discard" disabled={blocked || anyRunning} onClick={() => { m.discard(pack.id); }}>
          {t("panel.market.discard", { defaultValue: "删掉已下的" })}
        </Button>,
      );
    }
    return out;
  };

  return (
    <div className={`sticker-market-page${props.compact ? " is-compact" : ""}`}>
      {props.compact ? null : <div className="sticker-market-head">
        <div>
          <h2 className="sticker-section-title">{t("panel.market.title", { defaultValue: "表情包市场" })}</h2>
          <p className="sticker-market-hint">
            {t("panel.market.hint", {
              defaultValue: "整理好的套图包，自带收藏区和分类。下载时自动挑最快的线路，下完核对指纹才导入；暂停后下次接着下。",
            })}
          </p>
        </div>
        <Button disabled={m.loading || blocked} onClick={m.refresh}>
          {m.loading
            ? t("panel.market.loading", { defaultValue: "正在获取目录…" })
            : t("panel.market.refresh", { defaultValue: "刷新目录" })}
        </Button>
      </div>}
      {m.note ? <p className="sticker-market-note" role="status">{m.note}</p> : null}
      {m.error ? (
        <p className="sticker-market-error" role="alert">
          {t("panel.market.unreachable", { reason: m.error, defaultValue: "目录没取到：{reason}" })}
        </p>
      ) : null}
      {props.compact && m.loading && !m.packs.length ? (
        <p className="sticker-market-hint">{t("panel.market.loading", { defaultValue: "正在获取目录…" })}</p>
      ) : null}
      {props.compact && m.error ? (
        <Button disabled={m.loading || blocked} onClick={m.refresh}>{t("panel.market.retry", { defaultValue: "重试" })}</Button>
      ) : null}
      {m.loaded && !m.packs.length && !m.error ? (
        <p className="sticker-market-hint">{t("panel.market.empty", { defaultValue: "目录里暂时还没有包。" })}</p>
      ) : null}
      <div className="sticker-market-list">
        {m.packs.map((pack) => (
          <article key={pack.id} className="sticker-market-card">
            {pack.cover
              ? <img className="sticker-market-cover" src={pack.cover} alt="" />
              : <div className="sticker-market-cover" aria-hidden="true" />}
            <div className="sticker-market-body">
              <h3 className="sticker-market-name">{pack.name}</h3>
              <span className="sticker-market-meta">{meta(pack)}</span>
              {pack.desc && !props.compact ? <p className="sticker-market-desc">{pack.desc}</p> : null}
              {pack.credits ? (
                <span className="sticker-market-credits">
                  {t("panel.market.credits", { credits: pack.credits, defaultValue: "署名：{credits}" })}
                </span>
              ) : null}
              {pack.license ? (
                <span className="sticker-market-credits">
                  {t("panel.market.license", { license: pack.license, defaultValue: "许可：{license}" })}
                </span>
              ) : null}
              {progress(pack)}
              <div className="sticker-market-actions">{actions(pack)}</div>
            </div>
          </article>
        ))}
      </div>
      {m.via && !props.compact ? (
        <p className="sticker-market-via">
          {t("panel.market.via", { via: m.via, defaultValue: "目录来源：{via}" })}
        </p>
      ) : null}
    </div>
  );
}
