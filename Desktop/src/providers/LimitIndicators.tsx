import { useCallback, useEffect, useState } from "react";
import { ChartNoAxesCombined, Gauge, RefreshCw } from "lucide-react";
import { t } from "../i18n";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ProviderInvoke, ProviderLimit } from "./contract";
import { agentFamily } from "./model";
import { ProviderMark } from "./ProviderMark";
import { sidebarLimitProviders } from "./sidebarLimits";
import { limitColor, limitErrorMessage, limitTitle, ProviderLimitsCard, shortWindowName, untilReset } from "./UsageLimits";
import { type MenuEntry, type PopupAnchor, SidebarMenu } from "../sidebar/controls";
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
  const {limits, error, loading, refresh} = useLimits(invoke, relevant, lastActivity);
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

type SidebarLimitsProps = LimitsProps & { sidebarLimits: string; onChooseLimits?: () => void };

export function SidebarProviderLimits({invoke, preferences, lastActivity, onOpenUsage, sidebarLimits, onChooseLimits}: SidebarLimitsProps) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<PopupAnchor>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const selected = sidebarLimitProviders(sidebarLimits);
  const {limits, error, refresh} = useLimits(invoke, selected?.length !== 0, lastActivity);
  const visible = limits.filter(({provider}) => selected?.includes(provider) ?? true);
  if (!visible.length) return null;
  const label = t("Provider limits", "プロバイダーの制限");
  const items: MenuEntry[] = [
    ...(onChooseLimits ? [{label: t("Choose limits…", "表示する上限を選ぶ…"), choose: onChooseLimits}] : []),
    ...(onOpenUsage ? [{label: t("Open Usage", "使用量を開く"), choose: onOpenUsage}] : []),
  ];
  return <Popover open={open} onOpenChange={next => {
    setOpen(next);
    if (next) void refresh();
  }}>
    <PopoverTrigger aria-label={label}
      className="provider-sidebar-limits flex min-h-8 w-full cursor-pointer flex-wrap items-center gap-1 rounded-md px-1.5 py-1 text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover aria-expanded:bg-sidebar-row-active focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onContextMenu={event => {
        event.preventDefault();
        if (!items.length) return;
        setOpen(false);
        setMenu({x: event.clientX, y: event.clientY, restoreFocus: event.currentTarget});
      }}>
      {visible.map(limit => <ProviderLimitRing key={limit.provider} limit={limit} accentColor={preferences?.[limit.provider]?.accentColor} />)}
    </PopoverTrigger>
    <PopoverPopup side="top" align="start" padding="compact" className="w-62 max-w-[calc(100vw-2rem)]" aria-label={label} data-keybinding-modal="">
      <SidebarLimitsDetails limits={visible} error={error} preferences={preferences} />
    </PopoverPopup>
    {menu && <SidebarMenu label={label} anchor={menu} items={items} close={closeMenu} />}
  </Popover>;
}

/** The details above the limits row: per account, each window's share left and the time until it resets. */
function SidebarLimitsDetails({limits, error, preferences}: {limits: ProviderLimit[]; error?: string; preferences?: Workspace['providers']}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), minute / 2);
    return () => clearInterval(timer);
  }, []);
  return <div className="flex flex-col gap-2.5 py-0.5 text-xs">
    {error && <span className="text-destructive" role="alert">{error}</span>}
    {limits.map(limit => {
      const color = limitColor(limit.provider, preferences?.[limit.provider]?.accentColor);
      return <section key={limit.provider} className="flex min-w-0 flex-col gap-1">
        <h3 className="flex min-w-0 items-center gap-1.5 font-semibold">
          <ProviderMark provider={limit.provider} size={12} /><span className="truncate">{limitTitle(limit)}</span>
        </h3>
        {limit.error && <p className="text-muted-foreground">{limitErrorMessage(limit.error)}</p>}
        {limit.windows.map(window => {
          const remaining = Math.round(100 - window.usedPercent);
          const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
          const duration = untilReset(reset, now);
          return <div key={window.id} className={"flex min-w-0 items-center gap-1.5" + (limit.error ? " opacity-50" : "")}>
            <svg aria-hidden="true" className="flex-none text-muted-foreground" width={14} height={14} viewBox="0 0 14 14" fill="none" strokeWidth="2">
              <circle cx="7" cy="7" r="6" stroke="currentColor" strokeOpacity=".25" />
              {remaining > 0 && <circle cx="7" cy="7" r="6" pathLength="100" strokeLinecap="round"
                stroke={remaining <= 10 ? "var(--destructive)" : color} strokeDasharray={`${remaining} 100`} transform="rotate(-90 7 7)" />}
            </svg>
            <span className="truncate text-muted-foreground">{shortWindowName(window)}</span>
            <span className="font-semibold tabular-nums">{remaining}%</span>
            {Number.isFinite(reset) && <span className="ms-auto flex-none ps-1.5 text-muted-foreground tabular-nums">
              {duration ? t(`${duration} to reset`, `あと${duration}`) : t("Resets momentarily", "まもなくリセット")}
            </span>}
          </div>;
        })}
      </section>;
    })}
  </div>;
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
