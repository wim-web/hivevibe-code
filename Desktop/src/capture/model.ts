import { findOpen, type Conversation, type Project, type Snapshot } from "../domain";
import { t } from "../i18n";
import { shownThreads } from "../panes";
import { draftListing } from "../threads";

export interface Rect { x: number; y: number; width: number; height: number }
export type Size = Pick<Rect, "width" | "height">;
export type Point = Pick<Rect, "x" | "y">;
export type Destination = { windowID: number; threadID: string };
type ThreadChoice = { threadID: string; project: string; title: string };
export type Choice = Destination & ThreadChoice;
export type IncomingImage = { name: string; bytes: Uint8Array; threadID?: string };
export interface CaptureBridge {
  load(): Promise<{ choices: Choice[]; language: string }>;
  take(area: Rect, destination?: Destination): Promise<string | undefined>;
  drag(): void;
  close(): void;
}

declare global {
  interface Window { hvcCapture?: CaptureBridge }
}

function imageTarget(snapshot: Snapshot, project: Project, thread: Conversation): ThreadChoice | undefined {
  if (thread.archived || thread.importedPiSessionID || thread.providerSubagent || thread.worktreeLaunch ||
      thread.composerSubmission || snapshot.threads[thread.id]?.supportsImages === false) return;
  const title = draftListing(thread)?.title || thread.title;
  return { threadID: thread.id, project: project.kind ? t("No project", "プロジェクトなし") : project.title,
    title: title && title !== "New thread" ? title.slice(0, 120) : t("New thread", "新しいスレッド") };
}

export function visibleTargets(snapshot: Snapshot, windowID: number): Choice[] {
  return shownThreads(snapshot).flatMap(id => {
    const row = findOpen(snapshot.workspace, id);
    const choice = row && imageTarget(snapshot, row.project, row.thread);
    return choice ? [{ ...choice, windowID }] : [];
  });
}

export function dropTargets(snapshot: Snapshot): ThreadChoice[] {
  const targets = new Map<string, ThreadChoice | undefined>();
  for (const id of shownThreads(snapshot)) targets.set(id, undefined);
  for (const project of snapshot.workspace.projects) {
    if (project.detached) continue;
    for (const thread of project.conversations) {
      if (thread.isDraft && !targets.has(thread.id) && !draftListing(thread)?.listed) continue;
      const choice = imageTarget(snapshot, project, thread);
      if (choice) targets.set(thread.id, choice);
    }
  }
  return Array.from(targets.values()).filter(choice => choice !== undefined);
}

export function matches(choice: ThreadChoice, query: string) {
  return (choice.title + " " + choice.project).toLowerCase().includes(query.trim().toLowerCase());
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
