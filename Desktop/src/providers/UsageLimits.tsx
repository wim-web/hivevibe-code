// Adapted from T3 Code v0.1.16, components/usage/UsageLimits.tsx and shared/usageLimits.ts (MIT).
import { Fragment, useEffect, useState } from "react";
import { Gauge, TrendingDown, TrendingUp } from "lucide-react";
import { t } from "../i18n";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usageColor } from "./UsageProviderChart";
import { normalizeProviderAccentColor } from "./providerColor";
import { limitRetryAt, type ProviderLimit } from "./contract";

type LimitWindow = ProviderLimit["windows"][number];

/** "2h 5m" until a window resets, or nothing once the time has passed. A zero second unit is left out. */
export function untilReset(at: number, now: number): string | undefined {
  const minutes = Math.floor((at - now) / 60_000);
  if (minutes < 0) return undefined;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const rest = minutes % 60;
  return days ? t(`${days}d${hours ? ` ${hours}h` : ""}`, `${days}日${hours ? `${hours}時間` : ""}`)
    : hours ? t(`${hours}h${rest ? ` ${rest}m` : ""}`, `${hours}時間${rest ? `${rest}分` : ""}`)
      : t(`${rest}m`, `${rest}分`);
}

function resetLabel(at: number, now: number): string {
  const duration = untilReset(at, now);
  return duration ? t(`Resets in ${duration}`, `あと ${duration} でリセット`) : t("Resets momentarily", "まもなくリセット");
}

function paceMarkStyles(timeLeft: number | null) {
  if (timeLeft === null) return null;
  const at = `clamp(3px, ${timeLeft}%, calc(100% - 3px))`;
  const [left, right] = [`calc(${at} - 3px)`, `calc(${at} + 3px)`];
  const [near, far] = ["-1px", "calc(100% + 1px)"];
  return {
    tick: { left: at },
    gap: {
      clipPath: `polygon(${near} ${near}, ${left} ${near}, ${left} ${far}, ${right} ${far}, ${right} ${near}, ${far} ${near}, ${far} ${far}, ${near} ${far})`,
    },
  };
}

function PaceIcon({difference}: {difference: number}) {
  const [Icon, label] = difference > 5 ? [TrendingUp, t("Ahead of pace", "消費ペースが速めです")] as const
    : difference < -5 ? [TrendingDown, t("Under pace", "消費ペースに余裕があります")] as const
    : [Gauge, t("On pace", "均等な消費ペースです")] as const;
  return <Tooltip>
    <TooltipTrigger render={<span className="inline-flex text-muted-foreground" role="img" aria-label={label} />}>
      <Icon className="size-3.5" aria-hidden />
    </TooltipTrigger>
    <TooltipPopup>{label}</TooltipPopup>
  </Tooltip>;
}

function windowName(window: LimitWindow) {
  const names = {session: t("Session", "セッション"), weekly: t("Weekly", "週次"), monthly: t("Monthly", "月次"), other: t("Other", "その他")};
  const label = window.id === "premium" ? t("Premium requests", "プレミアムリクエスト")
    : window.id === "chat" ? t("Chat", "チャット") : names[window.kind];
  return label + (window.model ? " · " + window.model : "");
}

/** The short name the sidebar uses: "5h", "Week", "Week · Opus". */
export function shortWindowName(window: LimitWindow) {
  if (window.id === "premium" || window.id === "chat") return windowName(window);
  const label = window.kind === "session" ? (window.windowMinutes ?? 300) / 60 + "h"
    : {weekly: t("Week", "週"), monthly: t("Month", "月"), other: t("Other", "その他")}[window.kind];
  return label + (window.model ? " · " + window.model : "");
}

function LimitWindows({windows, color, compact}: {windows: LimitWindow[]; color: string; compact: boolean}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return <div className={compact
    ? "grid grid-cols-[minmax(0,9rem)_minmax(3rem,1fr)_auto] gap-x-3 gap-y-0.5 @max-[23rem]/limits:grid-cols-[minmax(0,9rem)_minmax(2rem,1fr)]"
    : "grid grid-cols-[11rem_minmax(0,1fr)_7rem] gap-x-4 gap-y-1"}>
    {windows.map(window => {
      const name = windowName(window);
      const remaining = Math.round(100 - window.usedPercent);
      const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      const resetsIn = Number.isFinite(reset) ? resetLabel(reset, now) : "";
      const share = Number.isFinite(reset) && window.windowMinutes && window.windowMinutes > 0
        ? Math.min(100, Math.max(0, (reset - now) / (window.windowMinutes * 600))) : null;
      const timeLeft = share == null ? null : Math.round(share);
      const pace = paceMarkStyles(timeLeft);
      const percent = t(remaining + "% left", "残り " + remaining + "%");
      const summary = timeLeft == null ? percent
        : percent + " · " + t(timeLeft + "% of the window left", "残り時間 " + timeLeft + "%");
      return <Fragment key={window.id}>
        <span className="flex min-w-0 items-center gap-2 text-xs">
          <span className="truncate text-muted-foreground">{name}</span>
          <span className="ms-auto shrink-0 font-medium text-foreground tabular-nums">{percent}</span>
        </span>
        <Tooltip>
          <TooltipTrigger render={<div role="img" aria-label={[name, summary, resetsIn].filter(Boolean).join(", ")}
            tabIndex={0} className="relative h-6 cursor-default rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />}>
            <div className="absolute inset-0" style={pace?.gap}>
              <div className="absolute inset-x-0 inset-y-1.5 rounded-full bg-muted" />
              {remaining > 0 && <div className="absolute inset-y-1.5 left-0 rounded-full" style={{width: remaining + "%", backgroundColor: color}} />}
            </div>
            {pace && <span aria-hidden className="absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground" style={pace.tick} />}
          </TooltipTrigger>
          <TooltipPopup>
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">{summary}</span>
              {pace && <span className="text-muted-foreground">{t("The line is where even spending would be.", "線は均等に消費した場合の残量です。")}</span>}
              {resetsIn && <span className="text-muted-foreground">{new Date(reset).toLocaleString()} · {resetsIn}</span>}
            </div>
          </TooltipPopup>
        </Tooltip>
        <span className="flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums @max-[23rem]/limits:col-span-full @max-[23rem]/limits:mb-1 @max-[23rem]/limits:whitespace-normal @max-[23rem]/limits:empty:hidden">
          {share !== null && <PaceIcon difference={share - (100 - window.usedPercent)} />}
          {resetsIn && <span className="ms-auto text-end">{resetsIn}</span>}
        </span>
      </Fragment>;
    })}
  </div>;
}

export function limitColor(provider: string, accentColor?: string) {
  return normalizeProviderAccentColor(accentColor) ?? usageColor(provider);
}

/** "ChatGPT · Pro". Plans come from the provider in lower case. */
export function limitTitle(limit: ProviderLimit) {
  return limit.name + (limit.plan ? " · " + limit.plan.charAt(0).toUpperCase() + limit.plan.slice(1) : "");
}

function RetryCountdown({retryAt}: {retryAt: number}) {
  const [seconds, setSeconds] = useState(() => Math.ceil((retryAt - Date.now()) / 1000));
  useEffect(() => {
    let timer: number | undefined;
    function tick() {
      const left = retryAt - Date.now();
      setSeconds(Math.ceil(left / 1000));
      if (left > 0) timer = window.setTimeout(tick, left % 1000 || 1000);
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [retryAt]);
  return seconds > 0
    ? t(`Too many requests. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
        `取得回数が上限に達しました。あと${seconds}秒で再試行できます。`)
    : t("You can refresh limits now.", "利用制限を再取得できます。");
}

export function LimitError({limit}: {limit: ProviderLimit}) {
  if (!limit.error) return null;
  const retryAt = limit.retryAt ?? limitRetryAt(limit.checkedAt, limit.retryAfter);
  return <p className="text-xs text-muted-foreground tabular-nums">
    {limit.error === "rate_limited" ? <RetryCountdown key={retryAt} retryAt={retryAt} />
      : limit.error === "signed_out" || limit.error === "sign_in_again"
        ? t("Sign in again to see limits.", "制限を確認するには再サインインしてください。")
        : t("Could not read limits. Refresh to try again.", "制限を取得できませんでした。更新して再試行してください。")}
  </p>;
}

export function ProviderLimitsCard({limit, accentColor, compact = false}: {
  limit: ProviderLimit; accentColor?: string; compact?: boolean;
}) {
  const color = limitColor(limit.provider, accentColor);
  return <section className={compact ? "@container/limits flex min-w-0 flex-col gap-1" : "space-y-3 rounded-xl border p-4"}>
    <h3 className={compact ? "truncate text-xs text-muted-foreground" : "truncate text-sm font-medium text-foreground"}>
      {limitTitle(limit)}
    </h3>
    <LimitError limit={limit} />
    {!!limit.windows.length && <LimitWindows windows={limit.windows} compact={compact} color={color} />}
  </section>;
}
