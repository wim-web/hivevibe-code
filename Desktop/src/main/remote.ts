import { maxFilesPerMessage, type Outcome } from "../../../Remote/src/shared/protocol";
import { appendAttachments } from "../chat/attachments";
import { t } from "../i18n";
import { quoteAttachments } from "./quotes";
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

type RemoteTurns = Pick<Turns, "chat" | "validateMessage" | "enqueue" | "stop" | "forkRemote">;
type RemoteGithubInvoke = (request: GithubRequest, execution?: GithubExecution) => Promise<GithubResponse>;
type RemoteProvider = Pick<ProviderHost, "cachedList" | "cachedLimits" | "invoke" | "list" | "resolveModel" | "validateDraft">;

export function remoteCommands(state: WorkspaceState, turns: RemoteTurns, provider: RemoteProvider, env: NodeJS.ProcessEnv,
  { stopChild, linkScheme, github }: { stopChild?: (id: string) => Promise<boolean>; linkScheme?: LinkScheme; github?: RemoteGithubInvoke } = {}) {
  const actions = new RemoteActions({
    snapshot: state.snapshot, updateWorkspace: state.edit, provider, env, isBusy: state.busy, linkScheme, github,
    limitProviders: () => sidebarLimitProviders(state.snapshot().deviceSettings?.sidebarLimits),
  });

  function withQuotes(request: RemoteAction): RemoteAction {
    if ((request.type !== "send" && request.type !== "create") || !request.quotes?.length) return request;
    if (request.attachments.length + request.quotes.length > maxFilesPerMessage) throw new Error("Too many attachments.");
    const grouped = Map.groupBy(request.quotes, ref => ref.threadID.toUpperCase());
    const files = [...grouped].flatMap(([sourceID, refs]) => {
      const source = remoteThread(state.workspace(), sourceID);
      if (!source || source.thread.providerSubagent?.nativeID ||
        (request.type === "send" && sourceID === request.threadID.toUpperCase())) {
        throw new Error(t("This message is no longer available.", "このメッセージは引用できません。"));
      }
      return quoteAttachments(source.thread, state.thread(source.thread.id).messages, refs.map(ref => ref.messageID));
    });
    return { ...request, attachments: appendAttachments(request.attachments, files) };
  }

  async function perform(action: RemoteAction, available?: () => boolean): Promise<Outcome> {
    try {
      const request = withQuotes(action);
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
          return { ok: true, threadID: await turns.forkRemote(threadID, request.messageID, request.title, check) };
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
            if (choice === "worktree") {
              thread.location = { newWorktree: { branch: defaultWorktreeBranch(thread.id), base: "" } };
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
      if (request.type === "send" || request.type === "approval" || request.type === "question" || request.type === "stop") {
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
        } else if (request.type === "send") {
          const message = chatRequest.parse({ action: "send", mode: "queue", threadID, text: request.text, attachments: request.attachments });
          if (message.action !== "send") throw new Error("Invalid message.");
          await turns.validateMessage(threadID, message.text, message.attachments);
          turns.enqueue(threadID, message.text, message.attachments, { remoteDeviceID: request.remoteDeviceID });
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
