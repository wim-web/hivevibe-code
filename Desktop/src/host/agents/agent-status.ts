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
