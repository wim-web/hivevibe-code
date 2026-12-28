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

export interface Thread {
  id: 'local'
  turns: Turn[]
}

export function isActive(turn: Turn | undefined) {
  return turn?.phase === 'running' || turn?.phase === 'answered'
}

export const MAX_INPUT = 120_000

export type CommandResult = { ok: true } | { ok: false; error: string }

export interface ThreadBridge {
  read(): Promise<Thread>
  send(text: string, after: number): Promise<CommandResult>
  stop(id: number): Promise<CommandResult>
  onTurn(listener: (turn: Turn) => void): () => void
}
