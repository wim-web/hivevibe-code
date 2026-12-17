import { workspaceTime } from "../workspace/time";
import { z } from "zod";
import type { RowAction, SnoozeOption } from "../../../Remote/src/shared/protocol";
import { date, selected, type Conversation, type Project, type Snapshot, type ThreadState, type Workspace } from "../domain";
import { t } from "../i18n";
import { defaultSnoozeOptions, type SavedSnoozeOption, snoozeDay, snoozeOptionSchema, snoozeWeekdays } from "./snoozeOption";

export const remoteTime = (time: number | undefined): number | undefined =>
  time === undefined ? undefined : Math.round(date(time).valueOf());
const lexical = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function remoteThread(workspace: Workspace, id: string, options?: { includeWorktreeLaunch?: boolean }) {
  for (const project of workspace.projects) {
    if (project.detached) continue;
    const thread = project.conversations.find((thread) => thread.id.toUpperCase() === id.toUpperCase());
    if (thread && !thread.archived && (!thread.isDraft || options?.includeWorktreeLaunch && thread.worktreeLaunch)) {
      return { project, thread };
    }
  }
  return undefined;
}

export function remoteGithubAvailable(project: Project, thread: Conversation) {
  return project.kind !== "scratch" && !thread.isDraft && !thread.providerSubagent && !thread.importedPiSessionID &&
    !thread.worktreeLaunch && !(thread.location && "newWorktree" in thread.location);
}

type Shelf = NonNullable<Conversation["shelf"]>;
const validKey = (key?: string): string | undefined => key && /^0?[a-z]*[b-z]$/.test(key) ? key : undefined;

function activeOrder(thread: Conversation): string {
  const stored = validKey(thread.sidebarActiveOrder);
  if (stored) return stored;
  const span = 26 ** 11;
  const timestamp = remoteTime(thread.sidebarAnchorAt ?? thread.lastActiveAt) ?? -62_135_596_800_000;
  let value = span / 2 - Math.trunc(Math.max(1 - span / 2, Math.min(span / 2, timestamp)));
  let digits = "";
  for (let i = 0; i < 11; i++) {
    digits = String.fromCharCode(97 + value % 26) + digits;
    value = Math.floor(value / 26);
  }
  return "0" + digits + "n";
}

export function compareSidebarOrder(a: Conversation, b: Conversation, shelf: "active" | "pinned"): number {
  const left = shelf === "active" ? activeOrder(a) : validKey(a.sidebarPinOrder);
  const right = shelf === "active" ? activeOrder(b) : validKey(b.sidebarPinOrder);
  if (left && right) return lexical(left, right) || lexical(a.id, b.id);
  if (left || right) return left ? -1 : 1;
  const aDate = a.sidebarAnchorAt ?? a.lastActiveAt ?? -Infinity;
  const bDate = b.sidebarAnchorAt ?? b.lastActiveAt ?? -Infinity;
  return (aDate === bDate ? 0 : aDate > bDate ? -1 : 1) || lexical(a.id, b.id);
}

function firstPin(workspace: Workspace): string {
  const keys = workspace.projects.filter((project) => !project.detached).flatMap((project) =>
    project.conversations.flatMap((thread) => validKey(thread.sidebarPinOrder) ?? []));
  const first = keys.sort()[0] ?? "";
  let right = first.replace(/^0/, "");
  let prefix = first.startsWith("0") ? "0" : "";
  while (true) {
    const high = right.charCodeAt(0) || 123;
    right = right.slice(1);
    if (high - 97 > 1) return prefix + String.fromCharCode(Math.ceil((97 + high) / 2));
    if (high !== 97 && /[b-z]/.test(right)) {
      prefix += String.fromCharCode(high);
    } else {
      prefix += "a";
      if (high !== 97) right = "";
    }
  }
}

function rowThread(workspace: Workspace, threadID: string): Conversation {
  const scope = remoteThread(workspace, threadID);
  if (!scope) throw new Error(t("This thread is no longer available.", "このスレッドは利用できなくなりました。"));
  return scope.thread;
}

export function setShelf(workspace: Workspace, threadID: string, shelf: Shelf, clock: number): void {
  const thread = rowThread(workspace, threadID);
  const current = thread.shelf ?? "active";
  if (shelf === current) return;
  if (current === "settled") thread.sidebarAnchorAt = clock;
  thread.shelf = shelf;
  thread.sidebarPinOrder = shelf === "pinned" ? firstPin(workspace) : undefined;
  if (shelf === "settled") {
    thread.sidebarActiveOrder = undefined;
    for (const link of thread.linkedPullRequests ?? []) delete link.pendingAutomaticWatch;
  }
  if (shelf !== "active") thread.snoozedUntil = undefined;
}

export function applyRowAction(workspace: Workspace, threadID: string, action: RowAction, clock: number): void {
  const thread = rowThread(workspace, threadID);
  switch (action) {
    case "settle":
      setShelf(workspace, threadID, "settled", clock);
      break;
    case "unsettle":
      if (thread.shelf === "settled") setShelf(workspace, threadID, "active", clock);
      break;
    case "pin":
      setShelf(workspace, threadID, "pinned", clock);
      break;
    case "unpin":
      if (thread.shelf === "pinned") setShelf(workspace, threadID, "active", clock);
      break;
    case "wake":
      if ((thread.snoozedUntil ?? -Infinity) > clock) thread.snoozedUntil = undefined;
      break;
    case "dismissWoke":
      if ((thread.snoozedUntil ?? Infinity) <= clock && thread.shelf !== "settled") thread.snoozedUntil = undefined;
      break;
  }
}

export function canSnoozeConversation(thread: Conversation, state: ThreadState | undefined, isSelected: boolean, clock: number): boolean {
  if (thread.archived || thread.isDraft || thread.worktreeLaunch || thread.composerSubmission || (thread.snoozedUntil ?? -Infinity) > clock) return false;
  return !isSelected || (!state?.toolApprovals?.length && (state?.queuePaused === true || !thread.queuedMessages?.length));
}

export function canSnooze(snapshot: Snapshot, threadID: string, clock: number): boolean {
  const scoped = remoteThread(snapshot.workspace, threadID);
  if (!scoped) return false;
  const { thread } = scoped;
  return canSnoozeConversation(thread, snapshot.threads[thread.id], selected(snapshot.workspace).thread?.id === thread.id, clock);
}

export function snoozeThread(snapshot: Snapshot, threadID: string, deadline: number, clock: number): void {
  if (!canSnooze(snapshot, threadID, clock) || !Number.isFinite(deadline) || deadline <= clock || !Number.isFinite(date(deadline).valueOf())) {
    throw new Error(t("This thread can no longer be snoozed at that time.", "このスレッドは指定の時刻までスヌーズできなくなりました。"));
  }
  rowThread(snapshot.workspace, threadID).snoozedUntil = deadline;
}

type Preset = SnoozeOption & { deadline: number };

function afterLabel(minutes: number): string {
  const amount = minutes % 1440 === 0 ? minutes / 1440 : minutes % 60 === 0 ? minutes / 60 : minutes;
  const unit = minutes % 1440 === 0 ? "day" : minutes % 60 === 0 ? "hour" : "minute";
  const japanese = { day: "日", hour: "時間", minute: "分" } as const;
  return t(`In ${amount} ${unit}${amount === 1 ? "" : "s"}`, `${amount} ${japanese[unit]}後`);
}

function atLabel(day: z.infer<typeof snoozeDay>, offset: number, hour: number, date: Date): string {
  if (offset === 0) return hour < 12 ? t("This morning", "今日の朝")
    : hour < 17 ? t("This afternoon", "今日の午後") : t("This evening", "今晩");
  if (offset === 1) return t("Tomorrow", "明日");
  if (day === "monday") return t("Next week", "来週");
  const name = new Intl.DateTimeFormat(t("en-US", "ja-JP"), { weekday: "long" }).format(date);
  return offset === 7 ? t(`Next ${name}`, `来週の${name}`) : name;
}

export function resolveSnoozeOptions(options: readonly SavedSnoozeOption[], clock: number): (Preset | undefined)[] {
  const time = date(clock);
  const sameDay = new Intl.DateTimeFormat(t("en-US", "ja-JP"), { hour: "numeric", minute: "2-digit" });
  const differentDay = new Intl.DateTimeFormat(t("en-US", "ja-JP"), {
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  const detail = (wake: Date) => (wake.toDateString() === time.toDateString() ? sameDay : differentDay).format(wake);
  return options.map(option => {
    if ("after" in option) {
      const minutes = option.after.minutes;
      const id = minutes === 60 ? "one-hour" : minutes === 180 ? "three-hours" : `after-${minutes}`;
      const deadline = clock + minutes * 60;
      return { id, label: afterLabel(minutes), deadline, detail: detail(date(deadline)) };
    }
    const { day, time: at } = option.at;
    const offset = day === "today" ? 0 : day === "tomorrow" ? 1 : (snoozeWeekdays.indexOf(day) - time.getDay() + 7) % 7 || 7;
    const hour = Number(at.slice(0, 2));
    const minute = Number(at.slice(3));
    const wake = new Date(time.getFullYear(), time.getMonth(), time.getDate() + offset, hour, minute);
    if (wake <= time) return undefined;
    const id = day === "today" && at === "18:00" ? "this-evening" : day === "tomorrow" && at === "09:00" ? "tomorrow"
      : day === "monday" && at === "09:00" ? "next-week" : `at-${day}-${at}`;
    return { id, label: atLabel(day, offset, hour, wake), deadline: workspaceTime(wake), detail: sameDay.format(wake) };
  });
}

export function threadSnoozePresets(workspace: Pick<Workspace, "snoozeOptions">, clock: number): Preset[] {
  const seen = new Set<number>();
  const options = z.array(snoozeOptionSchema).max(8).safeParse(workspace.snoozeOptions ?? defaultSnoozeOptions);
  return resolveSnoozeOptions(options.success ? options.data : defaultSnoozeOptions, clock)
    .filter((option): option is Preset => option !== undefined)
    .sort((a, b) => Math.floor(a.deadline / 60) - Math.floor(b.deadline / 60))
    .filter(({ deadline }) => {
      const minute = Math.floor(deadline / 60);
      if (seen.has(minute)) return false;
      seen.add(minute);
      return true;
    });
}
