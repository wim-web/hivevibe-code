import { join } from "node:path";
import type { DesktopCommands, Notifications } from "../bridge";
import { changes } from "../changes";
import { chatRequest } from "../chat/contract";
import { workspaceRequest } from "../commands";
import { isCodexCloud, locate, selected, workingDirectory, type Workspace } from "../domain";
import { createFileHost, type FileHostOptions } from "../files/host";
import { fileRequest } from "../files/contract";
import { gitRequest } from "../git/contract";
import { githubRequest } from "../github/contract";
import { createKeyHost } from "../keys/host";
import { appIdentity } from "../update/release";
import { previewScheme } from "../links/contract";
import { createLinkService, type ThreadReference } from "../links/service";
import { createProviderHost } from "../providers/host";
import type { CredentialVault } from "../providers/credentials";
import { providerRequest } from "../providers/contract";
import { RemoteAccess, type RemoteAccessOptions } from "../remote/RemoteAccess";
import { RemoteUpdates, updateBlocker, type UpdateOptions } from "../remote/updates";
import { startSecretFileSweep } from "../sessions";
import { createSettingsHost } from "../settings/host";
import { setLanguage } from "../i18n";
import { LinkedDelegationClient } from "../tasks/linked";
import { modelMenuFromProviders, TaskService } from "../tasks/service";
import { terminalRequest } from "../terminal/contract";
import { shellHasChildren } from "../terminal/activity";
import { TerminalService } from "../terminal/service";
import { createProjectService } from "../workspace/projects";
import type { WorkspaceStore } from "../workspace/store";
import { addFolder, createCommands, restoreSelection, type SystemActions } from "./projects";
import { remoteCommands } from "./remote";
import { repositories } from "./repositories";
import { type Runtime } from "./connect";
import { WorkspaceState, errorText, type WindowView } from "./state";
import { Turns } from "./turns";

export interface HostOptions extends Omit<SystemActions, "closeThread" | "stopChild" | "worktree"> {
  nodePath: string;
  clonePath: string;
  server: string;
  remoteEntry: string;
  updates?: UpdateOptions;
  language: string;
  release?: boolean;
  allowTailscale?: boolean;
  peerFactory?: RemoteAccessOptions["peerFactory"];
  setupCloudflare?: RemoteAccessOptions["setupCloudflare"];
  copy(text: string, reference?: ThreadReference): void | Promise<void>;
  confirmTerminalClose?: () => Promise<boolean>;
  env: NodeJS.ProcessEnv;
  vault?: CredentialVault;
  linkedVault?: CredentialVault;
  readClipboard(): Promise<string> | string;
  files: Omit<FileHostOptions, "workingDirectory">;
  resizeImage?: RemoteAccessOptions["resizeImage"];
  emit<K extends keyof Notifications>(channel: K, data: Notifications[K]): void;
  onSelection(): void;
  onThreadClosed(id: string): void;
}

export function createHost(store: WorkspaceStore, initial: Workspace, options: HostOptions) {
  const state = new WorkspaceState(store, initial);
  const { root } = store;
  const { env, nodePath, server, emit } = options;
  const { workspace, edit, snapshot } = state;
  const report = (error: unknown) => state.publish({ error: errorText(error) });
  const keys = createKeyHost({
    root, openFile: path => options.files.open?.(path),
    emit: event => emit("keys", event),
  });
  const settings = createSettingsHost({
    root, workspace, edit, isThreadBusy: state.busy,
    onChange(deviceSettings) {
      setLanguage(deviceSettings.language === "system" ? options.language : deviceSettings.language);
      state.publish({ deviceSettings });
    },
    async resetRemote() { await remote.invoke({ type: "setEnabled", enabled: false }); },
  });
  const device = settings.device();
  state.publish({ deviceSettings: device });
  setLanguage(device.language === "system" ? options.language : device.language);

  function refreshThread(threadID: string) {
    if (state.viewed().has(threadID) && !state.busy(threadID)) {
      void turns.connections.close(threadID).then(() => turns.open({ threadID })).catch(report);
    }
  }
  const providers = createProviderHost({
    root, env, nodePath, server, workspace, edit, vault: options.vault, openExternal: options.openExternal,
    isThreadBusy: state.busy, onModelChanged: refreshThread,
  });
  const runtime: Runtime = { nodePath, serverPath: server, clonePath: options.clonePath, env, providers };
  const turns = new Turns(state, runtime);
  const repos = repositories(state, turns, runtime);
  runtime.prepare = repos.prepare;
  runtime.forkCheckout = repos.forkCheckout;
  runtime.generateTitle = repos.generateTitle;

  const tasks = new TaskService({
    root, env, workspace, edit, snapshot, linkScheme: options.release ? "hvc" : previewScheme,
    async send(threadID, text, turn) {
      const result = await turns.send({ threadID }, { ...turn, text });
      if (result === "stopped") throw new Error("The turn stopped before it finished.");
    },
    stop: turns.stop, approve: turns.events.requestApproval,
    onRunResult: (id, kind) => remote.notify(id, kind),
    readHistory: id => turns.history(id),
    providerMenu: async () => modelMenuFromProviders(await providers.list()),
    validatePrompt: (model, text) => providers.validateDraft(model, text),
    linked: new LinkedDelegationClient(root, { vault: options.linkedVault }), onError: report,
  });
  runtime.handleTool = (request, signal, context, onWritten) => request.type === "pullRequestTool"
    ? repos.tool(request, signal, context.permission === "fullAccess")
    : tasks.handleTool(request, signal, context, onWritten);

  const updateChanged = () => remote.updateChanged();
  const updates = options.updates && new RemoteUpdates(options.updates, fresh => {
    // The sidebar samples terminal jobs once a second. Recheck the shells before actually closing.
    if (fresh && terminal.runningShells().some(({ pid }) => shellHasChildren(pid))) return "terminal";
    return updateBlocker(snapshot());
  }, updateChanged);
  const remote = new RemoteAccess({
    updates,
    root, nodePath, env, entry: options.remoteEntry, appName: appIdentity(!!options.release).name, snapshot,
    ...remoteCommands(state, turns, providers, env, {
      stopChild: id => tasks.stopChild(id), linkScheme: options.release ? "hvc" : previewScheme,
      github: (request, execution) => repos.github.handle(githubRequest.parse(request), execution),
    }),
    vault: options.vault, peerFactory: options.peerFactory, setupCloudflare: options.setupCloudflare,
    findTailscale: options.allowTailscale ? undefined : () => undefined,
    resizeImage: options.resizeImage,
    watchThread: id => turns.hydrate(id),
    readLinks: repos.tracking.options.readLinks,
    readSentImage: async request => {
      const payload = await turns.attachment({ threadID: request.threadID }, request.messageID, request.attachmentID);
      if (payload?.mimeType.startsWith("image/")) return Buffer.from(payload.data, "base64");
    },
    layout: () => ({
      grouped: settings.device().groupThreadsByProject,
      multiline: settings.device().sidebarFolderRowsMultiline,
    }),
  });
  turns.events.notify = (id, kind, remoteDeviceID) => remote.notify(id, kind, remoteDeviceID);
  // Each window reviews its own prompt link.
  const links = new Map<WindowView, ReturnType<typeof createLinkService>>();
  const promotedDrafts = new Map<string, string>();
  function openLinks(view: WindowView) {
    links.set(view, createLinkService({
      state, turns, env, scheme: options.release ? "hvc" : previewScheme, copy: options.copy, readClipboard: options.readClipboard,
      emit: event => state.in(view, () => emit("link", event)), promotedDrafts,
      canNavigate: () => turns.canNavigateLinks(), validateDraft: providers.validateDraft,
      resolveModel: (hint, current) => providers.resolveModel(hint, current),
    }));
  }
  openLinks(state.view());
  const currentLinks = () => links.get(state.view())!;
  const terminal = new TerminalService({
    resolve(id) {
      const { project, thread } = state.writable(id);
      if (isCodexCloud(thread)) throw new Error("Local terminals are unavailable on Codex Cloud.");
      if (thread.worktreeLaunch || thread.location && "newWorktree" in thread.location) {
        throw new Error("Wait for the checkout to be ready before opening a terminal.");
      }
      return { cwd: workingDirectory(project, thread), env: { ...env, T3CODE_THREAD_ID: id } };
    },
    emit(event) {
      if (event.kind === "activity") state.publish({ terminalJobs: terminal.runningJobsByThread() });
      emit("terminal", event);
    },
    report: (id, text) => turns.enqueue(id, text, [], { isTerminalReport: true }),
  });
  const files = createFileHost({
    ...options.files,
    workingDirectory(id) {
      const { project, thread } = locate(workspace(), id);
      if (isCodexCloud(thread)) throw new Error("Local files are unavailable on Codex Cloud.");
      if (project.detached || thread.archived) throw new Error("This checkout is no longer open.");
      return workingDirectory(project, thread);
    },
  });
  const commands = createCommands(state, turns, {
    ...options,
    worktree: repos.worktree,
    async closeThread(id) {
      terminal.closeThread(id);
      options.onThreadClosed(id);
      await turns.connections.close(id);
      const { thread } = locate(workspace(), id);
      await Promise.all(thread.sideChats?.map(side => turns.connections.close(side.id)) ?? []);
    },
    async stopChild(id) {
      const native = locate(workspace(), id).thread.providerSubagent;
      if (native?.nativeID) {
        const stopped = turns.events.children.stop(id,
          (parentID, nativeID) => turns.connections.get(parentID)?.stopSubagent(nativeID) ?? false);
        if (!stopped) throw new Error("The parent agent cannot stop this subagent.");
      } else if (!await tasks.stopChild(id)) turns.stop(id);
    },
  });
  const projects = createProjectService({
    store, env, workspace, edit, chooseFolder: options.chooseFolder,
    async addProject(path) { addFolder(state, path, !!selected(workspace()).thread?.isDraft); },
  });

  const api: Omit<DesktopCommands, "load" | "browser"> = {
    async workspace(value) {
      const request = workspaceRequest.parse(value);
      if (request.action === "link") {
        const copied = await currentLinks().dispatch({ action: "copyThread", threadID: request.threadID });
        if (copied.type === "copied") return { type: "link", text: copied.text };
        throw new Error("Could not copy the thread link.");
      }
      return commands(request);
    },
    project: projects.invoke, link: request => currentLinks().dispatch(request),
    chat: async raw => {
      const request = chatRequest.parse(raw);
      if (request.action === "stop" && !request.sideChatID && await tasks.stopChild(request.threadID)) return;
      await turns.chat(request);
      if (request.action === "draft") return { draftRevision: snapshot().revision };
    },
    async terminal(request) { return terminal.handle(terminalRequest.parse(request)); },
    async git(value) {
      const request = gitRequest.parse(value);
      if (isCodexCloud(locate(workspace(), request.threadID).thread)) throw new Error("Local Git operations are unavailable on Codex Cloud.");
      const changesCheckout = ["switchBranch", "createBranch", "setWorkspace"].includes(request.action);
      if (changesCheckout && settings.device().confirmTerminalClose &&
        terminal.runningShells().some(shell => shell.threadID === request.threadID) &&
        !await options.confirmTerminalClose?.()) throw new Error("The checkout was not changed.");
      const result = await repos.git(request);
      if (changesCheckout) {
        terminal.closeThread(request.threadID);
        repos.tracking.checkoutChanged(request.threadID);
        refreshThread(request.threadID);
      }
      return result;
    },
    github: request => repos.github.handle(githubRequest.parse(request)),
    files: async value => {
      const request = fileRequest.parse(value);
      if (request.action === "save") state.writable(request.threadID);
      return files(request);
    },
    provider: async raw => {
      const request = providerRequest.parse(raw);
      if (request.type === "codexDestination" && request.destination === "cloud" &&
          terminal.runningShells().some(shell => shell.threadID === request.threadID)) {
        return { type: "error", error: "Close this thread’s local terminals before switching to Codex Cloud." };
      }
      const result = await providers.invoke(request);
      if (result.type === "providerLimits") remote.changed();
      if (result.type !== "error" && ["loginAnswer", "saveKey", "saveServerPassword"].includes(request.type)) {
        for (const id of state.viewed()) refreshThread(id);
      }
      return result;
    },
    settings: settings.invoke, keys: keys.invoke,
    tasks: request => tasks.invoke(request), remote: request => remote.invoke(request),
  };

  let stopped = false;
  let delivered = snapshot();
  let scheduled: NodeJS.Timeout | undefined;
  let viewed: ReadonlySet<string> = new Set();
  const notify = () => {
    scheduled = undefined;
    if (stopped) return;
    turns.releaseInactive(viewed);
    const next = snapshot();
    if (next !== delivered) {
      const patch = changes(delivered, next);
      delivered = next;
      emit("changes", patch);
      remote.changed();
    }
  };

  function focus() {
    const previous = viewed;
    viewed = state.viewed();
    options.onSelection();
    for (const id of viewed) if (!previous.has(id)) void turns.open({ threadID: id }).catch(report);
  }
  const unsubscribe = state.subscribe(() => {
    if (stopped) return;
    scheduled ??= setTimeout(notify, 16);
    focus();
  });
  let sweep: (() => void) | undefined;
  return {
    state, api, terminal, settings, keys, turns, updates, updateChanged,
    receiveLink: (url: string) => currentLinks().receive(url),
    openWindow() {
      const view = state.openView();
      openLinks(view);
      return view;
    },
    closeWindow(view: WindowView) {
      turns.releaseEditors(view);
      state.closeView(view);
      links.get(view)?.dispose();
      links.delete(view);
    },
    start() {
      try { store.clearAbandonedAttachments(); } catch (error) { report(error); }
      sweep = startSecretFileSweep(join(root, "secrets"));
      if (!viewed.size) {
        try { restoreSelection(state); }
        catch (error) { report(error); }
      }
      focus();
      repos.tracking.start(repos.github);
      tasks.start();
      remote.start();
      void providers.refresh().catch(report);
    },
    async dispose() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      clearTimeout(scheduled);
      sweep?.();
      repos.tracking.dispose();
      tasks.dispose();
      projects.close();
      for (const service of links.values()) service.dispose();
      terminal.dispose();
      providers.close();
      await Promise.allSettled([remote.terminate(), turns.close()]);
      store.close();
    },
  };
}

export type DesktopHost = ReturnType<typeof createHost>;
