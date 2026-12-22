// Adapted from T3 Code v0.1.16, SnoozePresetsSettings.tsx and SnoozePresetsSettings.logic.ts (MIT).
import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { now } from "../domain";
import { t } from "../i18n";
import { defaultSnoozeOptions, maximumSnoozeMinutes, snoozeDay, type SavedSnoozeOption as Option } from "../remote/snoozeOption";
import { resolveSnoozeOptions, threadSnoozePresets } from "../remote/threadRows";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { NumberField, NumberFieldDecrement, NumberFieldGroup, NumberFieldIncrement, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { Row } from "./components";
import { ThreadSection } from "./ThreadSettingRow";
import type { SaveSettings } from "./WorkspaceSettings";

const units = {minutes: 1, hours: 60, days: 1440};
type Unit = keyof typeof units;
const splitUnit = (minutes: number): Unit => minutes % units.days === 0 ? "days" : minutes % units.hours === 0 ? "hours" : "minutes";
const candidates: Option[] = [...defaultSnoozeOptions, {after: {minutes: 30}}, {at: {day: "saturday", time: "09:00"}}, {after: {minutes: 1440}}];
const id = (item: Option) => "after" in item ? String(item.after.minutes) : item.at.day + "-" + item.at.time;
const signature = (items: Option[]) => items.map(id).join(",");
const sortedSignature = (items: Option[]) => items.map(id).sort().join(",");

function DurationFields({minutes, change}: {minutes: number; change: (minutes: number) => void}) {
  const [chosenUnit, setChosenUnit] = useState(() => splitUnit(minutes));
  const unit = minutes % units[chosenUnit] === 0 ? chosenUnit : splitUnit(minutes);
  const amount = minutes / units[unit];
  const maximum = Math.floor(maximumSnoozeMinutes / units[unit]);
  const [draft, setDraft] = useState<number | null>(amount);
  useEffect(() => setDraft(amount), [amount, unit]);
  const labels = {
    minutes: t(amount === 1 ? "minute" : "minutes", "分"),
    hours: t(amount === 1 ? "hour" : "hours", "時間"),
    days: t(amount === 1 ? "day" : "days", "日"),
  };
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <NumberField size="sm" className="w-32" min={1} max={maximum} step={1} value={draft} onValueChange={setDraft}
      onValueCommitted={value => {
        const next = value == null ? amount : Math.min(maximum, Math.max(1, Math.round(value)));
        setDraft(next);
        if (next !== amount) change(next * units[unit]);
      }}>
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={t("Decrease", "減らす")} />
        <NumberFieldInput aria-label={t("Amount", "数値")} onKeyDown={commitNumberFieldOnEnter} />
        <NumberFieldIncrement aria-label={t("Increase", "増やす")} />
      </NumberFieldGroup>
    </NumberField>
    <Select value={unit} items={labels} onValueChange={value => {
      if (value === "minutes" || value === "hours" || value === "days") {
        setChosenUnit(value);
        change(Math.min(amount * units[value], maximumSnoozeMinutes));
      }
    }}>
      <SelectTrigger size="sm" className="w-28" aria-label={t("Unit", "単位")}><SelectValue /></SelectTrigger>
      <SelectPopup>
        {Object.entries(labels).map(([value, label]) => <SelectItem hideIndicator key={value} value={value}>{label}</SelectItem>)}
      </SelectPopup>
    </Select>
  </div>;
}

function SnoozeFields({option, change}: {option: Option; change: (option: Option) => void}) {
  const [memory, setMemory] = useState({minutes: 60, time: "09:00"});
  const labels = {
    after: t("In", "期間指定"), today: t("Today", "今日"), tomorrow: t("Tomorrow", "明日"),
    monday: t("Monday", "月曜日"), tuesday: t("Tuesday", "火曜日"), wednesday: t("Wednesday", "水曜日"),
    thursday: t("Thursday", "木曜日"), friday: t("Friday", "金曜日"), saturday: t("Saturday", "土曜日"), sunday: t("Sunday", "日曜日"),
  };
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <Select value={"after" in option ? "after" : option.at.day} items={labels} onValueChange={value => {
      if (!value) return;
      if ("after" in option) setMemory({...memory, minutes: option.after.minutes});
      else setMemory({...memory, time: option.at.time});
      if (value === "after") change("after" in option ? option : {after: {minutes: memory.minutes}});
      else {
        const day = snoozeDay.safeParse(value);
        if (day.success) change({at: {day: day.data, time: "at" in option ? option.at.time : memory.time}});
      }
    }}>
      <SelectTrigger size="sm" className="w-32" aria-label={t("When", "タイミング")}><SelectValue /></SelectTrigger>
      <SelectPopup>
        {Object.entries(labels).map(([value, label]) => <SelectItem hideIndicator key={value} value={value}>{label}</SelectItem>)}
      </SelectPopup>
    </Select>
    {"after" in option ? <DurationFields minutes={option.after.minutes} change={minutes => change({after: {minutes}})} />
      : <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t("at", "の")}</span>
        <Input nativeInput type="time" size="sm" className="w-32" aria-label={t("Time", "時刻")} value={option.at.time}
          onChange={event => {
            if (event.target.value) change({at: {...option.at, time: event.target.value}});
          }} />
      </div>}
  </div>;
}

type Entry = {key: number; option: Option};

function sortRows(rows: Entry[], clock: number) {
  const resolved = resolveSnoozeOptions(rows.map(row => row.option), clock);
  return rows.map((row, index) => ({row, wake: resolved[index]?.deadline ?? Infinity}))
    .sort((a, b) => a.wake - b.wake).map(({row}) => row);
}

export function SnoozeSettings({options, save}: {options: Option[]; save: SaveSettings}) {
  const [clock, setClock] = useState(now);
  const [rows, setRows] = useState(() => sortRows(options.map((option, key) => ({key, option})), clock));
  const nextKey = useRef(options.length);
  const pending = useRef<string[]>([]);
  const saved = signature(options);
  const source = useRef(saved);
  const [announced, setAnnounced] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setClock(now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (source.current === saved) return;
    source.current = saved;
    const acknowledged = pending.current.indexOf(saved);
    if (acknowledged !== -1) {
      pending.current.splice(0, acknowledged + 1);
      return;
    }
    pending.current = [];
    const unclaimed = [...rows];
    const entries = options.map(option => {
      const match = unclaimed.findIndex(row => id(option) === id(row.option));
      return match < 0 ? {key: nextKey.current++, option} : unclaimed.splice(match, 1)[0]!;
    });
    setRows(sortRows(entries, clock));
  }, [saved, options, rows, clock]);
  const update = async (next: Entry[], reset = false) => {
    const values = next.map(row => row.option);
    const current = signature(rows.map(row => row.option));
    if (!reset && signature(values) === current) return;
    const write = signature(reset ? defaultSnoozeOptions : values);
    pending.current.push(write);
    setRows(next);
    if (!await save({action: "workspace", patch: {snoozeOptions: reset ? null : values}})) {
      const failed = pending.current.indexOf(write);
      if (failed !== -1) {
        pending.current.splice(failed, 1);
        setRows(active => active === next ? rows : active);
      }
    } else if (next.length > rows.length && !reset) setAnnounced(value => value + 1);
  };
  const values = rows.map(row => row.option);
  const defaults = sortedSignature(values) === sortedSignature(defaultSnoozeOptions);
  const resolved = resolveSnoozeOptions(values, clock);
  const seen = new Set<string>();
  const wakes = new Set<number>();
  const menu = threadSnoozePresets({snoozeOptions: values}, clock);
  const order = menu.map(item => menu.filter(other => other.label === item.label).length > 1 ? item.label + " " + item.detail : item.label);
  const atLimit = rows.length >= 8;
  const reset = () => void update(sortRows(defaultSnoozeOptions.map(option => ({key: nextKey.current++, option})), clock), true);
  return <ThreadSection title={t("Snooze", "スヌーズ")}>
    <Row title={t("Snooze options", "スヌーズのオプション")} id="snooze-options" reset={defaults ? undefined : reset}
      description={t("Choices in every snooze menu, listed soonest first. Weekdays mean the next one after today.",
        "すべてのスヌーズメニューに表示される選択肢で、早い順に並びます。曜日は今日以降の次のその曜日を指します。")}
      body={<div className="flex flex-col gap-1.5 pt-3 pb-2" onBlur={event => {
        const list = event.currentTarget;
        const next = event.relatedTarget;
        if (list.contains(next) || next instanceof Element && next.closest('[data-slot="select-popup"]')) return;
        queueMicrotask(() => {
          if (list.isConnected && !list.contains(document.activeElement) && !document.activeElement?.closest('[data-slot="select-popup"]')) {
            setRows(active => sortRows(active, clock));
          }
        });
      }}>
        {rows.map((row, index) => {
          const wake = resolved[index];
          const minute = wake && Math.floor(wake.deadline / 60);
          const message = !wake ? t("Passed for today", "今日はすでに過ぎています")
            : seen.has(wake.id) ? t("Duplicate of an option above", "上のオプションと重複しています")
            : minute != null && wakes.has(minute) ? t("Same time as an option above", "上のオプションと同じ時刻です") : undefined;
          if (wake && minute != null) { seen.add(wake.id); wakes.add(minute); }
          return <div key={row.key} role="group" aria-label={t("Snooze option " + (index + 1), "スヌーズのオプション " + (index + 1))}
            className="flex flex-wrap items-center gap-2">
            <SnoozeFields option={row.option} change={option => void update(rows.map(item => item === row ? {...item, option} : item))} />
            <div className="ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <span className="truncate">{!message && wake ? <>
                <span className="text-foreground">{wake.label}</span><span className="ps-2 tabular-nums">{wake.detail}</span>
              </> : message}</span>
              <Button variant="ghost-muted" size="icon-sm" aria-label={t("Remove snooze option " + (index + 1), "スヌーズのオプション " + (index + 1) + " を削除")}
                onClick={() => void update(rows.filter(item => item !== row))}><X /></Button>
            </div>
          </div>;
        })}
        <p className="text-xs text-muted-foreground">{!order.length ? t("Menus offer only Custom…", "メニューにはカスタムのみが表示されます")
          : t("Current menu", "現在のメニュー") + " · " + order.join(" · ")}</p>
        <div>
          <Button variant="ghost-muted" size="compact" aria-disabled={atLimit || undefined}
            onClick={atLimit ? undefined : () => {
              const option = candidates.find(item => !values.some(value => id(item) === id(value))) ?? {after: {minutes: 60}};
              void update([...rows, {key: nextKey.current++, option}]);
            }}><Plus />{t("Add option", "オプションを追加")}</Button>
          {atLimit && <span className="ps-2 text-xs text-muted-foreground">{t("Up to 8 options", "最大8件まで")}</span>}
          <span className="sr-only" aria-live="polite">{announced > 0 && t("Snooze option added", "スヌーズの選択肢を追加しました")}</span>
        </div>
      </div>} />
  </ThreadSection>;
}
