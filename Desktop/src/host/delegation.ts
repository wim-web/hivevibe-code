import { randomUUID } from 'node:crypto'
import type { DelegationCommand, DelegationView } from '../delegation.ts'
import type { Permission, SendOptions } from '../settings.ts'
import type { CommandResult, Scope } from '../thread.ts'
import type { DelegationKernel, SlotAction } from './delegation-kernel.ts'
import { Assignments, issue, requireValue, summaryData, transitions } from './assignments.ts'
import { inputContext, originals, projectContext, Routing } from './routing.ts'
import { Operations, respond } from './operations.ts'
import { directReviewContext } from './owner-scope.ts'
import { ConversationError, UnconfirmedStart, type Steer, type SteerStatus } from './harness.ts'
import { ownerPlan, type OwnerEvent, type OwnerPlan } from './owner-inputs.ts'
import type { Proposal, Purpose } from './proposals.ts'
import {
  awaitingChoice,
  complete,
  describeRequest,
  evidence,
  inputEvidence,
  localConsultation,
  pendingDecision,
  report,
  reportKind,
  revisedWrite,
  stopping,
  terminal,
  type Attempt,
  type DelegationHost,
  type Delivery,
  type Execution,
  type Ledger,
  type Outcome,
  type PendingInput,
  type Request,
  type Reservation,
  type Result,
  type Source,
  type Work,
} from './delegation-state.ts'

const stale = { ok: false, error: '依頼の状態が変わりました。最新の内容を確認してください。' } as const
const success = { ok: true } as const
const steerRejected = 'Piが軌道修正を受け付けなかったため、予約に残して一時停止しました。'
const steerUncertain = '軌道修正の到着を確認できないため、再送せず一時停止しました。'
const interrupted = '前回の実行は中断されました。状況を確認してから再開を指示してください。'

const staleQuestion = 'その質問は回答を受け付けていません。操作の承認は実行するスレッドで行ってください。'

export class Delegation {
  private readonly host: DelegationHost
  private readonly control: DelegationKernel
  private readonly move: ReturnType<typeof transitions>
  private readonly state: Ledger
  private readonly assignments: Assignments
  private readonly routing: Routing
  readonly operations: Operations
  private revision = 0
  private closing = false
  private readonly steering = new Map<string, Steer>()
  private wake?: NodeJS.Timeout

  constructor(host: DelegationHost, control: DelegationKernel, state: Ledger = { requests: [], active: [] }) {
    this.host = host
    this.state = state
    this.control = control
    this.move = transitions(control)
    this.assignments = new Assignments(control, host)
    this.routing = new Routing(state, host, this.assignments, control)
    this.operations = new Operations(
      control,
      state,
      () => this.save(),
      (id) => host.list().find((t) => t.id === id),
      (a, d, w) => {
        if (a.source) {
          const { threadId, turnId } = a.source
          const previous = turnId > 1 ? host.message({ threadId, turnId: turnId - 1 }) : undefined
          return directReviewContext(host.message(a.source).prompt.text, previous)
        }
        return { originals: d ? this.originals(d, w).original.map((i) => i.text) : [], task: w?.title }
      },
    )
    this.restore()
    this.scheduleWake()
  }

  view(): DelegationView {
    const approvals = this.operations.list()
    return {
      revision: this.revision,
      requests: this.state.requests
        .filter((r) => !localConsultation(r))
        .map((r) => describeRequest(r, this.state.active, approvals, this.host.projectName)),
      approvals,
    }
  }

  private save(accepted?: Source) {
    this.operations.invalidate()
    this.host.save(this.state, accepted)
    this.revision++
    this.host.changed(this.view())
  }

  private slot(run: Attempt, kind: SlotAction['kind']) {
    run.slot = requireValue(this.control.slot(run.slot, { kind, threadId: run.threadId, attemptId: run.id }))
  }

  private busy(threadId: string) {
    return this.state.active.some((run) => run.threadId === threadId)
  }

  private attempt(threadId: string, purpose: Purpose, r?: Request, d?: Delivery, w?: Work): Attempt {
    const last = this.host.list().find((t) => t.id === threadId)?.lastId ?? 0
    const run: Attempt = {
      id: randomUUID(),
      threadId,
      turnId: last + 1,
      purpose,
      requestId: r?.id,
      project: d?.key.projectId,
      workId: w?.id,
      version: w?.version ?? d?.instructions.length ?? r?.version ?? 1,
      recovery: 0,
      slot: { threadId, phase: 0, stopRequested: false },
    }
    this.slot(run, 'reserve')
    return run
  }

  private launch(job: Execution, admit?: () => void, start?: () => void): CommandResult {
    const a = job.attempt
    if (this.closing || this.busy(a.threadId)) return stale
    this.state.active.push(a)
    let result: CommandResult
    try {
      result = this.host.launch(job, {
        admitted: () => {
          admit?.()
          this.host.save(this.state, a.recheck ? undefined : a.source)
        },
        started: (steer) => {
          if (this.closing || a.slot.phase !== 1 || !this.state.active.includes(a)) return
          start?.()
          this.slot(a, 'started')
          if (steer) this.steering.set(a.id, steer)
          this.save()
        },
        spawned: (pid) => {
          if (!this.state.active.includes(a) || ![1, 2].includes(a.slot.phase))
            throw new ConversationError('起動前に停止されました。')
          a.pid = pid
          this.host.save(this.state)
        },
        onHarnessExit: (result) => this.onHarnessExit(a, result),
      })
    } catch {
      result = { ok: false, error: '担当の実行を準備できませんでした。設定と保存先を確認してください。' }
    }
    if (!result.ok) {
      if (a.source) this.release(a)
      else this.onHarnessExit(a, { ok: false, error: result.error, stopped: false })
    }
    return result
  }

  send(
    source: Source,
    scope: Scope,
    text: string,
    options?: SendOptions,
    temporaryPermission?: Permission,
    files = options?.files ?? [],
    delivery?: 'interrupt' | 'queue',
  ): CommandResult {
    for (const run of [...this.state.active])
      if (run.threadId === source.threadId && run.slot.phase === 4) this.reconcile(run)
    if (scope.role === 'task') {
      const current = this.state.active.find((a) => a.threadId === source.threadId)
      const linked = this.routing.related(source.threadId)
      const request = linked.find((r) => r.id === current?.requestId) ?? linked.at(-1)
      const d = request?.deliveries.find((d) => d.key.projectId === scope.project)
      const w = d?.works.find((w) => w.threadId === source.threadId || w.review?.threadId === source.threadId)
      if (request && d && w) {
        if (
          request.paused ||
          request.scopeQuestion ||
          request.cancelled ||
          d.stopped ||
          w.cancel ||
          (w.cancelReview && w.review?.threadId === source.threadId) ||
          awaitingChoice(this.control, request, d, w.id)
        )
          return stale
        const reviewer = w.review?.threadId === source.threadId ? w.review : undefined
        if (reviewer && ![2, 3, 4, 5, 7, 8, 14].includes(reviewer.phase)) return stale
        const queue = ((reviewer ?? w).queued ??= [])
        const duplicate = queue.find((m) => m.messageId === source.messageId)
        if (duplicate) return duplicate.text === text ? success : stale
        const received = d.instructions.find((i) => i.source.messageId === source.messageId && i.steered)
        if (received)
          return received.source.threadId === source.threadId && received.steered?.text === text
            ? success
            : stale
        const steer =
          delivery === 'interrupt' &&
          !queue.length &&
          !files.length &&
          current?.requestId === request.id &&
          current.workId === w.id &&
          !current.probe &&
          current.slot.phase === 2 &&
          current.version === w.version &&
          (reviewer ? reviewer.phase === 3 : w.phase === 2)
            ? this.steering.get(current.id)
            : undefined
        this.routing.revise(request)
        if (reviewer) {
          if ([3, 4, 5, 7].includes(reviewer.phase)) {
            reviewer.phase = this.move(11, reviewer.phase, 'outdated')
            reviewer.result = undefined
            d.issues = d.issues.filter((i) => i.workId !== w.id || i.kind !== 'findings')
          }
          if (reviewer.phase === 14 && w.phase === 4) {
            reviewer.phase = this.move(
              11,
              14,
              'review-again',
              w.result?.artifactVersion === w.artifactVersion,
            )
          }
        } else
          this.assignments.revise(
            d,
            w,
            '本人がこの作業スレッドに追記しました。最新の原文と既存の条件を照合してください。',
          )
        const addition: Reservation = {
          messageId: source.messageId,
          text,
          files,
          temporaryPermission,
          version: w.version,
        }
        queue.push(addition)
        d.summary = undefined
        if (steer && current) {
          addition.steering = 'sending'
          addition.steeringAttemptId = current.id
          if (!reviewer) w.instructionPhase = this.move(7, 0, 'interrupt')
          this.save(source)
          const sent = steer(addition, (status) => {
            if (!this.closing) this.steerReceipt(current, addition, status)
          })
          if (sent) return success
          delete addition.steering
          delete addition.steeringAttemptId
          if (!reviewer) w.instructionPhase = this.move(7, 0, 'queue')
        }
        this.save(steer && current ? undefined : source)
        this.pump()
        return success
      }
    }
    if (this.busy(source.threadId)) return stale
    const a = this.attempt(source.threadId, scope.role)
    if (a.turnId !== source.turnId) return stale
    if (scope.role === 'assistant') this.reconcileInputRetries(source.threadId)
    a.source = source
    const context = inputContext(this.state, this.host, scope, a.threadId, a.turnId, files)
    const result = this.launch({
      attempt: a,
      prompt: text,
      context,
      files,
      options,
      temporaryPermission,
      readOnly: false,
    })
    if (result.ok) this.save()
    return result
  }

  private steerReceipt(a: Attempt, input: Reservation, status: SteerStatus) {
    const { r, d, w } = this.byAttempt(a)
    const review = a.review ? w?.review : undefined
    const queue = (review ?? w)?.queued
    if (
      !r ||
      !d ||
      !w ||
      input.steering !== 'sending' ||
      input.steeringAttemptId !== a.id ||
      !queue?.includes(input) ||
      !this.state.active.includes(a) ||
      a.slot.stopRequested
    )
      return
    if (status === 'received') {
      queue.splice(queue.indexOf(input), 1)
      d.instructions.push({
        source: { threadId: a.threadId, turnId: a.turnId, messageId: input.messageId },
        workId: w.id,
        note: review ? 'レビュー担当への軌道修正' : '作業スレッドへの軌道修正',
        steered: { text: input.text, version: input.version, attemptId: a.id },
      })
      a.version = input.version
      if (review && !queue.length && review.phase === 2 && a.artifactVersion === w.artifactVersion) {
        review.phase = this.move(11, 2, 'start', review.version === w.artifactVersion)
      } else if (!review && w.version === input.version && w.instructionPhase === 1) {
        w.instructionPhase = this.move(7, 1, 'received')
      }
    } else {
      input.steering = status
      if (!review && w.version === input.version && w.instructionPhase === 1) {
        w.instructionPhase = status === 'uncertain' ? this.move(7, 1, 'uncertain') : this.move(7, 0, 'queue')
      }
      this.pause(r, status === 'rejected' ? steerRejected : steerUncertain)
    }
    this.save()
  }

  private release(a: Attempt) {
    this.steering.delete(a.id)
    this.operations.invalidate(a)
    this.slot(a, a.slot.phase === 4 ? 'reconciled-settled' : 'settled')
    this.state.active = this.state.active.filter((x) => x.id !== a.id)
  }

  private byAttempt(a: Attempt) {
    const r = this.state.requests.find((r) => r.id === a.requestId)
    const d = r?.deliveries.find((d) => d.key.projectId === a.project)
    const w = d?.works.find((w) => w.id === a.workId)
    return { r, d, w }
  }

  private pause(r: Request, text: string) {
    if (r.published || r.paused) return
    r.paused = text
    r.reports.push(report(randomUUID(), 'unknown', text))
  }

  private input(r: Request, event: OwnerEvent) {
    return ownerPlan(this.control, this.host, this.state, r, event)
  }

  private deferInput(attempt: Attempt, reason: 'uncertain' | 'failed' = 'failed') {
    const source = requireValue(attempt.source)
    const kind = attempt.recheck ? (reason === 'uncertain' ? 'recheckUncertain' : 'recheckFailed') : reason
    for (const r of this.routing.related(source.threadId)) {
      if (!stopping(r)) r.inputs = this.input(r, { kind, source }).inputs
    }
  }

  private applyInputs(r: Request, plan: OwnerPlan) {
    r.inputs = plan.inputs
    while (plan.effect === 'apply' && !stopping(r)) {
      const input = plan.head
      let kind: 'routed' | 'rejected' = 'routed'
      try {
        this.routing.accept(input.source, input.proposal)
      } catch (error) {
        if (r.published) throw error
        if (input.proposal.intent === 'answer') this.failedInput(input.source, staleQuestion)
        else kind = 'rejected'
      }
      plan = this.input(r, { kind, input })
      r.inputs = plan.inputs
    }
    return plan
  }

  private reconcileInputRetries(threadId: string) {
    const thread = this.host.list().find((t) => t.id === threadId)
    if (thread?.scope?.role !== 'assistant') return
    for (const r of this.routing.related(threadId)) {
      if (stopping(r) || !r.inputs?.length) continue
      for (const i of r.inputs) {
        if (i.state !== 'unclassified' || i.reason !== 'legacy' || i.source.threadId !== threadId) continue
        const turnId = i.source.turnId + 1
        if (turnId > thread.lastId) continue
        r.inputs = this.input(r, { kind: 'recover', source: { threadId, turnId } }).inputs
      }
      this.applyInputs(r, this.input(r, { kind: 'observe' }))
    }
  }

  private acceptInput(a: Attempt, source: Source, proposal: Proposal) {
    const related = this.routing.related(source.threadId)
    const change = proposal.hvc === 'change' && proposal.intent !== 'status' ? proposal : undefined
    const ordered = change?.intent === 'correct' || change?.intent === 'answer' ? change : undefined
    const target = change && related.find((r) => r.id === change.requestId)
    const plans = new Map<Request, OwnerPlan>()
    const event: OwnerEvent = {
      kind: a.recheck ? 'recheck' : 'accepted',
      source,
      assistant: a.purpose === 'assistant',
      change: ordered,
    }
    for (const r of related) {
      if (r.inputs?.length || (ordered && r === target)) plans.set(r, this.input(r, event))
    }
    if (a.recheck) {
      const resolved = new Set<string>()
      for (const [r, plan] of plans) if (plan.resolved) resolved.add(r.id)
      if (!resolved.size) return
      if (proposal.hvc === 'change') {
        if (!resolved.has(proposal.requestId) || proposal.additionalRequests?.some((id) => !resolved.has(id)))
          return
      }
      if (
        (proposal.hvc === 'answer' || proposal.hvc === 'clarify') &&
        proposal.resolveProjectRequestId &&
        !resolved.has(proposal.resolveProjectRequestId)
      )
        return
      if (proposal.hvc === 'delegate' && proposal.requestId && !resolved.has(proposal.requestId)) return
    }
    if (target?.inputs?.length && change?.intent === 'resume' && !plans.get(target)?.resolved) {
      this.resume(target, true)
      return
    }
    if (target?.paused && !target.inputs?.length && !this.resume(target, false))
      throw new ConversationError('前の実行の終了を確認できません。')

    if (!ordered) this.routing.accept(source, proposal)
    else if (!target) {
      const closed = requireValue(this.state.requests.find((r) => r.id === ordered.requestId && r.published))
      const approved = this.input(closed, event)
      const head = requireValue(approved.effect === 'apply' && approved.head)
      this.routing.accept(head.source, head.proposal)
    }
    const initiator = typeof a.recheck === 'object' ? a.recheck.requestId : undefined
    for (const [r, plan] of plans) {
      if (localConsultation(r) || r.published || stopping(r)) continue
      const next = this.applyInputs(r, plan)
      if (this.control.resumeInput(r, initiator, target?.id, plan.resolved, next.inputs.length))
        this.resume(r, initiator === r.id)
    }
  }

  private recheck(source: Source, requestId: string) {
    const threadId = source.threadId
    if (this.busy(threadId)) return false
    const scope = this.host.list().find((t) => t.id === threadId)?.scope
    if (!scope || scope.role === 'task') return false
    const turn = this.host.message(source)
    const attempt = this.attempt(threadId, scope.role)
    attempt.recheck = { requestId }
    attempt.source = source
    attempt.turnId = source.turnId
    const context = {
      ...inputContext(this.state, this.host, scope, threadId, source.turnId, turn.options?.files ?? []),
      recovery: 'この発言の振り分けだけを再確認してください。訂正を status として処理しないでください。',
    }
    return this.launch({
      attempt,
      prompt: turn.prompt.text,
      context,
      files: turn.options?.files ?? [],
      readOnly: true,
    }).ok
  }

  private onHarnessExit(a: Attempt, result: Result) {
    if (!this.state.active.some((x) => x.id === a.id && x.threadId === a.threadId)) return
    const { r, d, w } = this.byAttempt(a)
    const stopped = a.slot.stopRequested
    const queue = a.review ? w?.review?.queued : w?.queued
    const unresolved = queue?.find((m) => m.steering === 'sending' && m.steeringAttemptId === a.id)
    if (unresolved) this.steerReceipt(a, unresolved, 'uncertain')
    const uncertainSteer = queue?.some((m) => m.steering === 'uncertain' && m.steeringAttemptId === a.id)
    if (!stopped && uncertainSteer)
      result = { ok: false, stopped: false, uncertain: true, error: steerUncertain }
    if (!stopped && result.ok && a.slot.phase !== 2) {
      result = { ok: false, stopped: false, uncertain: true, error: new UnconfirmedStart().message }
    }
    this.release(a)
    try {
      const failed = !result.ok || (result.proposal.hvc === 'work' && result.proposal.status === 'failed')
      a.recovery = this.move(10, a.recovery, stopped ? 'confirm-cancel' : failed ? 'failed' : 'settled')
      if (!result.ok) a.error = result.error
      if (!stopped && !result.ok && result.uncertain) {
        if (a.source) this.deferInput(a, 'uncertain')
        if (w) this.interruptWork(w, result.error)
        if (r) this.pause(r, result.error)
        return
      }
      if (this.closing) {
        if (a.source && !stopped) this.deferInput(a, 'uncertain')
        if (w && !w.cancel) this.interruptWork(w)
        if (r) this.pause(r, interrupted)
        return
      }
      if (a.source) {
        if (!stopped && result.ok) this.acceptInput(a, a.source, result.proposal)
        else if (!stopped && !result.ok) this.deferInput(a, result.stopped ? 'uncertain' : 'failed')
      } else if (r && !r.published) {
        if (stopped || r.cancelled || d?.stopped || w?.cancel || (a.review && w?.cancelReview)) {
          if (w?.cancel && w.phase === 5) w.phase = this.move(4, 5, 'confirm-stop', a.slot.phase === 0)
        } else if (a.purpose === 'final') {
          if (r.draft && a.issueId === r.draft.key.reportId && r.draft.key.version === r.version) {
            if (result.ok && result.proposal.hvc === 'answer') r.draft.text = result.proposal.text
            else
              this.pause(
                r,
                '担当の報告を受け取りましたが、最終返信を作成できませんでした。再開すると返信の作成をやり直します。',
              )
          }
        } else if (d) this.completed(r, d, w, a, result)
      }
    } catch (error) {
      const message =
        error instanceof ConversationError ? error.message : '依頼の進行状況を確認できませんでした。'
      if (r) {
        if (w && !w.cancel && (w.phase === 2 || w.phase === 3 || w.review?.phase === 3)) this.interruptWork(w)
        this.pause(r, message)
      } else if (a.source) {
        const related = this.routing.related(a.threadId)
        const staleAnswer =
          result.ok && result.proposal.hvc === 'change' && result.proposal.intent === 'answer'
        if (staleAnswer) this.failedInput(a.source, staleQuestion)
        else if (related.length) this.deferInput(a)
        else this.failedInput(a.source, message)
      }
    } finally {
      this.save()
      this.pump()
    }
  }

  private failedInput(source: Source, text: string) {
    const id = randomUUID()
    this.state.requests.push({
      id: randomUUID(),
      origin: source,
      version: 1,
      phase: this.move(12, this.move(12, 0, 'fail', !!text), 'confirm-failure', !this.busy(source.threadId)),
      routing: this.move(1, 0, 'withdraw'),
      deliveries: [],
      published: id,
      reports: [report(id, 'failed', text)],
      questions: [],
    })
  }

  private completed(r: Request, d: Delivery, w: Work | undefined, a: Attempt, result: Result) {
    if (w) {
      if (!result.ok && !a.review && !a.probe && w.phase === 1) {
        w.phase = this.move(4, 1, 'interrupted')
        w.problem = result.error
        d.issues.push(issue('failure', result.error, w.id))
        return
      }
      if (!result.ok && a.review && w.review?.phase === 2 && !w.review.queued?.length) {
        this.pause(r, result.error)
        return
      }
      const response =
        result.ok && result.proposal.hvc === 'work'
          ? result.proposal
          : {
              hvc: 'work' as const,
              status: 'failed' as const,
              text: result.ok ? '成果を確認できませんでした。' : result.error,
              checked: '',
              unverified: '作業結果',
            }
      this.assignments.finishWork(d, w, a, response)
      return
    }
    if (a.purpose === 'summary') {
      if (
        a.version !== d.instructions.length ||
        d.issues.length ||
        a.summaryBasis !== this.summaryBasis(r, d)
      )
        return
      if (result.ok && result.proposal.hvc === 'summary') d.summary = result.proposal.text
      else d.failure = result.ok ? '要約を受け取れませんでした。' : result.error
      return
    }
    const index = d.issues.findIndex((x) => x.id === a.issueId)
    if (index < 0) return
    const decision = requireValue(d.issues[index])
    const record = requireValue(d.decisions.find((x) => x.id === decision.id))
    if (!result.ok) {
      if (record.phase === 2) record.phase = this.move(3, record.phase, 'failed')
      d.failure = result.error
      d.issues = []
      return
    }
    const proposal = result.proposal
    if (a.version !== d.instructions.length && proposal.hvc === 'answer') {
      record.phase = this.move(3, record.phase, 'consult')
      d.issues.splice(index, 1)
      return
    }
    if (proposal.hvc === 'answer' && !d.works.length && d.brief.review === 'none') {
      record.phase = this.move(3, record.phase, 'consult')
      d.direct = { text: proposal.text, version: a.version }
      d.summary = proposal.text
    } else if (proposal.hvc === 'plan') {
      d.direct = undefined
      d.summary = undefined
      const previous = this.state.requests
        .find((p) => p.id === r.previous)
        ?.deliveries.find((x) => x.key.projectId === d.key.projectId)
      const ambiguous =
        previous &&
        proposal.actions.some(
          (action) =>
            action.kind === 'start' &&
            !action.threadId &&
            previous.works.filter((w) => w.title === action.title).length > 1,
        )
      if (ambiguous) {
        const clarification =
          '同じ作業名の担当が複数います。前回の担当の指示と結果を照合して threadId を指定するか、対象を本人に尋ねてください。'
        if (decision.clarification) throw new ConversationError(clarification)
        decision.clarification = clarification
        if (record.phase === 2) record.phase = this.move(3, this.move(3, 2, 'failed'), 'retry', !d.stopped)
        return
      }
      const actions = proposal.actions.map((action) => {
        if (!previous || action.kind !== 'start' || action.threadId) return action
        const match =
          previous.works.length === 1 && proposal.actions.length === 1
            ? previous.works[0]
            : previous.works.find((w) => w.title === action.title)
        return match ? { ...action, threadId: match.threadId } : action
      })
      const before = structuredClone({ delivery: d, questions: r.questions, reports: r.reports })
      try {
        if (decision.kind === 'answer' || decision.kind === 'cancel')
          for (const q of r.questions) {
            if (q.id === decision.questionId && q.phase === 2) q.phase = this.move(8, 2, 'apply')
          }
        this.assignments.apply(r, d, decision, actions, proposal.supersedes)
        if (previous) {
          d.instructions = d.instructions.map((instruction) => {
            if (!instruction.workId) return instruction
            const former = previous.works.find((w) => w.id === instruction.workId)
            const current = former && d.works.find((w) => w.threadId === former.threadId)
            if (
              !current ||
              (instruction.source.threadId === former.review?.threadId &&
                instruction.source.threadId !== current.review?.threadId)
            )
              return instruction
            return { ...instruction, workId: current.id }
          })
        }
      } catch (error) {
        for (const work of before.delivery.works) {
          work.attempts = work.attempts.map(
            (saved) => this.state.active.find((a) => a.id === saved.id) ?? saved,
          )
        }
        Object.assign(d, before.delivery)
        r.questions = before.questions
        r.reports = before.reports
        throw error
      }
    } else throw new ConversationError('担当の手配を確認できませんでした。')
    d.issues = d.issues.filter((i) => i.id !== decision.id)
  }

  private originals(d: Delivery, w?: Work) {
    return originals(this.host, d.instructions, w?.id)
  }

  private decide(r: Request, d: Delivery) {
    const next = d.issues[0]
    if (!next || d.stopped || d.failure) return
    const threadId = d.key.threadId
    let record = d.decisions.find((j) => j.id === next.id)
    if (!record) {
      record = { id: next.id, phase: next.kind === 'request' ? 0 : this.move(3, 6, 'assess') }
      d.decisions.push(record)
    }
    if (this.busy(threadId)) {
      if (record.phase === 0) record.phase = this.move(3, 0, 'enqueue')
      return
    }
    const initial = next.kind === 'request'
    if (initial) {
      if (d.phase === 1) d.phase = this.move(2, d.phase, 'send', !r.cancelled && !d.stopped)
    }
    const a = this.attempt(threadId, initial ? 'plan' : 'assess', r, d)
    a.issueId = next.id
    const { files, original } = this.originals(d)
    const previous = this.state.requests
      .find((x) => x.id === r.previous)
      ?.deliveries.find((p) => p.key.projectId === d.key.projectId)
    const context = {
      requestId: r.id,
      brief: d.brief,
      original,
      issue: next,
      questions: r.questions
        .filter((q) => q.project === d.key.projectId && (q.phase === 1 || q.phase === 2))
        .map((q) => ({
          questionId: q.id,
          workId: q.workId,
          text: r.reports.find((note) => note.id === q.id)?.text,
        })),
      progress: summaryData(d),
      threads: projectContext(this.host, d.key.projectId),
      previous: previous && summaryData(previous),
    }
    const affected = d.works.find((w) => w.id === next.workId)
    const prompt = initial
      ? original.find((i) => i.source.threadId === r.origin.threadId && i.source.turnId === r.origin.turnId)
          ?.text || d.brief.goal
      : next.text || original.at(-1)?.text || d.brief.goal
    this.launch(
      {
        attempt: a,
        prompt,
        context,
        files,
        readOnly:
          (!initial && pendingDecision(this.control, r, d)) ||
          !!next.readOnly ||
          !!next.reviewOnly ||
          !!affected?.readOnly ||
          d.brief.access === 'read' ||
          d.brief.review === 'only',
      },
      () => {
        if (initial && d.phase !== 3) {
          const received = {
            ...d.key,
            threadId: a.threadId,
            requestId: r.id,
            projectId: requireValue(a.project),
          }
          d.phase = requireValue(this.control.receiveDelivery({ phase: d.phase, expected: d.key, received }))
        }
      },
      () => {
        if (initial) record.phase = this.move(3, record.phase, 'start', !a.slot.stopRequested)
      },
    )
  }

  private runWork(r: Request, d: Delivery, w: Work) {
    if (w.cancel || d.stopped || d.failure || (terminal(w) && !w.inquiry)) return
    if (!w.inquiry && awaitingChoice(this.control, r, d, w.id)) return
    const probe = !!w.inquiry
    const review = !probe && w.phase === 4 && w.review?.phase === 2
    const threadId = review ? requireValue(w.review).threadId : w.threadId
    if (this.busy(threadId) || (!probe && !review && w.phase !== 1)) return
    const dependencies = w.dependsOn.map((id) => requireValue(d.works.find((x) => x.id === id)))
    if (dependencies.some((x) => terminal(x) && !complete(x))) {
      w.phase = this.move(4, w.phase, 'dependency-failed')
      w.problem = '先行作業が完了しませんでした。'
      return
    }
    if (!dependencies.every(complete)) return
    const a = this.attempt(threadId, review || w.reviewOnly ? 'review' : 'work', r, d, w)
    a.review = review
    if (review) a.artifactVersion = w.artifactVersion
    a.probe = probe
    if (probe) a.issueId = w.inquiry?.decisionId
    w.attempts.push(a)
    const { original, files } = this.originals(d, w)
    const queue = review ? w.review?.queued : w.queued
    const direct = !probe ? queue?.[0] : undefined
    if (direct) {
      a.direct = { threadId, turnId: a.turnId, messageId: direct.messageId }
      files.push(...direct.files)
    }
    const context = {
      requestId: r.id,
      workId: w.id,
      version: a.version,
      brief: d.brief,
      original,
      assignment: w.instruction,
      directInstruction: !!direct,
      readOnly: !revisedWrite(d, w) && (w.readOnly || d.brief.access === 'read'),
      scheduled: queue && queue.length > 1 ? queue.slice(1).map((m) => m.text) : undefined,
      inquiry: w.inquiry?.instruction,
      authorResult: review ? w.result : undefined,
      dependencies: dependencies.map((p) => p.result?.report),
    }
    const prompt =
      direct?.text ??
      w.inquiry?.instruction ??
      (review ? '独立レビュー　' : '') + w.title + '\n\n' + w.instruction
    if (review) {
      requireValue(
        w.review?.version === w.result?.artifactVersion &&
          this.control.differentThread({ authorThreadId: w.threadId, reviewerThreadId: threadId }),
      )
    } else if (!probe) {
      const allowed = this.control.startWork({
        deliveryPhase: d.phase,
        workPhase: w.phase,
        instructionPhase: w.instructionPhase,
        slot: a.slot,
        recoveryPhase: a.recovery,
        cancelled: !!(r.cancelled || d.stopped || w.cancel),
        awaitingUser: awaitingChoice(this.control, r, d, w.id),
        unresolved: dependencies.filter((x) => !complete(x)).length,
        threadId: w.threadId,
        attemptId: a.id,
      })
      requireValue(allowed)
      w.instructionPhase = this.move(7, w.instructionPhase, 'dispatch')
    }
    this.launch(
      {
        attempt: a,
        prompt,
        context,
        files,
        temporaryPermission: direct?.temporaryPermission,
        readOnly:
          probe ||
          review ||
          (queue?.length ?? 0) > 1 ||
          !!w.verifyOnly ||
          w.reviewOnly ||
          d.brief.review === 'only' ||
          (!revisedWrite(d, w) && (w.readOnly || d.brief.access === 'read')),
      },
      () => {
        if (a.direct && direct) {
          d.instructions.push({
            ranges: [[0, direct.text.length]],
            attachments: direct.files.map((_, i) => files.length - direct.files.length + i),
            source: a.direct,
            note: review ? 'レビュー担当への追記' : '作業スレッドへの追記',
            workId: w.id,
          })
          queue?.shift()
        }
      },
      () => {
        if (review && w.review?.phase === 2 && a.artifactVersion === w.artifactVersion) {
          w.review.phase = this.move(11, 2, 'start', w.review.version === w.artifactVersion)
        } else if (!review && !probe && w.phase === 1) {
          w.phase = this.move(4, 1, 'start', true)
          if (w.instructionPhase === 1) w.instructionPhase = this.move(7, 1, 'received')
        }
      },
    )
  }

  private summaryBasis(r: Request, d: Delivery) {
    return JSON.stringify(evidence(this.state, r).projects.find((p) => p.projectId === d.key.projectId))
  }

  private summarize(r: Request, d: Delivery) {
    const privateReply = r.origin.threadId === d.key.threadId
    const slot = privateReply ? 'summary/' + r.id : d.key.threadId
    if (
      d.summary ||
      d.failure ||
      d.stopped ||
      d.issues.length ||
      !d.works.length ||
      !d.works.every((w) => terminal(w) && !w.inquiry) ||
      this.busy(slot) ||
      r.questions.some((q) => q.project === d.key.projectId && q.phase === 1)
    )
      return
    const attempt = this.attempt(slot, 'summary', r, d)
    if (privateReply) attempt.draftFor = d.key.threadId
    attempt.summaryBasis = this.summaryBasis(r, d)
    this.launch({
      attempt,
      prompt: '今回の依頼の結果と未確認点をまとめてください。',
      files: [],
      readOnly: true,
      context: { requestId: r.id, original: this.originals(d).original, progress: summaryData(d) },
    })
  }

  private fallback(r: Request) {
    return (
      r.deliveries
        .map((d) => {
          const result =
            d.summary ??
            d.works
              .map((w) =>
                [
                  w.title,
                  w.result?.report.text,
                  w.result?.report.checked,
                  w.result?.report.unverified,
                  w.problem,
                  w.cancel ? '中止しました。' : '',
                  w.cancelReview ? 'レビューは中止しました。' : '',
                ]
                  .filter(Boolean)
                  .join('　'),
              )
              .join('\n\n')
          return [
            result,
            d.failure,
            d.stopped ? '未完了の作業を停止しました。完了分の変更は残っています。' : '',
          ]
            .filter(Boolean)
            .join('\n\n')
        })
        .filter(Boolean)
        .join('\n\n') || '依頼を取り消しました。'
    )
  }

  private publish(r: Request) {
    const draft = r.draft
    if (!draft?.text || r.published) return
    const snapshot = evidence(this.state, r)
    const key = {
      requestId: r.id,
      threadId: r.origin.threadId,
      messageId: r.origin.messageId,
      reportId: draft.key.reportId,
      version: r.version,
      targets: JSON.stringify(snapshot.projects),
    }
    let aggregatePhase = r.phase
    if (draft.kind === 'failed') {
      const failed = r.deliveries.some(
        (d) => d.failure || d.stopped || d.works.some((w) => terminal(w) && !complete(w)),
      )
      aggregatePhase = this.move(
        12,
        this.move(12, r.phase, 'fail', failed),
        'confirm-failure',
        !this.state.active.some((a) => a.requestId === r.id),
      )
    }
    const authorized = this.control.commitReport({
      text: draft.text,
      snapshot,
      expected: key,
      received: draft.key,
      currentVersion: r.version,
      published: r.reports.some((p) => p.id === draft.key.reportId),
      kind: draft.kind,
      aggregatePhase,
      deliveryPhase: draft.phase,
    })
    if (!authorized) return
    for (const d of r.deliveries)
      for (const w of d.works) {
        if (!w.abandoned) continue
        if (w.review?.phase === 11) w.review.phase = this.move(11, 11, 'abandon')
        else if (w.phase === 5) w.phase = this.move(4, 5, 'abandon')
        const attempt = w.attempts.at(-1)
        if (attempt?.recovery === 4) attempt.recovery = this.move(10, 4, 'abandon')
      }
    r.phase = authorized.aggregatePhase
    draft.phase = authorized.deliveryPhase
    r.published = draft.key.reportId
    for (const p of r.reports) if (p.kind === 'question' || p.kind === 'unknown') p.response = 'handled'
    const published = report(r.published, reportKind(r, draft.kind), draft.text)
    const unverified = new Set<string>()
    for (const d of r.deliveries)
      for (const w of d.works) {
        for (const proof of [w.result, w.review?.result]) {
          const limit = proof?.report.unverified.trim()
          if (limit && !draft.text.includes(limit)) unverified.add(limit)
        }
        if (w.cancelReview && !w.cancel) {
          const sameTitle = d.works.some((other) => other !== w && other.title === w.title)
          const description = (w.result?.report.text || w.instruction).split('\n', 1)[0]
          const title = sameTitle ? w.title + '（' + description + '）' : w.title
          const note = title + 'の独立レビューは中止しました。'
          if (!draft.text.includes(note)) unverified.add(note)
        }
      }
    if (unverified.size) published.unverified = [...unverified]
    r.reports.push(published)
  }

  private retireInputs(r: Request) {
    const messages = r.inputs
    if (messages?.length) r.inputs = this.input(r, { kind: 'stop' }).inputs
    r.pendingTarget = undefined
    this.routing.resolvedScope(r)
    if (!messages?.length) return
    for (const a of this.state.active) {
      const id = a.source?.messageId
      if (!a.recheck || !id || !messages.some((i) => i.source.messageId === id)) continue
      if (this.state.requests.some((other) => other.inputs?.some((i) => i.source.messageId === id))) continue
      a.requestId = r.id
      this.requestStop(a)
    }
  }

  private finish(r: Request) {
    if (!r.published && stopping(r)) this.retireInputs(r)
    if (
      r.published ||
      r.paused ||
      this.control.pending(inputEvidence(this.state, r)) ||
      r.questions.some((q) => q.phase === 1)
    )
      return
    if (r.draft) return this.publish(r)
    if (this.state.active.some((a) => a.requestId === r.id)) return
    if (
      !r.cancelled &&
      (!r.deliveries.length || r.deliveries.some((d) => !d.summary && !d.failure && !d.stopped))
    )
      return
    let kind: Outcome
    if (stopping(r)) {
      kind = 'cancelled'
      if (r.phase !== 7) r.phase = this.move(12, r.phase, 'stop')
      r.phase = this.move(12, r.phase, 'confirm-stop', !this.state.active.some((a) => a.requestId === r.id))
    } else if (
      r.deliveries.some((d) => d.failure || d.stopped || d.works.some((w) => terminal(w) && !complete(w)))
    ) {
      kind = 'failed'
    } else {
      kind = 'success'
      const ready = this.control.ready(evidence(this.state, r))
      if (!ready) return
      r.phase = this.move(12, this.move(12, r.phase, 'ready', ready), 'summarize')
    }
    const key = {
      requestId: r.id,
      threadId: r.origin.threadId,
      messageId: r.origin.messageId,
      reportId: randomUUID(),
      version: r.version,
      targets: JSON.stringify(evidence(this.state, r).projects),
    }
    const recorded = this.move(13, 0, 'record', !r.published && !!key.reportId)
    r.draft = {
      key,
      kind,
      phase: this.move(
        13,
        this.move(13, recorded, 'candidate'),
        'begin',
        key.version === r.version && !r.published,
      ),
    }
    const origin = this.host.list().find((t) => t.id === r.origin.threadId)
    if (origin?.scope?.role !== 'assistant' || kind === 'cancelled') {
      r.draft.text = this.fallback(r)
      this.publish(r)
      return
    }
    const a = this.attempt('draft/' + r.id, 'final', r)
    a.draftFor = r.origin.threadId
    a.issueId = key.reportId
    this.launch({
      attempt: a,
      prompt: '元の依頼に対する結果を返してください。',
      readOnly: true,
      files: [],
      context: {
        requestId: r.id,
        origin: r.origin.threadId,
        outcome: kind === 'failed' ? reportKind(r, kind) : kind,
        original: this.host.message(r.origin).prompt.text,
        results: r.deliveries.map((d) => ({
          project: d.key.projectId,
          summary: d.summary,
          failure: d.failure,
          stopped: d.stopped,
          unverified: d.works
            .flatMap((w) => [w.result?.report.unverified, w.review?.result?.report.unverified])
            .filter(Boolean),
        })),
      },
    })
  }

  private checkArtifacts(r: Request, d: Delivery) {
    for (const w of d.works) {
      if (!w.result || !w.artifacts || w.cancel || w.abandoned) continue
      if (this.host.artifactStamp(w.artifacts.paths) === w.artifacts.stamp) continue
      this.routing.revise(r)
      d.summary = undefined
      d.issues = d.issues.filter((i) => i.workId !== w.id)
      this.assignments.invalidateQuestions(r, d.key.projectId, w.id)
      this.assignments.revise(
        d,
        w,
        '成果物の変更を検出しました。編集せず、最新版を元の依頼と照合してください。差異があれば Coordinator に相談してください。',
      )
      w.verifyOnly = true
    }
  }

  private pump() {
    if (this.closing) return
    for (const r of this.state.requests) {
      if (localConsultation(r) || r.published || r.paused || r.scopeQuestion) continue
      try {
        for (const d of r.deliveries) {
          if (d.stopped || d.failure) continue
          this.checkArtifacts(r, d)
          this.decide(r, d)
          if (d.issues.some((x) => x.kind === 'cancel' || x.kind === 'correct')) continue
          for (const w of d.works) this.runWork(r, d, w)
          this.summarize(r, d)
        }
        for (const a of this.state.active.filter((a) => a.requestId === r.id && !a.slot.stopRequested)) {
          const { d, w } = this.byAttempt(a)
          if (
            r.cancelled ||
            d?.stopped ||
            w?.cancel ||
            (a.review && w?.cancelReview) ||
            (a.probe && a.issueId !== w?.inquiry?.decisionId) ||
            (a.purpose === 'final' && a.issueId !== r.draft?.key.reportId)
          )
            this.requestStop(a)
        }
        this.finish(r)
      } catch (error) {
        this.pause(
          r,
          error instanceof ConversationError ? error.message : '依頼の状態を確認できませんでした。',
        )
      }
    }
    this.save()
  }

  private requestStop(a: Attempt) {
    if (a.slot.stopRequested) return
    this.slot(a, 'stop')
    a.recovery = this.move(
      10,
      a.recovery,
      a.recovery === 6 ? 'reconcile-cancel' : 'stop',
      a.slot.stopRequested,
    )
    this.operations.invalidate(a)
    this.host.save(this.state)
    if (a.slot.phase !== 4) this.host.abort(a)
  }

  stop(threadId: string, turnId: number): CommandResult {
    const a = this.state.active.find((a) => a.threadId === threadId && a.turnId === turnId)
    if (!a || a.slot.stopRequested) return stale
    const { r, d, w } = this.byAttempt(a)
    if (r && d) {
      if (w) this.assignments.stopWork(r, d, w, !!a.review)
      else this.assignments.stopDelivery(r, d)
    }
    this.requestStop(a)
    this.save()
    return success
  }

  private cancel(r: Request) {
    if (r.published || r.cancelled) return false
    this.routing.revise(r)
    r.cancelled = true
    r.paused = undefined
    this.retireInputs(r)
    r.phase = this.move(12, r.phase, 'stop')
    if (r.routing === 2) r.routing = this.move(1, 2, 'withdraw')
    for (const d of r.deliveries) this.assignments.stopDelivery(r, d)
    this.pump()
    return true
  }

  private resume(r: Request, explicit: boolean) {
    if ((!r.paused && !r.inputs?.length) || r.published || stopping(r)) return false
    for (const a of [...this.state.active]) {
      const pendingInput = a.source && r.inputs?.some((i) => i.source.messageId === a.source?.messageId)
      if ((a.requestId === r.id || pendingInput) && a.slot.phase === 4 && !this.reconcile(a)) return false
    }
    if (explicit) {
      for (const threadId of new Set(r.inputs?.map((i) => i.source.threadId)))
        this.reconcileInputRetries(threadId)
    }
    if (r.inputs?.length) {
      if (!explicit) return false
      const next = this.applyInputs(r, this.input(r, { kind: 'observe' }))
      if (next.effect === 'wait') return this.recheck(next.head.source, r.id)
      if (next.effect !== 'empty') return false
    }
    r.paused = undefined
    for (const p of r.reports) if (p.kind === 'unknown') p.response = 'handled'
    if (r.draft) this.routing.revise(r)
    for (const d of r.deliveries) {
      if (d.stopped) continue
      for (const decision of d.decisions) {
        if (!d.issues.some((i) => i.id === decision.id)) continue
        if (decision.phase === 2) decision.phase = this.move(3, 2, 'failed')
        if (decision.phase === 13) decision.phase = this.move(3, 13, 'retry', !d.stopped && !r.cancelled)
      }
      if (!explicit) continue
      for (const w of d.works) {
        if (w.cancel || (w.phase !== 5 && w.review?.phase !== 11)) continue
        if (
          d.issues.some((i) => i.workId === w.id) ||
          r.questions.some((q) => q.phase === 1 && q.workId === w.id)
        )
          continue
        d.issues.push(
          issue(
            'resume',
            '終了を確認しました。前回の報告とファイルの状態を照合し、未完了の作業だけ再開してください。',
            w.id,
          ),
        )
      }
      if (!d.issues.length && !d.works.length && !d.summary) d.issues.push(issue('request', d.brief.goal))
    }
    return true
  }

  command(action: DelegationCommand): CommandResult {
    if (this.closing || !action || typeof action.id !== 'string') return stale
    if (action.kind === 'withdraw-followup') {
      if (!this.routing.withdrawFollowup(action.threadId, action.id)) return stale
      this.pump()
    } else if (action.kind === 'approve') {
      if (!this.operations.respond(action)) return stale
    } else if (action.kind === 'stop') {
      const request = this.state.requests.find((r) => !localConsultation(r) && r.id === action.id)
      if (!request || !this.cancel(request)) return stale
    } else if (action.kind === 'resume' || action.kind === 'reconcile') {
      const r = this.state.requests.find((r) => !localConsultation(r) && r.id === action.id)
      if (!r || r.published) return stale
      if (action.kind === 'resume') {
        if (!this.resume(r, true))
          return { ok: false, error: '前の実行の終了を確認できないため、再開できません。' }
      } else {
        if (!stopping(r)) return stale
        const live = this.state.active.filter((a) => a.requestId === r.id)
        if (live.some((a) => !this.reconcile(a)))
          return { ok: false, error: 'まだ実行の終了を確認できません。' }
        r.paused = undefined
      }
      this.pump()
    } else {
      const entry = this.state.requests.flatMap((r) => r.reports).find((p) => p.id === action.id)
      if (!entry || ((entry.kind === 'approval' || entry.kind === 'question') && action.kind !== 'read'))
        return stale
      const reportId = entry.id
      let updated = false
      switch (action.kind) {
        case 'read':
          updated = entry.read || respond(this.control, entry, { kind: 'read', reportId })
          break
        case 'handled':
          updated = respond(this.control, entry, { kind: 'handle', reportId })
          break
        case 'later':
          if (
            action.until !== undefined &&
            (!Number.isSafeInteger(action.until) || action.until <= Date.now())
          )
            return stale
          if (entry.response === 'later') respond(this.control, entry, { kind: 'resume', reportId })
          updated = respond(
            this.control,
            entry,
            { kind: 'hold', reportId, holdId: randomUUID() },
            action.until,
          )
          break
        case 'reopen':
          updated = respond(this.control, entry, {
            kind: entry.response === 'later' ? 'resume' : 'reopen',
            reportId,
          })
          break
      }
      if (!updated) return stale
      this.scheduleWake()
    }
    this.save()
    return success
  }

  private scheduleWake() {
    clearTimeout(this.wake)
    if (this.closing) return
    const next = this.state.requests
      .flatMap((r) => r.reports)
      .filter((p) => p.response === 'later' && p.until && p.hold)
      .sort((a, b) => a.until! - b.until!)[0]
    if (!next) return
    const { id, hold, until } = next
    if (!hold || !until) return
    this.wake = setTimeout(
      () => {
        if (
          Date.now() >= until &&
          respond(this.control, next, { kind: 'expire', reportId: id, holdId: hold })
        )
          this.save()
        this.scheduleWake()
      },
      Math.min(60_000, Math.max(0, until - Date.now())),
    )
    this.wake.unref()
  }

  private restore() {
    for (const r of this.state.requests) {
      if (!r.unclassified && !r.deferredChanges) continue
      const inputs: PendingInput[] = (r.unclassified ?? []).map((source) => ({
        state: 'unclassified',
        source,
        reason: 'legacy',
      }))
      for (const change of r.deferredChanges ?? []) {
        const input: PendingInput = { ...change, state: 'deferred' }
        const later = inputs.findIndex(
          (i) => i.source.threadId === input.source.threadId && i.source.turnId > input.source.turnId,
        )
        if (later < 0) inputs.push(input)
        else inputs.splice(later, 0, input)
      }
      r.inputs = inputs
      delete r.unclassified
      delete r.deferredChanges
    }
    for (const a of [...this.state.active]) {
      const { r, w } = this.byAttempt(a)
      const queue = a.review ? w?.review?.queued : w?.queued
      const input = queue?.find((m) => m.steering === 'sending' && m.steeringAttemptId === a.id)
      if (input && r && w) {
        input.steering = 'uncertain'
        if (!a.review && input.version === w.version && w.instructionPhase === 1)
          w.instructionPhase = this.move(7, 1, 'uncertain')
        this.pause(r, steerUncertain)
      }
      if (a.source && !a.slot.stopRequested) this.deferInput(a, 'uncertain')
      if (a.slot.phase !== 4) {
        this.slot(a, 'uncertain')
        a.recovery = this.move(10, a.recovery, 'uncertain')
      }
      this.reconcile(a)
    }
    for (const r of this.state.requests) {
      if (localConsultation(r) || r.published) continue
      r.reports = r.reports.filter((x) => x.kind !== 'approval')
      if (stopping(r)) {
        if (!this.state.active.some((a) => a.requestId === r.id)) {
          r.paused = undefined
          this.finish(r)
        }
        continue
      }
      if (
        r.routing === 2 ||
        (r.questions.some((q) => q.phase === 1) &&
          !r.deliveries.some((d) => d.works.some((w) => !terminal(w))))
      )
        continue
      this.pause(r, interrupted)
    }
    this.host.save(this.state)
  }

  private interruptWork(w: Work, reason = interrupted) {
    if (w.phase === 1 || w.phase === 2 || w.phase === 3) w.phase = this.move(4, w.phase, 'interrupted')
    if (w.review?.phase === 3) w.review.phase = this.move(11, this.move(11, 3, 'failed'), 'recover')
    w.problem = reason
  }

  private reconcile(a: Attempt) {
    if (a.slot.phase !== 4 || (a.pid && this.host.alive(a.pid))) return false
    const { r, d, w } = this.byAttempt(a)
    const cancelled = a.slot.stopRequested
    this.release(a)
    a.recovery = this.move(10, a.recovery, cancelled ? 'confirm-cancel' : 'failed')
    if (r && d && w) {
      const previous = w.attempts.find((x) => x.id === a.id)
      if (previous) Object.assign(previous, a)
      this.interruptWork(w)
      if (cancelled && w.phase === 5) w.phase = this.move(4, w.phase, 'confirm-stop', cancelled)
    }
    return true
  }

  permissionsChanged() {
    this.operations.invalidate()
    this.save()
  }

  close() {
    this.closing = true
    clearTimeout(this.wake)
    for (const a of this.state.active) this.operations.invalidate(a)
  }
}
