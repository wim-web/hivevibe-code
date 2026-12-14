import { workspaceDate, workspaceTime } from "../workspace/time";
import type { AutomationRun, AutomationStage, AutomationTask, AutomationTrigger, TaskDraft, ToolSchedule } from "./contract";

export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const minuteMs = 60_000;
const dayMs = 86_400_000;

function calendar(timeZone: string): (instant: number) => number {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
  } catch {
    throw new Error("Choose a valid time zone.");
  }
  return (instant) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute);
  };
}

function firstMinuteAfterClockGap(desired: number, estimates: number[], wallTime: (instant: number) => number) {
  let low = Math.floor(Math.min(...estimates) / minuteMs);
  let high = Math.ceil(Math.max(...estimates) / minuteMs);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (wallTime(middle * minuteMs) < desired) low = middle;
    else high = middle;
  }
  return high * minuteMs;
}

function firstFixedTime(trigger: Extract<AutomationTrigger, { fixedTime: unknown }>["fixedTime"], after: number): number | undefined {
  const { hour, minute, weekdays, timeZone } = trigger;
  const wallTime = calendar(timeZone);
  const afterMs = workspaceDate(after).getTime();
  const day = Math.floor(wallTime(afterMs) / dayMs) * dayMs;
  for (let dayOffset = 0; dayOffset < 9; dayOffset += 1) {
    const localDay = day + dayOffset * dayMs;
    if (weekdays.length && !weekdays.includes(new Date(localDay).getUTCDay())) continue;
    const desired = localDay + minuteMs * (60 * hour + minute);
    const estimates = [-dayMs, 0, dayMs].map((shift) => {
      const instant = desired + shift;
      return desired - (wallTime(instant) - instant);
    });
    const matches = estimates.filter((instant) => wallTime(instant) === desired);
    if (matches.length) {
      const first = Math.min(...matches);
      if (first > afterMs) return workspaceTime(new Date(first));
      continue;
    }
    const first = firstMinuteAfterClockGap(desired, estimates, wallTime);
    if (first > afterMs && wallTime(first) >= desired && wallTime(first) < localDay + dayMs) {
      return workspaceTime(new Date(first));
    }
  }
}

export function firstRun(trigger: AutomationTrigger, after: number): number | undefined {
  if ("once" in trigger) return trigger.once._0;
  if ("interval" in trigger) return after + trigger.interval.seconds;
  if ("fixedTime" in trigger) return firstFixedTime(trigger.fixedTime, after);
}

export function nextRun(trigger: AutomationTrigger, after: number, scheduled: number): number | undefined {
  if ("interval" in trigger) {
    const { seconds } = trigger.interval;
    return scheduled + (Math.floor((after - scheduled) / seconds) + 1) * seconds;
  }
  if ("fixedTime" in trigger) return firstFixedTime(trigger.fixedTime, after);
}

export function triggerFromTool(schedule: ToolSchedule): AutomationTrigger {
  switch (schedule.type) {
    case "once": return { once: { _0: workspaceTime(new Date(schedule.runAt)) } };
    case "interval": return { interval: { seconds: schedule.everyMs / 1000 } };
    case "github": return { github: { kind: schedule.event, label: schedule.label?.trim() ?? "" } };
    case "fixed_time": {
      const [hour, minute] = schedule.timeOfDay.split(":").map(Number);
      return { fixedTime: { hour: hour!, minute: minute!, weekdays: schedule.weekdays ?? [], timeZone: schedule.timeZone ?? localTimeZone() } };
    }
  }
}

export function triggerAsTool(trigger: AutomationTrigger): ToolSchedule {
  if ("once" in trigger) return { type: "once", runAt: workspaceDate(trigger.once._0).toISOString() };
  if ("interval" in trigger) return { type: "interval", everyMs: Math.round(trigger.interval.seconds * 1000) };
  if ("github" in trigger) return { type: "github", event: trigger.github.kind, label: trigger.github.label };
  const { hour, minute, weekdays, timeZone } = trigger.fixedTime;
  const timeOfDay = [hour, minute].map((value) => String(value).padStart(2, "0")).join(":");
  return { type: "fixed_time", timeOfDay, weekdays: [...weekdays].sort(), timeZone };
}

function normalize(trigger: AutomationTrigger): AutomationTrigger {
  if ("github" in trigger) return { github: { ...trigger.github, label: trigger.github.label.trim() } };
  if ("fixedTime" in trigger) {
    calendar(trigger.fixedTime.timeZone);
    return { fixedTime: { ...trigger.fixedTime, weekdays: [...new Set(trigger.fixedTime.weekdays)].sort() } };
  }
  if ("once" in trigger && !Number.isFinite(workspaceDate(trigger.once._0).getTime())) throw new Error("Enter a valid date.");
  return trigger;
}

export function configureTask(draft: TaskDraft, id: string, previous: AutomationTask | undefined, date: number): AutomationTask {
  const trigger = normalize(draft.trigger);
  const prompt = draft.prompt.trim();
  const fixPrompt = draft.fixPrompt?.trim() || undefined;
  const title = draft.title.trim() || Array.from(prompt).slice(0, 54).join("").split(/\r?\n/)[0]!;
  const bytes = new TextEncoder();
  if (!prompt || [prompt, fixPrompt ?? ""].some((value) => bytes.encode(value).length > 100_000)) {
    throw new Error("Enter a prompt and keep each prompt within 100,000 bytes.");
  }
  const github = "github" in trigger;
  const threadMode = github || draft.threadMode === "new_thread" ? undefined : draft.threadMode;
  const result: AutomationTask = {
    ...previous, ...draft, id, trigger, prompt, fixPrompt, title, threadMode, threadID: threadMode ? draft.threadID : undefined,
  };
  if (previous && draft.projectID === previous.projectID &&
      JSON.stringify(triggerAsTool(trigger)) === JSON.stringify(triggerAsTool(previous.trigger))) {
    if (github && !previous.enabled && result.enabled) result.cursor = { date, numbers: [], repository: previous.cursor?.repository };
    return result;
  }
  result.nextRunAt = firstRun(trigger, date);
  if (result.nextRunAt != null && result.nextRunAt < date) throw new Error("Choose a time in the future.");
  result.cursor = github ? { date, numbers: [] } : undefined;
  return result;
}

export function runStatusOf(stage: AutomationStage): "running" | "succeeded" | "failed" {
  if ("failed" in stage) return "failed";
  if ("declined" in stage || "finished" in stage || "waitingForApproval" in stage) return "succeeded";
  return "running";
}

export function settled(stage: AutomationStage): boolean {
  return "finished" in stage || "declined" in stage || "failed" in stage;
}

export function queued(stage: AutomationStage): boolean {
  return "queued" in stage || "fixQueued" in stage;
}

export function waitingOnChildren(stage: AutomationStage): boolean {
  return "waitingForInvestigationChildren" in stage || "waitingForFixChildren" in stage;
}

export function concludeRun(run: AutomationRun, failure?: string, children = false): AutomationStage {
  if (failure != null) return { failed: {} };
  const fix = "fixing" in run.stage || "waitingForFixChildren" in run.stage;
  if (children) return fix ? { waitingForFixChildren: {} } : { waitingForInvestigationChildren: {} };
  return !fix && run.fixPrompt ? { waitingForApproval: {} } : { finished: {} };
}

// T3 Code v0.1.12 apps/web/src/components/settings/scheduledTasksSettings.logic.ts
export function toDateTimeLocalValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
