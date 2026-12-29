import { randomUUID } from 'node:crypto'
import type { Permission } from '../settings.ts'
import type { ThreadSummary } from '../thread.ts'
import type { DelegationCommand, ReportView } from '../delegation.ts'
import type { ApprovalKey, DelegationKernel, HandlingAction, ReportHandling } from './delegation-kernel.ts'
import {
  pendingDecision,
  report,
  revisedWrite,
  type Approval,
  type Attempt,
  type Delivery,
  type Ledger,
  type Work,
} from './delegation-state.ts'
import { transitions } from './assignments.ts'
import type { ReviewContext } from './owner-scope.ts'

const readers = new Set(['read', 'grep', 'ls', 'find'])

function permissionFor(permission: Permission, tool: string, readOnly: boolean) {
  if (permission === 'chat' || !tool) return 'deny'
  if (readOnly && !readers.has(tool) && tool !== 'inspect') return 'deny'
  if (!readOnly && tool === 'inspect') return 'deny'
  if (
    permission === 'full' ||
    (permission === 'edit' && (readers.has(tool) || tool === 'write' || tool === 'edit'))
  )
    return 'allow'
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
  if (tool !== 'bash' && tool !== 'inspect') {
    try {
      const path = JSON.parse(content)?.path
      if (typeof path === 'string' && path) destination = path
    } catch {
      destination = target
    }
  }
  return reason + '、担当スレッドで ' + tool + ' の許可が必要です。\n\n対象　' + destination
}

export class Operations {
  private readonly pending = new Map<string, Approval>()
  private readonly native = new Map<string, { valid: () => boolean; revoke: () => void }>()
  private readonly state: Ledger
  private readonly control: DelegationKernel
  private readonly changed: () => void
  private readonly thread: (id: string) => ThreadSummary | undefined
  private readonly reviewContext: (a: Attempt, d?: Delivery, w?: Work) => ReviewContext

  constructor(
    control: DelegationKernel,
    state: Ledger,
    changed: () => void,
    thread: (id: string) => ThreadSummary | undefined,
    reviewContext: (a: Attempt, d?: Delivery, w?: Work) => ReviewContext,
  ) {
    this.control = control
    this.state = state
    this.changed = changed
    this.thread = thread
    this.reviewContext = reviewContext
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

  private active(a: Attempt, tool: string, watchingSession = false) {
    const current = this.state.active.find((run) => run.threadId === a.threadId)
    if (current?.id !== a.id || current.slot.phase !== 2 || current.recovery !== 0) return false
    if (!a.requestId) return true
    const { r, d, w } = this.work(a)
    if (!r || !d || r.published || r.cancelled || r.paused || r.scopeQuestion || d.stopped) return false
    const read = readers.has(tool) || tool === 'inspect'
    if (pendingDecision(this.control, r, d, a.workId) && !(read && (a.probe || a.purpose === 'assess')))
      return false
    if (
      !read &&
      (d.brief.review === 'only' ||
        w?.reviewOnly ||
        w?.verifyOnly ||
        a.review ||
        a.probe ||
        (!(w && revisedWrite(d, w)) && (d.brief.access === 'read' || w?.readOnly)))
    )
      return false
    if (!a.workId) return true
    if (!w || w.cancel || (a.review && w.cancelReview)) return false
    if (watchingSession) {
      const pending = (a.review ? w.review : w)?.queued?.[0]
      if (
        pending?.steering === 'sending' &&
        pending.steeringAttemptId === a.id &&
        pending.version === w.version
      )
        return true
    }
    return w.version === a.version && (!a.review || w.review?.phase === 3)
  }

  // Native tools run inside the provider process. Revoking the attempt must
  // also stop that process, since there is no per-command callback to reject.
  watchNative(a: Attempt, readOnly: boolean, currentSettings: () => boolean, revoke: () => void) {
    const valid = () => currentSettings() && this.active(a, readOnly ? 'read' : 'bash', true)
    if (!valid()) return revoke()
    this.native.set(a.id, { valid, revoke })
  }

  async authorize(
    a: Attempt,
    permission: Permission,
    readOnly: boolean,
    tool: string,
    target: string,
    content: string,
    currentSettings: () => boolean,
    review?: (context: ReviewContext) => Promise<boolean>,
  ) {
    const { d, w } = this.work(a)
    const version = a.version
    const gate = permissionFor(permission, tool, readOnly)
    const latestInput = () =>
      d?.instructions.findLast((i) => !i.withdrawn && (!w || !i.workId || i.workId === w.id))
    const input = latestInput()
    const valid = () => currentSettings() && version === a.version && latestInput() === input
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
      const context = this.reviewContext(a, d, w)
      if (context.originals.some((line) => line.trim())) reviewed = await review(context)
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
    for (const [id, run] of this.native) {
      if (attempt ? id !== attempt.id : run.valid()) continue
      this.native.delete(id)
      run.revoke()
    }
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
