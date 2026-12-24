import type { PiBlock } from "./pi-session.ts";

// The subset of Pi's JSONL and extension messages consumed by the worker.
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface PiModel {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  provider: string;
  input: string[];
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  contextWindow: number;
  inputLimits?: { images?: { maxPerMessage?: number } };
}

export interface PiProvider {
  id: string;
  name: string;
  defaultModel?: string;
  oauth?: { name: string };
  apiKey?: { name: string; keyOnly: boolean };
  models: PiModel[];
}

export interface OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  enterpriseUrl?: string;
}
export interface ApiKeyCredential {
  type: "api_key";
  key?: string;
  env?: Record<string, string>;
}
export type Credential = ApiKeyCredential | OAuthCredential;
export type AuthEvent =
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "auth_url"; url: string }
  | { type: "device_code"; verificationUri: string; userCode: string }
  | { type: "progress" };
export interface AuthPrompt {
  type: "select" | "secret" | "text" | "manual_code";
  message: string;
  placeholder?: string;
  options?: { id: string; label: string }[];
  signal?: AbortSignal;
}
export interface AuthInteraction {
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
  signal: AbortSignal;
}

export interface ImageContent { type: "image"; data: string; mimeType: string }
export interface AssistantMessage {
  role: "assistant";
  content: ({ type: "text"; text: string } | { type: "thinking"; thinking: string } | { type: "toolCall" } | ImageContent)[];
  usage?: { totalTokens?: number };
  stopReason?: string;
  errorMessage?: string;
}
export type AgentMessage = AssistantMessage | { role: "user" | "toolResult" | "custom"; content: string | PiBlock[] };
export type AgentSessionEvent =
  | { type: "message_update"; message: AgentMessage; assistantMessageEvent: { type: string } }
  | { type: "message_start" | "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolName: string; args: unknown }
  | { type: "compaction_end"; result?: { estimatedTokensAfter?: number } }
  | { type: "agent_start" | "agent_end" | "compaction_start" | "agent_settled" };
