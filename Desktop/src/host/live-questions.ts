import { randomUUID } from 'node:crypto'
import type { PendingQuestion } from '../thread.ts'
import type { Question, QuestionAnswer, QuestionResult } from './agents/agent-adapter.ts'

function short(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4000
}

function publicQuestions(input: Question[]): Question[] | undefined {
  if (!Array.isArray(input) || !input.length || input.length > 12) return
  const questions: Question[] = []
  for (const q of input) {
    if (!q || !short(q.prompt) || !q.prompt.trim() || !short(q.header) || ('isSecret' in q && q.isSecret))
      return
    if (q.options !== undefined && (!Array.isArray(q.options) || q.options.length > 100)) return
    const options = []
    for (const o of q.options ?? []) {
      if (!o || !short(o.label) || !o.label.trim() || (o.description !== undefined && !short(o.description)))
        return
      options.push({ label: o.label, description: o.description })
    }
    questions.push({ prompt: q.prompt, header: q.header, options, multiSelect: q.multiSelect === true })
  }
  return questions
}

export class LiveQuestions {
  private readonly queue = new Map<
    string,
    { request: PendingQuestion; finish(result: QuestionResult): void }
  >()
  private readonly changed: () => void

  constructor(changed: () => void) {
    this.changed = changed
  }

  get current() {
    return this.queue.values().next().value?.request
  }

  ask(input: Question[], signal: AbortSignal): Promise<QuestionResult> {
    const questions = publicQuestions(input)
    if (!questions || signal.aborted) return Promise.resolve({ status: 'cancelled' })
    const request = { id: randomUUID(), questions }
    return new Promise((resolve) => {
      const abort = () => finish({ status: 'cancelled' })
      const finish = (result: QuestionResult) => {
        signal.removeEventListener('abort', abort)
        this.queue.delete(request.id)
        resolve(result)
        this.changed()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.queue.set(request.id, { request, finish })
      this.changed()
    })
  }

  answer(requestId: string, values: unknown): boolean {
    const pending = this.queue.get(requestId)
    if (!pending || pending.request !== this.current) return false
    if (values === null) {
      pending.finish({ status: 'declined' })
      return true
    }
    const { questions } = pending.request
    if (!Array.isArray(values) || values.length !== questions.length) return false
    const answers: QuestionAnswer[] = []
    for (const [index, q] of questions.entries()) {
      const value: unknown = values[index]
      const questionID = String(index + 1)
      if (short(value) && value.trim()) answers.push({ questionID, text: value })
      else if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= (q.multiSelect ? (q.options?.length ?? 0) : 1) &&
        new Set(value).size === value.length &&
        Array.from(value).every((label: unknown) => q.options?.some((o) => o.label === label))
      )
        answers.push({ questionID, selected: value })
      else return false
    }
    pending.finish({ status: 'answered', answers })
    return true
  }

  cancel() {
    for (const pending of this.queue.values()) pending.finish({ status: 'cancelled' })
  }
}
