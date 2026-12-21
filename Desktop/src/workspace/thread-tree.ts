import { newID, type Conversation, type Project, type Workspace } from "../domain";
import { t } from "../i18n";
import { projectKey } from "./project-order";

export type ThreadGroup = NonNullable<Workspace["threadGroups"]>[number];
export type ThreadOrigin = { kind: "fork" | "task" | "quote"; threadID: string };
/** A thread in its folder with the threads started from it, all one step below it however deep they go. */
export type ThreadNode<Row> = { row: Row; children: Row[]; collapsed: boolean };
export type ThreadSection<Row> = { group?: ThreadGroup; nodes: ThreadNode<Row>[]; collapsed: boolean };

const missingGroup = () => new Error(t("This group is no longer available.", "このグループは利用できなくなりました。"));

/** Finds the thread each one was started from: by a fork, by an agent's delegation, or by quoting it in the first message. */
export function threadOrigins(workspace: Workspace): (thread: Conversation) => ThreadOrigin | undefined {
  const tasks = new Map(workspace.delegatedTasks?.flatMap(({ childThreadID, parentThreadID }) =>
    childThreadID && parentThreadID ? [[childThreadID, parentThreadID] as const] : []));
  return thread => {
    if (thread.forkOrigin) return { kind: "fork", threadID: thread.forkOrigin.threadID };
    const delegator = tasks.get(thread.id) ?? thread.providerSubagent?.parentThreadID;
    if (delegator) return { kind: "task", threadID: delegator };
    if (thread.quotedFrom) return { kind: "quote", threadID: thread.quotedFrom };
    return undefined;
  };
}

/** Finds the thread a row names as its parent: the one it was started from, unless the user separated the two. */
export function threadParents(workspace: Workspace) {
  const origin = threadOrigins(workspace);
  const threads = new Map(workspace.projects.flatMap(project => project.detached ? [] : project.conversations.map(thread => [thread.id, thread])));
  return (thread: Conversation) => {
    const source = thread.isDraft ? undefined : origin(thread);
    const parent = source && threads.get(source.threadID);
    return parent && { kind: source.kind, thread: parent, separated: Boolean(thread.separateFromParent),
      state: parent.archived ? "archived" as const : parent.shelf === "settled" ? "settled" as const : undefined };
  };
}

/** The groups of a project's folder. All threads without a project share one folder. */
export function threadGroups(workspace: Workspace, project: Project): ThreadGroup[] {
  const folder = projectKey(project);
  return workspace.threadGroups?.filter(group => group.folder === folder) ?? [];
}

/** Sorts a folder's threads, newest first, into its groups, and puts each under the thread it was started from. */
export function threadSections<Row extends { thread: Conversation }>(
  workspace: Workspace, project: Project, rows: Row[], origin = threadOrigins(workspace),
): ThreadSection<Row>[] {
  const groups = threadGroups(workspace, project);
  const known = new Set(groups.map(group => group.id));
  const groupID = ({ thread }: Row) => thread.threadGroupID && known.has(thread.threadGroupID) ? thread.threadGroupID : undefined;
  const byID = new Map(rows.map(row => [row.thread.id, row]));
  const parentOf = (row: Row) => {
    const parent = row.thread.separateFromParent ? undefined : byID.get(origin(row.thread)?.threadID ?? "");
    return parent && groupID(parent) === groupID(row) ? parent : undefined;
  };
  const rootOf = (row: Row) => {
    const seen = new Set<Row>();
    let root = row;
    for (let parent = parentOf(row); parent; parent = parentOf(root)) {
      if (seen.has(parent)) return row;
      seen.add(parent);
      root = parent;
    }
    return root;
  };
  // Rows come newest first, so each family lands where its newest thread would.
  const nodes = Array.from(Map.groupBy(rows, rootOf), ([row, family]): ThreadNode<Row> =>
    ({ row, children: family.filter(member => member !== row), collapsed: Boolean(row.thread.childrenCollapsed) }));
  const byGroup = Map.groupBy(nodes, node => groupID(node.row));
  const sections: ThreadSection<Row>[] = groups.flatMap(group => {
    const nodes = byGroup.get(group.id);
    return nodes ? [{ group, nodes, collapsed: Boolean(group.collapsed) }] : [];
  });
  const ungrouped = byGroup.get(undefined);
  if (ungrouped) sections.push({ nodes: ungrouped, collapsed: false });
  return sections;
}

/** The groups a thread can be added to. One whose threads are all done has no heading to add to. */
export function openThreadGroups(workspace: Workspace, project: Project): ThreadGroup[] {
  const groups = threadGroups(workspace, project);
  if (!groups.length) return groups;
  const open = new Set(workspace.projects.flatMap(other => other.conversations)
    .flatMap(thread => thread.archived || thread.shelf === "settled" || !thread.threadGroupID ? [] : [thread.threadGroupID]));
  return groups.filter(group => open.has(group.id));
}

/** The thread and those started from it that sit under it, at any depth: what moves when it changes groups. */
export function threadFamily(workspace: Workspace, project: Project, thread: Conversation): Conversation[] {
  const origin = threadOrigins(workspace);
  const folder = projectKey(project);
  const threads = workspace.projects.filter(other => projectKey(other) === folder).flatMap(other => other.conversations);
  const family = new Set([thread]);
  for (const parent of family) {
    for (const child of threads) {
      if (!child.separateFromParent && child.threadGroupID === parent.threadGroupID && origin(child)?.threadID === parent.id) family.add(child);
    }
  }
  return [...family];
}

/** Moves a thread and its family to a group, or out of any. A group nobody is left in goes away. */
export function moveToGroup(workspace: Workspace, project: Project, thread: Conversation, groupID: string | undefined) {
  if (groupID && !threadGroups(workspace, project).some(group => group.id === groupID)) throw missingGroup();
  for (const member of threadFamily(workspace, project, thread)) member.threadGroupID = groupID;
  const used = new Set(workspace.projects.flatMap(other => other.conversations.map(item => item.threadGroupID)));
  workspace.threadGroups = workspace.threadGroups?.filter(group => used.has(group.id));
}

export function createThreadGroup(workspace: Workspace, project: Project, thread: Conversation, name: string): string {
  const id = newID();
  (workspace.threadGroups ??= []).push({ id, name, folder: projectKey(project) });
  moveToGroup(workspace, project, thread, id);
  return id;
}

export function findThreadGroup(workspace: Workspace, id: string): ThreadGroup {
  const group = workspace.threadGroups?.find(group => group.id === id);
  if (!group) throw missingGroup();
  return group;
}

/** Removes a group and leaves its threads in the folder. */
export function ungroupThreads(workspace: Workspace, id: string) {
  const group = findThreadGroup(workspace, id);
  workspace.threadGroups = workspace.threadGroups?.filter(other => other !== group);
  for (const thread of workspace.projects.flatMap(project => project.conversations)) {
    if (thread.threadGroupID === id) thread.threadGroupID = undefined;
  }
}

/** Takes a thread out from under the one it was started from, or puts it back there, in the parent's group. */
export function separateThread(workspace: Workspace, project: Project, thread: Conversation, separate: boolean) {
  thread.separateFromParent = separate || undefined;
  if (separate) return;
  const parentID = threadOrigins(workspace)(thread)?.threadID;
  const parent = workspace.projects.filter(other => projectKey(other) === projectKey(project))
    .flatMap(other => other.conversations).find(other => other.id === parentID);
  if (parent && !threadFamily(workspace, project, thread).includes(parent)) moveToGroup(workspace, project, thread, parent.threadGroupID);
}
