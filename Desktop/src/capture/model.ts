import { findOpen, selected, type Conversation, type Project, type Snapshot } from "../domain";
import { t } from "../i18n";
import { shownThreads } from "../panes";
import { draftListing } from "../threads";

export interface Rect { x: number; y: number; width: number; height: number }
export type Size = Pick<Rect, "width" | "height">;
export type Point = Pick<Rect, "x" | "y">;
/** An existing thread, or a new one in a project. A null project starts the thread without one. */
export type Target = { threadID: string } | { projectID: string | null };
export type Destination = { windowID: number; target: Target };
type TargetChoice = { target: Target; project: string; title: string; activeAt?: number; projectless?: boolean };
/** The window has the thread on screen if it is shown. Otherwise the window opens it to attach the image. */
export type Choice = Destination & TargetChoice & { shown: boolean };
/** The existing threads, and the places where a new one can start. */
export type Choices = { threads: Choice[]; starts: Choice[] };
export type IncomingImage = { name: string; bytes: Uint8Array; target?: Target };
/** What the overlay turns into: the finished screenshot, or a request for access to the screen. */
export type TakeResult = { kind: "image"; url: string } | { kind: "permission" };
export interface CaptureBridge {
  load(): Promise<Choices & { language: string }>;
  take(area: Rect, destination?: Destination): Promise<TakeResult | undefined>;
  /** Opens System Settings and returns the app, whose icon can be dragged to the list there. */
  allow(): Promise<{ name: string; icon: string } | undefined>;
  drag(): void;
  close(): void;
}

declare global {
  interface Window { hvcCapture?: CaptureBridge }
}

function imageTarget(snapshot: Snapshot, project: Project, thread: Conversation): TargetChoice | undefined {
  if (thread.archived || thread.importedPiSessionID || thread.providerSubagent || thread.worktreeLaunch ||
      thread.composerSubmission || snapshot.threads[thread.id]?.supportsImages === false) return;
  const title = draftListing(thread)?.title || thread.title;
  return { target: { threadID: thread.id }, activeAt: thread.lastActiveAt, project: project.kind ? t("No project", "プロジェクトなし") : project.title,
    title: title && title !== "New thread" ? title.slice(0, 120) : t("New thread", "新しいスレッド") };
}

export const targetKey = (target: Target) => "threadID" in target ? target.threadID : "new/" + (target.projectID ?? "");

/** A draft without content. Starting a new thread in its project leads to the same place, so no list shows both. */
const blank = (thread: Conversation) => !!thread.isDraft && !thread.composerText?.trim() && !thread.composerAttachments?.length
  && !thread.linkedIssues?.length && !thread.linkedPullRequests?.length;

/** Where a new thread can start: the current project, no project, and then every other project. */
function newTargets(snapshot: Snapshot): TargetChoice[] {
  const { workspace } = snapshot;
  const title = t("New thread", "新しいスレッド");
  const current = selected(workspace).project;
  const open = shownThreads(snapshot).flatMap(id => findOpen(workspace, id) ?? [])
    .filter(({ project, thread }) => blank(thread) && imageTarget(snapshot, project, thread));
  // A blank draft on screen is the new thread.
  const target = (projectID: string | null): Target => {
    const draft = open.find(({ project }) => (project.kind ? null : project.id) === projectID);
    return draft ? { threadID: draft.thread.id } : { projectID };
  };
  const projects = workspace.projects.filter(project => !project.detached && !project.kind);
  const row = (project: Project) => ({ target: target(project.id), project: project.title, title });
  return [...projects.filter(project => project === current).map(row),
    { target: target(null), project: t("No project", "プロジェクトなし"), title, projectless: true },
    ...projects.filter(project => project !== current).map(row)];
}

/** Threads on screen in each window, then all others by recent activity. Whatever is not on screen opens in the first window. */
export function captureTargets(windows: { windowID: number; snapshot: Snapshot }[]): Choices {
  const shown = windows.flatMap(({ windowID, snapshot }) => shownThreads(snapshot).flatMap(id => {
    const row = findOpen(snapshot.workspace, id);
    const choice = row && !blank(row.thread) && imageTarget(snapshot, row.project, row.thread);
    return choice ? [{ ...choice, windowID, shown: true }] : [];
  }));
  const [front] = windows;
  if (!front) return { threads: shown, starts: [] };
  const listed = new Set(shown.map(choice => targetKey(choice.target)));
  const others = threadTargets(front.snapshot, thread => !blank(thread)).filter(choice => !listed.has(targetKey(choice.target)))
    .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
  const inFront = (choice: TargetChoice) => ({ ...choice, windowID: front.windowID, shown: false });
  return { threads: [...shown, ...others.map(inFront)], starts: newTargets(front.snapshot).map(inFront) };
}

export function acceptsImage(snapshot: Snapshot, target: Target) {
  if ("threadID" in target) return threadTargets(snapshot).some(choice => targetKey(choice.target) === target.threadID);
  return !target.projectID || snapshot.workspace.projects.some(project => project.id === target.projectID && !project.detached && !project.kind);
}

function threadTargets(snapshot: Snapshot, accept: (thread: Conversation) => boolean = () => true): TargetChoice[] {
  const shown = new Set(shownThreads(snapshot));
  const targets: TargetChoice[] = [];
  for (const project of snapshot.workspace.projects) {
    if (project.detached) continue;
    for (const thread of project.conversations) {
      if (thread.isDraft && !shown.has(thread.id) && !draftListing(thread)?.listed) continue;
      const choice = accept(thread) ? imageTarget(snapshot, project, thread) : undefined;
      if (choice) targets.push(choice);
    }
  }
  return targets;
}

/** Finds every word in the title or project. */
export function search(choices: Choice[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return choices.filter(({ title, project }) => {
    const text = (title + " " + project).toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Grip = "move" | "draw" | typeof handles[number];
export type SelectionDrag = { start: Point; initial: Rect; grip: Grip };
export const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

export function adjust({ start, initial, grip }: SelectionDrag, to: Point, bounds: Size): Rect {
  const dx = Math.round(to.x - start.x), dy = Math.round(to.y - start.y);
  if (grip === "move") return { ...initial,
    x: clamp(initial.x + dx, bounds.width - initial.width), y: clamp(initial.y + dy, bounds.height - initial.height) };
  let { x, y } = initial, right = x + initial.width, bottom = y + initial.height;
  if (grip === "draw") {
    x = Math.round(start.x); y = Math.round(start.y);
    right = x + dx; bottom = y + dy;
  } else {
    if (grip.includes("w")) x += dx;
    if (grip.includes("e")) right += dx;
    if (grip.includes("n")) y += dy;
    if (grip.includes("s")) bottom += dy;
  }
  x = clamp(x, bounds.width); right = clamp(right, bounds.width);
  y = clamp(y, bounds.height); bottom = clamp(bottom, bounds.height);
  return { x: Math.min(x, right), y: Math.min(y, bottom), width: Math.abs(right - x), height: Math.abs(bottom - y) };
}

/** The desktop thumbnail can have a different resolution from the requested size, including on Retina displays. */
export function cropPixels(area: Rect, viewport: Size, image: Size): Rect {
  const right = area.x + area.width, bottom = area.y + area.height;
  if (area.x < 0 || area.y < 0 || area.width < 1 || area.height < 1 || right > viewport.width || bottom > viewport.height ||
      image.width < 1 || image.height < 1) throw new Error(t("Choose a region on the screen.", "画面内の範囲を選択してください。"));
  const sx = image.width / viewport.width, sy = image.height / viewport.height;
  const x = Math.floor(area.x * sx), y = Math.floor(area.y * sy);
  return { x, y, width: Math.min(image.width, Math.ceil(right * sx)) - x, height: Math.min(image.height, Math.ceil(bottom * sy)) - y };
}
