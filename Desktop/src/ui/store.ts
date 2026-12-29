import {
  FIRST_THREAD,
  summarize,
  type CommandResult,
  type Scope,
  type Phase,
  type ThreadBridge,
  type ThreadId,
  type ThreadSummary,
  type Turn,
  type TurnUpdate,
} from '../thread.ts'
import { validSelection, type SendOptions } from '../settings.ts'
import { closeTab, moveTab, openTab, restoreLayout, type Layout } from './layout.ts'
import { areaOf, isChat, describeThread, type Decision, type ThreadView } from './thread-state.ts'
import { deadline, decodeDecision, encodeDecision, formatTime, isFuture } from './snooze.ts'

export interface Item {
  summary: ThreadSummary
  view: ThreadView
  decision: Decision
  turns?: Turn[]
  options: SendOptions
  pending: boolean
  error: string
}

type Undo = { threadId: ThreadId; turnId: number; previous: Decision; label: string }

interface Snapshot {
  loading: boolean
  failed: boolean
  items: Item[]
  layout: Layout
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
  const next = last.options && !turn.options ? { ...turn, options: last.options } : turn
  return [...turns.slice(0, -1), next]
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
    let selection = summary.selection
    try {
      const value = JSON.parse(this.readKey(summary.id + ':model') ?? 'null')
      if (validSelection(value)) selection = value
    } catch {
      /* A previous selection is optional. */
    }
    return {
      summary,
      options: { permission: 'chat', files: [], selection },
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
        const saved = this.readKey(layoutKey)
        const layout = restoreLayout(
          items.filter((i) => !isChat(i.view)).map((i) => i.view.id),
          saved,
        )
        if (!saved && items.every((item) => !item.view.lastId && !item.view.draft)) layout.overview = true
        if (saved) {
          try {
            const previous = JSON.parse(saved)
            if (typeof previous?.area === 'string' && items.some((i) => areaOf(i.view) === previous.area))
              layout.area = previous.area
            if (
              items.some(
                (i) => i.view.id === previous?.chat && isChat(i.view) && areaOf(i.view) === layout.area,
              )
            )
              layout.chat = previous.chat
          } catch {
            /* restoreLayout already supplied the fallback. */
          }
        }
        this.update({ loading: false, items, layout })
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
    const first = item.summary.firstPrompt || turn.prompt.text || turn.options?.files[0]?.name || ''
    const summary = {
      ...summarize(threadId, first, item.view.model, turn),
      scope: item.summary.scope,
      selection: turn.options?.selection ?? item.summary.selection,
    }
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
      if (isChat(item.view) || this.snapshot.layout.tabs.includes(id))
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
    const item = this.item(id)
    if (!item) return
    if (!isChat(item.view)) return this.setLayout(openTab(this.snapshot.layout, id))
    const area = areaOf(item.view)
    this.setLayout({ ...this.snapshot.layout, overview: true, area, chat: id })
    try {
      this.write('recent:' + JSON.stringify(area ?? null), id)
    } catch {
      this.update({ error: saveError })
    }
  }
  close(id: ThreadId) {
    const { layout } = this.snapshot
    if (!layout.tabs.includes(id)) return
    let next = closeTab(layout, id)
    if (layout.selected === id && !layout.overview) {
      const tabs = this.siblings(id)
      const index = tabs.indexOf(id)
      const sibling = tabs[index + 1] ?? tabs[index - 1]
      next = sibling ? { ...next, selected: sibling } : { ...next, overview: true }
    }
    this.setLayout(next)
    this.replace(id, { turns: undefined })
  }
  private siblings(id: string) {
    const area = areaOf(this.item(id)!.view)
    return this.snapshot.layout.tabs.filter((key) => areaOf(this.item(key)!.view) === area)
  }
  reopen() {
    const id = this.snapshot.layout.closed.at(-1)
    if (id) this.open(id)
  }
  move(id: ThreadId, index: number) {
    const layout = this.snapshot.layout
    if (!layout.tabs.includes(id)) return
    const dest = this.siblings(id)[index]
    if (dest) this.setLayout(moveTab(layout, id, layout.tabs.indexOf(dest)))
  }
  overview(area?: string) {
    this.setLayout({ ...this.snapshot.layout, overview: true, area, chat: undefined })
  }
  back() {
    const { layout } = this.snapshot
    if (!layout.overview) this.setLayout({ ...layout, overview: true })
    else this.overview(layout.chat ? layout.area : undefined)
  }
  group(grouping: Layout['grouping']) {
    this.setLayout({ ...this.snapshot.layout, grouping })
  }

  history(area?: string) {
    const recent = this.snapshot.layout.chat
    return this.snapshot.items
      .filter((i) => isChat(i.view) && areaOf(i.view) === area)
      .reverse()
      .sort((a, b) => Number(b.view.id === recent) - Number(a.view.id === recent))
  }
  async consult(area?: string, fresh = false) {
    if (area === '') return
    const history = this.history(area)
    const recent = this.readKey('recent:' + JSON.stringify(area ?? null))
    const item = fresh
      ? history.find((i) => !i.view.lastId && !i.view.draft && !i.options.files.length)
      : (history.find((i) => i.view.id === recent) ?? history[0])
    if (item) return this.open(item.view.id)
    await this.add(() =>
      this.bridge.create(area ? { role: 'coordinator', project: area } : { role: 'assistant' }),
    )
  }
  async openProject() {
    await this.add(() => this.bridge.openProject!(), true)
  }
  async create(project?: string) {
    const scope: Scope | undefined = project ? { role: 'task', project } : undefined
    await this.add(() => this.bridge.create(scope))
  }
  private async add(create: () => Promise<ThreadSummary | null>, project = false) {
    if (this.snapshot.creating || this.snapshot.loading) return
    const dest = this.snapshot.layout
    this.update({ creating: true, error: '' })
    try {
      const summary = await create()
      if (!summary) return
      if (!this.item(summary.id)) {
        const item = this.restoreItem(summary, this.snapshot.items.length)
        this.update({ items: [...this.snapshot.items, item] })
        if (summary.scope?.role === 'assistant') {
          const legacy = this.readKey(homeKey)
          if (legacy) {
            this.edit(summary.id, legacy)
            if (!this.item(summary.id)?.error) this.write(homeKey, '')
          }
        }
      }
      if (dest === this.snapshot.layout) {
        if (project && summary.scope?.role === 'coordinator') this.overview(summary.scope.project)
        else this.open(summary.id)
      }
    } catch {
      this.update({ error: '会話を準備できませんでした。保存先を確認してください。' })
    } finally {
      this.update({ creating: false })
    }
  }
  edit(id: ThreadId, value: string) {
    const item = this.item(id)
    if (!item) return
    let error = ''
    try {
      this.write(key(id, 'draft'), value)
    } catch {
      error = saveError
    }
    this.replace(id, { view: { ...item.view, draft: value }, error })
  }
  configure(id: string, change: Partial<SendOptions>) {
    const item = this.item(id)
    if (!item) return
    const options = { ...item.options, ...change }
    let error = ''
    if ('selection' in change) {
      try {
        this.write(id + ':model', options.selection ? JSON.stringify(options.selection) : '')
      } catch {
        error = saveError
      }
    }
    this.replace(id, { options, error })
  }
  report(id: string, error: string) {
    this.replace(id, { error })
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

  private async command(id: ThreadId, execute: () => Promise<CommandResult>, clear?: Item) {
    const item = this.item(id)
    if (!item || item.pending) return
    this.replace(id, { pending: true, error: '' })
    try {
      const result = await execute()
      if (!result.ok) this.replace(id, { error: result.error })
      else if (clear) {
        if (this.item(id)?.view.draft === clear.view.draft) this.edit(id, '')
        if (this.item(id)?.options.files === clear.options.files) this.configure(id, { files: [] })
      }
    } catch {
      this.replace(id, { error: 'アプリとの接続が切れました。画面を再読み込みしてください。' })
    } finally {
      this.replace(id, { pending: false })
    }
  }

  async send(id: ThreadId) {
    const item = this.item(id)
    if (!item || (!item.view.draft.trim() && !item.options.files.length) || item.view.state === 'running')
      return
    const { draft, lastId } = item.view
    await this.command(id, () => this.bridge.send(id, draft, lastId, item.options), item)
  }
  async retry(id: ThreadId, turn: Turn) {
    if (turn.phase === 'failed' || turn.phase === 'cancelled') {
      await this.command(id, () =>
        this.bridge.send(id, turn.prompt.text, turn.id, {
          ...this.item(id)!.options,
          files: turn.options?.files ?? [],
        }),
      )
    }
  }
  async stop(id: ThreadId, turnId: number) {
    await this.command(id, () => this.bridge.stop(id, turnId))
  }
}
