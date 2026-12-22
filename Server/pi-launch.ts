import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { piProviderConfig, type SafeProviderConfig } from "./pi-provider-config.ts";
import { otherAgentSkillDirs } from "./agent-skills.ts";
import { isPiKeychainReference, piKeychainCommand } from "./pi-key-reference.ts";

export interface PiConfig {
  provider: string;
  model: string;
  contextWindow: number;
  thinkingLevel?: ThinkingLevel;
  piLoginProfile?: string;
  endpoint?: string;
  localImages?: boolean;
  localTools?: boolean;
}

function localProvider(config: PiConfig): SafeProviderConfig {
  const url = new URL(config.endpoint!);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Enter a loopback URL such as http://127.0.0.1:11434/v1.");
  }
  return {
    api: "openai-completions",
    baseUrl: url.href.replace(/\/$/, ""),
    models: [{
      id: config.model, name: config.model,
      input: config.localImages ? ["text", "image"] : ["text"],
      reasoning: false, contextWindow: config.contextWindow,
      maxTokens: Math.min(2048, config.contextWindow - 4096),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { maxTokensField: "max_tokens", supportsStore: false },
    }],
  };
}

function readConfig(path: string) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Missing or invalid settings grant no trust. */ }
  return {};
}

function trust(cwd: string, home: string, fallback: unknown) {
  const saved = readConfig(join(home, "trust.json"));
  for (let folder = realpathSync(cwd); ; folder = dirname(folder)) {
    if (typeof saved[folder] === "boolean") return saved[folder];
    if (folder === dirname(folder)) break;
  }
  return fallback === "always";
}

export async function cliModel(config: PiConfig) {
  const login = config.provider.startsWith("pi:");
  const local = config.provider === "local";
  const id = config.provider.replace(/^pi(?:-key)?:/, "");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !config.model?.trim() ||
      !Number.isInteger(config.contextWindow) || config.contextWindow < 8192 ||
      (!login && !local && !config.provider.startsWith("pi-key:") && !["openai", "anthropic"].includes(config.provider))) {
    throw new Error("Choose a provider and enter a model ID in Settings.");
  }
  const providers = new Map(builtinProviders().map(provider => [provider.id, provider]));
  const configured = await piProviderConfig(id => providers.get(id));
  const provider = configured.providers.get(id) ?? providers.get(id);
  const name = configured.customProviderIds.get(id) ?? id;
  const models = provider?.getModels() ?? [];
  const selected = models.find(model => model.id === config.model);
  if (!local && (!selected || !provider)) {
    throw new Error("This model is unavailable. Check Pi’s models.json and refresh Providers in Settings.");
  }
  if (login && !provider?.auth?.oauth) throw new Error("This Pi provider has no sign-in.");
  if (!local && !login && !provider?.auth?.apiKey) throw new Error("This Pi provider has no API key entry.");
  const directory = process.env.HVC_LOGIN_DIR ?? process.env.HVC_PI_HOME;
  const authFile = directory && join(directory, "auth.json");
  const stored = authFile && readConfig(authFile)[name];
  const command = piKeychainCommand(process.env.HVC_KEYCHAIN_SERVICE ?? "dev.hivevibe.code.model-key", config.provider);
  const shared = !login && !local && command && isPiKeychainReference(stored, command);
  return {
    name, models, login, provider, selected,
    definition: local ? localProvider(config) : configured.modelsConfig[name],
    authFile: login && stored?.type === "oauth" ? authFile : undefined, shared: shared ? command : undefined,
  };
}

export type CliModel = Awaited<ReturnType<typeof cliModel>>;

// Pi writes settings (including temporary compaction toggles) on RPC commands.
// Give each invocation a private settings layer. Keep the user's packages,
// trust, prompts and extensions, and project only the selected account's model.
export function preparePiLaunch(
  cwd: string, config: PiConfig, model: CliModel, args: string[], file?: string, systemPrompt?: string
) {
  const dir = mkdtempSync(join(tmpdir(), "hvc-pi-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const save = (name: string, data: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(data), { mode: 0o600, flag: "wx" });
  try {
    const home = file ? process.env.HVC_PI_HOME : undefined;
    const settings = home ? readConfig(join(home, "settings.json")) : {};
    const launch = [...args];
    const noTools = !file || (config.provider === "local" && !config.localTools);
    const quietUntrusted = launch.includes("--no-approve") || launch.includes("-na");
    if (home) {
      for (const resource of ["extensions", "skills", "prompts", "themes", "mcp.json", "npm", "git", "packages",
        "AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "SYSTEM.md", "APPEND_SYSTEM.md", "trust.json"]) {
        const path = join(home, resource);
        if (existsSync(path)) symlinkSync(path, join(dir, resource));
      }
      if (!launch.includes("--no-skills") && !launch.includes("-ns")) {
        const dirs = otherAgentSkillDirs(cwd);
        const approved = launch.includes("--approve") || launch.includes("-a") || trust(cwd, home, settings.defaultProjectTrust);
        const paths = [...(approved && !quietUntrusted ? dirs.project : []), ...dirs.user];
        for (const path of paths) if (existsSync(path)) launch.push("--skill", path);
      }
    } else {
      launch.push("--no-approve", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp");
    }
    save("settings.json", {
      ...settings, defaultProvider: model.name, defaultModel: config.model, cacheWarming: "off",
      retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    if (model.authFile && existsSync(model.authFile)) symlinkSync(model.authFile, join(dir, "auth.json"));
    if (model.shared) save("auth.json", { [model.name]: { type: "api_key", key: model.shared } });
    const privateKey = !model.login && !model.shared;
    if (model.definition || privateKey) {
      // Make the model selectable before a turn has requested Keychain access.
      // The extension replaces this non-secret marker in memory before sending.
      save("models.json", { providers: {
        [model.name]: { ...model.definition, ...(privateKey && { apiKey: "hvc-awaiting-credential" }) },
      } });
    }
    if (noTools) launch.push("--no-tools");
    if (file) launch.push("--session", resolve(file), "--session-dir", dirname(resolve(file)));
    else {
      launch.push("--no-session");
      if (systemPrompt) writeFileSync(join(dir, "SYSTEM.md"), systemPrompt, { mode: 0o600 });
    }
    launch.push("--extension", join(import.meta.dirname, "pi-extension.ts"), "--provider", model.name,
      "--model", config.model, "--thinking", config.thinkingLevel ?? "medium");
    return {
      args: launch, env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
      initialization: { quietUntrusted: quietUntrusted || !home,
        credentialProvider: privateKey ? model.name : undefined,
        sharedCredentialProvider: model.shared ? model.name : undefined },
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
