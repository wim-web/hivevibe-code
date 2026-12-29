import type { AgentTelemetry, Scope, Turn } from '../thread.ts'
import type { Question, QuestionResult } from './agents/agent-adapter.ts'
import type { Permission, Selection, SendOptions } from '../settings.ts'
import type { MemoryReadResult } from './memory.ts'
export interface Progress {
  type: 'update' | 'reply'
  text: string
  telemetry?: AgentTelemetry
  activity?: string
  questions?: string
  model: string | null
}

export type SteerStatus = 'received' | 'rejected' | 'uncertain'
export type Steer = (
  instruction: { messageId: string; text: string; version: number; temporaryPermission?: Permission },
  receipt: (status: SteerStatus) => void,
) => boolean

export interface RunPolicy {
  system: string
  turnContext?: string
  directory?: string
  readOnly: boolean
  readMemory?(target: unknown): MemoryReadResult
  authorize(
    tool: string,
    target: string,
    content: string,
    signal: AbortSignal,
    model?: Selection,
  ): Promise<boolean>
  spawned?(pid: number): void
  started?(steer?: Steer): void
  nativeStarted?(revoke: () => void): void
  approveNative?(tool: string, details: string, signal: AbortSignal): Promise<boolean>
  onFileChange?(path: string): void
}

export interface Harness {
  readonly name: 'pi'
  current?(): Selection | undefined
  generation?(id: string): number
  release?(threadId: string): Promise<void>
  close?(): Promise<void>
  run(input: {
    threadId?: string
    ask?(questions: Question[], signal?: AbortSignal): Promise<QuestionResult>
    history?: () => Turn[]
    prompt: string
    options?: SendOptions
    scope?: Scope
    policy?: RunPolicy
    session: Uint8Array | undefined
    signal: AbortSignal
    progress: (update: Progress) => void
  }): Promise<Uint8Array>
}

// Only these messages may cross the IPC boundary. Raw CLI errors can contain credentials.
export class ConversationError extends Error {}

export class UnconfirmedStart extends ConversationError {
  constructor(detail = '') {
    super(detail + '担当がこの依頼を開始したか確認できません。実行状況を確認してから再開してください。')
  }
}

export function activityLabel(label: string) {
  const line = label.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (
    /\b(bearer|authorization|password|access.token|api.key)\b|[\w_]*(?:TOKEN|PASSWORD|SECRET|KEY)\s*=|sk-[\w-]{16}/i.test(
      line,
    )
  )
    return 'ツールを実行中'
  return line.slice(0, 240)
}
