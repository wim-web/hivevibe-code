import { join } from "node:path";
import { createTracking } from "../tracking";
import { effectiveModel, isCodexCloud, locate, newID, workingDirectory, worktreesStartFromRemote, type Conversation, type ModelSettings } from "../domain";
import { createGitService, type GitContext } from "../git/service";
import { discardPendingCheckout, prepareWorktree } from "../git/worktree";
import { createCommentReceiptStore, createIssueReceiptStore } from "../github/receipts";
import { GithubService } from "../github/service";
import type { GithubScope } from "../github/contract";
import { handlePullRequestTool } from "../github/agent";
import { generateSessionText, type SessionToolRequest } from "../sessions";
import { workerEnvironment, type Runtime } from "./connect";
import { requireProject } from "./projects";
import type { WorkspaceState } from "./state";
import type { Turns } from "./turns";

export function previousWorktree(project: { conversations: Conversation[] }, excluding?: string) {
  const previous = project.conversations.filter(t => t.id !== excluding && !t.archived && !t.isDraft && t.location && "worktree" in t.location)
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))[0]?.location;
  return previous && "worktree" in previous ? previous.worktree : undefined;
}

export function repositories(state: WorkspaceState, turns: Turns, runtime: Runtime) {
  const { workspace } = state;
  const editThread = state.editThread.bind(state);

  function context(id: string): GitContext {
    const data = workspace();
    const { thread, project } = locate(data, id);
    if (project.detached || thread.archived) throw new Error("This thread is no longer available.");
    const location = thread.location;
    const plan = location && "newWorktree" in location ? location.newWorktree : undefined;
    const checkout = location && "worktree" in location ? location.worktree : undefined;
    return {
      projectID: project.id, cwd: workingDirectory(project, thread), projectPath: project.path,
      worktreesRoot: data.worktreesDirectory || join(state.store.root, "worktrees"), env: runtime.env,
      workspaceMode: plan ? "newWorktree" : checkout ? "worktree" : "local",
      baseRef: plan?.base ?? checkout?.base, worktreeBranch: plan?.branch,
      previousWorktree: previousWorktree(project, id)?.path,
      startFromRemote: thread.worktreeStartsFromRemote, defaultStartFromRemote: worktreesStartFromRemote(data, project),
      canChangeWorkspace: !isCodexCloud(thread) && !!thread.isDraft && !thread.worktreeLaunch && !thread.composerSubmission && !state.busy(id),
      blockedReason: thread.importedPiSessionID || thread.providerSubagent ? "This is a read-only thread."
        : thread.worktreeLaunch ? "Wait for worktree setup to finish."
        : state.busy(id) ? "Wait for this turn to finish." : undefined,
      protectedCheckouts: data.projects.flatMap(p => p.conversations.flatMap(t => t.worktreeLaunch?.targetPath ?? [])),
    };
  }

  async function prepare(id: string, signal: AbortSignal) {
    const { thread } = state.writable(id);
    const launch = thread.worktreeLaunch;
    if (!launch) throw new Error("The worktree launch has ended.");
    const owner = launch.checkout?.owner ?? launch.id ?? newID();
    const update = (change: (item: NonNullable<Conversation["worktreeLaunch"]>) => void) =>
      editThread(id, current => {
        if (!current.worktreeLaunch || current.worktreeLaunch.id !== launch.id) throw new Error("The worktree launch changed.");
        change(current.worktreeLaunch);
      });
    const ready = await prepareWorktree(context(id), {
      threadID: id, owner, targetPath: launch.targetPath, checkout: launch.checkout,
    }, {
      signal,
      onTarget: path => update(item => { item.targetPath = path; }),
      onPinned: checkout => update(item => { item.checkout = { ...checkout }; }),
    });
    signal.throwIfAborted();
    editThread(id, current => {
      current.location = ready.location;
      if (current.worktreeLaunch) {
        current.worktreeLaunch.stage = "openThread";
        delete current.worktreeLaunch.failure;
      }
    });
  }

  async function worktree(id: string, choice: "retry" | "cancel" | "workLocally") {
    const { thread } = state.writable(id);
    const launch = thread.worktreeLaunch;
    if (!launch) throw new Error("The worktree request has ended.");
    if (state.busy(id)) {
      if (choice === "retry") return;
      turns.stop(id);
      await turns.whenStopped(id);
    }
    if (await turns.reconcileWorktree(id)) return turns.open({ threadID: id });
    const current = state.writable(id).thread;
    if (!current.worktreeLaunch) return;
    const saved = current.worktreeLaunch;
    if (choice !== "retry") {
      await turns.connections.close(id);
      if (saved.checkout) {
        const attached = workspace().projects.some(project => project.conversations.some(other =>
          other.id !== id && other.location && "worktree" in other.location && other.location.worktree.path === saved.checkout?.path));
        if (attached) throw new Error("Another thread is using this checkout.");
        await discardPendingCheckout(context(id), saved.checkout, !!current.location && "worktree" in current.location);
      }
      editThread(id, t => {
        t.worktreeLaunch = undefined;
        if (choice === "workLocally") {
          t.location = { project: {} };
          delete t.worktreeStartsFromRemote;
        } else if (saved.checkout && t.location && "worktree" in t.location && t.location.worktree.path === saved.checkout.path) {
          t.location = { newWorktree: { branch: saved.checkout.branch, base: t.location.worktree.base ?? saved.checkout.head } };
        }
        t.composerText ??= saved.originalDraft ?? saved.prompt;
      });
      if (choice === "cancel") return turns.open({ threadID: id });
    }
    await turns.chat({ action: "send", mode: "send", threadID: id, text: saved.prompt, attachments: current.composerAttachments ?? [] });
  }

  function githubScope(scope: GithubScope) {
    if ("threadId" in scope) {
      const { cwd, projectID } = context(scope.threadId);
      return { cwd, projectId: projectID, threadId: scope.threadId };
    }
    const project = requireProject(workspace(), scope.projectId);
    if (project.detached) throw new Error("This project is no longer open.");
    return { cwd: project.path, projectId: project.id };
  }

  async function writer(scope: GithubScope, override?: ModelSettings, signal?: AbortSignal) {
    const { projectId, threadId, cwd } = githubScope(scope);
    const data = workspace();
    const project = requireProject(data, projectId);
    const inherited = effectiveModel(data, project, project.conversations.find(t => t.id === threadId));
    const config = await runtime.providers.selectableModel(override ?? { ...inherited, thinkingLevel: undefined, options: undefined });
    if (config.provider === "copilot") throw new Error("Choose a different writer model in Settings.");
    const launch = await runtime.providers.runtime(config);
    return {
      config, runtime: launch.runtime,
      options: {
        cwd, nodePath: runtime.nodePath, serverPath: runtime.serverPath, signal,
        env: workerEnvironment(runtime.env, state.store.root, config, launch.loginDirectory),
        credential: runtime.providers.credential,
      },
    };
  }

  async function generateTitle(threadId: string, messages: string[]) {
    const { options, ...model } = await writer({ threadId }, workspace().threadTitles?.model);
    return (await generateSessionText(options, { ...model, type: "generateThreadTitle", messages })).text;
  }

  const tracking = createTracking(state, turns, {
    async writeGuide(scope, input) {
      const { options, ...model } = await writer(scope, workspace().pullRequestGuide?.model, input.signal);
      const guide = await generateSessionText(options, {
        ...model, type: "generateReviewGuide", instructions: input.instructions, context: input.context,
      });
      return { text: guide.text, model: model.config };
    },
  });
  const github = new GithubService({
    env: runtime.env,
    resolve: githubScope,
    issueReceipts: createIssueReceiptStore(state.store.root),
    commentReceipts: createCommentReceiptStore(state.store.root),
    ...tracking.options,
    async generatePullRequestText({ threadId, branch, base, commitSummary, diffSummary, diffPatch }) {
      const { options, ...model } = await writer({ threadId }, workspace().commitWriting?.writerModel);
      return generateSessionText(options, {
        ...model, type: "generatePullRequestContent", baseBranch: base, headBranch: branch, commitSummary, diffSummary, diffPatch,
      });
    },
  });

  const git = createGitService({
    resolve: context,
    async beforeSwitch(id) {
      if (state.busy(id)) throw new Error("Wait for the turn to finish before changing branches.");
      await turns.connections.close(id);
    },
    async setWorkspace(id, selection, reason) {
      state.writable(id);
      if (state.busy(id) || (reason !== "branchCheckout" && !context(id).canChangeWorkspace)) throw new Error("Only an unsent draft can change its checkout.");
      await turns.connections.close(id);
      editThread(id, thread => {
        if (isCodexCloud(thread)) throw new Error("This thread runs on Codex Cloud.");
        thread.location = selection.location;
        thread.worktreeStartsFromRemote = selection.startFromRemote;
      });
    },
    setStartFromRemote(id, enabled) {
      if (!context(id).canChangeWorkspace) throw new Error("This thread has already started.");
      editThread(id, thread => { thread.worktreeStartsFromRemote = enabled; });
    },
    async generateCommit(threadId, input, signal) {
      const settings = workspace().commitWriting;
      const { options, ...model } = await writer({ threadId }, settings?.writerModel, signal);
      const message = await generateSessionText(options, {
        ...model, type: "generateCommitMessage", ...input, style: settings?.style ?? "repo_conventions",
        instructions: settings?.style === "custom" ? settings.customInstructions : undefined,
      });
      return message.text;
    },
    createPullRequest: (id, input) => github.createPullRequest(id, input),
    publishRepository: (id, input) => github.publishRepository(id, input),
  });

  async function tool(request: SessionToolRequest, signal: AbortSignal, fullAccess: boolean) {
    const { threadID, turnID, requestID, name } = request;
    const live = () => {
      signal.throwIfAborted();
      if (state.thread(threadID).turnID !== turnID) throw new Error("This turn ended.");
      state.writable(threadID);
    };
    live();
    return handlePullRequestTool(github, request, {
      signal, validateWrite: live,
      async beforeWrite(label) {
        live();
        if (!fullAccess && !await turns.events.requestApproval(threadID, turnID, requestID, label, request.argumentsJSON, name, signal)) {
          throw new Error("The user declined this GitHub change.");
        }
        live();
      },
    });
  }
  return { git, github, tracking, tool, generateTitle, prepare, worktree };
}
