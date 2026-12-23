// UsagePage, UsageProviderChart and UsageLimits from T3 Code v0.1.16, adapted for HiveVibe Code's saved workspace usage.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { UsageHeader, type UsageMetric as Metric } from "./UsageHeader";
import { UsageProviderChart, usageColor, usagePeriod } from "./UsageProviderChart";
import { ProviderMark } from "./ProviderMark";
import { t } from "../i18n";
import type { Workspace } from "../domain";
import type { KeyCommand } from "../keys/contract";
import { useKeybindings } from "../keys/useKeybindings";
import type { ProviderInvoke, ProviderLimit, UsageRecord } from "./contract";
import { providerName } from "./model";
import "./providers.css";
import { ProviderLimitsCard } from "./UsageLimits";

const day = 86_400_000;
type UsageProps = {workspace: Workspace; invoke: ProviderInvoke; initialMetric?: Metric; onDismiss?: () => void};
const metricCommands: Partial<Record<KeyCommand, Metric>> = {
  "usage.cost": "cost", "usage.tokens": "tokens", "usage.limits": "limits",
};
const periodCommands: Partial<Record<KeyCommand, number>> = {
  "usage.period.day": 1, "usage.period.week": 7, "usage.period.month": 30, "usage.period.quarter": 90,
};

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function sinceFor(days: number): number {
  if (days === 1) return Math.floor(Date.now() / 60_000) * 60_000 - day;
  const start = new Date(startOfDay(Date.now()));
  start.setDate(start.getDate() - days + 1);
  return start.getTime();
}

export function UsageSettings({workspace, invoke, initialMetric, onDismiss}: UsageProps) {
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => { page.current?.focus({ preventScroll: true }); }, []);
  const [metric, setMetric] = useState<Metric>(initialMetric ?? "tokens");
  const [days, setDays] = useState(30);
  const [projectID, setProject] = useState("");
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const [hidden, setHidden] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState<string>();
  const [usage, setUsage] = useState<UsageRecord[]>([]);
  const [limits, setLimits] = useState<ProviderLimit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  useKeybindings({
    context: { usagePageOpen: true },
    onCommand(command, event) {
      if (event.target instanceof HTMLElement &&
        (event.target.closest("input, textarea, select, [role=combobox], [role=listbox]") || event.target.isContentEditable)) return false;
      if (command === "usage.open" && onDismiss) { onDismiss(); return true; }
      const nextMetric = metricCommands[command];
      if (nextMetric) {
        setMetric(nextMetric);
        setRefresh(0);
        return true;
      }
      const nextPeriod = periodCommands[command];
      if (!nextPeriod) return false;
      if (metric !== "limits") setDays(nextPeriod);
      return true;
    },
  });
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    const request = metric === "limits" ? invoke({type: "providerLimits", refresh: refresh > 0})
      : invoke({type: "providerUsage", since: sinceFor(days), projectID: projectID || undefined});
    void request.then((result) => {
      if (!active) return;
      if (result.type === "providerUsage") setUsage(result.usage);
      else if (result.type === "providerLimits") setLimits(result.limits);
      else if (result.type === "error") setError(result.error);
    }).catch((error: Error) => { if (active) setError(error.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [metric, days, projectID, refresh, invoke]);

  const providers = [...new Set([workspace.model.provider, ...usage.map(row => row.provider ?? ""), ...limits.map(row => row.provider)])];
  const rows = new Map<string, {name: string; detail?: string; value?: number; time?: number}>();
  const visible = usage.filter((record) => !hidden.includes(record.provider ?? ""));
  const value = (record: UsageRecord) => metric === "cost" ? record.cost : record.tokens;
  const modelID = (record: UsageRecord) => JSON.stringify([record.provider, record.model]);
  const selectedRows = modelFilter ? visible.filter((record) => modelID(record) === modelFilter) : visible;
  const sum = (values: Array<number | undefined>) => values.some((value) => value != null)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : undefined;
  const total = sum(selectedRows.map(value));
  const unreported = selectedRows.some((record) => value(record) == null);
  const priced = selectedRows.filter((record) => record.cost != null);
  const providerCosts = priced.filter((record) => record.costFromProvider).length;
  const costBasis = providerCosts === 0 ? t("Pi estimates in USD", "Pi による米ドルでの推定")
    : providerCosts === priced.length ? t("Provider-reported cost in USD", "プロバイダー報告の米ドル費用")
    : t("Provider-reported cost and Pi estimates in USD", "プロバイダー報告値と Pi 推定値（米ドル）");
  for (const record of selectedRows) {
    const bucket = breakdown === "time" ? usagePeriod(record.timestamp, days) : undefined;
    const key = bucket == null ? modelID(record) : String(bucket);
    const row = rows.get(key);
    if (row) row.value = sum([row.value, value(record)]);
    else rows.set(key, {
      name: bucket == null ? record.model || t("Unknown model", "不明なモデル")
        : new Date(bucket).toLocaleString(undefined, days === 1 ? {hour: "numeric"} : {month: "short", day: "numeric"}),
      detail: bucket == null && record.provider ? providerName(record.provider) : undefined,
      time: bucket, value: value(record),
    });
  }
  const ordered = [...rows].sort(([, a], [, b]) => breakdown === "time" ? (b.time ?? 0) - (a.time ?? 0) : (b.value ?? 0) - (a.value ?? 0));
  const peak = ordered.reduce((max, [, row]) => Math.max(max, row.value ?? 0), 0);
  const format = (value: number | undefined, money = metric === "cost") => value == null
    ? (money ? t("Unknown cost", "費用不明") : t("Unknown tokens", "トークン数不明"))
    : new Intl.NumberFormat(undefined, money
    ? {style: "currency", currency: "USD", maximumFractionDigits: 4}
    : {maximumFractionDigits: 0}).format(value);
  const showingLimits = limits.filter(limit => !hidden.includes(limit.provider));
  const back = () => { setModelFilter(undefined); setBreakdown("model"); };
  const atModel = modelFilter !== undefined;
  const overTime = days === 1 ? t("By hour", "時間別") : t("By day", "日別");

  return <div ref={page} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" data-keybinding-scope="usage"
    onBlurCapture={event => {
      // A responsive control becomes hidden before Chromium releases focus from it.
      if (!event.relatedTarget && !event.target.offsetWidth) {
        const surface = event.currentTarget;
        requestAnimationFrame(() => {
          if (surface.isConnected && surface.ownerDocument.activeElement === surface.ownerDocument.body) {
            surface.focus({ preventScroll: true });
          }
        });
      }
    }}>
    <UsageHeader {...{ workspace, metric, days, loading, projectID, providers, hidden, setDays }}
      setProject={id => { setProject(id); if (atModel) back(); }}
      setHidden={ids => { setHidden(ids); if (atModel) back(); }}
      setMetric={next => { setMetric(next); setRefresh(0); }} refresh={() => setRefresh(current => current + 1)} close={onDismiss} />
    <ScrollArea className="min-h-0 flex-1" observeContent>
      <div className="hvc-provider-settings provider-usage mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 pt-6 pb-12 sm:px-6">
        {error && <div className="provider-error" role="alert">{error}</div>}
        {metric === "limits" ? <>
          {showingLimits.map(limit => <ProviderLimitsCard key={limit.provider} limit={limit} accentColor={workspace.providers?.[limit.provider]?.accentColor} />)}
          {!error && !showingLimits.length && <p className="py-12 text-center text-sm text-muted-foreground">
            {loading ? t("Reading provider limits…", "プロバイダーの制限を取得中…")
              : limits.length ? t("No providers selected.", "プロバイダーが選択されていません。")
              : t("No signed-in providers reported limits.", "サインイン済みのプロバイダーから制限情報が報告されていません。")}
          </p>}
        </> : <>
          {atModel && <div className="flex items-center gap-2">
            <Button variant="ghost-muted" size="sm" onClick={back}><ArrowLeft />{t("Back to usage", "使用量に戻る")}</Button>
            <span className="truncate font-medium">{selectedRows[0]?.model || t("Unknown model", "不明なモデル")}</span>
          </div>}
          {!ordered.length && !error && <p className="py-12 text-center text-sm text-muted-foreground">
            {loading ? t("Reading saved usage…", "保存済みの使用量を読み込み中…")
              : t("No saved assistant messages for these filters and period.", "この絞り込み条件と期間に該当する保存済みの応答はありません。")}
          </p>}
          {ordered.length > 0 && <div className="flex flex-col gap-6" aria-busy={loading}>
            <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
              <div className="flex min-w-0 flex-col gap-5">
                <div className="flex flex-col gap-1">
                  <p className="wrap-anywhere text-4xl font-semibold text-foreground tabular-nums">{format(total)}</p>
                  {unreported && total != null && <span className="text-xs text-muted-foreground">{t("+ unreported", "＋ 未報告")}</span>}
                  <p className="text-xs text-muted-foreground">{t(selectedRows.length + (selectedRows.length === 1 ? " assistant message" : " assistant messages"),
                    "アシスタントのメッセージ " + selectedRows.length + " 件")}</p>
                  {metric === "cost" && priced.length > 0 && <span className="text-xs text-muted-foreground">{costBasis}</span>}
                </div>
                <div className="flex flex-col gap-2">
                  {providers.map(id => {
                    const records = selectedRows.filter(row => (row.provider ?? "") === id);
                    if (!records.length) return null;
                    return <div className="flex items-baseline justify-between gap-4" key={id}>
                      <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                        <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: usageColor(id) }} />
                        <ProviderMark provider={id} /><span className="truncate">{id ? providerName(id) : t("Unknown provider", "不明なプロバイダー")}</span>
                      </span>
                      <span className="tabular-nums">{format(sum(records.map(value)))}</span>
                    </div>;
                  })}
                </div>
              </div>
              <div className="flex min-w-0 flex-col gap-3">
                <h2 className="text-sm font-medium text-foreground">{overTime}</h2>
                <UsageProviderChart records={selectedRows} days={days} metric={metric} format={format} />
              </div>
            </section>
            {atModel && <dl className="grid grid-cols-2 gap-4 lg:grid-cols-3">
              {([
                ["tokens", t("Tokens", "トークン")], ["input", t("Input tokens", "入力トークン")], ["output", t("Output tokens", "出力トークン")],
                ["cacheRead", t("Cache read tokens", "キャッシュ読み取りトークン")], ["cacheWrite", t("Cache write tokens", "キャッシュ書き込みトークン")],
                ["cost", t("Cost", "コスト")],
              ] as const).map(([kind, label]) => <div key={kind} className="min-w-0">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 font-medium tabular-nums">{format(sum(selectedRows.map(record => record[kind])), kind === "cost")}</dd>
              </div>)}
            </dl>}
            <section className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-medium text-foreground">{breakdown === "time" ? overTime : t("By model", "モデル別")}</h2>
                {!atModel && <ToggleGroup aria-label={t("Breakdown", "内訳")} value={[breakdown]}
                  onValueChange={next => { if (next[0]) setBreakdown(next[0] === "time" ? "time" : "model"); }}>
                  <Toggle value="model">{t("Model", "モデル")}</Toggle>
                  <Toggle value="time">{days === 1 ? t("Hour", "時間") : t("Day", "日")}</Toggle>
                </ToggleGroup>}
              </div>
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60">
                {ordered.map(([id, row]) => {
                  const content = <>
                    <span className="min-w-0 flex-1 truncate text-start">{row.name}
                      {row.detail && <span className="ms-2 text-muted-foreground">{row.detail}</span>}
                    </span>
                    <span className="hidden h-2 w-1/3 overflow-hidden rounded-full bg-muted sm:block">
                      {row.value != null && <span className="block h-full rounded-full bg-primary/80" style={{ width: (peak ? row.value / peak * 100 : 0) + "%" }} />}
                    </span>
                    <span className="min-w-24 text-end tabular-nums">{format(row.value)}</span>
                  </>;
                  return breakdown === "model" && !atModel ? <button type="button" key={id} aria-label={row.name}
                    className="flex w-full cursor-pointer items-center gap-4 px-4 py-3 hover:bg-muted/40" onClick={() => { setModelFilter(id); setBreakdown("time"); }}>
                    {content}<ChevronRight className="size-4 text-muted-foreground" />
                  </button> : <div className="flex items-center gap-4 px-4 py-3" key={id}>{content}</div>;
                })}
              </div>
            </section>
          </div>}
        </>}
      </div>
    </ScrollArea>
  </div>;
}
