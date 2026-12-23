// Adapted from T3 Code v0.1.16, components/CustomSnoozeDialog.tsx (MIT).
import { CalendarIcon, Settings2Icon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { now } from "../domain";
import { workspaceDate, workspaceTime } from "../workspace/time";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { NumberField, NumberFieldDecrement, NumberFieldGroup, NumberFieldIncrement, NumberFieldInput } from "../ui/number-field";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

function localTime(when: Date) {
  const pad = (number: number) => String(number).padStart(2, "0");
  return {
    day: `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`,
    time: `${pad(when.getHours())}:${pad(when.getMinutes())}`,
  };
}

const unitSeconds = { minutes: 60, hours: 3600, days: 86400 };

export function customSnoozeDate(day: string, time: string, clock: number): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return;
  const wake = new Date(`${day}T${time}:00`);
  const deadline = workspaceTime(wake);
  if (!Number.isFinite(deadline) || deadline <= clock) return;
  const fields = localTime(wake);
  if (fields.day === day && fields.time === time) return deadline;
}

export function customSnoozeDuration(amount: string, unit: keyof typeof unitSeconds, clock: number): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount.trim())) return;
  const seconds = Number(amount) * unitSeconds[unit];
  const deadline = clock + seconds;
  if (seconds > 0 && Number.isFinite(workspaceDate(deadline).getTime())) return deadline;
}

export function SnoozeDialog({ onClose, onSubmit, editOptions }: {
  onClose: () => void; onSubmit: (until: number) => Promise<unknown>; editOptions: () => void;
}) {
  const id = useId();
  const locale = t("en-US", "ja-JP");
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const [today, setToday] = useState(() => new Date(new Date().setHours(0, 0, 0, 0)));
  useEffect(() => {
    const timer = setInterval(() => setToday(new Date(new Date().setHours(0, 0, 0, 0))), 60_000);
    return () => clearInterval(timer);
  }, []);
  const [mode, setMode] = useState<"date" | "duration">("date");
  const [date, setDate] = useState(initial);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [time, setTime] = useState(localTime(initial).time);
  const [amount, setAmount] = useState("2");
  const [unit, setUnit] = useState<keyof typeof unitSeconds>("hours");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const amountInputRef = useRef<HTMLInputElement>(null);
  const unparsedAmounts = useRef(new Set<string>());

  async function submit() {
    if (busy) return;
    const unparsed = mode === "duration" && unparsedAmounts.current.has(amountInputRef.current?.value ?? "");
    if (unparsed) setAmount("");
    const deadline = mode === "date" ? customSnoozeDate(localTime(date).day, time, now())
      : unparsed ? undefined : customSnoozeDuration(amount, unit, now());
    if (deadline === undefined) {
      setError(mode === "date" ? t("Choose a valid date and time in the future.", "未来の有効な日時を選択してください。")
        : t("Enter a positive duration.", "正の期間を入力してください。"));
      return;
    }
    setBusy(true);
    try { await onSubmit(deadline); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogPopup className="sm:max-w-md">
        <form id="hvc-sidebar-custom-snooze-form" className="flex min-h-0 flex-col" onSubmit={event => {
          event.preventDefault();
          void submit();
        }}>
          <DialogHeader>
            <DialogTitle>
              {t("Custom snooze", "カスタムスヌーズ")}
            </DialogTitle>
            <DialogDescription>
              {t("Choose when snoozed threads return to your inbox.", "スヌーズしたスレッドが受信トレイに戻るタイミングを選択します。")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <ToggleGroup
                aria-label={t("Schedule type", "スケジュールの種類")}
                className="w-full *:flex-1"
                value={[mode]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "date" || value === "duration") setMode(value);
                  setError(null);
                }}
              >
                <Toggle value="date">
                  {t("Date and time", "日時")}
                </Toggle>
                <Toggle value="duration">
                  {t("Duration", "所要時間")}
                </Toggle>
              </ToggleGroup>
              <div className="flex flex-col gap-4">
                {mode === "date" ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex min-w-0 flex-col gap-2">
                      <Label htmlFor={`${id}-date`}>
                        {t("Date", "日付")}
                      </Label>
                      <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                        <PopoverTrigger
                          render={
                            <Button
                              id={`${id}-date`}
                              variant="outline"
                              className="w-full justify-between"
                            />
                          }
                        >
                          {date.toLocaleDateString(locale, {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                          <CalendarIcon className="size-4 text-muted-foreground" />
                        </PopoverTrigger>
                        <PopoverPopup align="start" aria-label={t("Choose snooze date", "スヌーズの日付を選択")}>
                          <Calendar
                            mode="single"
                            required
                            selected={date}
                            defaultMonth={date}
                            disabled={{ before: today }}
                            onSelect={(selected) => {
                              setDate(selected);
                              setCalendarOpen(false);
                              setError(null);
                            }}
                          />
                        </PopoverPopup>
                      </Popover>
                    </div>
                    <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-time`}>
                      {t("Time", "時刻")}
                      <Input
                        nativeInput
                        id={`${id}-time`}
                        className="h-9 sm:h-8"
                        type="time"
                        required
                        value={time}
                        onChange={(event) => {
                          setTime(event.target.value);
                          setError(null);
                        }}
                      />
                    </Label>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <NumberField
                      key={locale ?? "system"}
                      id={`${id}-amount`}
                      min={0}
                      step="any"
                      locale={locale}
                      value={amount === "" ? null : Number(amount)}
                      onValueChange={(value) => {
                        unparsedAmounts.current.clear();
                        setAmount(value === null ? "" : String(value));
                        setError(null);
                      }}
                    >
                      <Label htmlFor={`${id}-amount`}>
                        {t("Snooze for", "スヌーズする期間")}
                      </Label>
                      <NumberFieldGroup>
                        <NumberFieldDecrement aria-label={t("Decrease duration", "期間を短くする")} />
                        <NumberFieldInput
                          ref={amountInputRef}
                          required
                          onChange={(event) =>
                            unparsedAmounts.current.add(event.currentTarget.value)
                          }
                        />
                        <NumberFieldIncrement aria-label={t("Increase duration", "期間を長くする")} />
                      </NumberFieldGroup>
                    </NumberField>
                    <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-unit`}>
                      {t("Unit", "単位")}
                      <Select
                        value={unit}
                        items={{ minutes: t("Minutes", "分"), hours: t("Hours", "時間"), days: t("Days", "日") }}
                        onValueChange={(value) => {
                          if (value === "minutes" || value === "hours" || value === "days")
                            setUnit(value);
                          setError(null);
                        }}
                      >
                        <SelectTrigger id={`${id}-unit`} className="min-w-0">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="minutes">
                            {t("Minutes", "分")}
                          </SelectItem>
                          <SelectItem value="hours">
                            {t("Hours", "時間")}
                          </SelectItem>
                          <SelectItem value="days">
                            {t("Days", "日")}
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </Label>
                  </div>
                )}
              </div>
            </div>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost-muted"
              className="sm:mr-auto"
              disabled={busy}
              onClick={editOptions}
            >
              <Settings2Icon />
              {t("Edit snooze options", "スヌーズのオプションを編集")}
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Cancel", "キャンセル")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t("Snooze", "スヌーズ")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
