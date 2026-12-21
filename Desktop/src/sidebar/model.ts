import type { WorkspaceInvoke } from "../commands";
import { date, selected, type Conversation, type Project, type Snapshot, type Workspace } from "../domain";
import { parseGithubLocation, type GithubLink } from "../github/contract";
import { t } from "../i18n";
import { draftListing, sidebarRows, type Row } from "../threads";
import { sidebarProjects } from "../workspace/project-order";
import * as tree from "../workspace/thread-tree";

export type ProjectGroup = NonNullable<Workspace["projectGroups"]>[number];
export type ThreadNode = tree.ThreadNode<Row>;
export type ThreadSection = tree.ThreadSection<Row>;
/** `rows` are on screen, in order. `hidden` holds every thread of a closed folder. */
export type Folder = { project: Project; rows: Row[]; hidden: Row[]; sections: ThreadSection[] };
export type RowOrigin = { kind: tree.ThreadOrigin["kind"]; title: string; state?: "settled" | "archived" };
export type Section = { group?: ProjectGroup; folders: Folder[]; collapsed: boolean };
export interface SidebarRowsOptions { settledExpanded?: boolean; query?: string; clock?: number }
export type NewThreadOptions = { inCurrentProject?: boolean; source?: "mouse" | "shortcut" };

export const projectTitle = (project: Project) => project.kind ? t("No project", "プロジェクトなし") : project.title;

export { sidebarProjects };

export function groupContains(group: ProjectGroup, project: Project): boolean {
  return project.kind ? Boolean(group.includesScratch) : group.projectIDs.includes(project.id);
}

export function activeProjectGroup(workspace: Workspace, projects: Project[]) {
  if (!projects.some(project => project.inSidebarScope)) return;
  return workspace.projectGroups?.find(group => projects.every(project =>
    groupContains(group, project) === Boolean(project.inSidebarScope)));
}

function hasText(value: string, query: string): boolean {
  return value.normalize("NFKC").toLocaleLowerCase().includes(query);
}

const recent = (a: Row, b: Row) => (b.thread.lastActiveAt ?? -Infinity) - (a.thread.lastActiveAt ?? -Infinity);
const settledKey = "hvc.sidebarSettledShelfExpanded";

export function readSidebarSettledExpanded(): boolean {
  try { return globalThis.localStorage?.getItem(settledKey) === "true"; }
  catch { return false; }
}

export function saveSidebarSettledExpanded(expanded: boolean): void {
  try { globalThis.localStorage?.setItem(settledKey, String(expanded)); }
  catch {}
}

export const nodeRows = ({ row, children }: ThreadNode) => [row, ...children];

export function sidebarLayout(snapshot: Snapshot, options: SidebarRowsOptions = {}) {
  const { workspace } = snapshot;
  const current = selected(workspace);
  const sending = current.thread?.composerSubmission || current.thread?.worktreeLaunch;
  const { shelves } = sidebarRows(sending ? { ...snapshot, draftListing: undefined } : snapshot, options.clock);
  const projects = sidebarProjects(workspace);
  const scratch = projects.find(project => project.kind === "scratch");
  const scoped = projects.filter(project => project.inSidebarScope);
  const available = scoped.length ? scoped : projects;
  const query = options.query?.trim().normalize("NFKC").toLocaleLowerCase();
  for (const rows of Object.values(shelves)) {
    if (!query) break;
    const matched = rows.filter(row => hasText(row.title, query) || hasText(projectTitle(row.project), query));
    rows.splice(0, rows.length, ...matched);
  }
  shelves.drafts.sort(recent);
  const grouped = Boolean(snapshot.deviceSettings?.groupThreadsByProject);
  const emptyProject = !sending && snapshot.draftListing?.isFirstDraftOfAddedProject && !snapshot.draftListing.listed
    && current.project && !current.project.kind && available.includes(current.project)
    && !Object.values(shelves).some(rows => rows.some(row => row.project === current.project)) ? current.project : undefined;
  const folders: Folder[] = [];
  const origin = tree.threadOrigins(workspace);
  if (grouped) {
    const rowsByProject = Map.groupBy(shelves.active.toSorted(recent), ({ project }) =>
      project.kind ? scratch?.id : project.id);
    for (const project of available) {
      const rows = rowsByProject.get(project.id) ?? [];
      if (!rows.length && !project.pinned && !project.inSidebarScope && project !== emptyProject) continue;
      const sections = project.sidebarFolderCollapsed ? [] : tree.threadSections(workspace, project, rows, origin);
      folders.push({ project, sections, hidden: project.sidebarFolderCollapsed ? rows : [],
        rows: sections.flatMap(section => section.collapsed ? [] : section.nodes.flatMap(node => node.collapsed ? [node.row] : nodeRows(node))) });
    }
  }
  const groups = workspace.projectGroups ?? [];
  const sections: Section[] = [];
  if (grouped && !scoped.length && groups.length) {
    for (const group of groups) {
      const members = folders.filter(({ project }) => groupContains(group, project));
      if (members.length) sections.push({ group, folders: members, collapsed: Boolean(group.sidebarCollapsed) });
    }
    const ungrouped = folders.filter(({ project }) => !groups.some(group => groupContains(group, project)));
    if (ungrouped.length) sections.push({ folders: ungrouped, collapsed: Boolean(workspace.ungroupedProjectsCollapsed) });
  }
  const active = grouped ? [] : shelves.active;
  const visibleSnoozed = workspace.snoozedShelfExpanded ? shelves.snoozed
    : shelves.snoozed.filter(({ thread }) => thread.id === current.thread?.id);
  const visibleSettled = (options.settledExpanded ?? readSidebarSettledExpanded()) ? shelves.settled : [];
  const parentOf = tree.threadParents(workspace);
  function rowOrigin(thread: Conversation): RowOrigin | undefined {
    const parent = parentOf(thread);
    return parent && !parent.separated ? { kind: parent.kind, title: parent.thread.title, state: parent.state } : undefined;
  }
  return { ...shelves, active, projects, scoped, folders, sections, emptyProject, visibleSnoozed, visibleSettled,
    rowOrigin, startedFrom: origin };
}

export function visibleSidebarRows(snapshot: Snapshot, options?: SidebarRowsOptions): Row[] {
  const rows = sidebarLayout(snapshot, options);
  const folders = rows.sections.length ? rows.sections.filter(section => !section.collapsed).flatMap(section => section.folders)
    : rows.folders;
  const unique = new Map<string, Row>();
  for (const row of [...rows.drafts, ...rows.pinned, ...rows.active, ...folders.flatMap(folder => folder.rows),
    ...rows.visibleSnoozed, ...rows.visibleSettled]) {
    unique.set(row.thread.id, row);
  }
  return Array.from(unique.values());
}

export function adjacentSidebarRow(snapshot: Snapshot, shortcut: "previous" | "next" | number, options?: SidebarRowsOptions) {
  const rows = visibleSidebarRows(snapshot, options);
  if (typeof shortcut === "number") return Number.isInteger(shortcut) && shortcut >= 1 && shortcut <= 9 ? rows[shortcut - 1] : undefined;
  const { thread, project } = selected(snapshot.workspace);
  const frozen = snapshot.draftListing?.id === thread?.id && thread?.isDraft && !thread.worktreeLaunch && !thread.composerSubmission;
  const draft = frozen ? snapshot.draftListing : draftListing(thread);
  const listed = thread && !thread.providerSubagent?.nativeID && (!draft || draft.listed || (!frozen && Boolean(project?.kind)));
  if (!listed) return shortcut === "previous" ? rows.at(-1) : rows[0];
  const index = rows.findIndex(row => row.thread.id === thread.id);
  return index < 0 ? undefined : rows[index + (shortcut === "previous" ? -1 : 1)];
}

export async function startSidebarThread(
  snapshot: Snapshot, invoke: WorkspaceInvoke, commandPalette: (mode?: "newThread" | "scratch") => void,
  options: NewThreadOptions = {},
) {
  const { workspace } = snapshot;
  const projects = sidebarProjects(workspace);
  const { project, thread } = selected(workspace);
  const local = options.inCurrentProject;
  const scoped = projects.filter(project => project.inSidebarScope);
  const singleScope = options.source !== "shortcut" && !snapshot.deviceSettings?.groupThreadsByProject
    && scoped.length === 1;
  const target = !local && singleScope ? scoped[0] : local || projects.length === 1
    ? project ?? projects.find(project => project.id === workspace.lastUsedProject) ?? projects[0] : undefined;
  const reusable = thread?.isDraft && !thread.worktreeLaunch && !thread.composerSubmission && !thread.composerText?.trim()
    && !thread.composerAttachments?.length && !thread.linkedPullRequests?.length && !thread.linkedIssues?.length;
  const reopensSameDraft = reusable && (project?.id === target?.id || (project?.kind && target?.kind));
  if (!target || (!local && options.source !== "shortcut" && reopensSameDraft)) {
    commandPalette("newThread");
    return;
  }
  return invoke({ action: "new", projectID: target.kind ? null : target.id });
}

export type RowStatus = "approval" | "input" | "preparing" | "working" | "waiting" | "failed" | "ready";
export type RowBadge = Exclude<RowStatus, "ready"> | "woke" | "done";

export function threadRowState(snapshot: Snapshot, thread: Conversation, clock: number, children = 0) {
  const state = snapshot.threads[thread.id];
  const snoozed = (thread.snoozedUntil ?? -Infinity) > clock;
  const woke = thread.snoozedUntil !== undefined && !snoozed && thread.shelf !== "settled";
  const unread = thread.unseenTurnEnd === "done";
  const waiting = children > 0;
  let status: RowStatus = "ready";
  if (state?.toolApprovals?.length || (thread.automationRun && "waitingForApproval" in thread.automationRun.stage)) status = "approval";
  else if (state?.agentQuestions?.length) status = "input";
  else if (thread.worktreeLaunch && !thread.worktreeLaunch.failure) status = "preparing";
  else if (["starting", "running", "stopping"].includes(state?.phase ?? "idle")) status = "working";
  else if (waiting) status = "waiting";
  else if (thread.worktreeLaunch?.failure || thread.unseenTurnEnd === "failed") status = "failed";
  const badge: RowBadge | undefined = status !== "ready" ? status : woke ? "woke" : unread ? "done" : undefined;
  return { status, badge, woke, unread, workingSince: state?.workingSince };
}

export function runningSubagents({ workspace, threads }: Snapshot) {
  const counts = new Map<string, number>();
  for (const project of workspace.projects) {
    for (const thread of project.conversations) {
      const child = thread.providerSubagent;
      if (!child || threads[thread.id]?.phase !== "running") continue;
      counts.set(child.parentThreadID, (counts.get(child.parentThreadID) ?? 0) + 1);
    }
  }
  return counts;
}

// Adapted from T3 Code v0.1.12 apps/web/src/components/Sidebar.logic.ts (MIT).
export function shouldRecedeSidebarThread(input: {
  status: RowStatus; unread: boolean; woke: boolean; selected: boolean;
}): boolean {
  if (input.selected || input.status === "input") return false;
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") return true;
  if (input.status === "ready" || input.status === "approval") return !input.unread && !input.woke;
  return false;
}

// Adapted from T3 Code v0.1.12 apps/web/src/components/Sidebar.logic.ts (MIT).
export function folderDot(states: Array<ReturnType<typeof threadRowState>>) {
  const statuses = new Set(states.map(state => state.status));
  if (statuses.has("input") || statuses.has("approval")) return "attention";
  if (statuses.has("failed")) return "failed";
  if (states.some(state => state.status === "ready" && state.unread)) return "unread";
  if (statuses.has("working") || statuses.has("preparing")) return "working";
  return undefined;
}

export function elapsedTime(seconds: number) {
  const duration = Math.max(0, Math.floor(seconds));
  if (duration < 60) return t(`${duration}s`, `${duration}秒`);
  const minutes = Math.floor(duration / 60);
  if (minutes < 60) return t(`${minutes}m`, `${minutes}分`);
  return t(`${Math.floor(minutes / 60)}h ${minutes % 60}m`, `${Math.floor(minutes / 60)}時間${minutes % 60}分`);
}

export function relativeTime(timestamp: number | undefined, clock: number) {
  if (timestamp === undefined) return "";
  const minutes = Math.max(0, Math.floor((clock - timestamp) / 60));
  if (minutes < 1) return t("now", "今");
  if (minutes < 60) return t(`${minutes}m`, `${minutes}分`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(`${hours}h`, `${hours}時間`);
  const days = Math.floor(hours / 24);
  return t(`${days}d`, `${days}日`);
}

export function snoozeDeadline(deadline: number, clock: number) {
  const wake = date(deadline);
  const current = date(clock);
  const locale = t("en-US", "ja-JP");
  return new Intl.DateTimeFormat(locale, wake.toDateString() === current.toDateString()
    ? { hour: "numeric", minute: "2-digit" }
    : { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(wake);
}

const githubNumber = (link: GithubLink) => parseGithubLocation(link.reference)?.ref.number;
const newest = (links: GithubLink[], timestamp: (link: GithubLink) => number | undefined) =>
  links.reduce<GithubLink | undefined>((best, link) => !best || (timestamp(link) ?? -Infinity) > (timestamp(best) ?? -Infinity) ? link : best, undefined);

export function pullRequestBadge(links: GithubLink[], live?: Snapshot["githubPullRequest"]) {
  if (live) links = links.map(link => link.reference === live.detail.ref.url ? { ...link, snapshot: live.snapshot } : link);
  const open = links.filter(link => !link.snapshot || !["closed", "merged"].includes(link.snapshot.state));
  const current = newest(open, link => link.linkedAt) ?? newest(links, link => link.snapshot?.terminalAt ?? link.linkedAt);
  if (!current) return;
  const state = links.length === 1 ? current.snapshot?.state ?? "unknown" : links.every(link => link.snapshot?.state === "draft")
    ? "draft" : open.length ? "open" : links.every(link => link.snapshot?.state === "merged") ? "merged" : "closed";
  const checks = open.map(({snapshot}) => snapshot?.running ? "running" : snapshot?.checks);
  const check = (["failed", "running", "pending", "passed"] as const).find(status => checks.includes(status));
  return { number: githubNumber(current), count: links.length, current, state, check };
}

export function issueBadge(links: GithubLink[]) {
  const current = newest(links, link => link.linkedAt);
  if (current) return { number: githubNumber(current), count: links.length, current };
}
