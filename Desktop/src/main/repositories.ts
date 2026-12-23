import { constants } from "node:os";
import { join } from "node:path";
import { getSystemErrorMessage } from "node:util";
import { createTracking } from "../tracking";
import { effectiveModel, isCodexCloud, locate, newID, workingDirectory, worktreesStartFromRemote, type Conversation, type ModelSettings } from "../domain";
import { createGitService, type GitContext } from "../git/service";
import type { PendingCheckout } from "../git/contract";
import { GitRepository, localPrefix } from "../git/repository";
import { hasUncommittedFiles, ignoredPaths, shareIgnoredFiles } from "../git/sharedFiles";
import { defaultWorktreeBranch, discardPendingCheckout, prepareWorktree, recordBranchBase } from "../git/worktree";
import { createCommentReceiptStore, createIssueReceiptStore } from "../github/receipts";
import { GithubService } from "../github/service";
import type { GithubScope } from "../github/contract";
import { handlePullRequestTool } from "../github/agent";
import { t } from "../i18n";
import { generateSessionText, type SessionToolRequest } from "../sessions";
import { workerEnvironment, type ForkCheckout, type Runtime } from "./connect";
import { requireProject } from "./projects";
import { errorText, type WorkspaceState } from "./state";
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
      baseRef: plan?.base ?? checkout?.base, worktreeBranch: plan?.branch, cow: plan?.cow,
      previousWorktree: previousWorktree(project, id)?.path,
      startFromRemote: thread.worktreeStartsFromRemote, defaultStartFromRemote: worktreesStartFromRemote(data, project),
      canChangeWorkspace: !isCodexCloud(thread) && !!thread.isDraft && !thread.worktreeLaunch && !thread.composerSubmission && !state.busy(id),
      blockedReason: thread.importedPiSessionID || thread.providerSubagent ? "This is a read-only thread."
        : thread.worktreeLaunch ? "Wait for worktree setup to finish."
        : state.busy(id) ? "Wait for this turn to finish." : undefined,
      protectedCheckouts: data.projects.flatMap(p => p.conversations.flatMap(t => t.worktreeLaunch?.targetPath ?? [])),
    };
  }

  /** The worktree works without these files, so a problem with them only leaves a notice in the thread. */
  async function share(warn: (text: string) => void, repo: GitRepository, [project, worktree]: [string, string], signal: AbortSignal,
    onPaths: (paths: string[]) => void) {
    try {
      const paths = await ignoredPaths(repo, project);
      onPaths(paths);
      const { failed, outdated } = await shareIgnoredFiles(repo, runtime.clonePath, project, worktree, paths, signal);
      if (outdated.length) {
        const names = outdated.join(", ");
        warn(t(`The shared dependencies may not match this branch. Reinstall them if needed. Different from the original folder: ${names}`,
          `共有した依存が、このブランチと合っていない可能性があります。必要に応じてインストールし直してください。元のフォルダと違うファイル: ${names}`));
      }
      if (failed.some(({ errno }) => errno === constants.errno.EXDEV || errno === constants.errno.ENOTSUP)) {
        warn(t("Could not share the project’s ignored files. The worktree location must be on the same APFS volume as the project.",
          "Git の管理外のファイルを共有できませんでした。ワークツリーの場所を、プロジェクトと同じ APFS ボリュームにしてください。"));
      } else if (failed.length) {
        const names = failed.slice(0, 3).map(({ path, errno }) => `${path} (${getSystemErrorMessage(-errno)})`).join(", ");
        warn(t(`Could not share ${failed.length} of the project’s ignored files: ${names}`,
          `Git の管理外のファイルのうち ${failed.length} 件を共有できませんでした: ${names}`));
      }
    } catch (error) {
      signal.throwIfAborted();
      warn(t(`Could not share the project’s ignored files. ${errorText(error)}`,
        `Git の管理外のファイルを共有できませんでした。${errorText(error)}`));
    }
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
    const source = context(id);
    const ready = await prepareWorktree(source, {
      threadID: id, owner, targetPath: launch.targetPath, checkout: launch.checkout,
    }, {
      signal,
      onTarget: path => update(item => { item.targetPath = path; }),
      onPinned: checkout => update(item => { item.checkout = { ...checkout }; }),
      onCreated: source.cow ? (repo, root, path) => share(text => turns.events.warn(id, text), repo, [root, path], signal,
        shared => update(item => { if (item.checkout) item.checkout.shared = shared; })) : undefined,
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

  /** A worktree for a fork of the thread, at the commit the thread's own folder is at. */
  async function forkCheckout(sourceID: string, forkID: string, cow: boolean, signal: AbortSignal): Promise<ForkCheckout | undefined> {
    const source = context(sourceID);
    const repo = new GitRepository(source);
    const folder = await repo.root();
    const head = folder && await repo.commit("HEAD", folder);
    if (!head) return;
    const branch = defaultWorktreeBranch(forkID);
    const target = { ...source, baseRef: head, worktreeBranch: branch, startFromRemote: false };
    const notices: string[] = [];
    let checkout: PendingCheckout | undefined;
    const discard = async () => {
      // The error that ended the fork says more than one from cleaning up after it.
      if (checkout) await discardPendingCheckout(target, checkout).catch(() => {});
    };
    try {
      const { location } = await prepareWorktree(target, { threadID: forkID, owner: forkID }, {
        signal,
        onPinned: pinned => { checkout = { ...pinned }; },
        onCreated: cow ? (repo, _, path) => share(text => notices.push(text), repo, [folder, path], signal,
          shared => { if (checkout) checkout.shared = shared; }) : undefined,
      });
      if (!location || !("worktree" in location)) return;
      // The fork is compared with, and its pull request goes to, the branch its source's would.
      const current = await repo.branch(folder);
      if (current) {
        const [ref, name, legacy] = await Promise.all(["t3-merge-base-ref", "t3-merge-base", "gh-merge-base"]
          .map(key => repo.config(`branch.${current}.${key}`, folder)));
        await recordBranchBase(repo, folder, branch, ref ?? name ?? legacy ?? localPrefix + current);
      }
      if (await hasUncommittedFiles(repo, folder)) {
        notices.push(t("This worktree does not have the original thread’s uncommitted changes.",
          "このワークツリーには、元のスレッドの未コミットの変更は入っていません。"));
      }
      signal.throwIfAborted();
      return { location, notices, discard };
    } catch (error) {
      await discard();
      throw error;
    }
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
          t.location = { newWorktree: {
            branch: saved.checkout.branch, base: t.location.worktree.base ?? saved.checkout.head, cow: saved.checkout.shared && true,
          } };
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
        env: workerEnvironment(runtime.env, state.store.root, config, launch.loginDirectory, launch.keychainService),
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
  return { git, github, tracking, tool, generateTitle, prepare, forkCheckout, worktree };
}
