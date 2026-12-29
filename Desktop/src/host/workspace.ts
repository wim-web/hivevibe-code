import { createHash, randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DelegationCommand, DelegationView } from '../delegation.ts'
import type { ProjectChange, ProjectDisplay } from '../project-registration.ts'
import {
  defaultRoleSettings,
  applyRoleSettingsChange,
  resolveRoleSettings,
  validRoleSettings,
  validRoleSettingsChange,
  type RoleSettings,
  type RoleSettingsChange,
} from '../role-settings.ts'
import {
  permissions,
  offeredPermissions,
  validOptions,
  validSelection,
  type Permission,
  type Selection,
  type SendOptions,
} from '../settings.ts'
import {
  MAX_INPUT,
  type Scope,
  type CommandResult,
  type ThreadId,
  type ThreadSummary,
  type TurnUpdate,
} from '../thread.ts'
import { Conversation } from './conversation.ts'
import { Delegation } from './delegation.ts'
import type { Dispatch, Execution } from './delegation-state.ts'
import { ConversationError, UnconfirmedStart, type Harness, type RunPolicy } from './harness.ts'
import type { History, ProjectRecord, ThreadHistory } from './history.ts'
import type { Kernel } from './kernel.ts'
import { ScopedMemory, memoryInstructions, type MemorySnapshot } from './memory.ts'
import { reviewOperation } from './owner-scope.ts'
import { decisionPrompt, displayReply, parseProposal, type Proposal } from './proposals.ts'
import { ProjectError } from './projects.ts'

interface WorkspaceOptions {
  memoryRoot?: string
  changed?(view: DelegationView): void
}

function workingDirectory(dir?: string) {
  return dir === '~' ? homedir() : dir?.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir
}

const readOnlyHistory: CommandResult = { ok: false, error: 'Pi の履歴は読み取り専用です。' }
const detachedProject: CommandResult = { ok: false, error: 'このプロジェクトの登録は解除されています。' }

export class Workspace {
  private readonly db: History
  private readonly conversations = new Map<ThreadId, Conversation>()
  private readonly attach: (history: ThreadHistory) => Conversation
  private readonly delegation: Delegation
  private readonly harness: Harness
  private readonly memory?: ScopedMemory
  private readonly drafts = new Map<string, { abort: AbortController; done: Promise<void> }>()
  private readonly models = new Map<ThreadId, Selection>()
  private readonly snapshotIds = new Set<ThreadId>()
  private readonly projects: Map<string, ProjectRecord>
  private settings: RoleSettings
  private closing = false

  constructor(
    db: History,
    decide: Kernel,
    harness: Harness,
    publish: (update: TurnUpdate) => void,
    options: WorkspaceOptions = {},
  ) {
    this.db = db
    this.projects = db.projectDisplays()
    this.harness = harness
    if (options.memoryRoot) this.memory = new ScopedMemory(decide.exports, options.memoryRoot)
    const settings = db.value('role-settings')
    if (settings !== undefined && !validRoleSettings(settings)) throw new Error('Invalid saved settings')
    this.settings = settings ?? defaultRoleSettings()
    this.attach = (history) => {
      const chat = new Conversation(history, decide, harness, (turn) => {
        const created =
          turn.id === 1 && turn.phase === 'running' && history.scope?.role === 'task'
            ? {
                id: history.id,
                scope: history.scope,
                projectDisplay: this.display(history.scope.project),
                firstPrompt: '',
                latestPrompt: '',
                model: null,
                lastId: 0,
                phase: null,
                preview: '',
              }
            : undefined
        publish({ threadId: history.id, turn, created })
      })
      this.conversations.set(history.id, chat)
      if (history.readOnlyHistory) this.snapshotIds.add(history.id)
      return chat
    }
    for (const history of db.threads()) {
      const { scope } = history
      if (scope?.role === 'coordinator' && !this.projects.has(scope.project)) {
        this.projects.set(scope.project, { display: this.display(scope.project), detached: false })
      }
      this.attach(history)
      const model = db.value('model:' + history.id)
      if (!history.readOnlyHistory && history.scope?.role === 'task' && validSelection(model))
        this.models.set(history.id, model)
    }
    this.delegation = new Delegation(
      {
        list: () => this.list(false),
        recent: (project) => this.coordinator(project)?.summary().id,
        projectName: (project) => this.display(project).name,
        createTask: (project) => this.create({ role: 'task', project }).id,
        message: (source) => {
          if (this.snapshotIds.has(source.threadId)) throw new Error('Invalid message source')
          const turn = this.get(source.threadId).at(source.turnId)
          if (!turn) throw new Error('Missing source message')
          return turn
        },
        launch: (job, hooks) => this.launch(job, hooks, decide.delegation),
        abort: (a) => {
          if (a.draftFor || a.recheck) this.drafts.get(a.id)?.abort.abort()
          else this.get(a.threadId).stop(a.turnId)
        },
        save: (state, accepted) => this.db.saveLedger(state, accepted),
        artifactStamp: (paths) =>
          JSON.stringify(
            paths.map((path) => {
              const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
              return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)
            }),
          ),
        changed: (view) => options.changed?.(view),
        alive(pid) {
          try {
            process.kill(pid, 0)
            return true
          } catch (error) {
            return (error as NodeJS.ErrnoException).code !== 'ESRCH'
          }
        },
      },
      decide.delegation,
      db.ledger(),
    )
  }

  private get(id: ThreadId) {
    const chat = this.conversations.get(id)
    if (!chat) throw new Error('Unknown thread')
    return chat
  }

  private display(project: string): ProjectDisplay {
    return this.projects.get(project)?.display ?? { name: basename(project) || project, icon: 'folder' }
  }

  private projectFolder(project: string) {
    return this.display(project).folder ?? project
  }

  private isDetached(scope?: Scope) {
    return scope && scope.role !== 'assistant' && this.projects.get(scope.project)?.detached === true
  }

  private summary(chat: Conversation): ThreadSummary {
    const summary = chat.summary()
    const scope = summary.scope
    const model = this.models.get(summary.id)
    return {
      ...summary,
      ...(scope && scope.role !== 'assistant' ? { projectDisplay: this.display(scope.project) } : {}),
      ...(this.snapshotIds.has(summary.id) ? { readOnlyHistory: true } : {}),
      ...(model ? { modelOverride: model } : {}),
    }
  }

  list(includeSnapshots = true) {
    const threads: ThreadSummary[] = []
    for (const [id, chat] of this.conversations) {
      if (!this.isDetached(chat.scope) && (includeSnapshots || !this.snapshotIds.has(id))) {
        threads.push(this.summary(chat))
      }
    }
    return threads
  }

  projectFolders() {
    return [...this.projects].map(([project, { detached }]) => ({
      project,
      folder: this.projectFolder(project),
      detached,
    }))
  }

  get runningCount() {
    let count = this.drafts.size
    for (const chat of this.conversations.values()) if (chat.running) count++
    return count
  }

  private coordinator(project: string, includeDetached = false) {
    if (!includeDetached && this.projects.get(project)?.detached) return
    const id = this.db.value('recent:' + project)
    const last = typeof id === 'string' ? this.conversations.get(id) : undefined
    if (last?.scope?.role === 'coordinator' && last.scope.project === project) return last
    return Array.from(this.conversations.values()).findLast(
      (chat) => chat.scope?.role === 'coordinator' && chat.scope.project === project,
    )
  }

  consult(threadId: string) {
    const { scope } = this.get(threadId)
    if (scope?.role === 'coordinator' && !this.isDetached(scope)) {
      this.db.setValue('recent:' + scope.project, threadId)
    }
  }

  project(project: string, fields?: Partial<Pick<ProjectDisplay, 'name' | 'folder'>>) {
    if (this.closing) throw new Error('Workspace is closing')
    const current = this.projects.get(project)
    const existing = this.coordinator(project, true)
    if (existing && !current?.detached) return this.summary(existing)
    const record = { display: { ...this.display(project), ...fields }, detached: false }
    const { coordinator } = this.db.registerProject(project, record, !existing)
    this.projects.set(project, record)
    return this.summary(coordinator ? this.attach(coordinator) : existing!)
  }

  changeProject(change: ProjectChange) {
    if (this.closing) throw new ProjectError('アプリを終了しています。')
    const { project } = change
    const existing = this.projects.get(project)
    if (!existing || existing.detached) throw new ProjectError('このプロジェクトは登録されていません。')
    if (this.projectInProgress(project)) {
      throw new ProjectError('実行中の依頼があるため、プロジェクトを変更できません。')
    }
    const record: ProjectRecord = {
      detached: change.kind === 'detach',
      display:
        change.kind === 'update'
          ? {
              ...existing.display,
              name: change.name,
              ...(change.folder === undefined ? {} : { folder: change.folder }),
            }
          : existing.display,
    }
    this.db.registerProject(project, record, false)
    this.projects.set(project, record)
  }

  private projectInProgress(project: string) {
    const isMember = (scope?: Scope) => scope && scope.role !== 'assistant' && scope.project === project
    if ([...this.conversations.values()].some((chat) => isMember(chat.scope) && chat.running)) return true
    const { active, requests } = this.db.ledger()
    return (
      active.some(
        (attempt) =>
          attempt.project === project ||
          isMember(this.conversations.get(attempt.draftFor ?? attempt.threadId)?.scope),
      ) ||
      requests.some(
        (request) =>
          !request.published && request.deliveries.some((delivery) => delivery.key.projectId === project),
      )
    )
  }

  create(scope?: Scope) {
    if (this.closing) throw new Error('Workspace is closing')
    if (scope === undefined) return this.summary(this.attach(this.db.create()))
    if (scope?.role === 'assistant') return this.summary(this.attach(this.db.create({ role: 'assistant' })))
    if ((scope?.role === 'coordinator' || scope?.role === 'task') && this.coordinator(scope.project)) {
      const summary = this.summary(this.attach(this.db.create({ role: scope.role, project: scope.project })))
      if (scope.role === 'coordinator') this.consult(summary.id)
      return summary
    }
    throw new Error('Unknown project')
  }

  roleSettings() {
    return structuredClone(this.settings)
  }

  usesProvider(id: string) {
    const { assistant, defaults, projects } = this.settings
    const roles = [
      assistant,
      defaults.coordinator,
      defaults.task,
      ...Object.values(projects).flatMap((p) => [p.coordinator, p.task]),
    ]
    return (
      roles.some((r) => r?.selection?.provider === id) ||
      [...this.models.values()].some((m) => m.provider === id) ||
      this.db.providerUsed(id)
    )
  }

  updateRoleSettings(change: RoleSettingsChange) {
    if (
      this.closing ||
      !validRoleSettingsChange(change) ||
      (change.target === 'project' && !this.coordinator(change.project)) ||
      (change.target === 'provider' && change.project !== undefined && !this.coordinator(change.project))
    ) {
      throw new Error('Invalid settings')
    }
    const next = applyRoleSettingsChange(this.settings, change)
    this.db.setValue('role-settings', next)
    this.settings = next
    this.delegation.permissionsChanged()
    return this.roleSettings()
  }

  providersChanged() {
    if (!this.closing) this.delegation.permissionsChanged()
  }

  setThreadModel(id: ThreadId, selection: Selection | null): CommandResult {
    if (
      this.closing ||
      this.snapshotIds.has(id) ||
      this.get(id).scope?.role !== 'task' ||
      this.isDetached(this.get(id).scope) ||
      (selection !== null && !validSelection(selection))
    )
      return { ok: false, error: 'このスレッドのモデルを設定できません。' }
    this.db.setValue('model:' + id, selection)
    if (selection) this.models.set(id, selection)
    else this.models.delete(id)
    this.delegation.permissionsChanged()
    return { ok: true }
  }

  delegations() {
    return this.delegation.view()
  }

  respond(action: DelegationCommand) {
    return this.delegation.command(action)
  }

  read(threadId: ThreadId) {
    const chat = this.get(threadId)
    if (this.isDetached(chat.scope)) throw new ProjectError('このプロジェクトの登録は解除されています。')
    return chat.read()
  }

  search(query: string) {
    return this.db.search(query).filter(({ threadId }) => !this.isDetached(this.get(threadId).scope))
  }

  send(
    threadId: ThreadId,
    text: string,
    after: number,
    options?: SendOptions,
    temporaryPermission?: Permission,
    messageId?: string,
    delivery?: 'interrupt' | 'queue',
  ): CommandResult {
    if (this.snapshotIds.has(threadId)) return readOnlyHistory
    const chat = this.get(threadId)
    if (this.isDetached(chat.scope)) return detachedProject
    if (!chat.scope) return chat.send(text, after, options)
    if (
      this.closing ||
      (delivery !== undefined && delivery !== 'interrupt' && delivery !== 'queue') ||
      typeof text !== 'string' ||
      text.length > MAX_INPUT ||
      !Number.isSafeInteger(after) ||
      after < 0 ||
      (options !== undefined && !validOptions(options)) ||
      (!text.trim() && !options?.files.length) ||
      (temporaryPermission !== undefined && !Object.hasOwn(permissions, temporaryPermission)) ||
      (messageId !== undefined && (typeof messageId !== 'string' || !messageId || messageId.length > 128))
    )
      return { ok: false, error: '送信内容と設定を確認してください。' }
    let fingerprint: string | undefined
    if (messageId) {
      const files = options?.files.map(({ name, type, data }) => [name, type, data]) ?? []
      fingerprint = createHash('sha256')
        .update(JSON.stringify([threadId, after, text, files, temporaryPermission]))
        .digest('hex')
      const sent = this.db.receipt(messageId)
      if (sent?.fingerprint !== undefined)
        return sent.fingerprint === fingerprint
          ? { ok: true }
          : { ok: false, error: '送信済みの内容と異なります。最新の発言と添付を確認してください。' }
      if (sent)
        return sent.thread_id === threadId &&
          Number(sent.turn_id) > after &&
          chat.at(Number(sent.turn_id))?.prompt.text === text
          ? { ok: true }
          : { ok: false, error: 'この送信はすでに処理されています。' }
    }
    if (after !== chat.summary().lastId) return { ok: false, error: '最新の発言を確認してください。' }
    this.consult(threadId)
    return this.delegation.send(
      { threadId, turnId: after + 1, messageId: messageId ?? randomUUID(), fingerprint },
      chat.scope,
      text,
      messageId ? undefined : options,
      temporaryPermission ?? (messageId ? undefined : options?.permission),
      options?.files ?? [],
      delivery,
    )
  }

  answer(threadId: ThreadId, turnId: number, requestId: string, values: unknown): CommandResult {
    const chat = this.conversations.get(threadId)
    if (!chat || this.closing || this.isDetached(chat.scope))
      return { ok: false, error: 'この質問は終了しました。' }
    return chat.answer(turnId, requestId, values)
  }

  stop(threadId: ThreadId, turnId: number): CommandResult {
    if (this.snapshotIds.has(threadId)) return readOnlyHistory
    const chat = this.get(threadId)
    if (this.isDetached(chat.scope)) return detachedProject
    return chat.scope ? this.delegation.stop(threadId, turnId) : chat.stop(turnId)
  }

  private launch(job: Execution, hooks: Dispatch, control: Kernel['delegation']): CommandResult {
    const a = job.attempt
    const draft = a.draftFor || a.recheck
    const source = a.draftFor ?? a.threadId
    if (this.snapshotIds.has(source) || this.snapshotIds.has(a.threadId)) return readOnlyHistory
    const chat = this.get(source)
    const scope = chat.scope
    if (!scope) throw new Error('Unknown role')
    if (this.isDetached(scope)) return detachedProject
    const role = () => {
      const resolved = resolveRoleSettings(
        this.settings,
        scope,
        this.models.get(source),
        this.harness.current?.(),
      )
      if (scope.role === 'assistant') return resolved
      const override =
        scope.role === 'task' ? this.settings.projects[scope.project]?.task?.workFolder : undefined
      return { ...resolved, workFolder: override ?? this.projectFolder(scope.project) }
    }
    const current = role()
    const selection = job.options?.selection ?? current.selection
    const generation = selection && this.harness.generation?.(selection.provider)
    const stillBound = () => !selection || this.harness.generation?.(selection.provider) === generation
    if (job.temporaryPermission === 'auto' && !offeredPermissions(selection?.provider).includes('auto'))
      return { ok: false, error: '選んだ接続先は自動レビューに対応していません。権限を選び直してください。' }
    const permission =
      draft || a.purpose === 'summary' ? 'chat' : (job.temporaryPermission ?? current.permission)
    const options: SendOptions = { files: job.files, permission, ...(selection ? { selection } : {}) }
    const directory = workingDirectory(current.workFolder)
    const memory = this.memory
    let basis: MemorySnapshot | undefined
    try {
      basis = memory?.read(scope)
    } catch {
      return { ok: false, error: '記憶の索引を読み取れませんでした。' }
    }
    const snapshot = basis
    const finished = new AbortController()
    const onFileChange = (path: string) => {
      if (!directory || !a.workId || job.readOnly || !path || path.includes('\0') || finished.signal.aborted)
        return
      const file = resolve(directory, path)
      const local = relative(directory, file)
      if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) return
      const outputs = (a.outputPaths ??= [])
      if (!outputs.includes(file)) outputs.push(file)
    }
    const currentSettings = () => {
      const latest = role()
      return (
        stillBound() &&
        !finished.signal.aborted &&
        !this.closing &&
        latest.permission === current.permission &&
        JSON.stringify(latest.selection) === JSON.stringify(current.selection) &&
        latest.workFolder === current.workFolder
      )
    }
    const policy: RunPolicy = {
      turnContext: JSON.stringify(job.context),
      system: decisionPrompt(
        a.purpose,
        job.context,
        current.instructions,
        snapshot && memoryInstructions(snapshot, !draft),
      ),
      directory,
      readOnly: job.readOnly,
      ...(memory && snapshot?.entries.length
        ? {
            readMemory: (target: unknown) =>
              stillBound() && !finished.signal.aborted
                ? memory.readDetail(scope, snapshot, target)
                : ({ ok: false, reason: 'unavailable' } as const),
          }
        : {}),
      spawned: hooks.spawned,
      nativeStarted: (revoke) =>
        this.delegation.operations.watchNative(a, job.readOnly, currentSettings, revoke),
      onFileChange,
      approveNative: (tool, details, signal) =>
        this.delegation.operations.authorize(
          a,
          permission === 'chat' ? 'chat' : 'ask',
          job.readOnly,
          tool,
          directory ?? 'Assistant',
          details || tool,
          () => currentSettings() && !signal.aborted,
        ),
      started: (steer) =>
        hooks.started(
          steer &&
            ((instruction, receipt) => {
              const latest = role()
              if (
                !stillBound() ||
                (job.readOnly && a.purpose === 'work') ||
                (instruction.temporaryPermission ?? latest.permission) !== permission ||
                latest.permission !== current.permission ||
                latest.workFolder !== current.workFolder ||
                latest.instructions !== current.instructions ||
                JSON.stringify(latest.selection) !== JSON.stringify(current.selection)
              )
                return false
              return steer(instruction, receipt)
            }),
        ),
      authorize: async (tool, target, content, signal, activeModel) => {
        const model = selection ?? activeModel
        const allowed = await this.delegation.operations.authorize(
          a,
          permission,
          job.readOnly,
          tool,
          target,
          content,
          () => currentSettings() && !signal.aborted,
          permission === 'auto' && model && offeredPermissions(model.provider).includes('auto')
            ? (request) =>
                reviewOperation(
                  this.harness,
                  scope,
                  model,
                  request,
                  AbortSignal.any([signal, finished.signal]),
                  directory,
                  { tool, target, content },
                )
            : undefined,
        )
        if (allowed && a.workId && (tool === 'write' || tool === 'edit')) {
          const path = JSON.parse(content)?.path
          if (typeof path !== 'string' || !path || path.includes('\0')) return false
          onFileChange(resolve(target, path))
        }
        return allowed
      },
    }
    const admitted = () => {
      const input = a.source ?? a.direct
      if (input && !a.recheck) this.db.recordMessage(input.messageId, source, a.turnId)
      hooks.admitted()
    }
    if (draft) {
      const abort = new AbortController()
      admitted()
      const done = this.runPrivate(job, scope, chat.session(), options, policy, abort.signal, hooks)
      this.drafts.set(a.id, { abort, done })
      void done.finally(() => this.drafts.delete(a.id))
      return { ok: true }
    }
    let proposal: Proposal | undefined
    return chat.send(job.prompt, a.turnId - 1, options, {
      relay:
        a.requestId && !a.direct
          ? {
              requestId: a.requestId,
              from:
                a.purpose === 'plan'
                  ? 'assistant'
                  : a.purpose === 'work' || a.purpose === 'review'
                    ? 'coordinator'
                    : 'system',
            }
          : undefined,
      policy,
      admitted,
      projectReply: (raw, questions) => {
        if (a.slot.phase !== 2) throw new UnconfirmedStart()
        if (!raw.trim() && questions && (a.purpose === 'work' || a.purpose === 'review')) {
          proposal = { hvc: 'work', status: 'question', text: questions, checked: '', unverified: '' }
          return questions
        }
        proposal = parseProposal(a.purpose, raw || questions || '')
        if (proposal.hvc === 'work') proposal.changedFiles?.forEach(onFileChange)
        if (proposal.memory && memory && snapshot) {
          let result
          try {
            result = memory.compareAndSave(scope, snapshot, proposal.memory)
          } catch {
            throw new ConversationError('記憶を保存できませんでした。')
          }
          if (!result.ok)
            throw new ConversationError(
              {
                conflict:
                  'ほかの担当が記憶を更新したため、古い内容での上書きを止めました。最新版を読み直してください。',
                unread: '記憶の最新版を読んでから更新してください。',
                invalid: '記憶の更新内容を確認できませんでした。',
              }[result.reason],
            )
        }
        const visible = displayReply(proposal, control)
        return raw && questions ? visible + '\n\n' + questions : visible
      },
      onHarnessExit: (turn, uncertain) => {
        finished.abort()
        if (turn.phase === 'completed' && proposal) hooks.onHarnessExit({ ok: true, proposal })
        else
          hooks.onHarnessExit({
            ok: false,
            stopped: turn.phase === 'cancelled',
            uncertain,
            error: turn.error || '実行が中断されました。',
          })
      },
    })
  }

  private async runPrivate(
    job: Execution,
    scope: Scope,
    session: Uint8Array | undefined,
    options: SendOptions,
    policy: RunPolicy,
    signal: AbortSignal,
    hooks: Dispatch,
  ) {
    let reply = ''
    let proposal: Proposal
    try {
      await this.harness.run({
        prompt: job.prompt,
        history: () =>
          this.get(job.attempt.draftFor ?? job.attempt.threadId)
            .read()
            .turns.filter((t) => t.phase === 'completed'),
        session,
        options,
        policy,
        scope,
        signal,
        progress: (p) => {
          if (p.type === 'reply') reply = p.text
        },
      })
      proposal = parseProposal(job.attempt.purpose, reply)
    } catch (error) {
      hooks.onHarnessExit({
        ok: false,
        stopped: signal.aborted,
        uncertain: error instanceof UnconfirmedStart,
        error: error instanceof ConversationError ? error.message : '最終返信を生成できませんでした。',
      })
      return
    }
    hooks.onHarnessExit({ ok: true, proposal })
  }

  async close() {
    if (this.closing) return
    this.closing = true
    this.delegation.close()
    try {
      for (const d of this.drafts.values()) d.abort.abort()
      await Promise.all([
        ...Array.from(this.conversations.values(), (chat) => chat.close()),
        ...Array.from(this.drafts.values(), (d) => d.done),
      ])
    } finally {
      this.db.close()
    }
  }
}
