import { type Conversation, type Snapshot, type ThreadState } from "../domain";

export function threadRunning(state: ThreadState | undefined) {
  return state?.phase === "starting" || state?.phase === "running" || state?.phase === "stopping";
}

export function threadRelations(snapshot: Snapshot, thread: Conversation) {
  const threads = snapshot.workspace.projects.flatMap(project => project.detached ? [] : project.conversations);
  const parent = threads.find(candidate => candidate.id === thread.forkOrigin?.threadID);
  const agentParent = threads.find(candidate => candidate.id === thread.providerSubagent?.parentThreadID);
  const forks = threads.filter(candidate => candidate.forkOrigin?.threadID === thread.id);
  const quoted = threads.find(candidate => candidate.id === thread.quotedFrom);
  const quoting = threads.filter(candidate => candidate.quotedFrom === thread.id);
  const nativeChildren = threads.filter(candidate => candidate.providerSubagent?.parentThreadID === thread.id);
  return { parent, forks, agentParent, nativeChildren, quoted, quoting };
}

export function canMergeBack(snapshot: Snapshot, thread: Conversation, parent: Conversation | undefined) {
  if (!parent || parent.archived || thread.archived || threadRunning(snapshot.threads[thread.id]) ||
      threadRunning(snapshot.threads[parent.id]) || parent.worktreeLaunch || parent.queuedMessages?.length ||
      parent.contextTransfers?.some(transfer => transfer.status === "pending" && transfer.sourceThreadID !== thread.id)) return false;
  const messages = snapshot.threads[thread.id]?.messages ?? [];
  const base = messages.findIndex(message => message.id === thread.forkOrigin?.messageID);
  return base >= 0 && messages.findLastIndex(message =>
    message.role === "assistant" && !message.isProgress && !message.widget && message.incompleteReply !== "interrupted",
  ) > base;
}
