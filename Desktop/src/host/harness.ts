export interface Progress {
  type: 'update' | 'reply'
  text: string
  model: string | null
}

export interface Harness {
  readonly name: 'pi'
  run(input: {
    prompt: string
    session: Uint8Array | undefined
    signal: AbortSignal
    progress: (update: Progress) => void
  }): Promise<Uint8Array>
}

// Only these messages may cross the IPC boundary. Raw CLI errors can contain credentials.
export class ConversationError extends Error {}
