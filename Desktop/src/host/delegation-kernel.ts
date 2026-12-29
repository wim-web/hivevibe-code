import { inputKernel } from './input-kernel.ts'
import type { Proposal } from './proposals.ts'

const events = {
  1: {
    consult: 1,
    'ask-project': 2,
    answer: 3,
    'select-project': 4,
    delegate: 5,
    withdraw: 6,
  },
  2: {
    record: 1,
    send: 2,
    receive: 3,
    undelivered: 4,
    uncertain: 5,
    'confirm-received': 6,
    'confirm-undelivered': 7,
    retry: 8,
    abandon: 9,
    cancel: 10,
    'confirm-cancel': 11,
  },
  3: {
    enqueue: 1,
    start: 2,
    consult: 3,
    ask: 4,
    answer: 5,
    cancel: 6,
    continue: 7,
    assign: 8,
    assess: 9,
    inquire: 10,
    facts: 11,
    resolve: 12,
    'ask-owner': 13,
    'owner-response': 14,
    adjust: 15,
    stop: 16,
    aggregate: 17,
    failed: 18,
    retry: 19,
    recorded: 20,
    abandon: 21,
  },
  4: {
    assign: 1,
    start: 2,
    instruct: 3,
    verify: 4,
    report: 5,
    next: 6,
    revise: 7,
    interrupted: 8,
    retry: 9,
    abandon: 10,
    'confirm-stop': 11,
    cancel: 12,
    'dependency-failed': 13,
  },
  5: {
    reserve: 1,
    started: 2,
    stop: 3,
    settled: 4,
    uncertain: 5,
    'reconciled-running': 6,
    'reconciled-stopping': 7,
    'reconciled-settled': 8,
  },
  7: {
    interrupt: 1,
    queue: 2,
    dispatch: 3,
    received: 4,
    uncertain: 5,
    'confirm-received': 6,
    'confirm-undelivered': 7,
    applied: 8,
    withdraw: 9,
  },
  8: {
    present: 1,
    answer: 2,
    apply: 3,
    invalidate: 4,
  },
  9: {
    'deny-scope': 1,
    request: 2,
    allow: 3,
    grant: 4,
    reject: 5,
    consume: 6,
    invalidate: 7,
  },
  10: {
    stop: 1,
    settled: 2,
    'confirm-cancel': 3,
    uncertain: 4,
    undelivered: 5,
    running: 6,
    'confirmed-settled': 7,
    received: 8,
    ask: 9,
    answer: 10,
    'reconcile-cancel': 11,
    'cancel-running': 12,
    'cancel-settled': 13,
    'cancel-unknown': 14,
    failed: 15,
    retry: 16,
    abandon: 17,
  },
  11: {
    unneeded: 1,
    require: 2,
    start: 3,
    pass: 4,
    findings: 5,
    failed: 6,
    assess: 7,
    fix: 8,
    revised: 9,
    optional: 10,
    report: 11,
    ask: 12,
    answer: 13,
    recover: 14,
    retry: 15,
    abandon: 16,
    cancel: 17,
    outdated: 18,
    'review-again': 19,
  },
  12: {
    plan: 1,
    wait: 2,
    ready: 3,
    summarize: 4,
    publish: 5,
    revise: 6,
    fail: 7,
    'wait-active': 8,
    'confirm-failure': 9,
    stop: 10,
    'confirm-stop': 11,
    'already-settled': 12,
  },
  13: {
    record: 1,
    hold: 2,
    candidate: 3,
    invalidate: 4,
    begin: 5,
    commit: 6,
    uncertain: 7,
    'confirm-published': 8,
    'confirm-unpublished': 9,
  },
  14: {
    read: 1,
    handle: 2,
    hold: 3,
    expire: 4,
    resume: 5,
    'stale-expiry': 6,
    reopen: 7,
  },
  15: { decide: 1, propose: 2, confirm: 3, correct: 4, forget: 5 },
  16: { read: 1, save: 2, conflict: 3 },
} as const

export type DelegationMachine = keyof typeof events
export type DelegationEvent<M extends DelegationMachine> = M extends DelegationMachine
  ? keyof (typeof events)[M]
  : never

export type DeliveryKey = {
  requestId: string
  projectId: string
  messageId: string
  threadId: string
}

export type SlotState = {
  phase: 0 | 1 | 2 | 3 | 4
  threadId: string
  attemptId?: string
  stopRequested: boolean
}

export type SlotAction = {
  kind: 'reserve' | 'started' | 'stop' | 'settled' | 'uncertain' | 'reconciled-running' | 'reconciled-settled'
  threadId: string
  attemptId: string
}

export type InstructionVersion = {
  requestId: string
  workId: string
  threadId: string
  attemptId: string
  version: number
}

export type QuestionKey = { requestId: string; questionId: string; version: number }

export type ApprovalKey = {
  requestId: string
  threadId: string
  attemptId: string
  operationId: string
  targetId: string
  contentId: string
}

export type WorkEvidence = {
  workId: string
  threadId: string
  required: boolean
  phase: number
  currentAttemptId?: string
  reportedAttemptId?: string
  requestedVersion: number
  appliedVersion?: number
  artifactVersion?: number
  review?: { phase: number; threadId?: string; version?: number }
}

export type ProjectEvidence = {
  projectId: string
  required: boolean
  deliveryPhase: number
  directReply?: { version: number; currentVersion: number }
  works: readonly WorkEvidence[]
}

type InputEvidence = {
  queue: readonly { state: 'unclassified' | 'deferred' }[]
  classifying: number
  pendingTarget: boolean
  scopeQuestion: boolean
}

function inputStatus({ queue, classifying, pendingTarget, scopeQuestion }: InputEvidence) {
  return [
    wirePhase(queue.length),
    wirePhase(classifying),
    Number(pendingTarget),
    Number(scopeQuestion),
  ] as const
}

export type PublicationSnapshot = {
  inputs: InputEvidence
  awaitingUser: boolean
  projects: readonly ProjectEvidence[]
}

export type ReportKey = {
  requestId: string
  threadId: string
  messageId: string
  reportId: string
  targets: string
  version: number
}

export type Publication = {
  text: string
  snapshot: PublicationSnapshot
  expected: ReportKey
  received: ReportKey
  currentVersion: number
  published: boolean
  kind: 'success' | 'failed' | 'cancelled'
  aggregatePhase: number
  deliveryPhase: number
}

export type ReportHandling = {
  deliveryPhase: number
  read: boolean
  handling: 'pending' | 'handled' | 'held'
  reportId: string
  holdId?: string
}

export type HandlingAction =
  | { kind: 'read' | 'handle' | 'reopen' | 'resume'; reportId: string }
  | { kind: 'hold' | 'expire'; reportId: string; holdId: string }

type Delivery = { expected: DeliveryKey; received: DeliveryKey }

export type WorkAssignment = {
  deliveryPhase: number
  decisionPhase: number
  workPhase: number
  decision: 'assign' | 'continue'
  awaitingUser: boolean
  expected: { projectId: string; workId: string; threadId: string }
  received: { projectId: string; workId: string; threadId: string }
}

export type PublicationCommit = { aggregatePhase: 4 | 6 | 8; deliveryPhase: 6 }

type Question = { phase: number; expected: QuestionKey; received: QuestionKey; currentVersion: number }
type Approval = {
  phase: number
  active: boolean
  inScope: boolean
  expected: ApprovalKey
  received: ApprovalKey
}

const handlingPhases = { pending: 2, handled: 3, held: 4 } as const
const replyKinds = {
  answer: 1,
  clarify: 2,
  summary: 3,
  work: 4,
  delegate: 5,
  change: 6,
  plan: 7,
} satisfies Record<Proposal['hvc'], number>
const publicationKinds = { success: 1, failed: 2, cancelled: 3 } as const
const maxU32 = 0xffffffff
const rejected = 0
const phaseOffset = 1
const flags = { phaseMask: 7, stopRequested: 8, read: 8 }
const emptyFold = 1

function isU32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxU32
}

function wireVersion(value?: number) {
  return isU32(value) ? value : 0
}

function wirePhase(value?: number) {
  return isU32(value) ? value : maxU32
}

export function snapshotIds() {
  const codes = new Map<string, number>()
  return (id?: string): number => {
    if (typeof id !== 'string' || id.length === 0) return 0
    const existing = codes.get(id)
    if (existing !== undefined) return existing
    if (codes.size >= maxU32) throw new Error('Too many IDs in one delegation snapshot')
    const next = codes.size + 1
    codes.set(id, next)
    return next
  }
}

function deliveryIds({ expected, received }: Delivery) {
  const id = snapshotIds()
  return [
    id(expected.requestId),
    id(received.requestId),
    id(expected.projectId),
    id(received.projectId),
    id(expected.messageId),
    id(received.messageId),
    id(expected.threadId),
    id(received.threadId),
  ] as const
}

function getPolicyExport(exports: WebAssembly.Exports, name: string): (...args: number[]) => number {
  const fn = exports['delegation_' + name]
  if (typeof fn !== 'function') throw new Error('Missing delegation kernel export: ' + name)
  return fn as (...args: number[]) => number
}

export function delegationKernel(exports: WebAssembly.Exports, witness: (body?: string) => number) {
  const transition = getPolicyExport(exports, 'step')
  const bindDelivery = getPolicyExport(exports, 'bind_delivery')
  const admitDelivery = getPolicyExport(exports, 'admit_delivery')
  const receiveDelivery = getPolicyExport(exports, 'receive_delivery')
  const assignWork = getPolicyExport(exports, 'assign_work')
  const startWork = getPolicyExport(exports, 'start_work')
  const useOperation = getPolicyExport(exports, 'use_operation')
  const updateSlot = getPolicyExport(exports, 'slot')
  const retry = getPolicyExport(exports, 'retry')
  const applyInstruction = getPolicyExport(exports, 'apply_instruction')
  const question = getPolicyExport(exports, 'question')
  const allowStop = getPolicyExport(exports, 'allow_stop')
  const waitsForDecision = getPolicyExport(exports, 'waits_for_decision')
  const approvalIssue = getPolicyExport(exports, 'approval_issue')
  const approvalConsume = getPolicyExport(exports, 'approval_consume')
  const differentThread = getPolicyExport(exports, 'different_thread')
  const foldWork = getPolicyExport(exports, 'fold_work')
  const foldProject = getPolicyExport(exports, 'fold_project')
  const pending = getPolicyExport(exports, 'pending')
  const resumeInput = getPolicyExport(exports, 'resume_input')
  const ready = getPolicyExport(exports, 'ready')
  const ownerReply = getPolicyExport(exports, 'owner_reply')
  const publish = getPolicyExport(exports, 'publish')
  const handling = getPolicyExport(exports, 'handling')

  function projectFold(projects: PublicationSnapshot['projects']) {
    const id = snapshotIds()
    const projectIds = new Set<string>()
    const workIds = new Set<string>()
    let projectPrefix = emptyFold
    for (const project of projects) {
      if (!id(project.projectId) || projectIds.has(project.projectId)) return 0
      projectIds.add(project.projectId)
      let workPrefix = emptyFold
      for (const work of project.works) {
        if (!id(work.workId) || workIds.has(work.workId)) return 0
        workIds.add(work.workId)
        workPrefix = foldWork(
          workPrefix,
          Number(work.required),
          id(work.workId),
          id(work.threadId),
          wirePhase(work.phase),
          id(work.currentAttemptId),
          id(work.reportedAttemptId),
          wireVersion(work.requestedVersion),
          wireVersion(work.appliedVersion),
          wireVersion(work.artifactVersion),
          Number(work.review !== undefined),
          wirePhase(work.review?.phase),
          id(work.review?.threadId),
          wireVersion(work.review?.version),
        )
      }
      projectPrefix = foldProject(
        projectPrefix,
        Number(project.required),
        id(project.projectId),
        wirePhase(project.deliveryPhase),
        workPrefix,
        wireVersion(project.directReply?.version),
        wireVersion(project.directReply?.currentVersion),
      )
    }
    return projectPrefix
  }

  function publicationCommit(publication: Publication): PublicationCommit | null {
    const { snapshot, expected, received, currentVersion, published, kind, aggregatePhase, deliveryPhase } =
      publication
    const { projects, inputs, awaitingUser } = snapshot
    const id = snapshotIds()
    const result = publish(
      wirePhase(deliveryPhase),
      wirePhase(aggregatePhase),
      publicationKinds[kind],
      Number(published),
      kind === 'success' ? projectFold(projects) : 0,
      ...inputStatus(inputs),
      Number(awaitingUser),
      id(expected.requestId),
      id(received.requestId),
      id(expected.threadId),
      id(received.threadId),
      id(expected.messageId),
      id(received.messageId),
      id(expected.reportId),
      id(received.reportId),
      id(expected.targets),
      id(received.targets),
      wireVersion(expected.version),
      wireVersion(received.version),
      wireVersion(currentVersion),
      witness(publication.text),
    )
    if (result === rejected) return null
    return { aggregatePhase: (result - phaseOffset) as PublicationCommit['aggregatePhase'], deliveryPhase: 6 }
  }

  return {
    inputs: inputKernel(exports),
    resumeInput(
      request: { id: string; paused?: string },
      initiator: string | undefined,
      destination: string | undefined,
      resolved: boolean,
      remaining: number,
    ) {
      const id = snapshotIds()
      return (
        resumeInput(
          id(request.id),
          id(initiator),
          id(destination),
          Number(!!request.paused),
          Number(resolved),
          wirePhase(remaining),
        ) === 1
      )
    },
    pending(inputs: InputEvidence) {
      return pending(...inputStatus(inputs)) === 1
    },
    ownerReply(kind: Proposal['hvc'], original: string | undefined, rendered = ''): string | null {
      const source = ownerReply(wireVersion(replyKinds[kind]), witness(original), witness(rendered))
      if (source === 1) return original ?? null
      return source === 2 ? rendered : null
    },

    allowsStop(
      decision: { stopScope?: 'all' | 'reviews'; workId?: string },
      action: { scope: 'all' | 'reviews' | 'work'; workId?: string },
    ): boolean {
      const scopes = { all: 1, reviews: 2, work: 3 }
      const id = snapshotIds()
      const limit = decision.stopScope === undefined ? 0 : scopes[decision.stopScope]
      return allowStop(limit ?? -1, id(decision.workId), scopes[action.scope], id(action.workId)) === 1
    },
    awaitsDecision(
      task: { project: string; workId?: string },
      subject: { project: string; workId?: string; phase: number; planned: boolean },
    ): boolean {
      const id = snapshotIds()
      return (
        waitsForDecision(
          id(task.project),
          id(task.workId),
          id(subject.project),
          id(subject.workId),
          wirePhase(subject.phase),
          Number(subject.planned),
        ) === 1
      )
    },
    step<M extends DelegationMachine>(
      machine: M,
      phase: number,
      event: DelegationEvent<M>,
      authorized = false,
    ): number | null {
      const codes: Readonly<Record<string, number>> = events[machine]
      if (!codes || !Object.hasOwn(codes, event)) return null
      const code = codes[event]
      if (code === undefined) return null
      const next = transition(machine, wirePhase(phase), code, Number(authorized))
      return next === rejected ? null : next - phaseOffset
    },

    bindDelivery(delivery: Delivery): boolean {
      return bindDelivery(...deliveryIds(delivery)) === 1
    },

    admitDelivery(
      delivery: Delivery & { routingPhase: number; deliveryPhase: number; registered: boolean },
    ): { routingPhase: 4; deliveryPhase: 1 } | null {
      const admitted = admitDelivery(
        wirePhase(delivery.routingPhase),
        wirePhase(delivery.deliveryPhase),
        Number(delivery.registered),
        ...deliveryIds(delivery),
      )
      return admitted === 1 ? { routingPhase: 4, deliveryPhase: 1 } : null
    },

    receiveDelivery(delivery: Delivery & { phase: number }): 3 | null {
      return receiveDelivery(wirePhase(delivery.phase), ...deliveryIds(delivery)) === 4 ? 3 : null
    },

    assignWork(assignment: WorkAssignment): { decisionPhase: 6; workPhase: 1 } | null {
      const { deliveryPhase, decisionPhase, workPhase, decision, awaitingUser, expected, received } =
        assignment
      const id = snapshotIds()
      const assigned = assignWork(
        wirePhase(deliveryPhase),
        wirePhase(decisionPhase),
        wirePhase(workPhase),
        Number(decision === 'continue'),
        Number(awaitingUser),
        id(expected.projectId),
        id(received.projectId),
        id(expected.workId),
        id(received.workId),
        id(expected.threadId),
        id(received.threadId),
      )
      return assigned === 1 ? { decisionPhase: 6, workPhase: 1 } : null
    },

    slot(state: SlotState, action: SlotAction): SlotState | null {
      const id = snapshotIds()
      const result = updateSlot(
        wirePhase(state.phase),
        Number(state.stopRequested),
        id(state.threadId),
        id(action.threadId),
        id(state.attemptId),
        id(action.attemptId),
        events[5][action.kind],
      )
      if (!result) return null
      return {
        ...state,
        phase: ((result & flags.phaseMask) - phaseOffset) as SlotState['phase'],
        attemptId: action.attemptId,
        stopRequested: (result & flags.stopRequested) !== 0,
      }
    },

    startWork(job: {
      deliveryPhase: number
      workPhase: number
      instructionPhase: number
      slot: SlotState
      recoveryPhase: number
      cancelled: boolean
      awaitingUser: boolean
      unresolved: number
      threadId: string
      attemptId: string
    }) {
      const id = snapshotIds()
      return (
        isU32(job.unresolved) &&
        startWork(
          wirePhase(job.deliveryPhase),
          wirePhase(job.workPhase),
          wirePhase(job.instructionPhase),
          wirePhase(job.slot.phase),
          wirePhase(job.recoveryPhase),
          Number(job.cancelled || job.slot.stopRequested),
          Number(job.awaitingUser),
          job.unresolved,
          id(job.threadId),
          id(job.slot.threadId),
          id(job.attemptId),
          id(job.slot.attemptId),
        ) === 1
      )
    },

    useOperation(operation: {
      phase: number
      slot: SlotState
      recoveryPhase: number
      turnPhase: number
      activeTurn: number
      turn: number
      inScope: boolean
      bound: boolean
    }): 4 | null {
      return useOperation(
        wirePhase(operation.phase),
        wirePhase(operation.slot.phase),
        wirePhase(operation.recoveryPhase),
        wirePhase(operation.turnPhase),
        wireVersion(operation.activeTurn),
        wireVersion(operation.turn),
        Number(operation.slot.stopRequested),
        Number(operation.inScope),
        Number(operation.bound),
      ) === 5
        ? 4
        : null
    },

    canRetry({ phase, cancelled }: { phase: number; cancelled: boolean }): boolean {
      return retry(wirePhase(phase), Number(cancelled)) === 1
    },

    applyInstruction({
      phase,
      expected,
      received,
    }: {
      phase: number
      expected: InstructionVersion
      received: InstructionVersion
    }): 5 | null {
      const id = snapshotIds()
      const applied = applyInstruction(
        wirePhase(phase),
        id(expected.requestId),
        id(received.requestId),
        id(expected.workId),
        id(received.workId),
        id(expected.threadId),
        id(received.threadId),
        id(expected.attemptId),
        id(received.attemptId),
        wireVersion(expected.version),
        wireVersion(received.version),
      )
      return applied === 6 ? 5 : null
    },

    matchQuestion({ phase, expected, received, currentVersion }: Question): boolean {
      const id = snapshotIds()
      return (
        question(
          wirePhase(phase),
          id(expected.requestId),
          id(received.requestId),
          id(expected.questionId),
          id(received.questionId),
          wireVersion(expected.version),
          wireVersion(received.version),
          wireVersion(currentVersion),
        ) === 1
      )
    },

    approvalIssue({
      inScope,
      needsConfirmation,
    }: {
      inScope: boolean
      needsConfirmation: boolean
    }): 1 | 2 | 3 {
      return approvalIssue(Number(inScope), Number(needsConfirmation)) as 1 | 2 | 3
    },

    consumeApproval({ phase, active, inScope, expected, received }: Approval): boolean {
      const id = snapshotIds()
      return (
        approvalConsume(
          wirePhase(phase),
          Number(active),
          Number(inScope),
          id(expected.requestId),
          id(received.requestId),
          id(expected.threadId),
          id(received.threadId),
          id(expected.attemptId),
          id(received.attemptId),
          id(expected.operationId),
          id(received.operationId),
          id(expected.targetId),
          id(received.targetId),
          id(expected.contentId),
          id(received.contentId),
        ) === 1
      )
    },

    differentThread({
      authorThreadId,
      reviewerThreadId,
    }: {
      authorThreadId: string
      reviewerThreadId: string
    }): boolean {
      const id = snapshotIds()
      return differentThread(id(authorThreadId), id(reviewerThreadId)) === 1
    },

    ready(snapshot: PublicationSnapshot): boolean {
      const { projects, inputs, awaitingUser } = snapshot
      return ready(projectFold(projects), ...inputStatus(inputs), Number(awaitingUser)) === 1
    },

    canPublish(publication: Publication): boolean {
      return publicationCommit(publication) !== null
    },

    commitReport: publicationCommit,

    respond(state: ReportHandling, action: HandlingAction): ReportHandling | null {
      const id = snapshotIds()
      const actionHold = 'holdId' in action ? action.holdId : undefined
      const result = handling(
        wirePhase(state.deliveryPhase),
        handlingPhases[state.handling],
        Number(state.read),
        id(state.reportId),
        id(action.reportId),
        id(state.holdId),
        id(actionHold),
        events[14][action.kind],
      )
      if (!result) return null
      const phase = (result & flags.phaseMask) - phaseOffset
      const nextHandling = phase === 2 ? 'pending' : phase === 3 ? 'handled' : 'held'
      const read = (result & flags.read) !== 0
      if (action.kind === 'hold') return { ...state, read, handling: nextHandling, holdId: action.holdId }
      if (read === state.read && nextHandling === state.handling) return state
      return { ...state, read, handling: nextHandling }
    },
  }
}

export type DelegationKernel = ReturnType<typeof delegationKernel>
