import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { loadKernel } from '../src/host/kernel.ts'
import type {
  DelegationEvent,
  DelegationMachine,
  Publication,
  SlotState,
  WorkAssignment,
} from '../src/host/delegation-kernel.ts'

const kernel = loadKernel(resolve('dist/turn.wasm'))
const policy = kernel.delegation

const diagramEvents = {
  1: `
    consult ask-project answer? select-project? delegate? withdraw withdraw withdraw
  `,
  2: `
    record? send? receive? undelivered uncertain confirm-received? confirm-undelivered retry? abandon
    cancel cancel cancel confirm-cancel?
  `,
  3: `
    enqueue start? start? consult ask answer? cancel continue? assign?
    assess inquire facts resolve? ask-owner owner-response?
    adjust? stop? aggregate? aggregate?
    cancel cancel cancel failed retry? recorded? abandon
  `,
  4: `
    assign? start? instruct verify report? next? next? revise revise
    interrupted interrupted interrupted retry? abandon confirm-stop?
    cancel? cancel? dependency-failed dependency-failed
  `,
  5: `
    reserve? started? stop? stop? settled? settled? settled?
    uncertain uncertain uncertain reconciled-running? reconciled-stopping? reconciled-settled?
  `,
  7: `
    interrupt queue dispatch received uncertain confirm-received confirm-undelivered applied? withdraw
  `,
  8: `
    present answer? apply invalidate invalidate invalidate
  `,
  9: `
    deny-scope? request? allow? grant? reject? consume? invalidate invalidate
  `,
  10: `
    stop? settled settled confirm-cancel stop? stop?
    uncertain undelivered running? confirmed-settled received ask answer?
    uncertain reconcile-cancel? cancel-running confirm-cancel cancel-settled cancel-unknown
    failed failed retry? ask abandon
  `,
  11: `
    unneeded require? start? pass findings failed
    assess fix? revised? optional? report? ask answer?
    recover retry? abandon
    cancel cancel cancel cancel cancel cancel cancel
    outdated outdated outdated outdated outdated outdated review-again?
  `,
  12: `
    plan? wait ready? summarize publish? revise revise
    fail? fail? wait-active confirm-failure?
    stop stop stop stop confirm-stop? already-settled?
  `,
  13: `
    record? hold candidate candidate invalidate
    begin? invalidate commit?
    uncertain uncertain confirm-published? confirm-unpublished?
  `,
  14: `
    read handle hold? expire? resume stale-expiry? reopen
  `,
  15: 'decide? propose confirm? propose correct? correct? forget? forget?',
  16: 'read save? conflict? read',
} satisfies Record<DelegationMachine, string>

test('the installed Wasm admits exactly the documented edges given their required evidence', () => {
  const diagrams = readFileSync(new URL('../../docs/delegation/transitions.md', import.meta.url), 'utf8')
  for (const machine of Object.keys(diagramEvents).map(Number) as DelegationMachine[]) {
    const anchor = '<a id="sm' + String(machine).padStart(2, '0') + '"></a>'
    const start = diagrams.indexOf(anchor)
    assert.notEqual(start, -1)
    const diagram = diagrams.slice(start).split('```')[1]
    assert.ok(diagram)
    const edges = [...diagram.matchAll(/s(\d+) --> s(\d+):/g)]
    const names = diagramEvents[machine].trim().split(/\s+/)
    assert.equal(edges.length, names.length, 'SM' + machine)
    const transitions = edges.map((edge, index) => {
      const name = names[index]
      assert.ok(name)
      return {
        from: Number(edge[1]),
        to: Number(edge[2]),
        event: name.replace(/\?$/, '') as DelegationEvent<typeof machine>,
        guarded: name.endsWith('?'),
      }
    })
    const max = Math.max(...transitions.flatMap(({ from, to }) => [from, to]))
    const events = new Set(transitions.map(({ event }) => event))
    for (const event of events) {
      for (const phase of [-1, ...Array.from({ length: max + 2 }, (_, current) => current), 2 ** 32, NaN]) {
        for (const authorized of [false, true]) {
          const edge = transitions.find((edge) => edge.from === phase && edge.event === event)
          const next = edge && (authorized || !edge.guarded) ? edge.to : null
          assert.equal(
            policy.step(machine, phase, event, authorized),
            next,
            [machine, phase, event].join(' '),
          )
        }
      }
    }
  }
})

test('routing and assignment are bound to the registered project, original message, and fixed coordinator', () => {
  const expected = {
    requestId: 'request',
    projectId: 'project',
    messageId: 'message',
    threadId: 'consultation',
  }
  const delivery = { routingPhase: 3, deliveryPhase: 0, registered: true, expected, received: expected }
  assert.deepEqual(policy.admitDelivery(delivery), { routingPhase: 4, deliveryPhase: 1 })
  assert.equal(policy.admitDelivery({ ...delivery, registered: false }), null)
  for (const routingPhase of [0, 1, 2, 4, 5]) {
    assert.equal(policy.admitDelivery({ ...delivery, routingPhase }), null)
  }
  for (const key of Object.keys(expected)) {
    const wrong = { ...expected, [key]: 'other' }
    assert.equal(policy.admitDelivery({ ...delivery, received: wrong }), null)
    assert.equal(policy.receiveDelivery({ phase: 2, expected, received: wrong }), null)
  }
  assert.equal(policy.admitDelivery({ ...delivery, deliveryPhase: 1 }), null)
  for (const phase of [2, 5]) {
    assert.equal(policy.receiveDelivery({ phase, expected, received: expected }), 3)
  }
  for (const phase of [0, 1, 3, 4, 6, 7, 8]) {
    assert.equal(policy.receiveDelivery({ phase, expected, received: expected }), null)
  }

  const work = { projectId: 'project', workId: 'work', threadId: 'task thread' }
  const assignment: WorkAssignment = {
    deliveryPhase: 3,
    decisionPhase: 2,
    workPhase: 0,
    decision: 'assign',
    awaitingUser: false,
    expected: work,
    received: work,
  }
  assert.deepEqual(policy.assignWork(assignment), { decisionPhase: 6, workPhase: 1 })
  assert.deepEqual(policy.assignWork({ ...assignment, decision: 'continue' }), {
    decisionPhase: 6,
    workPhase: 1,
  })
  assert.equal(policy.assignWork({ ...assignment, workPhase: 1 }), null)
  assert.equal(policy.assignWork({ ...assignment, decisionPhase: 4 }), null)
  assert.equal(policy.assignWork({ ...assignment, awaitingUser: true }), null)
  assert.equal(policy.assignWork({ ...assignment, decisionPhase: 6 }), null)
  assert.equal(policy.assignWork({ ...assignment, deliveryPhase: 2 }), null)
  assert.equal(
    policy.assignWork({ ...assignment, received: { ...work, projectId: 'another project' } }),
    null,
  )
})

test('a slot retains a stop through reconciliation and rejects old attempt events after settlement', () => {
  const slot: SlotState = { phase: 0, threadId: 'thread', stopRequested: false }
  const first = { attemptId: 'first', threadId: slot.threadId }
  const second = { ...first, attemptId: 'second' }
  const reserved = policy.slot(slot, { ...first, kind: 'reserve' })!
  assert.equal(reserved.phase, 1)
  assert.equal(policy.slot(reserved, { ...second, kind: 'reserve' }), null)
  const running = policy.slot(reserved, { ...first, kind: 'started' })!
  const stopping = policy.slot(running, { ...first, kind: 'stop' })!
  assert.equal(stopping.phase, 3)
  assert.equal(policy.slot(stopping, { ...second, kind: 'reserve' }), null)
  const uncertain = policy.slot(stopping, { ...first, kind: 'uncertain' })!
  assert.equal(uncertain.phase, 4)
  assert.equal(uncertain.stopRequested, true)
  const reconciled = policy.slot(uncertain, { ...first, kind: 'reconciled-running' })!
  assert.equal(reconciled.phase, 3)
  assert.equal(reconciled.stopRequested, true)
  assert.equal(policy.canRetry({ phase: 4, cancelled: true }), false)
  assert.equal(policy.canRetry({ phase: 4, cancelled: false }), true)
  assert.equal(policy.canRetry({ phase: 8, cancelled: false }), false)
  assert.equal(policy.slot(reconciled, { ...second, kind: 'settled' }), null)
  assert.equal(policy.slot(reconciled, { ...first, threadId: 'another thread', kind: 'settled' }), null)
  const idle = policy.slot(reconciled, { ...first, kind: 'settled' })!
  assert.equal(idle.phase, 0)
  assert.equal(idle.stopRequested, false)
  assert.equal(policy.slot(idle, { ...first, kind: 'reserve' }), null)
  const next = policy.slot(idle, { ...second, kind: 'reserve' })!
  assert.equal(policy.slot(next, { ...first, kind: 'settled' }), null)
  assert.equal(policy.slot(next, { ...first, kind: 'started' }), null)
  assert.equal(policy.slot(next, { ...second, kind: 'started' })?.phase, 2)
})

test('an instruction is applied only by the current attempt reporting the current version', () => {
  const expected = {
    requestId: 'request',
    workId: 'work',
    threadId: 'task thread',
    attemptId: 'current attempt',
    version: 2,
  }
  const instruction = { phase: 3, expected, received: expected }
  assert.equal(policy.applyInstruction(instruction), 5)
  for (const phase of [0, 1, 2, 4, 5, 6]) {
    assert.equal(policy.applyInstruction({ ...instruction, phase }), null)
  }
  assert.equal(policy.applyInstruction({ ...instruction, received: { ...expected, version: 1 } }), null)
  assert.equal(
    policy.applyInstruction({ ...instruction, received: { ...expected, workId: 'other work' } }),
    null,
  )
  assert.equal(
    policy.applyInstruction({ ...instruction, received: { ...expected, attemptId: 'previous attempt' } }),
    null,
  )
})

test('question answers bind to the sender and revision while approvals bind to the live operation', () => {
  const key = { requestId: 'request', questionId: 'question', version: 2 }
  const question = { phase: 1, expected: key, received: key, currentVersion: 2 }
  assert.equal(policy.matchQuestion(question), true)
  assert.equal(policy.matchQuestion({ ...question, currentVersion: 3 }), false)
  assert.equal(policy.matchQuestion({ ...question, phase: 4 }), false)
  assert.equal(policy.matchQuestion({ ...question, received: { ...key, questionId: 'elsewhere' } }), false)
  assert.equal(policy.matchQuestion({ ...question, received: { ...key, requestId: 'elsewhere' } }), false)
  assert.equal(policy.matchQuestion({ ...question, received: { ...key, version: 2 ** 32 + 2 } }), false)

  const operation = {
    requestId: 'request',
    threadId: 'task thread',
    attemptId: 'attempt',
    operationId: 'operation',
    targetId: 'target',
    contentId: '{"before":"a","after":"b"}',
  }
  const approval = { phase: 3, inScope: true, active: true, expected: operation, received: operation }
  assert.equal(policy.approvalIssue({ inScope: false, needsConfirmation: true }), 1)
  assert.equal(policy.approvalIssue({ inScope: true, needsConfirmation: true }), 2)
  assert.equal(policy.approvalIssue({ inScope: true, needsConfirmation: false }), 3)
  assert.equal(policy.consumeApproval(approval), true)
  for (const phase of [0, 1, 2, 4, 5]) {
    assert.equal(policy.consumeApproval({ ...approval, phase }), false)
  }
  for (const changed of Object.keys(operation)) {
    assert.equal(
      policy.consumeApproval({ ...approval, received: { ...operation, [changed]: 'different' } }),
      false,
    )
  }
  assert.equal(policy.consumeApproval({ ...approval, active: false }), false)
  assert.equal(policy.consumeApproval({ ...approval, inScope: false }), false)
})

test('only the initiating or addressed request may resume after a confirmed release', () => {
  const paused = { id: 'A', paused: '停止中' }
  assert.ok(policy.resumeInput(paused, 'A', undefined, true, 0))
  assert.ok(policy.resumeInput(paused, undefined, 'A', true, 0))
  assert.ok(!policy.resumeInput(paused, 'B', 'B', true, 0))
  assert.ok(!policy.resumeInput(paused, 'A', 'A', false, 0))
  assert.ok(!policy.resumeInput(paused, 'A', 'A', true, 1))
  assert.ok(!policy.resumeInput(paused, 'A', 'A', true, 2 ** 32))
  assert.ok(!policy.resumeInput({ id: 'A' }, 'A', 'A', true, 0))
})

test('the Wasm owner reply decision requires visible text for every proposal kind', () => {
  const original = '  本人への返答\n'
  const rendered = '  表示する内容\n'
  for (const kind of ['delegate', 'change', 'plan'] as const) {
    assert.equal(policy.ownerReply(kind, '　\n', rendered), rendered)
    assert.equal(policy.ownerReply(kind, original, rendered), original)
    assert.equal(policy.ownerReply(kind, undefined, '　'), null)
  }
  for (const kind of ['answer', 'clarify', 'summary'] as const) {
    assert.equal(policy.ownerReply(kind, original, rendered), original)
    assert.equal(policy.ownerReply(kind, '', rendered), null)
  }
  assert.equal(policy.ownerReply('work', original, rendered), rendered)
  assert.equal(policy.ownerReply('work', '', rendered), null)
  assert.equal(policy.ownerReply('work', original, '　'), null)
  const choose = kernel.exports.delegation_owner_reply
  assert.ok(typeof choose === 'function')
  assert.equal(choose(99, 1, 1), 0)
  const fallback = '訂'.charCodeAt(0) + 1
  for (const witness of [0, ' '.charCodeAt(0) + 1, 0x3001, 0xfeff + 1, 0x10001]) {
    assert.equal(choose(1, witness, fallback), 0)
    assert.equal(choose(5, witness, fallback), 2)
    assert.equal(choose(6, witness, 0), 0)
  }
})

test('commit rechecks all current work, revisions, reviews, recipient IDs, and publication state', () => {
  const a = {
    workId: 'A',
    threadId: 'thread A',
    required: true,
    phase: 4,
    currentAttemptId: 'attempt A',
    reportedAttemptId: 'attempt A',
    requestedVersion: 2,
    appliedVersion: 2,
    artifactVersion: 2,
    review: { phase: 4, threadId: 'review A', version: 2 },
  }
  const b = { ...a, workId: 'B', threadId: 'thread B', review: undefined }
  const project = { projectId: 'project', required: true, deliveryPhase: 3, works: [a, b] }
  const inputs = { queue: [], classifying: 0, pendingTarget: false, scopeQuestion: false }
  const snapshot = { projects: [project], inputs, awaitingUser: false }
  const key = {
    requestId: 'request',
    threadId: 'origin',
    messageId: 'message',
    reportId: 'report',
    targets: 'project/work/review@2',
    version: 2,
  }
  const publication: Publication = {
    text: '最終報告',
    snapshot,
    expected: key,
    received: key,
    currentVersion: 2,
    published: false,
    kind: 'success',
    aggregatePhase: 3,
    deliveryPhase: 5,
  }
  assert.equal(policy.ready(snapshot), true)
  assert.deepEqual(policy.commitReport(publication), { aggregatePhase: 4, deliveryPhase: 6 })
  assert.equal(policy.canPublish(publication), true)
  for (const [kind, aggregatePhase] of [
    ['success', 3],
    ['failed', 6],
    ['cancelled', 8],
  ] as const) {
    for (const outstanding of [
      { ...inputs, queue: [{ state: 'unclassified' as const }] },
      { ...inputs, queue: [{ state: 'deferred' as const }] },
      { ...inputs, classifying: 1 },
      { ...inputs, classifying: 2 ** 32 },
      { ...inputs, pendingTarget: true },
      { ...inputs, scopeQuestion: true },
    ]) {
      const pending = { ...snapshot, inputs: outstanding }
      assert.equal(
        policy.commitReport({ ...publication, kind, aggregatePhase, snapshot: pending }),
        null,
        kind,
      )
      assert.equal(policy.ready(pending), false)
    }
    for (const text of ['', ' \n　']) {
      const blank = { ...publication, kind, aggregatePhase, text }
      assert.equal(policy.commitReport(blank), null, kind)
      assert.equal(policy.canPublish(blank), false, kind)
    }
  }
  assert.equal(policy.canPublish({ ...publication, deliveryPhase: 6 }), false)
  assert.equal(policy.canPublish({ ...publication, published: true }), false)
  assert.equal(policy.canPublish({ ...publication, currentVersion: 3 }), false)
  assert.equal(policy.canPublish({ ...publication, aggregatePhase: 1 }), false)
  for (const changed of Object.keys(key)) {
    const received = { ...key, [changed]: changed === 'version' ? 3 : 'different' }
    assert.equal(policy.canPublish({ ...publication, received }), false)
  }

  const noProjects = { ...snapshot, projects: [] }
  const blocked = [
    { ...snapshot, inputs: { ...inputs, classifying: 1 } },
    { ...snapshot, awaitingUser: true },
    noProjects,
    { ...snapshot, projects: [{ ...project, required: false }] },
    { ...snapshot, projects: [{ ...project, deliveryPhase: 2 }] },
    { ...snapshot, projects: [{ ...project, works: [{ ...a, review: { ...a.review, phase: 5 } }, b] }] },
    { ...snapshot, projects: [{ ...project, works: [{ ...a, review: { ...a.review, phase: 9 } }, b] }] },
    { ...snapshot, projects: [{ ...project, works: [{ ...a, review: { ...a.review, version: 1 } }, b] }] },
    {
      ...snapshot,
      projects: [{ ...project, works: [{ ...a, review: { ...a.review, threadId: a.threadId } }, b] }],
    },
    { ...snapshot, projects: [{ ...project, works: [{ ...a, artifactVersion: 3 }, b] }] },
    { ...snapshot, projects: [{ ...project, works: [a, { ...b, requestedVersion: 3 }] }] },
    { ...snapshot, projects: [{ ...project, works: [a, { ...b, phase: 3 }] }] },
    { ...snapshot, projects: [{ ...project, works: [a, { ...b, reportedAttemptId: 'superseded' }] }] },
    { ...snapshot, projects: [{ ...project, works: [a, { ...b, workId: a.workId }] }] },
    {
      ...snapshot,
      projects: [project, { ...project, projectId: 'required second project', works: [], deliveryPhase: 2 }],
    },
  ]
  for (const duringReply of blocked) {
    assert.equal(policy.ready(duringReply), false)
    assert.equal(policy.canPublish({ ...publication, snapshot: duringReply }), false)
  }
  assert.equal(
    policy.ready({
      ...snapshot,
      projects: [{ ...project, works: [a, { ...b, required: false, phase: 3 }] }],
    }),
    true,
  )
  assert.equal(
    policy.ready({
      ...snapshot,
      projects: [{ ...project, works: [], directReply: { version: 2, currentVersion: 2 } }],
    }),
    true,
  )
  assert.equal(
    policy.ready({
      ...snapshot,
      projects: [{ ...project, works: [], directReply: { version: 1, currentVersion: 2 } }],
    }),
    false,
  )
  assert.equal(
    policy.ready({
      ...snapshot,
      projects: [{ ...project, works: [{ ...b, phase: 3 }], directReply: { version: 2, currentVersion: 2 } }],
    }),
    false,
  )
  assert.deepEqual(
    policy.commitReport({ ...publication, snapshot: noProjects, kind: 'failed', aggregatePhase: 6 }),
    { aggregatePhase: 6, deliveryPhase: 6 },
  )
  assert.deepEqual(
    policy.commitReport({ ...publication, snapshot: noProjects, kind: 'cancelled', aggregatePhase: 8 }),
    { aggregatePhase: 8, deliveryPhase: 6 },
  )
  assert.equal(policy.canPublish({ ...publication, kind: 'cancelled', aggregatePhase: 7 }), false)
})

test('handling a published report neither marks it read nor applies an earlier hold deadline', () => {
  const report = { deliveryPhase: 6, reportId: 'report', read: false, handling: 'pending' as const }
  assert.equal(
    policy.respond({ ...report, deliveryPhase: 5 }, { kind: 'read', reportId: report.reportId }),
    null,
  )
  assert.equal(policy.respond(report, { kind: 'read', reportId: 'other' }), null)
  const handled = policy.respond(report, { kind: 'handle', reportId: report.reportId })!
  assert.equal(handled.handling, 'handled')
  assert.equal(handled.read, false)
  const read = policy.respond(handled, { kind: 'read', reportId: report.reportId })!
  assert.equal(read.handling, 'handled')
  assert.equal(read.read, true)
  const pending = policy.respond(read, { kind: 'reopen', reportId: report.reportId })!
  const held = policy.respond(pending, { kind: 'hold', holdId: 'old', reportId: report.reportId })!
  const resumed = policy.respond(held, { kind: 'resume', reportId: report.reportId })!
  assert.equal(policy.respond(resumed, { kind: 'hold', holdId: 'old', reportId: report.reportId }), null)
  const heldAgain = policy.respond(resumed, { kind: 'hold', holdId: 'current', reportId: report.reportId })!
  assert.equal(heldAgain.handling, 'held')
  assert.equal(
    policy.respond(heldAgain, { kind: 'expire', holdId: 'old', reportId: report.reportId }),
    heldAgain,
  )
  assert.equal(policy.respond(heldAgain, { kind: 'expire', holdId: 'current', reportId: 'other' }), null)
  const expired = policy.respond(heldAgain, { kind: 'expire', holdId: 'current', reportId: report.reportId })!
  assert.equal(expired.handling, 'pending')
  assert.equal(expired.read, true)
})

test('a reservation must match the delivered, runnable work and an operation belongs to the live Turn', () => {
  const slot: SlotState = { phase: 1, stopRequested: false, threadId: 'task', attemptId: 'run' }
  const run = {
    deliveryPhase: 3,
    workPhase: 1,
    instructionPhase: 2,
    slot,
    recoveryPhase: 0,
    cancelled: false,
    awaitingUser: false,
    unresolved: 0,
    threadId: 'task',
    attemptId: 'run',
  }
  assert.equal(policy.startWork(run), true)
  for (const change of [
    { deliveryPhase: 5 },
    { workPhase: 2 },
    { instructionPhase: 5 },
    { recoveryPhase: 8 },
    { cancelled: true },
    { awaitingUser: true },
    { unresolved: 1 },
    { unresolved: 2 ** 32 },
    { threadId: 'different' },
    { attemptId: 'stale' },
    { slot: { ...slot, stopRequested: true } },
    { slot: { ...slot, phase: 3 as const } },
  ]) {
    assert.equal(policy.startWork({ ...run, ...change }), false)
  }
  const live = {
    phase: 3,
    slot: { ...slot, phase: 2 as const },
    recoveryPhase: 0,
    turnPhase: 1,
    activeTurn: 7,
    turn: 7,
    inScope: true,
    bound: true,
  }
  const consumed = policy.useOperation(live)
  assert.equal(consumed, 4)
  assert.equal(policy.useOperation({ ...live, phase: consumed }), null)
  for (const change of [
    { phase: 2 },
    { turnPhase: 2 },
    { activeTurn: 8 },
    { turn: 0 },
    { turn: 2 ** 32 + 7 },
    { recoveryPhase: 1 },
    { inScope: false },
    { bound: false },
    { slot: { ...slot, phase: 3 as const, stopRequested: true } },
  ]) {
    assert.equal(policy.useOperation({ ...live, ...change }), null)
  }
})

test('the same version of a different memory owner or note cannot be used to save', () => {
  const commit = kernel.exports.memory_commit
  assert.equal(typeof commit, 'function')
  if (typeof commit !== 'function') throw new Error('Missing memory commit export')
  assert.equal(commit(1, 1, 2, 2, 4, 4, 1, 4), 21n)
  assert.equal(commit(1, 3, 2, 2, 4, 4, 1, 4), 0n)
  assert.equal(commit(1, 1, 2, 3, 4, 4, 1, 4), 0n)
  assert.equal(commit(1, 1, 2, 2, 4, 3, 1, 4), 1n)
})

test('all sixteen diagrams have an executable kernel, including the existing Turn machine', () => {
  const diagrams = readFileSync(new URL('../../docs/delegation/transitions.md', import.meta.url), 'utf8')
  const numbered = [...diagrams.matchAll(/<a id="sm(\d+)"><\/a>/g)].map((m) => Number(m[1]))
  assert.deepEqual(
    numbered,
    [...Object.keys(diagramEvents).map(Number), 6].sort((a, b) => a - b),
  )
  assert.equal(numbered.length, 16)
  const turn = diagrams.slice(diagrams.indexOf('<a id="sm06"')).split('```')[1]!
  const phases = [undefined, 'running', 'answered', 'completed', 'cancelled', 'failed'] as const
  const transitions = [...turn.matchAll(/s(\d+) --> s(\d+): (\w+)/g)]
  assert.equal(transitions.length, 11)
  for (const [, from, to, event] of transitions) {
    const phase = phases[Number(from)]
    const reply = { role: 'assistant' as const, text: '回答' }
    const current = phase ? { id: 1, phase, reply: phase === 'answered' ? reply : null } : undefined
    assert.ok(event && ['start', 'settle', 'reply', 'update', 'stop', 'fail'].includes(event))
    const id = event === 'start' && current ? 2 : 1
    assert.equal(
      kernel(
        current,
        id,
        event as import('../src/host/kernel.ts').TurnEvent,
        event === 'reply' ? reply.text : undefined,
      ),
      phases[Number(to)],
    )
  }
})

test('a coordinator cannot widen or redirect a confirmed stop', () => {
  const reviews = { stopScope: 'reviews' } as const
  const a = { ...reviews, workId: 'A' }
  assert.ok(policy.allowsStop(reviews, { scope: 'reviews' }))
  assert.ok(policy.allowsStop(a, { scope: 'reviews', workId: 'A' }))
  assert.ok(!policy.allowsStop(a, { scope: 'reviews' }))
  assert.ok(!policy.allowsStop(a, { scope: 'reviews', workId: 'B' }))
  assert.ok(!policy.allowsStop(a, { scope: 'work', workId: 'A' }))
  assert.ok(!policy.allowsStop(reviews, { scope: 'all' }))
  assert.ok(!policy.allowsStop({ stopScope: 'all' }, { scope: 'reviews' }))
  assert.ok(policy.allowsStop({ stopScope: 'all' }, { scope: 'all' }))
  assert.ok(!policy.allowsStop({}, { scope: 'all', workId: 'A' }))
  assert.ok(!policy.allowsStop({}, { scope: 'work' }))
  assert.ok(policy.allowsStop({}, { scope: 'work', workId: 'B' }))
})

test('questions apply only to the affected actor, through receipt and resolution', () => {
  const task = { project: 'PJ', workId: 'B' }
  const ask = { project: 'PJ', workId: 'A', phase: 1, planned: false }
  assert.equal(policy.awaitsDecision(task, ask), false)
  assert.equal(policy.awaitsDecision({ ...task, workId: 'A' }, ask), true)
  assert.equal(policy.awaitsDecision({ ...task, project: 'other', workId: 'A' }, ask), false)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: undefined, planned: true }), false)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: undefined }), true)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: 'B', phase: 2 }), true)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: 'B', phase: 3 }), false)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: 'B', phase: 4 }), false)
  assert.equal(policy.awaitsDecision(task, { ...ask, workId: 'B', phase: 255 }), true)
  assert.equal(policy.awaitsDecision({ project: 'PJ' }, ask), true)
})
