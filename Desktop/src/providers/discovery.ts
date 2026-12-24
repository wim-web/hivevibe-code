import { join, isAbsolute } from "node:path";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ModelSettings, Workspace } from "../domain";
import { agentStatus, catalogProvider, cloudCatalog, limitRetryAt, nativeProviders, providerID, providerLimit, type AgentStatus, type CloudEnvironment,
  type AgentRuntime, type CatalogProvider, type ProviderEntry, type ProviderLimit, type ProviderList, type ProviderModel } from "./contract";
import { readJSON, savedPiAuth, serverPasswordAccount, type CredentialVault } from "./credentials";
import { accountName, agentFamily, authKind, defaultModelID, enabled, legacyPiProviders, localModel, modelSettings,
  normalizeLocalEndpoint, namedAccount, piCatalogID, providerName } from "./model";
import type { ProviderTransport } from "./server";
import { piKeyShareStatus } from "./piKeySharing";

function isProvider(value: string): boolean {
  return providerID.safeParse(value).success && value !== "pi:openai";
}

export function agentProviders(workspace: Workspace): string[] {
  return nativeProviders.flatMap((family) => [family, ...Object.keys(workspace.providers ?? {})
    .filter((id) => isProvider(id) && id.startsWith(family + ":"))
    .sort((a, b) => (workspace.providers?.[a]?.displayName ?? a).localeCompare(workspace.providers?.[b]?.displayName ?? b))]);
}

export function defaultProviders(workspace: Workspace): Set<string> {
  const refs = [
    workspace.model, ...workspace.projects.map(({modelOverride}) => modelOverride),
    workspace.commitWriting?.writerModel,
    (workspace.pullRequestGuide as {model?: ModelSettings} | undefined)?.model,
    workspace.threadTitles?.model,
  ];
  return new Set(refs.flatMap((model) => model ? [model.provider] : []));
}

export function piProviders(workspace: Workspace, profiles: ModelSettings[]): string[] {
  const defaults = [...defaultProviders(workspace)];
  const used = new Set([...defaults, ...workspace.projects.flatMap(({conversations}) => conversations.flatMap((thread) =>
    [thread.modelSelection?.provider, thread.historyModel?.provider]))]);
  const implicit = [...legacyPiProviders.filter((id) => used.has(id) || workspace.providers?.[id] != null),
    ...profiles.map(({provider}) => provider)];
  return [...new Set([...(workspace.piProviders ?? implicit), ...defaults])]
    .filter((id) => isProvider(id) && !agentFamily(id));
}

export async function agentRuntime(workspace: Workspace, provider: string, vault: CredentialVault): Promise<AgentRuntime> {
  const family = agentFamily(provider);
  const options = workspace.providers?.[provider] ?? {};
  const password = options.serverUrl ? await vault.get(serverPasswordAccount(provider)).catch(() => undefined) : undefined;
  return {
    binaryPath: options.binaryPath, launchArgs: family === "opencode" ? undefined : options.launchArgs,
    home: options.homePath, serverUrl: options.serverUrl, serverPassword: password,
    autoCompactWindow: options.autoCompactWindow,
    idleCompaction: family === "claude" ? (options.idleCompaction ?? workspace.idleCompaction ?? "onReturn") : undefined,
  };
}

function signInCommand(provider: string, status: AgentStatus | undefined, home: string | undefined) {
  const path = status?.executablePath;
  if (!namedAccount(provider) || !home || !path || !isAbsolute(path) || /[\r\n\0]/.test(home + path)) return;
  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  if (agentFamily(provider) === "codex") return `/usr/bin/env ${shellQuote("CODEX_HOME=" + home)} ${shellQuote(path)} login`;
  const unset = status?.signInUnsetEnv;
  if (!unset || !unset.every((name) => /^[A-Z_][A-Z_0-9]*$/.test(name))) return;
  return ["/usr/bin/env", ...unset.flatMap((name) => ["-u", name]), shellQuote("CLAUDE_CONFIG_DIR=" + home),
    shellQuote(path), "auth", "login"].join(" ");
}

const catalogProviders = z.array(z.unknown()).transform((entries) => entries.flatMap((entry) => {
  const parsed = catalogProvider.safeParse(entry).data;
  return parsed ? [parsed] : [];
}));
const catalogEvent = z.object({type: z.literal("catalog"), providers: catalogProviders.optional(), piInstalled: z.boolean().optional(), modelsConfigWarning: z.boolean().optional()});
const catalogFile = z.object({providers: catalogProviders});
const done = z.object({type: z.literal("done")});
const isDone = (event: unknown) => done.safeParse(event).success;
const piLimitProviders = new Set(["pi:openai-codex", "pi:anthropic", "pi:github-copilot"]);

interface DiscoveryOptions {
  workspace: () => Workspace;
  root: string;
  loginDirectory: string;
  transport: ProviderTransport;
  vault: CredentialVault;
  fetch: typeof fetch;
}

export function createDiscovery({workspace, root, loginDirectory, transport, vault, fetch}: DiscoveryOptions) {
  const catalog = new Map<string, CatalogProvider>();
  const statuses = new Map<string, {signature: string; status: AgentStatus}>();
  const generations = new Map<string, number>();
  const limits = new Map<string, ProviderLimit>();
  const clouds = new Map<string, { signature: string; entries: CloudEnvironment[] }>();
  const catalogPath = join(root, "pi-catalog.json");
  const agentEnv = {PI_CODING_AGENT_DIR: undefined, HVC_PI_HOME: undefined, HVC_LOGIN_DIR: undefined, PI_OFFLINE: undefined, PI_TELEMETRY: undefined};
  const piEnv = {PI_CODING_AGENT_DIR: join(root, "pi-config"), PI_OFFLINE: "1", PI_TELEMETRY: "0", HVC_LOGIN_DIR: loginDirectory};
  const signature = (provider: string) => {
    const {binaryPath, launchArgs, homePath, serverUrl} = workspace().providers?.[provider] ?? {};
    return JSON.stringify([binaryPath, launchArgs, homePath, serverUrl, generations.get(provider) ?? 0]);
  };
  function agent(provider: string): AgentStatus | undefined {
    const value = statuses.get(provider);
    return value?.signature === signature(provider) ? value.status : undefined;
  }

  function useCatalog(entries: CatalogProvider[]) {
    catalog.clear();
    for (const entry of entries) catalog.set(entry.id, entry);
  }

  const catalogLoaded = readJSON(catalogPath).then((raw) => {
    const cached = catalogFile.safeParse(raw).data?.providers;
    if (cached?.length) useCatalog(cached);
  });

  let local: {endpoint: string; models: ProviderModel[]} | undefined;
  let checkedAt: number | undefined;
  let agentCheckedAt: number | undefined;
  let piInstalled: boolean | undefined;
  let catalogUnavailable = false;
  let modelsConfigWarning: boolean | undefined;
  let agentUnavailable = false;
  let lastList: ProviderList | undefined;
  let listRevision = 0;
  let refreshTask: Promise<void> | undefined;
  let limitTask: Promise<ProviderLimit[]> | undefined;
  let statusTask: Promise<void> | undefined;

  async function refreshLocal() {
    if (!piProviders(workspace(), []).includes("local") || !enabled(workspace(), "local")) return;
    try {
      const endpoint = normalizeLocalEndpoint(localModel(workspace(), "").endpoint);
      const response = await fetch(endpoint + "/models", {redirect: "error", signal: AbortSignal.timeout(3000)});
      if (!response.ok) return;
      const parsed = z.object({data: z.array(z.object({id: z.string().min(1).max(4096)})).max(16_384)}).safeParse(await response.json());
      if (parsed.success) local = {endpoint, models: parsed.data.data.map(({id}) => ({id, name: id}))};
    } catch {}
  }

  async function loadCatalog() {
    try {
      const [event] = await transport.request("pi-catalog.ts", piEnv, {type: "catalog"},
        (event) => catalogEvent.safeParse(event).success);
      const {providers: entries, modelsConfigWarning: warning, piInstalled: installed} = catalogEvent.parse(event);
      piInstalled = installed;
      if (!entries?.length) throw new Error("Pi model catalog is unavailable.");
      useCatalog(entries);
      modelsConfigWarning = warning;
      catalogUnavailable = false;
      const temp = `${catalogPath}.${randomUUID()}.tmp`;
      await mkdir(root, {recursive: true, mode: 0o700});
      try {
        await writeFile(temp, JSON.stringify({providers: entries}), {mode: 0o600});
        await rename(temp, catalogPath);
      } finally {
        await rm(temp, {force: true}).catch(() => undefined);
      }
    } catch { catalogUnavailable = catalog.size === 0; }
  }

  async function probes(providers: string[]) {
    return Promise.all(providers.map(async (provider) => ({provider, ...await agentRuntime(workspace(), provider, vault)})));
  }

  async function cloudEnvironments(provider: string) {
    const key = signature(provider);
    const events = await transport.request("agent-status.ts", agentEnv, {
      type: "codexEnvironments", agents: await probes([provider]), cancelOnDisconnect: true,
    }, isDone);
    const result = cloudCatalog.parse(events[0]);
    if (key !== signature(provider)) throw new Error("The Codex account has changed.");
    clouds.set(provider, { signature: key, entries: result.environments ?? [] });
    return result;
  }

  function cloudEnvironment(provider: string, id: string) {
    const found = clouds.get(provider);
    return found?.signature === signature(provider) ? found.entries.find(item => item.id === id) : undefined;
  }

  async function probeAgents() {
    const ids = agentProviders(workspace()).filter((provider) => enabled(workspace(), provider));
    const signatures = new Map(ids.map((provider) => [provider, signature(provider)]));
    if (!ids.length) return;
    try {
      const agents = await probes(ids);
      const events = await transport.request("agent-status.ts", agentEnv, {type: "status", agents, cancelOnDisconnect: true}, isDone);
      for (const event of events) {
        const status = agentStatus.safeParse(event).data;
        if (status && enabled(workspace(), status.provider) && signatures.get(status.provider) === signature(status.provider)) {
          statuses.set(status.provider, {signature: signature(status.provider), status});
        }
      }
      agentUnavailable = false;
    } catch { agentUnavailable = true; }
  }

  function checkAgents() {
    if (statusTask) return statusTask;
    statusTask = probeAgents().finally(() => { statusTask = undefined; agentCheckedAt = Date.now(); });
    return statusTask;
  }

  function refresh() {
    if (refreshTask) return refreshTask;
    refreshTask = catalogLoaded.then(async () => {
      await Promise.all([loadCatalog(), checkAgents(), refreshLocal()]);
      checkedAt = Date.now();
    }).finally(() => { refreshTask = undefined; });
    return refreshTask;
  }

  async function piAuth() {
    await catalogLoaded;
    return savedPiAuth(loginDirectory, catalog);
  }

  async function profiles() {
    return (await piAuth()).profiles;
  }

  async function list(): Promise<ProviderList> {
    const revision = ++listRevision;
    const {auth, profiles: logins} = await piAuth();
    const ws = workspace();
    const ids = [...agentProviders(ws), ...piProviders(ws, logins)];
    const addable: ProviderList["addable"] = [];
    for (const entry of catalog.values()) {
      for (const [id, available] of [
        [`pi:${entry.id}`, entry.oauth],
        [entry.id === "openai" || entry.id === "anthropic" ? entry.id : `pi-key:${entry.id}`, entry.apiKey],
      ] as const) {
        if (available && isProvider(id) && !ids.includes(id)) addable.push({id, name: providerName(id, entry), kind: authKind(id)});
      }
    }
    if (!ids.includes("local")) addable.push({id: "local", name: providerName("local"), kind: "customEndpoint"});
    const entries = await Promise.all(ids.map(async (id): Promise<ProviderEntry> => {
      const preferences = ws.providers?.[id] ?? {};
      const family = agentFamily(id);
      const kind = authKind(id);
      const route = catalog.get(piCatalogID(id) ?? "");
      const status = agent(id);
      const saved = logins.filter(({provider}) => provider === id);
      const on = enabled(ws, id);
      const exists = (account: string) => vault.exists(account).catch(() => false);
      const keySaved = kind === "apiKey" ? await exists(id) : undefined;
      const signedIn = kind === "apiKey" ? keySaved === true : kind === "piSignIn" ? saved.length > 0
        : kind === "agentCLI" ? status?.auth === "authenticated" : true;
      const model = status?.models.find(({isDefault}) => isDefault)?.id ?? status?.models[0]?.id ?? defaultModelID(id, route);
      const providerProfiles = kind === "piSignIn" ? saved : [id === "local" ? localModel(ws, model) : modelSettings(id, model)];
      const endpoint = id === "local" ? localModel(ws, model).endpoint : undefined;
      return {
        id, family, kind, name: preferences.displayName ?? providerName(id, route), preferences, enabled: on,
        status: !on ? "disabled" : kind !== "agentCLI" ? (piInstalled === false ? "error" : signedIn ? "ready" : "warning")
          : status == null ? (agentUnavailable ? "error" : "checking") : !status.installed ? "error"
          : status.auth === "unauthenticated" || status.error && !signedIn ? "warning" : "ready",
        signedIn, authLabel: status?.authLabel, error: status?.error,
        version: status?.version, executablePath: status?.executablePath,
        keyOnly: kind === "apiKey" ? (route?.apiKey?.keyOnly ?? true) : undefined,
        keySaved, piKeyShare: kind === "apiKey" ? piKeyShareStatus(id, route, vault.service, keySaved === true, auth) : undefined,
        serverPasswordSaved: id === "opencode" && preferences.serverUrl ? await exists(serverPasswordAccount(id)) : undefined,
        localKeySaved: endpoint ? await exists("local:" + endpoint) : undefined,
        signInCommand: signInCommand(id, status, preferences.homePath),
        defaultModel: model, profiles: providerProfiles,
        models: status?.models ?? route?.models ?? (endpoint && local?.endpoint === endpoint ? local.models : []),
      };
    }));
    const result = {entries, addable: addable.sort((a, b) => a.name.localeCompare(b.name)), checkedAt,
      catalogUnavailable, modelsConfigWarning, agentUnavailable, piInstalled};
    if (revision === listRevision) lastList = result;
    return result;
  }

  async function readLimits(force = false): Promise<ProviderLimit[]> {
    if (limitTask) return limitTask;
    limitTask = (async () => {
      if (force || agentCheckedAt == null || Date.now() - agentCheckedAt > 5 * 60_000) await checkAgents();
      const current = await list();
      const active = current.entries.filter((entry) => entry.enabled && entry.signedIn &&
        (entry.kind === "agentCLI" ? agent(entry.id)?.supportsLimits === true : piLimitProviders.has(entry.id)));
      const providers = active.filter(({id}) => {
        const old = limits.get(id);
        if (!old) return true;
        if (old.retryAt && Date.now() < old.retryAt) return false;
        return force || Date.now() - old.checkedAt > 120_000;
      });
      const pi = providers.filter((entry) => entry.kind === "piSignIn");
      const native = providers.filter((entry) => entry.kind === "agentCLI");
      const read = async (entries: ProviderEntry[], script: "agent-status.ts" | "limits.ts",
        env: NodeJS.ProcessEnv, makeCommand: () => Promise<unknown>) => {
        if (!entries.length) return;
        const events = await transport.request(script, env, await makeCommand(), isDone).catch(() => []);
        for (const entry of entries) {
          const route = script === "limits.ts" ? piCatalogID(entry.id) : entry.id;
          const reading = events.map((event) => providerLimit.safeParse(event).data).find((event) => event?.provider === route);
          const checkedAt = Date.now();
          limits.set(entry.id, {provider: entry.id, name: accountName(entry), checkedAt,
            windows: reading?.windows ?? [], plan: reading?.plan,
            error: reading ? reading.error : "unavailable", retryAfter: reading?.retryAfter,
            retryAt: reading?.error === "rate_limited" ? limitRetryAt(checkedAt, reading.retryAfter) : undefined});
        }
      };
      await Promise.all([
        read(pi, "limits.ts", piEnv, async () => ({type: "limits", providers: pi.map(({id}) => piCatalogID(id))})),
        read(native, "agent-status.ts", agentEnv, async () => ({
          type: "limits", agents: await probes(native.map(({id}) => id)), cancelOnDisconnect: true,
        })),
      ]);
      const result = active.flatMap(({id}) => {
        const value = limits.get(id);
        return value ? [value] : [];
      });
      for (const id of limits.keys()) if (!active.some((entry) => entry.id === id)) limits.delete(id);
      return result;
    })().finally(() => { limitTask = undefined; });
    return limitTask;
  }

  return {
    profiles, list, refresh, checkAgents, refreshLocal, readLimits, cloudEnvironments, cloudEnvironment,
    cachedList: () => lastList, cachedLimits: () => [...limits.values()],
    cachedModels: (provider: string) => agent(provider)?.models,
    catalogFor: (provider: string) => catalog.get(piCatalogID(provider) ?? ""),
    invalidate(provider: string) {
      generations.set(provider, (generations.get(provider) ?? 0) + 1);
      statuses.delete(provider);
      clouds.delete(provider);
      limits.delete(provider);
    },
    piEnv,
  };
}
