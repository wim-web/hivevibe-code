import { randomUUID } from 'node:crypto'
import type { DelegationEvent, DelegationMachine } from './delegation-kernel.ts'
import type { loadKernel } from './kernel.ts'
import type { Action, Choice, Target, WorkReport } from './proposals.ts'
import { workText } from './proposals.ts'
import {
  report,
  revisedWrite,
  terminal,
  type Attempt,
  type DelegationHost,
  type Delivery,
  type Instruction,
  type Issue,
  type Request,
  type Work,
} from './delegation-state.ts'
import { ConversationError } from './harness.ts'

export type Control = ReturnType<typeof loadKernel>['delegation']

export function requireValue<T>(value: T | null | undefined | false): T {
  if (value === false || value == null)
    throw new ConversationError('対象か依頼の状態が変わりました。手配を保留しました。')
  return value
}

export function transitions(control: Control) {
  return <M extends DelegationMachine>(
    machine: M,
    phase: number,
    event: DelegationEvent<M>,
    allowed = false,
  ): number => requireValue(control.step(machine, phase, event, allowed))
}

export function issue(kind: Issue['kind'], text: string, workId?: string): Issue {
  return { id: randomUUID(), kind, text, workId }
}

function questionText(choice: Choice) {
  return [
    choice.situation,
    ...choice.choices.map((c) => '・' + c.option + '　' + c.impact),
    '推奨　' + choice.recommendation,
    choice.reason,
  ].join('\n\n')
}

export function summaryData(d: Delivery) {
  return {
    project: d.key.projectId,
    direct: d.direct?.text,
    failure: d.failure,
    stopped: d.stopped,
    works: d.works.map((w) => ({
      workId: w.id,
      threadId: w.threadId,
      title: w.title,
      instruction: w.instruction,
      version: w.version,
      state: w.cancel
        ? '中止'
        : w.phase === 4
          ? '担当報告済み'
          : (w.problem ?? (w.phase === 1 ? '着手待ち' : '確認中')),
      problem: w.problem,
      result: w.result?.report,
      review: w.cancelReview
        ? 'レビュー中止'
        : w.review && {
            threadId: w.review.threadId,
            target: w.review.version,
            result: w.review.result?.report,
          },
    })),
  }
}

export class Assignments {
  readonly move: ReturnType<typeof transitions>
  private readonly control: Control
  private readonly host: DelegationHost

  constructor(control: Control, host: DelegationHost) {
    this.control = control
    this.move = transitions(control)
    this.host = host
  }

  delivery(
    request: Request,
    target: Target,
    coordinator: string,
    instructions: Instruction[],
    direct = false,
  ): Delivery {
    const key = {
      requestId: request.id,
      projectId: target.project,
      threadId: coordinator,
      messageId: request.origin.messageId,
    }
    const recipient = this.host.list().find((t) => t.id === coordinator)
    const registered = recipient?.scope?.role === 'coordinator' && recipient.scope.project === target.project
    const admission = requireValue(
      this.control.admitDelivery({
        routingPhase: request.routing,
        deliveryPhase: 0,
        registered,
        expected: key,
        received: {
          ...key,
          threadId: requireValue(recipient).id,
          projectId: recipient?.scope?.role === 'coordinator' ? recipient.scope.project : '',
        },
      }),
    )
    let phase: number = admission.deliveryPhase
    if (direct) {
      phase = this.move(2, phase, 'send', registered)
      phase = requireValue(this.control.receiveDelivery({ phase, expected: key, received: key }))
    }
    const { goal, conditions, known, open, access, review } = target
    return {
      key,
      conditionsVersion: 1,
      phase,
      brief: { goal, conditions, known, open, access, review },
      instructions,
      issues: [issue('request', goal)],
      works: [],
      decisions: [],
    }
  }

  ask(r: Request, d: Delivery, decision: Issue, action: Choice) {
    const workId = action.workId ?? decision.workId
    const w = workId ? requireValue(d.works.find((w) => w.id === workId)) : undefined
    const id = randomUUID()
    if (w?.review?.phase === 7) w.review.phase = this.move(11, 7, 'ask')
    const version = w?.version ?? d.conditionsVersion
    r.questions.push({
      id,
      version,
      project: d.key.projectId,
      phase: this.move(8, 0, 'present'),
      workId,
      issue: decision,
    })
    r.reports.push(report(id, 'question', questionText(action)))
  }

  invalidateQuestions(request: Request, project: string, workId?: string, selected?: string[]) {
    const delivery = requireValue(request.deliveries.find((d) => d.key.projectId === project))
    for (const q of request.questions) {
      if (
        q.phase > 2 ||
        q.project !== project ||
        (workId && q.workId !== workId) ||
        (selected && !selected.includes(q.id))
      )
        continue
      q.phase = this.move(8, q.phase, 'invalidate')
      delivery.issues = delivery.issues.filter((i) => i.questionId !== q.id)
      for (const i of delivery.instructions) if (i.questionId === q.id) i.withdrawn = true
      const prior = request.reports.find((r) => r.id === q.id)
      if (prior) prior.response = 'handled'
    }
  }

  requireReview(project: string, w: Work) {
    if (w.review) return
    const threadId = this.host.createTask(project)
    const separate = this.control.differentThread({ authorThreadId: w.threadId, reviewerThreadId: threadId })
    w.review = { threadId, phase: this.move(11, 0, 'require', separate), version: w.artifactVersion }
  }

  private create(d: Delivery, action: Extract<Action, { kind: 'start' }>, decisionPhase: number) {
    const threadId = action.threadId ?? this.host.createTask(d.key.projectId)
    const actual = requireValue(this.host.list().find((t) => t.id === threadId))
    const key = { workId: randomUUID(), projectId: d.key.projectId, threadId }
    const { workPhase } = requireValue(
      this.control.assignWork({
        decision: action.threadId ? 'continue' : 'assign',
        deliveryPhase: d.phase,
        decisionPhase,
        workPhase: 0,
        awaitingUser: false,
        expected: key,
        received: {
          ...key,
          projectId: actual.scope?.role === 'task' ? actual.scope.project : '',
          threadId: actual.id,
        },
      }),
    )
    const reviewOnly =
      (action.review === 'only' && d.brief.review !== 'required') || d.brief.review === 'only'
    const w: Work = {
      id: key.workId,
      threadId,
      title: action.title,
      instruction: action.instruction,
      phase: workPhase,
      version: 1,
      artifactVersion: 0,
      instructionPhase: this.move(7, 0, 'queue'),
      readOnly: d.brief.access === 'read' || action.access === 'read' || reviewOnly,
      reviewOnly,
      dependsOn: (action.dependsOn ?? []).map(
        (id) => requireValue(d.works.find((w) => w.id === id) ?? d.works.find((w) => w.title === id)).id,
      ),
      attempts: [],
    }
    if (!reviewOnly && (action.review === 'required' || d.brief.review === 'required'))
      this.requireReview(d.key.projectId, w)
    d.works.push(w)
    return w
  }

  revise(d: Delivery, w: Work, instruction: string, retry = false) {
    requireValue(!w.cancel && !d.stopped)
    if (retry) {
      requireValue(w.phase === 5 || w.review?.phase === 11)
      if (
        w.recoveryPlan &&
        w.recoveryPlan.problem === w.problem &&
        w.recoveryPlan.instruction === instruction
      ) {
        w.abandoned = true
        w.problem = '同じ原因が残っているため、同じ手順での再実行を止めました。' + w.problem
        return
      }
      w.recoveryPlan = { problem: w.problem ?? '', instruction }
    } else w.recoveryPlan = undefined
    d.issues = d.issues.filter(
      (i) => i.workId !== w.id || !['failure', 'findings', 'question', 'facts'].includes(i.kind),
    )
    w.abandoned = false
    w.verifyOnly = false
    w.problem = undefined
    w.inquiry = undefined
    w.instruction = instruction
    if (retry && w.review?.phase === 11) {
      w.review.phase = this.move(11, 11, 'retry', !w.cancelReview && !d.stopped)
      return
    }
    if (w.phase === 5) {
      const previous = w.attempts.at(-1)
      if (previous && previous.recovery === 4) {
        requireValue(this.control.canRetry({ phase: previous.recovery, cancelled: !!w.cancel }))
        previous.recovery = this.move(10, previous.recovery, 'retry', !w.cancel)
      }
      w.phase = this.move(4, 5, 'retry', !w.cancel && !d.stopped)
    } else if (w.phase === 4 || w.phase === 3) w.phase = this.move(4, w.phase, 'revise')
    else if (w.phase === 2) w.phase = this.move(4, 2, 'instruct')
    else requireValue(w.phase === 1)
    if (!retry) w.version++
    w.result = undefined
    w.instructionPhase = this.move(7, 0, 'queue')
    if (w.review && !w.cancelReview) {
      const review = w.review
      if (review.phase === 11) review.phase = this.move(11, 11, 'retry', !w.cancelReview && !d.stopped)
      if (review.phase === 7) review.phase = this.move(11, 7, 'fix', !!instruction)
      else if (review.phase !== 8 && review.phase !== 14)
        review.phase = this.move(11, review.phase, 'outdated')
      review.result = undefined
    }
  }

  stopWork(request: Request, d: Delivery, w: Work, reviewOnly: boolean) {
    if (terminal(w)) return
    if (!reviewOnly || w.reviewOnly || (w.review && w.phase === 4)) {
      w.inquiry = undefined
      d.issues = d.issues.filter((i) => i.workId !== w.id)
      this.invalidateQuestions(request, d.key.projectId, w.id)
    }
    if (w.phase !== 4 && (!reviewOnly || w.reviewOnly)) {
      w.cancel = true
      w.queued = undefined
      if (w.phase === 1) w.phase = this.move(4, 1, 'cancel', w.cancel)
      if (w.phase === 2 || w.phase === 3) w.phase = this.move(4, w.phase, 'interrupted')
      if (w.phase === 5 && !w.attempts.some((a) => a.slot.phase !== 0))
        w.phase = this.move(4, 5, 'confirm-stop', w.cancel)
      if (w.instructionPhase === 2) w.instructionPhase = this.move(7, 2, 'withdraw')
    }
    if (w.review && ![4, 9, 12, 13].includes(w.review.phase)) {
      w.cancelReview = true
      w.review.queued = undefined
      if (w.review.phase === 14) w.review.phase = this.move(11, 14, 'review-again', !!w.version)
      w.review.phase = this.move(11, w.review.phase, 'cancel')
    }
  }

  stopDelivery(request: Request, d: Delivery) {
    d.stopped = true
    d.issues = []
    this.invalidateQuestions(request, d.key.projectId)
    for (const w of d.works) this.stopWork(request, d, w, false)
    if ([1, 2, 5].includes(d.phase)) {
      d.phase = this.move(2, d.phase, 'cancel')
      if (!d.works.length) d.phase = this.move(2, d.phase, 'confirm-cancel', d.stopped)
    }
  }

  private validate(d: Delivery, decision: Issue, actions: Action[]) {
    const candidates = this.host
      .list()
      .filter((t) => t.scope?.role === 'task' && t.scope.project === d.key.projectId)
    const threads = new Set(
      d.works.flatMap((w) => (w.review ? [w.threadId, w.review.threadId] : [w.threadId])),
    )
    const workIds = new Set(d.works.map((w) => w.id))
    const titles = d.works.map((w) => w.title)
    const touched = new Set<string>()
    for (const a of actions) {
      if (a.kind === 'start') {
        requireValue(
          a.dependsOn?.every((dep) => workIds.has(dep) || titles.filter((t) => t === dep).length === 1) ??
            true,
        )
        if (a.threadId) {
          requireValue(candidates.some((t) => t.id === a.threadId) && !threads.has(a.threadId))
          threads.add(a.threadId)
        }
        titles.push(a.title)
      } else {
        if (a.kind === 'stop')
          requireValue(decision.kind === 'cancel' && this.control.allowsStop(decision, a))
        if (a.workId) {
          requireValue(d.works.some((w) => w.id === a.workId) && !touched.has(a.workId))
          touched.add(a.workId)
        }
      }
    }
    if (decision.kind === 'cancel') requireValue(actions.every((a) => a.kind === 'stop' || a.kind === 'ask'))
    if (decision.workId)
      requireValue(
        actions.some(
          (a) => a.kind === 'ask' || a.kind === 'stop' || ('workId' in a && a.workId === decision.workId),
        ),
      )
  }

  private applyOwnerAccess(d: Delivery, w: Work, decision: Issue, action: Action) {
    if (decision.workId && decision.workId !== w.id) return
    if (decision.reviewOnly) w.reviewOnly = true
    if (decision.readOnly || w.reviewOnly) {
      w.readOnly = true
      w.writeRevision = undefined
      return
    }
    if (!('access' in action)) return
    if (action.access === 'read') w.writeRevision = undefined
    if (
      decision.allowEdits &&
      action.access === 'write' &&
      !w.reviewOnly &&
      d.brief.review !== 'only' &&
      (w.readOnly || d.brief.access === 'read')
    ) {
      w.writeRevision = { version: w.version, conditionsVersion: d.conditionsVersion }
    }
  }

  apply(r: Request, d: Delivery, decision: Issue, actions: Action[], supersedes?: string[]) {
    this.validate(d, decision, actions)
    if (supersedes) {
      requireValue(
        (decision.kind === 'correct' || decision.kind === 'cancel') &&
          supersedes.every((id) =>
            r.questions.some(
              (q) => q.id === id && q.project === d.key.projectId && (q.phase === 1 || q.phase === 2),
            ),
          ),
      )
      this.invalidateQuestions(r, d.key.projectId, undefined, supersedes)
    }
    const initial = decision.kind === 'request'
    const inquiry = actions.length === 1 && actions[0]?.kind === 'inquire'
    const record = requireValue(d.decisions.find((p) => p.id === decision.id))
    const phaseBefore = record.phase
    const waiting = actions.some((a) => a.kind === 'ask')
    if (initial)
      record.phase = this.move(
        3,
        record.phase,
        waiting ? 'ask' : actions.some((a) => a.kind === 'start' && a.threadId) ? 'continue' : 'assign',
        !waiting && !d.stopped,
      )
    else if (waiting) record.phase = this.move(3, record.phase, 'ask-owner')
    else if (inquiry) record.phase = this.move(3, record.phase, 'inquire')
    else {
      record.phase = this.move(3, record.phase, 'resolve', !waiting)
      record.phase = this.move(
        3,
        record.phase,
        actions.some((a) => a.kind === 'stop') ? 'stop' : 'adjust',
        !waiting && !d.stopped,
      )
    }
    for (const a of actions) {
      switch (a.kind) {
        case 'start': {
          const work = this.create(
            d,
            decision.requireReview ? { ...a, review: 'required' } : a,
            initial ? phaseBefore : this.move(3, 0, 'start', record.phase === 6 || record.phase === 10),
          )
          this.applyOwnerAccess(d, work, decision, a)
          break
        }
        case 'ask':
          this.ask(r, d, decision, a)
          break
        case 'stop':
          if (a.scope === 'all') this.stopDelivery(r, d)
          else
            for (const w of d.works)
              if (!a.workId || w.id === a.workId) this.stopWork(r, d, w, a.scope === 'reviews')
          break
        default: {
          const w = requireValue(d.works.find((w) => w.id === a.workId))
          if (a.kind === 'inquire') {
            const pending = inquiry
              ? record
              : { id: randomUUID(), phase: this.move(3, this.move(3, 6, 'assess'), 'inquire') }
            if (!inquiry) d.decisions.push(pending)
            w.inquiry = {
              decisionId: pending.id,
              instruction: a.instruction,
              requireReview: decision.requireReview,
              readOnly: decision.readOnly,
              reviewOnly: decision.reviewOnly,
            }
          } else if (a.kind === 'optional') {
            const review = requireValue(w.review)
            review.phase = this.move(
              11,
              review.phase,
              'optional',
              review.result?.artifactVersion === w.artifactVersion,
            )
            w.problem = undefined
          } else if (a.kind === 'abandon') {
            requireValue(w.phase === 5 || w.review?.phase === 11)
            w.abandoned = true
            w.problem = a.instruction
          } else {
            if (decision.reviewOnly || a.review === 'only' || d.brief.review === 'only') w.reviewOnly = true
            if (decision.readOnly || a.access === 'read' || w.reviewOnly || d.brief.access === 'read')
              w.readOnly = true
            this.invalidateQuestions(r, d.key.projectId, w.id)
            this.revise(d, w, a.instruction, a.kind === 'retry')
            this.applyOwnerAccess(d, w, decision, a)
            if (
              (a.review === 'required' || decision.requireReview || d.brief.review === 'required') &&
              !w.review
            )
              this.requireReview(d.key.projectId, w)
          }
        }
      }
    }
    if (d.brief.review === 'required')
      for (const w of d.works)
        if (!w.review && !w.cancel && !w.cancelReview) this.requireReview(d.key.projectId, w)
  }

  finishWork(d: Delivery, w: Work, run: Attempt, result: WorkReport) {
    const reserved = !run.probe && !run.review && !!w.queued?.length
    if (run.version !== w.version || reserved) {
      if (!run.probe && !run.review && w.phase === 2) {
        w.phase = this.move(4, w.phase, 'next', reserved || run.version < w.version)
        w.instructionPhase = this.move(7, 0, 'queue')
      }
      return
    }
    if (run.probe) {
      const { requireReview, readOnly, reviewOnly } = w.inquiry ?? {}
      w.inquiry = undefined
      const inquiry = d.decisions.find((p) => p.id === run.issueId && p.phase === 8)
      if (inquiry) inquiry.phase = this.move(3, 8, 'facts')
      const facts = issue('facts', workText(result), w.id)
      facts.requireReview = requireReview
      facts.readOnly = readOnly
      facts.reviewOnly = reviewOnly
      if (inquiry) facts.id = inquiry.id
      d.issues.push(facts)
      return
    }
    const success =
      result.status === 'complete' ||
      (result.status === 'findings' && (run.review || w.reviewOnly || (w.readOnly && !revisedWrite(d, w))))
    const proof = {
      attemptId: run.id,
      version: run.version,
      artifactVersion: run.artifactVersion ?? w.artifactVersion + 1,
      report: result,
    }
    if (run.review) {
      const review = requireValue(w.review)
      if (review.phase !== 3 || run.artifactVersion !== w.artifactVersion) return
      if (review.queued?.length) {
        review.phase = this.move(
          11,
          this.move(11, 3, 'outdated'),
          'review-again',
          review.version === w.artifactVersion,
        )
        return
      }
      if (!success) {
        review.phase = this.move(11, this.move(11, review.phase, 'failed'), 'recover')
      } else {
        review.result = proof
        if (result.status === 'findings') {
          review.phase = this.move(11, this.move(11, review.phase, 'findings'), 'assess')
          d.issues.push(issue('findings', workText(result), w.id))
        } else review.phase = this.move(11, review.phase, 'pass', review.version === w.artifactVersion)
      }
    } else if (success) {
      const active = requireValue(w.attempts.findLast((attempt) => !attempt.review && !attempt.probe))
      w.instructionPhase = requireValue(
        this.control.applyInstruction({
          phase: w.instructionPhase,
          expected: {
            requestId: d.key.requestId,
            workId: w.id,
            threadId: w.threadId,
            attemptId: active.id,
            version: w.version,
          },
          received: {
            requestId: requireValue(run.requestId),
            workId: requireValue(run.workId),
            threadId: run.threadId,
            attemptId: run.id,
            version: run.version,
          },
        }),
      )
      w.artifactVersion = proof.artifactVersion
      const paths = [...new Set(w.attempts.flatMap((a) => a.outputPaths ?? []))]
      if (paths.length) w.artifacts = { paths, stamp: this.host.artifactStamp(paths) }
      w.result = proof
      w.phase = this.move(4, this.move(4, w.phase, 'verify'), 'report', w.instructionPhase === 5)
      if (w.review && !w.cancelReview) {
        w.review.version = w.artifactVersion
        if ([8, 14].includes(w.review.phase))
          w.review.phase = this.move(
            11,
            w.review.phase,
            w.review.phase === 8 ? 'revised' : 'review-again',
            w.review.version === proof.artifactVersion,
          )
      }
    } else w.phase = this.move(4, w.phase, 'interrupted')
    if (!success) {
      w.problem = workText(result)
      const next = issue(result.status === 'failed' ? 'failure' : 'question', w.problem, w.id)
      if (
        run.direct &&
        result.status === 'question' &&
        !run.review &&
        !w.reviewOnly &&
        !w.verifyOnly &&
        d.brief.review !== 'only' &&
        (w.readOnly || d.brief.access === 'read')
      ) {
        const latest = d.instructions.findLast((i) => !i.withdrawn && (!i.workId || i.workId === w.id))
        if (latest?.source.messageId === run.direct.messageId) next.allowEdits = true
      }
      d.issues.push(next)
    }
  }
}
