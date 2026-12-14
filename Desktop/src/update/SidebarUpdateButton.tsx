// Adapted from T3 Code v0.1.16, apps/web/src/components/sidebar/{SidebarUpdatePill,DesktopUpdateStatusIcon,SidebarUpdateReleaseNotes}.tsx (MIT).
import { Check, Download, ExternalLink, RotateCw } from "lucide-react";
import { useState } from "react";
import { t } from "../i18n";
import { cn } from "../ui/cn";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { UpdateAction, UpdateState } from "./updater";
import { updateControl } from "./view";

const radius = 14;
const circumference = 2 * Math.PI * radius;

function StatusIcon({ icon, percent = 0 }: { icon: ReturnType<typeof updateControl>["icon"]; percent?: number }) {
  if (icon === "available") return <span className="relative grid size-4 place-items-center">
    <Download className="size-4"/>
    <span aria-hidden className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current ring-2 ring-sidebar-control-surface"/>
  </span>;
  if (icon === "downloading") return <span className="relative grid size-8 place-items-center">
    <svg aria-hidden className="pointer-events-none absolute inset-0 size-full -rotate-90" viewBox="0 0 32 32">
      <circle cx="16" cy="16" r={radius} fill="none" className="stroke-current/22" strokeWidth="1.5"/>
      <circle cx="16" cy="16" r={radius} fill="none" stroke="currentColor" strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - Math.min(100, Math.max(0, percent)) / 100)} strokeLinecap="round" strokeWidth="1.5"
        className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"/>
    </svg>
    <Download className="size-4"/>
  </span>;
  // The arc starts past the stretch under the badge, so it ends in its own round cap beside it.
  if (icon === "downloaded") return <span className="relative grid size-4 place-items-center">
    <RotateCw className="size-4 [&>path:first-child]:[stroke-dasharray:100] [&>path:first-child]:[stroke-dashoffset:-15]"/>
    <span className="absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background">
      <Check className="size-2" strokeWidth={3}/>
    </span>
  </span>;
  return <RefreshIcon className="size-4" refreshing={icon === "checking"}/>;
}

export function SidebarUpdateButton({ state, invoke, openExternal }: {
  state: UpdateState; openExternal(url: string): void;
  /** Runs what the button offers now. The owner confirms an install before it restarts the app. */
  invoke(action: UpdateAction): void;
}) {
  const view = updateControl(state);
  const { notes } = view;
  const [showNotes, setShowNotes] = useState(false);
  // aria-disabled keeps the tooltip and the notes reachable while a click does nothing.
  const button = <button type="button" data-testid="sidebar-update" aria-label={[view.tooltip, view.detail].filter(Boolean).join(": ")}
    aria-disabled={view.disabled || undefined}
    className={cn(
      "inline-flex size-8 shrink-0 items-center justify-center rounded-full border-0 p-0 outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
      view.disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
      view.filled ? "bg-sidebar-control-surface text-sidebar-foreground" : "bg-transparent text-(--sidebar-icon-color)",
      view.disabled && !view.filled && "opacity-60",
    )}
    onClick={() => { if (!view.disabled) invoke(view.action); }}>
    <StatusIcon icon={view.icon} percent={state.percent}/>
  </button>;
  return notes ? <Popover open={showNotes} onOpenChange={(open, details) => {
      if (details.reason === "trigger-press") details.cancel();
      else setShowNotes(open);
    }}>
      <PopoverTrigger openOnHover delay={300} closeDelay={150} render={button}/>
      <PopoverPopup side="top" align="center" tooltipStyle initialFocus={false} aria-label={t("Update release notes", "更新のリリースノート")}>
        <div className="flex w-fit max-w-[min(24rem,calc(100vw-2rem))] flex-col text-left text-pretty" data-testid="sidebar-update-notes">
          <div className="px-1">
            <div className="text-sm leading-5 font-medium">{notes.title}</div>
            {notes.subtitle && <div className="mt-0.5 text-xs leading-4 text-muted-foreground">{notes.subtitle}</div>}
          </div>
          <div className="max-h-[min(28rem,calc(100vh-6rem))] overflow-y-auto px-1 pt-3 pb-1">
            <ul className="space-y-1.5 pl-4 text-xs leading-5 text-popover-foreground/90">
              {notes.changes.map((change, index) => <li className="list-disc break-words" key={index}>{change}</li>)}
            </ul>
            <a href={notes.url} onClick={(event) => { event.preventDefault(); openExternal(notes.url); }}
              className="mt-1 inline-flex items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              {notes.link}<ExternalLink aria-hidden className="size-3 shrink-0" strokeWidth={2}/>
            </a>
          </div>
        </div>
      </PopoverPopup>
    </Popover> : <Tooltip>
    <TooltipTrigger render={button}/>
    <TooltipPopup side="top" align="center">
      {view.detail ? <div className="text-left"><div className="font-medium">{view.tooltip}</div><div className="text-muted-foreground">{view.detail}</div></div>
        : <span className="whitespace-pre-line">{view.tooltip}</span>}
    </TooltipPopup>
  </Tooltip>;
}
