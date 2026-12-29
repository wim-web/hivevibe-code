// The types of the contract between agent-worker.ts and an agent's adapter (codex-agent.ts, claude-agent.ts,
// copilot-agent.ts, opencode-agent.ts). agent-worker.ts describes what each member means. This module holds types
// only, so nothing loads it at run time.

/** T3 Code's runtime modes. */
export type Permission = "supervised" | "autoAcceptEdits" | "auto" | "fullAccess";

/** One of the thread's MCP servers, as the worker hands it to the agent. */
export interface McpServerEntry {
  name: string;
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

/** Settings › Providers for the agent, and the environment it runs with. */
export interface AgentRuntime {
  namedClaude?: boolean;
  binaryPath?: string;
  launchArgs?: string;
  home?: string;
  autoCompactWindow?: string;
  idleCompaction?: string;
  serverUrl?: string;
  serverPassword?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ApprovalRequest {
  tool: string;
  details: string;
  title?: string;
  reason?: string;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  header: string;
  prompt: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionAnswer {
  questionID?: string;
  text?: string;
  selected?: string[];
}

export interface QuestionResult {
  status: string;
  answers?: QuestionAnswer[];
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens?: number;
  autoCompactThreshold?: number;
  promptCacheTtlMs?: number;
  promptCacheExpiresAt?: number;
}

export interface CompactionDetails {
  beforeTokens?: number;
  idleAge?: string;
  ignored?: boolean;
}

export interface BackgroundTask {
  id: string;
  kind: "command" | "monitor";
  label: string;
  startedAt: number;
  command?: string;
  outputFile?: string;
}

export type NoticeLevel = "info" | "warning" | "error";

/** What an adapter calls on the worker. */
export interface AgentHost {
  saveSession(id: string): void;
  approve(request: ApprovalRequest): Promise<boolean>;
  ask(questions: Question[], signal?: AbortSignal): Promise<QuestionResult>;
  notice(level: NoticeLevel, text: string): void;
  contextUsage(usage: ContextUsage | undefined): void;
  contextCompaction(afterTokens?: number, details?: CompactionDetails): void;
  resumeCompactionDismissed(): void;
  contextWindow(model: string, tokens: number): void;
  /** The state of one of the agent's own subagents (provider-subagents.ts). */
  subagent(state: Record<string, unknown>): void;
  subagentMessage(message: { nativeId: string; id: string; role: "user" | "assistant"; text: string }): void;
  subagentActivity(activity: { nativeId: string; text: string }): void;
  backgroundTasks(tasks: BackgroundTask[]): void;
}

export interface AgentOpenOptions {
  instructions?: string;
  resumeInstructions?: string;
  privateTurn?: boolean;
  readOnly?: boolean;
  spawned?(pid: number): void;
  onFileChange?(path: string): void;
  signal?: AbortSignal;
  cwd: string;
  model: string;
  effort?: string;
  modelOptions?: Record<string, unknown>;
  interactionMode?: string;
  permission: Permission;
  session?: string;
  mcp?: McpServerEntry[];
  runtime?: AgentRuntime;
  contextWindows?: Record<string, number>;
  host: AgentHost;
}

export interface TurnImage {
  mimeType: string;
  data: string;
}

/** The part of a turn's text the user typed, where `$name` names a skill. */
export interface Mentions {
  from: number;
  to: number;
}

export interface TurnInput {
  context?: string;
  text: string;
  images?: TurnImage[];
  mentions?: Mentions;
  onText(reply: string): void;
  /** Commit a completed reply while the agent stays connected for background work. */
  onBackground?(reply: string, cursor?: string): void;
  onActivity(label: string): void;
  signal: AbortSignal;
}

export interface TurnResult {
  text: string;
  progress?: string;
  error?: string;
  cursor?: string;
  asyncQuestions?: Question[];
}

export interface SteerInput {
  text: string;
  /** The user explicitly asked to interrupt in-flight tool calls where supported. */
  interrupt?: boolean;
  images?: TurnImage[];
  mentions?: Mentions;
  onAccepted?(precedingText: string): boolean | void;
}

export interface ForkBoundary {
  session: string;
  cursor?: string;
  latest: boolean;
  next?: string;
}

export interface AgentSkill {
  name: string;
  path?: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  scope?: string;
  enabled?: boolean;
  userInvocable?: boolean;
  userInvocationOnly?: boolean;
}

export interface AgentCommand {
  name: string;
  description?: string;
  builtin?: boolean;
}

/** What an adapter's `open` returns. */
export interface AgentSession {
  supportsImages: boolean;
  skills?: AgentSkill[];
  commands?: AgentCommand[];
  contextWindow?: number;
  readonly lostSession?: boolean;
  turn(input: TurnInput): Promise<TurnResult>;
  steer?(input: SteerInput): Promise<boolean>;
  fork?(boundary: ForkBoundary): Promise<boolean>;
  compacts?(text: string): boolean;
  stopSubagent?(nativeId: string): Promise<boolean>;
  stopBackgroundWork?(): Promise<boolean>;
  freshSession?(): Promise<void>;
  prepare?(): Promise<void> | undefined;
  close(): Promise<void>;
}

/** An adapter module's `open`. The second argument replaces timings and programs in tests. */
export type OpenAgent = (options: AgentOpenOptions, overrides?: Record<string, unknown>) => Promise<AgentSession>;
