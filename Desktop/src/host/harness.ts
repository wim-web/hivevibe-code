import type { Scope, Turn } from '../thread.ts'
import type { Permission, Selection, SendOptions } from '../settings.ts'
import type { MemoryReadResult } from './memory.ts'
export interface Progress {
  type: 'update' | 'reply'
  text: string
  model: string | null
}

export type SteerStatus = 'received' | 'rejected' | 'uncertain'
export type Steer = (
  instruction: { messageId: string; text: string; version: number; temporaryPermission?: Permission },
  receipt: (status: SteerStatus) => void,
) => boolean

export interface RunPolicy {
  system: string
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
  onFileChange?(path: string): void
}

export interface Harness {
  readonly name: 'pi'
  current?(): Selection | undefined
  generation?(id: string): number
  run(input: {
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
