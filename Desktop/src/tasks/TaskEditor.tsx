import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Project } from "../domain";
import { t } from "../i18n";
import { reasoningEffort, toolSchedule, type AutomationTask, type ModelMenu, type TaskDraft, type TaskRequest, type TaskResponse, type ToolSchedule } from "./contract";
import { destinationLabel, draftForTask, modelForTaskDraft, weekdayLabel } from "./format";
import { localTimeZone, toDateTimeLocalValue, triggerAsTool, triggerFromTool } from "./schedule";

export type TaskInvoke = (request: TaskRequest) => Promise<TaskResponse>;

type EditorProps = {
  task?: AutomationTask;
  preferredProject?: string;
  projects: Project[];
  invoke: TaskInvoke;
  close(): void;
  saved(task: AutomationTask): void;
};

const allDays = [0, 1, 2, 3, 4, 5, 6];
const keyOf = (model: ModelMenu["settings"]) => `${model.provider}\0${model.piLoginProfile ?? ""}`;
const kindOf = (schedule: ToolSchedule): "fixed_time" | "once" | "interval" | "issue" | "pullRequest" =>
  schedule.type === "github" ? schedule.event : schedule.type;
const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export function useModels(projectID: string, invoke: TaskInvoke): { entries: ModelMenu[]; error?: string } {
  const [result, setResult] = useState<{ projectID: string; entries: ModelMenu[]; error?: string }>();
  useEffect(() => {
    if (!projectID) return;
    let live = true;
    void invoke({ kind: "models", projectID }).then((response) => {
      if (live && response.kind === "models") setResult({ projectID, entries: response.providers });
    }, (reason: unknown) => {
      if (live) setResult({ projectID, entries: [], error: messageOf(reason) });
    });
    return () => { live = false; };
  }, [projectID, invoke]);
  return result?.projectID === projectID ? result : { entries: [] };
}

export function TaskModelFields({ model, models, change }: {
  model: TaskDraft["modelSelection"];
  models: ModelMenu[];
  change(model: TaskDraft["modelSelection"]): void;
}) {
  const entry = model && models.find(({ settings }) => keyOf(settings) === keyOf(model));
  const options = entry?.models.find(({ id }) => id === model?.model)?.options ?? [];
  const modelUnavailable = model && !entry;
  const available = entry?.models.map(({ id }) => id).includes(model?.model ?? "");
  const updateOption = (id: string, value: string | boolean | undefined) => {
    if (!model) return;
    if (id === "reasoningEffort") {
      change({ ...model, thinkingLevel: reasoningEffort.safeParse(value).data });
      return;
    }
    const next = { ...model.options };
    if (value == null) delete next[id];
    else next[id] = value;
    change({ ...model, options: next });
  };
  return <div className="tasks-form-grid">
    <label>{t("Provider", "プロバイダー")}
      <FieldSelect value={model ? keyOf(model) : ""} onValueChange={picked => change(models.find(({ settings }) => keyOf(settings) === picked)?.settings)}>
        <SelectItem value="">{t("Use project model", "プロジェクトのモデルを使う")}</SelectItem>
        {modelUnavailable && <SelectItem value={keyOf(model)}>{model.provider}</SelectItem>}
        {models.map((item) => <SelectItem key={keyOf(item.settings)} value={keyOf(item.settings)}>{item.label}</SelectItem>)}
      </FieldSelect>
    </label>
    {model && <label>{t("Model", "モデル")}
      <FieldSelect value={model.model} onValueChange={picked => change({ ...model, model: picked, options: undefined, thinkingLevel: undefined })}>
        {!available && <SelectItem value={model.model}>{model.model}</SelectItem>}
        {entry?.models.map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
      </FieldSelect>
    </label>}
    {options.map((option) => <label key={option.id}>{option.label}
      {option.type === "boolean"
        ? <FieldSelect value={String(model?.options?.[option.id] ?? "")} onValueChange={picked => updateOption(option.id, picked ? picked === "true" : undefined)}>
          <SelectItem value="">{t("Default", "既定")}</SelectItem>
          <SelectItem value="true">{t("On", "オン")}</SelectItem>
          <SelectItem value="false">{t("Off", "オフ")}</SelectItem>
        </FieldSelect>
        : <FieldSelect value={String(option.id === "reasoningEffort" ? model?.thinkingLevel ?? "" : model?.options?.[option.id] ?? "")}
          onValueChange={picked => updateOption(option.id, picked || undefined)}>
          <SelectItem value="">{t("Default", "既定")}</SelectItem>
          {option.options?.map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
        </FieldSelect>}
    </label>)}
  </div>;
}

// Shared fields mirror T3 Code v0.1.16, components/settings/ScheduledTasksSettings.tsx (MIT).
function Field({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id} className="flex items-baseline justify-between"><span>{label}</span></Label>
    {children}
  </div>;
}

export function TaskEditor({ task, preferredProject, projects, invoke, close, saved }: EditorProps) {
  const form = useId();
  const titleInput = useRef<HTMLInputElement>(null);
  const original = task && triggerAsTool(task.trigger);
  const [draft, setDraft] = useState<TaskDraft>(() => task ? draftForTask(task) : {
    projectID: preferredProject && projects.some(({ id }) => id === preferredProject) ? preferredProject : projects[0]?.id ?? "",
    title: "", prompt: "", trigger: { fixedTime: { hour: 9, minute: 0, weekdays: [], timeZone: localTimeZone() } }, enabled: true,
  });
  const [kind, setKind] = useState(original ? kindOf(original) : "fixed_time");
  const [timeOfDay, setTime] = useState(original?.type === "fixed_time" ? original.timeOfDay : "09:00");
  const zone = original?.type === "fixed_time" ? original.timeZone ?? localTimeZone() : localTimeZone();
  const [days, setDays] = useState(original?.type === "fixed_time" && original.weekdays?.length ? original.weekdays : allDays);
  const [runAt, setRunAt] = useState(original?.type === "once" ? toDateTimeLocalValue(new Date(original.runAt)) : toDateTimeLocalValue(new Date(Date.now() + 86_400_000)));
  const [seconds, setSeconds] = useState(original?.type === "interval" ? String(original.everyMs / 1000) : "3600");
  const [label, setLabel] = useState(original?.type === "github" ? original.label ?? "" : "");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const project = projects.find(({ id }) => id === draft.projectID);
  const available = project?.conversations.filter((thread) => !thread.archived && !thread.isDraft && !thread.importedPiSessionID)
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)) ?? [];
  const retained = draft.threadID && !available.some(({ id }) => id === draft.threadID)
    ? project?.conversations.find(({ id }) => id === draft.threadID) : undefined;
  const github = kind === "issue" || kind === "pullRequest";
  const models = useModels(draft.projectID, invoke);
  const change = (patch: Partial<TaskDraft>) => setDraft((value) => ({ ...value, ...patch }));

  function readSchedule(): ToolSchedule {
    if (kind === "once") {
      const date = new Date(runAt);
      if (!Number.isFinite(date.getTime()) || toDateTimeLocalValue(date) !== runAt) {
        throw new Error(t("Choose a valid date and time.", "有効な日時を選択してください。"));
      }
      const unchanged = original?.type === "once" && toDateTimeLocalValue(new Date(original.runAt)) === runAt;
      return { type: "once", runAt: unchanged ? original.runAt : date.toISOString() };
    }
    if (kind === "interval") return { type: "interval", everyMs: Math.round(Number(seconds) * 1000) };
    if (kind === "issue" || kind === "pullRequest") return { type: "github", event: kind, label };
    return { type: "fixed_time", timeOfDay, timeZone: zone, weekdays: days.length === 7 ? [] : days };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const schedule = toolSchedule.safeParse(readSchedule());
      if (!schedule.success) throw new Error(t("Enter a valid schedule.", "有効なスケジュールを入力してください。"));
      const response = await invoke({ kind: "save", draft: {
        ...draft, trigger: triggerFromTool(schedule.data), modelSelection: modelForTaskDraft(draft.modelSelection),
      } });
      if (response.kind === "saved") saved(response.task);
    } catch (reason) { setError(messageOf(reason)); }
    finally { setPending(false); }
  }

  const modes = ["new_thread", "continue", "fresh_session"] as const;
  const threadMode = draft.threadMode ?? "new_thread";
  return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
    <DialogPopup className="max-w-xl" initialFocus={titleInput}>
      <DialogHeader>
        <DialogTitle>{task ? t("Edit task", "タスクを編集") : t("New task", "新しいタスク")}</DialogTitle>
        <DialogDescription>{t(
          "Run a prompt automatically on an interval, at a fixed time, once at a set date, or when a GitHub issue or pull request is opened.",
          "一定の間隔、決まった時刻、指定した日時に 1 回、または GitHub の Issue やプルリクエストの作成時に、プロンプトを自動実行します。"
        )}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form id={form} className="tasks-schedule" onSubmit={event => void submit(event)}>
          <fieldset disabled={pending} className="min-w-0 space-y-5">
            <Field id={form + "-title"} label={t("Task name", "名前")}>
              <Input ref={titleInput} id={form + "-title"} nativeInput maxLength={200} value={draft.title}
                placeholder={t("e.g. Review open issues", "例: 未対応の Issue を確認")} onChange={event => change({ title: event.target.value })} />
            </Field>
            {!github && <Field id={form + "-destination"} label={t("Runs post to", "送信先")}>
              <FieldSelect alignItemWithTrigger id={form + "-destination"} value={threadMode} onValueChange={picked => {
                const mode = picked as TaskDraft["threadMode"];
                change({ threadMode: mode, threadID: mode === "new_thread" ? undefined : draft.threadID });
              }}>
                {modes.map(mode => <SelectItem key={mode} value={mode}>{destinationLabel(mode)}</SelectItem>)}
              </FieldSelect>
              <p className="text-sm text-muted-foreground">
                {threadMode === "new_thread" ? t("Start a new thread for each run using the project and model below.",
                  "実行ごとに、下のプロジェクトとモデルで新しいスレッドを開始します。")
                  : threadMode === "continue" ? t("Continue the conversation in the same thread.", "同じスレッドで会話を継続します。")
                  : t("Start a fresh session each time in the same thread.", "実行ごとに同じスレッドで新しいセッションを開始します。")}
              </p>
            </Field>}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field id={form + "-project"} label={t("Project", "プロジェクト")}>
                <FieldSelect alignItemWithTrigger id={form + "-project"} required value={draft.projectID}
                  onValueChange={picked => change({ projectID: picked, threadID: undefined })}>
                  {!project && <SelectItem value="">{t("Choose a project", "プロジェクトを選択")}</SelectItem>}
                  {projects.map(({ id, title }) => <SelectItem key={id} value={id}>{title}</SelectItem>)}
                </FieldSelect>
              </Field>
              {!github && threadMode !== "new_thread" && <Field id={form + "-thread"} label={t("Destination thread", "実行先スレッド")}>
                <FieldSelect alignItemWithTrigger id={form + "-thread"} value={draft.threadID ?? ""} onValueChange={picked => change({ threadID: picked || undefined })}>
                  <SelectItem value="">{t("Create a thread on the first run", "初回の実行時にスレッドを作成")}</SelectItem>
                  {retained && <SelectItem value={retained.id}>{retained.title}</SelectItem>}
                  {available.map(({ id, title }) => <SelectItem key={id} value={id}>{title}</SelectItem>)}
                </FieldSelect>
              </Field>}
            </div>
            <Field id={form + "-prompt"} label={t("Prompt", "プロンプト")}>
              <Textarea id={form + "-prompt"} required maxLength={100_000} className="max-h-64 overflow-y-auto"
                placeholder={t("What should the agent do each time this runs?", "実行のたびにエージェントに何をさせますか？")}
                value={draft.prompt} onChange={event => change({ prompt: event.target.value })} />
            </Field>
            <TaskModelFields model={draft.modelSelection} models={models.entries} change={modelSelection => change({ modelSelection })} />
            {models.error && <p className="tasks-error" role="alert">{models.error}</p>}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label>{t("Schedule", "スケジュール")}</Label>
                <ToggleGroup aria-label={t("Trigger", "トリガー")} className="max-w-full flex-wrap" value={[github ? "github" : kind]}
                  onValueChange={values => {
                    const value = values[0];
                    if (value === "github" && !github) setKind("issue");
                    else if (value === "fixed_time" || value === "once" || value === "interval") setKind(value);
                  }}>
                  <Toggle value="fixed_time">{t("Fixed time", "時刻を指定")}</Toggle>
                  <Toggle value="once">{t("Once", "1 回")}</Toggle>
                  <Toggle value="interval">{t("Interval", "一定の間隔")}</Toggle>
                  <Toggle value="github">GitHub</Toggle>
                </ToggleGroup>
              </div>
              {kind === "fixed_time" && <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <Label htmlFor={form + "-time"}>{t("Run at", "実行時刻")}</Label>
                  <Input nativeInput type="time" required id={form + "-time"} className="w-32" value={timeOfDay} onChange={event => setTime(event.target.value)} />
                  <span className="text-xs text-muted-foreground">{zone}</span>
                  <span className="text-xs text-muted-foreground">{t("on", "毎週")}</span>
                </div>
                <ToggleGroup multiple variant="outline" size="sm" aria-label={t("Days to run", "曜日")}
                  value={days.map(String)} onValueChange={values => setDays(values.length ? values.map(Number).sort() : allDays)}>
                  {[1, 2, 3, 4, 5, 6, 0].map(day => <Toggle key={day} value={String(day)} aria-label={weekdayLabel(day, "long")}>
                    {weekdayLabel(day)}
                  </Toggle>)}
                </ToggleGroup>
              </div>}
              {kind === "once" && <div className="flex items-center gap-2">
                <Label htmlFor={form + "-once"}>{t("Run at", "実行日時")}</Label>
                <Input nativeInput id={form + "-once"} type="datetime-local" className="w-56" required value={runAt} onChange={event => setRunAt(event.target.value)} />
              </div>}
              {kind === "interval" && <div className="flex items-center gap-2">
                <Label htmlFor={form + "-interval"}>{t("Run every", "実行間隔")}</Label>
                <Input nativeInput id={form + "-interval"} className="w-24" type="number" required min={60} max={31_536_000} step="any"
                  value={seconds} onChange={event => setSeconds(event.target.value)} />
                <span className="text-xs text-muted-foreground">{t("seconds", "秒")}</span>
              </div>}
              {github && <div className="grid gap-3 sm:grid-cols-2">
                <Field id={form + "-event"} label={t("GitHub event", "GitHub イベント")}>
                  <FieldSelect alignItemWithTrigger id={form + "-event"} value={kind} onValueChange={picked => setKind(picked === "issue" ? "issue" : "pullRequest")}>
                    <SelectItem value="issue">{t("New GitHub issue", "GitHub の新規 Issue")}</SelectItem>
                    <SelectItem value="pullRequest">{t("New GitHub pull request", "GitHub の新規プルリクエスト")}</SelectItem>
                  </FieldSelect>
                </Field>
                <Field id={form + "-label"} label={t("GitHub label (optional)", "GitHub ラベル（任意）")}>
                  <Input nativeInput id={form + "-label"} size="sm" maxLength={100} value={label} onChange={event => setLabel(event.target.value)} />
                </Field>
              </div>}
            </div>
            <Field id={form + "-fix"} label={t("Fix prompt after approval", "承認後の修正プロンプト")}>
              <Textarea id={form + "-fix"} maxLength={100_000} value={draft.fixPrompt ?? ""} onChange={event => change({ fixPrompt: event.target.value })} />
            </Field>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <Label htmlFor={form + "-enabled"}>{t("Enabled", "有効")}</Label>
                <p id={form + "-description"} className="text-sm text-muted-foreground">
                  {t("Disabled tasks stay saved but do not run.", "無効にしたタスクは保存されたままですが、実行されません。")}
                </p>
              </div>
              <Switch id={form + "-enabled"} aria-describedby={form + "-description"} checked={draft.enabled} onCheckedChange={enabled => change({ enabled })} />
            </div>
            {error && <p className="tasks-error" role="alert">{error}</p>}
          </fieldset>
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" type="button" onClick={close} disabled={pending}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" type="submit" form={form} disabled={pending || !project || !draft.prompt.trim()}>
          {task ? t("Save task", "タスクを保存") : t("Create task", "タスクを作成")}
        </Button>
      </DialogFooter>
    </DialogPopup>
  </Dialog>;
}
