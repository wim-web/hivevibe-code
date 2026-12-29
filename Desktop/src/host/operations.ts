import { randomUUID } from 'node:crypto'
import type { Permission } from '../settings.ts'
import type { ThreadSummary } from '../thread.ts'
import type { DelegationCommand, ReportView } from '../delegation.ts'
import type { ApprovalKey, DelegationKernel, HandlingAction, ReportHandling } from './delegation-kernel.ts'
import {
  awaitingChoice,
  report,
  revisedWrite,
  type Approval,
  type Attempt,
  type Delivery,
  type Ledger,
  type Work,
} from './delegation-state.ts'
import { transitions } from './assignments.ts'

function permissionFor(permission: Permission, tool: string, readOnly: boolean) {
  if (
    permission === 'chat' ||
    !['read', 'edit', 'write', 'bash'].includes(tool) ||
    (readOnly && tool !== 'read')
  )
    return 'deny'
  if (permission === 'full' || (permission === 'edit' && tool !== 'bash')) return 'allow'
  return 'ask'
}

function reasonForApproval(permission: Permission, tool: string, target: string, content: string) {
  const reason =
    permission === 'ask'
      ? '実行前に承認が必要なため'
      : permission === 'auto'
        ? '自動レビューで判断できなかったため'
        : 'コマンドを実行するため'
  let destination = target
  if (tool !== 'bash') {
    try {
      const path = JSON.parse(content)?.path
      if (typeof path === 'string' && path) destination = path
    } catch {
      destination = target
    }
  }
  return reason + '、担当スレッドで ' + tool + ' の許可が必要です。\n\n対象　' + destination
}

export interface OwnerScope {
  originals: string[]
  task?: string
  previouslyReadOnly: boolean
}

export class Operations {
  private readonly pending = new Map<string, Approval>()
  private readonly state: Ledger
  private readonly control: DelegationKernel
  private readonly changed: () => void
  private readonly thread: (id: string) => ThreadSummary | undefined
  private readonly originals: (a: Attempt, d?: Delivery, w?: Work) => string[]

  constructor(
    control: DelegationKernel,
    state: Ledger,
    changed: () => void,
    thread: (id: string) => ThreadSummary | undefined,
    originals: (a: Attempt, d?: Delivery, w?: Work) => string[],
  ) {
    this.control = control
    this.state = state
    this.changed = changed
    this.thread = thread
    this.originals = originals
  }

  list() {
    return Array.from(this.pending.values(), (p) => p.view)
  }

  private work(a: Attempt) {
    const r = this.state.requests.find((r) => r.id === a.requestId)
    const d = r?.deliveries.find((d) => d.key.projectId === a.project)
    const w = d?.works.find((w) => w.id === a.workId)
    return { r, d, w }
  }

  private active(a: Attempt, tool: string) {
    const current = this.state.active.find((run) => run.threadId === a.threadId)
    if (current?.id !== a.id || current.slot.phase !== 2 || current.recovery !== 0) return false
    if (!a.requestId) return true
    const { r, d, w } = this.work(a)
    if (!r || !d || r.published || r.cancelled || r.paused || r.scopeQuestion || d.stopped) return false
    const applies = (workId?: string) => !workId || !a.workId || a.workId === workId
    const awaitingDecision =
      awaitingChoice(this.control, r, d, a.workId) ||
      d.issues.some((i) => (i.kind === 'correct' || i.kind === 'cancel') && applies(i.workId))
    if (awaitingDecision && !(tool === 'read' && (a.probe || a.purpose === 'assess'))) return false
    const ownerAddition = w && d.instructions.findLast((i) => !i.workId || i.workId === w.id)
    const ownerCanRevise =
      w &&
      ownerAddition?.workId === w.id &&
      ownerAddition.source.threadId === a.threadId &&
      ownerAddition.source.turnId === a.turnId
    if (
      tool !== 'read' &&
      (d.brief.review === 'only' ||
        w?.reviewOnly ||
        w?.verifyOnly ||
        a.review ||
        a.probe ||
        (!ownerCanRevise && !(w && revisedWrite(d, w)) && (d.brief.access === 'read' || w?.readOnly)))
    )
      return false
    return (
      !a.workId ||
      (!!w &&
        !w.cancel &&
        w.version === a.version &&
        (!a.review || (!w.cancelReview && w.review?.phase === 3)))
    )
  }

  async authorize(
    a: Attempt,
    permission: Permission,
    readOnly: boolean,
    tool: string,
    target: string,
    content: string,
    currentSettings: () => boolean,
    judge?: (scope: OwnerScope) => Promise<boolean>,
    review?: (scope: OwnerScope) => Promise<boolean>,
  ) {
    const { d, w } = this.work(a)
    const version = a.version
    const gate = permissionFor(permission, tool, readOnly)
    const needsJudgment =
      tool !== 'read' &&
      (a.source ||
        (w &&
          d &&
          (revisedWrite(d, w) ||
            d.instructions.some((i) => i.workId === w.id && i.source.threadId === w.threadId))))
    const latestInput = () =>
      d?.instructions.findLast((i) => !i.withdrawn && (!w || !i.workId || i.workId === w.id))
    const input = needsJudgment ? latestInput() : undefined
    const valid = () =>
      currentSettings() && version === a.version && (!needsJudgment || latestInput() === input)
    if (needsJudgment) {
      if (!judge || gate === 'deny' || !valid() || !this.active(a, tool) || !target || !content) return false
      const originals = this.originals(a, d, w)
      if (
        !originals.at(-1)?.trim() ||
        !(await judge({
          originals,
          task: w?.title,
          previouslyReadOnly: !!w?.readOnly || d?.brief.access === 'read',
        }))
      )
        return false
    }
    let reviewed = false
    if (
      permission === 'auto' &&
      gate === 'ask' &&
      review &&
      content &&
      target &&
      this.active(a, tool) &&
      valid()
    ) {
      const originals = this.originals(a, d, w)
      if (originals.some((line) => line.trim())) {
        reviewed = await review({
          originals,
          task: w?.title,
          previouslyReadOnly: !!w?.readOnly || d?.brief.access === 'read',
        })
      }
    }
    let phase: number = this.control.approvalIssue({
      inScope: this.active(a, tool) && valid() && gate !== 'deny' && !!content && !!target,
      needsConfirmation: gate === 'ask' && !reviewed,
    })
    if (phase === 1) return false
    const id = randomUUID()
    const key: ApprovalKey = {
      operationId: id,
      requestId: a.requestId ?? a.id,
      threadId: a.threadId,
      attemptId: a.id,
      targetId: target,
      contentId: JSON.stringify([tool, content]),
    }
    if (phase === 2) {
      const view = { id, threadId: a.threadId, turnId: a.turnId, tool, detail: target + '\n' + content }
      const confirmation = Promise.withResolvers<boolean>()
      this.pending.set(id, { view, phase, attempt: a, target, content, resolve: confirmation.resolve, valid })
      const request = this.state.requests.find((r) => r.id === a.requestId)
      if (request && request.origin.threadId !== a.threadId) {
        request.reports.push(
          report(id, 'approval', reasonForApproval(permission, tool, target, content), a.threadId),
        )
      }
      this.changed()
      const granted = await confirmation.promise
      if (!granted || !this.active(a, tool) || !valid()) return false
      phase = transitions(this.control)(9, phase, 'grant', granted)
    }
    const current = this.state.active.find((run) => run.threadId === a.threadId)
    if (!current) return false
    const bound = this.control.consumeApproval({
      phase,
      active: this.active(a, tool),
      inScope: valid(),
      expected: key,
      received: {
        ...key,
        requestId: current.requestId ?? current.id,
        threadId: current.threadId,
        attemptId: current.id,
      },
    })
    const thread = this.thread(a.threadId)
    return (
      !!thread &&
      this.control.useOperation({
        phase,
        slot: current.slot,
        recoveryPhase: current.recovery,
        turnPhase: thread.phase === 'running' ? 1 : 0,
        activeTurn: thread.lastId,
        turn: a.turnId,
        inScope: valid(),
        bound,
      }) === 4
    )
  }

  private finish(p: Approval, allow: boolean) {
    this.pending.delete(p.view.id)
    const r = this.state.requests.find((r) => r.id === p.attempt.requestId)
    if (r) r.reports = r.reports.filter((x) => x.id !== p.view.id)
    p.resolve(allow)
  }

  respond(command: Extract<DelegationCommand, { kind: 'approve' }>) {
    const p = this.pending.get(command.id)
    if (!p || typeof command.allow !== 'boolean' || p.view.threadId !== command.threadId) return false
    if (!this.active(p.attempt, p.view.tool) || !p.valid()) {
      this.invalidate()
      this.changed()
      return false
    }
    if (!command.allow) p.phase = transitions(this.control)(9, p.phase, 'reject', p.view.id === command.id)
    this.finish(p, command.allow)
    return true
  }

  invalidate(attempt?: Attempt) {
    for (const p of this.pending.values()) {
      if (attempt ? p.attempt.id !== attempt.id : this.active(p.attempt, p.view.tool) && p.valid()) continue
      p.phase = transitions(this.control)(9, p.phase, 'invalidate')
      this.finish(p, false)
    }
  }
}

export function respond(control: DelegationKernel, r: ReportView, action: HandlingAction, until?: number) {
  const current: ReportHandling = {
    deliveryPhase: 6,
    read: r.read,
    handling: r.response === 'later' ? 'held' : r.response === 'handled' ? 'handled' : 'pending',
    reportId: r.id,
    holdId: r.hold,
  }
  const next = control.respond(current, action)
  if (!next) return false
  r.read = next.read
  r.hold = next.holdId
  r.response = next.handling === 'handled' ? 'handled' : next.handling === 'held' ? 'later' : 'open'
  if (action.kind === 'hold') r.until = until
  if (r.response !== 'later') r.until = undefined
  return true
}
