import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { AccountLimits, ModelChange, ModelChoice, ModelPicker, Outcome, PermissionChange, PermissionPicker,
  PickerOption, PickerProvider, PickerSpeed, RemoteArrangement, Suggestion, SuggestionTrigger, WorkspaceChoice, WorkspacePicker } from "../../../Remote/src/shared/protocol";
import { forkPlaces } from "../chat/forkPlaces";
import { foundItems, githubItems, slashItems, threadItems } from "../chat/suggestionItems";
import { account, effectiveModel, isCodexCloud, now, workingDirectory, type Conversation, type ModelSettings, type Project, type Snapshot,
  newThreadEnvironment, type ThreadState, type Workspace } from "../domain";
import { WorkspaceDisk } from "../files/disk";
import { searchPaths } from "../files/search";
import type { GithubInvoke, GithubScope } from "../github/contract";
import { findGithubItems } from "../github/find";
import { GitRepository } from "../git/repository";
import { t } from "../i18n";
import type { LinkScheme } from "../links/contract";
import { thinkingLevel, type ModelOption, type ProviderEntry, type ProviderLimit, type ProviderList, type ProviderRequest } from "../providers/contract";
import type { createProviderHost } from "../providers/host";
import { accountName, basePermission, offeredPermissions, orderedModels, permissionLabel, permissions, permissionSummary,
  providerName } from "../providers/model";
import type { RemoteAction } from "./contract";
import type { FeedOptions } from "./RemoteThreadFeed";
import { effortTitle, modelChip, permissionChip, providerLogo } from "./presentation";
import { createThreadGroup, findThreadGroup, moveToGroup, separateThread, ungroupThreads } from "../workspace/thread-tree";
import { applyRowAction, canSnooze, remoteThread, snoozeThread, threadSnoozePresets } from "./threadRows";

type ChatAction = Extract<RemoteAction, { type: "send" | "interruptQueued" | "create" | "stop" | "queue" | "approval" | "question" | "fork" | "github" }>;
export type RemoteWorkspaceAction = Exclude<RemoteAction, ChatAction>;
type ScopedModelChoice = Omit<Extract<ProviderRequest, { type: "chooseModel" }>, "type" | "target">;
type RemoteProviderHost = Pick<ReturnType<typeof createProviderHost>, "invoke" | "list" | "cachedList" | "cachedLimits" | "resolveModel">;

export interface RemoteActionsOptions {
  snapshot: () => Snapshot;
  updateWorkspace: (update: (workspace: Workspace) => void) => void | Promise<void>;
  provider: RemoteProviderHost;
  env?: NodeJS.ProcessEnv;
  isBusy?: (threadID: string) => boolean;
  limitProviders?: () => string[] | undefined;
  /** The scheme of the links this build writes for a thread. */
  linkScheme?: LinkScheme;
  /** Asks the GitHub service, as the window does. */
  github?: GithubInvoke;
  clock?: () => number;
}

const gone = () => new Error(t("This thread is no longer available.", "このスレッドは利用できなくなりました。"));
const unavailableModel = () => new Error(t("This model does not offer that choice.", "このモデルはその選択肢に対応していません。"));
const waitForOperation = () => t("Wait for the active operation to finish.", "実行中の操作が終わるまでお待ちください。");
const cannotSnooze = () => new Error(t("This thread can no longer be snoozed at that time.", "このスレッドは指定の時刻までスヌーズできなくなりました。"));

/** The thread whose worktree "Previous worktree" starts a new thread in: the project's latest one outside its own checkout. */
function previousWorktreeThread(project: Project): Conversation | undefined {
  return project.conversations.filter((thread) => !thread.archived && !thread.isDraft && thread.location
    && "worktree" in thread.location && thread.location.worktree.path !== project.path)
    .sort((a, b) => (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity))[0];
}

function draftProject(workspace: Workspace, projectID: string | null): Project | undefined {
  if (projectID === null) return;
  const project = workspace.projects.find((project) =>
    project.id === projectID && project.kind !== "scratch" && !project.detached);
  if (!project) throw new Error(t("This project is no longer available.", "このプロジェクトは利用できなくなりました。"));
  return project;
}

/** Where a thread about to start in the project would look for files: its checkout, or the worktree of its latest thread in one. */
function draftDirectory(project: Project, choice?: WorkspaceChoice): string {
  const previous = choice === "previous" ? previousWorktreeThread(project)?.location : undefined;
  return previous && "worktree" in previous ? previous.worktree.path : project.path;
}

/** The files and folders matching what was typed, as the composer's own search finds them. None where the folder cannot be read. */
async function findFiles(directory: string, query: string) {
  let disk: WorkspaceDisk | undefined;
  try {
    disk = new WorkspaceDisk(directory);
    const { entries } = await searchPaths(disk, { query });
    return entries.flatMap(({ path, name, kind }) => kind === "link" ? [] : [{ path, name, kind }]);
  } catch {
    return [];
  } finally {
    disk?.close();
  }
}

function accountProvider(list: ProviderList, id: string, current: ModelSettings): string {
  const entry = list.entries.find((entry) => entry.profiles.some((profile) => account(profile) === id));
  if (entry) return entry.id;
  if (account(current) === id) return current.provider;
  throw unavailableModel();
}

function modelChoice(settings: ModelSettings): ModelChoice {
  return { account: account(settings), model: settings.model, level: settings.thinkingLevel, options: settings.options };
}

function providerSetup(entry: ProviderEntry): string | undefined {
  if (!entry.enabled) return t("This provider is disabled.", "このプロバイダーは無効です。");
  if (entry.status === "error") return entry.error ?? t("Set up this provider in Settings.", "設定でこのプロバイダーをセットアップしてください。");
  if (entry.kind !== "customEndpoint" && !entry.signedIn) {
    if (entry.kind === "apiKey") return t("Save an API key for this provider in Settings.", "設定でこのプロバイダーの API キーを保存してください。");
    return entry.error ?? t("Sign in to this account in Settings › Providers.", "設定の「プロバイダー」でこのアカウントにサインインしてください。");
  }
}

function pickerProviders(list: ProviderList, current: ModelSettings, favorites = [] as NonNullable<Workspace["favoriteModels"]>): PickerProvider[] {
  const chosen = account(current);
  const entries = [...list.entries].sort((a, b) => Number(Boolean(b.family)) - Number(Boolean(a.family)));
  const providers = entries.flatMap((entry) => {
    const setup = providerSetup(entry);
    return entry.profiles.flatMap((profile): PickerProvider[] => {
      const id = account(profile);
      const selected = id === chosen;
      if (!entry.enabled && !selected) return [];
      const logo = providerLogo(entry.id);
      const title = accountName(entry);
      const options = orderedModels({ ...entry, profiles: [profile] }, favorites)
        .filter((model) => (!setup && !entry.preferences.hiddenModels?.includes(model.id)) || (selected && model.id === current.model));
      if (selected && !options.some((model) => model.id === current.model)) {
        options.push(entry.models.find((model) => model.id === current.model) ?? { id: current.model, name: current.model });
      }
      return [{
        id, title, logo, initial: logo ? undefined : Array.from(title)[0]?.toUpperCase(),
        family: entry.family === "codex" || entry.family === "claude" ? entry.family : undefined,
        familyTitle: entry.family === "codex" || entry.family === "claude" ? providerName(entry.family) : undefined,
        agent: entry.family ? true : undefined, setup,
        models: options.map((option) => ({
          id: option.id, name: option.name, unavailable: setup,
          favorite: favorites.some((star) => star.account === id && star.model === option.id) || undefined,
        })),
      }];
    });
  });
  if (!providers.some((provider) => provider.id === chosen)) {
    const title = providerName(current.provider);
    const logo = providerLogo(current.provider);
    providers.push({ id: chosen, title, logo, initial: logo ? undefined : title[0],
      models: [{ id: current.model, name: current.model }] });
  }
  return providers;
}

const valueLabel = (name: string) => name === "Standard" ? t("Standard", "標準") : name === "Fast" ? t("Fast", "高速")
  : name === "Ultrafast" ? t("Ultrafast", "超高速") : name;

function pickerOption(descriptor: ModelOption, settings: ModelSettings): PickerOption {
  const candidate = settings.options?.[descriptor.id];
  const choices = descriptor.type === "select" ? descriptor.options.map(({ id, label, description }) => ({
    id, label: valueLabel(label), detail: description, isDefault: id === descriptor.currentValue || undefined,
  })) : undefined;
  const value = descriptor.type === "boolean"
    ? (typeof candidate === "boolean" ? candidate : descriptor.currentValue ?? false)
    : choices?.some((choice) => choice.id === candidate) && typeof candidate === "string" ? candidate : descriptor.currentValue;
  const label = descriptor.id === "serviceTier" ? t("Speed", "速度")
    : descriptor.id === "thinking" ? t("Thinking", "思考")
    : descriptor.id === "contextWindow" ? t("Context window", "コンテキストウィンドウ")
    : descriptor.label;
  return {
    id: descriptor.id, label, detail: descriptor.description, value, choices,
    valueLabel: typeof value === "boolean" ? value ? t("On", "オン") : t("Off", "オフ")
      : choices?.find((choice) => choice.id === value)?.label ?? value ?? "",
  };
}

function pickerSpeed(option?: PickerOption): PickerSpeed | undefined {
  if (!option) return;
  const tiers: PickerSpeed["tiers"] = option.id === "fastMode"
    ? [{ id: "standard", label: "Standard", value: false }, { id: "fast", label: "Fast", value: true, mark: "fast" }]
    : (option.choices ?? []).map(({ id, label, detail }) => ({
      id, label, detail, value: id,
      mark: label === valueLabel("Fast") ? "fast" : label === valueLabel("Ultrafast") ? "ultrafast" : undefined,
    }));
  const selected = tiers.find((tier) => tier.value === option.value) ?? tiers[0];
  if (tiers.length > 1 && selected) return { tiers, option: option.id, selected: selected.id };
}

function modelDetails(list: ProviderList | undefined, current: ModelSettings) {
  const descriptor = list?.entries.find((entry) => entry.id === current.provider)?.models.find((item) => item.id === current.model);
  const name = descriptor?.name ?? current.model;
  const chip = modelChip(current, name);
  const levels = [...new Set(descriptor?.efforts ?? descriptor?.levels ?? [])]
    .filter((level) => thinkingLevel.safeParse(level).success);
  const defaultLevel = descriptor?.defaultEffort && levels.includes(descriptor.defaultEffort)
    ? descriptor.defaultEffort : levels.includes("medium") ? "medium" : levels[0];
  const selected = current.thinkingLevel && levels.includes(current.thinkingLevel) ? current.thinkingLevel : defaultLevel;
  const effort = levels.length > 1 && selected && defaultLevel ? {
    levels: levels.map((id) => ({ id, label: effortTitle(id) })), selected, defaultLevel,
  } : undefined;
  const options = descriptor?.options?.map((option) => pickerOption(option, current)) ?? [];
  const speedOption = options.find((option) => option.id === "serviceTier" && option.choices)
    ?? options.find((option) => option.id === "fastMode" && typeof option.value === "boolean");
  const speed = pickerSpeed(speedOption);
  const ultracode = options.find((option) => option.id === "ultracode" && typeof option.value === "boolean");
  const thinking = !effort ? options.find((option) => option.id === "thinking" && typeof option.value === "boolean") : undefined;
  if (descriptor) {
    chip.effort = effort ? effortTitle(effort.selected) : thinking ? `${thinking.label} ${thinking.valueLabel}` : undefined;
    chip.speed = speed?.tiers.find((tier) => tier.id === speed.selected)?.mark;
    chip.ultracode = ultracode?.value === true || undefined;
    chip.context = options.find((option) => option.id === "contextWindow")?.valueLabel || undefined;
  }
  return { name, chip, effort, thinking, speed, ultracode,
    options: options.filter((option) => option !== speedOption && option !== ultracode && option !== thinking) };
}

function modelPicker(list: ProviderList, workspace: Workspace, current: ModelSettings, disabled?: string): ModelPicker {
  return {
    providers: pickerProviders(list, current, workspace.favoriteModels), choice: modelChoice(current),
    ...modelDetails(list, current), disabled,
  };
}

function limitsFailure(error: ProviderLimit["error"]): string | undefined {
  switch (error) {
    case "signed_out": return t("Sign in to see limits.", "利用上限を表示するにはサインインしてください。");
    case "sign_in_again": return t("Sign in again to see limits.", "利用上限を表示するには再度サインインしてください。");
    case "rate_limited": return t("Limits could not be read yet. Try again later.", "利用上限を読み込めませんでした。後でもう一度お試しください。");
    case "unavailable": return t("Limits are unavailable.", "利用上限を表示できません。");
  }
}

export function accountLimits(limits: ProviderLimit[], selected?: string[]): AccountLimits[] {
  return limits.filter(({ provider }) => !selected || selected.includes(provider)).map((reading) => {
    const logo = providerLogo(reading.provider);
    const general = reading.windows.filter(({ model }) => !model);
    const outer = general.find(({ kind }) => kind === "session")?.id;
    const inner = general.find(({ kind }) => kind === "weekly")?.id ?? general.find(({ kind }) => kind === "monthly")?.id
      ?? general.find(({ id }) => id !== outer)?.id;
    return {
      id: reading.provider, title: reading.plan ? `${reading.name} · ${reading.plan}` : reading.name,
      logo, color: logo === "claude" ? "#d97757" : undefined, failure: limitsFailure(reading.error), outer, inner,
      windows: reading.windows.map(({ id, kind, model, resetsAt, usedPercent }) => {
        const label = id === "premium" ? t("Premium requests", "プレミアムリクエスト") : id === "chat" ? t("Chat", "チャット")
          : kind === "session" ? t("5h", "5時間") : kind === "weekly" ? t("Week", "週")
          : kind === "monthly" ? t("Month", "月") : t("Other", "その他");
        const reset = resetsAt ? Date.parse(resetsAt) : NaN;
        return { id, label: model ? `${label} · ${model}` : label, resetsAt: Number.isFinite(reset) ? reset : undefined,
          remaining: Math.round(100 - usedPercent) };
      }),
    };
  });
}

function arrange(workspace: Workspace, request: RemoteArrangement) {
  if (request.op === "renameGroup") {
    findThreadGroup(workspace, request.groupID).name = request.name;
    return;
  }
  if (request.op === "ungroup") return ungroupThreads(workspace, request.groupID);
  const scope = remoteThread(workspace, request.threadID);
  if (!scope) throw gone();
  const { project, thread } = scope;
  if (request.op === "createGroup") createThreadGroup(workspace, project, thread, request.name);
  else if (request.op === "moveToGroup") moveToGroup(workspace, project, thread, request.groupID ?? undefined);
  else separateThread(workspace, project, thread, request.op === "separate");
}

export class RemoteActions {
  readonly feedOptions: Pick<FeedOptions, "model" | "limits">;

  constructor(private readonly options: RemoteActionsOptions) {
    this.feedOptions = {
      model: (settings) => modelDetails(this.options.provider.cachedList(), settings).chip,
      limits: () => accountLimits(this.options.provider.cachedLimits(), this.options.limitProviders?.()),
    };
  }

  async resolveModel(projectID: string | null, choice?: ModelChoice): Promise<ModelSettings> {
    const { workspace } = this.options.snapshot();
    const base = effectiveModel(workspace, draftProject(workspace, projectID));
    if (!choice) return base;
    return this.resolveChoice(await this.options.provider.list(), base, choice);
  }

  async workspacePicker(projectID: string): Promise<WorkspacePicker> {
    const { workspace } = this.options.snapshot();
    const project = draftProject(workspace, projectID);
    if (!project) throw new Error("This project is no longer available.");
    const local = { id: "local", label: t("Current checkout", "現在のチェックアウト") } as const;
    const path = project.path;
    if (!isAbsolute(path) || !(await stat(path).catch(() => undefined))?.isDirectory()) {
      return { choices: [local], selected: "local" };
    }
    const repo = new GitRepository({ cwd: path, projectPath: path, projectID, worktreesRoot: path, env: this.options.env });
    const root = await repo.root();
    if (!root) return { choices: [local], selected: "local" };
    const choices: WorkspacePicker["choices"] = [local, { id: "worktree", label: t("New worktree", "新しいワークツリー") },
      { id: "cow", label: t("New worktree (CoW)", "新しいワークツリー（CoW）") }];
    const previous = previousWorktreeThread(project);
    if (previous?.location && "worktree" in previous.location) {
      const previousPath = await realpath(previous.location.worktree.path).catch(() => undefined);
      const checkout = previousPath && (await repo.checkouts(root)).find((item) =>
        item.path === previousPath && !item.unavailable && !item.lockReason?.startsWith("hvc preparing "));
      if (checkout) choices.push({ id: "previous", label: t("Previous worktree", "前のワークツリー"),
        detail: checkout.branch ? checkout.branch.replace(/^refs\/heads\//, "") : basename(checkout.path) });
    }
    const latest = this.options.snapshot().workspace;
    const active = draftProject(latest, projectID);
    if (active?.path !== path) throw new Error("This project is no longer available.");
    return { choices, selected: newThreadEnvironment(latest, active) };
  }

  private async forkWorkspace(threadID: string): Promise<WorkspacePicker> {
    const entry = remoteThread(this.options.snapshot().workspace, threadID);
    if (!entry) throw gone();
    const places = forkPlaces();
    const picker = entry.project.kind || isCodexCloud(entry.thread) ? undefined : await this.workspacePicker(entry.project.id);
    return { choices: places.filter(({ id }) => id === "local" || picker?.choices.some((choice) => choice.id === id)),
      selected: picker?.selected ?? "local" };
  }

  async perform(request: RemoteWorkspaceAction): Promise<Outcome> {
    try {
      switch (request.type) {
        case "model": return { ok: true, picker: await this.threadModel(request.threadID, request.change) };
        case "draftModel": return { ok: true, picker: await this.draftModel(request.projectID, request.choice, request.change) };
        case "draftWorkspace": return { ok: true, workspace: await this.workspacePicker(request.projectID) };
        case "forkWorkspace": return { ok: true, workspace: await this.forkWorkspace(request.threadID) };
        case "permission": return { ok: true, permission: await this.threadPermission(request.threadID, request.change) };
        case "draftPermission": return { ok: true, permission: await this.draftPermission(request.projectID, request.choice, request.change) };
        case "refreshLimits":
          await this.invokeProvider({ type: "providerLimits", refresh: true });
          return { ok: true };
        case "row": {
          if (request.action !== "wake" && request.action !== "dismissWoke" && this.options.isBusy?.(request.threadID)) {
            throw new Error(waitForOperation());
          }
          await this.options.updateWorkspace((workspace) => applyRowAction(workspace, request.threadID, request.action, this.clock()));
          return { ok: true };
        }
        case "arrange":
          await this.options.updateWorkspace((workspace) => arrange(workspace, request.request));
          return { ok: true };
        case "snoozeOptions": {
          const snapshot = this.options.snapshot();
          const clock = this.clock();
          if (!canSnooze(snapshot, request.threadID, clock)) throw cannotSnooze();
          return { ok: true, snoozes: threadSnoozePresets(snapshot.workspace, clock).map(({ id, label, detail }) => ({ id, label, detail })) };
        }
        case "snooze": {
          await this.options.updateWorkspace((workspace) => {
            const clock = this.clock();
            const preset = threadSnoozePresets(workspace, clock).find(({ id }) => id === request.preset);
            if (!preset) throw new Error(t("That snooze time has passed. Choose another time.", "そのスヌーズ時刻は過ぎました。別の時刻を選択してください。"));
            snoozeThread({ ...this.options.snapshot(), workspace }, request.threadID, preset.deadline, clock);
          });
          return { ok: true };
        }
        case "suggestions": {
          const { workspace, threads } = this.options.snapshot();
          const scope = remoteThread(workspace, request.threadID);
          if (!scope) throw gone();
          return { ok: true, suggestions: await this.suggestions(request.trigger, {
            thread: scope.thread, directory: isCodexCloud(scope.thread) ? undefined : workingDirectory(scope.project, scope.thread),
            github: { threadId: scope.thread.id },
            commands: () => threads[scope.thread.id]?.commands,
          }) };
        }
        case "draftSuggestions": {
          const project = draftProject(this.options.snapshot().workspace, request.projectID);
          return { ok: true, suggestions: await this.suggestions(request.trigger, {
            directory: project && draftDirectory(project, request.workspace), github: project && { projectId: project.id },
            commands: async () => project && this.draftCommands(project, await this.resolveModel(request.projectID, request.model)),
          }) };
        }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private clock(): number { return this.options.clock?.() ?? now(); }

  /**
   * What the Mac composer's menu lists for what is being typed. `@` looks in the checkout in `directory` and then at
   * other threads, `#` at the pull requests and issues linked to the thread and then at GitHub, `/` and `$` at the commands the
   * thread's session listed. A device has no side chat and cannot start a fresh session, so it is offered neither.
   */
  private async suggestions(trigger: SuggestionTrigger, scope: {
    thread?: Conversation; directory?: string; github?: GithubScope;
    commands: () => ThreadState["commands"] | Promise<ThreadState["commands"]>;
  }): Promise<Suggestion[]> {
    const { query } = trigger;
    if (trigger.kind === "path") {
      const { workspace, threadLinkScope } = this.options.snapshot();
      return [
        ...foundItems(scope.directory ? await findFiles(scope.directory, query) : []),
        ...threadItems(workspace, scope.thread?.id, query, threadLinkScope, this.options.linkScheme),
      ];
    }
    if (trigger.kind === "pull-request") {
      const { github } = this.options;
      const linked = githubItems(scope.thread, query, []);
      if (!github || !scope.github) return linked;
      try {
        return githubItems(scope.thread, query, foundItems(await findGithubItems(github, scope.github, query)));
      } catch (error) {
        // As in the window: a search that failed still leaves the linked items to choose from.
        if (linked.length) return linked;
        throw error;
      }
    }
    return slashItems(trigger, await scope.commands(), trigger.atStart, true, false, false);
  }

  /**
   * A thread about to start has no session yet to list its commands. The same provider lists the same ones for
   * the same project, so it is offered those of the project's latest thread on that provider whose session is open.
   */
  private draftCommands(project: Project, model: ModelSettings): ThreadState["commands"] {
    const { workspace, threads } = this.options.snapshot();
    return project.conversations
      .filter((thread) => threads[thread.id]?.commands && effectiveModel(workspace, project, thread).provider === model.provider)
      .sort((a, b) => (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity))
      .map((thread) => threads[thread.id]?.commands)[0];
  }

  private async invokeProvider(request: ProviderRequest) {
    const result = await this.options.provider.invoke(request);
    if (result.type === "error") throw new Error(result.error);
  }

  private async resolveChoice(list: ProviderList, current: ModelSettings, choice: ModelChoice): Promise<ModelSettings> {
    const parsed = choice.level === undefined ? undefined : thinkingLevel.safeParse(choice.level);
    if (parsed && !parsed.success) throw unavailableModel();
    const previous = modelChoice(current);
    if (previous.account === choice.account && previous.model === choice.model && previous.level === choice.level
      && JSON.stringify(previous.options ?? {}) === JSON.stringify(choice.options ?? {})) return current;
    return this.options.provider.resolveModel({ provider: accountProvider(list, choice.account, current),
      model: choice.model, account: choice.account, thinkingLevel: parsed?.data ?? null, options: choice.options }, current);
  }

  private changedModel(list: ProviderList, current: ModelSettings, change: Exclude<ModelChange, { kind: "favorite" }>): ScopedModelChoice {
    switch (change.kind) {
      case "model":
        return { account: change.account, provider: accountProvider(list, change.account, current), model: change.model };
      case "level": {
        const parsed = thinkingLevel.safeParse(change.level);
        if (!parsed.success || current.provider === "local") throw unavailableModel();
        return { provider: current.provider, model: current.model, account: account(current), thinkingLevel: parsed.data };
      }
      case "option":
        return { provider: current.provider, model: current.model, account: account(current), options: { [change.id]: change.value } };
    }
  }

  private async favorite(list: ProviderList, current: ModelSettings, change: Extract<ModelChange, { kind: "favorite" }>) {
    const provider = accountProvider(list, change.account, current);
    await this.invokeProvider({ type: "favoriteModel", provider, account: change.account, model: change.model });
  }

  private threadModelScope(threadID: string) {
    const snapshot = this.options.snapshot();
    const scope = remoteThread(snapshot.workspace, threadID);
    if (!scope) throw gone();
    const { project, thread } = scope;
    if (thread.providerSubagent) throw new Error(t("Runs on its own", "独立して実行されます"));
    const phase = snapshot.threads[thread.id]?.phase;
    const disabled = isCodexCloud(thread) || thread.importedPiSessionID || thread.worktreeLaunch || thread.composerSubmission
      || phase === "starting" || phase === "stopping";
    return { ...scope, workspace: snapshot.workspace, current: effectiveModel(snapshot.workspace, project, thread),
      disabled: disabled ? t("Model picker is disabled", "モデルを選択できません") : undefined };
  }

  private async threadModel(threadID: string, change?: ModelChange): Promise<ModelPicker> {
    const list = await this.options.provider.list();
    const scope = this.threadModelScope(threadID);
    if (change) {
      if (scope.disabled) throw new Error(scope.disabled);
      if (change.kind === "favorite") await this.favorite(list, scope.current, change);
      else if (change.kind !== "model" || change.account !== account(scope.current) || change.model !== scope.current.model) {
        const choice = this.changedModel(list, scope.current, change);
        await this.invokeProvider({ type: "chooseModel", target: { scope: "thread", threadID }, ...choice });
      }
    }
    const current = this.threadModelScope(threadID);
    return modelPicker(list, current.workspace, current.current, current.disabled);
  }

  private async draftModel(projectID: string | null, choice?: ModelChoice, change?: ModelChange): Promise<ModelPicker> {
    const list = await this.options.provider.list();
    const { workspace } = this.options.snapshot();
    const base = effectiveModel(workspace, draftProject(workspace, projectID));
    let current = choice ? await this.resolveChoice(list, base, choice) : base;
    if (change?.kind === "favorite") await this.favorite(list, current, change);
    else if (change) current = await this.options.provider.resolveModel(this.changedModel(list, current, change), current);
    const latest = this.options.snapshot().workspace;
    draftProject(latest, projectID);
    return modelPicker(list, latest, current);
  }

  private permissionPicker(workspace: Workspace, model: ModelSettings, project?: Project, thread?: Conversation): PermissionPicker {
    const chip = permissionChip(workspace, project, thread, model);
    if (!chip) throw unavailableModel();
    const provider = this.options.provider.cachedList()?.entries.find(({ id }) => id === model.provider);
    const title = provider ? accountName(provider) : providerName(model.provider);
    const preferences = workspace.providers?.[model.provider];
    const base = basePermission(model.provider, preferences);
    const fromProject = project?.kind !== "scratch" ? project?.toolPermissions?.[model.provider] : undefined;
    const offered = offeredPermissions(model.provider);
    const scope = thread?.delegatedPermission || thread?.automationRun?.context ? "thread"
      : project && project.kind !== "scratch" ? "project" : "provider";
    const policy = fromProject ?? base;
    const bound = thread?.delegatedPermission ? offered.filter((mode) =>
      permissions.indexOf(mode) <= permissions.indexOf(policy)) : offered;
    const modes = (thread?.automationRun?.context ? [chip.mode] : bound).map((id) =>
      ({ id, title: permissionLabel(id), summary: permissionSummary(id) }));
    const phase = thread && this.options.snapshot().threads[thread.id]?.phase;
    const busy = phase === "starting" || phase === "running" || phase === "stopping" || (thread && this.options.isBusy?.(thread.id));
    const disabled = thread?.automationRun?.context ? t("A scheduled task sets this thread’s permissions.", "このスレッドの権限はスケジュール済みタスクが設定します。")
      : thread?.delegatedPermission && busy ? waitForOperation() : undefined;
    return { chip, scope, provider: title, modes, disabled, project: scope === "project" ? project?.title : undefined,
      base: scope === "project" ? permissionLabel(base) : undefined,
      selected: scope === "thread" ? chip.mode : scope === "provider" ? base : fromProject && offered.includes(fromProject) ? fromProject : fromProject ? "supervised" : undefined };
  }

  private async applyPermission(model: ModelSettings, picker: PermissionPicker, change: PermissionChange, project?: Project,
    thread?: Conversation) {
    if (picker.disabled) throw new Error(picker.disabled);
    const { mode } = change;
    if (mode ? !picker.modes.some(({ id }) => mode === id) : picker.scope !== "project") {
      throw new Error(t("The requested provider does not offer that runtime mode.", "このプロバイダーは指定の実行モードに対応していません。"));
    }
    if (picker.scope === "thread" && thread && mode) {
      await this.invokeProvider({ type: "delegatedPermission", threadID: thread.id, permission: mode });
    } else if (picker.scope === "project" && project) {
      await this.invokeProvider({ type: "projectPermission", projectID: project.id, provider: model.provider, permission: mode });
    } else if (picker.scope === "provider" && mode) {
      await this.invokeProvider({ type: "providerPreferences", provider: model.provider, patch: { toolPermission: mode } });
    }
  }

  private async threadPermission(threadID: string, change?: PermissionChange): Promise<PermissionPicker> {
    const { workspace, project, thread, current } = this.threadModelScope(threadID);
    const picker = this.permissionPicker(workspace, current, project, thread);
    if (!change) return picker;
    await this.applyPermission(current, picker, change, project, thread);
    const latest = this.threadModelScope(threadID);
    return this.permissionPicker(latest.workspace, latest.current, latest.project, latest.thread);
  }

  private async draftPermission(projectID: string | null, choice?: ModelChoice, change?: PermissionChange): Promise<PermissionPicker> {
    const model = await this.resolveModel(projectID, choice);
    const { workspace } = this.options.snapshot();
    const project = draftProject(workspace, projectID);
    const picker = this.permissionPicker(workspace, model, project);
    if (!change) return picker;
    await this.applyPermission(model, picker, change, project);
    const latest = this.options.snapshot().workspace;
    return this.permissionPicker(latest, model, draftProject(latest, projectID));
  }
}
