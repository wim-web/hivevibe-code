import { workspaceDate } from "../workspace/time";
import type { AutomationStage, AutomationTask, DelegatedStatus, TaskDraft } from "./contract";
import { t } from "../i18n";
import { triggerAsTool } from "./schedule";

export function draftForTask(task: AutomationTask): TaskDraft {
  return {
    id: task.id, projectID: task.projectID, title: task.title, prompt: task.prompt, fixPrompt: task.fixPrompt,
    trigger: task.trigger, enabled: task.enabled, threadMode: task.threadMode, threadID: task.threadID,
    modelSelection: modelForTaskDraft(task.modelSelection),
  };
}

export function modelForTaskDraft(model: TaskDraft["modelSelection"]): TaskDraft["modelSelection"] {
  if (!model) return;
  return {
    provider: model.provider, model: model.model, endpoint: model.endpoint, contextWindow: model.contextWindow,
    piLoginProfile: model.piLoginProfile, localTools: model.localTools, localImages: model.localImages,
    options: model.options, thinkingLevel: model.thinkingLevel,
  };
}

export const formatDate = (time: number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(workspaceDate(time));

export const weekdayLabel = (value: number, width: "short" | "long" = "short") =>
  new Intl.DateTimeFormat(undefined, { weekday: width, timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 7 + value)));

export function taskSchedule(task: AutomationTask): string {
  const schedule = triggerAsTool(task.trigger);
  switch (schedule.type) {
    case "once": {
      const date = "once" in task.trigger ? formatDate(task.trigger.once._0) : schedule.runAt;
      return t(`Once, ${date}`, `1 回、${date}`);
    }
    case "interval": {
      const minutes = schedule.everyMs / 60_000;
      if (Number.isInteger(minutes)) return t(`Every ${minutes} min`, `${minutes} 分ごと`);
      const seconds = Math.round(schedule.everyMs / 1000);
      return t(`Every ${seconds} sec`, `${seconds} 秒ごと`);
    }
    case "github": {
      const kind = schedule.event === "issue" ? t("New GitHub issue", "GitHub の新規 Issue")
        : t("New GitHub pull request", "GitHub の新規プルリクエスト");
      return schedule.label ? `${kind} · ${schedule.label}` : kind;
    }
    case "fixed_time": {
      const days = schedule.weekdays ?? [];
      const time = schedule.timeOfDay;
      let zone = schedule.timeZone ?? "";
      if (zone) {
        try {
          const style = new Intl.DateTimeFormat(undefined, { timeZone: zone, timeZoneName: "short" });
          zone = style.formatToParts(task.nextRunAt == null ? new Date() : workspaceDate(task.nextRunAt))
            .find(({ type }) => type === "timeZoneName")?.value ?? zone;
        } catch {}
      }
      const clock = zone ? `${time} ${zone}` : time;
      if (!days.length || days.length === 7) return t(`Daily at ${clock}`, `毎日 ${clock}`);
      if (days.length === 5 && days.every((day) => day > 0 && day < 6)) return t(`Weekdays at ${clock}`, `平日 ${clock}`);
      const weekdays = days.map((day) => weekdayLabel(day)).join(", ");
      return t(`${weekdays} at ${clock}`, `${weekdays} ${clock}`);
    }
  }
}

export function taskTiming(task: AutomationTask) {
  if (!task.enabled) return t("Paused", "一時停止中");
  if (task.nextRunAt == null) return "github" in task.trigger ? t("Listening for new items", "新しい項目を待機中") : t("No upcoming run", "次回の実行予定なし");
  return formatDate(task.nextRunAt);
}

export function destinationLabel(mode: AutomationTask["threadMode"]) {
  switch (mode) {
    case "continue": return t("One thread, continuing the conversation", "1 つのスレッドで会話を継続");
    case "fresh_session": return t("One thread, fresh session each run", "1 つのスレッドで実行ごとに新しいセッション");
    default: return t("New thread each run", "実行ごとに新しいスレッド");
  }
}

export const statusLabel = (status: string) => ({
  never: t("Never run", "未実行"), running: t("Running", "実行中"), succeeded: t("Succeeded", "成功"), failed: t("Failed", "失敗"),
})[status] ?? status;

export const childStatus = (status: DelegatedStatus) => ({
  queued: t("Queued", "待機中"), starting: t("Starting", "開始中"), running: t("Running", "実行中"),
  waiting: t("Waiting", "応答待ち"), completed: t("Completed", "完了"), failed: t("Failed", "失敗"),
  cancelled: t("Cancelled", "キャンセル済み"), interrupted: t("Interrupted", "中断"),
})[status];

export function stageLabel(stage: AutomationStage) {
  if ("waitingForApproval" in stage) return t("Waiting for approval", "承認待ち");
  if ("waitingForInvestigationChildren" in stage || "waitingForFixChildren" in stage) return t("Waiting for subagents", "サブエージェントの完了待ち");
  if ("queued" in stage || "fixQueued" in stage) return t("Queued", "待機中");
  if ("finished" in stage) return t("Finished", "完了");
  if ("declined" in stage) return t("Fix declined", "修正を却下");
  return statusLabel("failed" in stage ? "failed" : "running");
}
