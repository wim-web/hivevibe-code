import type { AttachmentWrite, Catalog, Permission, Selection, SendOptions } from './settings.ts'
import type { RoleSettings, RoleSettingsChange } from './role-settings.ts'
import type { DelegationCommand, DelegationView } from './delegation.ts'

export type Scope = { role: 'assistant' } | { role: 'coordinator' | 'task'; project: string }

export interface Agent {
  harness: import('./providers.ts').ProviderKind
  model: string | null
}

export interface Message<Role extends 'user' | 'assistant'> {
  role: Role
  text: string
}

export type Phase = 'running' | 'answered' | 'completed' | 'cancelled' | 'failed'

export interface PendingQuestion {
  id: string
  questions: import('./host/agents/agent-adapter.ts').Question[]
}
export type QuestionValues = (string | string[])[] | null

export interface AgentTelemetry {
  subagents: {
    nativeId: string
    status: import('./host/agents/provider-subagents.ts').SubagentStatus
    title?: string
    model?: string
    effort?: string
    activity?: string
    result?: string
    messages: { id: string; role: 'user' | 'assistant'; text: string }[]
  }[]
  backgroundTasks: Pick<
    import('./host/agents/agent-adapter.ts').BackgroundTask,
    'id' | 'kind' | 'label' | 'startedAt'
  >[]
  contextWindows: Record<string, number>
  usage?: import('./host/agents/agent-adapter.ts').ContextUsage
  compaction?: import('./host/agents/agent-adapter.ts').CompactionDetails & { afterTokens?: number }
  resumeCompactionDismissed?: boolean
}

export interface Turn {
  id: number
  relay?: { requestId: string; from: 'assistant' | 'coordinator' | 'system' }
  agent: Agent
  options?: SendOptions
  prompt: Message<'user'>
  reply: Message<'assistant'> | null
  phase: Phase
  live?: {
    startedAt: number
    text?: string
    activity?: string
    question?: PendingQuestion
    telemetry?: AgentTelemetry
  }
  error: string | null
}

export const FIRST_THREAD = 'local'
export type ThreadId = string
export type TaskDelivery = 'interrupt' | 'queue'

export interface Thread {
  id: ThreadId
  turns: Turn[]
}

// Tab and overview data. Full transcripts only cross IPC when a conversation is opened.
export interface ThreadSummary {
  projectDisplay?: import('./project-registration.ts').ProjectDisplay
  readOnlyHistory?: boolean
  scope?: Scope
  relayed?: boolean
  selection?: SendOptions['selection']
  modelOverride?: Selection
  id: ThreadId
  firstPrompt: string
  latestPrompt: string
  model: string | null
  lastId: number
  phase: Phase | null
  preview: string
}

export interface TurnUpdate {
  threadId: ThreadId
  turn: Turn
  created?: ThreadSummary
}

export interface SearchHit {
  threadId: ThreadId
  turnId: number
  text: string
}

export function isActive(turn: Pick<Turn, 'phase'> | undefined) {
  return turn?.phase === 'running' || turn?.phase === 'answered'
}

export function summarize(
  id: ThreadId,
  firstPrompt: string,
  model: string | null,
  last?: Turn,
): ThreadSummary {
  const preview = last?.error || last?.reply?.text || ''
  return {
    id,
    firstPrompt: firstPrompt.trimStart().slice(0, 120),
    latestPrompt: last?.prompt.text.trimStart().slice(0, 140) ?? '',
    model: last?.agent.model ?? model,
    lastId: last?.id ?? 0,
    phase: last?.phase ?? null,
    ...(last?.relay ? { relayed: true } : {}),
    preview: preview.trimStart().slice(0, 320),
  }
}

export const MAX_INPUT = 120_000

export type CommandResult = { ok: true } | { ok: false; error: string }

export interface LifecycleBridge {
  onPhoneMode?(listener: (phone: boolean) => void): () => void
  onResume(listener: () => void): () => void
  onQuitRequest(listener: (request: number) => void): () => void
  respondToQuit(request: number, stop: boolean): Promise<void>
}

export interface UsageWindow {
  label: string
  remaining: number
  observedAt: string
  resetsAt?: string
  freshness: 'current' | 'stale' | 'expired'
}

export interface UsageAccount {
  provider: 'codex' | 'claude'
  profiles: string[]
  selected: boolean
  status: 'ok' | 'waiting' | 'unconfigured' | 'error' | 'collecting' | 'disabled'
  retryAt?: string
  windows: UsageWindow[]
}

export type UsageSnapshot = { accounts: UsageAccount[] } | { error: string }

export interface ThreadBridge {
  projects?: import('./project-registration.ts').ProjectRegistration
  providers?: import('./providers.ts').ProviderBridge
  list(): Promise<ThreadSummary[]>
  create(scope?: Scope): Promise<ThreadSummary>
  attachment?(write: AttachmentWrite): Promise<string>
  catalog?(): Promise<Catalog>
  usage?(): Promise<UsageSnapshot>
  roleSettings?(): Promise<RoleSettings>
  updateRoleSettings?(change: RoleSettingsChange): Promise<RoleSettings>
  setThreadModel?(threadId: ThreadId, selection: Selection | null): Promise<CommandResult>
  consult?(threadId: ThreadId): Promise<void>
  delegations?(): Promise<DelegationView>
  onDelegations?(listener: (view: DelegationView) => void): () => void
  respond?(action: DelegationCommand): Promise<CommandResult>
  read(threadId: ThreadId): Promise<Thread>
  search(query: string): Promise<SearchHit[]>
  send(
    threadId: ThreadId,
    text: string,
    after: number,
    options?: SendOptions,
    temporaryPermission?: Permission,
    messageId?: string,
    delivery?: TaskDelivery,
  ): Promise<CommandResult>
  answer?(
    threadId: ThreadId,
    turnId: number,
    requestId: string,
    values: QuestionValues,
  ): Promise<CommandResult>
  stop(threadId: ThreadId, turnId: number): Promise<CommandResult>
  onTurn(listener: (update: TurnUpdate) => void): () => void
}
