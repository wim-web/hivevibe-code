import type { ProjectChange, RegisterProject, RegisterResult } from '../project-registration.ts'
import { providerCatalog, type Providers, type ProviderChange, type ProviderResult } from '../providers.ts'
import type { DelegationCommand, DelegationView } from '../delegation.ts'
import {
  FIRST_THREAD,
  summarize,
  type CommandResult,
  type Scope,
  type Phase,
  type ThreadBridge,
  type ThreadId,
  type ThreadSummary,
  type TaskDelivery,
  type Turn,
  type TurnUpdate,
} from '../thread.ts'
import {
  offeredPermissions,
  validSelection,
  type Catalog,
  type Permission,
  type Selection,
  type SendOptions,
} from '../settings.ts'
import {
  defaultRoleSettings,
  resolveRoleSettings,
  type RoleSettings,
  type RoleSettingsChange,
} from '../role-settings.ts'
import { closeTab, moveTab, openTab, restoreLayout, type Layout } from './layout.ts'
import { areaOf, isChat, describeThread, type Decision, type ThreadView } from './thread-state.ts'
import { deadline, decodeDecision, encodeDecision, formatTime, isFuture } from './snooze.ts'

export interface Item {
  summary: ThreadSummary
  view: ThreadView
  decision: Decision
  turns?: Turn[]
  options: SendOptions
  temporaryPermission?: Permission
  pending: boolean
  error: string
}

type Submission = { id: string; after: number }

type Undo = { threadId: ThreadId; turnId: number; previous: Decision; label: string }

interface Snapshot {
  providers?: Providers
  catalog?: Catalog
  providerError: string
  providersBusy: boolean
  providerVersion: number
  taskDelivery: TaskDelivery
  delegations?: DelegationView
  loading: boolean
  failed: boolean
  items: Item[]
  layout: Layout
  creating: boolean
  error: string
  undo: Undo | null
  roleSettings?: RoleSettings
  settingsBusy: boolean
  settingsError: string
}

type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const layoutKey = 'thread-layout-v1'
const deliveryKey = 'task-delivery'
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
  private readonly submissions = new Map<ThreadId, Submission>()
  private readonly retries = new Map<ThreadId, Submission>()
  private snapshot: Snapshot = {
    providerError: '',
    providersBusy: false,
    providerVersion: 0,
    loading: true,
    failed: false,
    items: [],
    taskDelivery: 'queue',
    layout: restoreLayout([], null),
    creating: false,
    error: '',
    undo: null,
    settingsBusy: false,
    settingsError: '',
  }

  constructor(bridge: ThreadBridge, storage: StorageAccess) {
    this.bridge = bridge
    this.storage = storage
    if (this.readKey(deliveryKey) === 'interrupt') this.snapshot.taskDelivery = 'interrupt'
  }

  setTaskDelivery(taskDelivery: TaskDelivery) {
    try {
      this.write(deliveryKey, taskDelivery)
      this.update({ taskDelivery })
    } catch {
      this.update({ error: saveError })
    }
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
    if (patch.catalog || patch.roleSettings)
      this.snapshot = {
        ...this.snapshot,
        items: this.snapshot.items.map((item) => this.checkTemporaryPermission(item)),
      }
    for (const listener of this.listeners) listener()
  }

  private checkTemporaryPermission(item: Item) {
    return item.temporaryPermission === 'auto' &&
      !offeredPermissions(this.roleOptions(item)?.selection?.provider).includes('auto')
      ? { ...item, temporaryPermission: undefined }
      : item
  }

  private item(id: ThreadId) {
    return this.snapshot.items.find((item) => item.view.id === id)
  }

  private replace(id: ThreadId, patch: Partial<Item>) {
    this.update({
      items: this.snapshot.items.map((item) =>
        item.view.id === id ? this.checkTemporaryPermission({ ...item, ...patch }) : item,
      ),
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
    const draft = summary.readOnlyHistory ? '' : (this.readKey(key(summary.id, 'draft')) ?? '')
    if (draft && summary.scope && this.bridge.roleSettings) {
      try {
        const receipt = JSON.parse(this.readKey(summary.id + ':submission') ?? 'null')
        if (
          receipt &&
          typeof receipt.id === 'string' &&
          Number.isSafeInteger(receipt.after) &&
          receipt.after >= 0 &&
          receipt.after <= summary.lastId &&
          receipt.draft === draft
        )
          this.submissions.set(summary.id, { id: receipt.id, after: receipt.after })
      } catch {
        this.update({ error: saveError })
      }
    }
    const saved = this.readKey(key(summary.id, 'handled'))
    const decision = decodeDecision(summary.lastId, saved)
    let selection = summary.selection
    try {
      if (!summary.scope || !this.bridge.roleSettings) {
        const value = JSON.parse(this.readKey(summary.id + ':model') ?? 'null')
        if (validSelection(value)) selection = value
      }
    } catch {
      /* A previous selection is optional. */
    }
    return {
      summary,
      options: { permission: 'ask', files: [], selection },
      decision,
      view: describeThread(summary, decision, draft, index + 1),
      turns: summary.lastId ? undefined : [],
      pending: false,
      error: '',
    }
  }

  async loadRoleSettings() {
    if (!this.bridge.roleSettings || this.snapshot.settingsBusy) return
    this.update({ settingsBusy: true, settingsError: '' })
    try {
      const roleSettings = await this.bridge.roleSettings()
      this.update({ roleSettings })
    } catch {
      this.update({ settingsError: '設定を読み込めませんでした。' })
    } finally {
      this.update({ settingsBusy: false })
    }
  }

  async updateRoleSettings(change: RoleSettingsChange) {
    if (!this.bridge.updateRoleSettings || this.snapshot.settingsBusy) return false
    this.update({ settingsBusy: true, settingsError: '' })
    try {
      const roleSettings = await this.bridge.updateRoleSettings(change)
      this.update({ roleSettings })
      return true
    } catch {
      this.update({ settingsError: '設定を保存できませんでした。' })
      return false
    } finally {
      this.update({ settingsBusy: false })
    }
  }

  private acceptProviders(list: Providers) {
    this.update({
      providers: list,
      catalog: providerCatalog(list),
      providerVersion: this.snapshot.providerVersion + 1,
      providerError: list.error ?? '',
    })
  }

  async loadProviders(refresh = false) {
    const api = this.bridge.providers
    if (!api || this.snapshot.providersBusy) return
    this.update({ providersBusy: true, providerError: '' })
    try {
      const list = await api.list(refresh)
      this.acceptProviders(list)
      if (list.entries.some((entry) => entry.status === 'checking')) this.acceptProviders(await api.list())
    } catch {
      this.update({
        providerError: '接続先を読み込めませんでした。更新してください。',
        catalog: this.snapshot.catalog ?? { models: [] },
      })
    } finally {
      this.update({ providersBusy: false })
    }
  }

  async updateProvider(change: ProviderChange): Promise<ProviderResult> {
    const api = this.bridge.providers
    if (!api || this.snapshot.providersBusy)
      return { ok: false, error: '接続先の更新が終わってからお試しください。' }
    this.update({ providersBusy: true })
    try {
      const result = await api.update(change)
      if (result.ok) this.acceptProviders(result.list)
      return result
    } catch {
      return { ok: false, error: '接続先の変更を保存できませんでした。' }
    } finally {
      this.update({ providersBusy: false })
    }
  }

  private roleOptions(item: Item) {
    const { scope, modelOverride } = item.summary
    if (scope && this.bridge.roleSettings)
      return resolveRoleSettings(
        this.snapshot.roleSettings ?? defaultRoleSettings(),
        scope,
        modelOverride,
        this.snapshot.catalog?.current,
      )
  }

  sendOptions(item: Item): SendOptions {
    const role = this.roleOptions(item)
    return role
      ? {
          files: item.options.files,
          selection: role.selection,
          permission: item.temporaryPermission ?? role.permission,
        }
      : item.options
  }

  inheritedPermission(item: Item) {
    return this.roleOptions(item)?.permission
  }

  async setTaskModel(id: ThreadId, selection: Selection | null) {
    const item = this.item(id)
    if (item?.summary.scope?.role !== 'task' || !this.bridge.setThreadModel) return false
    let saved = false
    await this.command(id, async () => {
      const result = await this.bridge.setThreadModel!(id, selection)
      if (result.ok) {
        const current = this.item(id)!
        this.replace(id, { summary: { ...current.summary, modelOverride: selection ?? undefined } })
        saved = true
      }
      return result
    })
    return saved
  }

  setTemporaryPermission(id: ThreadId, temporaryPermission?: Permission) {
    this.replace(id, { temporaryPermission })
  }

  private async migrateTaskModels(summaries: ThreadSummary[]) {
    if (!this.bridge.roleSettings || !this.bridge.setThreadModel) return
    for (const summary of summaries) {
      if (summary.scope?.role !== 'task' || summary.readOnlyHistory) continue
      const key = summary.id + ':model'
      const saved = this.readKey(key)
      if (!saved) continue
      try {
        const selection: unknown = JSON.parse(saved)
        if (!validSelection(selection)) continue
        if (!summary.modelOverride) {
          const result = await this.bridge.setThreadModel(summary.id, selection)
          if (!result.ok) {
            this.update({ error: result.error })
            continue
          }
          summary.modelOverride = selection
        }
        this.write(key, '')
      } catch {
        this.update({ error: saveError })
      }
    }
  }

  connect() {
    void this.loadRoleSettings()
    void this.loadProviders()
    let live = true
    const receiveDelegations = (view: DelegationView) => {
      if (!live || (this.snapshot.delegations?.revision ?? -1) >= view.revision) return
      this.update({ delegations: view })
      const missing = view.requests.some((r) => r.tasks.some((t) => !this.item(t.threadId)))
      if (missing && !this.snapshot.loading)
        void this.bridge
          .list()
          .then((summaries) => {
            if (!live) return
            const items = [...this.snapshot.items]
            for (const s of summaries) if (!this.item(s.id)) items.push(this.restoreItem(s, items.length))
            this.update({ items })
          })
          .catch(() => this.update({ error: '担当スレッドを読み込めませんでした。' }))
    }
    const unsubscribeDelegations = this.bridge.onDelegations?.(receiveDelegations)
    void this.bridge
      .delegations?.()
      .then(receiveDelegations)
      .catch(() => this.update({ error: '依頼を読み込めませんでした。' }))
    const early: TurnUpdate[] = []
    const unsubscribe = this.bridge.onTurn((update) => {
      if (this.snapshot.loading) early.push(update)
      else this.receive(update)
    })
    void this.bridge
      .list()
      .then(async (summaries) => {
        if (!live) return
        await this.migrateTaskModels(summaries)
        if (!live) return
        const items = summaries.map((summary, index) => this.restoreItem(summary, index))
        for (const item of items) {
          const scope = item.summary.scope
          if (
            scope?.role === 'coordinator' &&
            this.readKey('recent:' + JSON.stringify(scope.project)) === item.view.id
          )
            void this.bridge.consult?.(item.view.id).catch(() => this.update({ error: saveError }))
        }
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
      unsubscribeDelegations?.()
    }
  }

  readonly respond = (action: DelegationCommand) => {
    void this.bridge
      .respond?.(action)
      .then((result) => {
        if (!result.ok) this.update({ error: result.error })
      })
      .catch(() => this.update({ error: '依頼の操作を保存できませんでした。' }))
  }

  reservation(id: ThreadId) {
    return this.snapshot.delegations?.requests
      .findLast(
        (r) => r.active && !r.paused && !r.stopping && r.tasks.some((t) => t.threadId === id && t.queueable),
      )
      ?.tasks.find((t) => t.threadId === id)
  }

  private receive({ threadId, turn, created }: TurnUpdate) {
    if (!this.item(threadId) && created && created.id === threadId)
      this.update({ items: [...this.snapshot.items, this.restoreItem(created, this.snapshot.items.length)] })
    const item = this.item(threadId)
    if (!item || item.summary.readOnlyHistory || !advances(item.summary.lastId, item.summary.phase, turn))
      return
    this.reads.get(threadId)?.push(turn)
    const first = item.summary.firstPrompt || turn.prompt.text || turn.options?.files[0]?.name || ''
    const summary = {
      ...summarize(threadId, first, item.view.model, turn),
      scope: item.summary.scope,
      projectDisplay: item.summary.projectDisplay,
      selection: turn.options?.selection ?? item.summary.selection,
      modelOverride: item.summary.modelOverride,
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
    if (item.summary.scope?.role === 'coordinator')
      void this.bridge.consult?.(id).catch(() => this.update({ error: saveError }))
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
  async registerProject(request: RegisterProject): Promise<RegisterResult> {
    if (!this.bridge.projects) return { ok: false, error: 'プロジェクトを追加できませんでした。' }
    const result = await this.bridge.projects.add(request)
    if (result.ok) this.syncProjects(result.items)
    return result
  }

  async manageProject(change: ProjectChange): Promise<RegisterResult> {
    if (!this.bridge.projects?.manage) return { ok: false, error: 'プロジェクトを編集できませんでした。' }
    const result = await this.bridge.projects.manage(change)
    if (!result.ok) return result
    if (change.kind === 'detach') {
      const { layout, items, undo } = this.snapshot
      const detached = new Set(items.filter((i) => areaOf(i.view) === change.project).map((i) => i.view.id))
      const tabs = layout.tabs.filter((id) => !detached.has(id))
      const selected =
        layout.selected && !detached.has(layout.selected) ? layout.selected : (tabs.at(-1) ?? null)
      const active = layout.overview
        ? layout.area === change.project || !!(layout.chat && detached.has(layout.chat))
        : layout.selected !== selected
      const next: Layout = {
        ...layout,
        tabs,
        selected,
        closed: layout.closed.filter((id) => !detached.has(id)),
        overview: active || layout.overview,
        area: active || layout.area === change.project ? undefined : layout.area,
        chat: active || (layout.chat && detached.has(layout.chat)) ? undefined : layout.chat,
      }
      let error = ''
      try {
        this.write(layoutKey, JSON.stringify(next))
      } catch {
        error = saveError
      }
      this.update({
        items: items.filter((i) => !detached.has(i.view.id)),
        layout: next,
        undo: undo && detached.has(undo.threadId) ? null : undo,
        error,
      })
    }
    this.syncProjects(result.items)
    return result
  }

  private syncProjects(summaries: ThreadSummary[]) {
    const items = new Map(this.snapshot.items.map((item) => [item.summary.id, item]))
    for (const summary of summaries) {
      const current = items.get(summary.id)
      if (!current) items.set(summary.id, this.restoreItem(summary, items.size))
      else {
        const projectDisplay = summary.projectDisplay ?? current.summary.projectDisplay
        if (
          projectDisplay?.name !== current.summary.projectDisplay?.name ||
          projectDisplay?.folder !== current.summary.projectDisplay?.folder
        ) {
          items.set(summary.id, {
            ...current,
            summary: { ...current.summary, projectDisplay },
            view: { ...current.view, projectDisplay },
          })
        }
      }
    }
    this.update({ items: [...items.values()] })
  }
  async create(project?: string) {
    const scope: Scope | undefined = project ? { role: 'task', project } : undefined
    await this.add(() => this.bridge.create(scope))
  }
  private async add(create: () => Promise<ThreadSummary | null>) {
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
      if (dest === this.snapshot.layout) this.open(summary.id)
      return summary
    } catch {
      this.update({ error: '会話を準備できませんでした。保存先を確認してください。' })
    } finally {
      this.update({ creating: false })
    }
  }
  edit(id: ThreadId, value: string) {
    const item = this.item(id)
    if (!item || item.summary.readOnlyHistory) return
    if (item.view.draft !== value) this.clearSubmission(id)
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
    if (!item || item.summary.readOnlyHistory) return
    const options = { ...item.options, ...change }
    if (options.permission === 'auto' && !offeredPermissions(options.selection?.provider).includes('auto'))
      options.permission = 'ask'
    if (options.files !== item.options.files) this.clearSubmission(id)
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
      item.summary.readOnlyHistory ||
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

  private async command(
    id: ThreadId,
    execute: () => Promise<CommandResult>,
    clear?: Item,
    sending = !!clear,
  ) {
    const item = this.item(id)
    if (!item || item.summary.readOnlyHistory || item.pending) return
    this.replace(id, { pending: true, error: '' })
    try {
      const result = await execute()
      if (!result.ok) this.replace(id, { error: result.error })
      else if (clear) {
        if (this.item(id)?.view.draft === clear.view.draft) this.edit(id, '')
        if (this.item(id)?.options.files === clear.options.files) this.configure(id, { files: [] })
        if (clear.temporaryPermission && this.item(id)?.temporaryPermission === clear.temporaryPermission)
          this.setTemporaryPermission(id)
      }
    } catch {
      this.replace(id, {
        error: sending
          ? '送信結果を確認できませんでした。もう一度送信してください。'
          : 'アプリとの接続が切れました。画面を再読み込みしてください。',
      })
    } finally {
      this.replace(id, { pending: false })
    }
  }

  async send(id: ThreadId, delivery?: TaskDelivery) {
    const item = this.item(id)
    if (
      !item ||
      item.summary.readOnlyHistory ||
      item.pending ||
      (!item.view.draft.trim() && !item.options.files.length) ||
      (item.view.state === 'running' && !this.reservation(id))
    )
      return
    const { draft, lastId } = item.view
    const submission = this.submissions.get(id) ?? {
      id: crypto.randomUUID(),
      after: lastId,
    }
    this.submissions.set(id, submission)
    if (item.summary.scope && this.bridge.roleSettings) {
      try {
        this.write(id + ':submission', JSON.stringify({ ...submission, draft }))
      } catch {
        this.update({ error: saveError })
      }
    }
    await this.command(
      id,
      async () => {
        const result = await this.bridge.send(
          id,
          draft,
          submission.after,
          this.sendOptions(item),
          item.temporaryPermission,
          this.bridge.roleSettings ? submission.id : undefined,
          delivery,
        )
        if (this.submissions.get(id) === submission) this.clearSubmission(id)
        return result
      },
      item,
    )
  }

  private clearSubmission(id: ThreadId) {
    if (!this.submissions.delete(id)) return
    try {
      this.write(id + ':submission', '')
    } catch {
      this.update({ error: saveError })
    }
  }

  async retry(id: ThreadId, turn: Turn) {
    const item = this.item(id)
    if (
      !item ||
      item.summary.readOnlyHistory ||
      item.pending ||
      (turn.phase !== 'failed' && turn.phase !== 'cancelled')
    )
      return
    const previous = this.retries.get(id)
    const retry = previous?.after === turn.id ? previous : { id: crypto.randomUUID(), after: turn.id }
    this.retries.set(id, retry)
    await this.command(
      id,
      async () => {
        const result = await this.bridge.send(
          id,
          turn.prompt.text,
          turn.id,
          { ...this.sendOptions(item), files: turn.options?.files ?? [] },
          item.temporaryPermission,
          this.bridge.roleSettings ? retry.id : undefined,
        )
        this.retries.delete(id)
        if (result.ok) {
          this.clearSubmission(id)
          if (item.temporaryPermission && this.item(id)?.temporaryPermission === item.temporaryPermission)
            this.setTemporaryPermission(id)
        }
        return result
      },
      undefined,
      true,
    )
  }
  async stop(id: ThreadId, turnId: number) {
    await this.command(id, () => this.bridge.stop(id, turnId))
  }
}
