import { AgentError } from "./agent-exec.ts";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const named = (provider: unknown, prefix: string) => typeof provider === "string" && provider.length === prefix.length + 36 &&
  provider.startsWith(prefix) && uuid.test(provider.slice(prefix.length));
export const isNamedClaude = (provider: unknown) => named(provider, "claude:");
export const isNamedCodex = (provider: unknown) => named(provider, "codex:");

export type AgentKind = "codex" | "claude" | "copilot" | "opencode";

/** The adapter kind for a provider instance from the app. */
export function agentProviderKind(provider: unknown): AgentKind | undefined {
  if (["codex", "claude", "copilot", "opencode"].includes(provider as string)) return provider as AgentKind;
  if (isNamedClaude(provider)) return "claude";
  if (isNamedCodex(provider)) return "codex";
}

/** An account added beside the agent's own runs only with its own home folder, never the agent's default one. */
export function requireAccountHome(provider: string, home: unknown) {
  if (typeof home === "string" && home.trim()) return;
  if (isNamedClaude(provider)) {
    throw new AgentError("invalid_home", "Choose a CLAUDE_CONFIG_DIR path for this Claude account.");
  }
  if (isNamedCodex(provider)) {
    throw new AgentError("invalid_home", "Choose a CODEX_HOME path for this Codex account.");
  }
}
