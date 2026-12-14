import { fromUnixMillis } from "../workspace/time";
import { z } from "zod";
import { effectiveModel, locate, newID, now, type ChatMessage, type Conversation, type Project } from "../domain";
import { t } from "../i18n";
import { chatMessageSchema, type SessionEvent } from "../sessions/protocol";
import { encodeJSON, parseJSON, uuid } from "../workspace/index-format";
import type { WorkspaceState } from "./state";

type ChildRecord = NonNullable<Conversation["providerSubagent"]>;
type ChildReport = Extract<SessionEvent, { type: "subagent" }>;
type ChildMessage = Extract<SessionEvent, { type: "subagentMessage" }>;
export type ChildEvent = ChildReport | ChildMessage | Extract<SessionEvent, { type: "subagentActivity" }>;

const snapshotFile = "transcript-snapshot.json";
const snapshotSchema = z.object({ threadID: z.string(), messages: z.array(chatMessageSchema) });
const fromMillis = (value?: number) => value === undefined ? undefined : fromUnixMillis(value);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function isWorking(status?: ChildRecord["status"]) {
  return status === "pending" || status === "running" || status === "waiting";
}

function childrenOf(project: Project, parentID: string) {
  return project.conversations.filter(child => child.providerSubagent?.nativeID != null
    && child.providerSubagent.parentThreadID === parentID);
}

function titleFor(report: ChildReport, parent: Conversation, ordinal: number) {
  const oneLine = (value?: string) => value?.replace(/\p{White_Space}+/gu, " ").trim();
  const detail = oneLine(report.title) || oneLine(report.prompt);
  if (!detail) {
    const title = ["New thread", "New conversation"].includes(parent.title) ? t("New thread", "新しいスレッド") : parent.title;
    return t(`${title} subagent ${ordinal}`, `${title} のサブエージェント ${ordinal}`);
  }
  if (detail.length <= 72) return detail;
  let cut = "";
  for (const { segment } of graphemes.segment(detail)) {
    if (cut.length + segment.length > 69) break;
    cut += segment;
  }
  return cut + "...";
}

// Provider subagents belong to the worker that created them. None survives an app restart.
export function settleStaleProviderChildren(state: WorkspaceState) {
  if (!state.workspace().projects.some(project =>
    project.conversations.some(thread => isWorking(thread.providerSubagent?.status)))) return;
  state.edit(workspace => {
    for (const project of workspace.projects) {
      for (const { providerSubagent: child } of project.conversations) {
        if (child && isWorking(child.status)) child.status = "interrupted";
      }
    }
  });
}

export class ProviderChildren {
  private readonly unsaved = new Set<string>();

  constructor(private readonly state: WorkspaceState) {}

  receive(parentID: string, event: ChildEvent, provider?: string) {
    if (!event.nativeId) return;
    const project = this.state.workspace().projects.find(project => project.conversations.some(thread => thread.id === parentID));
    if (!project) return;
    const siblings = childrenOf(project, parentID);
    const child = siblings.find(thread => thread.providerSubagent?.nativeID === event.nativeId);
    switch (event.type) {
      case "subagent":
        this.report(parentID, project, siblings, child, event, provider);
        return;
      case "subagentMessage":
        if (child) this.append(project.id, child.id, event);
        return;
      case "subagentActivity":
        if (child && isWorking(child.providerSubagent?.status)) this.state.update(child.id, { activity: event.text });
    }
  }

  history(childID: string): ChatMessage[] {
    const { project, thread } = locate(this.state.workspace(), childID);
    const live = this.state.thread(childID).messages;
    if (live.length || !thread.providerSubagent?.nativeID) return live;
    try {
      const data = this.state.store.withHistory(project.id, childID, folder => folder.read(snapshotFile));
      if (!data) return [];
      const decoded = snapshotSchema.safeParse(parseJSON(data));
      if (decoded.success && uuid(decoded.data.threadID) === uuid(childID)) return decoded.data.messages;
    } catch {
    }
    return [];
  }

  stop(childID: string, send: (parentID: string, nativeID: string) => boolean) {
    if (!this.state.thread(childID).stoppable) return false;
    const child = locate(this.state.workspace(), childID).thread.providerSubagent;
    if (!child?.nativeID || !isWorking(child.status) || !send(child.parentThreadID, child.nativeID)) return false;
    this.state.update(childID, { stoppable: false });
    return true;
  }

  settle(parentID: string) {
    const children = this.state.workspace().projects.flatMap(project => childrenOf(project, parentID));
    const working = new Set(children.filter(child => isWorking(child.providerSubagent?.status)).map(child => child.id));
    if (working.size) {
      const ended = now();
      this.state.edit(workspace => {
        for (const project of workspace.projects) {
          for (const child of project.conversations) {
            if (!working.has(child.id) || !child.providerSubagent) continue;
            const record = child.providerSubagent;
            record.status = "interrupted";
            record.completedAt = ended;
            record.progress = this.state.thread(child.id).subagentProgress ?? record.progress;
          }
        }
      });
    }
    if (!working.size && !this.state.thread(parentID).runningSubagentCount) return;
    const threads = { ...this.state.snapshot().threads };
    for (const id of working) {
      threads[id] = { ...this.state.thread(id), phase: "idle", workingSince: undefined,
        stoppable: false, activity: undefined, subagentProgress: undefined };
    }
    threads[parentID] = { ...this.state.thread(parentID), runningSubagentCount: 0 };
    this.state.publish({ threads });
  }

  private report(parentID: string, project: Project, siblings: Conversation[], existing: Conversation | undefined,
    report: ChildReport, provider: string | undefined) {
    const working = isWorking(report.status);
    if (!existing && !working) return;
    const id = existing?.id ?? newID();
    const saved = existing?.providerSubagent;
    const current = this.state.thread(id);
    const patch = {
      status: report.status, model: report.model ?? saved?.model, effort: report.effort ?? saved?.effort,
      prompt: report.prompt ?? saved?.prompt, result: report.result,
      startedAt: fromMillis(report.startedAt) ?? saved?.startedAt ?? (existing ? undefined : now()),
      completedAt: fromMillis(report.completedAt),
    };
    const progress = report.progress ?? current.subagentProgress ?? saved?.progress;
    if (saved) {
      // Keep progress live until the next metadata change.
      if (Object.entries(patch).some(([key, value]) => saved[key] !== value)) {
        this.state.editThread(id, thread => Object.assign(thread.providerSubagent!, patch, { progress }));
      }
    } else {
      const parent = project.conversations.find(thread => thread.id === parentID)!;
      const { thinkingLevel: _parentEffort, ...modelSelection } = effectiveModel(this.state.workspace(), project, parent);
      const record: ChildRecord = { parentThreadID: parentID, nativeID: report.nativeId, provider: provider || undefined,
        parentMessageID: this.state.thread(parentID).messages.at(-1)?.id, progress, ...patch };
      this.state.edit(workspace => {
        workspace.projects.find(candidate => candidate.id === project.id)!.conversations.push({
          id, title: titleFor(report, parent, siblings.length + 1), archived: false, isDraft: false,
          location: parent.location, lastActiveAt: now(), modelSelection, providerSubagent: record,
        });
      });
    }
    const count = siblings.filter(thread => isWorking(thread.providerSubagent?.status)).length;
    const wasWorking = isWorking(saved?.status);
    const parentState = this.state.thread(parentID);
    this.state.publish({ threads: {
      ...this.state.snapshot().threads,
      [parentID]: { ...parentState, runningSubagentCount: count + Number(working) - Number(wasWorking) },
      [id]: { ...current, phase: working ? "running" : "idle", workingSince: working ? patch.startedAt : undefined,
        activity: working && wasWorking ? current.activity : undefined,
        stoppable: working && report.stoppable, subagentProgress: working ? report.progress : undefined },
    } });
  }

  private append(projectID: string, childID: string, event: ChildMessage) {
    const messages = [...this.history(childID)];
    const message: ChatMessage = { id: event.id, role: event.role, text: event.text };
    const index = messages.findIndex(candidate => candidate.id === message.id);
    if (index < 0) messages.push(message);
    else {
      const current = messages[index]!;
      if (current.role !== message.role || current.text !== message.text) messages[index] = message;
      else if (!this.unsaved.has(childID)) return;
    }
    try {
      this.state.store.withHistory(projectID, childID, folder => {
        folder.write(snapshotFile, encodeJSON({ threadID: childID, messages }));
      }, true);
      this.unsaved.delete(childID);
    } catch (error) {
      this.unsaved.add(childID);
      throw error;
    } finally {
      this.state.update(childID, { messages });
    }
  }
}
