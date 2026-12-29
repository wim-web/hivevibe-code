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
import { LiveQuestions } from './live-questions.ts'
import { settleTelemetry } from './agent-telemetry.ts'
import type { ThreadHistory } from './history.ts'
import type { Decide, TurnEvent } from './kernel.ts'
import { possibleControlObject } from './proposals.ts'

const storageError = '会話を保存できませんでした。空き容量と保存先を確認してください。'
const rejected: CommandResult = {
  ok: false,
  error: '会話の状態が変わりました。最新の発言を確認してください。',
}

function publicProgress(text: string) {
  let fence: { start: number; body: number; marker: string; json: boolean } | undefined
  for (const line of text.matchAll(/^[ \t]*(`+|~+|\{)([^\r\n]*)/gm)) {
    const marker = line[1]!
    const info = line[2]!.trim().toLowerCase()
    const end = line.index + line[0].length
    if (fence) {
      if (!info && marker[0] === fence.marker[0]) {
        const closed = marker.length >= fence.marker.length
        if (
          (closed || end === text.length) &&
          fence.json &&
          !text.slice(end).trim() &&
          possibleControlObject(text.slice(fence.body, line.index))
        )
          return text.slice(0, fence.start).trimEnd()
        if (closed) fence = undefined
      }
    } else if (marker === '{') {
      if (possibleControlObject(text.slice(line.index))) return text.slice(0, line.index).trimEnd()
    } else if (marker.length >= 3) {
      if (end === text.length && 'json'.startsWith(info)) return text.slice(0, line.index).trimEnd()
      fence = { start: line.index, body: end, marker, json: !info || info === 'json' }
    } else if (!info && end === text.length) return text.slice(0, line.index).trimEnd()
  }
  if (fence?.json && possibleControlObject(text.slice(fence.body)))
    return text.slice(0, fence.start).trimEnd()
  return text
}

export interface Invocation {
  relay?: Turn['relay']
  policy: RunPolicy
  admitted(): void
  projectReply(raw: string, questions?: string): string
  onHarnessExit(turn: Turn, uncertain?: boolean): void
}

export class Conversation {
  private readonly history: ThreadHistory
  private readonly decide: Decide
  private readonly harness: Harness
  private readonly publish: (turn: Turn) => void
  private readonly pending = new Set<Promise<void>>()
  private readonly questions = new LiveQuestions(() => {
    if (this.last?.live && this.last.live.question !== this.questions.current) {
      this.broadcast({ ...this.last, live: { ...this.last.live, question: this.questions.current } })
    }
  })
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
    if (this.last && (this.unsaved || this.last.live)) thread.turns[thread.turns.length - 1] = this.last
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
    turn.live = { startedAt: Date.now() }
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
        threadId: this.history.id,
        prompt: turn.prompt.text,
        history: () => this.read().turns.filter((t) => t.id < id && t.phase === 'completed'),
        options: turn.options,
        scope: this.history.scope,
        policy: invocation?.policy,
        session,
        signal,
        ask: (questions, requestSignal) =>
          this.last?.id === id && this.last.live
            ? this.questions.ask(questions, requestSignal ? AbortSignal.any([signal, requestSignal]) : signal)
            : Promise.resolve({ status: 'cancelled' }),
        progress: (event) => {
          if (signal.aborted || this.last?.id !== id) return
          const { type, text, model } = event
          const agent = { harness: turn.agent.harness, model }
          if (type === 'reply' && invocation) {
            proposal = event
            return
          }
          const reply = text ? { role: 'assistant' as const, text } : null
          if (type === 'update') {
            if (!this.last.live) return
            const live = {
              ...this.last.live,
              activity: event.activity,
              text: invocation ? publicProgress(text) || undefined : undefined,
            }
            const telemetry = event.telemetry ?? this.last.telemetry
            if (!invocation && (this.last.reply?.text !== reply?.text || this.last.agent.model !== model))
              this.advance(id, type, { live, reply, agent, ...(telemetry && { telemetry }) })
            else if (
              this.last.live.activity !== live.activity ||
              this.last.telemetry !== telemetry ||
              this.last.live.text !== live.text ||
              this.last.agent.model !== model
            )
              this.broadcast({ ...this.last, live, agent, ...(telemetry && { telemetry }) })
            return
          }
          this.advance(id, type, {
            reply,
            agent,
            ...(event.telemetry && { telemetry: event.telemetry }),
          })
        },
      })
      if (invocation && proposal && !signal.aborted && this.last?.id === id && this.running) {
        const text = invocation.projectReply(proposal.text, proposal.questions)
        this.advance(id, 'reply', {
          reply: text ? { role: 'assistant', text } : null,
          agent: { harness: turn.agent.harness, model: proposal.model },
          ...(proposal.telemetry && { telemetry: proposal.telemetry }),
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
    changes: Partial<Pick<Turn, 'reply' | 'agent' | 'error' | 'live' | 'telemetry'>>,
    session?: Uint8Array,
  ) {
    const phase = this.decide(this.last, id, event, changes.reply?.text)
    if (!this.last || !phase) return false
    let next = { ...this.last, ...changes, phase }
    if (next.phase !== 'running') {
      const settled = settleTelemetry(next.telemetry, next.phase)
      if (settled) next.telemetry = settled
      else delete next.telemetry
    }
    try {
      this.history.save(next, session)
    } catch {
      const failed = this.decide(this.last, id, 'fail')
      if (!failed) return false
      next = { ...next, phase: failed, error: storageError }
      const settled = settleTelemetry(next.telemetry, next.phase)
      if (settled) next.telemetry = settled
      else delete next.telemetry
      this.unsaved = true
      this.active?.abort()
    }
    if (next.phase !== 'running') delete next.live
    this.broadcast(next)
    if (!next.live) this.questions.cancel()
    return true
  }

  private broadcast(next: Turn) {
    this.last = next
    // The first event and explicit transcript reads already carry the attachments.
    // Avoid cloning megabytes of file contents for each text delta.
    this.publish(next.options?.files.length ? { ...next, options: undefined } : next)
  }

  answer(turnId: number, requestId: string, values: unknown): CommandResult {
    if (this.last?.id !== turnId || !this.last.live || !this.questions.answer(requestId, values))
      return rejected
    return { ok: true }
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
    await this.harness.release?.(this.history.id)
  }
}
