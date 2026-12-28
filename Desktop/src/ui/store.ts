import {
  FIRST_THREAD,
  summarize,
  type CommandResult,
  type Phase,
  type ThreadBridge,
  type ThreadId,
  type ThreadSummary,
  type Turn,
  type TurnUpdate,
} from '../thread.ts'
import { closeTab, moveTab, openTab, restoreLayout, type Layout } from './layout.ts'
import { describeThread, type Decision, type ThreadView } from './thread-state.ts'
import { deadline, decodeDecision, encodeDecision, formatTime, isFuture } from './snooze.ts'

export interface Item {
  summary: ThreadSummary
  view: ThreadView
  decision: Decision
  turns?: Turn[]
  pending: boolean
  error: string
}

type Undo = { threadId: ThreadId; turnId: number; previous: Decision; label: string }

interface Snapshot {
  loading: boolean
  failed: boolean
  items: Item[]
  layout: Layout
  homeDraft: string
  creating: boolean
  error: string
  undo: Undo | null
}

type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const layoutKey = 'thread-layout-v1'
const homeKey = 'overview-draft'
const saveError = '保存できませんでした。空き容量を確認してください。'

// Preserve the first preview's exact localStorage keys for its migrated Thread.
function key(id: ThreadId, name: 'draft' | 'handled') {
  return id === FIRST_THREAD ? name : id + ':' + name
}

// A list or transcript response may already include an event buffered during IPC.
// Never let a buffered update reopen a settled turn or replace a confirmed reply.
function advances(id: number, phase: Phase | null, turn: Turn) {
  if (id !== turn.id) return id < turn.id
  return phase === 'running' || (phase === 'answered' && turn.phase !== 'running')
}

function append(turns: Turn[], turn: Turn) {
  const last = turns.at(-1)
  if (!last) return [turn]
  if (!advances(last.id, last.phase, turn)) return turns
  if (last.id < turn.id) return [...turns, turn]
  return [...turns.slice(0, -1), turn]
}

export class ThreadStore {
  private readonly bridge: ThreadBridge
  private readonly storage: StorageAccess
  private readonly listeners = new Set<() => void>()
  private readonly reads = new Map<ThreadId, Turn[]>()
  private snapshot: Snapshot = {
    loading: true,
    failed: false,
    items: [],
    layout: restoreLayout([], null),
    creating: false,
    error: '',
    homeDraft: '',
    undo: null,
  }

  constructor(bridge: ThreadBridge, storage: StorageAccess) {
    this.bridge = bridge
    this.storage = storage
  }

  readonly getSnapshot = () => this.snapshot
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private update(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  private item(id: ThreadId) {
    return this.snapshot.items.find((item) => item.view.id === id)
  }

  private replace(id: ThreadId, patch: Partial<Item>) {
    this.update({
      items: this.snapshot.items.map((item) => (item.view.id === id ? { ...item, ...patch } : item)),
    })
  }

  private readKey(name: string) {
    try {
      return this.storage.getItem(name)
    } catch {
      this.update({ error: saveError })
      return null
    }
  }

  private write(name: string, value: string) {
    if (value) this.storage.setItem(name, value)
    else this.storage.removeItem(name)
  }

  private restoreItem(summary: ThreadSummary, index: number): Item {
    const draft = this.readKey(key(summary.id, 'draft')) ?? ''
    const saved = this.readKey(key(summary.id, 'handled'))
    const decision = decodeDecision(summary.lastId, saved)
    return {
      summary,
      decision,
      view: describeThread(summary, decision, draft, index + 1),
      turns: summary.lastId ? undefined : [],
      pending: false,
      error: '',
    }
  }

  connect() {
    let live = true
    const early: TurnUpdate[] = []
    const unsubscribe = this.bridge.onTurn((update) => {
      if (this.snapshot.loading) early.push(update)
      else this.receive(update)
    })
    void this.bridge
      .list()
      .then((summaries) => {
        if (!live) return
        const items = summaries.map((summary, index) => this.restoreItem(summary, index))
        const layout = restoreLayout(
          summaries.map((t) => t.id),
          this.readKey(layoutKey),
        )
        this.update({ loading: false, items, layout, homeDraft: this.readKey(homeKey) ?? '' })
        for (const update of early) this.receive(update)
        early.length = 0
      })
      .catch(() => {
        if (live) this.update({ failed: true, loading: false })
      })
    return () => {
      live = false
      unsubscribe()
    }
  }

  private receive({ threadId, turn }: TurnUpdate) {
    const item = this.item(threadId)
    if (!item || !advances(item.summary.lastId, item.summary.phase, turn)) return
    this.reads.get(threadId)?.push(turn)
    const first = item.summary.firstPrompt || turn.prompt.text
    const summary = summarize(threadId, first, item.view.model, turn)
    const decision = turn.id === item.summary.lastId ? item.decision : null
    const undo = this.snapshot.undo
    if (undo?.threadId === threadId && undo.turnId !== turn.id) this.update({ undo: null })
    this.replace(threadId, {
      turns: item.turns && append(item.turns, turn),
      decision,
      summary,
      view: describeThread(summary, decision, item.view.draft, this.snapshot.items.indexOf(item) + 1),
    })
  }

  // Only load a transcript on demand. A stream can advance between the request
  // and the IPC reply; merge those events before exposing the transcript.
  async load(id: ThreadId) {
    const item = this.item(id)
    if (!item || item.turns || this.reads.has(id)) return
    const events: Turn[] = []
    this.reads.set(id, events)
    try {
      const result = await this.bridge.read(id)
      if (result.id !== id) throw new Error('Unexpected thread')
      if (this.snapshot.layout.tabs.includes(id))
        this.replace(id, { turns: events.reduce(append, result.turns), error: '' })
    } catch {
      this.replace(id, { error: '会話を読み込めませんでした。' })
    } finally {
      this.reads.delete(id)
    }
  }

  private setLayout(layout: Layout) {
    if (layout === this.snapshot.layout) return
    try {
      this.write(layoutKey, JSON.stringify(layout))
      this.update({ layout, error: '' })
    } catch {
      this.update({ layout, error: saveError })
    }
  }

  open(id: ThreadId) {
    if (this.item(id)) this.setLayout(openTab(this.snapshot.layout, id))
  }
  close(id: ThreadId) {
    this.setLayout(closeTab(this.snapshot.layout, id))
    // A tab only owns the renderer cache. The separate host execution lives on.
    this.replace(id, { turns: undefined })
  }
  reopen() {
    const id = this.snapshot.layout.closed.at(-1)
    if (id) this.open(id)
  }
  move(id: ThreadId, index: number) {
    this.setLayout(moveTab(this.snapshot.layout, id, index))
  }
  overview() {
    this.setLayout({ ...this.snapshot.layout, overview: true })
  }
  group(grouping: Layout['grouping']) {
    this.setLayout({ ...this.snapshot.layout, grouping })
  }

  async create(fromHome = false) {
    if (this.snapshot.creating || this.snapshot.loading) return
    const text = fromHome ? this.snapshot.homeDraft : ''
    this.update({ creating: true, error: '' })
    try {
      const summary = await this.bridge.create()
      const item = this.restoreItem(summary, this.snapshot.items.length)
      this.update({ items: [...this.snapshot.items, item] })
      this.open(summary.id)
      if (text.trim()) {
        this.edit(summary.id, text, true)
        if (this.snapshot.homeDraft === text) this.edit(null, '', true)
        await this.send(summary.id)
      }
    } catch {
      this.update({ error: '新しい会話を準備できませんでした。保存先を確認してください。' })
    } finally {
      this.update({ creating: false })
    }
  }

  edit(id: ThreadId | null, value: string, requireSave = false) {
    let error = ''
    try {
      this.write(id === null ? homeKey : key(id, 'draft'), value)
    } catch (reason) {
      if (requireSave) throw reason
      error = saveError
    }
    if (id === null) {
      this.update({ homeDraft: value, error })
      return
    }
    const item = this.item(id)
    if (item) this.replace(id, { view: { ...item.view, draft: value }, error })
  }

  decide(id: ThreadId, turnId: number, next: Decision, allowUndo = true) {
    const item = this.item(id)
    if (
      !item ||
      item.summary.lastId !== turnId ||
      !['completed', 'failed'].includes(item.summary.phase ?? '')
    )
      return false
    const until = deadline(next)
    if (until !== null && !isFuture(until)) return false
    try {
      this.write(key(id, 'handled'), encodeDecision(turnId, next))
    } catch {
      this.update({ error: saveError })
      return false
    }
    this.replace(id, {
      decision: next,
      view: describeThread(item.summary, next, item.view.draft, this.snapshot.items.indexOf(item) + 1),
    })
    const label =
      until !== null
        ? formatTime(until) + 'に戻します'
        : next === 'handled'
          ? '片付けました'
          : next === 'later'
            ? 'あとで見ます'
            : '戻しました'
    this.update({
      error: '',
      undo: allowUndo ? { threadId: id, turnId, previous: item.decision, label } : null,
    })
    return true
  }

  wakeDue(now = Date.now()) {
    const woken: ThreadView[] = []
    let error = this.snapshot.error
    const items = this.snapshot.items.map((item, index) => {
      const { until, id, draft } = item.view
      if (until === null || until > now) return item
      try {
        this.write(key(id, 'handled'), '')
      } catch {
        error = saveError
      }
      const view = describeThread(item.summary, null, draft, index + 1)
      woken.push(view)
      return { ...item, decision: null, view }
    })
    if (woken.length) {
      const undo = this.snapshot.undo
      this.update({ items, error, undo: woken.some((t) => t.id === undo?.threadId) ? null : undo })
    }
    return woken
  }

  dismissUndo() {
    this.update({ undo: null })
  }
  undo() {
    const undo = this.snapshot.undo
    if (!undo) return
    const until = deadline(undo.previous)
    this.decide(undo.threadId, undo.turnId, until !== null && !isFuture(until) ? null : undo.previous, false)
  }

  private async command(id: ThreadId, execute: () => Promise<CommandResult>, clear?: string) {
    const item = this.item(id)
    if (!item || item.pending) return
    this.replace(id, { pending: true, error: '' })
    try {
      const result = await execute()
      if (!result.ok) this.replace(id, { error: result.error })
      else if (clear !== undefined && this.item(id)?.view.draft === clear) this.edit(id, '')
    } catch {
      this.replace(id, { error: 'アプリとの接続が切れました。画面を再読み込みしてください。' })
    } finally {
      this.replace(id, { pending: false })
    }
  }

  async send(id: ThreadId) {
    const item = this.item(id)
    if (!item || !item.view.draft.trim() || item.view.state === 'running') return
    const { draft, lastId } = item.view
    await this.command(id, () => this.bridge.send(id, draft, lastId), draft)
  }
  async retry(id: ThreadId, turn: Turn) {
    if (turn.phase === 'failed' || turn.phase === 'cancelled') {
      await this.command(id, () => this.bridge.send(id, turn.prompt.text, turn.id))
    }
  }
  async stop(id: ThreadId, turnId: number) {
    await this.command(id, () => this.bridge.stop(id, turnId))
  }
}
