import { credentialSecret } from "../sessions/transport";
import { t } from "../i18n";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { account, cloudSettings, effectiveModel, locate, permission, type ComposerAttachment, type ModelSettings,
  type Project, type ProviderPreferences, type Workspace } from "../domain";
import { providerRequest, providerID, thinkingLevel, type ModelScope, type ProviderPreferencePatch,
  type ProviderRequest, type ProviderResponse } from "./contract";
import { canonicalPath, expandHome, keyringVault, piLoginDirectory, serverPasswordAccount,
  type CredentialVault } from "./credentials";
import { agentProviders, agentRuntime, createDiscovery, defaultProviders, piProviders } from "./discovery";
import { piLaunchArguments } from "./launchArguments";
import { providerLogin, validateKey } from "./login";
import { agentFamily, authKind, canChooseCodexDestination, enabled, enabledByDefault, localModel, modelSettings, namedAccount,
  normalizeLocalEndpoint, offeredChoices, offeredPermissions, orderedModels, permissions, providerModelRows } from "./model";
import { serverTransport } from "./server";
import { writePiKeyShare } from "./piKeySharing";
import { retainThreadModels } from "./retainThreadModels";
import { savedUsage } from "./usage";

export interface ProviderHostOptions {
  workspace(): Workspace;
  edit(update: (workspace: Workspace) => void): void;
  nodePath: string;
  server: string;
  env: NodeJS.ProcessEnv;
  root: string;
  loginDirectory?: string;
  vault?: CredentialVault;
  fetch?: typeof fetch;
  openExternal?: (url: string) => void | Promise<void>;
  isThreadBusy?: (threadID: string) => boolean;
  onModelChanged?: (threadID: string) => void;
}

type ModelChoice = Pick<Extract<ProviderRequest, {type: "chooseModel"}>, "provider" | "model" | "account" | "thinkingLevel" | "options">;

function activeProject(workspace: Workspace, id: string): Project {
  const project = workspace.projects.find((project) => project.id === id && !project.detached);
  if (!project) throw new Error("That project is no longer open.");
  return project;
}

function savePreferences(workspace: Workspace, provider: string, prefs: ProviderPreferences) {
  const providers = workspace.providers ?? {};
  if (Object.values(prefs).some((value) => value !== undefined)) providers[provider] = prefs;
  else delete providers[provider];
  workspace.providers = Object.keys(providers).length ? providers : undefined;
}

const missingProvider = () => new Error("This provider is no longer available.");
const unavailableModel = () => new Error("This model is no longer available.");
const unsupportedPermission = () => new Error("The requested provider does not offer that runtime mode.");

export function createProviderHost(options: ProviderHostOptions) {
  const {workspace, edit, nodePath, server, env, root} = options;
  const home = env.HOME || homedir();
  const loginDirectory = options.loginDirectory ?? piLoginDirectory(env);
  const keyring = options.vault ?? keyringVault();
  const cache = new Map<string, {expires: number; value: Promise<string | undefined>}>();
  const vault: CredentialVault = {
    service: keyring.service,
    exists: account => keyring.exists(account),
    get(account) {
      const cached = cache.get(account);
      if (cached && Date.now() < cached.expires) return cached.value;
      const next = {expires: Date.now() + 120_000, value: keyring.get(account)};
      cache.set(account, next);
      void next.value.catch(() => { if (cache.get(account) === next) cache.delete(account); });
      return next.value;
    },
    async set(account, value) { await keyring.set(account, value); cache.delete(account); },
    async remove(account) { await keyring.remove(account); cache.delete(account); },
  };
  const transport = serverTransport(nodePath, server, home, env);
  const discovery = createDiscovery({workspace, root, loginDirectory, vault, transport, fetch: options.fetch ?? fetch});

  const credentialVersions = new Map<string, number>();
  let credentialUpdate = Promise.resolve();
  function editCredentials(update: () => Promise<void>) {
    const next = credentialUpdate.then(update);
    credentialUpdate = next.catch(() => {});
    return next;
  }

  async function unshareKey(provider: string) {
    if (!vault.service || authKind(provider) !== "apiKey") return;
    const entry = (await discovery.list()).entries.find(entry => entry.id === provider);
    if (entry?.piKeyShare === "shared") {
      await writePiKeyShare(transport, loginDirectory, provider, discovery.catalogFor(provider), vault.service, false);
    }
  }

  async function withSavedLogin(model: ModelSettings): Promise<ModelSettings> {
    if (authKind(model.provider) !== "piSignIn") return model;
    const saved = (await discovery.profiles()).find(({provider}) => provider === model.provider);
    return saved && saved.piLoginProfile !== model.piLoginProfile ? {...model, piLoginProfile: saved.piLoginProfile} : model;
  }

  const login = providerLogin(transport, discovery.piEnv, loginDirectory, vault, async (url) => {
    if (options.openExternal) await options.openExternal(url);
    else throw new Error("Browser integration is unavailable.");
  }, async (provider) => {
    const candidate = workspace().model;
    const next = await withSavedLogin(candidate);
    if (next.provider === provider && next !== candidate) {
      edit((workspace) => {
        if (workspace.model.provider === provider) workspace.model.piLoginProfile = next.piLoginProfile;
      });
    }
  });

  async function ensureListed(provider: string): Promise<void> {
    const ws = workspace();
    if (agentProviders(ws).includes(provider) || piProviders(ws, await discovery.profiles()).includes(provider)) return;
    throw missingProvider();
  }

  async function runtime(model: ModelSettings): Promise<{
    runtime?: Awaited<ReturnType<typeof agentRuntime>>;
    launchArgs?: string[];
    loginDirectory: string;
    keychainService?: string;
    credentialVersion?: number;
  }> {
    const loginPath = await canonicalPath(loginDirectory);
    if (agentFamily(model.provider)) return {runtime: await agentRuntime(workspace(), model.provider, vault), loginDirectory: loginPath};
    const launchArgs = piLaunchArguments(workspace().providers?.[model.provider]?.launchArgs);
    return {launchArgs: launchArgs.length ? launchArgs : undefined, loginDirectory: loginPath,
      keychainService: vault.service, credentialVersion: credentialVersions.get(model.provider)};
  }

  async function credential(model: ModelSettings, read: boolean) {
    try {
      if (authKind(model.provider) === "piSignIn") return read ? {} : {exists: (await discovery.profiles()).some((profile) => account(profile) === account(model))};
      if (agentFamily(model.provider)) return read ? {} : {exists: false};
      if (!read) return {exists: model.provider === "local" || await vault.exists(account(model))};
      const stored = await vault.get(account(model));
      const key = model.provider === "local" ? stored ?? "hvc-local" : stored;
      return {key};
    } catch { return {error: true}; }
  }

  async function validateDraft(model: ModelSettings, text: string, attachments: ComposerAttachment[] = []): Promise<void> {
    if ((!text && attachments.length === 0) || authKind(model.provider) === "piSignIn" || agentFamily(model.provider)) return;
    const stored = await vault.get(account(model)).catch(() => { throw new Error("Could not read the model credential from Keychain."); });
    const secret = credentialSecret(stored);
    if (!secret) return;
    if (text.includes(secret)) throw new Error("Enter your API key in Settings › Providers.");
    if (attachments.some(({name, payload}) => name.includes(secret) ||
        payload?.mimeType === "text/plain" && Buffer.from(payload.data, "base64").toString("utf8").includes(secret))) {
      throw new Error("Remove the attachment that contains your API key.");
    }
  }

  async function selectableModel(model: ModelSettings, retain = false): Promise<ModelSettings> {
    return offeredByClaude(await selectedModel(model, retain));
  }

  async function selectedModel(model: ModelSettings, retain: boolean): Promise<ModelSettings> {
    if (retain) return model.piLoginProfile ? model : withSavedLogin(model);
    if (enabled(workspace(), model.provider)) return withSavedLogin(model);
    const list = await discovery.list();
    const available = list.entries.filter((entry) => entry.enabled);
    const first = available.find((entry) => entry.status === "ready") ?? available[0];
    if (!first) return withSavedLogin(model);
    const candidates = [first.defaultModel, ...orderedModels(first, workspace().favoriteModels).map(({id}) => id)];
    const modelID = candidates.find((id) => id && !first.preferences.hiddenModels?.includes(id)) || first.defaultModel;
    if (!modelID) return withSavedLogin(model);
    return {...(first.profiles[0] ?? modelSettings(first.id, modelID)), model: modelID};
  }

  function offeredByClaude(model: ModelSettings): ModelSettings {
    if (agentFamily(model.provider) !== "claude") return model;
    const descriptor = discovery.cachedModels(model.provider)?.find(({id}) => id === model.model);
    return descriptor ? offeredChoices(model, descriptor) : model;
  }

  async function resolveModel(choice: ModelChoice, current?: ModelSettings): Promise<ModelSettings> {
    const {provider} = choice;
    if (!providerID.safeParse(provider).success || !choice.model.trim()) throw unavailableModel();
    const id = choice.model.trim();
    const same = current?.provider === provider && current.model === id && (!choice.account || choice.account === account(current));
    const entries = (await discovery.list()).entries;
    const entry = entries.find((entry) => entry.id === provider);
    if ((!entry || !entry.enabled) && !same) throw missingProvider();
    const catalog = entry?.models ?? [];
    const descriptor = catalog.find((model) => model.id === id);
    if (!same && (entry?.preferences.hiddenModels?.includes(id) || !descriptor && id !== entry?.defaultModel
      && !entry?.preferences.customModels?.includes(id))) throw unavailableModel();
    if (!same && entry?.status === "error") throw new Error(entry.error ?? "Install this provider or set its Binary path in Settings.");
    if (!same && entry?.kind === "apiKey" && !entry.signedIn) throw new Error("Save an API key for this provider in Settings.");
    if (!same && entry?.kind === "agentCLI" && entry.status === "warning" && !entry.signedIn) throw new Error("Sign in with the provider CLI first.");
    if (!same && entry?.kind === "piSignIn" && !entry.signedIn) throw new Error("Sign in to this account in Settings › Providers.");
    const profile = entry?.profiles.find((profile) => !choice.account || choice.account === account(profile));
    if (choice.account && !profile && !same) throw unavailableModel();
    const next: ModelSettings = same ? {...current} : {...(profile ?? modelSettings(provider, id)), model: id};
    if (current?.provider === provider && !same) {
      next.thinkingLevel = current.thinkingLevel;
      next.options = current.options;
    }
    if (provider === "local") return {...next, ...localModel(workspace(), id),
      endpoint: normalizeLocalEndpoint(localModel(workspace(), id).endpoint), thinkingLevel: undefined, options: undefined};
    const levels = (descriptor?.efforts ?? descriptor?.levels ?? []).filter((value) => thinkingLevel.safeParse(value).success);
    if (choice.thinkingLevel !== undefined) {
      if (choice.thinkingLevel && !levels.includes(choice.thinkingLevel)) throw new Error("This model does not offer that effort level.");
      next.thinkingLevel = choice.thinkingLevel ?? undefined;
    }
    if (choice.options) {
      const old = {...next.options};
      for (const [key, value] of Object.entries(choice.options)) {
        const option = descriptor?.options?.find(({id}) => id === key);
        if (!option) throw new Error("This model does not offer that option.");
        if (value === null) delete old[key];
        else if (option.type === "boolean" && typeof value === "boolean" ||
                 option.type === "select" && option.options.some(({id}) => id === value)) old[key] = value;
        else throw new Error("This model does not offer that option value.");
      }
      next.options = Object.keys(old).length ? old : undefined;
    }
    if (agentFamily(provider) !== "codex" && next.thinkingLevel === "persistent") next.thinkingLevel = undefined;
    return withSavedLogin(next);
  }

  function scopedModel(ws: Workspace, scope: ModelScope): ModelSettings {
    if (scope.scope === "workspace") return ws.model;
    if (scope.scope === "project") return activeProject(ws, scope.projectID).modelOverride ?? ws.model;
    const {project, thread} = locate(ws, scope.threadID);
    if (thread.archived || project.detached || thread.importedPiSessionID || thread.providerSubagent) {
      throw new Error("Model selection is unavailable for this thread.");
    }
    if (scope.scope === "side") {
      const side = thread.sideChats?.find(s => s.id === scope.sideChatID);
      if (!side || options.isThreadBusy?.(side.id)) throw new Error("This side chat is unavailable or busy.");
      return side.model;
    }
    return effectiveModel(ws, project, thread);
  }

  function storeModel(ws: Workspace, target: ModelScope, next?: ModelSettings) {
    if (target.scope === "side") {
      scopedModel(ws, target);
      const { project, thread } = locate(ws, target.threadID);
      const side = thread.sideChats!.find(s => s.id === target.sideChatID)!;
      side.model = next ?? effectiveModel(ws, project, thread);
      return;
    }
    if (target.scope === "thread") {
      const previous = scopedModel(ws, target);
      const {thread} = locate(ws, target.threadID);
      const cloud = cloudSettings(thread);
      if (cloud && (!next || !canChooseCodexDestination(thread, next) || options.isThreadBusy?.(target.threadID))) {
        throw new Error("Choose a Codex model before sending the first message to Codex Cloud.");
      }
      if (cloud && previous.provider !== next?.provider) delete cloud.environment;
      if (next) ws.lastPickedModel = next;
      thread.modelSelection = next;
      return;
    }
    if (target.scope === "workspace" && !next) throw new Error("Choose a workspace default model.");
    const projects = target.scope === "project" ? [activeProject(ws, target.projectID)] : ws.projects;
    for (const project of projects) {
      const newDefault = target.scope === "workspace" ? project.modelOverride ?? next! : next ?? ws.model;
      retainThreadModels(ws, project, newDefault, options.isThreadBusy);
    }
    if (target.scope === "workspace") {
      if (!isDeepStrictEqual(ws.model, next)) ws.lastPickedModel = undefined;
      ws.model = next!;
    } else {
      const project = projects[0]!;
      if (project.modelOverride || !isDeepStrictEqual(ws.model, next)) project.modelOverride = next;
    }
  }

  async function requireAccountHome(provider: string, supplied: string): Promise<string> {
    const family = agentFamily(provider);
    if (!family || !isAbsolute(supplied) && !supplied.startsWith("~/")) throw new Error("Enter an absolute config directory or a path starting with ~/.");
    if (/[\r\n\0]/.test(supplied)) throw new Error("Enter the config directory on a single line.");
    const path = await canonicalPath(expandHome(supplied, home));
    const snapshot = workspace();
    const defaultHome = family === "codex" ? (env.CODEX_HOME || join(home, ".codex")) : (env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
    for (const other of agentProviders(snapshot)) {
      if (other === provider || agentFamily(other) !== family) continue;
      const assigned = snapshot.providers?.[other]?.homePath ?? (other === family ? defaultHome : undefined);
      if (assigned && await canonicalPath(expandHome(assigned, home)) === path) {
        throw new Error("That config directory is already assigned to an account.");
      }
    }
    return path;
  }

  async function updatePreferences(provider: string, patch: ProviderPreferencePatch) {
    await ensureListed(provider);
    const family = agentFamily(provider);
    const update = {...patch};
    if (update.toolPermission && !offeredPermissions(provider).includes(update.toolPermission)) throw unsupportedPermission();
    if (update.homePath !== undefined) {
      if (family !== "codex" && family !== "claude" || namedAccount(provider)) throw new Error("This account's config directory cannot be changed.");
      if (update.homePath) update.homePath = await requireAccountHome(provider, update.homePath.trim());
    }
    if (!family && update.launchArgs) piLaunchArguments(update.launchArgs);
    if (update.endpoint && provider === "local") update.endpoint = normalizeLocalEndpoint(update.endpoint);
    if (update.autoCompactWindow && !/^(?:[1-9][0-9]{5}|1000000)$/.test(update.autoCompactWindow.trim())) {
      throw new Error("Enter an auto-compact window between 100,000 and 1,000,000 tokens.");
    }
    if (update.serverUrl) {
      const url = URL.parse(update.serverUrl);
      if (provider !== "opencode" || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Enter a valid OpenCode server URL.");
      }
    }
    let runtimeChanged = false;
    edit((ws) => {
      const wasEnabled = enabled(ws, provider);
      const previous = ws.providers?.[provider] ?? {};
      const next: ProviderPreferences = {...previous};
      for (const [key, value] of Object.entries(update)) next[key] = typeof value === "string" ? value.trim() || undefined : value ?? undefined;
      if (next.enabled === enabledByDefault(provider)) delete next.enabled;
      savePreferences(ws, provider, next);
      runtimeChanged = enabled(ws, provider) !== wasEnabled ||
        ["binaryPath", "launchArgs", "homePath", "serverUrl"].some((key) => next[key] !== previous[key]);
    });
    if (runtimeChanged) discovery.invalidate(provider);
  }

  async function invoke(raw: unknown): Promise<ProviderResponse> {
    const parsed = providerRequest.safeParse(raw);
    if (!parsed.success) return {type: "error", error: "Invalid provider request."};
    const request = parsed.data;
    try {
      switch (request.type) {
        case "providers":
          return {type: "providers", list: await discovery.list()};
        case "refreshProviders":
          await discovery.refresh();
          return {type: "providers", list: await discovery.list()};
        case "providerLimits":
          return {type: "providerLimits", limits: await discovery.readLimits(request.refresh)};
        case "providerUsage":
          if (request.projectID && !workspace().projects.some(({id}) => id === request.projectID)) throw new Error("This project is no longer available.");
          return {type: "providerUsage", usage: await savedUsage(root, workspace(), request.since, request.projectID)};
        case "addProvider": {
          const list = await discovery.list();
          if (!list.addable.some(({id}) => id === request.provider)) throw missingProvider();
          const logins = await discovery.profiles();
          edit((ws) => { ws.piProviders = [...new Set([...piProviders(ws, logins), request.provider])]; });
          if (request.provider === "local") void discovery.refreshLocal();
          return {type: "ok", provider: request.provider};
        }
        case "addAccount": {
          const id = randomUUID();
          const provider = request.family + ":" + id;
          const name = request.name.trim();
          if (!name) throw new Error("Enter a name for this account.");
          const path = await requireAccountHome(provider, request.homePath?.trim() || join(root, request.family + "-accounts", id));
          if (request.family === "codex") await mkdir(path, {recursive: true, mode: 0o700});
          edit((ws) => savePreferences(ws, provider, {displayName: name, homePath: path}));
          void discovery.checkAgents();
          return {type: "ok", provider};
        }
        case "removeProvider": {
          const {provider} = request;
          await ensureListed(provider);
          const family = agentFamily(provider);
          if (family && !namedAccount(provider)) throw new Error("Turn this provider off to hide it from new threads.");
          const ws = workspace();
          if (defaultProviders(ws).has(provider)) throw new Error("A default model uses this provider. Choose another default model first.");
          if (family && (ws.delegatedTasks?.some((task) => task.model.provider === provider) ||
            ws.projects.some(({conversations}) => conversations.some((thread) =>
              thread.modelSelection?.provider === provider || thread.historyModel?.provider === provider)))) {
            throw new Error("This account is in use. Turn it off to hide it from new threads.");
          }
          if (authKind(provider) === "apiKey") await editCredentials(async () => {
            await unshareKey(provider);
            await vault.remove(provider);
          });
          const logins = await discovery.profiles();
          edit((workspace) => {
            if (!family) workspace.piProviders = piProviders(workspace, logins).filter((id) => id !== provider);
            savePreferences(workspace, provider, {});
            workspace.favoriteModels = workspace.favoriteModels?.filter(({account}) =>
              account !== provider && !account.startsWith(provider + ":"));
            workspace.dismissedResumeCompaction = workspace.dismissedResumeCompaction?.filter((id) => id !== provider);
            for (const project of workspace.projects) {
              if (project.toolPermissions) delete project.toolPermissions[provider];
            }
          });
          discovery.invalidate(provider);
          return {type: "ok"};
        }
        case "providerPreferences":
          await updatePreferences(request.provider, request.patch);
          return {type: "ok"};
        case "resetProvider": {
          const {provider} = request;
          await ensureListed(provider);
          edit((ws) => {
            const previous = ws.providers?.[provider];
            savePreferences(ws, provider, namedAccount(provider)
              ? {enabled: previous?.enabled, displayName: previous?.displayName, homePath: previous?.homePath}
              : {enabled: previous?.enabled});
          });
          discovery.invalidate(provider);
          return {type: "ok"};
        }
        case "idleCompaction":
          edit((ws) => { ws.idleCompaction = request.mode === "onReturn" ? undefined : request.mode ?? undefined; });
          return {type: "ok"};
        case "customModel":
        case "hideAllModels":
        case "hideModel":
        case "moveModel":
        case "favoriteModel": {
          const {provider} = request;
          const entry = (await discovery.list()).entries.find(({id}) => id === provider);
          if (!entry) throw missingProvider();
          if (request.type === "hideAllModels") {
            const hiddenModels = request.hidden ? entry.models.map(({id}) => id) : [];
            edit(ws => savePreferences(ws, provider, {...ws.providers?.[provider], hiddenModels}));
            return {type: "ok"};
          }
          const model = request.model.trim();
          if (!model) throw new Error("Enter a model ID.");
          const models = orderedModels(entry, workspace().favoriteModels);
          const known = model === entry.defaultModel || models.some(({id}) => id === model);
          if (request.type !== "customModel" && !known) throw unavailableModel();
          if (request.type === "customModel" && !request.remove && known) throw new Error("This model is already listed.");
          const profile = entry.profiles.find((profile) => !("account" in request && request.account) || request.account === account(profile));
          const accountID = profile ? account(profile) : request.type === "favoriteModel" && request.account &&
            workspace().favoriteModels?.some((item) => item.account === request.account && item.model === model)
            ? request.account : provider;
          if (request.type === "favoriteModel" && request.account && request.account !== accountID) throw unavailableModel();
          edit((ws) => {
            const prefs = {...ws.providers?.[provider]};
            switch (request.type) {
              case "customModel": {
                const models = prefs.customModels ?? [];
                prefs.customModels = request.remove ? models.filter((id) => id !== model) : [...models, model];
                if (request.remove) {
                  prefs.modelOrder = prefs.modelOrder?.filter((id) => id !== model);
                  prefs.hiddenModels = prefs.hiddenModels?.filter((id) => id !== model);
                  ws.favoriteModels = ws.favoriteModels?.filter((item) => item.account !== accountID || item.model !== model);
                }
                break;
              }
              case "hideModel": {
                const hidden = new Set(prefs.hiddenModels);
                if (request.hidden) hidden.add(model);
                else hidden.delete(model);
                prefs.hiddenModels = [...hidden];
                break;
              }
              case "moveModel": {
                const rows = providerModelRows(entry, ws.favoriteModels);
                const from = rows.findIndex(row => row.model.id === model);
                const current = rows[from];
                const adjacent = rows[from + (request.direction === "up" ? -1 : 1)];
                if (!current || !adjacent || current.group === "hidden" || adjacent.group !== current.group) break;
                if (current.group === "favorite") {
                  const favorites = ws.favoriteModels ?? [];
                  const index = (id: string) => favorites.findIndex(item => item.account === accountID && item.model === id);
                  const a = index(model), b = index(adjacent.model.id);
                  if (a >= 0 && b >= 0) [favorites[a], favorites[b]] = [favorites[b]!, favorites[a]!];
                } else {
                  const order = rows.filter(row => row.group === "visible").map(row => row.model.id);
                  const a = order.indexOf(model), b = order.indexOf(adjacent.model.id);
                  [order[a], order[b]] = [order[b]!, order[a]!];
                  prefs.modelOrder = [...order, ...(prefs.modelOrder ?? []).filter(id => !order.includes(id))];
                }
                break;
              }
              case "favoriteModel": {
                const favorites = ws.favoriteModels ?? [];
                const previous = favorites.find((item) => item.account === accountID && item.model === model);
                ws.favoriteModels = previous ? favorites.filter((item) => item !== previous) : [...favorites, {account: accountID, model}];
                if (prefs.hiddenModels?.includes(model)) prefs.hiddenModels = prefs.hiddenModels.filter((id) => id !== model);
                break;
              }
            }
            savePreferences(ws, provider, prefs);
          });
          return {type: "ok"};
        }
        case "codexEnvironments":
        case "chooseCodexEnvironment": {
          const { threadID, provider } = request;
          const draft = (ws: Workspace) => {
            const model = scopedModel(ws, { scope: "thread", threadID });
            const { thread } = locate(ws, threadID);
            const cloud = cloudSettings(thread);
            if (!cloud || provider !== model.provider || !enabled(ws, provider) || !canChooseCodexDestination(thread, model)) {
              throw new Error("Choose an environment in an unsent Codex Cloud thread.");
            }
            return cloud;
          };
          if (request.type === "codexEnvironments") {
            draft(workspace());
            const result = await discovery.cloudEnvironments(provider);
            draft(workspace());
            return result;
          }
          edit(ws => {
            const cloud = draft(ws);
            if (options.isThreadBusy?.(threadID)) throw new Error("Wait for the thread to be ready.");
            if (request.environmentID === null) {
              delete cloud.environment;
              return;
            }
            const environment = discovery.cloudEnvironment(provider, request.environmentID);
            if (!environment) throw new Error("Reopen the Cloud environment menu and choose an available environment.");
            cloud.environment = environment;
          });
          return { type: "ok" };
        }
        case "codexDestination": {
          const { threadID, destination } = request;
          edit(ws => {
            const model = scopedModel(ws, { scope: "thread", threadID });
            const { thread } = locate(ws, threadID);
            if (!canChooseCodexDestination(thread, model) || options.isThreadBusy?.(threadID)) {
              throw new Error("Choose a destination in an unsent Codex thread.");
            }
            const location = thread.location;
            if (location && "codexCloud" in location) {
              if (destination === "local") {
                thread.location = location.codexCloud.previous ?? { project: {} };
                thread.worktreeStartsFromRemote = location.codexCloud.startFromRemote;
              }
            } else if (destination === "cloud") {
              // Pin the account too. Another draft can change the workspace's last picked model.
              thread.modelSelection = model;
              thread.location = { codexCloud: { previous: location, startFromRemote: thread.worktreeStartsFromRemote } };
              delete thread.worktreeStartsFromRemote;
            }
          });
          options.onModelChanged?.(threadID);
          return { type: "ok" };
        }
        case "chooseModel":
        case "inheritModel": {
          const current = scopedModel(workspace(), request.target);
          const next = request.type === "chooseModel" ? await resolveModel(request, current) : undefined;
          edit((workspace) => storeModel(workspace, request.target, next));
          if (request.target.scope === "thread") options.onModelChanged?.(request.target.threadID);
          return {type: "ok"};
        }
        case "projectPermission": {
          await ensureListed(request.provider);
          if (request.permission && !offeredPermissions(request.provider).includes(request.permission)) throw unsupportedPermission();
          edit((ws) => {
            const project = activeProject(ws, request.projectID);
            const overrides = project.toolPermissions ?? {};
            if (request.permission) overrides[request.provider] = request.permission;
            else delete overrides[request.provider];
            project.toolPermissions = Object.keys(overrides).length ? overrides : undefined;
          });
          return {type: "ok"};
        }
        case "delegatedPermission": {
          edit((ws) => {
            const {project, thread} = locate(ws, request.threadID);
            const model = effectiveModel(ws, project, thread);
            const ceiling = permission(ws, project, thread, model);
            if (!thread.delegatedPermission || thread.automationRun?.context || thread.archived || project.detached ||
                options.isThreadBusy?.(thread.id) || !offeredPermissions(model.provider).includes(request.permission) ||
                permissions.indexOf(request.permission) > permissions.indexOf(ceiling)) throw unsupportedPermission();
            thread.delegatedPermission = request.permission;
          });
          options.onModelChanged?.(request.threadID);
          return {type: "ok"};
        }
        case "saveKey":
        case "removeKey": {
          await ensureListed(request.provider);
          if (authKind(request.provider) !== "apiKey" && request.provider !== "local") throw missingProvider();
          const keyAccount = request.provider === "local"
            ? account({...localModel(workspace(), ""), endpoint: normalizeLocalEndpoint(localModel(workspace(), "").endpoint)})
            : request.provider;
          await editCredentials(async () => {
            if (request.type === "saveKey") await vault.set(keyAccount, validateKey(request.key));
            else {
              await unshareKey(request.provider);
              await vault.remove(keyAccount);
            }
            credentialVersions.set(request.provider, (credentialVersions.get(request.provider) ?? 0) + 1);
          });
          return {type: "ok"};
        }
        case "shareKey": {
          const {provider, shared} = request;
          await ensureListed(provider);
          if (authKind(provider) !== "apiKey") throw missingProvider();
          await editCredentials(async () => {
            if (!shared) return unshareKey(provider);
            const route = discovery.catalogFor(provider);
            if (!vault.service || !route?.apiKey?.keyOnly) throw missingProvider();
            const stored = await keyring.get(provider).catch(() => undefined);
            if (!stored || stored.startsWith("{") || !/^[!-~]{8,}$/.test(stored)) {
              throw new Error(t("Save a single API key in Keychain before sharing it.", "共有する前に API キーを 1 つキーチェーンに保存してください。"));
            }
            await writePiKeyShare(transport, loginDirectory, provider, route, vault.service, true);
          });
          // Pi caches a command's result for the life of its process.
          credentialVersions.set(provider, (credentialVersions.get(provider) ?? 0) + 1);
          return {type: "ok"};
        }
        case "saveServerPassword":
        case "removeServerPassword":
          if (request.provider !== "opencode") throw missingProvider();
          if (request.type === "saveServerPassword") {
            if (/[\r\n]/.test(request.password)) throw new Error("Enter the password on a single line.");
            await vault.set(serverPasswordAccount(request.provider), request.password);
          } else await vault.remove(serverPasswordAccount(request.provider));
          discovery.invalidate(request.provider);
          return {type: "ok"};
        case "loginStart":
          await ensureListed(request.provider);
          if (!["piSignIn", "apiKey"].includes(authKind(request.provider))) throw missingProvider();
          return {type: "login", login: structuredClone(await login.start(request.provider, request.method))};
        case "loginState":
          return {type: "login", login: login.state(request.id)};
        case "loginAnswer":
          return {type: "login", login: login.answer(request.id, request.promptID, request.value)};
        case "loginOpen":
          return {type: "login", login: await login.open(request.id)};
        case "loginCancel":
          return {type: "login", login: login.cancel(request.id)};
      }
    } catch (error) {
      return {type: "error", error: error instanceof Error ? error.message : "Provider settings could not be updated."};
    }
  }

  return {
    invoke, runtime, credential, validateDraft, selectableModel, resolveModel,
    list: discovery.list, async refresh() { await discovery.refresh(); return discovery.list(); },
    cachedList: discovery.cachedList, cachedLimits: discovery.cachedLimits,
    close() { login.close(); transport.close(); cache.clear(); },
  };
}
export type ProviderHost = ReturnType<typeof createProviderHost>;
