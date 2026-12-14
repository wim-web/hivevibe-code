import { join, sep } from "node:path";
import { workspaceSchema, type Workspace } from "../domain";

type RecordValue = Record<string, unknown>;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const agents = ["codex", "claude", "copilot", "opencode"];
const legacyPi = ["pi:openai-codex", "pi:anthropic", "pi:github-copilot", "openai", "anthropic", "local"];
const permissionModes = ["supervised", "autoAcceptEdits", "auto", "fullAccess"] as const;
type Permission = (typeof permissionModes)[number];

export const indexName = "workspace.json";
export const pendingHistoryName = ".pending-fork.json";
export const contextUsageName = "context-usage.json";
export const previousIndexName = "workspace.previous.json";

export function uuid(value: unknown): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new Error("Expected a UUID.");
  return value.toUpperCase();
}

export function object(value: unknown): RecordValue | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as RecordValue;
  return undefined;
}

function entries(value: unknown): RecordValue[] {
  return Array.isArray(value)
    ? value.map(object).filter((entry): entry is RecordValue => entry !== undefined)
    : [];
}

export function parseJSON(data: Uint8Array): unknown {
  return JSON.parse(utf8.decode(data)) as unknown;
}

export function encodeJSON(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value, (_key, entry: unknown) => {
    const record = object(entry);
    return record ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])) : entry;
  }));
}

function providerID(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (agents.includes(value) || legacyPi.includes(value)) return value;
  if (/^pi(?:-key)?:[a-z0-9][a-z0-9-]{0,63}$/.test(value)) return value;
  const name = /^(codex|claude):(.+)$/.exec(value);
  if (name?.[2] && uuidPattern.test(name[2])) return value.toLowerCase();
  return undefined;
}

function permission(value: unknown): Permission | undefined {
  if (value === null || value === undefined) return undefined;
  if (value === "shellAndEdits") return "fullAccess";
  if (permissionModes.some((mode) => mode === value)) return value as Permission;
  throw new Error("Invalid tool permission.");
}

function normalizePermission(record: RecordValue, key: string): void {
  const mode = permission(record[key]);
  if (mode === undefined) delete record[key];
  else record[key] = mode;
}

function acceptsAuto(provider: string): boolean {
  const family = provider.split(":")[0];
  return family === "codex" || family === "claude" || family === "copilot";
}

function compatible(mode: Permission, provider: string): Permission {
  return mode === "auto" && !acceptsAuto(provider) ? "supervised" : mode;
}

function builtIn(provider: string): Permission {
  if (provider === "opencode") return "fullAccess";
  return acceptsAuto(provider) ? "auto" : "supervised";
}

function migrate(workspace: RecordValue): void {
  const projects = entries(workspace.projects);
  const models = new Set<string>();
  function model(value: unknown, countsForPermissions = true): void {
    const settings = object(value);
    if (!settings) return;
    const retired = settings.provider === "codex-app-server";
    settings.provider = retired ? "pi:openai-codex" : providerID(settings.provider) ?? settings.provider ?? "openai";
    settings.model = retired && settings.model === "auto" ? "gpt-6.2-sol" : settings.model ?? "gpt-5-mini";
    settings.endpoint ??= "http://127.0.0.1:11434/v1";
    settings.contextWindow ??= 8192;
    const provider = providerID(settings.provider);
    if (provider && countsForPermissions) models.add(provider);
  }

  model(workspace.model);
  model(workspace.lastPickedModel);
  model(object(workspace.commitWriting)?.writerModel);
  model(object(workspace.pullRequestGuide)?.model);
  model(object(workspace.threadTitles)?.model);
  for (const task of entries(workspace.delegatedTasks)) {
    model(task.model);
    normalizePermission(task, "permission");
  }
  for (const task of entries(workspace.automationTasks)) model(task.modelSelection, false);
  for (const project of projects) {
    model(project.modelOverride);
    const overrides = object(project.toolPermissions);
    if (overrides) for (const key of Object.keys(overrides)) normalizePermission(overrides, key);
    for (const thread of entries(project.conversations)) {
      model(thread.modelSelection);
      model(thread.historyModel);
      normalizePermission(thread, "delegatedPermission");
      model(object(thread.automationRun)?.model, false);
      for (const chat of entries(thread.sideChats)) model(chat.model);
    }
  }

  const preferences = object(workspace.providers) ?? {};
  for (const provider of Object.values(preferences)) {
    const settings = object(provider);
    if (settings) normalizePermission(settings, "toolPermission");
  }
  const global = permission(workspace.defaultToolPermission);
  if (global === undefined && !projects.some((project) =>
    project.permission != null || project.supervisedTools != null || project.allowEdits != null)) return;

  const pi = Array.isArray(workspace.piProviders) ? workspace.piProviders : legacyPi;
  const instances = new Set([...agents, ...models]);
  for (const value of [...pi, ...Object.keys(preferences)]) {
    const provider = providerID(value);
    if (provider) instances.add(provider);
  }
  const inherited = [...instances].filter((provider) => object(preferences[provider])?.toolPermission === undefined);
  if (global && global !== "fullAccess") {
    for (const provider of inherited) {
      const mode = compatible(global, provider);
      if (mode !== builtIn(provider)) preferences[provider] = { ...object(preferences[provider]), toolPermission: mode };
    }
    if (Object.keys(preferences).length > 0) workspace.providers = preferences;
  }
  delete workspace.defaultToolPermission;
  for (const project of projects) {
    for (const flag of [project.supervisedTools, project.allowEdits]) {
      if (flag != null && typeof flag !== "boolean") throw new Error("Invalid legacy project permission.");
    }
    const legacy = permission(project.permission)
      ?? (project.supervisedTools === true ? "supervised" : project.allowEdits === true ? "fullAccess" : undefined);
    if (legacy) {
      const overrides = object(project.toolPermissions) ?? {};
      for (const provider of inherited) {
        if (overrides[provider] !== undefined) continue;
        const mode = compatible(legacy, provider);
        const base = permission(object(preferences[provider])?.toolPermission) ?? builtIn(provider);
        if (mode !== "fullAccess" || base !== "fullAccess") overrides[provider] = mode;
      }
      if (Object.keys(overrides).length > 0) project.toolPermissions = overrides;
    }
    delete project.permission;
    delete project.supervisedTools;
    delete project.allowEdits;
  }
}

export function decodeIndex(data: Uint8Array): Workspace | undefined {
  try {
    const workspace = object(parseJSON(data));
    if (!workspace) return undefined;
    migrate(workspace);
    const parsed = workspaceSchema.safeParse(workspace);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeSeed(data: Buffer, sourceRoots: readonly string[], target: string): Buffer {
  let workspace: RecordValue | undefined;
  try {
    workspace = object(parseJSON(data));
  } catch {
    return data;
  }
  if (!workspace) return data;

  let changed = false;
  function drop(record: RecordValue, key: string): void {
    if (Object.hasOwn(record, key)) {
      delete record[key];
      changed = true;
    }
  }
  drop(workspace, "automationTasks");
  drop(workspace, "delegatedTasks");
  const scratchPrefixes = sourceRoots.map((root) => join(root, "scratch") + sep);
  for (const project of entries(workspace.projects)) {
    const projectPath = project.path;
    if (typeof projectPath === "string") {
      const prefix = scratchPrefixes.find((item) => projectPath.startsWith(item));
      const relative = prefix && projectPath.slice(prefix.length);
      if (relative && !relative.split(sep).includes("..")) {
        project.path = join(target, "scratch", relative);
        changed = true;
      }
    }
    for (const thread of entries(project.conversations)) {
      const launch = object(thread.worktreeLaunch);
      if (launch) {
        drop(launch, "checkout");
        drop(launch, "targetPath");
        drop(launch, "interruption");
      }
      drop(thread, "pullRequestWatches");
      drop(thread, "pullRequestWakes");
      for (const link of entries(thread.linkedPullRequests)) drop(link, "pendingAutomaticWatch");
      const run = object(thread.automationRun);
      const stage = object(run?.stage);
      if (run && !["finished", "failed", "declined"].some((name) => stage && Object.hasOwn(stage, name))) {
        run.stage = { failed: {} };
        run.failure = "This run belongs to the original workspace.";
        changed = true;
      }
    }
  }
  return changed ? encodeJSON(workspace) : data;
}
