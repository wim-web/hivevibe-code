import { isDeepStrictEqual } from "node:util";
import { cloudSettings, locate, newID, now, workingDirectory, type ChatMessage, type ComposerAttachment, type Conversation, type ModelSettings } from "../domain";
import type { Scope } from "./connect";
import { WorkspaceState } from "./state";
import { agentFamily } from "../providers/model";
import { projectKey } from "../workspace/project-order";

export function setDraft(parent: Conversation, sideChatID: string | undefined, text: string, files: ComposerAttachment[]) {
  if (sideChatID) {
    const side = parent.sideChats?.find(s => s.id === sideChatID);
    if (!side) throw new Error("That side chat is closed.");
    side.draft = text;
    side.attachments = files.length ? files : undefined;
  } else {
    parent.composerText = text || undefined;
    parent.composerAttachments = files.length ? files : undefined;
  }
}

export function sameDraft(thread: Conversation, sideChatID: string | undefined, text: string, files: ComposerAttachment[]) {
  const side = sideChatID && thread.sideChats?.find(s => s.id === sideChatID);
  return (side ? side.draft : thread.composerText ?? "") === text
    && isDeepStrictEqual((side ? side.attachments : thread.composerAttachments) ?? [], files);
}

/** The thread a new one was started from: the first it quotes in its first message. */
function quotedThread(state: WorkspaceState, draft: Conversation, files: ChatMessage["attachments"] | ComposerAttachment[]) {
  const sourceID = files?.find(file => file.messageQuote)?.messageQuote?.threadID.toUpperCase();
  if (!sourceID || sourceID === draft.id) return;
  const { projects } = state.workspace();
  const source = projects.find(p => p.conversations.some(t => t.id === sourceID));
  const own = projects.find(p => p.conversations.some(t => t.id === draft.id));
  if (!source || !own) return;
  return { id: sourceID, threadGroupID: projectKey(source) === projectKey(own)
    ? source.conversations.find(t => t.id === sourceID)?.threadGroupID : undefined };
}

export function acknowledge(state: WorkspaceState, scope: Scope, messages: ChatMessage[], model?: ModelSettings, handled = false, ended = false) {
  const { thread } = locate(state.workspace(), scope.threadID);
  const side = thread.sideChats?.find(item => item.id === scope.sideChatID);
  if (side) {
    if (!side.submissionID) return;
    const accepted = handled || messages.some(m => m.role === "user" && m.submissionID === side.submissionID);
    if (accepted || ended) {
      state.editThread(thread.id, current => {
        const chat = current.sideChats!.find(s => s.id === side.id)!;
        if (accepted) chat.hasStarted = true;
        chat.submissionID = undefined;
        if (accepted && chat.draft === chat.sourceDraft) {
          chat.draft = "";
          chat.attachments = undefined;
        }
        chat.sourceDraft = undefined;
      });
    }
    return;
  }
  const queued = thread.queuedMessages ?? [];
  const launch = thread.worktreeLaunch;
  const first = launch?.stage === "sendPrompt" && messages.find(m => m.role === "user");
  const acceptedLaunch = first && (thread.composerAttachments?.length && launch.id
    ? first.submissionID === launch.id : first.text === launch.prompt) ? first : undefined;
  const submission = thread.composerSubmission ?? (acceptedLaunch ? { id: launch!.id } : undefined);
  if (!submission && !queued.length) return;
  const sentIDs = new Set(messages.map(m => m.queuedID).filter(Boolean));
  const remaining = queued.filter(m => !sentIDs.has(m.id));
  const latest = messages.findLast(m => m.role === "user");
  const submitted = acceptedLaunch ?? (submission?.id
    ? messages.find(m => m.role === "user" && m.submissionID === submission.id)
    : submission && latest && latest.id !== submission.previousUserMessageID &&
      latest.text === (thread.composerText ?? "").trim() ? latest : undefined);
  if (!(submission && (submitted || handled || ended)) && remaining.length === queued.length) return;
  const recorded = messages.filter(m => m.role === "user" && (m === submitted && !!submission
    || queued.some(q => q.id === m.queuedID && !q.isTerminalReport)));
  const quoted = thread.isDraft && (recorded.length || handled)
    ? quotedThread(state, thread, recorded[0]?.attachments ?? thread.composerAttachments) : undefined;
  state.editThread(thread.id, current => {
    if (submission && (submitted || handled || ended)) {
      current.composerSubmission = undefined;
      if (submitted || handled) {
        current.worktreeLaunch = undefined;
        const sameFiles = !submitted?.attachments ||
          isDeepStrictEqual(current.composerAttachments?.map(f => f.id) ?? [], submitted.attachments.map(f => f.id));
        if (!submitted || (sameFiles && (current.composerText ?? "").trim() === submitted.text.trim())) {
          setDraft(current, undefined, "", []);
        }
      }
    }
    current.queuedMessages = remaining.length ? remaining : undefined;
    if (!recorded.length && !handled) return;
    const cloud = cloudSettings(current);
    if (current.isDraft && cloud) {
      delete cloud.previous;
      delete cloud.startFromRemote;
    }
    current.isDraft = false;
    if (quoted) {
      current.quotedFrom = quoted.id;
      current.threadGroupID ??= quoted.threadGroupID;
    }
    current.historyModel = model ?? current.historyModel;
    current.sidebarAnchorAt ??= current.lastActiveAt ?? now();
    current.lastActiveAt = now();
    if (current.shelf === "settled") current.shelf = "active";
    const first = recorded[0];
    if (first && !current.titleHistory && ["New thread", "New conversation"].includes(current.title)) {
      const seed = first.text.trim().split(/\r?\n/)[0] || first.attachments?.[0]?.name;
      if (seed) current.title = [...seed].slice(0, 54).join("");
      current.titleHistory = { automatic: { _0: { messageCount: 0, recentMessageIDs: [] } } };
    }
    if (current.titleHistory && "automatic" in current.titleHistory) {
      const tracking = current.titleHistory.automatic._0;
      for (const message of recorded) {
        if (tracking.recentMessageIDs.includes(message.id)) continue;
        tracking.messageCount++;
        tracking.recentMessageIDs.push(message.id);
        if (tracking.recentMessageIDs.length > 4) tracking.recentMessageIDs.splice(1, 1);
      }
    }
  });
}

export function pendingTransfer(thread: Conversation, text: string, fresh?: boolean) {
  const transfer = thread.contextTransfers?.findLast(t => t.status === "pending");
  if (transfer && fresh) throw new Error("Send a message without /clear to apply the merged context first.");
  return /^\s*\/[^\s/]+(?:\s|$)/.test(text) ? undefined : transfer;
}

export function mergeBack(state: WorkspaceState, id: string) {
  const { project, thread } = state.writable(id);
  const base = thread.forkOrigin;
  if (!base || state.busy(id)) throw new Error("Wait for a fork to finish before merging it back.");
  const { project: parentProject, thread: parent } = state.writable(base.threadID);
  if (state.busy(parent.id) || parent.queuedMessages?.length) throw new Error("Wait for the parent thread and its queue to finish.");
  if (parent.contextTransfers?.some(t => t.status === "pending" && t.sourceThreadID !== id)) {
    throw new Error("Use the pending merge before merging another fork.");
  }
  const history = state.thread(id).messages;
  const start = history.findIndex(m => m.id === base.messageID);
  const end = history.findLastIndex(m => m.role === "assistant" && !m.isProgress && !m.widget && m.incompleteReply !== "interrupted");
  if (start < 0 || end <= start) throw new Error("The fork has no finished turn to merge back.");
  const at = now();
  const messages = history.slice(start + 1, end + 1).filter(m => !m.widget).map(m => m.role + ": " + m.text);
  const excerpt = Buffer.from(messages.join("\n\n")).subarray(-15_500).toString("utf8");
  const folder = workingDirectory(project, thread);
  const context = "Context handoff (merge_back / fork_delta_summary):\nFork " + id +
    " since " + base.messageID + ". Read earlier context with read_thread if needed.\n" +
    (folder === workingDirectory(parentProject, parent) ? ""
      : "The fork worked in its own checkout, " + folder + ". Its file changes are not in this thread's checkout.\n") + "\n" + excerpt;
  state.editThread(parent.id, current => {
    for (const old of current.contextTransfers ?? []) {
      if (old.sourceThreadID === id && old.status === "pending") {
        old.status = "superseded";
        old.updatedAt = at;
        delete old.context;
      }
    }
    (current.contextTransfers ??= []).push({
      id: newID(), type: "merge_back", sourceThreadID: id, targetThreadID: parent.id, status: "pending",
      sourcePoint: { threadID: id, messageID: history[end]!.id }, basePoint: base, context, createdAt: at, updatedAt: at,
    });
  });
  return parent.id;
}

export function sideCutoff(model: ModelSettings, messages: ChatMessage[]) {
  return agentFamily(model.provider) ? undefined : messages.findLast(m => m.canFork)?.id;
}
