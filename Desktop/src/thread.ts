export interface Agent {
  harness: 'pi'
  model: string | null
}

export interface Message<Role extends 'user' | 'assistant'> {
  role: Role
  text: string
}

export type Phase = 'running' | 'answered' | 'completed' | 'cancelled' | 'failed'

export interface Turn {
  id: number
  agent: Agent
  prompt: Message<'user'>
  reply: Message<'assistant'> | null
  phase: Phase
  error: string | null
}

export const FIRST_THREAD = 'local'
export type ThreadId = string

export interface Thread {
  id: ThreadId
  turns: Turn[]
}

// Tab and overview data. Full transcripts only cross IPC when a conversation is opened.
export interface ThreadSummary {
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
    preview: preview.trimStart().slice(0, 320),
  }
}

export const MAX_INPUT = 120_000

export type CommandResult = { ok: true } | { ok: false; error: string }

export interface LifecycleBridge {
  onResume(listener: () => void): () => void
  onQuitRequest(listener: (request: number) => void): () => void
  respondToQuit(request: number, stop: boolean): Promise<void>
}

export interface ThreadBridge {
  list(): Promise<ThreadSummary[]>
  create(): Promise<ThreadSummary>
  read(threadId: ThreadId): Promise<Thread>
  search(query: string): Promise<SearchHit[]>
  send(threadId: ThreadId, text: string, after: number): Promise<CommandResult>
  stop(threadId: ThreadId, turnId: number): Promise<CommandResult>
  onTurn(listener: (update: TurnUpdate) => void): () => void
}
