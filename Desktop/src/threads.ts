import { isCodexCloud, newID, newThreadEnvironment, now, worktreesStartFromRemote, type ChatMessage, type Conversation, type Project, type Snapshot, type Workspace } from "./domain";
import { compareSidebarOrder } from "./remote/threadRows";

export function canRegenerateTitle(thread: Conversation) {
  return !thread.isDraft && !thread.archived && !thread.worktreeLaunch && !thread.importedPiSessionID &&
    !thread.providerSubagent && !isCodexCloud(thread);
}

export function isTitleMessage(thread: Conversation, message: ChatMessage) {
  if (message.role !== "user" || message.idleCompaction || message.isProgress || message.widget) return false;
  const history = thread.titleHistory;
  const ids = history && "automatic" in history ? history.automatic._0.recentMessageIDs : undefined;
  // Manual and older titles have no tracked IDs. Untracked queue entries may contain terminal output.
  return (ids ? ids.includes(message.id) : !message.queuedID) && !!message.text.trim();
}

export function canReceiveQuote(thread: Conversation, sourceID: string) {
  return thread.id !== sourceID && !thread.archived && !thread.importedPiSessionID && !thread.providerSubagent
    && !thread.worktreeLaunch && !thread.composerSubmission;
}

export function canQuoteThread(thread: Conversation) {
  return !thread.archived && !thread.isDraft && !thread.worktreeLaunch && !thread.providerSubagent?.nativeID;
}

export function draftListing(thread?: Conversation) {
  if (!thread?.isDraft || thread.worktreeLaunch || thread.composerSubmission) return;
  const line = thread.composerText?.split(/\r?\n/).map(t => t.trim()).find(Boolean);
  const count = thread.composerAttachments?.length;
  const quote = thread.composerAttachments?.find(item => item.messageQuote);
  return {
    id: thread.id,
    title: line || quote?.name || (count ? count + " attachments" : thread.title),
    listed: Boolean(thread.composerText || count || thread.modelSelection || thread.linkedPullRequests?.length || thread.linkedIssues?.length),
  };
}

export function openThread(data: Workspace, project: Project, thread: Conversation) {
  if (thread.archived || project.detached) throw new Error("The thread is unavailable.");
  data.selectedProject = project.id;
  if (!project.kind) data.lastUsedProject = project.id;
  project.selectedConversation = thread.id;
  delete thread.unseenTurnEnd;
}

export function createThread(data: Workspace, project: Project, options: { select?: boolean; reuse?: boolean; draft?: Conversation } = {}) {
  if (project.detached) throw new Error("The project is no longer available.");
  const reusable = !options.draft && options.reuse && project.conversations.find(t =>
    t.isDraft && !t.archived && !isCodexCloud(t) && !t.worktreeLaunch && !t.composerSubmission && !t.composerText?.trim()
    && !t.composerAttachments?.length && !t.linkedIssues?.length && !t.linkedPullRequests?.length);
  const thread: Conversation = options.draft || reusable || { id: newID(), title: "New thread", archived: false, isDraft: true };
  // A moved draft must not return to a checkout from its previous project.
  if (options.draft && isCodexCloud(thread)) thread.location = { codexCloud: {} };
  const environment = newThreadEnvironment(data, project);
  const useWorktree = environment !== "local";
  if (!isCodexCloud(thread) && !(thread.location && "worktree" in thread.location) && (!reusable || project.selectedConversation !== thread.id)) {
    thread.location = useWorktree ? { newWorktree: {
      branch: "thread-" + thread.id.slice(0, 8).toLowerCase(), base: "", cow: environment === "cow" || undefined,
    } } : undefined;
    thread.worktreeStartsFromRemote = useWorktree ? worktreesStartFromRemote(data, project) : undefined;
  }
  if (!reusable) project.conversations.unshift(thread);
  if (options.select !== false) openThread(data, project, thread);
  return thread;
}

export type Row = { project: Project; thread: Conversation; title: string };
export type Shelf = "drafts" | "pinned" | "active" | "settled" | "snoozed";
export function sidebarRows(snapshot: Snapshot, clock = now()) {
  const { workspace, draftListing: listing } = snapshot;
  const shelves: Record<Shelf, Row[]> = { drafts: [], pinned: [], active: [], settled: [], snoozed: [] };
  const available = workspace.projects.filter(p => !p.detached);
  const scoped = available.some(p => p.inSidebarScope) ? available.filter(p => p.inSidebarScope) : available;
  for (const project of scoped) {
    for (const thread of project.conversations) {
      if (thread.archived || thread.providerSubagent?.nativeID) continue;
      const frozen = listing?.id === thread.id && thread.isDraft && !thread.worktreeLaunch && !thread.composerSubmission;
      const draft = frozen ? listing : draftListing(thread);
      if (draft && !draft.listed && (frozen || !project.kind)) continue;
      const shelf = thread.isDraft ? "drafts" : (thread.snoozedUntil ?? 0) > clock ? "snoozed" : thread.shelf ?? "active";
      shelves[shelf].push({ project, thread, title: draft?.title ?? thread.title });
    }
  }
  for (const shelf of ["pinned", "active"] as const) {
    shelves[shelf].sort((a, b) => compareSidebarOrder(a.thread, b.thread, shelf));
  }
  shelves.snoozed.sort((a, b) => (a.thread.snoozedUntil ?? 0) - (b.thread.snoozedUntil ?? 0));
  shelves.settled.sort((a, b) => (b.thread.lastActiveAt ?? 0) - (a.thread.lastActiveAt ?? 0));
  return { shelves, scoped, available };
}
