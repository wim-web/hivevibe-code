import { z } from "zod";
import type { ModelSettings, ProviderPreferences } from "../domain";

export const nativeProviders = ["codex", "claude", "copilot", "opencode"] as const;
const id = z.string().min(1).max(4096).refine((value) => !value.includes("\0"));
export const providerID = z.string().regex(/^(?:(?:codex|claude):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|pi(?:-key)?:[a-z0-9][a-z0-9-]{0,63}|codex|claude|copilot|opencode|openai|anthropic|local)$/);
export const thinkingLevel = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
export const permissionMode = z.enum(["supervised", "autoAcceptEdits", "auto", "fullAccess"]);
export const idleCompactionMode = z.enum(["onReturn", "beforeCacheExpires", "off"]);
const modelOptionValue = z.union([z.boolean(), id]);
const loginID = z.string().uuid();
const nullableText = id.nullable().optional();
const environmentID = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.~-]{0,255}$/).refine(id => id !== "asenvcfg_base");
export const cloudEnvironmentSchema = z.object({
  id: environmentID, name: z.string().trim().min(1).max(512), shared: z.boolean(),
});
export type CloudEnvironment = z.infer<typeof cloudEnvironmentSchema>;
export const cloudCatalog = z.object({
  type: z.literal("codexEnvironments"),
  environments: z.array(cloudEnvironmentSchema).optional(),
  error: z.enum(["signed_out", "unavailable"]).optional(),
});

const prefs = z.strictObject({
  enabled: z.boolean().optional(), displayName: nullableText, accentColor: nullableText,
  toolPermission: permissionMode.nullable().optional(), binaryPath: nullableText, homePath: nullableText,
  launchArgs: nullableText, serverUrl: nullableText, autoCompactWindow: nullableText,
  idleCompaction: idleCompactionMode.nullable().optional(), endpoint: nullableText,
  contextWindow: z.number().int().min(8192).max(2_000_000).nullable().optional(),
  localTools: z.boolean().nullable().optional(), localImages: z.boolean().nullable().optional(),
});
const modelScope = z.discriminatedUnion("scope", [
  z.strictObject({scope: z.literal("thread"), threadID: id}),
  z.strictObject({scope: z.literal("side"), threadID: id, sideChatID: id}),
  z.strictObject({scope: z.literal("project"), projectID: id}),
  z.strictObject({scope: z.literal("workspace")}),
]);
export type ModelScope = z.infer<typeof modelScope>;

export const providerRequest = z.discriminatedUnion("type", [
  z.strictObject({type: z.literal("providers")}),
  z.strictObject({type: z.literal("refreshProviders")}),
  z.strictObject({type: z.literal("providerLimits"), refresh: z.boolean().optional()}),
  z.strictObject({type: z.literal("providerUsage"), since: z.number().finite(), projectID: id.optional()}),
  z.strictObject({type: z.literal("addProvider"), provider: providerID}),
  z.strictObject({type: z.literal("addAccount"), family: z.enum(["codex", "claude"]), name: id, homePath: id.optional()}),
  z.strictObject({type: z.literal("removeProvider"), provider: providerID}),
  z.strictObject({type: z.literal("providerPreferences"), provider: providerID, patch: prefs}),
  z.strictObject({type: z.literal("resetProvider"), provider: providerID}),
  z.strictObject({type: z.literal("idleCompaction"), mode: idleCompactionMode.nullable()}),
  z.strictObject({type: z.literal("customModel"), provider: providerID, model: id, remove: z.boolean().optional()}),
  z.strictObject({type: z.literal("hideAllModels"), provider: providerID, hidden: z.boolean()}),
  z.strictObject({type: z.literal("hideModel"), provider: providerID, model: id, hidden: z.boolean()}),
  z.strictObject({type: z.literal("moveModel"), provider: providerID, model: id, direction: z.enum(["up", "down"])}),
  z.strictObject({type: z.literal("favoriteModel"), provider: providerID, model: id, account: id.optional()}),
  z.strictObject({type: z.literal("chooseModel"), target: modelScope, provider: providerID, model: id, account: id.optional(),
    thinkingLevel: thinkingLevel.nullable().optional(), options: z.record(id, modelOptionValue.nullable()).optional()}),
  z.strictObject({type: z.literal("inheritModel"), target: modelScope}),
  z.strictObject({type: z.literal("codexDestination"), threadID: id, destination: z.enum(["local", "cloud"])}),
  z.strictObject({type: z.literal("codexEnvironments"), threadID: id, provider: providerID}),
  z.strictObject({type: z.literal("chooseCodexEnvironment"), threadID: id, provider: providerID, environmentID: environmentID.nullable()}),
  z.strictObject({type: z.literal("projectPermission"), projectID: id, provider: providerID, permission: permissionMode.nullable()}),
  z.strictObject({type: z.literal("delegatedPermission"), threadID: id, permission: permissionMode}),
  z.strictObject({type: z.literal("saveKey"), provider: providerID, key: id}),
  z.strictObject({type: z.literal("removeKey"), provider: providerID}),
  z.strictObject({type: z.literal("shareKey"), provider: providerID, shared: z.boolean()}),
  z.strictObject({type: z.literal("saveServerPassword"), provider: providerID, password: id}),
  z.strictObject({type: z.literal("removeServerPassword"), provider: providerID}),
  z.strictObject({type: z.literal("loginStart"), provider: providerID, method: z.enum(["browser", "code"]).optional()}),
  z.strictObject({type: z.literal("loginState"), id: loginID}),
  z.strictObject({type: z.literal("loginAnswer"), id: loginID, promptID: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), value: z.string().max(16_384)}),
  z.strictObject({type: z.literal("loginOpen"), id: loginID}),
  z.strictObject({type: z.literal("loginCancel"), id: loginID}),
]);

export type ProviderRequest = z.infer<typeof providerRequest>;
export type ProviderPreferencePatch = z.infer<typeof prefs>;
export type ProviderInvoke = (request: ProviderRequest) => Promise<ProviderResponse>;

export const optionLabel = z.object({id: z.string(), label: z.string(), description: z.string().optional()});
export const optionDescriptor = z.discriminatedUnion("type", [
  optionLabel.extend({type: z.literal("boolean"), currentValue: z.boolean().optional()}),
  optionLabel.extend({type: z.literal("select"), options: z.array(optionLabel), currentValue: z.string().optional()}),
]);
export type ModelOption = z.infer<typeof optionDescriptor>;

export const providerModel = z.object({
  id: z.string().min(1), name: z.string(), efforts: z.array(z.string()).optional(),
  levels: z.array(z.string()).optional(), defaultEffort: z.string().optional(), isDefault: z.boolean().optional(),
  options: z.array(optionDescriptor).optional(), images: z.boolean().optional(),
});
export type ProviderModel = z.infer<typeof providerModel>;

export const agentStatus = z.object({
  type: z.literal("agentStatus"), provider: providerID, installed: z.boolean(), version: z.string().optional(),
  auth: z.enum(["unknown", "authenticated", "unauthenticated"]), authLabel: z.string().optional(),
  executablePath: z.string().optional(), signInUnsetEnv: z.array(z.string()).optional(),
  supportsLimits: z.boolean().optional(), models: z.array(providerModel), error: z.string().optional(),
});
export type AgentStatus = z.infer<typeof agentStatus>;

export const catalogProvider = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), name: z.string(),
  oauth: z.object({name: z.string()}).optional(), apiKey: z.object({name: z.string(), keyOnly: z.boolean()}).optional(),
  authProvider: z.string().min(1).max(4096).optional(),
  defaultModel: z.string().optional(), models: z.array(providerModel),
});
export type CatalogProvider = z.infer<typeof catalogProvider>;
export type AuthKind = "agentCLI" | "piSignIn" | "apiKey" | "customEndpoint";

export interface ProviderEntry {
  id: string;
  family?: typeof nativeProviders[number];
  name: string;
  kind: AuthKind;
  enabled: boolean;
  preferences: ProviderPreferences;
  status: "ready" | "disabled" | "warning" | "error" | "checking";
  authLabel?: string;
  error?: string;
  version?: string;
  executablePath?: string;
  signInCommand?: string;
  signedIn: boolean;
  serverPasswordSaved?: boolean;
  localKeySaved?: boolean;
  keySaved?: boolean;
  piKeyShare?: "available" | "shared" | "occupied";
  keyOnly?: boolean;
  defaultModel: string;
  profiles: ModelSettings[];
  models: ProviderModel[];
}
export interface ProviderList {
  entries: ProviderEntry[];
  addable: Array<{id: string; name: string; kind: AuthKind}>;
  checkedAt?: number;
  piInstalled?: boolean;
  catalogUnavailable?: boolean;
  modelsConfigWarning?: boolean;
  agentUnavailable?: boolean;
}

export const loginPrompt = z.object({
  id: z.number().int().nonnegative(), kind: z.enum(["text", "secret", "manual_code", "select"]),
  message: z.string(), placeholder: z.string().optional(), options: z.array(optionLabel).optional(),
});
export const loginNote = z.object({message: z.string(), links: z.array(z.object({url: z.string(), label: z.string().optional()})).optional()});
export type LoginState = {
  id: string;
  provider: string;
  state: "pending" | "complete" | "cancelled" | "error";
  prompt?: z.infer<typeof loginPrompt>;
  notes: Array<z.infer<typeof loginNote>>;
  url?: string;
  deviceCode?: string;
  error?: string;
};

export const providerLimitWindow = z.object({
  id: z.string(), kind: z.enum(["session", "weekly", "monthly", "other"]).catch("other"),
  usedPercent: z.number().transform((value) => Math.min(100, Math.max(0, value))),
  resetsAt: z.string().optional(), windowMinutes: z.number().optional(), model: z.string().optional(),
});
export const providerLimit = z.object({
  type: z.literal("limits"), provider: z.string(), plan: z.string().optional(),
  windows: z.array(providerLimitWindow).default([]), retryAfter: z.number().optional(),
  error: z.enum(["signed_out", "sign_in_again", "rate_limited", "unavailable"]).catch("unavailable").optional(),
});
export type ProviderLimit = Omit<z.infer<typeof providerLimit>, "type"> & {checkedAt: number; retryAt?: number; name: string};

export function limitRetryAt(checkedAt: number, retryAfter = 120) {
  return checkedAt + retryAfter * 1000;
}

export interface UsageRecord {
  provider?: string;
  model: string;
  projectID: string;
  timestamp: number;
  tokens?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  costFromProvider?: boolean;
}

export type ProviderResponse =
  | z.infer<typeof cloudCatalog>
  | {type: "providers"; list: ProviderList}
  | {type: "providerLimits"; limits: ProviderLimit[]}
  | {type: "providerUsage"; usage: UsageRecord[]}
  | {type: "login"; login: LoginState}
  | {type: "ok"; provider?: string}
  | {type: "error"; error: string};

export interface AgentRuntime {
  binaryPath?: string;
  launchArgs?: string;
  home?: string;
  serverUrl?: string;
  serverPassword?: string;
  autoCompactWindow?: string;
  idleCompaction?: z.infer<typeof idleCompactionMode>;
}
