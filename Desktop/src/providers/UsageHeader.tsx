// Adapted from T3 Code v0.1.16, apps/web/src/components/usage/UsagePage.tsx (MIT).
import { orderedProjects } from "../workspace/project-order";
import { ChevronDown, RefreshCw, X } from "lucide-react";
import type { Workspace } from "../domain";
import { t } from "../i18n";
import { effectiveShortcutLabel } from "../keys/config";
import type { KeyCommand } from "../keys/contract";
import { keyboardPlatform, useKeyRules } from "../keys/useKeybindings";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem, WorkspaceBreadcrumbSeparator } from "../ui/WorkspaceBreadcrumb";
import { providerName } from "./model";
import { ProviderMark } from "./ProviderMark";

export type UsageMetric = "cost" | "tokens" | "limits";
interface Option { value: string; label: string; command: KeyCommand }
interface Props {
  workspace: Workspace;
  metric: UsageMetric;
  days: number;
  loading: boolean;
  projectID: string;
  providers: string[];
  hidden: string[];
  setProject: (id: string) => void;
  setHidden: (hidden: string[]) => void;
  setMetric: (value: UsageMetric) => void;
  setDays: (value: number) => void;
  refresh: () => void;
  close?: () => void;
}

function UsageChoice({ value, label, items, change, compact }: {
  value: string; label: string; items: Option[]; change: (value: string) => void; compact: boolean;
}) {
  const rules = useKeyRules();
  const title = (item: Option) => {
    const shortcut = effectiveShortcutLabel(item.command, { platform: keyboardPlatform, usagePageOpen: true }, rules);
    return shortcut ? item.label + " (" + shortcut + ")" : item.label;
  };
  if (!compact) return <ToggleGroup aria-label={label} variant="segmented" value={[value]}
    onValueChange={next => { if (next[0]) change(next[0]); }}>
    {items.map(item => <Toggle key={item.value} value={item.value} title={title(item)}>{item.label}</Toggle>)}
  </ToggleGroup>;
  return <Select value={value} onValueChange={next => { if (next) change(next); }}>
    <SelectTrigger aria-label={label} size="compact" variant="ghost" className="w-auto min-w-0">
      <SelectValue>{items.find(item => item.value === value)?.label}</SelectValue>
    </SelectTrigger>
    <SelectPopup align="end" alignItemWithTrigger={false}>
      {items.map(item => <SelectItem key={item.value} value={item.value} title={title(item)}>{item.label}</SelectItem>)}
    </SelectPopup>
  </Select>;
}

const name = (id: string) => id ? providerName(id) : t("Unknown provider", "不明なプロバイダー");
const triggerStyle = "group/filter min-w-0 max-w-full text-foreground";
const down = <ChevronDown className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/filter:opacity-100 group-focus-visible/filter:opacity-100 group-data-popup-open/filter:opacity-100" aria-hidden />;

function UsageProviders({ providers, hidden, setHidden }: Pick<Props, "providers" | "hidden" | "setHidden">) {
  const all = t("All providers", "すべてのプロバイダー");
  const visible = providers.filter(id => !hidden.includes(id));
  const label = visible.length === providers.length ? all : !visible.length ? t("No providers", "プロバイダーなし")
    : visible.length === 1 ? name(visible[0]!) : t(visible.length + " providers", visible.length + " プロバイダー");
  return <Menu>
    <MenuTrigger render={<InlineButton />} className={triggerStyle}>
      <span className="min-w-0 truncate">{label}</span>{down}
    </MenuTrigger>
    <MenuPopup align="start">
      <MenuCheckboxItem checked={visible.length === providers.length} closeOnClick={false}
        onCheckedChange={checked => setHidden(checked ? [] : providers)}>{all}</MenuCheckboxItem>
      {providers.length > 0 && <MenuSeparator />}
      {providers.map(provider => <MenuCheckboxItem key={provider} checked={!hidden.includes(provider)} closeOnClick={false}
        onCheckedChange={checked => setHidden(checked ? hidden.filter(id => id !== provider) : [...hidden, provider])}>
        <span className="flex min-w-0 items-center gap-2"><ProviderMark provider={provider} size={14} />
          <span className="truncate">{name(provider)}</span>
        </span>
      </MenuCheckboxItem>)}
    </MenuPopup>
  </Menu>;
}

export function UsageHeader(props: Props) {
  const { metric, days, loading, close, workspace, projectID, setProject } = props;
  const periods: Option[] = [
    { value: "1", label: t("Past 24h", "過去 24 時間"), command: "usage.period.day" },
    { value: "7", label: t("7 days", "7 日間"), command: "usage.period.week" },
    { value: "30", label: t("30 days", "30 日間"), command: "usage.period.month" },
    { value: "90", label: t("90 days", "90 日間"), command: "usage.period.quarter" },
  ];
  const metrics: Option[] = [
    { value: "cost", label: t("Cost", "コスト"), command: "usage.cost" },
    { value: "tokens", label: t("Tokens", "トークン"), command: "usage.tokens" },
    { value: "limits", label: t("Limits", "上限"), command: "usage.limits" },
  ];
  const projects = [{ id: "", title: t("All projects", "すべてのプロジェクト") },
    ...orderedProjects(workspace).map(entry => ({ id: entry.id,
      title: entry.kind === "scratch" ? t("No project", "プロジェクトなし") : entry.title }))];
  const filters = (compact: boolean) => <>
    {metric !== "limits" && <UsageChoice compact={compact} value={String(days)} label={t("Period", "使用量の期間")}
      items={periods} change={value => props.setDays(Number(value))} />}
    <UsageChoice compact={compact} value={metric} label={t("Usage metric", "使用量の指標")} items={metrics}
      change={value => { if (value === "tokens" || value === "cost" || value === "limits") props.setMetric(value); }} />
    <Button onClick={props.refresh} aria-label={metric === "limits" ? t("Refresh limits", "上限を更新") : t("Refresh usage", "使用量を更新")}
      aria-busy={loading} disabled={loading} size="icon-sm" variant="ghost">
      <RefreshCw className={loading ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
    </Button>
  </>;
  return <header className="@container/usage-header flex min-h-12 shrink-0 items-center gap-1 border-b ps-5 pe-2">
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex">
      <WorkspaceBreadcrumb ariaLabel={t("Usage breadcrumb", "使用量の階層")}>
        <WorkspaceBreadcrumbItem>{t("Usage", "使用量")}</WorkspaceBreadcrumbItem>
        {metric !== "limits" && <>
          <WorkspaceBreadcrumbSeparator />
          <WorkspaceBreadcrumbItem className="min-w-10 shrink">
            <Menu>
              <MenuTrigger render={<InlineButton />} aria-label={t("Project", "プロジェクト")} className={triggerStyle}>
                <span className="min-w-0 truncate">{projects.find(entry => entry.id === projectID)?.title || projects[0]?.title}</span>{down}
              </MenuTrigger>
              <MenuPopup align="start">
                <MenuRadioGroup value={projectID} onValueChange={setProject}>
                  {projects.map(project => <MenuRadioItem key={project.id} value={project.id} closeOnClick>{project.title}</MenuRadioItem>)}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          </WorkspaceBreadcrumbItem>
        </>}
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-10"><UsageProviders {...props} /></WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      <div className="ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex">{filters(false)}</div>
      <div className="ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden">{filters(true)}</div>
    </div>
    {close && <Tooltip>
      <TooltipTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("Close", "閉じる")} onClick={close}><X /></Button>} />
      <TooltipPopup side="bottom">{t("Close (Esc)", "閉じる (Esc)")}</TooltipPopup>
    </Tooltip>}
  </header>;
}
