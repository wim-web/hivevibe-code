import { useCallback, useEffect, useState } from "react";
import { ChartNoAxesCombined, Gauge, RefreshCw } from "lucide-react";
import { t } from "../i18n";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ProviderInvoke, ProviderLimit } from "./contract";
import { agentFamily } from "./model";
import { ProviderMark } from "./ProviderMark";
import { setSidebarLimitProvider, sidebarLimitProviders } from "./sidebarLimits";
import { limitColor, ProviderLimitsCard } from "./UsageLimits";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { Workspace } from "../domain";
import "./providers.css";

const minute = 60_000;
const composerKey = "hvc.providerLimits.composerOpen";

function readPreference(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return undefined; }
}

function savePreference(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function useLimits(invoke: ProviderInvoke, shouldRead: boolean, lastActivity?: number) {
  const [limits, setLimits] = useState<ProviderLimit[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async (force = false) => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await invoke({type: "providerLimits", refresh: force});
      if (result.type === "providerLimits") setLimits(result.limits);
      else if (result.type === "error") setError(result.error);
    } catch (error) { setError(error instanceof Error ? error.message : t("Could not read provider limits.", "プロバイダーの制限を取得できませんでした。")); }
    finally { setLoading(false); }
  }, [invoke]);
  useEffect(() => {
    if (shouldRead) void refresh();
  }, [shouldRead, lastActivity, refresh]);
  useEffect(() => {
    if (!shouldRead) return;
    const tick = setInterval(() => {
      const active = lastActivity != null && Date.now() - lastActivity < 30 * minute;
      const age = Date.now() - Math.max(0, ...limits.map(({checkedAt}) => checkedAt));
      if (!loading && age > (active ? 5 : 15) * minute) void refresh();
    }, minute);
    return () => clearInterval(tick);
  }, [shouldRead, lastActivity, limits, loading, refresh]);
  return {limits, error, loading, refresh};
}

type LimitsProps = {invoke: ProviderInvoke; preferences?: Workspace['providers']; lastActivity?: number; onOpenUsage?: () => void};

export function ComposerProviderLimits({invoke, provider, lastActivity, onOpenUsage, preferences}: LimitsProps & {provider: string}) {
  const [open, setOpen] = useState(() => readPreference(composerKey) === true);
  const relevant = !!agentFamily(provider) || ["pi:openai-codex", "pi:anthropic", "pi:github-copilot"].includes(provider);
  const {limits, error, loading, refresh} = useLimits(invoke, open && relevant, lastActivity);
  if (!relevant) return null;
  const limit = limits.find((limit) => limit.provider === provider);
  const names = { session: t("Session", "セッション"), weekly: t("Week", "週"), monthly: t("Month", "月"), other: t("Other", "その他") };
  const summary = limit?.windows.map(win =>
    (win.kind === "session" && win.windowMinutes ? win.windowMinutes / 60 + "h" : names[win.kind]) +
    " " + Math.round(100 - win.usedPercent) + "%").join(" · ");
  return <>
    <ComposerBanner.Root density="comfortable" width="content"
      className="provider-composer-limits col-start-2 row-start-1 justify-self-end" data-composer-shoulder-tab>
      <ComposerBanner.Row render={<button type="button" data-slot="limits-toggle" />}
        aria-label={t("Limits", "利用制限")} aria-expanded={open} onPointerDown={event => event.preventDefault()}
        className="text-muted-foreground hover:text-foreground" onClick={() => {
          setOpen(!open);
          savePreference(composerKey, !open);
        }}>
        <ComposerBanner.Icon><Gauge /></ComposerBanner.Icon>
        <ComposerBanner.Content><span className="truncate tabular-nums">{summary || t("Limits", "利用制限")}</span></ComposerBanner.Content>
        <ComposerBanner.Actions><ComposerBanner.ToggleIcon expanded={open} /></ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
    {open && <ComposerBanner.Root data-composer-limits-panel
      className="col-span-full row-start-2 -mx-(--chat-composer-drawer-inset) -mt-(--chat-composer-attachment-overlap)">
      <ComposerBanner.Scroll className="max-h-[min(14rem,24dvh)]" focusRing={false}>
        <ComposerBanner.Body className="flex flex-col gap-2 pt-1 pb-1.5 ps-2 pe-2 sm:ps-2"
          role="region" aria-label={t("Provider limits", "プロバイダーの制限")}>
          <div className="flex items-center gap-1">
            {onOpenUsage && <Button size="xs" variant="ghost-muted" type="button" onClick={onOpenUsage}>
              <ChartNoAxesCombined />{t("Usage", "使用量")}</Button>}
            <Tooltip><TooltipTrigger render={<Button size="icon-xs" variant="ghost-muted" type="button" className="ms-auto"
              disabled={loading} onClick={() => void refresh(true)} aria-label={t("Refresh limits", "制限を更新")} />}>
              <RefreshCw className={loading ? "provider-spinning" : undefined}/>
            </TooltipTrigger><TooltipPopup>{t("Refresh limits", "制限を更新")}</TooltipPopup></Tooltip>
          </div>
          {error && <span className="provider-error" role="alert">{error}</span>}
          {limit ? <ProviderLimitsCard limit={limit} compact accentColor={preferences?.[limit.provider]?.accentColor} />
            : <span className="provider-muted">{loading ? t("Reading provider limits…", "プロバイダーの制限を取得中…")
              : t("This provider has no subscription reading.", "このプロバイダーの契約制限情報がありません。")}</span>}
        </ComposerBanner.Body>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>}
  </>;
}

type SidebarLimitsProps = LimitsProps & { sidebarLimits: string; onSidebarLimitsChange: (stored: string) => void };

export function SidebarProviderLimits({invoke, preferences, lastActivity, onOpenUsage, sidebarLimits, onSidebarLimitsChange}: SidebarLimitsProps) {
  const [open, setOpen] = useState<"limits" | "accounts">();
  const selected = sidebarLimitProviders(sidebarLimits);
  const {limits, error, loading, refresh} = useLimits(invoke, selected?.length !== 0, lastActivity);
  const visible = limits.filter(({provider}) => selected?.includes(provider) ?? true);
  if (!visible.length) return null;
  const label = t("Provider limits", "プロバイダーの制限");
  const accounts = t("Accounts", "アカウント");
  const refreshLabel = t("Refresh limits", "制限を更新");
  return <Popover open={!!open} onOpenChange={next => {
    setOpen(next ? "limits" : undefined);
    if (next) void refresh();
  }}>
    <PopoverTrigger aria-label={label}
      className="provider-sidebar-limits flex min-h-8 w-full cursor-pointer flex-wrap items-center gap-1 rounded-md px-1.5 py-1 text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover aria-expanded:bg-sidebar-row-active focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onContextMenu={event => { event.preventDefault(); setOpen(open === "accounts" ? undefined : "accounts"); }}>
      {visible.map(limit => <ProviderLimitRing key={limit.provider} limit={limit} accentColor={preferences?.[limit.provider]?.accentColor} />)}
    </PopoverTrigger>
    <PopoverPopup side="top" align="start" width="lg" padding="compact" aria-label={label} data-keybinding-modal="">
      <div className="flex flex-col gap-2 py-1">
        <div className="flex items-center gap-1">
          {onOpenUsage && <Button variant="ghost-muted" size="xs" onClick={() => { setOpen(undefined); onOpenUsage(); }}>
            <ChartNoAxesCombined className="size-3.5" />{t("Usage", "使用量")}
          </Button>}
          <Button variant={open === "accounts" ? "secondary" : "ghost-muted"} size="xs" aria-pressed={open === "accounts"}
            onClick={() => setOpen(open === "accounts" ? "limits" : "accounts")}>{accounts}</Button>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost-muted" size="icon-xs" className="ms-auto" disabled={loading}
              aria-label={refreshLabel} onClick={() => void refresh(true)} />}>
              <RefreshCw className={loading ? "provider-spinning" : undefined} />
            </TooltipTrigger>
            <TooltipPopup>{refreshLabel}</TooltipPopup>
          </Tooltip>
        </div>
        {error && <span className="text-xs text-destructive" role="alert">{error}</span>}
        {open === "accounts" ? <div role="group" aria-label={accounts} className="flex flex-col gap-0.5">
          {limits.map(limit => <label key={limit.provider}
            className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted/40">
            <Checkbox checked={selected?.includes(limit.provider) ?? true} onCheckedChange={checked => {
              const next = setSidebarLimitProvider(sidebarLimits, limits.map(({provider}) => provider), limit.provider, checked);
              if (next === "-") setOpen(undefined);
              onSidebarLimitsChange(next);
            }} />
            <ProviderMark provider={limit.provider} /><span className="min-w-0 truncate">{limit.name}</span>
          </label>)}
        </div> : visible.map(limit => <ProviderLimitsCard key={limit.provider} limit={limit} compact
          accentColor={preferences?.[limit.provider]?.accentColor} />)}
      </div>
    </PopoverPopup>
  </Popover>;
}

function ProviderLimitRing({limit, accentColor}: {limit: ProviderLimit; accentColor?: string}) {
  const general = limit.windows.filter(({model}) => !model);
  const session = general.find(({kind}) => kind === "session");
  const longer = general.find(({kind}) => kind === "weekly") ?? general.find(({kind}) => kind === "monthly")
    ?? general.find(({id}) => id !== session?.id);
  const color = limitColor(limit.provider, accentColor);
  return <span className="provider-limit-ring" title={limit.name} data-error={limit.error}>
    <svg aria-hidden="true" width={22} height={22} viewBox="0 0 22 22" fill="none" strokeWidth="2">
      {[{radius: 10, window: session}, {radius: 5.5, window: longer}].map(({radius, window}) => {
        const remaining = window ? Math.round(100 - window.usedPercent) : undefined;
        return <g key={radius}>
          <circle cx="11" cy="11" r={radius} stroke="currentColor" strokeOpacity={window ? .25 : .18}
            strokeDasharray={window ? undefined : "1.5 2"}/>
          {remaining !== undefined && remaining > 0 && <circle cx="11" cy="11" r={radius} pathLength="100" strokeLinecap="round"
            stroke={remaining <= 10 ? "var(--destructive)" : color} strokeDasharray={`${remaining} 100`} transform="rotate(-90 11 11)"/>}
        </g>;
      })}
    </svg>
    <ProviderMark provider={limit.provider} size={6}/>
  </span>;
}
