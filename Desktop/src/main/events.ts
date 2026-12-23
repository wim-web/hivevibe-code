import { newID, now, type ThreadState, type ToolApproval } from "../domain";
import { t } from "../i18n";
import type { SessionEvent } from "../sessions";
import { ProviderChildren } from "./children";
import type { ThreadContexts } from "./context";
import { WorkspaceState } from "./state";

export class TurnEvents {
  private approvals = new Map<string, (approve: boolean) => void>();
  readonly children: ProviderChildren;
  notify?: (threadID: string, kind: "approval" | "question" | "done" | "failed", remoteDeviceID?: string) => void;

  constructor(private state: WorkspaceState, readonly context: ThreadContexts) {
    this.children = new ProviderChildren(state);
  }

  requestApproval = async (threadID: string, turnID: string, requestID: string, title: string,
    details: string, tool: string, signal: AbortSignal) => {
    if (signal.aborted || this.state.thread(threadID).turnID !== turnID) return false;
    if (this.state.workspace().toolsWithoutApproval?.includes(tool)) return true;
    const key = threadID + "/" + turnID + "/" + requestID;
    if (this.approvals.has(key)) return false;
    return new Promise<boolean>(resolve => {
      const cancel = () => finish(false);
      const finish = (allow: boolean) => {
        signal.removeEventListener("abort", cancel);
        if (!this.approvals.delete(key)) return;
        this.removeApproval(threadID, requestID);
        resolve(allow && !signal.aborted && this.state.thread(threadID).turnID === turnID);
      };
      this.approvals.set(key, finish);
      signal.addEventListener("abort", cancel, { once: true });
      this.addApproval({ type: "toolApproval", threadID, turnID, requestID, title, details, tool });
    });
  };

  resolveApproval(threadID: string, turnID: string, requestID: string, allowed: boolean) {
    const resolve = this.approvals.get(threadID + "/" + turnID + "/" + requestID);
    resolve?.(allowed);
    return !!resolve;
  }

  clear(id: string) {
    for (const [key, finish] of this.approvals) if (key.startsWith(id + "/")) finish(false);
  }

  private addApproval(approval: ToolApproval) {
    const id = approval.threadID;
    this.state.update(id, { toolApprovals: [...this.state.thread(id).toolApprovals ?? [], approval] });
    this.notify?.(id, "approval", this.state.thread(id).remoteDeviceID);
  }

  removeApproval(id: string, requestID: string) {
    this.state.update(id, { toolApprovals: this.state.thread(id).toolApprovals?.filter(a => a.requestID !== requestID) });
  }

  warn(id: string, text: string) {
    this.receive(id, { type: "notice", level: "warning", text }, "");
  }

  receive(id: string, event: SessionEvent, provider: string) {
    const current = this.state.thread(id);
    const update = (patch: Partial<ThreadState>) => this.state.update(id, patch);
    switch (event.type) {
      case "ready":
        return update({ sessionReady: true, messages: event.messages, commands: event.commands, supportsImages: event.supportsImages, error: undefined });
      case "history": {
        const delivery = { ...current.queueDelivery };
        if (current.queueDelivery) {
          for (const message of event.messages) if (message.queuedID) delete delivery[message.queuedID];
        }
        return update({ messages: event.messages, partial: undefined,
          queueDelivery: Object.keys(delivery).length ? delivery : undefined });
      }
      case "partial": return update({ partial: event.text });
      case "activity": return update({ activity: event.text });
      case "toolApproval": return this.addApproval({ ...event, threadID: id });
      case "toolApprovalEnded": return this.removeApproval(id, event.requestID);
      case "agentQuestion":
        update({ agentQuestions: [...current.agentQuestions ?? [], event] });
        return this.notify?.(id, "question", current.remoteDeviceID);
      case "agentQuestionEnded":
        return update({ agentQuestions: current.agentQuestions?.filter(q => q.scope.requestID !== event.scope.requestID) });
      case "agentQuestionRejected": return update({ error: "Answer every question and try again." });
      case "notice": return update({ notices: [...current.notices ?? [], { ...event, id: newID() }].slice(-100) });
      case "extensionStatus": {
        const statuses = { ...current.extensionStatuses };
        if (event.text) statuses[event.key] = event.text;
        else delete statuses[event.key];
        return update({ extensionStatuses: statuses });
      }
      case "inputMode": return update({ inputMode: event.mode,
        ...(event.mode === "background" && { activity: undefined }),
        ...(current.inputMode === "background" && event.mode === "steer" && { workingSince: now() }) });
      case "steerAccepted": return update({ queueDelivery: { ...current.queueDelivery, [event.queuedID]: "accepted" } });
      case "queueRejected": {
        const delivery = { ...current.queueDelivery };
        delete delivery[event.queuedID];
        return update({ queueDelivery: Object.keys(delivery).length ? delivery : undefined,
          queuePaused: true, error: event.error ?? t("Message kept in the queue.", "メッセージはキューに残っています。") });
      }
      case "compactionSkipped": return update({ activity: undefined });
      case "contextWindow":
      case "contextCompaction":
      case "contextUsage": return this.context.receive(id, provider, event);
      case "backgroundTasks": return update({ backgroundTasks: event.tasks });
      case "backgroundWorkStopFailed": return update({ error: "Could not stop the background work." });
      case "subagent":
      case "subagentMessage":
      case "subagentActivity": return this.children.receive(id, event, provider);
      case "resumeCompactionDismissed":
        if (!this.state.workspace().dismissedResumeCompaction?.includes(provider)) {
          this.state.edit(w => { (w.dismissedResumeCompaction ??= []).push(provider); });
        }
        return;
      case "modelCatalog":
      case "finished":
      case "fatal":
      case "stopTimedOut": return;
    }
  }
}
