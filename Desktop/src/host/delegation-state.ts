import type {
  ApprovalView,
  DelegationView,
  ReportView,
  RequestView,
  TaskActivity,
  PendingMessage,
} from '../delegation.ts'
import type { Attachment, Permission, SendOptions } from '../settings.ts'
import type { CommandResult, ThreadSummary, Turn } from '../thread.ts'
import type { Steer } from './harness.ts'
import type {
  DeliveryKey,
  PublicationSnapshot,
  ReportKey,
  SlotState,
  DelegationKernel,
} from './delegation-kernel.ts'
import type { Brief, Change, Proposal, Purpose, WorkReport } from './proposals.ts'

export interface Source {
  threadId: string
  turnId: number
  messageId: string
  fingerprint?: string
}

export type TurnRef = Pick<Source, 'threadId' | 'turnId'> & { messageId?: string }

export interface Instruction {
  source: TurnRef
  ranges?: [number, number][]
  note: string
  attachments?: number[]
  workId?: string
  questionId?: string
  withdrawn?: boolean
  steered?: { text: string; attemptId: string; version: number }
}

export interface Reservation {
  messageId: string
  text: string
  files: Attachment[]
  temporaryPermission?: Permission
  version: number
  steering?: 'sending' | 'rejected' | 'uncertain'
  steeringAttemptId?: string
}

export interface Evidence {
  attemptId: string
  version: number
  artifactVersion: number
  report: WorkReport
}

export interface ReviewState {
  threadId: string
  phase: number
  version: number
  queued?: Reservation[]
  result?: Evidence
}

export interface Work {
  id: string
  threadId: string
  title: string
  instruction: string
  phase: number
  version: number
  instructionPhase: number
  artifactVersion: number
  artifacts?: { paths: string[]; stamp: string }
  verifyOnly?: boolean
  readOnly: boolean
  writeRevision?: { version: number; conditionsVersion: number }
  reviewOnly: boolean
  dependsOn: string[]
  attempts: Attempt[]
  queued?: Reservation[]
  result?: Evidence
  review?: ReviewState
  problem?: string
  abandoned?: boolean
  inquiry?: {
    decisionId: string
    instruction: string
    requireReview?: boolean
    readOnly?: boolean
    reviewOnly?: boolean
  }
  recoveryPlan?: { problem: string; instruction: string }
  cancel?: boolean
  cancelReview?: boolean
}

export interface Issue {
  id: string
  allowEdits?: true
  stopScope?: 'all' | 'reviews'
  planned?: boolean
  questionId?: string
  clarification?: string
  requireReview?: boolean
  readOnly?: boolean
  reviewOnly?: boolean
  kind: 'request' | 'correct' | 'cancel' | 'resume' | 'answer' | 'findings' | 'question' | 'failure' | 'facts'
  workId?: string
  text: string
}

export interface Delivery {
  key: DeliveryKey
  phase: number
  brief: Brief
  conditionsVersion: number
  instructions: Instruction[]
  issues: Issue[]
  works: Work[]
  decisions: { id: string; phase: number }[]
  direct?: { text: string; version: number }
  summary?: string
  failure?: string
  stopped?: boolean
}

export interface Question {
  id: string
  project: string
  workId?: string
  version: number
  phase: number
  issue: Issue
}

export type Outcome = 'success' | 'failed' | 'cancelled'

export interface Draft {
  key: ReportKey
  phase: number
  kind: Outcome
  text?: string
}

export type PendingInput =
  | { source: Source; state: 'unclassified'; reason: 'failed' | 'uncertain' | 'legacy' }
  | { source: Source; state: 'deferred'; proposal: Change }

export interface Request {
  id: string
  origin: Source
  previous?: string
  projectCorrections?: Source[]
  scopeQuestion?: { id: string; source: Source }
  routing: number
  phase: number
  version: number
  deliveries: Delivery[]
  questions: Question[]
  reports: ReportView[]
  draft?: Draft
  published?: string
  cancelled?: boolean
  paused?: string
  inputs?: PendingInput[]
  unclassified?: Source[]
  deferredChanges?: { source: Source; proposal: import('./proposals.ts').Change }[]
  pendingTarget?: Source
}

export interface Attempt {
  id: string
  threadId: string
  turnId: number
  purpose: Purpose
  version: number
  source?: Source
  recheck?: { requestId: string } | true
  draftFor?: string
  direct?: Source
  requestId?: string
  project?: string
  workId?: string
  issueId?: string
  summaryBasis?: string
  review?: boolean
  probe?: boolean
  artifactVersion?: number
  outputPaths?: string[]
  slot: SlotState
  recovery: number
  pid?: number
  error?: string
}

export interface Ledger {
  coordinatorClarifications?: { project: string; sources: Source[] }[]
  requests: Request[]
  active: Attempt[]
}

export interface Execution {
  attempt: Attempt
  prompt: string
  context: unknown
  readOnly: boolean
  files: Attachment[]
  options?: SendOptions
  temporaryPermission?: Permission
}

export type Result =
  { ok: true; proposal: Proposal } | { ok: false; error: string; stopped: boolean; uncertain?: boolean }

export interface Dispatch {
  started(steer?: Steer): void
  admitted(): void
  onHarnessExit(result: Result): void
  spawned(pid: number): void
}

export interface DelegationHost {
  list(): ThreadSummary[]
  recent(project: string): string | undefined
  projectName?(project: string): string
  createTask(project: string): string
  message(source: TurnRef): Turn
  launch(job: Execution, hooks: Dispatch): CommandResult
  abort(attempt: Attempt): void
  save(state: Ledger, accepted?: Source): void
  changed(view: DelegationView): void
  alive(pid: number): boolean
  artifactStamp(paths: string[]): string
}

export function revisedWrite(d: Delivery, w: Work) {
  return w.writeRevision?.version === w.version && w.writeRevision.conditionsVersion === d.conditionsVersion
}

export function terminal(work: Work) {
  if (work.abandoned) return true
  if (work.phase === 6 || work.phase === 7 || work.phase === 8) return true
  if (work.phase !== 4) return false
  return !work.review || [4, 9, 12, 13].includes(work.review.phase)
}

export function complete(work: Work) {
  return !work.abandoned && work.phase === 4 && (!work.review || work.review.phase === 4)
}

export function reportKind(request: Request, outcome: Outcome): ReportView['kind'] {
  if (outcome === 'success') return 'completed'
  if (outcome === 'cancelled') return 'cancelled'
  const partialStop = request.deliveries.some(
    (d) => d.stopped || d.works.some((w) => w.cancel || w.cancelReview),
  )
  const failure = request.deliveries.some(
    (d) => d.failure || d.works.some((w) => w.abandoned || w.phase === 6 || w.review?.phase === 12),
  )
  return partialStop && !failure ? 'partial' : 'failed'
}

export function stopping(request: Request) {
  return !!request.cancelled || (request.deliveries.length > 0 && request.deliveries.every((d) => d.stopped))
}

export function localConsultation(request: Request) {
  return request.routing === 1
}

export function associated(request: Request, threadId: string) {
  return (
    request.origin.threadId === threadId ||
    request.deliveries.some(
      (d) =>
        d.key.threadId === threadId ||
        d.works.some((w) => w.threadId === threadId || w.review?.threadId === threadId),
    )
  )
}

export function inputEvidence(state: Ledger, request: Request): PublicationSnapshot['inputs'] {
  return {
    queue: request.inputs ?? [],
    classifying: state.active.filter((run) => run.source && !run.recheck && associated(request, run.threadId))
      .length,
    pendingTarget: !!request.pendingTarget,
    scopeQuestion: !!request.scopeQuestion,
  }
}

export function awaitingChoice(control: DelegationKernel, r: Request, d: Delivery, workId?: string) {
  return r.questions.some((q) =>
    control.awaitsDecision(
      { project: d.key.projectId, workId },
      {
        project: q.project,
        workId: q.workId,
        phase: q.phase,
        planned: q.issue.kind === 'request' || !!q.issue.planned,
      },
    ),
  )
}

export function pendingDecision(control: DelegationKernel, r: Request, d: Delivery, workId?: string) {
  return (
    awaitingChoice(control, r, d, workId) ||
    d.issues.some(
      (i) => (i.kind === 'correct' || i.kind === 'cancel') && (!i.workId || !workId || i.workId === workId),
    )
  )
}

export function evidence(state: Ledger, request: Request): PublicationSnapshot {
  return {
    inputs: inputEvidence(state, request),
    awaitingUser:
      !!request.paused ||
      request.questions.some((q) => q.phase === 1) ||
      request.deliveries.some((d) => d.issues.length > 0 || !!d.failure || !!d.stopped),
    projects: request.deliveries.map((d) => ({
      projectId: d.key.projectId,
      required: true,
      deliveryPhase: d.phase,
      directReply: d.direct && { version: d.direct.version, currentVersion: d.instructions.length },
      works: d.works.map((w) => ({
        workId: w.id,
        threadId: w.threadId,
        required: true,
        phase: w.phase,
        currentAttemptId: w.attempts.findLast((a) => !a.review && !a.probe)?.id,
        reportedAttemptId: w.result?.attemptId,
        requestedVersion: w.version,
        appliedVersion: w.instructionPhase === 5 ? w.result?.version : undefined,
        artifactVersion: w.result?.artifactVersion,
        review: w.review
          ? {
              phase: w.review.phase,
              threadId: w.review.threadId,
              version: w.review.result?.artifactVersion,
            }
          : d.brief.review === 'required'
            ? { phase: 0 }
            : undefined,
      })),
    })),
  }
}

function pendingMessages(queue: Reservation[] | undefined): PendingMessage[] | undefined {
  return queue?.map((m) => ({
    messageId: m.messageId,
    text: m.text,
    files: m.files.map((f) => f.name),
    state: m.steering ?? 'queued',
  }))
}

export function describeRequest(
  r: Request,
  active: Attempt[],
  approvals: ApprovalView[],
  projectName?: DelegationHost['projectName'],
): RequestView {
  const tasks: RequestView['tasks'] = []
  const adjustments: NonNullable<RequestView['adjustments']> = []
  function activity(threadId: string, d: Delivery, w?: Work, review = false): TaskActivity | undefined {
    if (r.published) return
    const a = active.find((a) => a.requestId === r.id && a.threadId === threadId)
    if (a?.slot.stopRequested) return 'stopping'
    if (d.stopped || w?.cancel || (review && w?.cancelReview)) return 'stopped'
    if (d.failure || w?.abandoned) return 'failed'
    if (r.paused || a?.slot.phase === 4) return 'unknown'
    if (a && approvals.some((p) => p.threadId === threadId && p.turnId === a.turnId)) return 'approval'
    if (r.questions.some((q) => q.project === d.key.projectId && q.phase === 1 && q.workId === w?.id))
      return 'waiting'
    if (a) return a.slot.phase === 1 ? 'starting' : 'running'
    if (!w) return d.summary ? 'done' : d.issues.length ? 'queued' : undefined
    if (review ? w.review?.phase === 4 : w.phase === 4) return 'done'
    if (w.problem) return 'waiting'
    return 'queued'
  }
  for (const d of r.deliveries) {
    for (const { source, steered } of d.instructions)
      if (steered && source.messageId)
        adjustments.push({
          threadId: source.threadId,
          turnId: source.turnId,
          messageId: source.messageId,
          text: steered.text,
        })
    if (d.key.threadId !== r.origin.threadId)
      tasks.push({
        role: 'coordinator',
        threadId: d.key.threadId,
        title:
          (projectName?.(d.key.projectId) || d.key.projectId.split('/').at(-1) || d.key.projectId) +
          ' の相談',
        activity: activity(d.key.threadId, d),
      })
    for (const w of d.works) {
      tasks.push({
        role: w.reviewOnly ? 'review' : 'work',
        threadId: w.threadId,
        title: w.title,
        queueable: !w.cancel && !w.abandoned,
        queued: w.queued?.length,
        pendingMessages: pendingMessages(w.queued),
        activity: activity(w.threadId, d, w),
      })
      if (w.review)
        tasks.push({
          role: 'review',
          threadId: w.review.threadId,
          title: w.title + 'のレビュー',
          queueable: !w.cancel && !w.cancelReview,
          queued: w.review.queued?.length,
          pendingMessages: pendingMessages(w.review.queued),
          activity: activity(w.review.threadId, d, w, true),
        })
    }
  }
  return {
    id: r.id,
    origin: { threadId: r.origin.threadId, turnId: r.origin.turnId },
    tasks,
    adjustments,
    reports: r.reports,
    active: !r.published,
    paused: !!r.paused,
    pendingInput: !!r.inputs?.some((i) => i.state === 'unclassified'),
    followups: [
      ...new Set(
        r.deliveries.flatMap((d) =>
          d.instructions
            .filter(
              (i) =>
                !i.withdrawn &&
                i.source.threadId === r.origin.threadId &&
                i.source.turnId !== r.origin.turnId,
            )
            .map((i) => i.source.turnId),
        ),
      ),
    ],
    pendingTurns: r.inputs?.map(({ source: { threadId, turnId }, state }) => ({ threadId, turnId, state })),
    pendingTarget: r.pendingTarget && {
      threadId: r.pendingTarget.threadId,
      turnId: r.pendingTarget.turnId,
      messageId: r.pendingTarget.messageId,
    },
    stopping: stopping(r),
  }
}

export function report(id: string, kind: ReportView['kind'], text: string, target?: string): ReportView {
  return { id, kind, text, read: false, response: 'open', target }
}

export interface Approval {
  view: ApprovalView
  attempt: Attempt
  phase: number
  target: string
  content: string
  resolve: (allow: boolean) => void
  valid: () => boolean
}
