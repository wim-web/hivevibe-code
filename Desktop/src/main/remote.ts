import { maxFilesPerMessage, type Outcome } from "../../../Remote/src/shared/protocol";
import { appendAttachments } from "../chat/attachments";
import { t } from "../i18n";
import { quoteAttachments, threadQuoteAttachments } from "./quotes";
import { canQuoteThread } from "../threads";
import { chatRequest } from "../chat/contract";
import { locate, worktreesStartFromRemote } from "../domain";
import { defaultWorktreeBranch } from "../git/worktree";
import type { GithubRequest, GithubResponse } from "../github/contract";
import type { GithubExecution } from "../github/service";
import type { LinkScheme } from "../links/contract";
import type { ProviderHost } from "../providers/host";
import { sidebarLimitProviders } from "../providers/sidebarLimits";
import { RemoteActions } from "../remote/RemoteActions";
import type { RemoteAction } from "../remote/contract";
import { remoteGithubAvailable, remoteThread } from "../remote/threadRows";
import { newThread } from "./projects";
import { previousWorktree } from "./repositories";
import { type WorkspaceState, errorText } from "./state";
import type { Turns } from "./turns";

type RemoteTurns = Pick<Turns, "chat" | "validateMessage" | "enqueue" | "interrupt" | "changePausedMessage" | "stop" | "whenStopped" | "forkRemote" | "history">;
type RemoteGithubInvoke = (request: GithubRequest, execution?: GithubExecution) => Promise<GithubResponse>;
type RemoteProvider = Pick<ProviderHost, "cachedList" | "cachedLimits" | "invoke" | "list" | "resolveModel" | "validateDraft">;

export function remoteCommands(state: WorkspaceState, turns: RemoteTurns, provider: RemoteProvider, env: NodeJS.ProcessEnv,
  { stopChild, linkScheme, github }: { stopChild?: (id: string) => Promise<boolean>; linkScheme?: LinkScheme; github?: RemoteGithubInvoke } = {}) {
  const actions = new RemoteActions({
    snapshot: state.snapshot, updateWorkspace: state.edit, provider, env, isBusy: state.busy, linkScheme, github,
    limitProviders: () => sidebarLimitProviders(state.snapshot().deviceSettings?.sidebarLimits),
  });

  async function withQuotes(request: Extract<RemoteAction, { type: "send" | "create" }>, available?: () => boolean) {
    if (!request.quotes?.length) return request;
    if (request.attachments.length + request.quotes.length > maxFilesPerMessage) throw new Error("Too many attachments.");
    const grouped = Map.groupBy(request.quotes, ref => ref.threadID.toUpperCase());
    const resolve = (sourceID: string) => {
      const source = remoteThread(state.workspace(), sourceID);
      if (!source || !canQuoteThread(source.thread) ||
        (request.type === "send" && sourceID === request.threadID.toUpperCase())) {
        throw new Error(t("This message is no longer available.", "このメッセージは引用できません。"));
      }
      return source.thread;
    };
    let attachments = request.attachments;
    for (const [sourceID, refs] of grouped) {
      const thread = resolve(sourceID);
      const ids = refs.map(ref => ref.messageID).filter(id => id !== null);
      if (ids.length === refs.length) {
        attachments = appendAttachments(attachments, quoteAttachments(thread, state.thread(thread.id).messages, ids));
      } else {
        if (refs.length !== 1) throw new Error(t("This thread is already quoted.", "このスレッドはすでに引用されています。"));
        const history = await turns.history(thread.id);
        if (available && !available()) throw new Error("unpaired");
        attachments = appendAttachments(attachments, threadQuoteAttachments(resolve(sourceID), history));
      }
    }
    return { ...request, attachments };
  }

  async function perform(action: RemoteAction, available?: () => boolean): Promise<Outcome> {
    try {
      const request = (action.type === "send" || action.type === "create") && action.quotes?.length
        ? await withQuotes(action, available) : action;
      if (request.type === "fork" || request.type === "github") {
        const check = () => {
          if (available && !available()) throw new Error("unpaired");
          const entry = remoteThread(state.workspace(), request.threadID);
          if (!entry || entry.thread.providerSubagent || entry.thread.importedPiSessionID || entry.thread.worktreeLaunch ||
            (request.type === "github" && !remoteGithubAvailable(entry.project, entry.thread))) {
            throw new Error("That thread is no longer available.");
          }
          return entry.thread.id;
        };
        const threadID = check();
        if (request.type === "fork") {
          return { ok: true, threadID: await turns.forkRemote(threadID, request.messageID, request.workspace, request.title, check) };
        }
        if (!github) throw new Error("GitHub is unavailable.");
        const action = request.request;
        const result = await github({ ...action, scope: { threadId: threadID },
          ...(action.op === "list" && { state: "all" as const, order: "updated" as const, limit: 20 }) },
          { checkoutOnly: true, validateWrite: check });
        check();
        switch (result.type) {
          case "list": case "overview": case "files": case "creation": case "updated":
            return { ok: true, github: result };
          default: throw new Error("Unexpected GitHub response.");
        }
      }
      if (request.type === "create") {
        const model = await actions.resolveModel(request.projectID, request.model);
        await provider.validateDraft(model, request.text, request.attachments);
        const picker = request.projectID ? await actions.workspacePicker(request.projectID) : undefined;
        const choice = request.workspace ?? picker?.selected ?? "local";
        if (choice !== "local" && !picker?.choices.some(c => c.id === choice)) throw new Error("Choose an available checkout.");
        const id = newThread(state, request.projectID, {
          select: false, reuse: false,
          configure(data, thread) {
            const project = locate(data, thread.id).project;
            thread.modelSelection = model;
            thread.composerText = request.text;
            thread.composerAttachments = request.attachments;
            if (choice === "worktree" || choice === "cow") {
              thread.location = { newWorktree: { branch: defaultWorktreeBranch(thread.id), base: "", cow: choice === "cow" || undefined } };
              thread.worktreeStartsFromRemote = worktreesStartFromRemote(data, project);
            } else if (choice === "previous") {
              const worktree = previousWorktree(project, thread.id);
              if (!worktree) throw new Error("That worktree is no longer available.");
              thread.location = { worktree };
            } else thread.location = { project: {} };
          },
        });
        await turns.chat({ action: "send", threadID: id, mode: "send", text: request.text, attachments: request.attachments },
          request.remoteDeviceID);
        return { ok: true, threadID: id };
      }
      if (request.type === "send" || request.type === "queue" || request.type === "interruptQueued" || request.type === "approval" ||
          request.type === "question" || request.type === "stop") {
        const entry = remoteThread(state.workspace(), request.threadID);
        if (!entry || entry.thread.providerSubagent || entry.thread.importedPiSessionID) throw new Error("That thread is no longer available.");
        const threadID = entry.thread.id;
        if (request.type === "approval") {
          const item = state.thread(threadID).toolApprovals?.find(a => a.requestID === request.approvalID);
          if (!item) throw new Error("The approval is no longer waiting.");
          await turns.chat({ action: "approval", threadID, turnID: item.turnID, requestID: item.requestID,
            decision: request.approve ? "approve" : "decline" });
        } else if (request.type === "question") {
          const item = state.thread(threadID).agentQuestions?.find(q => q.scope.requestID === request.requestID);
          if (!item || item.secret || item.scope.threadID !== threadID) throw new Error("This question is no longer waiting.");
          await turns.chat({ action: "question", threadID, turnID: item.scope.turnID, requestID: item.scope.requestID, reply: request.reply },
            request.remoteDeviceID);
        } else if (request.type === "queue") {
          turns.changePausedMessage(threadID, request.queuedID, request.action);
        } else if (request.type === "interruptQueued") {
          turns.interrupt(threadID, request.interruptTurnID, { queuedID: request.queuedID });
        } else if (request.type === "send") {
          const mode = request.interruptTurnID ? "steer" : "queue";
          const message = chatRequest.parse({ action: "send", mode, threadID, text: request.text, attachments: request.attachments });
          if (message.action !== "send") throw new Error("Invalid message.");
          await turns.validateMessage(threadID, message.text, message.attachments);
          // Stop pauses the queue again when the cancelled turn settles. Interruptions only target the original turn.
          if (!request.interruptTurnID && state.thread(threadID).phase === "stopping") await turns.whenStopped(threadID);
          if (available && !available()) throw new Error("unpaired");
          if (request.interruptTurnID) {
            turns.interrupt(threadID, request.interruptTurnID, {
              text: message.text, attachments: message.attachments, remoteDeviceID: request.remoteDeviceID,
            });
          } else turns.enqueue(threadID, message.text, message.attachments, { remoteDeviceID: request.remoteDeviceID });
        } else if (!await stopChild?.(threadID)) turns.stop(threadID);
        return { ok: true };
      }
      return await actions.perform(request);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }
  return { ...actions.feedOptions, perform };
}
