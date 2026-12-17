import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { claudeSignInUnsetEnv } from "./agent-exec.ts";
import { agentProviderKind, isNamedClaude, requireAccountHome } from "./agent-provider.ts";
import type { AgentRuntime } from "./agent-adapter.ts";

export interface StatusOptionInput {
  id?: unknown;
  label?: unknown;
  description?: unknown;
  type?: unknown;
  currentValue?: unknown;
  options?: StatusOptionInput[];
}

export interface StatusModelInput {
  id?: unknown;
  name?: unknown;
  efforts?: unknown[];
  defaultEffort?: unknown;
  options?: StatusOptionInput[];
  isDefault?: unknown;
}

export type StatusInput = {
  models?: StatusModelInput[];
  installed?: unknown;
  version?: unknown;
  executablePath?: unknown;
  auth?: string;
  authLabel?: unknown;
  supportsLimits?: unknown;
  error?: unknown;
  [key: string]: unknown;
};

export interface AgentStatusOptions {
  runtime: AgentRuntime;
  cwd: string;
  provider: string;
}

export interface AgentStatusModule {
  status(options: AgentStatusOptions): Promise<StatusInput>;
  readLimits(options: AgentStatusOptions): Promise<StatusInput>;
  readCloudEnvironments?(options: AgentStatusOptions): Promise<StatusInput>;
}

interface AgentConfig {
  provider: string;
  binaryPath?: unknown;
  launchArgs?: unknown;
  home?: unknown;
  serverUrl?: unknown;
  serverPassword?: unknown;
}

interface ErrorLike {
  code?: string;
  message?: string;
}

interface StatusCommand {
  type: "status" | "limits" | "codexEnvironments";
  cancelOnDisconnect?: unknown;
  agents?: AgentConfig[];
}

// Checks the agents' own programs for Settings › Providers and the model pickers, as T3 Code's provider status
// checks do: whether each is installed, its version, whether it is signed in, and its models. Never sends a prompt.
// A status or limits request takes the same configured agents. Each reports as it finishes, followed by done.

const modules = {
  codex: "./codex-agent.ts",
  claude: "./claude-agent.ts",
  copilot: "./copilot-agent.ts",
  opencode: "./opencode-agent.ts",
};
const timeoutMs = 45_000;

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const emit = (event: Record<string, unknown>) => write(JSON.stringify(event) + "\n");

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
// A password is taken as typed.
const secret = (value: unknown) => typeof value === "string" && value ? value : undefined;

function optionLabel(option: StatusOptionInput | undefined) {
  if (typeof option?.id !== "string" || !option.id || typeof option.label !== "string") return;
  return { id: option.id, label: option.label, description: text(option.description) };
}

function modelOption(option: StatusOptionInput) {
  const label = optionLabel(option);
  if (!label) return;
  if (option.type === "boolean") {
    const currentValue = typeof option.currentValue === "boolean" ? option.currentValue : undefined;
    return { ...label, type: "boolean", currentValue };
  }
  if (option.type !== "select" || !Array.isArray(option.options)) return;
  const choices = option.options.map(optionLabel).filter(Boolean);
  if (!choices.length) return;
  const currentValue = typeof option.currentValue === "string" ? option.currentValue : undefined;
  return { ...label, type: "select", options: choices, currentValue };
}

function cleaned(result: StatusInput | undefined) {
  const models = Array.isArray(result?.models) ? result.models.flatMap((model) => {
    const id = text(model?.id);
    if (!id) return [];
    const efforts = Array.isArray(model.efforts) ? model.efforts.filter((effort) => typeof effort === "string") : undefined;
    const options = Array.isArray(model.options) ? model.options.map(modelOption).filter(Boolean) : undefined;
    return [{
      id,
      name: text(model.name) ?? id,
      ...(efforts?.length && { efforts }),
      ...(text(model.defaultEffort) && { defaultEffort: text(model.defaultEffort) }),
      ...(options?.length && { options }),
      ...(model.isDefault === true && { isDefault: true }),
    }];
  }) : [];
  return {
    installed: result?.installed === true,
    version: text(result?.version),
    executablePath: typeof result?.executablePath === "string" ? result.executablePath : undefined,
    auth: ["authenticated", "unauthenticated"].includes(result?.auth!) ? result!.auth : "unknown",
    authLabel: text(result?.authLabel),
    ...(result?.supportsLimits === true && { supportsLimits: true }),
    models,
    error: text(result?.error),
  };
}

async function check(
  { provider, binaryPath, launchArgs, home, serverUrl, serverPassword }: AgentConfig,
  type: StatusCommand["type"]
): Promise<StatusInput> {
  const kind = agentProviderKind(provider);
  // OpenCode's settings are a binary path, and a server URL and its password for a server it does not start.
  const runtime: AgentRuntime = kind === "opencode"
    ? { binaryPath: text(binaryPath), serverUrl: text(serverUrl), serverPassword: secret(serverPassword), env: process.env }
    : { namedClaude: isNamedClaude(provider), binaryPath: text(binaryPath), launchArgs: text(launchArgs),
      home: text(home), env: process.env };
  requireAccountHome(provider, runtime.home);
  const override = process.env.HVC_TEST_AGENT_STATUS;
  const module: AgentStatusModule = await import(override ? pathToFileURL(override).href : modules[kind!]);
  const options = { runtime, cwd: process.env.HOME || homedir(), provider };
  if (type === "limits") return module.readLimits(options);
  if (type === "codexEnvironments") {
    if (kind !== "codex" || !module.readCloudEnvironments) return { error: "unavailable" };
    // Match exec --cloud, which uses the selected account without local app-server overrides.
    runtime.launchArgs = undefined;
    return module.readCloudEnvironments(options);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<StatusInput>((resolve) => {
    timer = setTimeout(() => resolve({ installed: true, auth: "unknown", models: [],
      error: "The provider did not answer in time." }), timeoutMs);
  });
  try {
    return await Promise.race([module.status(options), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
// Exiting runs the adapters' process-group cleanup, including when the app quits during a probe.
const stop = () => process.exit(0);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
input.once("line", async (line: string) => {
  let command: StatusCommand | undefined;
  try { command = JSON.parse(line); } catch { /* handled below */ }
  if (command?.cancelOnDisconnect) input.once("close", stop);
  const type = command?.type;
  const agents = Array.isArray(command?.agents) ? command.agents.filter(agent => agentProviderKind(agent?.provider)) : [];
  await Promise.all(agents.map(async (agent) => {
    if (type !== "limits" && type !== "status" && type !== "codexEnvironments") return;
    let result: Record<string, unknown>;
    try {
      const reading = await check(agent, type);
      result = type === "status" ? cleaned(reading) : reading;
    } catch (error) {
      result = type !== "status" ? { error: "unavailable" }
        : cleaned({ installed: (error as ErrorLike | undefined)?.code !== "invalid_home", error: (error as ErrorLike | undefined)?.message || "Could not check the provider." });
    }
    const signIn = type === "status" && result?.executablePath && isNamedClaude(agent.provider) ? { signInUnsetEnv: claudeSignInUnsetEnv } : {};
    emit({ ...result, ...signIn, type: type === "status" ? "agentStatus" : type, provider: agent.provider });
  }));
  input.off("close", stop);
  input.close();
  write(JSON.stringify({ type: "done" }) + "\n", stop);
});
