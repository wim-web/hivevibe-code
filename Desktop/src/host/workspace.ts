import type { SendOptions } from '../settings.ts'
import type { Scope, CommandResult, ThreadId, TurnUpdate } from '../thread.ts'
import { Conversation } from './conversation.ts'
import type { Harness } from './harness.ts'
import type { History, ThreadHistory } from './history.ts'
import type { Decide } from './kernel.ts'

export class Workspace {
  private readonly db: History
  private readonly conversations = new Map<ThreadId, Conversation>()
  private readonly attach: (history: ThreadHistory) => Conversation
  private closing = false

  constructor(db: History, decide: Decide, harness: Harness, publish: (update: TurnUpdate) => void) {
    this.db = db
    this.attach = (history) => {
      const chat = new Conversation(history, decide, harness, (turn) =>
        publish({ threadId: history.id, turn }),
      )
      this.conversations.set(history.id, chat)
      return chat
    }
    for (const history of db.threads()) this.attach(history)
  }

  private get(id: ThreadId) {
    const chat = this.conversations.get(id)
    if (!chat) throw new Error('Unknown thread')
    return chat
  }

  list() {
    return Array.from(this.conversations.values(), (chat) => chat.summary())
  }

  get runningCount() {
    let count = 0
    for (const chat of this.conversations.values()) if (chat.running) count++
    return count
  }

  private coordinator(path: string) {
    for (const chat of this.conversations.values()) {
      if (chat.scope?.role === 'coordinator' && chat.scope.project === path) return chat
    }
  }

  project(path: string) {
    if (this.closing) throw new Error('Workspace is closing')
    const existing = this.coordinator(path)?.summary()
    return existing ?? this.attach(this.db.create({ role: 'coordinator', project: path })).summary()
  }

  create(scope?: Scope) {
    if (this.closing) throw new Error('Workspace is closing')
    if (scope === undefined) return this.attach(this.db.create()).summary()
    if (scope?.role === 'assistant') return this.attach(this.db.create({ role: 'assistant' })).summary()
    if ((scope?.role === 'coordinator' || scope?.role === 'task') && this.coordinator(scope.project)) {
      return this.attach(this.db.create({ role: scope.role, project: scope.project })).summary()
    }
    throw new Error('Unknown project')
  }

  read(threadId: ThreadId) {
    return this.get(threadId).read()
  }

  search(query: string) {
    return this.db.search(query)
  }

  send(threadId: ThreadId, text: string, after: number, options?: SendOptions): CommandResult {
    return this.get(threadId).send(text, after, options)
  }

  stop(threadId: ThreadId, turnId: number): CommandResult {
    return this.get(threadId).stop(turnId)
  }

  async close() {
    if (this.closing) return
    this.closing = true
    try {
      await Promise.all(Array.from(this.conversations.values(), (chat) => chat.close()))
    } finally {
      this.db.close()
    }
  }
}
