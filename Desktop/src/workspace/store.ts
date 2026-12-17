import { attachmentKeyPattern } from "../../../Server/attachment-reference";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { workspaceSchema, type Workspace } from "../domain";
import { contextUsageName, decodeIndex, encodeJSON, indexName, object, parseJSON, pendingHistoryName, previousIndexName, uuid } from "./index-format";
import { access, WorkspaceDirectory, WorkspaceStoreError } from "./io";
import {
  agentMessagesName, agentThreadName, discardRewindStage, installRewindHistory, isHistoryName, pendingRewindName,
  prepareRewind, readRewind, recoverRewindHistory, type RewindTarget,
} from "./rewind";

export { WorkspaceStoreError } from "./io";

export interface PendingConversationHistory {
  projectID: string;
  threadID: string;
}

export interface SideChatScope {
  projectID: string;
  parentID: string;
  id: string;
}

function historyComponents(projectID: string, threadID: string): string[] {
  return ["sessions", uuid(projectID), uuid(threadID)];
}

function emptyWorkspace(): Workspace {
  return {
    projects: [],
    model: { provider: "pi:openai-codex", model: "gpt-6.2-sol", endpoint: "http://127.0.0.1:11434/v1", contextWindow: 8192 },
  };
}

export class WorkspaceStore {
  readonly root: string;
  private readonly directory: WorkspaceDirectory;
  private unlock: (() => void) | undefined;

  constructor(root: string) {
    this.root = resolve(root);
    this.directory = WorkspaceDirectory.open(this.root, true);
    try {
      this.unlock = this.directory.lock();
    } catch (error) {
      this.directory.close();
      throw error;
    }
  }

  close(): void {
    if (this.unlock === undefined) return;
    const unlock = this.unlock;
    this.unlock = undefined;
    try {
      unlock();
    } finally {
      this.directory.close();
    }
  }

  private get files(): WorkspaceDirectory {
    if (this.unlock === undefined) throw access(this.root, new Error("The workspace is closed."));
    return this.directory;
  }

  load(restoringPrevious = false): Workspace {
    const files = this.files;
    const current = files.read(indexName);
    const workspace = current && decodeIndex(current);
    if (current && workspace) return this.finishLoading(workspace, current);

    let previous: Buffer | undefined;
    let previousReadError: unknown;
    try {
      previous = files.read(previousIndexName);
    } catch (error) {
      if (!current) throw error;
      previousReadError = error;
    }
    if (!current && !previous && !restoringPrevious && !files.read(pendingRewindName)) {
      return this.finishLoading(emptyWorkspace());
    }

    const earlier = previous && decodeIndex(previous);
    if (!restoringPrevious || !previous || !earlier) {
      const missing = current === undefined;
      const message = missing ? "The workspace index is missing." : "The workspace index is damaged.";
      throw new WorkspaceStoreError("invalidIndex", join(files.path, indexName),
        message + (earlier ? "" : " A readable, valid previous index is unavailable."), {
          missing, canRestore: earlier !== undefined, cause: previousReadError,
        });
    }
    if (current) {
      const digest = createHash("sha256").update(current).digest("hex");
      const archive = `workspace.corrupt-${digest}.json`;
      const existing = files.read(archive);
      if (!existing) files.write(archive, current, true);
      else if (!existing.equals(current)) {
        throw access(join(files.path, archive), new Error("The archive already contains different data."));
      }
    }
    files.write(indexName, previous);
    return this.finishLoading(earlier, previous);
  }

  private finishLoading(workspace: Workspace, indexData?: Buffer): Workspace {
    if (indexData) this.reconcileRewind(workspace, indexData);
    try { this.recoverHistory(workspace); } catch {}
    return workspace;
  }

  // Only at startup, before the composer can stage another file. Both indexes can restore drafts.
  clearAbandonedAttachments() {
    this.files.within(["attachments"], directory => {
      const drafts = directory.entries().filter(({ name, type }) =>
        type === "file" && name.startsWith(".draft-") && attachmentKeyPattern.test(name.slice(7)));
      if (!drafts.length) return;
      const current = this.files.read(indexName);
      const previous = this.files.read(previousIndexName);
      for (const { name } of drafts) {
        const key = name.slice(7);
        if (!current?.includes(key) && !previous?.includes(key)) directory.remove(name);
      }
    });
  }

  save(workspace: Workspace): void {
    const files = this.files;
    const updated = encodeJSON(workspaceSchema.parse(workspace));
    const current = files.read(indexName);
    if (current) {
      const saved = decodeIndex(current);
      if (!saved) throw new Error("The workspace index is damaged. Reopen the workspace to recover it.");
      if (encodeJSON(saved).equals(updated)) return;
      files.write(previousIndexName, current);
    } else if (files.read(previousIndexName)) {
      throw new Error("The workspace index is missing. Reopen the workspace to recover it.");
    }
    files.write(indexName, updated);
  }

  withHistory<T>(projectID: string, threadID: string, work: (directory: WorkspaceDirectory) => T, create = false): T | undefined {
    return this.files.within(historyComponents(projectID, threadID), work, create);
  }

  history(projectID: string, threadID: string): string {
    return this.checkedHistoryPath(historyComponents(projectID, threadID));
  }

  sideChatHistory(scope: SideChatScope): string {
    return this.checkedHistoryPath([...historyComponents(scope.projectID, scope.parentID), "side-chats", uuid(scope.id)]);
  }

  private checkedHistoryPath(components: string[]): string {
    this.files.within(components, (directory) => {
      for (const { name } of directory.entries()) {
        if (isHistoryName(name)) directory.fileSize(name, true);
      }
    });
    return join(this.directory.path, ...components);
  }

  hasSavedHistory(projectID: string, threadID: string): boolean {
    const components = historyComponents(projectID, threadID);
    try {
      return this.files.within(components, (directory) => directory.entries().some(({ name }) =>
        name.endsWith(".jsonl") || name === agentMessagesName || name === "codex-thread.json")) ?? false;
    } catch {
      return true;
    }
  }

  prepareHistory(pending: PendingConversationHistory, workspace: Workspace): void {
    const components = historyComponents(pending.projectID, pending.threadID);
    const files = this.files;
    this.recoverHistory(workspace);
    if (files.within(components, () => true)) {
      throw new Error("A history folder already exists for this conversation. Try again.");
    }
    const projectID = uuid(pending.projectID);
    const threadID = uuid(pending.threadID);
    files.write(pendingHistoryName, encodeJSON({ projectID, threadID }), true);
    files.within(["sessions", projectID], (project) => project.mkdir(threadID, true), true);
  }

  writeImportedHistory(data: Uint8Array, pending: PendingConversationHistory): void {
    const components = historyComponents(pending.projectID, pending.threadID);
    const written = this.files.within(components, (directory) => {
      directory.write(uuid(pending.threadID) + ".jsonl", data, true);
      return true;
    });
    if (!written) throw access(join(this.directory.path, ...components), new Error("Missing prepared history folder."));
  }

  forkHasHistory(pending: PendingConversationHistory): boolean {
    return this.files.within(historyComponents(pending.projectID, pending.threadID), (directory) => {
      const hasContent = (name: string) => (directory.fileSize(name, true) ?? 0) > 0;
      return hasContent(uuid(pending.threadID) + ".jsonl")
        || (hasContent(agentMessagesName) && hasContent(agentThreadName));
    }) ?? false;
  }

  recoverHistory(workspace: Workspace): void {
    const files = this.files;
    const data = files.read(pendingHistoryName);
    if (!data) return;
    let projectID: string;
    let threadID: string;
    try {
      const pending = object(parseJSON(data));
      projectID = uuid(pending?.projectID);
      threadID = uuid(pending?.threadID);
    } catch {
      throw access(join(files.path, pendingHistoryName), new Error("Invalid pending history journal."));
    }
    const project = workspace.projects.find((item) => item.id.toUpperCase() === projectID);
    if (!project?.conversations.some((thread) => thread.id.toUpperCase() === threadID)) {
      files.within(["sessions"], (sessions) => {
        sessions.within([projectID], (parent) => {
          parent.within([threadID], (directory) => {
            for (const name of [threadID + ".jsonl", agentMessagesName, agentThreadName]) directory.remove(name);
          });
          parent.remove(threadID, true);
        });
        if (!project) {
          try { sessions.remove(projectID, true); }
          catch (error) {
            if (!(error instanceof WorkspaceStoreError) || error.code !== "ENOTEMPTY") throw error;
          }
        }
      });
    }
    files.remove(pendingHistoryName);
  }

  installRewind(projectID: string, threadID: string, requestID: string, persist: () => void): void {
    const target = { project: uuid(projectID), thread: uuid(threadID), request: uuid(requestID) };
    const workspace = this.load();
    const thread = this.rewindThread(workspace, target);
    if (!thread || thread.lastRewindID === target.request) {
      throw access(join(this.files.path, pendingRewindName), new Error("Invalid rewind target."));
    }
    const files = this.files;
    const components = historyComponents(target.project, target.thread);
    const installed = files.within(components, (directory) => {
      const journal = prepareRewind(directory, target, (journal) => {
        files.write(pendingRewindName, encodeJSON(journal), true);
      });
      try {
        installRewindHistory(directory, journal);
        persist();
      } catch (error) {
        if (this.finishInstallingRewind(target)) return true;
        throw error;
      }
      if (!this.finishInstallingRewind(target)) {
        throw access(join(files.path, pendingRewindName), new Error("The rewind was not committed."));
      }
      return true;
    });
    if (!installed) throw access(join(files.path, ...components), new Error("Missing rewind history folder."));
  }

  discardStagedRewind(projectID: string, threadID: string, requestID: string): void {
    try {
      const target = { project: uuid(projectID), thread: uuid(threadID), request: uuid(requestID) };
      const files = this.files;
      if (readRewind(files)?.target.request === target.request) return;
      files.within(historyComponents(target.project, target.thread), (directory) => discardRewindStage(directory, target));
    } catch {}
  }

  recoverRewind(): void {
    if (!readRewind(this.files)) return;
    const { workspace, data } = this.readRewindIndex();
    this.reconcileRewind(workspace, data);
  }

  private rewindThread(workspace: Workspace, target: RewindTarget) {
    return workspace.projects.find((project) => project.id === target.project)?.conversations
      .find((thread) => thread.id === target.thread);
  }

  private readRewindIndex(): { workspace: Workspace; data: Buffer } {
    const data = this.files.read(indexName);
    const workspace = data && decodeIndex(data);
    if (!data || !workspace) throw new Error("The workspace index is damaged. Reopen the workspace to recover it.");
    return { workspace, data };
  }

  private finishInstallingRewind(target: RewindTarget): boolean {
    const { workspace, data } = this.readRewindIndex();
    const committed = this.rewindThread(workspace, target)?.lastRewindID === target.request;
    if (committed) {
      try { this.reconcileRewind(workspace, data); } catch {}
    } else {
      this.reconcileRewind(workspace, data);
    }
    return committed;
  }

  private commitRewindBackup(target: RewindTarget, indexData: Buffer) {
    const files = this.files;
    if (!files.read(previousIndexName)?.equals(indexData)) files.write(previousIndexName, indexData);
    let usage: ReturnType<typeof object>;
    try {
      const data = files.read(contextUsageName);
      if (data) usage = object(parseJSON(data));
    } catch {}
    if (usage && Object.hasOwn(usage, target.thread)) {
      delete usage[target.thread];
      files.write(contextUsageName, encodeJSON(usage));
    }
  }

  private reconcileRewind(workspace: Workspace, indexData: Buffer): void {
    const files = this.files;
    const journal = readRewind(files);
    if (!journal) return;
    const { target } = journal;
    const committed = this.rewindThread(workspace, target)?.lastRewindID === target.request;
    if (committed) {
      this.commitRewindBackup(target, indexData);
    }
    const components = historyComponents(target.project, target.thread);
    const recovered = files.within(components, (directory) => {
      recoverRewindHistory(directory, journal, committed);
      return true;
    });
    if (!recovered) throw access(join(files.path, ...components), new Error("Missing rewind history folder."));
    files.remove(pendingRewindName);
  }
}
