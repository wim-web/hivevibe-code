import { validOptions, type SendOptions } from '../settings.ts'
import { isActive, summarize, MAX_INPUT, type CommandResult, type Thread, type Turn } from '../thread.ts'
import { ConversationError, type Harness } from './harness.ts'
import type { ThreadHistory } from './history.ts'
import type { Decide, TurnEvent } from './kernel.ts'

const storageError = '会話を保存できませんでした。空き容量と保存先を確認してください。'
const rejected: CommandResult = {
  ok: false,
  error: '会話の状態が変わりました。最新の発言を確認してください。',
}

export class Conversation {
  private readonly history: ThreadHistory
  private readonly decide: Decide
  private readonly harness: Harness
  private readonly publish: (turn: Turn) => void
  private readonly pending = new Set<Promise<void>>()
  private last: Turn | undefined
  private active?: AbortController
  private unsaved = false
  private closing = false

  constructor(history: ThreadHistory, decide: Decide, harness: Harness, publish: (turn: Turn) => void) {
    this.history = history
    this.decide = decide
    this.harness = harness
    this.publish = publish
    this.last = history.latest()
    if (this.last && isActive(this.last)) {
      this.advance(this.last.id, 'stop', { error: '前回の終了時に中断しました。' })
    }
  }

  get scope() {
    return this.history.scope
  }

  get running() {
    return isActive(this.last)
  }

  summary() {
    return {
      ...summarize(this.history.id, this.history.firstPrompt(), this.history.lastModel(), this.last),
      scope: this.history.scope,
      selection: this.last?.options?.selection,
    }
  }

  read(): Thread {
    const thread = this.history.read()
    if (this.unsaved && this.last) thread.turns[thread.turns.length - 1] = this.last
    return thread
  }

  send(text: string, after: number, options?: SendOptions): CommandResult {
    if (options !== undefined && !validOptions(options))
      return { ok: false, error: '添付または送信設定を確認してください。' }
    if (typeof text !== 'string' || (!text.trim() && !options?.files.length) || text.length > MAX_INPUT) {
      return { ok: false, error: '1〜120,000文字で入力してください。' }
    }
    if (this.closing || after !== (this.last?.id ?? 0)) return rejected
    const id = after + 1
    const phase = this.decide(this.last, id, 'start')
    if (!phase) return rejected
    const turn: Turn = {
      id,
      phase,
      ...(options ? { options } : {}),
      agent: { harness: this.harness.name, model: null },
      prompt: { role: 'user', text },
      reply: null,
      error: null,
    }
    let session
    try {
      if (this.unsaved && this.last) this.history.save(this.last)
      session = this.history.session()
      this.history.save(turn)
    } catch {
      return { ok: false, error: storageError }
    }
    this.unsaved = false
    this.last = turn
    this.active = new AbortController()
    this.publish(turn)
    const task = this.run(turn, session, this.active.signal)
    this.pending.add(task)
    void task.finally(() => this.pending.delete(task))
    return { ok: true }
  }

  private async run(turn: Turn, session: Uint8Array | undefined, signal: AbortSignal) {
    const id = turn.id
    try {
      const context = await this.harness.run({
        prompt: turn.prompt.text,
        options: turn.options,
        scope: this.history.scope,
        session,
        signal,
        progress: ({ type, text, model }) => {
          this.advance(id, type, {
            reply: text ? { role: 'assistant', text } : null,
            agent: { harness: this.harness.name, model },
          })
        },
      })
      if (!this.advance(id, 'settle', {}, context)) {
        this.advance(id, 'fail', { error: 'Piから返答が届きませんでした。' })
      }
    } catch (error) {
      this.advance(id, 'fail', {
        error: error instanceof ConversationError ? error.message : 'Piとの接続が切れました。',
      })
    }
  }

  private advance(
    id: number,
    event: Exclude<TurnEvent, 'start'>,
    changes: Partial<Pick<Turn, 'reply' | 'agent' | 'error'>>,
    session?: Uint8Array,
  ) {
    const phase = this.decide(this.last, id, event)
    if (!this.last || !phase) return false
    let next = { ...this.last, ...changes, phase }
    try {
      this.history.save(next, session)
    } catch {
      const failed = this.decide(this.last, id, 'fail')
      if (!failed) return false
      next = { ...next, phase: failed, error: storageError }
      this.unsaved = true
      this.active?.abort()
    }
    this.last = next
    // The first event and explicit transcript reads already carry the attachments.
    // Avoid cloning megabytes of file contents for each text delta.
    this.publish(next.options?.files.length ? { ...next, options: undefined } : next)
    return true
  }

  stop(id: number): CommandResult {
    if (!this.advance(id, 'stop', {})) return rejected
    this.active?.abort()
    return { ok: true }
  }

  async close() {
    this.closing = true
    if (this.last && isActive(this.last)) this.stop(this.last.id)
    await Promise.all(this.pending)
  }
}
