import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type ApprovalDecision, type ApprovalEvent, type AttachmentKind, type AttachmentPayload, type FinishedEvent,
  type OpenSession, type PromptInput, type QuestionDecision, type QuestionEvent, type QueuedInput, type ReadyEvent,
  type RequestScope, type SessionEvent, type SessionToolRequest, type WireCommand, type WireEvent, uuid,
} from "./protocol";
import { SecretFiles } from "./secret-files";
import { credentialSecret, WorkerTransport, type WorkerOptions } from "./transport";

export interface SessionOptions extends WorkerOptions {
  open: OpenSession;
  processCwd?: string;
  secretDirectory?: string;
  onEvent?: (event: SessionEvent) => void;
  onDisconnect?: (error: Error) => void;
  tool?: (request: SessionToolRequest, signal: AbortSignal, onWritten: (commit: () => void) => void) => Promise<unknown>;
}

type InputMode = Extract<WireEvent, { type: "inputMode" }>["mode"];
type ReplyEvent = Extract<WireEvent, { type: "forked" | "rewindPrepared" | "sentImage" | "sentFile" }>;
type Deferred<Result> = { resolve(value: Result): void; reject(error: Error): void };
type PendingReply = Deferred<ReplyEvent> & { timer: ReturnType<typeof setTimeout> };
type Turn = Deferred<FinishedEvent> & {
  id: string;
  mode: InputMode;
  queued: Map<string, "steer" | "skipCompaction">;
  cancelled: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
};
type Question = { event: QuestionEvent; submitting: boolean; paths?: string[] };
type RunningTool = { event: SessionToolRequest; abort: AbortController };

const openTimeoutMs = 90_000;
const replyTimeoutMs = 15_000;
const stopTimeoutMs = 10_000;
const disconnected = "The server is disconnected.";
const key = (value: string) => value.toLowerCase();
const sameID = (left: string | undefined, right: string) => left !== undefined && key(left) === key(right);

function validateID(value: string, field: string): void {
  if (!uuid.safeParse(value).success) throw new Error(`Invalid ${field}.`);
}

function sameScope(left: RequestScope, right: RequestScope): boolean {
  return sameID(left.threadID, right.threadID) && sameID(left.turnID, right.turnID) &&
    sameID(left.requestID, right.requestID);
}

export class Session {
  readonly threadID: string;
  readonly #options: SessionOptions;
  readonly #secrets?: SecretFiles;
  #worker?: WorkerTransport;
  #opening?: Promise<ReadyEvent>;
  #openWaiter?: Deferred<ReadyEvent>;
  #openTimer?: ReturnType<typeof setTimeout>;
  #ready?: ReadyEvent;
  #closing?: Promise<void>;
  #closed = false;
  #active?: Turn;
  #previousTurnIDs = new Set<string>();
  #replies = new Map<string, PendingReply>();
  #rewindInProgress = false;
  #history: ReadyEvent["messages"] = [];
  #approvals = new Map<string, ApprovalEvent>();
  #questions = new Map<string, Question>();
  #tools = new Map<string, RunningTool>();

  constructor(options: SessionOptions) {
    validateID(options.open.threadID, "conversation ID");
    this.threadID = options.open.threadID;
    this.#options = options;
    if (options.secretDirectory) this.#secrets = new SecretFiles(options.secretDirectory);
  }

  get ready(): boolean { return this.#ready !== undefined; }
  get turnID(): string | undefined { return this.#active?.id; }
  get inputMode(): InputMode { return this.#active?.mode ?? "waiting"; }
  get stopping(): boolean { return this.#active?.cancelled ?? false; }

  open(): Promise<ReadyEvent> {
    if (this.#closed) return Promise.reject(new Error(disconnected));
    if (this.#ready) return Promise.resolve({ ...this.#ready, messages: this.#history });
    if (this.#opening) return this.#opening;
    const options = this.#options;
    const command = options.open;
    this.#opening = new Promise((resolve, reject) => {
      this.#openWaiter = { resolve, reject };
    });
    try {
      const worker = new WorkerTransport(options, options.processCwd ?? command.cwd, command.config, this.threadID,
        (event) => { if (this.#worker === worker) this.#receive(event); },
        (error) => { if (this.#worker === worker) this.#disconnect(error); });
      this.#worker = worker;
      this.#openTimer = setTimeout(() => this.#disconnect(new Error("The server took too long to open the conversation.")), openTimeoutMs);
      this.#openTimer.unref();
      worker.send({ ...command, type: "open" });
    } catch (error) {
      this.#disconnect(error instanceof Error ? error : new Error(disconnected));
    }
    return this.#opening;
  }

  async send(input: PromptInput): Promise<FinishedEvent> {
    if (!this.#options.open.config) throw new Error("The imported conversation is read-only.");
    validateID(input.turnID, "turn ID");
    if (input.queuedID !== undefined) validateID(input.queuedID, "queued message ID");
    if (input.submissionID !== undefined) validateID(input.submissionID, "submission ID");
    await this.open();
    if (this.#closed) throw new Error(disconnected);
    if (this.#active) throw new Error("The conversation already has a running turn.");
    if (this.#rewindInProgress) throw new Error("The conversation is preparing a rewind.");
    const turnKey = key(input.turnID);
    if (this.#previousTurnIDs.has(turnKey)) throw new Error("The turn ID has already been used.");
    return new Promise((resolve, reject) => {
      this.#active = { id: input.turnID, mode: "waiting", queued: new Map(), cancelled: false, resolve, reject };
      this.#previousTurnIDs.add(turnKey);
      this.#write({ ...input, type: "prompt" });
    });
  }

  cancel(turnID = this.#active?.id): boolean {
    const active = this.#active;
    if (!turnID || !active || !sameID(turnID, active.id) || active.cancelled) return false;
    this.#awaitStop(active);
    return this.#write({ type: "cancel", turnID: active.id });
  }

  steer(input: QueuedInput): boolean {
    return this.#queueInput("steer", this.inputMode === "background" ? "background" : "steer", input);
  }

  skipCompaction(input: QueuedInput): boolean {
    return this.#queueInput("skipCompaction", "compacting", input);
  }

  #queueInput(type: "steer" | "skipCompaction", mode: InputMode, input: QueuedInput): boolean {
    const active = this.#active;
    if (!active || active.cancelled || active.mode !== mode || !sameID(input.turnID, active.id)) return false;
    validateID(input.queuedID, "queued message ID");
    const queuedKey = key(input.queuedID);
    if (active.queued.has(queuedKey)) return false;
    active.queued.set(queuedKey, type);
    return this.#write({ ...input, type, turnID: active.id });
  }

  approve(scope: RequestScope, decision: ApprovalDecision): boolean {
    const request = this.#approvals.get(key(scope.requestID));
    if (!request || !sameScope(request, scope) || !this.#isCurrent(request)) return false;
    this.#approvals.delete(key(request.requestID));
    return this.#write({
      type: "toolApprovalResult", requestID: request.requestID,
      threadID: request.threadID, turnID: request.turnID, decision,
    });
  }

  async answer(scope: RequestScope, decision: QuestionDecision): Promise<boolean> {
    const question = this.#question(scope);
    if (!question || (question.event.secret && decision.decision !== "decline")) return false;
    question.submitting = true;
    if (decision.decision === "answer") {
      try {
        await this.#checkAnswerForCredential(decision);
      } catch (error) {
        question.submitting = false;
        throw error;
      }
    }
    if (!this.#ownsQuestion(question)) return false;
    return this.#write({ ...decision, type: "agentQuestionResult", scope: question.event.scope });
  }

  async saveSecret(scope: RequestScope, values: readonly string[]): Promise<boolean> {
    const question = this.#question(scope);
    const secret = question?.event.secret;
    if (!question || !secret) return false;
    const files = this.#secrets;
    if (!files) throw new Error("The secrets folder is unavailable.");
    const trimmed = values.map((value) => value.trim());
    if (trimmed.length !== (secret.fields?.length ?? 1) || trimmed.some((value) => !value)) {
      throw new Error("Fill in each field before saving.");
    }
    question.submitting = true;
    try {
      await files.sweep();
      const paths = await files.write(trimmed);
      if (!this.#ownsQuestion(question)) {
        await files.remove(paths);
        return false;
      }
      question.paths = paths;
      return this.#write({ type: "agentQuestionResult", scope: question.event.scope, decision: "save", files: paths });
    } catch (error) {
      question.submitting = false;
      throw error;
    }
  }

  async readSentAttachment(kind: AttachmentKind, messageID: string, attachmentID: string): Promise<AttachmentPayload | undefined> {
    validateID(attachmentID, "attachment ID");
    await this.open();
    if (!this.#options.open.config) return;
    const message = this.#history.find((entry) => entry.id === messageID && entry.role === "user");
    const attachment = message?.attachments?.find((entry) => sameID(entry.id, attachmentID));
    if (!attachment || !(kind === "readSentImage" ? attachment.hasImage : attachment.hasText)) return;
    const requestID = randomUUID().toUpperCase();
    const type = kind === "readSentImage" ? "sentImage" : "sentFile";
    const event = await this.#request(type, requestID, { type: kind, requestID, messageID, attachmentID: attachment.id });
    if (event.type === "sentImage" && (event.image?.mimeType === "image/png" || event.image?.mimeType === "image/jpeg")) {
      return event.image;
    }
    if (event.type === "sentFile" && event.file?.mimeType === "text/plain") return event.file;
  }

  async fork(threadID: string, messageID: string): Promise<void> {
    validateID(threadID, "fork conversation ID");
    if (sameID(threadID, this.threadID)) throw new Error("Choose a new conversation for the fork.");
    if (!this.#options.open.config) throw new Error("The imported conversation is read-only.");
    await this.open();
    const event = await this.#request("forked", threadID, { type: "fork", threadID, messageID });
    if (event.type === "forked" && event.error) throw new Error(event.error);
  }

  async prepareRewind(messageID: string): Promise<{ requestID: string; directory: string }> {
    if (!this.#options.open.config) throw new Error("The imported conversation is read-only.");
    await this.open();
    if (this.#active || this.#rewindInProgress) throw new Error("Wait for the conversation to be ready before editing a sent message.");
    this.#rewindInProgress = true;
    const requestID = randomUUID().toUpperCase();
    try {
      const event = await this.#request("rewindPrepared", requestID, {
        type: "prepareRewind", requestID, threadID: this.threadID, messageID,
      });
      if (event.type === "rewindPrepared" && event.error) throw new Error(event.error);
      return { requestID, directory: join(this.#options.open.sessionDir, `.rewind-${requestID}`) };
    } catch (error) {
      this.#rewindInProgress = false;
      throw error;
    }
  }

  stopSubagent(nativeId: string): boolean {
    return this.ready && this.#write({ type: "stopSubagent", nativeId });
  }

  stopBackgroundWork(): boolean {
    return this.ready && this.#write({ type: "stopBackgroundWork" });
  }

  close(): Promise<void> {
    if (!this.#closed) this.#teardown(new Error("The conversation was closed."));
    return this.#closing ?? Promise.resolve();
  }

  #question(scope: RequestScope): Question | undefined {
    const question = this.#questions.get(key(scope.requestID));
    if (question && !question.submitting && sameScope(question.event.scope, scope) && this.#isCurrent(question.event.scope)) {
      return question;
    }
  }

  #ownsQuestion(question: Question): boolean {
    const scope = question.event.scope;
    return this.#isCurrent(scope) && this.#questions.get(key(scope.requestID)) === question;
  }

  async #checkAnswerForCredential(decision: Extract<QuestionDecision, { decision: "answer" }>): Promise<void> {
    const { open: { config }, credential } = this.#options;
    const written = decision.answers.flatMap((answer) => answer.kind === "text" ? [answer.text] : []);
    if (!config || !credential || !written.length) return;
    const result = await credential(config, true);
    if (result.error) throw new Error("The credential store is unavailable.");
    const secret = credentialSecret(result.key);
    if (secret && written.some((answer) => answer.includes(secret))) {
      throw new Error("Remove the API key from your answer.");
    }
  }

  #write(command: WireCommand): boolean {
    try {
      if (!this.#worker) throw new Error(disconnected);
      this.#worker.send(command);
      return true;
    } catch (error) {
      this.#disconnect(error instanceof Error ? error : new Error(disconnected));
      return false;
    }
  }

  #request(type: ReplyEvent["type"], id: string, command: WireCommand): Promise<ReplyEvent> {
    const requestKey = `${type}:${key(id)}`;
    if (this.#closed) return Promise.reject(new Error(disconnected));
    if (this.#replies.has(requestKey)) return Promise.reject(new Error("That conversation request is already pending."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#replies.delete(requestKey);
        reject(new Error("The server took too long to answer."));
      }, replyTimeoutMs);
      timer.unref();
      this.#replies.set(requestKey, { timer, resolve, reject });
      this.#write(command);
    });
  }

  #finishRequest(event: ReplyEvent, id: string): void {
    const requestKey = `${event.type}:${key(id)}`;
    const pending = this.#replies.get(requestKey);
    if (!pending) return;
    this.#replies.delete(requestKey);
    clearTimeout(pending.timer);
    pending.resolve(event);
  }

  #isCurrent(scope: RequestScope): boolean {
    const active = this.#active;
    return !!active && !active.cancelled && sameID(active.id, scope.turnID) && sameID(this.threadID, scope.threadID);
  }

  #awaitStop(turn: Turn): void {
    if (turn.cancelled) return;
    turn.cancelled = true;
    this.#abortTools();
    turn.stopTimer = setTimeout(() => {
      if (this.#active === turn) this.#options.onEvent?.({ type: "stopTimedOut", turnID: turn.id });
    }, stopTimeoutMs);
    turn.stopTimer.unref();
  }

  #receive(event: WireEvent): void {
    const active = this.#active;
    switch (event.type) {
      case "ready":
        if (!this.#openWaiter) return;
        this.#ready = event;
        this.#history = event.messages;
        clearTimeout(this.#openTimer);
        this.#openWaiter.resolve(event);
        this.#openWaiter = undefined;
        break;
      case "history":
        this.#history = event.messages;
        break;
      case "partial":
      case "activity":
        if (!active || active.cancelled) return;
        break;
      case "inputMode":
        if (!active || !sameID(active.id, event.turnID)) return;
        active.mode = event.mode;
        break;
      case "steerAccepted":
      case "queueRejected":
      case "compactionSkipped": {
        if (!active || !sameID(active.id, event.turnID)) return;
        const queuedKey = key(event.queuedID);
        const delivery = active.queued.get(queuedKey);
        if (!delivery || (event.type === "compactionSkipped" && delivery !== "skipCompaction") ||
          (event.type === "steerAccepted" && delivery !== "steer")) return;
        if (event.type === "queueRejected") active.queued.delete(queuedKey);
        break;
      }
      case "toolApproval":
        if (!this.#isCurrent(event) || this.#approvals.has(key(event.requestID))) return;
        this.#approvals.set(key(event.requestID), event);
        break;
      case "toolApprovalEnded":
        if (!this.#approvals.delete(key(event.requestID))) return;
        break;
      case "agentQuestion":
        if (!this.#isCurrent(event.scope) || this.#questions.has(key(event.scope.requestID))) return;
        this.#questions.set(key(event.scope.requestID), { event, submitting: false });
        break;
      case "agentQuestionRejected":
      case "agentQuestionEnded": {
        const requestKey = key(event.scope.requestID);
        const question = this.#questions.get(requestKey);
        if (!question || !sameScope(question.event.scope, event.scope)) return;
        if (event.type === "agentQuestionEnded") {
          this.#questions.delete(requestKey);
          if (event.status === "expired" && active && sameID(active.id, event.scope.turnID)) this.#awaitStop(active);
        } else {
          question.submitting = false;
        }
        if (question.paths && (event.type === "agentQuestionRejected" || event.status !== "answered")) {
          void this.#secrets?.remove(question.paths);
          question.paths = undefined;
        }
        break;
      }
      case "finished":
        if (!active || !sameID(active.id, event.turnID)) return;
        this.#active = undefined;
        clearTimeout(active.stopTimer);
        this.#history = event.messages;
        this.#clearInteractions();
        active.resolve(event);
        break;
      case "sentImage":
      case "sentFile":
      case "rewindPrepared":
        this.#finishRequest(event, event.requestID);
        return;
      case "forked":
        this.#finishRequest(event, event.threadID);
        return;
      case "automationTool":
      case "delegationTool":
      case "pullRequestTool":
        void this.#invokeTool(event);
        return;
      case "automationToolCancelled":
      case "delegationToolCancelled":
      case "pullRequestToolCancelled": {
        const running = this.#tools.get(key(event.requestID));
        if (running && sameScope(running.event, event) && running.event.type + "Cancelled" === event.type) {
          running.abort.abort();
          this.#tools.delete(key(event.requestID));
        }
        return;
      }
      case "fatal":
        this.#teardown(new Error(event.error));
        this.#options.onEvent?.(event);
        return;
      case "credential":
      case "commitMessage":
      case "reviewGuide":
      case "pullRequestContent":
      case "threadTitle":
        return;
    }
    this.#options.onEvent?.(event);
  }

  async #invokeTool(event: Omit<SessionToolRequest, "arguments">): Promise<void> {
    if (!this.#isCurrent(event)) return;
    const toolKey = key(event.requestID);
    if (this.#tools.has(toolKey)) return;
    const open = this.#options.open;
    const enabled = event.type === "automationTool" ? open.automationTools :
      event.type === "delegationTool" ? open.delegationTools : open.pullRequestTools;
    const resultType = event.type === "automationTool" ? "automationToolResult" :
      event.type === "delegationTool" ? "delegationToolResult" : "pullRequestToolResult";
    const response: WireCommand = {
      type: resultType, requestID: event.requestID, threadID: event.threadID, turnID: event.turnID,
    };
    let running: RunningTool | undefined;
    let commit: (() => void) | undefined;
    try {
      if (!enabled || !this.#options.tool) throw new Error("This tool is unavailable in the current conversation.");
      const args: unknown = JSON.parse(event.argumentsJSON);
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("The tool received invalid arguments.");
      const request: SessionToolRequest = { ...event, arguments: args as Record<string, unknown> };
      running = { event: request, abort: new AbortController() };
      this.#tools.set(toolKey, running);
      const result = await this.#options.tool(request, running.abort.signal, action => { commit = action; });
      response.resultJSON = JSON.stringify(result ?? null);
    } catch (error) {
      response.error = error instanceof Error ? error.message : "The tool request failed.";
    }
    if (running) {
      if (this.#tools.get(toolKey) !== running) return;
      this.#tools.delete(toolKey);
    }
    if (this.#isCurrent(event) && this.#write(response) && !response.error) {
      try { commit?.(); }
      catch { this.#options.onEvent?.({ type: "notice", level: "error", text: "Could not record delivery of the tool result." }); }
    }
  }

  #abortTools(): void {
    for (const running of this.#tools.values()) running.abort.abort();
    this.#tools.clear();
  }

  #clearInteractions(): void {
    this.#approvals.clear();
    for (const question of this.#questions.values()) {
      if (question.paths) void this.#secrets?.remove(question.paths);
    }
    this.#questions.clear();
    this.#abortTools();
  }

  #disconnect(error: Error): void {
    if (this.#closed) return;
    this.#teardown(error);
    this.#options.onDisconnect?.(error);
  }

  #teardown(error: Error): void {
    this.#closed = true;
    this.#ready = undefined;
    clearTimeout(this.#openTimer);
    this.#openWaiter?.reject(error);
    this.#openWaiter = undefined;
    const active = this.#active;
    this.#active = undefined;
    clearTimeout(active?.stopTimer);
    active?.reject(error);
    for (const pending of this.#replies.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#replies.clear();
    this.#clearInteractions();
    this.#closing = this.#worker?.close();
    this.#worker = undefined;
  }
}
