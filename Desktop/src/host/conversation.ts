import { validOptions, type SendOptions } from '../settings.ts'
import { providerKind } from '../providers.ts'
import { isActive, summarize, MAX_INPUT, type CommandResult, type Thread, type Turn } from '../thread.ts'
import {
  ConversationError,
  UnconfirmedStart,
  type Harness,
  type Progress,
  type RunPolicy,
} from './harness.ts'
import type { ThreadHistory } from './history.ts'
import type { Decide, TurnEvent } from './kernel.ts'

const storageError = '会話を保存できませんでした。空き容量と保存先を確認してください。'
const rejected: CommandResult = {
  ok: false,
  error: '会話の状態が変わりました。最新の発言を確認してください。',
}

export interface Invocation {
  relay?: Turn['relay']
  policy: RunPolicy
  admitted(): void
  projectReply(raw: string): string
  onHarnessExit(turn: Turn, uncertain?: boolean): void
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

  session() {
    return this.history.session()
  }

  at(id: number) {
    return this.last?.id === id ? this.last : this.history.at(id)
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

  send(text: string, after: number, options?: SendOptions, invocation?: Invocation): CommandResult {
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
      ...(invocation?.relay ? { relay: invocation.relay } : {}),
      ...(options ? { options } : {}),
      agent: { harness: providerKind(options?.selection?.provider), model: null },
      prompt: { role: 'user', text },
      reply: null,
      error: null,
    }
    let session
    try {
      if (this.unsaved && this.last) this.history.save(this.last)
      session = this.history.session()
      this.history.save(turn, undefined, invocation?.admitted)
    } catch {
      return { ok: false, error: storageError }
    }
    this.unsaved = false
    this.last = turn
    this.active = new AbortController()
    this.publish(turn)
    const task = this.run(turn, session, this.active.signal, invocation)
    this.pending.add(task)
    void task.finally(() => this.pending.delete(task))
    return { ok: true }
  }

  private async run(
    turn: Turn,
    session: Uint8Array | undefined,
    signal: AbortSignal,
    invocation?: Invocation,
  ) {
    const id = turn.id
    let proposal: Progress | undefined
    let uncertain = false
    try {
      const context = await this.harness.run({
        prompt: turn.prompt.text,
        history: () => this.read().turns.filter((t) => t.id < id && t.phase === 'completed'),
        options: turn.options,
        scope: this.history.scope,
        policy: invocation?.policy,
        session,
        signal,
        progress: (event) => {
          const { type, text, model } = event
          if (invocation) {
            if (type === 'reply') proposal = event
            return
          }
          this.advance(id, type, {
            reply: text ? { role: 'assistant', text } : null,
            agent: { harness: turn.agent.harness, model },
          })
        },
      })
      if (invocation && proposal && !signal.aborted && this.last?.id === id && this.running) {
        const text = invocation.projectReply(proposal.text)
        this.advance(id, 'reply', {
          reply: text ? { role: 'assistant', text } : null,
          agent: { harness: turn.agent.harness, model: proposal.model },
        })
      }
      if (!this.advance(id, 'settle', {}, context)) {
        this.advance(id, 'fail', {
          error: 'モデルから返答が届きませんでした。接続先と実行状況を確認してください。',
        })
      }
    } catch (error) {
      uncertain = error instanceof UnconfirmedStart
      this.advance(id, 'fail', {
        error: error instanceof ConversationError ? error.message : 'モデルとの接続が切れました。',
      })
    } finally {
      if (invocation && this.last?.id === id) invocation.onHarnessExit(this.last, uncertain)
    }
  }

  private advance(
    id: number,
    event: Exclude<TurnEvent, 'start'>,
    changes: Partial<Pick<Turn, 'reply' | 'agent' | 'error'>>,
    session?: Uint8Array,
  ) {
    const phase = this.decide(this.last, id, event, changes.reply?.text)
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
