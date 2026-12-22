import { account, awaitsFirstSend, cloudSettings, type Conversation, type ModelSettings, type ProviderPreferences, type ToolPermission, type Workspace } from "../domain";
import { nativeProviders, type CatalogProvider, type ProviderEntry, type ProviderModel } from "./contract";
import { t } from "../i18n";

export const legacyPiProviders = ["pi:openai-codex", "pi:anthropic", "pi:github-copilot", "openai", "anthropic", "local"];
export const localEndpoint = "http://127.0.0.1:11434/v1";
export const permissions: ToolPermission[] = ["supervised", "autoAcceptEdits", "auto", "fullAccess"];

const label: Record<string, string> = {
  codex: "Codex", claude: "Claude", copilot: "GitHub Copilot", opencode: "OpenCode",
  "pi:openai-codex": "ChatGPT", "pi:anthropic": "Claude", "pi:github-copilot": "GitHub Copilot",
};
const defaults: Record<string, string> = {
  codex: "gpt-6.2-sol", claude: "claude-opus-5-5", copilot: "auto", opencode: "opencode/big-pickle",
  "pi:openai": "gpt-6.2-sol", "pi:openai-codex": "gpt-6.2-sol", "pi:anthropic": "claude-opus-5-5",
  "pi:github-copilot": "gpt-6.1-sol", openai: "gpt-5-mini", anthropic: "claude-sonnet-4-6", local: "smollm2:135m",
};

export function agentFamily(provider: string) {
  return nativeProviders.find((family) => provider === family ||
    ((family === "codex" || family === "claude") && provider.startsWith(family + ":")));
}

export function canChooseCodexDestination(thread: Conversation, model: ModelSettings) {
  return agentFamily(model.provider) === "codex" && awaitsFirstSend(thread) && !thread.archived &&
    !thread.delegatedPermission && !thread.automationRun && !thread.providerSubagent && !thread.importedPiSessionID &&
    !thread.forkOrigin && !thread.queuedMessages?.length && !thread.sideChats?.length;
}

export function cloudLabel(thread: Conversation) {
  const environment = cloudSettings(thread)?.environment;
  return "Codex Cloud · " + (environment?.name ?? t("Default environment", "デフォルト環境"));
}

export function namedAccount(provider: string): boolean {
  const family = agentFamily(provider);
  return family != null && family !== provider;
}

export function piCatalogID(provider: string): string | undefined {
  if (provider === "openai" || provider === "anthropic") return provider;
  if (provider.startsWith("pi:") || provider.startsWith("pi-key:")) return provider.slice(provider.indexOf(":") + 1);
}

export function authKind(provider: string) {
  if (agentFamily(provider)) return "agentCLI";
  if (provider === "local") return "customEndpoint";
  return provider.startsWith("pi:") ? "piSignIn" : "apiKey";
}

export function providerName(provider: string, catalog?: CatalogProvider): string {
  const family = agentFamily(provider);
  if (family) return label[family] ?? family;
  if (provider === "local") return t("Local OpenAI-compatible", "ローカル（OpenAI 互換）");
  if (provider === "pi:openai") return t("OpenAI models (ChatGPT sign-in)", "OpenAI モデル（ChatGPT でサインイン）");
  if (label[provider]) return label[provider];
  if (provider.startsWith("pi:")) return catalog?.oauth?.name ?? piCatalogID(provider) ?? provider;
  const name = catalog?.name ?? ({openai: "OpenAI", anthropic: "Anthropic"}[provider]) ?? piCatalogID(provider) ?? provider;
  return t(`${name} (API key)`, `${name}（API キー）`);
}

export function accountName(entry: Pick<ProviderEntry, "id" | "name" | "preferences">): string {
  if (entry.preferences.displayName) return entry.preferences.displayName;
  return entry.id === "pi:openai" || legacyPiProviders.slice(0, 3).includes(entry.id)
    ? t(`${entry.name} (Pi)`, `${entry.name}（Pi）`) : entry.name;
}

export function enabledByDefault(provider: string): boolean {
  return provider !== "opencode";
}

export function enabled(workspace: Workspace, provider: string): boolean {
  const preference = workspace.providers?.[provider];
  return preference?.enabled ?? (enabledByDefault(provider) && (!namedAccount(provider) || preference != null));
}

export function defaultModelID(provider: string, catalog?: CatalogProvider): string {
  return defaults[agentFamily(provider) ?? provider] ?? catalog?.defaultModel ?? catalog?.models[0]?.id ?? "";
}

export function modelSettings(provider: string, model: string): ModelSettings {
  return {provider, model, endpoint: localEndpoint, contextWindow: 8192};
}

/**
 * The settings with only the effort and the option values the model's descriptor offers. A choice carried over from
 * another model, or one the model no longer offers, is left out, so the model starts with its own.
 */
export function offeredChoices(model: ModelSettings, descriptor: ProviderModel): ModelSettings {
  const levels = descriptor.efforts ?? descriptor.levels ?? [];
  const options = Object.entries(model.options ?? {}).filter(([id, value]) => {
    const option = descriptor.options?.find((candidate) => candidate.id === id);
    return option?.type === "boolean" ? typeof value === "boolean"
      : option?.type === "select" && option.options.some((candidate) => candidate.id === value);
  });
  return {
    ...model,
    thinkingLevel: model.thinkingLevel && levels.includes(model.thinkingLevel) ? model.thinkingLevel : undefined,
    options: options.length ? Object.fromEntries(options) : undefined,
  };
}

// Adapted from T3 Code v0.1.12 apps/web/src/components/chat/modelPickerKeys.ts.
export function modelKey(account: string, model: string): string {
  return `model:${account.length}:${account}${model}`;
}

export function localModel(workspace: Workspace, model: string): ModelSettings {
  const prefs = workspace.providers?.local;
  const fallback = [workspace.model, workspace.projects.find(({id}) => id === workspace.selectedProject)?.modelOverride]
    .find((candidate) => candidate?.provider === "local");
  return {
    ...modelSettings("local", model), endpoint: prefs?.endpoint ?? fallback?.endpoint ?? localEndpoint,
    contextWindow: prefs?.contextWindow ?? fallback?.contextWindow ?? 8192,
    localTools: prefs?.localTools ?? fallback?.localTools, localImages: prefs?.localImages ?? fallback?.localImages,
  };
}

export function normalizeLocalEndpoint(value: string): string {
  const text = value.trim();
  const url = URL.parse(text);
  const authority = text.match(/^https?:\/\/([^/?#]+)/i)?.[1] ?? "";
  if (!url || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)
      || url.username || url.password || /[?#\\]/.test(text)) {
    throw new Error(t("Use a loopback URL such as http://127.0.0.1:11434/v1.", "http://127.0.0.1:11434/v1 のようなループバック URL を使ってください。"));
  }
  return url.href.replace(/\/+$/, "");
}

export function offeredPermissions(provider: string): ToolPermission[] {
  const family = agentFamily(provider);
  return family && family !== "opencode" ? permissions : permissions.filter((mode) => mode !== "auto");
}

export function basePermission(provider: string, preferences?: ProviderPreferences): ToolPermission {
  const fallback = provider === "opencode" ? "fullAccess" : agentFamily(provider) ? "auto" : "supervised";
  const mode = preferences?.toolPermission ?? fallback;
  return offeredPermissions(provider).includes(mode) ? mode : "supervised";
}

export function permissionLabel(mode: ToolPermission): string {
  switch (mode) {
    case "supervised": return t("Supervised", "監督付き");
    case "autoAcceptEdits": return t("Auto-accept edits", "編集を自動承認");
    case "auto": return t("Automatic review", "自動レビュー");
    case "fullAccess": return t("Full access", "フルアクセス");
  }
}

export function permissionSummary(mode: ToolPermission): string {
  switch (mode) {
    case "supervised": return t("Ask before running commands or editing files.", "コマンドとファイルの変更の前に確認します。");
    case "autoAcceptEdits": return t("Allow file edits and ask before running commands.", "ファイルの編集を許可し、コマンドの実行前に確認します。");
    case "auto": return t("Let the provider review tool actions automatically.", "ツール操作をプロバイダーが自動で確認します。");
    case "fullAccess": return t("Run tools without asking for approval.", "承認を求めずにツールを実行します。");
  }
}

export function orderedModels(entry: ProviderEntry, favorites: Workspace["favoriteModels"]): ProviderModel[] {
  const id = account(entry.profiles[0] ?? modelSettings(entry.id, entry.defaultModel));
  const stars = (favorites ?? []).filter((favorite) => favorite.account === id).map(({model}) => model);
  const saved = entry.preferences.modelOrder ?? [];
  const custom = entry.preferences.customModels ?? [];
  const ids = [...new Set([...stars, ...saved, ...entry.models.map(({id}) => id).sort((a, b) => a.localeCompare(b, undefined, {numeric: true})), ...custom])];
  const models = new Map(entry.models.map((model) => [model.id, model]));
  return ids.flatMap((id) => {
    const model = models.get(id) ?? (custom.includes(id) ? {id, name: id} : undefined);
    return model ? [model] : [];
  });
}

// Settings keeps the provider's display order until the user moves a row.
// The composer has a separate stable, natural-ID fallback for keyboard shortcuts.
export function providerModelRows(entry: ProviderEntry, favorites: Workspace["favoriteModels"]) {
  const key = account(entry.profiles[0] ?? modelSettings(entry.id, entry.defaultModel));
  const stars = new Map((favorites ?? []).filter(item => item.account === key).map(({model}, index) => [model, index]));
  const order = new Map((entry.preferences.modelOrder ?? []).map((model, index) => [model, index]));
  const hidden = new Set(entry.preferences.hiddenModels);
  const reported = new Map(entry.models.map(model => [model.id, model]));
  const ids = new Set([...reported.keys(), ...entry.preferences.customModels ?? []]);
  const groups = {favorite: 0, visible: 1, hidden: 2};
  return Array.from(ids, id => {
    const model: ProviderModel = reported.get(id) ?? {id, name: id};
    const custom = !reported.has(id);
    const group: keyof typeof groups = !custom && hidden.has(id) ? "hidden" : stars.has(id) ? "favorite" : "visible";
    const rank = (group === "favorite" ? stars : order).get(id) ?? Number.MAX_SAFE_INTEGER;
    return {model, custom, group, rank};
  }).sort((a, b) => groups[a.group] - groups[b.group] || a.rank - b.rank);
}
