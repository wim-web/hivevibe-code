import { storedFilePath } from "../../../Server/attachment-files";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { WorkspaceDirectory } from "../workspace/io";
import { isDeepStrictEqual } from "node:util";
import { cloudAttachmentError } from "../chat/attachments";
import { attachmentPayloadSchema, chatRequest, maxDraftLength, type ChatRequest, type QuestionAnswer } from "../chat/contract";
import {
  effectiveModel, findOpen, interruptibleTurn, isCodexCloud, locate, newID, newThreadEnvironment, now, selected, type AgentQuestion, type ChatMessage,
  type ComposerAttachment, type Conversation, type Project, type QueuedMessage, type ThreadEnvironment, type ThreadState,
} from "../domain";
import {
  closeHistoryReader, readAttachment, readHistory, startsWithCompaction, sideChatContext, sideChatReference,
  type PromptInput, type SessionEvent,
} from "../sessions";
import { canRegenerateTitle, isTitleMessage, openThread } from "../threads";
import { t } from "../i18n";
import { Connections, scopeID, target, threadContexts, type Runtime, type Scope } from "./connect";
import { settleStaleProviderChildren } from "./children";
import { ThreadContexts } from "./context";
import { TurnEvents } from "./events";
import { acknowledge, pendingTransfer, sameDraft, setDraft, sideCutoff } from "./history";
import { emptyState, errorText, WorkspaceState, type WindowView } from "./state";

type MessageInput = Omit<PromptInput, "turnID"> & { turnID?: string; remoteDeviceID?: string };
const ended: Partial<ThreadState> = {
  turnID: undefined, remoteDeviceID: undefined, activity: undefined, workingSince: undefined, partial: undefined,
  inputMode: undefined, toolApprovals: undefined, agentQuestions: undefined, queueDelivery: undefined,
};

function answerMessage(card: AgentQuestion, answers: QuestionAnswer[]) {
  const invalid = new Error("Answer each question before sending.");
  if (answers.length !== card.questions.length) throw invalid;
  const replies = card.questions.map((question, index) => {
    const answer = answers[index];
    if (answer?.questionID !== question.id) throw invalid;
    if (answer.kind === "options" && !question.multiSelect && answer.selected.length !== 1) throw invalid;
    const response = answer.kind === "text" ? answer.text : answer.selected.map(i => {
      const option = question.options[i];
      if (!option) throw invalid;
      return option.label;
    }).join(", ");
    return question.prompt + "\n" + response;
  });
  // The question itself is provider text. Never execute a slash command from it.
  const text = replies.join("\n\n").replace(/^\s*(?=[/$])/, "Q: ");
  if (text.length > maxDraftLength) throw invalid;
  return text;
}

export class Turns {
  readonly connections: Connections;
  readonly events: TurnEvents;
  private readonly scopes = new Map<string, Scope>();
  private readonly running = new Map<string, AbortController>();
  private readonly settled = new Map<string, PromiseWithResolvers<void>>();
  private readonly editing = new Map<string, { queuedID: string; view: WindowView }>();
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly closing = new AbortController();
  private closed = false;
  private historyMutation = false;

  constructor(private state: WorkspaceState, private runtime: Runtime) {
    settleStaleProviderChildren(state);
    const context = new ThreadContexts(state,
      id => this.launch({ threadID: id }, { text: "/compact", idleCompaction: "beforeCacheExpires" }),
      id => !this.closed && !this.historyMutation && !this.editing.has(id) && !this.writes.has(id) && !this.running.has(id));
    this.events = new TurnEvents(state, context);
    runtime.contextWindows = provider => context.windows(provider);
    this.connections = new Connections(state, runtime,
      (id, event) => this.receive(id, event), (id, error) => this.fail(id, error), id => this.events.children.settle(id));
  }

  /** Whether a link or a background task may take over this thread, by default the one open in the calling window. */
  canNavigateLinks(id = selected(this.state.workspace()).thread?.id) {
    if (this.historyMutation) return false;
    return !id || !this.editing.has(id) && !this.running.has(id) && !locate(this.state.workspace(), id).thread.worktreeLaunch;
  }

  validateMessage(threadID: string, text: string, attachments: ComposerAttachment[]) {
    const { model } = target(this.state, { threadID });
    return this.runtime.providers.validateDraft(model, text, attachments);
  }

  validatePrompt(project: Project | undefined, text: string, attachments?: ComposerAttachment[]) {
    return this.runtime.providers.validateDraft(effectiveModel(this.state.workspace(), project), text, attachments);
  }

  private fail(id: string, error: unknown) {
    this.events.clear(id);
    const { turnID } = this.state.thread(id);
    this.state.update(id, { ...ended, phase: "failed", queuePaused: true, error: errorText(error),
      ...(turnID && { lastFinishedTurnID: turnID }) });
  }

  private receive(id: string, event: SessionEvent) {
    const model = this.connections.model(id);
    const scope = this.scopes.get(id);
    if (!scope || this.closed) return;
    if (event.type === "stopTimedOut" || event.type === "fatal") {
      this.fail(id, new Error(event.type === "fatal" ? event.error : "The agent did not stop. Reconnect to continue."));
      void this.connections.close(id);
      return;
    }
    if (event.type === "ready" || event.type === "history") {
      acknowledge(this.state, scope, event.messages, model, false, event.type === "ready");
    }
    if (event.type === "steerAccepted" || event.type === "compactionSkipped" || event.type === "queueRejected") {
      if (!this.state.thread(id).queueDelivery?.[event.queuedID]) return;
      if (event.type === "compactionSkipped") {
        try {
          this.state.editThread(id, thread => {
            const queue = thread.queuedMessages ?? [];
            const next = queue.find(m => m.id === event.queuedID);
            if (next) thread.queuedMessages = [{ ...next, skipCompaction: true }, ...queue.filter(m => m !== next)];
          });
          this.state.update(id, { queuePaused: false });
        } catch (error) {
          this.state.update(id, { queuePaused: true, error: errorText(error) });
        }
      }
    }
    this.events.receive(id, event, model?.provider ?? "");
    if (!scope.sideChatID && this.state.thread(id).inputMode === "background" &&
        (event.type === "inputMode" || event.type === "toolApprovalEnded" || event.type === "agentQuestionEnded")) {
      this.resume(id);
    }
  }

  async open(scope: Scope) {
    const id = scopeID(scope);
    const { thread, project } = target(this.state, scope);
    if (project.detached || this.running.has(id) || this.closed) return;
    if (thread.archived || thread.providerSubagent) return this.hydrate(id);
    if (thread.worktreeLaunch && !scope.sideChatID) {
      try {
        if (!await this.reconcileWorktree(id)) {
          const failure = thread.worktreeLaunch.failure ??
            t("Worktree preparation was interrupted.", "ワークツリーの準備が中断されました。");
          if (!thread.worktreeLaunch.failure) this.state.editThread(id, current => {
            if (current.worktreeLaunch) current.worktreeLaunch.failure = failure;
          });
          this.fail(id, new Error(failure));
          return;
        }
      } catch (error) { this.fail(id, error); return; }
    }
    this.scopes.set(id, scope);
    const queued = !scope.sideChatID && !!thread.queuedMessages?.length;
    if (!scope.sideChatID) this.events.context.hydrate(id);
    this.state.update(id, {
      phase: "starting", error: undefined, queuePaused: this.state.thread(id).queuePaused ?? queued,
    });
    try {
      await this.connections.connect(scope);
      if (!this.running.has(id)) {
        this.state.update(id, { phase: "idle" });
        if (!scope.sideChatID) this.events.context.hydrate(id);
      }
    } catch (error) {
      this.fail(id, error);
    }
  }

  async reconcileWorktree(id: string) {
    const { thread, project } = this.state.writable(id);
    if (!thread.worktreeLaunch) return true;
    if (thread.worktreeLaunch.stage !== "sendPrompt") return false;
    this.state.update(id, { phase: "starting" });
    try {
      const messages = await this.history(id);
      const current = this.state.writable(id).thread;
      if (!current.worktreeLaunch) return true;
      if (current.worktreeLaunch.id !== thread.worktreeLaunch.id) throw new Error("The worktree launch changed.");
      acknowledge(this.state, { threadID: id }, messages, effectiveModel(this.state.workspace(), project, current), false, true);
      this.state.update(id, { messages });
      return !this.state.writable(id).thread.worktreeLaunch;
    } finally {
      if (!this.running.has(id)) this.state.update(id, { phase: "idle" });
    }
  }

  async history(threadID: string): Promise<ChatMessage[]> {
    const scope = this.scopes.get(threadID);
    if (scope && this.connections.get(threadID)?.ready) return this.state.thread(threadID).messages;
    const { project, thread, side } = target(this.state, scope ?? { threadID });
    if (thread.providerSubagent) return this.events.children.history(threadID);
    const store = this.state.store;
    const folder = side ? store.sideChatHistory({ projectID: project.id, parentID: thread.id, id: side.id }) : store.history(project.id, thread.id);
    return readHistory(this.runtime.serverPath, folder, { piCutoff: side?.cutoff, imported: !!thread.importedPiSessionID });
  }

  async hydrate(id: string) {
    if (this.connections.get(id)?.ready || this.running.has(id)) return;
    const before = this.state.snapshot().threads[id];
    const messages = await this.history(id);
    if (!this.closed && before === this.state.snapshot().threads[id]) {
      this.state.update(id, { messages, queuePaused: !!locate(this.state.workspace(), id).thread.queuedMessages?.length });
    }
  }

  sentAttachment(scope: Scope, messageID: string, attachmentID: string) {
    target(this.state, scope);
    return this.state.thread(scopeID(scope)).messages.find(m => m.id === messageID && m.role === "user")
      ?.attachments?.find(a => a.id === attachmentID);
  }

  async attachment(scope: Scope, messageID: string, attachmentID: string) {
    const id = scopeID(scope);
    const { thread, project, side } = target(this.state, scope);
    const attachment = this.sentAttachment(scope, messageID, attachmentID);
    if (!attachment || attachment.storedFile) return;
    const session = this.connections.get(id);
    const live = await session?.readSentAttachment(attachment.hasImage ? "readSentImage" : "readSentFile", messageID, attachmentID);
    if (live) return live;
    const folder = side ? this.state.store.sideChatHistory({ projectID: project.id, parentID: thread.id, id: side.id })
      : this.state.store.history(project.id, thread.id);
    return readAttachment(this.runtime.serverPath, folder, messageID, attachmentID);
  }

  async chat(raw: unknown, remoteDeviceID?: string) {
    const request = chatRequest.parse(raw);
    const id = scopeID(request);
    if (this.closed) throw new Error("The workspace is closing.");
    if (request.action === "stop" || request.action === "approval" || request.action === "question") {
      return this.command(request, remoteDeviceID);
    }
    return this.serializeEdit(id, () => this.command(request, remoteDeviceID));
  }

  private async serializeEdit<T>(id: string, work: () => Promise<T>) {
    const before = this.writes.get(id);
    const next = (before ?? Promise.resolve()).catch(() => {}).then(work);
    this.writes.set(id, next);
    try { return await next; }
    finally { if (this.writes.get(id) === next) this.writes.delete(id); }
  }

  private async command(request: ChatRequest, remoteDeviceID?: string) {
    const { threadID, sideChatID } = request;
    const scope = { threadID, sideChatID };
    const id = scopeID(scope);
    if (this.closed) throw new Error("The workspace is closing.");
    if (request.action === "dismissNotice") {
      target(this.state, scope);
      const notices = this.state.thread(id).notices;
      if (notices?.some(n => n.id === request.noticeID)) {
        this.state.update(id, { notices: notices.filter(n => n.id !== request.noticeID) });
      }
      return;
    }
    this.state.writable(threadID);
    if ("text" in request) {
      const { model } = target(this.state, scope);
      await this.runtime.providers.validateDraft(model, request.text, request.attachments);
      if (!isDeepStrictEqual(model, target(this.state, scope).model)) throw new Error("The model changed. Try again.");
    }
    const { thread } = target(this.state, scope);
    const session = this.connections.get(id);
    switch (request.action) {
      case "draft":
        if (!sameDraft(thread, sideChatID, request.text, request.attachments)) {
          this.state.editThread(threadID, current => setDraft(current, sideChatID, request.text, request.attachments));
        }
        return;
      case "send": {
        const attachmentError = cloudAttachmentError(thread, request.attachments);
        if (attachmentError) throw new Error(attachmentError);
        if (sideChatID && this.running.has(id)) throw new Error("Wait for the side chat to finish.");
        const text = request.text.trim();
        const attachments = request.attachments.length ? request.attachments : undefined;
        if (this.running.has(id)) {
          const item: QueuedMessage = { id: newID(), text, attachments, remoteDeviceID,
            skipCompaction: request.keepFullHistory, freshContext: request.newSession };
          if (item.freshContext) pendingTransfer(thread, text, true);
          this.state.editThread(threadID, t => {
            (t.queuedMessages ??= []).push(item);
            setDraft(t, undefined, "", []);
          });
          if (request.mode === "steer" && !request.newSession) this.deliverNow(threadID, item);
          else if (session?.inputMode === "background") this.resume(threadID, request.mode === "send" ? item : undefined);
          return;
        }
        pendingTransfer(thread, text, request.newSession);
        if (!sameDraft(thread, sideChatID, request.text, request.attachments)) {
          this.state.editThread(threadID, t => setDraft(t, sideChatID, request.text, request.attachments));
        }
        const shouldCompact = !sideChatID && this.events.context.returnTokens(id)
          && !request.keepFullHistory && !request.newSession && !startsWithCompaction(text);
        this.state.update(id, {
          compactBeforeSendTokens: undefined,
          notices: this.state.thread(id).notices?.filter(n => n.level !== "warning" || n.code === "projectUntrusted"),
        });
        if (shouldCompact) {
          this.state.editThread(threadID, current => {
            (current.queuedMessages ??= []).unshift({ id: newID(), text, attachments, remoteDeviceID });
            setDraft(current, undefined, "", []);
          });
          this.launch(scope, { text: "/compact", idleCompaction: "onReturn" });
        } else {
          this.launch(scope, { text, attachments, remoteDeviceID, submissionID: newID(), freshContext: request.newSession,
            skipCompaction: request.keepFullHistory });
        }
        return;
      }
      case "resume":
        this.state.update(id, { queuePaused: false });
        if (!this.resume(threadID)) await this.open(scope);
        return;
      case "stop": return this.stop(id);
      case "retry":
        await this.connections.close(id);
        return this.open(scope);
      case "approval": {
        if (this.events.resolveApproval(id, request.turnID, request.requestID, request.decision === "approve")) return;
        if (!session?.approve({ threadID: id, turnID: request.turnID, requestID: request.requestID }, request.decision)) {
          throw new Error("This approval is no longer waiting.");
        }
        this.events.removeApproval(id, request.requestID);
        return;
      }
      case "question": {
        const address = { threadID: id, requestID: request.requestID, turnID: request.turnID };
        const current = this.state.thread(id);
        const card = current.agentQuestions?.find(q => q.responseMode === "message" &&
          q.scope.requestID === address.requestID && q.scope.turnID === address.turnID && q.scope.threadID === id);
        if (card) {
          if (current.phase !== "idle" || this.running.has(id) || request.reply.decision === "save") {
            throw new Error("This question is no longer waiting.");
          }
          if (request.reply.decision === "decline") this.state.update(id, { agentQuestions: undefined });
          else this.launch(scope, { text: answerMessage(card, request.reply.answers), questionResponse: true, remoteDeviceID });
          return;
        }
        const accepted = request.reply.decision === "save" ? await session?.saveSecret(address, request.reply.values)
          : await session?.answer(address, request.reply);
        if (!accepted) throw new Error("This question is no longer waiting.");
        return;
      }
      case "fork":
        if (sideChatID) throw new Error("Select a main thread to fork.");
        await this.fork(threadID, request.messageID, request.workspace);
        return;
      case "rewind":
        if (sideChatID) throw new Error("Select a main thread to edit.");
        return this.rewind(threadID, request.messageID, request.resend);
      case "stash":
      case "unstash":
      case "deleteStash":
        if (request.action === "unstash") {
          const entry = this.state.workspace().stashedPrompts?.find(s => s.id === request.stashID);
          if (!entry) throw new Error("This stash no longer exists.");
          await this.runtime.providers.validateDraft(target(this.state, scope).model, entry.prompt, entry.attachments);
        }
        this.state.edit(data => {
          const parent = locate(data, threadID).thread;
          const stash = data.stashedPrompts ??= [];
          if (request.action === "stash") {
            if (stash.length >= 100) throw new Error("The stash is full. Restore or delete an entry first.");
            stash.unshift({ id: newID(), createdAt: now(), prompt: request.text, attachments: request.attachments });
            setDraft(parent, sideChatID, "", []);
          } else {
            const index = stash.findIndex(item => item.id === request.stashID);
            if (index < 0) throw new Error("This stash no longer exists.");
            const item = stash.splice(index, 1)[0]!;
            if (request.action === "unstash") {
              const files = [...parent.composerAttachments ?? []];
              for (const file of item.attachments) {
                if (files.some(existing => isDeepStrictEqual(existing, file))) continue;
                files.push(files.some(existing => existing.id === file.id) ? { ...file, id: newID() } : file);
              }
              const draft = parent.composerText ?? "";
              const text = item.prompt ? [draft.trimEnd(), item.prompt].filter(Boolean).join("\n\n") : draft;
              chatRequest.parse({ action: "draft", threadID, text, attachments: files });
              setDraft(parent, sideChatID, text, files);
            }
          }
        });
        return;
      default: {
        if (sideChatID) throw new Error("This action requires a main thread.");
        const item = thread.queuedMessages?.find(m => m.id === request.queuedID);
        if (request.action === "endQueueEdit") {
          if (this.editing.get(id)?.queuedID === request.queuedID) this.editing.delete(id);
          this.resume(threadID);
          return;
        }
        if (!item || this.state.thread(id).queueDelivery?.[item.id]) {
          if (request.action === "beginQueueEdit" || request.action === "queueEdit") {
            throw new Error(t("This message can no longer be edited.", "このメッセージはもう編集できません。"));
          }
          return;
        }
        if (request.action === "beginQueueEdit") { this.editing.set(id, { queuedID: item.id, view: this.state.view() }); return; }
        if (request.action === "queueSendNow" && this.running.has(id)) {
          this.deliverNow(id, item);
          return;
        }
        this.state.editThread(id, current => {
          const rest = current.queuedMessages!.filter(m => m.id !== item.id);
          if (request.action === "queueRemove") current.queuedMessages = rest;
          else if (request.action === "queueEdit") {
            current.queuedMessages = current.queuedMessages!.map(m => m.id === item.id
              ? { ...m, text: request.text, attachments: request.attachments } : m);
          } else current.queuedMessages = [item, ...rest];
        });
        if (this.editing.get(id)?.queuedID === item.id && request.action !== "queueMoveFirst") this.editing.delete(id);
        if (request.action === "queueSendNow") this.state.update(id, { queuePaused: false });
        this.resume(id);
      }
    }
  }

  // A delayed tap must never interrupt a later turn, skip compaction or resume a stopped queue.
  interrupt(id: string, turnID: string, input: { queuedID: string } | { text: string; attachments: ComposerAttachment[]; remoteDeviceID: string }) {
    const { thread } = this.state.writable(id);
    const state = this.state.thread(id);
    const session = this.connections.get(id);
    if (this.closed || interruptibleTurn(thread, state) !== turnID || session?.turnID !== turnID ||
        session.inputMode !== "steer" || session.stopping) {
      throw new Error(t("This turn can no longer be interrupted.", "この作業にはもう割り込めません。"));
    }
    let item: QueuedMessage;
    if ("queuedID" in input) {
      const queued = thread.queuedMessages?.find(m => m.id === input.queuedID);
      if (!queued?.remoteDeviceID || state.queueDelivery?.[queued.id] || this.editing.get(id)?.queuedID === queued.id) {
        throw new Error(t("This message is no longer available.", "このメッセージはもう送信できません。"));
      }
      item = queued;
    } else {
      item = { id: newID(), ...input };
      this.state.editThread(id, current => { (current.queuedMessages ??= []).push(item); });
    }
    this.deliverNow(id, item, true);
  }

  private deliverNow(id: string, item: QueuedMessage, interrupt = false) {
    const session = this.connections.get(id);
    const delivery = this.state.thread(id).queueDelivery;
    if (!session?.turnID || delivery?.[item.id]) return;
    const skipping = session.inputMode === "compacting";
    if (skipping && delivery && Object.values(delivery).includes("skipping")) return;
    const input = { turnID: session.turnID, queuedID: item.id, text: item.text, attachments: item.attachments, ...(interrupt && { interrupt }) };
    const sent = skipping ? session.skipCompaction(input) : session.steer(input);
    if (sent) this.state.update(id, { queueDelivery: { ...delivery, [item.id]: skipping ? "skipping" : "sending" } });
  }

  private resume(id: string, requested?: QueuedMessage) {
    if (this.closed || this.editing.has(id)) return false;
    const state = this.state.thread(id);
    const startNewTurn = !this.running.has(id);
    const canSendInBackground = state.inputMode === "background" && state.phase === "running" &&
      !state.queueDelivery && !state.agentQuestions?.length && !state.toolApprovals?.length;
    if (!startNewTurn && !canSendInBackground) return false;
    // A phone send can start its own turn without releasing earlier messages paused by Stop.
    const next = state.queuePaused === false ? this.state.writable(id).thread.queuedMessages?.[0] : requested;
    if (!next) return false;
    if (startNewTurn) {
      this.launchQueued(id, next);
    } else {
      if (next.freshContext) return false;
      this.deliverNow(id, next);
    }
    return true;
  }

  private launchQueued(id: string, item: QueuedMessage) {
    this.launch({ threadID: id }, { text: item.text, attachments: item.attachments, queuedID: item.id, remoteDeviceID: item.remoteDeviceID,
      skipCompaction: item.skipCompaction, freshContext: item.freshContext });
  }

  changePausedMessage(id: string, queuedID: string, action: "send" | "remove") {
    const { thread } = this.state.writable(id);
    if (this.closed || thread.worktreeLaunch || this.state.busy(id) || this.running.has(id) || this.editing.has(id) || this.writes.has(id)) {
      throw new Error(t("The thread is busy. Try again shortly.", "スレッドは使用中です。少し待ってから再試行してください。"));
    }
    const current = this.state.thread(id);
    const queue = thread.queuedMessages ?? [];
    const item = queue.find(m => m.id === queuedID);
    if (!item || current.queuePaused === false || current.queueDelivery?.[queuedID] || current.messages.some(m => m.queuedID === queuedID)) {
      throw new Error(t("This message is no longer paused.", "このメッセージはもう送信待ちではありません。"));
    }
    if (action === "remove") {
      this.state.editThread(id, t => { t.queuedMessages = queue.filter(m => m.id !== queuedID); });
    } else {
      this.state.update(id, { queuePaused: queue.length > 1 });
      this.launchQueued(id, item);
    }
  }

  releaseInactive(viewed: ReadonlySet<string>) {
    if (this.historyMutation || this.closed) return;
    for (const id of this.connections.connectedIDs()) {
      const thread = this.state.thread(id);
      if (viewed.has(id) || viewed.has(this.scopes.get(id)?.threadID ?? id) || this.running.has(id) || this.state.busy(id)
        || this.writes.has(id) || this.editing.has(id) || thread.backgroundTasks?.length || thread.runningSubagentCount) continue;
      void this.connections.close(id).catch(error => this.state.publish({ error: errorText(error) }));
    }
  }

  /** A window that reloads or closes can no longer finish its queued message edits. */
  releaseEditors(view = this.state.view()) {
    for (const [id, edit] of this.editing) {
      if (edit.view !== view) continue;
      this.editing.delete(id);
      this.state.update(id, { queuePaused: true });
    }
  }

  async whenStopped(id: string) {
    await this.settled.get(id)?.promise;
  }

  stop = (id: string) => {
    this.state.update(id, { queuePaused: true });
    const current = this.running.get(id);
    if (!current) return;
    current.abort();
    this.state.update(id, { phase: "stopping" });
    const session = this.connections.get(id);
    if (!session?.cancel()) void this.connections.close(id);
    this.events.clear(id);
  };

  enqueue(id: string, text: string, attachments: ComposerAttachment[] = [],
    source: Pick<QueuedMessage, "isTerminalReport" | "remoteDeviceID"> = {}) {
    const { thread } = this.state.writable(id);
    const paused = !!thread.queuedMessages?.length && this.state.thread(id).queuePaused !== false;
    const item = { id: newID(), text, attachments, ...source };
    this.state.editThread(id, t => {
      (t.queuedMessages ??= []).push(item);
    });
    this.state.update(id, { queuePaused: paused });
    this.resume(id, source.remoteDeviceID ? item : undefined);
  }

  private launch(scope: Scope, prompt: MessageInput) {
    void this.send(scope, prompt).catch(error => {
      if (!this.closed && this.state.thread(scopeID(scope)).phase !== "failed") this.fail(scopeID(scope), error);
    });
  }

  async send(scope: Scope, { remoteDeviceID, ...prompt }: MessageInput): Promise<"completed" | "stopped"> {
    const id = scopeID(scope);
    const { threadID, sideChatID } = scope;
    if (this.running.has(id) || this.closed) throw new Error("The thread is busy.");
    const controller = new AbortController();
    const { signal } = controller;
    const turnID = prompt.turnID ?? newID();
    if (!sideChatID) this.events.context.cancel(id);
    this.running.set(id, controller);
    this.settled.set(id, Promise.withResolvers<void>());
    this.scopes.set(id, scope);
    const queue = !sideChatID ? locate(this.state.workspace(), threadID).thread.queuedMessages : undefined;
    const paused = !!this.state.thread(id).queuePaused && !!queue?.length;
    const queuedID = queue?.find(item => item.id === prompt.queuedID)?.id;
    this.state.update(id, { ...ended, phase: "starting", interruptedAfter: undefined, turnID, remoteDeviceID, error: undefined,
      queuePaused: paused, queueDelivery: queuedID ? { [queuedID]: "sending" } : undefined, workingSince: now() });
    let completion: "skipped" | "completed" | undefined;
    let followUp: AgentQuestion | undefined;
    try {
      const before = this.state.writable(threadID);
      if (!sideChatID && before.thread.worktreeLaunch?.failure) {
        this.state.editThread(threadID, current => {
          if (current.worktreeLaunch) delete current.worktreeLaunch.failure;
        });
      }
      if (before.thread.location && "newWorktree" in before.thread.location) {
        if (!this.runtime.prepare || sideChatID) throw new Error("This thread needs a worktree.");
        this.state.editThread(threadID, current => {
          current.worktreeLaunch ??= { id: prompt.submissionID ?? newID(), prompt: prompt.text, originalDraft: current.composerText, stage: "createCheckout" };
        });
        await this.connections.close(id);
        await this.runtime.prepare(threadID, signal);
      }
      signal.throwIfAborted();
      const session = await this.connections.connect(scope);
      signal.throwIfAborted();
      const { project, thread, side } = target(this.state, scope);
      const config = this.connections.model(id);
      if (!config) throw new Error("Choose a model to send a message.");
      if (prompt.attachments?.some(file => file.payload?.mimeType.startsWith("image/")) && !this.state.thread(id).supportsImages) {
        throw new Error("The selected model does not accept images.");
      }
      await this.runtime.providers.validateDraft(config, prompt.text, prompt.attachments);
      signal.throwIfAborted();
      if (queuedID && !thread.queuedMessages?.some(q => q.id === queuedID)) {
        completion = "skipped";
        return "completed";
      }
      const transfer = !side ? pendingTransfer(thread, prompt.text, prompt.freshContext) : undefined;
      if (thread.worktreeLaunch?.id && !side && !prompt.queuedID) {
        prompt = { ...prompt, submissionID: thread.worktreeLaunch.id };
      }
      if (prompt.submissionID) {
        this.state.editThread(threadID, t => {
          if (side) {
            const chat = t.sideChats!.find(s => s.id === side.id)!;
            chat.submissionID = prompt.submissionID;
            // The user may already be writing the next message by the time we connect.
            chat.sourceDraft = before.thread.sideChats?.find(s => s.id === side.id)?.draft;
          } else {
            t.composerSubmission = { id: prompt.submissionID, previousUserMessageID: this.state.thread(id).messages.findLast(m => m.role === "user")?.id };
            if (t.worktreeLaunch) t.worktreeLaunch.stage = "sendPrompt";
          }
        });
      }
      const allowReferences = !isCodexCloud(thread) && !prompt.questionResponse && !thread.automationRun?.context && !thread.delegatedPermission;
      const contexts = allowReferences ? threadContexts(this.state, id, { prompt: prompt.text }) : [];
      const contextHandoff = allowReferences && transfer?.context ? { context: transfer.context,
        thread: threadContexts(this.state, id, { handoff: transfer.sourceThreadID })[0] } : undefined;
      this.state.update(id, { phase: "running", inputMode: "waiting" });
      const result = await session.send({
        ...prompt, turnID, contextHandoff, threadContexts: contexts,
        sideChatContext: side ? sideChatContext(this.state.thread(threadID).messages, side.cutoff) : undefined,
        responseStreaming: project.responseStreamingMode ?? this.state.workspace().responseStreamingMode ?? "paragraph",
      });
      acknowledge(this.state, scope, result.messages, config, result.handled && !result.error && !prompt.idleCompaction, true);
      this.state.update(id, { messages: result.messages });
      if (!side && !prompt.submissionID && !prompt.idleCompaction && !result.error && result.messages.length) {
        this.state.editThread(id, current => {
          current.historyModel = config;
          current.isDraft = false;
          current.lastActiveAt = now();
        });
      }
      if (!side && (!prompt.idleCompaction || result.error) && (contextHandoff || !this.state.viewed().has(id))) {
        this.state.editThread(id, current => {
          if (!this.state.viewed().has(id)) current.unseenTurnEnd = result.error ? "failed" : "done";
          const taken = transfer && current.contextTransfers?.find(t => t.id === transfer.id);
          if (taken && contextHandoff && result.messages.some(m => m.role === "user" &&
            ((prompt.submissionID && m.submissionID === prompt.submissionID) || (prompt.queuedID && m.queuedID === prompt.queuedID)))) {
            taken.status = "consumed";
            taken.consumedAt = taken.updatedAt = now();
            delete taken.context;
          }
        });
      }
      if (result.error && !signal.aborted) throw new Error(result.error);
      if (queuedID && this.state.thread(id).queueDelivery?.[queuedID] && !result.handled &&
          !result.messages.some(m => m.queuedID === queuedID) && !signal.aborted) {
        throw new Error("The provider did not accept the queued message.");
      }
      if (!side && result.handled && prompt.queuedID) {
        this.state.editThread(id, current => { current.queuedMessages = current.queuedMessages?.filter(m => m.id !== prompt.queuedID); });
      }
      if (result.asyncQuestions?.length && !prompt.idleCompaction && !prompt.automationTaskID && !thread.automationRun?.context) {
        followUp = { type: "agentQuestion", responseMode: "message", scope: { threadID: id, turnID, requestID: newID() },
          questions: result.asyncQuestions };
      }
      completion = "completed";
      if (!side && !signal.aborted && !prompt.idleCompaction && !isCodexCloud(thread)) {
        void this.generateTitle(id, "automatic").catch(() => {});
      }
      return signal.aborted ? "stopped" : "completed";
    } catch (error) {
      if (!this.closed) {
        this.state.editThread(threadID, t => {
          if (t.composerSubmission?.id === prompt.submissionID) delete t.composerSubmission;
          if (t.worktreeLaunch) t.worktreeLaunch.failure = errorText(error);
          const side = t.sideChats?.find(s => s.id === sideChatID);
          if (side) side.submissionID = undefined;
        });
        if (!signal.aborted) {
          this.fail(id, error);
          if (!sideChatID && !prompt.idleCompaction) this.events.notify?.(id, "failed", remoteDeviceID);
        }
      }
      if (!signal.aborted) throw error;
      return "stopped";
    } finally {
      this.running.delete(id);
      this.settled.get(id)?.resolve();
      this.settled.delete(id);
      this.events.clear(id);
      if (!this.closed && (completion || signal.aborted) && this.state.thread(id).phase !== "failed") {
        const last = this.state.thread(id).messages.at(-1);
        this.state.update(id, { ...ended, phase: "idle", agentQuestions: followUp && !signal.aborted ? [followUp] : undefined,
          ...(!prompt.idleCompaction && { lastFinishedTurnID: turnID }),
          queuePaused: signal.aborted || this.state.thread(id).queuePaused,
          interruptedAfter: signal.aborted && this.state.thread(id).phase === "stopping" ? last?.id : undefined });
        if (!sideChatID && !this.resume(threadID)) {
          const finished = !!completion && !signal.aborted && !prompt.idleCompaction;
          if (finished && completion === "completed") this.events.notify?.(id, followUp ? "question" : "done", remoteDeviceID);
          this.events.context.hydrate(id);
          this.events.context.arm(id, this.connections.model(id)?.provider, this.state.thread(id).messages, finished);
        }
      }
    }
  }

  async generateTitle(id: string, trigger: "manual" | "automatic") {
    const { thread } = this.state.writable(id);
    const { titleHistory } = thread;
    if (trigger === "automatic") {
      const settings = this.state.workspace().threadTitles;
      if (!settings?.enabled || !titleHistory || !("automatic" in titleHistory)) return;
      const { messageCount } = titleHistory.automatic._0;
      if (messageCount !== 1 && !(settings.interval && (messageCount - 1) % settings.interval === 0)) return;
    }
    if (this.closed || !canRegenerateTitle(thread) || !this.runtime.generateTitle) {
      throw new Error(t("Title generation is unavailable for this thread.", "このスレッドでは名前を生成できません。"));
    }
    const state = this.state.thread(id);
    const requests = state.messages.filter(message => isTitleMessage(thread, message));
    const last = requests.at(-1);
    if (!last) throw new Error(t("Send a message before generating a title.", "メッセージを送信してからスレッド名を生成してください。"));
    if (state.titleGeneration && (trigger === "manual" || state.titleGeneration.messageID === last.id)) return;
    const generation = { messageID: last.id };
    this.state.update(id, { titleGeneration: generation });
    try {
      const messages = requests.length > 4 ? [requests[0]!, ...requests.slice(-3)] : requests;
      const title = await this.runtime.generateTitle(id, messages.map(m => m.text));
      if (this.closed || !title || this.state.thread(id).titleGeneration !== generation) return;
      const current = findOpen(this.state.workspace(), id)?.thread;
      if (!current || !canRegenerateTitle(current) || current.title !== thread.title ||
          !isDeepStrictEqual(current.titleHistory, titleHistory)) return;
      if (this.state.thread(id).messages.findLast(message => isTitleMessage(current, message))?.id !== last.id) return;
      this.state.editThread(id, next => { next.title = title; });
    } finally {
      if (!this.closed && this.state.thread(id).titleGeneration === generation) this.state.update(id, { titleGeneration: undefined });
    }
  }

  async startSideChat(threadID: string, text: string, attachments: ComposerAttachment[]) {
    const { project, thread } = this.state.writable(threadID);
    if (isCodexCloud(thread)) throw new Error("Side chats are unavailable on Codex Cloud.");
    if (thread.isDraft) throw new Error("Send the first message before opening a side chat.");
    const model = effectiveModel(this.state.workspace(), project, thread);
    await this.runtime.providers.validateDraft(model, text, attachments);
    const sideChatID = newID();
    const scope = { threadID, sideChatID };
    const files = attachments.filter(file => !file.sideChatReference);
    this.state.editThread(threadID, t => {
      (t.sideChats ??= []).push({ id: sideChatID, title: text.slice(0, 54) || "Side chat", draft: text,
        hasStarted: false, model, attachments: files, cutoff: sideCutoff(model, this.state.thread(threadID).messages) });
      if (text || files.length) setDraft(t, undefined, "", t.composerAttachments?.filter(a => a.sideChatReference) ?? []);
    });
    if (text || files.length) this.launch(scope, { text, attachments: files, submissionID: newID() });
    else void this.open(scope);
    return sideChatID;
  }

  async closeSide(threadID: string, sideChatID: string, remove: boolean) {
    const { project, side } = target(this.state, { threadID, sideChatID });
    if (!side) return;
    if (this.running.has(sideChatID)) {
      if (remove) throw new Error("Wait for this side chat to finish.");
      return;
    }
    await this.writes.get(sideChatID);
    await this.connections.close(sideChatID);
    const chat = target(this.state, { threadID, sideChatID }).side;
    if (!chat || (!remove && (chat.hasStarted || chat.submissionID || chat.draft || chat.attachments?.length))) return;
    const root = WorkspaceDirectory.open(this.state.store.root);
    const stage = ".removed-side-chat-" + newID();
    const discard = () => this.state.editThread(threadID, parent => {
      parent.sideChats = parent.sideChats?.filter(value => value.id !== sideChatID);
    });
    try {
      const deleted = root.within(["sessions", project.id, threadID, "side-chats"], parent => {
        if (!parent.entries().some(entry => entry.name === sideChatID && entry.type === "directory")) return false;
        parent.move(sideChatID, root, stage, true);
        try { discard(); }
        catch (error) {
          root.move(stage, parent, sideChatID, true);
          throw error;
        }
        return true;
      });
      if (deleted) rmSync(join(root.path, stage), { recursive: true });
      else discard();
      this.scopes.delete(sideChatID);
      this.state.update(sideChatID, { ...ended, ...emptyState() });
    } finally { root.close(); }
  }

  attachSideChat(threadID: string, sideChatID: string) {
    const { side } = target(this.state, { threadID, sideChatID });
    if (!side || this.state.busy(sideChatID)) throw new Error("Wait for the side chat to finish.");
    const messages = this.state.thread(side.id).messages;
    if (!messages.some(message => message.role === "user")) throw new Error("Send a message in the side chat first.");
    const file = sideChatReference(side.title, side.id, messages);
    this.state.editThread(threadID, t => {
      const files = t.composerAttachments?.filter(item => item.id !== file.id) ?? [];
      t.composerAttachments = [...files, file];
    });
  }

  forkRemote(id: string, messageID: string, workspace: ThreadEnvironment | undefined, title: string, validate: () => void) {
    return this.serializeEdit(id, () => this.fork(id, messageID, workspace, { title, validate }));
  }

  private async fork(id: string, messageID: string, workspace?: ThreadEnvironment, remote?: { title: string; validate: () => void }) {
    const source = () => {
      if (this.closed) throw new Error("The workspace is closing.");
      if (this.historyMutation) throw new Error("Wait for the current history operation to finish.");
      remote?.validate();
      const reply = this.state.thread(id).messages.find(m => m.id === messageID);
      if (reply?.role !== "assistant" || !reply.canFork || reply.incompleteReply || reply.widget || reply.isProgress) {
        throw new Error("Choose a finished reply.");
      }
      return this.state.writable(id);
    };
    const threadID = newID();
    const checkout = await this.forkCheckout(source(), threadID, workspace);
    try {
      await this.copyThread(source(), messageID, threadID, checkout?.location, remote);
    } catch (error) {
      // Once the fork is saved, the worktree is its own.
      const saved = this.state.workspace().projects.some(project => project.conversations.some(thread => thread.id === threadID));
      if (!saved) await checkout?.discard();
      throw error;
    }
    for (const notice of checkout?.notices ?? []) this.events.warn(threadID, notice);
    if (!remote) await this.open({ threadID });
    return threadID;
  }

  /** The worktree the fork starts in, or nothing if it stays in the source's folder. */
  private async forkCheckout({ project, thread }: { project: Project; thread: Conversation }, forkID: string, chosen?: ThreadEnvironment) {
    const environment = isCodexCloud(thread) ? "local" : chosen ?? newThreadEnvironment(this.state.workspace(), project);
    if (environment === "local") return;
    const checkout = await this.runtime.forkCheckout?.(thread.id, forkID, environment === "cow", this.closing.signal);
    if (!checkout && chosen) {
      throw new Error(t("A new worktree needs a Git project with at least one commit.", "新しいワークツリーには、コミットのある Git プロジェクトが必要です。"));
    }
    return checkout;
  }

  private async copyThread({ project, thread }: { project: Project; thread: Conversation }, messageID: string, threadID: string,
    location = thread.location, remote?: { title: string; validate: () => void }) {
    const id = thread.id;
    const pending = { projectID: project.id, threadID };
    const store = this.state.store;
    this.historyMutation = true;
    try {
      // A phone may have read this thread from disk without ever opening its worker on the Mac.
      this.scopes.set(id, { threadID: id });
      const current = this.connections.get(id);
      const session = current?.ready ? current : await this.connections.connect({ threadID: id });
      remote?.validate();
      store.prepareHistory(pending, this.state.workspace());
      await session.fork(threadID, messageID);
      if (!store.forkHasHistory(pending)) throw new Error("The fork history is missing.");
      remote?.validate();
      this.state.edit(w => {
        const targetProject = locate(w, id).project;
        const model = this.connections.model(id) ?? effectiveModel(w, project, thread);
        const fork: Conversation = {
          id: threadID, title: remote?.title.trim() || thread.title + " fork", archived: false, location, lastActiveAt: now(),
          historyModel: model, modelSelection: model, forkOrigin: { threadID: id, messageID, sourceContext: this.events.context.forkSource(id, messageID) },
          delegatedPermission: thread.delegatedPermission, threadGroupID: locate(w, id).thread.threadGroupID,
        };
        targetProject.conversations.unshift(fork);
        if (!remote) openThread(w, targetProject, fork);
      });
    } finally {
      this.historyMutation = false;
      store.recoverHistory(this.state.workspace());
    }
  }

  private async rewind(id: string, messageID: string, resend: boolean) {
    const { project, thread } = this.state.writable(id);
    if (this.running.has(id) || this.historyMutation || thread.composerText || thread.composerAttachments?.length) {
      throw new Error("Wait for the turn and stash the current draft first.");
    }
    const message = this.state.thread(id).messages.find(m => m.role === "user" && m.id === messageID);
    if (!message) throw new Error("Choose a sent message.");
    this.historyMutation = true;
    try {
      const files: ComposerAttachment[] = [];
      for (const file of message.attachments ?? []) {
        if (file.storedFile) {
          storedFilePath(join(this.state.store.root, "attachments"), file.storedFile);
          files.push({ id: file.id, name: file.name, storedFile: file.storedFile });
          continue;
        }
        const payload = await this.attachment({ threadID: id }, messageID, file.id);
        if (!payload || !["text/plain", "image/jpeg", "image/png"].includes(payload.mimeType)) {
          throw new Error("The original attachment is unavailable.");
        }
        files.push({ id: file.id, name: file.name, payload: attachmentPayloadSchema.parse(payload), messageQuote: file.messageQuote });
      }
      const session = await this.connections.connect({ threadID: id });
      const { requestID } = await session.prepareRewind(messageID);
      await this.connections.close(id);
      this.state.store.installRewind(project.id, id, requestID, () => {
        const history = this.state.thread(id).messages;
        const offset = history.findIndex(m => m.id === message.id);
        if (offset < 0) throw new Error("The conversation changed. Choose a message again.");
        const retained = history.slice(0, offset);
        const discarded = new Set(history.slice(offset).map(m => m.id));
        const recorded = new Set(history.map(m => m.queuedID).filter(Boolean));
        this.state.edit(data => {
          const { project, thread: current } = locate(data, id);
          current.lastRewindID = requestID;
          current.unseenTurnEnd = undefined;
          setDraft(current, undefined, message.text, files);
          if (current.forkOrigin && !retained.some(m => m.id === current.forkOrigin?.messageID)) delete current.forkOrigin;
          current.queuedMessages = current.queuedMessages?.filter(m => !recorded.has(m.id));
          current.pullRequestWakes = current.pullRequestWakes?.filter(m => !recorded.has(m.id));
          if (current.titleHistory && "automatic" in current.titleHistory) {
            const tracking = current.titleHistory.automatic._0;
            tracking.recentMessageIDs = tracking.recentMessageIDs.filter(value => !discarded.has(value));
            tracking.messageCount = Math.min(tracking.messageCount, retained.filter(m => m.role === "user").length);
          }
          for (const thread of project.conversations) {
            thread.contextTransfers = thread.contextTransfers?.filter(transfer =>
              ![transfer.sourcePoint, transfer.basePoint].some(p => p.threadID === id && discarded.has(p.messageID)));
          }
        });
      });
      this.events.context.clear(id);
      this.state.update(id, { ...emptyState(), contextUsage: undefined, queuePaused: true });
      if (resend) this.launch({ threadID: id }, { text: message.text, attachments: files, submissionID: newID() });
      else await this.open({ threadID: id });
    } finally { this.historyMutation = false; }
  }

  async close() {
    this.closed = true;
    this.closing.abort(new Error("The workspace is closing."));
    this.events.context.dispose();
    for (const controller of this.running.values()) controller.abort();
    this.releaseEditors();
    await Promise.allSettled(this.writes.values());
    await this.connections.dispose();
    await Promise.all([...this.settled.values()].map(done => done.promise));
    await closeHistoryReader();
  }
}
