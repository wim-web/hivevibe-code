import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { summarize, type Scope, type Turn } from '../src/thread.ts'
import type { Steer } from '../src/host/harness.ts'
import { Delegation } from '../src/host/delegation.ts'
import type {
  Attempt,
  DelegationHost,
  Dispatch,
  Execution,
  Ledger,
  Source,
} from '../src/host/delegation-state.ts'
import { loadKernel } from '../src/host/kernel.ts'
import {
  parseProposal,
  type Action,
  type Proposal,
  type Purpose,
  type Review,
} from '../src/host/proposals.ts'

const control = loadKernel(resolve('dist/turn.wasm')).delegation
const project = '/Projects/HVC'
const assistant = 'personal'
const coordinator = 'latest'
const original = 'HVC の README に、PNG と JPEG の添付方法を書いて'
function target(review: Review = 'none', path = project) {
  return {
    project: path,
    goal: 'README 添付',
    conditions: 'PNG と JPEG',
    known: '既存ファイル',
    open: '',
    access: 'write' as const,
    review,
  }
}
function start(title = 'README', review: Review = 'none'): Action {
  return { kind: 'start', title, instruction: '指定した形式を説明する', access: 'write', review }
}
function done(text = '更新済み'): Proposal {
  return {
    hvc: 'work',
    status: 'complete',
    text,
    checked: 'PNG と JPEG の例を確認',
    unverified: '実機は未確認',
  }
}

function example(autoStart = true, steer?: Steer) {
  const threads = new Map<string, { scope: Scope; turns: Turn[] }>()
  const add = (id: string, scope: Scope) => {
    threads.set(id, { scope, turns: [] })
    return id
  }
  add(assistant, { role: 'assistant' })
  add('elsewhere', { role: 'assistant' })
  add('first', { role: 'coordinator', project })
  add(coordinator, { role: 'coordinator', project })
  let recent = coordinator
  const jobs: { job: Execution; hooks: Dispatch; stopped: boolean; settled: boolean }[] = []
  const cancelled: Attempt[] = []
  let state: Ledger = { requests: [], active: [] }
  let serial = 0
  let alive = false
  let stamp = 'version-1'
  const host: DelegationHost = {
    list: () =>
      [...threads].map(([id, { scope, turns }]) => ({
        ...summarize(id, turns[0]?.prompt.text ?? '', null, turns.at(-1)),
        scope,
      })),
    recent: (p) =>
      p === project
        ? recent
        : [...threads].find(([, t]) => t.scope.role === 'coordinator' && t.scope.project === p)?.[0],
    createTask: (project) => add('task' + threads.size, { role: 'task', project }),
    message: (source) => threads.get(source.threadId)!.turns[source.turnId - 1]!,
    launch(job, hooks) {
      const { threadId, turnId } = job.attempt
      if (!job.attempt.draftFor && !job.attempt.recheck) {
        const turns = threads.get(threadId)!.turns
        assert.equal(turnId, turns.length + 1)
        turns.push({
          id: turnId,
          phase: 'running',
          agent: { harness: 'pi', model: null },
          options: { permission: 'chat', files: job.files },
          prompt: { role: 'user', text: job.prompt },
          reply: null,
          error: null,
        })
      }
      jobs.push({ job, hooks, stopped: false, settled: false })
      hooks.admitted()
      if (autoStart) hooks.started(steer)
      return { ok: true }
    },
    abort(a) {
      jobs.find((x) => x.job.attempt.id === a.id)!.stopped = true
      cancelled.push(a)
    },
    save: (value) => {
      state = structuredClone(value)
    },
    changed: () => {},
    alive: () => alive,
    artifactStamp: () => stamp,
  }
  let workflow = new Delegation(host, control)
  function submit(text = original, threadId = assistant, files: Execution['files'] = []) {
    const { scope, turns } = threads.get(threadId)!
    const source: Source = { messageId: 'message' + ++serial, threadId, turnId: turns.length + 1 }
    assert.deepEqual(workflow.send(source, scope, text, undefined, undefined, files), { ok: true })
    return source
  }
  function running(purpose: Purpose, thread?: string) {
    const run = jobs.find(
      (j) =>
        !j.settled && j.job.attempt.purpose === purpose && (!thread || j.job.attempt.threadId === thread),
    )
    assert.ok(run, 'Missing ' + purpose + ' ' + (thread ?? '') + ' in ' + JSON.stringify(workflow.view()))
    return run
  }
  function finish(purpose: Purpose, proposal: Proposal, thread?: string) {
    const run = running(purpose, thread)
    run.settled = true
    const { threadId, turnId } = run.job.attempt
    if (!run.job.attempt.draftFor && !run.job.attempt.recheck)
      threads.get(threadId)!.turns[turnId - 1]!.phase = 'completed'
    run.hooks.onHarnessExit({ ok: true, proposal: parseProposal(purpose, JSON.stringify(proposal)) })
    return run
  }
  function assign(actions: Action[] = [start()], review: Review = 'none') {
    const source = submit()
    finish('assistant', { hvc: 'delegate', targets: [target(review)] })
    finish('plan', { hvc: 'plan', actions })
    return source
  }
  function reply(text = 'README を更新しました。実機は未確認です。') {
    finish('summary', { hvc: 'summary', text })
    finish('final', { hvc: 'answer', text })
  }
  return {
    get workflow() {
      return workflow
    },
    threads,
    jobs,
    cancelled,
    add,
    submit,
    assign,
    finish,
    running,
    reply,
    setAlive: (value: boolean) => {
      alive = value
    },
    changeArtifact: () => {
      stamp = 'version-2'
    },
    restart: () => {
      workflow.close()
      for (const j of jobs) j.settled = true
      workflow = new Delegation(host, control, structuredClone(state))
    },
    latest: (value: string) => {
      recent = value
    },
    state: () => state,
    request: () => workflow.view().requests[0]!,
  }
}

test('one request reaches the last consultation, an actual task and only its original message', () => {
  const s = example()
  const source = s.submit()
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  const plan = s.running('plan').job
  assert.equal(plan.attempt.threadId, coordinator)
  assert.equal(plan.prompt, original)
  s.latest('first')
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  const work = s.running('work').job
  assert.equal(work.attempt.requestId, plan.attempt.requestId)
  assert.equal(work.readOnly, false)
  assert.ok(JSON.stringify(work.context).includes(original))
  assert.deepEqual(
    s.request().tasks.map((t) => t.threadId),
    [coordinator, work.attempt.threadId],
  )
  s.submit('明日の話', 'elsewhere')
  s.finish('assistant', { hvc: 'answer', text: '明日の相談です。' })
  s.submit('別件です')
  s.finish('assistant', { hvc: 'answer', text: '回答です。' })
  const task = s.finish('work', done())
  assert.equal(s.running('summary').job.attempt.threadId, coordinator)
  assert.equal(s.request().reports.length, 0)
  s.reply()
  task.hooks.onHarnessExit({ ok: true, proposal: done('遅い二重通知') })
  const r = s.request()
  assert.deepEqual(r.origin, { threadId: assistant, turnId: source.turnId })
  assert.deepEqual(
    r.reports.map((x) => [x.kind, x.text]),
    [['completed', 'README を更新しました。実機は未確認です。']],
  )
  assert.equal(r.active, false)
  assert.equal(s.jobs.length, 7)
})

test('direct answers create no work, clarification resumes with the exact first message and an explicit project', () => {
  const s = example()
  s.submit('READMEを直すべき？')
  s.finish('assistant', { hvc: 'answer', text: '相談' })
  assert.equal(s.workflow.view().requests.length, 0)
  s.submit('READMEを直して')
  s.finish('assistant', { hvc: 'clarify', text: 'どのPJですか？' })
  const requestId = s.request().id
  s.submit('HVC')
  s.finish('assistant', { hvc: 'delegate', requestId, targets: [{ ...target(), coordinator: 'first' }] })
  assert.equal(s.running('plan').job.attempt.threadId, 'first')
  assert.equal(s.running('plan').job.prompt, 'READMEを直して')
  s.finish('plan', { hvc: 'answer', text: 'このPJの回答' })
  s.finish('final', { hvc: 'answer', text: '解決しました' })
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('a correction during the final draft invalidates it and only changes one of two required tasks', () => {
  const s = example()
  s.assign([start('添付'), start('起動')])
  const [a, b] = s.request().tasks.filter((t) => t.role === 'work')
  assert.ok(a && b)
  const work = s.running('work', a.threadId).job.attempt
  s.finish('work', done('添付の説明'), a.threadId)
  assert.equal(s.jobs.filter((x) => x.job.attempt.purpose === 'summary').length, 0)
  s.finish('work', done('起動の説明'), b.threadId)
  s.finish('summary', { hvc: 'summary', text: '古い要約' })
  s.submit('添付はPNGだけにして')
  s.finish('final', { hvc: 'answer', text: '古い成功' })
  assert.equal(s.request().reports.length, 0)
  s.latest('first')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: 'PNGのみに訂正',
  })
  assert.equal(s.running('assess').job.attempt.threadId, coordinator)
  const assessment = s.running('assess').job
  let revoked = false
  s.workflow.operations.watchNative(
    assessment.attempt,
    assessment.readOnly,
    () => true,
    () => {
      revoked = true
    },
  )
  assert.equal(revoked, false, 'the coordinator can inspect the correction before revising the task')
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: work.workId!, instruction: 'PNGだけに修正' }],
  })
  assert.equal(s.running('work').job.attempt.threadId, a.threadId)
  assert.equal(s.running('work').job.attempt.version, 2)
  s.finish('work', done('PNGのみ'))
  s.reply('PNGだけにしました')
  assert.deepEqual(
    s.request().reports.map((x) => x.text),
    ['PNGだけにしました'],
  )
  assert.equal(s.jobs.filter((x) => x.job.attempt.threadId === b.threadId).length, 1)
})

test('an instruction queued while the worker is busy cannot be acknowledged by the preceding Turn', () => {
  const s = example()
  s.assign()
  const work = s.running('work').job.attempt
  s.submit('英語も加えて')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: '英語追加' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: work.workId!, instruction: '英語も' }],
  })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  const old = s.finish('work', done())
  const revised = s.running('work').job.attempt
  assert.notEqual(revised.id, work.id)
  assert.equal(revised.threadId, work.threadId)
  old.hooks.onHarnessExit({ ok: true, proposal: done('旧版の遅い報告') })
  assert.equal(s.request().reports.length, 0)
  s.finish('work', done('英語も追加'))
  s.reply('英語も追加しました')
  assert.equal(s.request().reports.length, 1)
})

test('independent review returns missing JPEG to the author, then checks the revised artifact again', () => {
  const s = example()
  s.assign([start()], 'required')
  const author = s.finish('work', done('PNGだけ記載')).job.attempt
  const review = s.running('review').job
  assert.equal(review.readOnly, true)
  assert.notEqual(review.attempt.threadId, author.threadId)
  s.finish('review', {
    ...done(),
    hvc: 'work',
    status: 'findings',
    text: 'JPEGがない',
    checked: 'README確認',
    unverified: '',
  })
  assert.equal(s.request().reports.length, 0)
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: author.workId!, instruction: 'JPEGを追加' }],
  })
  assert.equal(s.running('work').job.attempt.threadId, author.threadId)
  s.finish('work', done('修正版'))
  assert.equal(s.running('review').job.attempt.threadId, review.attempt.threadId)
  assert.equal(s.running('review').job.attempt.version, 2)
  s.finish('review', done('両方確認'))
  s.reply()
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

test('a review-only request produces findings without launching an editor', () => {
  const s = example()
  s.assign([start('レビュー')], 'only')
  assert.equal(s.running('review').job.readOnly, true)
  s.finish('review', { hvc: 'work', status: 'findings', text: 'JPEGがない', checked: '本文', unverified: '' })
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'work'),
    false,
  )
  s.reply('JPEGがありません。')
  assert.equal(s.request().reports[0]?.text, 'JPEGがありません。')
})

test('the coordinator asks for facts, then holds only the affected job until the owner answers', () => {
  const s = example()
  s.assign([start('添付'), start('起動')])
  const a = s.finish('work', {
    hvc: 'work',
    status: 'question',
    text: '方針と衝突',
    checked: '',
    unverified: '規約',
  }).job.attempt
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'inquire', workId: a.workId!, instruction: '規約の適用範囲を調査' }],
  })
  assert.equal(s.running('work', a.threadId).job.readOnly, true)
  s.finish('work', done('PNGのみという公開方針'), a.threadId)
  s.finish('assess', {
    hvc: 'plan',
    actions: [
      {
        kind: 'ask',
        workId: a.workId!,
        situation: '方針が衝突',
        choices: [
          { option: '例外', impact: 'JPEGも含む' },
          { option: 'PNGのみ', impact: 'JPEGは省略' },
        ],
        recommendation: '例外',
        reason: 'ほかの資料への影響を防ぐ',
      },
    ],
  })
  const q = s.request().reports[0]!
  assert.equal(q.kind, 'question')
  assert.match(q.text, /JPEGは省略/)
  s.finish('work', done('起動は完了'))
  assert.equal(s.request().reports.length, 1)
  s.submit('今回だけ例外で')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'answer',
    requestId: s.request().id,
    questionId: q.id,
    context: '例外',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: a.workId!, instruction: 'JPEGも含める' }],
  })
  s.finish('work', done('例外を反映'))
  s.reply()
  assert.deepEqual(
    s.request().reports.map((p) => [p.kind, p.response]),
    [
      ['question', 'handled'],
      ['completed', 'open'],
    ],
  )
})

test('an approval requires the exact executing Thread, remains separate from answers and is single use', async () => {
  const s = example()
  s.assign()
  const a = s.running('work').job.attempt
  const allow = s.workflow.operations.authorize(
    a,
    'ask',
    false,
    'edit',
    project,
    '{"path":"README"}',
    () => true,
  )
  const approval = s.workflow.view().approvals[0]!
  assert.equal(s.request().reports[0]?.target, a.threadId)
  const command = { kind: 'approve' as const, id: approval.id, threadId: a.threadId, allow: true }
  assert.equal(s.workflow.command({ ...command, threadId: assistant }).ok, false)
  s.submit('進捗は？')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'status',
    requestId: s.request().id,
    context: '許可待ちです',
  })
  assert.equal(s.workflow.view().approvals.length, 1)
  assert.equal(s.workflow.command(command).ok, true)
  assert.equal(s.workflow.command(command).ok, false)
  assert.equal(await allow, true)
  assert.equal(
    await s.workflow.operations.authorize(a, 'full', true, 'bash', project, 'pwd', () => true),
    false,
  )
  let current = true
  const revoked = s.workflow.operations.authorize(a, 'ask', false, 'read', project, 'read', () => current)
  current = false
  s.workflow.permissionsChanged()
  assert.equal(await revoked, false)
  assert.equal(s.request().reports.length, 0)
})

test('a confined inspection command follows the permission selected for read-only work', async () => {
  const s = example()
  s.submit('READMEのテスト手順を確認して')
  s.finish('assistant', { hvc: 'delegate', targets: [{ ...target(), access: 'read' }] })
  s.finish('plan', { hvc: 'plan', actions: [start('README')] })
  const { attempt, readOnly } = s.running('work').job
  assert.equal(readOnly, true)
  const command = '{"command":"npm test"}'
  const authorize = (permission: 'ask' | 'edit' | 'auto' | 'full' | 'chat', confined: boolean = readOnly) =>
    s.workflow.operations.authorize(attempt, permission, confined, 'inspect', project, command, () => true)
  assert.equal(await authorize('full'), true)
  assert.equal(await authorize('full', false), false)
  assert.equal(await authorize('chat'), false)
  assert.equal(
    await s.workflow.operations.authorize(
      attempt,
      'chat',
      true,
      'app access',
      project,
      command,
      () => true,
      'native',
    ),
    false,
  )
  const native = s.workflow.operations.authorize(
    attempt,
    'full',
    true,
    'app access',
    project,
    command,
    () => true,
    'native',
  )
  const app = s.workflow.view().approvals[0]!
  assert.equal(app.tool, 'app access')
  assert.ok(s.workflow.command({ kind: 'approve', id: app.id, threadId: attempt.threadId, allow: false }).ok)
  assert.equal(await native, false)
  for (const permission of ['ask', 'edit'] as const) {
    const waiting = authorize(permission)
    const approval = s.workflow.view().approvals[0]!
    assert.equal(approval.tool, 'inspect')
    assert.ok(
      s.workflow.command({ kind: 'approve', id: approval.id, threadId: attempt.threadId, allow: true }).ok,
    )
    assert.equal(await waiting, true)
  }
  const pending = authorize('auto')
  assert.equal(s.workflow.view().approvals.length, 1)
  s.submit('対象を変更')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'correct',
    context: '対象を変更',
  })
  assert.equal(await pending, false)
  assert.deepEqual(s.workflow.view().approvals, [])
})

test('cancelling the user request waits for termination and never starts the reserved review', () => {
  const s = example()
  s.assign([start()], 'required')
  const task = s.running('work')
  s.submit('止めて')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'cancel',
    context: 'README更新を中止',
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] })
  assert.equal(s.cancelled.length, 1)
  assert.equal(task.stopped, true)
  assert.equal(s.request().active, true)
  task.hooks.onHarnessExit({ ok: false, error: '停止', stopped: true })
  assert.equal(s.request().reports[0]?.kind, 'cancelled')
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'review'),
    false,
  )
  task.hooks.onHarnessExit({ ok: true, proposal: done() })
  assert.equal(s.request().reports.length, 1)
})

test('retry after a diagnosed failure uses a new attempt, then reports may be read and handled independently', () => {
  const s = example()
  s.assign()
  const job = s.running('work')
  job.settled = true
  job.hooks.onHarnessExit({ ok: false, error: '一時的な失敗', stopped: false })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  s.finish('assess', {
    hvc: 'plan',
    actions: [
      { kind: 'retry', workId: job.job.attempt.workId!, instruction: '失敗箇所とファイルを照合して再開' },
    ],
  })
  const retry = s.running('work').job.attempt
  assert.equal(retry.threadId, job.job.attempt.threadId)
  assert.notEqual(retry.id, job.job.attempt.id)
  s.finish('work', done())
  s.reply()
  const id = s.request().reports[0]!.id
  assert.equal(s.workflow.command({ kind: 'handled', id }).ok, true)
  assert.equal(s.request().reports[0]?.read, false)
  assert.equal(s.workflow.command({ kind: 'read', id }).ok, true)
  assert.equal(s.request().reports[0]?.response, 'handled')
  assert.equal(s.workflow.command({ kind: 'reopen', id }).ok, true)
  assert.equal(s.workflow.command({ kind: 'later', id }).ok, true)
  assert.equal(s.request().reports[0]?.response, 'later')
})

test('restart never repeats a process. Recovery waits for an observed exit and a Coordinator decision', () => {
  const s = example()
  s.assign()
  const old = s.running('work')
  old.hooks.spawned(9123)
  s.setAlive(true)
  s.restart()
  assert.equal(s.jobs.length, 3)
  const request = s.request()
  assert.equal(request.reports.at(-1)?.kind, 'unknown')
  assert.equal(s.workflow.command({ kind: 'resume', id: request.id }).ok, false)
  s.setAlive(false)
  assert.equal(s.workflow.command({ kind: 'resume', id: request.id }).ok, true)
  s.finish('assess', {
    hvc: 'plan',
    actions: [
      { kind: 'retry', workId: old.job.attempt.workId!, instruction: '実際の差分を見て未完了分だけ実行' },
    ],
  })
  const resumed = s.running('work')
  assert.notEqual(old.job.attempt.id, resumed.job.attempt.id)
  assert.equal(old.job.attempt.threadId, resumed.job.attempt.threadId)
  s.finish('work', done())
  s.reply()
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
  s.restart()
  assert.equal(s.jobs.length, 7)
  assert.equal(s.request().reports.filter((x) => x.kind === 'completed').length, 1)
})

test('a stop during reconciliation survives restart and cannot turn into a retry', () => {
  const s = example()
  s.assign()
  const old = s.running('work')
  old.hooks.spawned(9123)
  s.setAlive(true)
  s.restart()
  assert.equal(s.workflow.command({ kind: 'stop', id: s.request().id }).ok, true)
  s.restart()
  assert.equal(s.workflow.command({ kind: 'resume', id: s.request().id }).ok, false)
  s.setAlive(false)
  s.restart()
  assert.equal(s.jobs.length, 3)
  assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
})

test('a correction after publication preserves the report and reuses the pinned consultation and author', () => {
  const s = example()
  s.assign()
  const original = s.finish('work', done())
  s.reply('最初の報告')
  const requestId = s.request().id
  s.latest('first')
  s.submit('JPEGだけに訂正して')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId, context: 'JPEGだけ' })
  assert.equal(s.running('plan').job.attempt.threadId, coordinator)
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  assert.equal(s.running('work').job.attempt.threadId, original.job.attempt.threadId)
  s.finish('work', done('JPEGだけ'))
  s.reply('変更しました')
  const requests = s.workflow.view().requests
  assert.deepEqual(
    requests.map((x) => [x.origin.turnId, x.reports.map((p) => p.text)]),
    [
      [1, ['最初の報告']],
      [2, ['変更しました']],
    ],
  )
})

test('review-only cancellation keeps the author working and never reports a passed review', () => {
  const s = example()
  s.assign([start()], 'required')
  s.submit('レビューだけ止めて')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'cancel',
    requestId: s.request().id,
    context: 'レビューだけ中止',
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'reviews' }] })
  assert.equal(s.cancelled.length, 0)
  s.finish('work', done())
  s.reply('作成完了、レビューは未実施')
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'review'),
    false,
  )
  assert.equal(s.request().reports.at(-1)?.kind, 'partial')
  assert.equal(s.state().requests[0]?.phase, 6)
})

test('coordinator direct entry returns in place and dependencies run only after the prerequisite is checked', () => {
  const s = example()
  s.submit(original, coordinator)
  s.finish('coordinator', {
    hvc: 'plan',
    actions: [
      start('説明'),
      {
        kind: 'start',
        title: '公開前確認',
        instruction: '実装と照合',
        access: 'read',
        review: 'none',
        dependsOn: ['説明'],
      },
    ],
  })
  assert.equal(s.jobs.length, 2)
  s.finish('work', done())
  assert.equal(s.running('work').job.readOnly, true)
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: '直接回答' })
  assert.equal(s.request().origin.threadId, coordinator)
  assert.equal(s.request().reports[0]?.text, '直接回答')
  assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'final'))
})

test('the project boundary rejects a foreign thread and starts no work on an invalid multi-action plan', () => {
  const s = example()
  s.add('foreign', { role: 'task', project: '/other' })
  s.assign([
    start('one'),
    {
      kind: 'start',
      title: 'two',
      instruction: '範囲外',
      access: 'write',
      review: 'none',
      threadId: 'foreign',
    },
  ])
  assert.equal(s.jobs.length, 2)
  assert.equal(s.request().reports[0]?.kind, 'unknown')
})

test('a reviewer suggestion can be optional, but the coordinator must decide first', () => {
  const s = example()
  s.assign([start()], 'required')
  const author = s.finish('work', done())
  s.finish('review', {
    hvc: 'work',
    status: 'findings',
    checked: '実装例',
    text: 'GIFも追加できます',
    unverified: '',
  })
  assert.equal(s.request().reports.length, 0)
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'optional', workId: author.job.attempt.workId!, instruction: 'GIFは別件' }],
  })
  s.reply()
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

test('a direct task addition queues on its author and invalidates the old result regardless of the open conversation', () => {
  const s = example()
  s.assign()
  const a = s.running('work').job.attempt
  const other = s.submit('これも確認', a.threadId)
  assert.equal(s.request().tasks.find((t) => t.threadId === a.threadId)?.queued, 1)
  assert.equal(s.jobs.length, 3)
  assert.equal(s.workflow.send(other, { role: 'task', project }, 'これも確認').ok, true)
  assert.equal(s.request().tasks.find((t) => t.threadId === a.threadId)?.queued, 1)
  s.submit('2つ目', a.threadId)
  s.finish('work', done('古い結果'))
  assert.equal(s.running('work').job.prompt, 'これも確認')
  s.finish('work', done('1つ目'))
  assert.equal(s.running('work').job.prompt, '2つ目')
  assert.equal(s.request().reports.length, 0)
  s.finish('work', done('両方反映'))
  s.reply('両方反映しました')
  assert.equal(s.request().reports[0]?.kind, 'completed')
  assert.equal(s.request().tasks.find((t) => t.threadId === a.threadId)?.queued, 0)
})

test('a read-only correction revokes old approvals and prevents an automated edit before reassessment', async () => {
  const s = example()
  s.assign()
  const author = s.running('work').job.attempt
  const pending = s.workflow.operations.authorize(author, 'ask', false, 'edit', project, 'README', () => true)
  const approval = s.workflow.view().approvals[0]!
  s.submit('編集を止めて。調査だけにして')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '調査だけ',
    access: 'read',
  })
  assert.equal(s.workflow.view().approvals.length, 0)
  assert.equal(await pending, false)
  assert.equal(
    await s.workflow.operations.authorize(author, 'full', false, 'edit', project, 'README', () => true),
    false,
  )
  assert.equal(
    s.workflow.command({ kind: 'approve', id: approval.id, threadId: author.threadId, allow: true }).ok,
    false,
  )
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: author.workId!, instruction: '調査に変更' }],
  })
  s.finish('work', done('前の版'))
  assert.equal(s.running('work').job.readOnly, true)
})

test('a mandatory review cannot be bypassed by a direct reply or missing review flag on a correction', () => {
  const first = example()
  first.submit()
  first.finish('assistant', { hvc: 'delegate', targets: [target('required')] })
  first.finish('plan', { hvc: 'answer', text: '完了しました' })
  assert.ok(!first.jobs.some((j) => j.job.attempt.purpose === 'final'))
  assert.ok(!first.request().reports.some((p) => p.kind === 'completed'))

  const s = example()
  s.assign()
  const author = s.finish('work', done()).job.attempt
  s.finish('summary', { hvc: 'summary', text: '旧版' })
  s.submit('もう一度直して、別のスレッドでも確認して')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '独立レビュー',
    review: 'required',
  })
  s.finish('final', { hvc: 'answer', text: '古い報告' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: author.workId!, instruction: '修正する' }],
  })
  s.finish('work', done('修正後'))
  assert.ok(s.running('review').job.readOnly)
  assert.equal(s.request().reports.length, 0)
  s.finish('review', done())
  s.reply()
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

test('a direct addition to the idle reviewer reopens only the review and fences the draft', () => {
  const s = example()
  s.assign([start()], 'required')
  s.finish('work', done())
  const reviewer = s.finish('review', done()).job.attempt
  s.finish('summary', { hvc: 'summary', text: '古い要約' })
  s.submit('実際の操作との一致も確認して', reviewer.threadId)
  s.finish('final', { hvc: 'answer', text: '古い成功' })
  assert.equal(s.request().reports.length, 0)
  const again = s.running('review').job
  assert.equal(again.readOnly, true)
  assert.equal(again.prompt, '実際の操作との一致も確認して')
  s.finish('review', done('確認し直しました'))
  s.reply('再確認しました')
  assert.equal(s.request().reports[0]?.text, '再確認しました')
  assert.equal(s.jobs.filter((x) => x.job.attempt.purpose === 'work').length, 1)
})

test('two independent owner questions remain answerable in either order', () => {
  const s = example()
  const ask = (situation: string): Action => ({
    kind: 'ask',
    situation,
    choices: [
      { option: 'A', impact: '先に進める' },
      { option: 'B', impact: '保留する' },
    ],
    recommendation: 'A',
    reason: '条件を満たす',
  })
  s.assign([ask('画像'), ask('起動')])
  const [images, boot] = s.request().reports
  for (const q of [boot!, images!]) {
    s.submit(q.text + 'はAで')
    s.finish('assistant', {
      hvc: 'change',
      intent: 'answer',
      requestId: s.request().id,
      questionId: q.id,
      context: 'Aを選択',
    })
    s.finish('assess', { hvc: 'plan', actions: [start(q === boot ? '起動' : '画像')] })
    s.finish('work', done())
  }
  s.reply()
  assert.deepEqual(
    s.request().reports.map((r) => r.response),
    ['handled', 'handled', 'open'],
  )
})

test('owner cancellation before a failure draft commits is valid and cannot publish that stale draft', () => {
  const s = example()
  s.assign()
  const failed = s.finish('work', {
    hvc: 'work',
    status: 'failed',
    text: '書き込み不可',
    checked: '',
    unverified: '本文',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'abandon', workId: failed.job.attempt.workId!, instruction: '保存できません' }],
  })
  s.finish('summary', { hvc: 'summary', text: '失敗の要約' })
  assert.equal(s.workflow.command({ kind: 'stop', id: s.request().id }).ok, true)
  s.finish('final', { hvc: 'answer', text: '失敗の下書き' })
  assert.deepEqual(
    s.request().reports.map((p) => p.kind),
    ['cancelled'],
  )
})

test('the owner can correct a condition before an undelivered failure is finalized', () => {
  const s = example()
  s.assign()
  const author = s.finish('work', {
    hvc: 'work',
    status: 'failed',
    text: '書き込み不可',
    checked: '',
    unverified: '本文',
  }).job.attempt
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'abandon', workId: author.workId!, instruction: '保存先が使えません' }],
  })
  s.finish('summary', { hvc: 'summary', text: '旧版の失敗' })
  s.submit('保存先を変えて')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '別の保存先に変更',
  })
  s.finish('final', { hvc: 'answer', text: '前の失敗' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: author.workId!, instruction: '保存先を変更' }],
  })
  s.finish('work', done())
  s.reply()
  assert.deepEqual(
    s.request().reports.map((p) => p.kind),
    ['completed'],
  )
})

test('a direct Coordinator reply that predates a correction cannot supply the summary for corrected work', () => {
  const s = example()
  s.submit()
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  s.submit('PNGだけ')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: 'PNGだけ' })
  s.finish('plan', { hvc: 'answer', text: '古い直接回答' })
  s.finish('assess', { hvc: 'plan', actions: [start()] })
  s.finish('work', done('PNGだけ反映'))
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'final').length, 0)
  s.finish('summary', { hvc: 'summary', text: '新しい要約' })
  assert.ok(!JSON.stringify(s.running('final').job.context).includes('古い直接回答'))
  s.finish('final', { hvc: 'answer', text: '新しい回答' })
  assert.equal(s.request().reports.at(-1)?.text, '新しい回答')
})

test('recovery of an interrupted project selection keeps the original question and request', () => {
  const s = example()
  const source = s.submit('README を更新して')
  s.finish('assistant', { hvc: 'clarify', scope: 'project', text: 'どのプロジェクトですか？' })
  const id = s.request().id
  s.submit('HVC です')
  s.restart()
  assert.equal(s.request().stopping, false)
  assert.equal(s.workflow.command({ kind: 'resume', id }).ok, true)
  assert.equal(s.running('assistant').job.prompt, 'HVC です')
  s.finish('assistant', { hvc: 'delegate', requestId: id, targets: [target()] })
  assert.equal(s.running('plan').job.prompt, 'README を更新して')
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  s.finish('work', done())
  s.reply()
  assert.equal(s.workflow.view().requests.length, 1)
  assert.equal(s.request().origin.turnId, source.turnId)
  assert.equal(s.request().reports.filter((p) => p.kind === 'completed').length, 1)
})

for (const during of ['restart', 'failure', 'rejected destination'] as const)
  test('pending correction survives ' + during + ' and must be classified before resume', () => {
    const s = example()
    s.assign()
    const w = s.finish('work', done('古い結果')).job.attempt
    s.finish('summary', { hvc: 'summary', text: '古い要約' })
    const message = s.submit('PNGのみ')
    if (during === 'restart') s.restart()
    else if (during === 'rejected destination') {
      s.finish('assistant', {
        hvc: 'change',
        intent: 'correct',
        requestId: s.request().id,
        projects: ['/not-an-original-target'],
        context: 'PNGのみ',
      })
      s.finish('final', { hvc: 'answer', text: '古い報告' })
    } else {
      const routing = s.running('assistant')
      routing.settled = true
      routing.hooks.onHarnessExit({ ok: false, error: '切断', stopped: false })
      s.finish('final', { hvc: 'answer', text: '古い報告' })
    }
    assert.equal(s.workflow.command({ kind: 'resume', id: s.request().id }).ok, true)
    const recheck = s.running('assistant').job
    assert.equal(recheck.prompt, 'PNGのみ')
    assert.equal(recheck.attempt.turnId, message.turnId)
    assert.equal(recheck.readOnly, true)
    assert.equal(s.jobs.filter((j) => !j.settled && j.job.attempt.purpose === 'final').length, 0)
    s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: 'PNGのみ' })
    s.finish('assess', {
      hvc: 'plan',
      actions: [{ kind: 'revise', workId: w.workId!, instruction: 'PNGだけ' }],
    })
    s.finish('work', done('訂正済み'))
    s.reply('PNGだけに修正しました')
    assert.deepEqual(
      s
        .request()
        .reports.filter((p) => p.kind === 'completed')
        .map((p) => p.text),
      ['PNGだけに修正しました'],
    )
  })

test('a direct owner correction can lift a single assigned task restriction through the Coordinator', async () => {
  const s = example()
  s.submit('まず調査のみ。READMEはまだ編集しないで')
  s.finish('assistant', { hvc: 'delegate', targets: [{ ...target(), access: 'read' }] })
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  const task = s.running('work').job.attempt
  const instruction = '読み取り制限を解除。READMEを編集して'
  s.submit(instruction, task.threadId)
  s.finish('work', done())
  assert.equal(s.running('work').job.readOnly, true)
  s.finish('work', {
    hvc: 'work',
    status: 'question',
    text: '直接の追記で編集依頼に変更',
    checked: '原文を確認',
    unverified: '編集前',
  })
  const assess = s.running('assess').job
  assert.ok(JSON.stringify(assess.context).includes(instruction))
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: task.workId!, instruction, access: 'write' }],
  })
  const next = s.running('work').job
  assert.equal(next.attempt.threadId, task.threadId)
  assert.equal(next.readOnly, false)
  assert.equal(
    await s.workflow.operations.authorize(next.attempt, 'full', false, 'edit', project, '{}', () => true),
    true,
  )
})

test('an artifact changed after review cannot pass on the old version during the final draft', () => {
  const s = example()
  s.assign([start()], 'required')
  s.running('work').job.attempt.outputPaths = ['/Projects/HVC/README.md']
  s.finish('work', done())
  const first = s.finish('review', done()).job.attempt
  s.finish('summary', { hvc: 'summary', text: '旧版の要約' })
  s.changeArtifact()
  s.finish('final', { hvc: 'answer', text: '旧版' })
  assert.equal(s.request().reports.length, 0)
  assert.equal(s.running('work').job.readOnly, true)
  s.finish('work', done('再照合済み'))
  const second = s.running('review').job.attempt
  assert.equal(second.threadId, first.threadId)
  assert.notEqual(second.artifactVersion, first.artifactVersion)
  s.finish('review', done('最新版を確認'))
  s.reply('新版の報告')
  assert.deepEqual(
    s.request().reports.map((r) => r.text),
    ['新版の報告'],
  )
})

const secondProject = '/second/HVC'
const sharedFiles = [
  { name: 'a.txt', type: 'text', data: 'private-A-file' },
  { name: 'b.txt', type: 'text', data: 'private-B-file' },
] satisfies Execution['files']
const firstExcerpt = 'A のみ。alpha を調べる。編集は禁止。'
const secondExcerpt = 'B のみ。beta を更新する。公開は禁止。'
const jointRequest = [firstExcerpt, secondExcerpt].join('\n')
const scopedTargets = [
  { ...target(), sources: [{ excerpts: [firstExcerpt], attachments: [0] }] },
  {
    ...target('none', secondProject),
    sources: [{ excerpts: [secondExcerpt], attachments: [1] }],
    access: 'read' as const,
  },
]
function twoProjects() {
  const s = example()
  s.add('other-project', { role: 'coordinator', project: secondProject })
  s.submit(jointRequest, assistant, sharedFiles)
  return s
}

test('unspecified or unverified multi-project scope asks at the origin and resolves on the same request', () => {
  for (const targets of [
    [target(), target('none', secondProject)],
    scopedTargets.map((t) => ({ ...t, sources: [] })),
    scopedTargets.map((t) => ({ ...t, sources: [{ excerpts: [], attachments: [0] }] })),
    scopedTargets.map((t) => ({ ...t, sources: [{ excerpts: [jointRequest], attachments: [] }] })),
    [scopedTargets[0]!, { ...target('none', secondProject), sources: [{ excerpts: [secondExcerpt] }] }],
    [
      scopedTargets[0]!,
      {
        ...target('none', secondProject),
        sources: [{ excerpts: ['beta secretly changed'], attachments: [] }],
      },
    ],
  ]) {
    const s = twoProjects()
    s.finish('assistant', { hvc: 'delegate', targets })
    assert.equal(s.jobs.filter(({ job }) => job.attempt.purpose === 'plan').length, 0)
    assert.equal(s.request().reports.at(-1)?.kind, 'question')
    const id = s.request().id
    s.submit('指定の通りに。回答には非公開の付記も含みます。', assistant, [sharedFiles[1]!])
    s.finish('assistant', { hvc: 'delegate', requestId: id, targets: scopedTargets })
    assert.equal(s.workflow.view().requests.length, 1)
    for (const [threadId, own, other, file] of [
      [coordinator, firstExcerpt, secondExcerpt, 'a.txt'],
      ['other-project', secondExcerpt, firstExcerpt, 'b.txt'],
    ]) {
      const job = s.running('plan', threadId!).job
      assert.equal(job.attempt.requestId, id)
      assert.equal(job.prompt, own)
      assert.deepEqual(
        job.files.map((f) => f.name),
        [file],
      )
      assert.ok(!JSON.stringify(job).includes(other!))
      assert.ok(!JSON.stringify(job).includes('非公開の付記'))
    }
  }
})

test('two same-named projects get only their originals and attachments through work, status and aggregation', () => {
  const s = twoProjects()
  const other = secondProject
  assert.deepEqual(
    (s.running('assistant').job.context as { attachments: unknown[] }).attachments,
    sharedFiles.map(({ name, type }, index) => ({ index, name, type })),
  )
  s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
  const a = s.running('plan', coordinator),
    b = s.running('plan', 'other-project')
  assert.equal(a.job.attempt.requestId, b.job.attempt.requestId)
  assert.equal(a.job.prompt, firstExcerpt)
  assert.equal(b.job.prompt, secondExcerpt)
  assert.deepEqual(
    a.job.files.map((f) => f.name),
    ['a.txt'],
  )
  assert.deepEqual(
    b.job.files.map((f) => f.name),
    ['b.txt'],
  )
  s.finish('plan', { hvc: 'plan', actions: [start('先のPJ')] }, coordinator)
  s.finish('plan', { hvc: 'plan', actions: [start('次のPJ')] }, 'other-project')
  const jobs = s.jobs.filter((x) => x.job.attempt.purpose === 'work')
  assert.deepEqual(
    jobs.map((x) => x.job.files.map((f) => f.name)),
    [['a.txt'], ['b.txt']],
  )
  assert.equal(jobs[1]?.job.readOnly, true)
  assert.ok(!JSON.stringify(jobs[0]!.job).includes(secondExcerpt))
  assert.ok(!JSON.stringify(jobs[1]!.job).includes(firstExcerpt))
  s.submit('進捗は？', 'other-project')
  const status = s.running('coordinator').job
  assert.ok(JSON.stringify(status.context).includes(secondExcerpt))
  assert.ok(!JSON.stringify(status.context).includes(firstExcerpt))
  s.finish('coordinator', { hvc: 'change', intent: 'status', requestId: s.request().id, context: '作業中' })
  s.finish('work', done('B'), jobs[1]!.job.attempt.threadId)
  s.finish('summary', { hvc: 'summary', text: 'B' }, 'other-project')
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'final'),
    false,
  )
  s.finish('work', done('A'))
  s.finish('summary', { hvc: 'summary', text: 'A' }, coordinator)
  const context = JSON.stringify(s.running('final').job.context)
  assert.ok(context.includes(project) && context.includes(other))
  s.finish('final', { hvc: 'answer', text: '両方を確認しました。' })
  assert.equal(s.request().reports.length, 1)
  assert.deepEqual(s.request().reports[0]?.unverified, ['実機は未確認'])
})

test('a joint correction keeps source, supplements and attachments in the addressed project', () => {
  const s = twoProjects()
  s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
  for (const threadId of [coordinator, 'other-project'])
    s.finish('plan', { hvc: 'plan', actions: [start()] }, threadId)
  const requestId = s.request().id
  const a = 'alpha の追加条件'
  const b = 'beta の追加条件'
  const correction = s.submit(a + '\n' + b, assistant, sharedFiles)
  s.finish('assistant', { hvc: 'change', requestId, intent: 'correct', context: 'both-private' })
  assert.equal(s.jobs.filter(({ job }) => job.attempt.purpose === 'assess').length, 0)
  assert.equal(s.request().reports.at(-1)?.kind, 'question')
  s.submit('回答では新しいファイルを送らない', assistant, [sharedFiles[1]!])
  s.finish('assistant', {
    hvc: 'change',
    requestId,
    intent: 'correct',
    context: 'both-private',
    scopes: [
      { project, sources: [{ excerpts: [a], attachments: [0] }], context: '補足alpha' },
      { project: secondProject, sources: [{ excerpts: [b], attachments: [1] }], context: '補足beta' },
    ],
  })
  const runs = [s.running('assess', coordinator), s.running('assess', 'other-project')]
  for (const [index, { job }] of runs.entries()) {
    const body = JSON.stringify(job)
    const own = index ? b : a
    const foreign = index ? a : b
    assert.ok(body.includes(own))
    assert.ok(!body.includes(foreign) && !body.includes('both-private') && !body.includes('新しいファイル'))
    assert.ok(!body.includes(index ? '補足alpha' : '補足beta'))
    assert.ok(!body.includes(index ? firstExcerpt : secondExcerpt))
    assert.deepEqual(
      job.files.map((f) => f.name),
      [sharedFiles[index]!.name, sharedFiles[index]!.name],
    )
    assert.ok(
      (job.context as { original: { source: { turnId: number }; text: string }[] }).original.some(
        (i) => i.source.turnId === correction.turnId && i.text === own,
      ),
    )
  }
  assert.equal(s.workflow.view().requests.length, 1)
  assert.equal(s.request().reports.at(-1)?.response, 'handled')
})

test('a continuation and a worker status query cannot read the sibling project or choose its earlier quote', () => {
  const s = twoProjects()
  s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
  s.finish('plan', { hvc: 'plan', actions: [start()] }, coordinator)
  const author = s.finish('work', done('alpha result')).job.attempt.threadId
  s.finish('summary', { hvc: 'summary', text: 'alpha result' }, coordinator)
  s.finish('plan', { hvc: 'answer', text: 'beta result' }, 'other-project')
  s.finish('final', { hvc: 'answer', text: 'alpha result, beta result' })
  s.submit('状態は？', author)
  const status = s.running('task').job
  assert.ok(JSON.stringify(status.context).includes(firstExcerpt))
  for (const secret of [secondExcerpt, 'beta result'])
    assert.ok(!JSON.stringify(status.context).includes(secret))
  s.finish('task', { hvc: 'answer', text: 'alpha result' })
  const update = s.submit('alpha の続き。beta の秘密条件。')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    projects: [project],
    context: 'beta の秘密条件',
    scopes: [{ project, sources: [{ excerpts: ['alpha の続き。'] }] }],
  })
  const plan = s.running('plan').job
  assert.ok(JSON.stringify(plan.context).includes('alpha の続き。'))
  for (const secret of [secondExcerpt, 'beta の秘密条件', 'beta result', 'b.txt'])
    assert.ok(!JSON.stringify(plan).includes(secret))
  assert.deepEqual(
    plan.files.map((f) => f.name),
    ['a.txt'],
  )
  s.submit('別件で続きを調べて')
  s.finish('assistant', {
    hvc: 'delegate',
    targets: [
      {
        ...target(),
        sources: [
          { excerpts: ['別件で続きを調べて'] },
          { turnId: update.turnId, excerpts: ['beta の秘密条件。'] },
        ],
      },
    ],
  })
  assert.equal(s.workflow.view().requests.at(-1)?.reports.at(-1)?.kind, 'question')
})

test('a selected earlier owner statement keeps its source and only its chosen attachment', () => {
  const s = example()
  const previous = s.submit('公開用README。社内名は秘密。', assistant, sharedFiles)
  s.finish('assistant', { hvc: 'answer', text: '了解しました' })
  s.submit('では、添付の説明だけ直して')
  s.finish('assistant', {
    hvc: 'delegate',
    targets: [
      {
        ...target(),
        sources: [
          { turnId: previous.turnId, excerpts: ['公開用README。'], attachments: [0] },
          { excerpts: ['では、添付の説明だけ直して'] },
        ],
      },
    ],
  })
  const plan = s.running('plan').job
  assert.equal(plan.prompt, 'では、添付の説明だけ直して')
  assert.deepEqual(plan.files, [sharedFiles[0]])
  assert.match(JSON.stringify(plan.context), /公開用README/)
  assert.ok(!JSON.stringify(plan).includes('社内名'))
})

test('several direct work follow-ups contribute each actual file once', () => {
  const s = example()
  s.submit(original, assistant, [sharedFiles[0]!])
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  const author = s.running('work').job.attempt.threadId
  for (const [i, files] of [[], [sharedFiles[1]!], [], [], []].entries()) {
    s.submit('追記 ' + i, author, files)
    s.finish('work', done(), author)
    assert.deepEqual(s.running('work', author).job.files, i ? sharedFiles : [sharedFiles[0]])
  }
})

test('a read-only answer binds the affected assessor and worker while a sibling remains eligible to edit', async () => {
  const s = example()
  s.assign([start('調査'), start('別件')])
  const affected = s.finish('work', {
    hvc: 'work',
    status: 'question',
    checked: '',
    unverified: '方針',
    text: '権限を確認',
  }).job.attempt
  const sibling = s.running('work').job.attempt
  s.finish('assess', {
    hvc: 'plan',
    actions: [
      {
        kind: 'ask',
        workId: affected.workId,
        situation: '調査のみ？',
        choices: [
          { option: '調査', impact: '編集しない' },
          { option: '編集', impact: '変更あり' },
        ],
        recommendation: '調査',
        reason: '確認中',
      },
    ],
  })
  s.submit('この作業は調査だけ。別担当にレビューも頼んで')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'answer',
    questionId: s.request().reports[0]!.id,
    context: '調査だけ',
    access: 'read',
    review: 'required',
  })
  const assessment = s.running('assess').job
  assert.equal(assessment.readOnly, true)
  assert.equal(
    await s.workflow.operations.authorize(
      assessment.attempt,
      'full',
      assessment.readOnly,
      'edit',
      project,
      'README',
      () => true,
    ),
    false,
  )
  assert.equal(
    await s.workflow.operations.authorize(sibling, 'full', false, 'edit', project, 'README', () => true),
    true,
  )
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: affected.workId!, instruction: '確認' }],
  })
  const revised = s.running('work', affected.threadId).job
  assert.equal(revised.readOnly, true)
  s.finish('work', done(), affected.threadId)
  assert.equal(s.running('review').job.attempt.workId, affected.workId)
})

test('a saved unscoped multi-project request never expands its mixed source on restore or continuation', () => {
  const s = twoProjects()
  s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
  s.finish('plan', { hvc: 'answer', text: 'alpha result' }, coordinator)
  s.finish('plan', { hvc: 'answer', text: 'beta result' }, 'other-project')
  s.finish('final', { hvc: 'answer', text: 'owner result' })
  for (const d of s.state().requests[0]!.deliveries) {
    delete d.instructions[0]!.ranges
    delete d.instructions[0]!.attachments
  }
  s.restart()
  s.submit('進捗は？', coordinator)
  const status = s.running('coordinator').job
  assert.ok(!JSON.stringify(status).includes(secondExcerpt))
  s.finish('coordinator', { hvc: 'answer', text: '回答' })
  s.submit('alphaの続き')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'correct',
    context: '追記',
    projects: [project],
    scopes: [{ project, sources: [{ excerpts: ['alphaの続き'] }] }],
  })
  const plan = s.running('plan').job
  assert.ok(!JSON.stringify(plan).includes(secondExcerpt))
  assert.ok(!JSON.stringify(plan).includes('b.txt'))
})

test('another request waits for the pinned Coordinator, not for its tasks, and never double-books a reused Thread', () => {
  const s = example()
  s.add('existing', { role: 'task', project })
  for (const goal of ['一件目', '二件目']) {
    s.submit(goal)
    s.finish('assistant', { hvc: 'delegate', targets: [{ ...target(), goal }] })
  }
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'plan').length, 1)
  s.latest('first')
  const reuse: Action = {
    kind: 'start',
    title: '同じ資料',
    threadId: 'existing',
    access: 'write',
    instruction: '追記',
    review: 'none',
  }
  s.finish('plan', { hvc: 'plan', actions: [reuse] })
  assert.equal(s.running('plan').job.attempt.threadId, coordinator)
  s.finish('plan', { hvc: 'plan', actions: [reuse] })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  s.finish('work', done('一件目'))
  assert.equal(s.running('work').job.attempt.turnId, 2)
  s.finish('work', done('二件目'))
  s.reply('先の結果')
  s.reply('次の結果')
  assert.deepEqual(
    s.workflow.view().requests.map((x) => x.reports[0]?.text),
    ['先の結果', '次の結果'],
  )
})

test('cancelling one request neither grants its pending operation nor cancels a different request', async () => {
  const s = example()
  s.assign()
  const first = s.running('work').job.attempt
  const grant = s.workflow.operations.authorize(
    first,
    'ask',
    false,
    'write',
    project,
    '{"path":"README.md"}',
    () => true,
  )
  const id = s.workflow.view().approvals[0]!.id
  s.assign([start('別件')])
  const second = s.workflow.view().requests[1]!
  assert.equal(s.workflow.command({ kind: 'stop', id: s.request().id }).ok, true)
  assert.equal(await grant, false)
  assert.equal(s.workflow.command({ kind: 'approve', id, threadId: first.threadId, allow: true }).ok, false)
  assert.deepEqual(
    s.cancelled.map((a) => a.id),
    [first.id],
  )
  s.finish('work', done('中止された結果'), first.threadId)
  s.finish('work', done('別件成功'))
  s.reply()
  assert.equal(
    s.workflow
      .view()
      .requests.find((r) => r.id === second.id)
      ?.reports.at(-1)?.kind,
    'completed',
  )
  assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
})

test('late delivery to an unregistered project asks only for a choice and creates no receiving chat', () => {
  const s = example()
  const before = s.threads.size
  s.submit()
  s.finish('assistant', { hvc: 'delegate', targets: [target('none', '/not-registered/HVC')] })
  assert.equal(s.threads.size, before)
  assert.equal(s.request().reports.at(-1)?.kind, 'question')
  s.submit('登録済みのHVC')
  s.finish('assistant', { hvc: 'delegate', requestId: s.request().id, targets: [target()] })
  assert.equal(s.running('plan').job.attempt.threadId, coordinator)
  assert.equal(s.threads.size, before)
})

test('a supposed answer to an approval ID neither approves nor revokes the pending operation', async () => {
  const s = example()
  s.assign()
  const work = s.running('work').job.attempt
  const pending = s.workflow.operations.authorize(work, 'ask', false, 'edit', project, 'README', () => true)
  const approval = s.workflow.view().approvals[0]!
  s.submit('続けて')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    questionId: approval.id,
    intent: 'answer',
    context: '続行',
  })
  assert.equal(s.workflow.view().approvals.length, 1)
  assert.equal(s.request().paused, false)
  assert.equal(
    s.workflow.command({ kind: 'approve', threadId: work.threadId, id: approval.id, allow: false }).ok,
    true,
  )
  assert.equal(await pending, false)
})

test('ambiguity asks about user requests and cancelling both leaves no extra intake request', () => {
  const s = example()
  s.assign([start('添付')])
  s.assign([start('起動')])
  const [a, b] = s.workflow.view().requests
  s.submit('止めて')
  s.finish('assistant', { hvc: 'clarify', scope: 'request', text: '添付、起動、両方のどれを止めますか？' })
  assert.equal(s.workflow.view().requests.length, 2)
  assert.equal(s.cancelled.length, 0)
  s.submit('両方')
  s.finish('assistant', {
    hvc: 'change',
    requestId: a!.id,
    additionalRequests: [b!.id],
    intent: 'cancel',
    context: '両方',
  })
  for (const current of [a!, b!]) {
    assert.equal(s.running('assess').job.attempt.requestId, current.id)
    s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] })
  }
  assert.equal(s.cancelled.length, 2)
  s.finish('work', done())
  s.finish('work', done())
  assert.deepEqual(
    s.workflow.view().requests.map((x) => x.reports.at(-1)?.kind),
    ['cancelled', 'cancelled'],
  )
})

test('recovery permits different plans but will not loop the same action against the same failure', () => {
  const s = example()
  s.assign()
  const id = s.running('work').job.attempt.workId!
  for (const instruction of [
    '出力先の存在を確認して再開',
    '保存先の権限を調べて再開',
    '保存先の権限を調べて再開',
  ]) {
    s.finish('work', { hvc: 'work', status: 'failed', text: '書込不可', checked: '', unverified: 'README' })
    s.finish('assess', { hvc: 'plan', actions: [{ kind: 'retry', workId: id, instruction }] })
  }
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 3)
  s.reply('書き込めませんでした')
  assert.equal(s.request().reports.at(-1)?.kind, 'failed')
})

test('an old Coordinator summary is rejected if the artifact changes during summarization', () => {
  const s = example()
  s.assign([start()], 'required')
  s.running('work').job.attempt.outputPaths = ['/Projects/HVC/README.md']
  s.finish('work', done())
  s.finish('review', done())
  s.changeArtifact()
  s.submit('進捗は？')
  s.finish('assistant', { hvc: 'change', intent: 'status', requestId: s.request().id, context: '照合します' })
  s.finish('summary', { hvc: 'summary', text: '古い要約' })
  s.finish('work', done('変更を再確認'))
  s.finish('review', done('改訂版をレビュー'))
  assert.equal(s.jobs.filter((x) => x.job.attempt.purpose === 'final').length, 0)
  s.reply('最新版です')
  assert.equal(s.request().reports.at(-1)?.text, '最新版です')
})

test('a cancelled reviewer cannot block further revisions for its author or come back on its own', () => {
  const s = example()
  s.assign([start()], 'required')
  const author = s.running('work').job.attempt
  s.submit('レビューだけ中止')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'cancel',
    requestId: s.request().id,
    context: 'レビューだけ',
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'reviews' }] })
  s.submit('画像の説明は英語にして')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: '英語で' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', instruction: '英語に修正', workId: author.workId! }],
  })
  assert.equal(s.request().paused, false)
  s.finish('work', done('初版'))
  assert.equal(s.running('work').job.attempt.threadId, author.threadId)
  s.finish('work', done('英語で記載'))
  s.reply('英語にしました。レビューは中止しました。')
  assert.equal(
    s.jobs.some((x) => x.job.attempt.purpose === 'review'),
    false,
  )
})

test('a rejected proposal leaves the correction pending until another assessment succeeds', () => {
  const s = example()
  s.assign()
  const a = s.finish('work', done('旧版')).job.attempt
  s.finish('summary', { hvc: 'summary', text: '旧版' })
  s.submit('PNGだけ')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: 'PNGのみ' })
  s.finish('final', { hvc: 'answer', text: '古い結果' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: 'not-this-request', instruction: '対象が違う' }],
  })
  assert.equal(s.request().paused, true)
  assert.equal(s.workflow.command({ kind: 'resume', id: s.request().id }).ok, true)
  assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'summary' && !j.settled))
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: a.workId!, instruction: 'PNGのみ' }],
  })
  s.finish('work', done('PNGのみ'))
  s.reply('訂正済み')
  assert.deepEqual(
    s
      .request()
      .reports.filter((x) => x.kind === 'completed')
      .map((x) => x.text),
    ['訂正済み'],
  )
})

test('stopping a fact inquiry prevents both automatic restart and a premature summary', () => {
  const s = example()
  s.assign([start()], 'required')
  const author = s.finish('work', done()).job.attempt
  s.finish('review', {
    hvc: 'work',
    status: 'findings',
    text: '公開範囲を確認',
    checked: '資料',
    unverified: '',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'inquire', workId: author.workId!, instruction: '公開範囲を調査' }],
  })
  const probe = s.running('work')
  assert.equal(s.workflow.stop(probe.job.attempt.threadId, probe.job.attempt.turnId).ok, true)
  assert.equal(
    s.jobs.some((x) => x.job.attempt.purpose === 'summary'),
    false,
  )
  probe.settled = true
  probe.hooks.onHarnessExit({ ok: false, stopped: true, error: '中止' })
  assert.equal(s.jobs.filter((j) => j.job.attempt.probe).length, 1)
  assert.equal(
    s.jobs.some((j) => !j.settled && j.job.attempt.purpose === 'work'),
    false,
  )
})

test('a direct Coordinator request publishes once and accepts a correction while its summary is private', () => {
  const s = example()
  s.submit(original, coordinator)
  s.finish('coordinator', { hvc: 'plan', actions: [start()] })
  const task = s.finish('work', done()).job.attempt
  assert.equal(s.running('summary').job.attempt.draftFor, coordinator)
  s.submit('PNGのみ', coordinator)
  s.finish('summary', { hvc: 'summary', text: '古い結果' })
  s.finish('coordinator', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: 'PNGのみ' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: task.workId!, instruction: 'PNGのみ' }],
  })
  s.finish('work', done('PNG'))
  s.finish('summary', { hvc: 'summary', text: '修正後の結果' })
  assert.deepEqual(
    s.request().reports.map((x) => x.text),
    ['修正後の結果'],
  )
  assert.equal(
    s.threads.get(coordinator)?.turns.filter((t) => t.prompt.text.includes('結果と未確認点')).length,
    0,
  )
})

test('findings about a required edit do not replace a completion report from the author', () => {
  const s = example()
  s.assign()
  const author = s.finish('work', {
    hvc: 'work',
    status: 'findings',
    text: 'JPEGの例がありません',
    checked: 'README',
    unverified: '編集',
  }).job.attempt
  assert.equal(s.request().reports.length, 0)
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: author.workId!, instruction: '不足を補って確認してください' }],
  })
  s.finish('work', done('例を追加しました'))
  s.reply()
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

test('withdrawing an unanswered project choice retires every action alert', () => {
  for (const button of [true, false]) {
    const s = example()
    s.submit()
    s.finish('assistant', { hvc: 'delegate', targets: [target('none', '/not-registered')] })
    const id = s.request().id
    assert.equal(s.request().reports[0]?.kind, 'question')
    if (button) assert.equal(s.workflow.command({ kind: 'stop', id }).ok, true)
    else {
      s.submit('取り消して')
      s.finish('assistant', { hvc: 'change', requestId: id, intent: 'cancel', context: '取り消し' })
    }
    assert.deepEqual(
      s
        .request()
        .reports.filter((p) => p.response === 'open')
        .map((p) => p.kind),
      ['cancelled'],
    )
  }
})

test('a clarification holds the old report and the selected author receives the actual correction and file', () => {
  const s = example()
  s.assign([start('画像')])
  const w = s.finish('work', done()).job.attempt
  s.finish('summary', { hvc: 'summary', text: '旧版' })
  s.assign([start('手順')])
  const id = s.request().id
  s.submit('そちらにはPNGだけ載せて', assistant, [{ type: 'text', name: 'details.txt', data: 'PNG' }])
  s.finish('final', { hvc: 'answer', text: '古い報告' })
  s.finish('assistant', { hvc: 'clarify', scope: 'request', text: '手順と画像どちらのことですか？' })
  assert.equal(
    s.request().reports.some((p) => p.kind === 'completed'),
    false,
  )
  s.submit('画像のことです')
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: '画像を変更' })
  const assessment = s.running('assess').job
  assert.equal(assessment.attempt.requestId, id)
  assert.ok(JSON.stringify(assessment.context).includes('そちらにはPNGだけ載せて'))
  assert.deepEqual(
    assessment.files.map((f) => f.name),
    ['details.txt'],
  )
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: w.workId!, instruction: '画像はPNGだけ' }],
  })
  const next = s.running('work', w.threadId).job
  assert.deepEqual(
    next.files.map((f) => f.name),
    ['details.txt'],
  )
  assert.ok(JSON.stringify(next.context).includes('画像のことです'))
  s.finish('work', done('訂正済み'), w.threadId)
  s.reply('最新版')
  assert.equal(s.workflow.view().requests.length, 2)
  assert.deepEqual(
    s
      .request()
      .reports.filter((p) => p.kind === 'completed')
      .map((p) => p.text),
    ['最新版'],
  )
})

function failInput(s: ReturnType<typeof example>) {
  const a = s.running('assistant')
  a.settled = true
  a.hooks.onHarnessExit({ ok: false, stopped: false, error: '通信中断' })
}

function askChoice(): Action {
  return {
    kind: 'ask',
    situation: '認証を導入しますか？',
    choices: [
      { option: '導入', impact: '認証を追加' },
      { option: '見送り', impact: '現状を維持' },
    ],
    recommendation: '見送り',
    reason: '試験の目的を確認するため',
  }
}

test('an answered resend releases the failed classification and a correction can supersede the choice', () => {
  const s = example()
  s.assign([askChoice()])
  const question = s.request().reports[0]!
  const text = '依頼した試験と認証の関係は？'
  const files = [{ type: 'text' as const, name: '試験.txt', data: '試験条件' }]
  s.submit(text, assistant, files)
  failInput(s)
  s.submit(text, assistant, files)
  s.finish('assistant', { hvc: 'answer', text: '関連は確認できません。' })
  s.submit('それで？')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '前提を見直す',
    access: 'read',
  })
  assert.equal(s.request().pendingInput, false)
  assert.equal(s.running('assess').job.prompt, '前提を見直す')
  s.finish('assess', { hvc: 'plan', supersedes: [question.id], actions: [start('試験を見直す')] })
  assert.equal(s.request().reports[0]!.response, 'handled')
  assert.equal(s.jobs.filter((j) => j.job.attempt.recheck).length, 0)
})

test('a same-named attachment with different data and a later repeat keep the earlier input pending', () => {
  const s = example()
  s.assign([askChoice()])
  const id = s.request().id
  const text = 'この条件で調べて'
  const one = [{ type: 'text' as const, name: '条件.txt', data: 'first' }]
  const two = [{ ...one[0]!, data: 'second' }]
  const first = s.submit(text, assistant, one)
  failInput(s)
  s.submit(text, assistant, two)
  s.finish('assistant', { hvc: 'answer', text: '別の条件です' })
  s.submit(text, assistant, one)
  s.finish('assistant', { hvc: 'answer', text: '別の発言です' })
  const correction = s.submit('試験を見直して')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: id, context: '試験を見直す' })
  assert.deepEqual(s.request().pendingTurns, [
    { threadId: assistant, turnId: first.turnId, state: 'unclassified' },
    { threadId: assistant, turnId: correction.turnId, state: 'deferred' },
  ])
  s.submit('何が保留中？')
  const ctx = s.running('assistant').job.context as { requests: { pendingInputs: unknown[] }[] }
  assert.deepEqual(ctx.requests[0]!.pendingInputs, [
    { turnId: first.turnId, text, attachments: ['条件.txt'], state: 'unclassified' },
    {
      turnId: correction.turnId,
      text: '試験を見直して',
      attachments: [],
      state: 'deferred',
      intent: 'correct',
    },
  ])
  s.finish('assistant', { hvc: 'answer', text: '確認中です' })
  s.submit('こちらに保留は？', coordinator)
  assert.doesNotMatch(
    JSON.stringify(s.running('coordinator').job.context),
    /この条件で調べて|試験を見直して|条件.txt/,
  )
  s.finish('coordinator', { hvc: 'answer', text: '担当の状況です' })
  assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
  assert.equal(s.running('assistant').job.prompt, text)
  assert.deepEqual(s.running('assistant').job.files, one)
  s.finish('assistant', { hvc: 'answer', text: '確認済み' })
  assert.equal(s.running('assess').job.prompt, '試験を見直す')
})

test('a visible retry of a correction after restart reaches its paused request', () => {
  const s = example()
  s.assign()
  const text = '試験条件を訂正'
  s.submit(text)
  failInput(s)
  s.restart()
  assert.ok(s.request().paused)
  assert.ok(!s.jobs.some((j) => !j.settled))
  s.submit(text)
  s.finish('assistant', { hvc: 'change', requestId: s.request().id, intent: 'correct', context: text })
  assert.equal(s.running('assess').job.prompt, text)
  assert.equal(s.jobs.filter((j) => j.job.attempt.recheck).length, 0)
})

test('an uncertain classification still needs explicit reconciliation after the same text succeeds', () => {
  const s = example()
  s.assign([askChoice()])
  const text = '試験を実行して'
  const source = s.submit(text)
  const uncertain = s.running('assistant')
  uncertain.settled = true
  uncertain.hooks.onHarnessExit({ ok: false, stopped: false, uncertain: true, error: '開始が不明' })
  s.submit(text)
  s.finish('assistant', { hvc: 'answer', text: '試験の状況を確認しました' })
  assert.deepEqual(s.request().pendingTurns, [
    { threadId: assistant, turnId: source.turnId, state: 'unclassified' },
  ])
  assert.ok(s.workflow.command({ kind: 'resume', id: s.request().id }).ok)
  assert.equal(s.running('assistant').job.attempt.source?.messageId, source.messageId)
})

test('a retried change is applied once to its request after an unrelated earlier input settles', () => {
  const s = example()
  s.assign([askChoice()])
  s.assign([askChoice()])
  const id = s.request().id
  const earlier = s.submit('別件の調査を考えたい')
  failInput(s)
  s.submit('試験だけに訂正')
  failInput(s)
  s.submit('試験だけに訂正')
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: '試験のみ' })
  assert.deepEqual(
    s.workflow.view().requests.map((r) => r.pendingTurns?.map((i) => i.state)),
    [['unclassified', 'deferred'], ['unclassified']],
  )
  assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'assess'))
  assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
  assert.equal(s.running('assistant').job.attempt.source?.messageId, earlier.messageId)
  s.finish('assistant', { hvc: 'answer', text: '別件です' })
  const assessment = s.running('assess').job
  assert.equal(assessment.attempt.requestId, id)
  assert.equal(
    (assessment.context as { original: { text: string }[] }).original.filter(
      (i) => i.text === '試験だけに訂正',
    ).length,
    1,
  )
  assert.deepEqual(
    s.workflow.view().requests.map((r) => r.pendingTurns),
    [[], []],
  )
})

for (const action of ['send', 'resume'] as const)
  test('an older saved answered retry releases queued corrections on explicit ' + action, () => {
    const s = example()
    s.assign([askChoice()])
    const id = s.request().id
    const question = s.request().reports[0]!
    const text = '認証が試験に必要？'
    const failed = s.submit(text)
    failInput(s)
    const failedTurn = s.threads.get(assistant)!.turns.at(-1)!
    failedTurn.phase = 'failed'
    failedTurn.error = '担当の回答形式を確認できませんでした。処理を保留しました。'
    s.submit(text)
    s.finish('assistant', { hvc: 'answer', text: '試験に認証は不要です' })
    const correction = s.submit('認証を見送って試験だけ見直して')
    const proposal = { hvc: 'change', intent: 'correct', requestId: id, context: '認証は見送る' } as const
    s.finish('assistant', { hvc: 'answer', text: '確認しました' })
    const saved = s.state().requests[0]!
    delete saved.inputs
    saved.unclassified = [failed]
    saved.deferredChanges = [{ source: correction, proposal }]
    s.restart()
    assert.ok(!s.jobs.some((j) => !j.settled))
    if (action === 'resume') assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
    else {
      s.submit('試験だけ進めて')
      s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: id, context: '試験だけ進める' })
    }
    assert.equal(s.jobs.filter((j) => j.job.attempt.recheck).length, 0)
    assert.equal(s.running('assess').job.prompt, '認証は見送る')
    s.finish('assess', { hvc: 'plan', supersedes: [question.id], actions: [start('試験')] })
    assert.equal(s.request().reports[0]!.response, 'handled')
    if (action === 'send') assert.equal(s.running('assess').job.prompt, '試験だけ進める')
  })

test('a successful retry after repeated failures sends only the current correction, including attachments', () => {
  const s = example()
  s.assign([askChoice()])
  const id = s.request().id
  const text = '順序と対象を訂正'
  const files = [
    { type: 'text', name: 'A.txt', data: 'A' },
    { type: 'text', name: 'B.txt', data: 'B' },
  ] as const
  const first = s.submit(text, assistant, [...files].reverse())
  failInput(s)
  for (let i = 0; i < 4; ++i) {
    s.submit(text, assistant, [...files])
    failInput(s)
  }
  const retry = s.submit(text, assistant, [...files])
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: text })
  assert.deepEqual(s.request().pendingTurns, [
    { threadId: assistant, turnId: first.turnId, state: 'unclassified' },
    { threadId: assistant, turnId: retry.turnId, state: 'deferred' },
  ])
  assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
  assert.deepEqual(s.running('assistant').job.files, [...files].reverse())
  s.finish('assistant', { hvc: 'answer', text: '前の質問への回答' })
  assert.equal(s.running('assess').job.prompt, text)
  assert.deepEqual(s.running('assess').job.files, [...files])
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'assess').length, 1)
  assert.equal(s.request().pendingInput, false)
})

for (const intent of ['correct', 'resume', 'cancel'] as const)
  test('a private recheck cannot ' + intent + ' a later, unrelated paused request', () => {
    const s = example()
    s.assign([askChoice()])
    const original = s.request().id
    const failed = s.submit('最初の依頼を見直して')
    failInput(s)
    s.assign([start('別の依頼')])
    s.restart()
    const other = () => s.workflow.view().requests.find((r) => r.id !== original)!
    assert.ok(other().paused)
    assert.ok(s.workflow.command({ kind: 'resume', id: original }).ok)
    assert.equal(s.running('assistant').job.attempt.source?.messageId, failed.messageId)
    s.finish('assistant', { hvc: 'change', intent, requestId: other().id, context: '無関係な依頼' })
    assert.ok(other().paused)
    assert.ok(s.request().pendingInput)
    assert.ok(!s.jobs.some((job) => !job.settled))
    assert.ok(s.workflow.command({ kind: 'resume', id: original }).ok)
    s.finish('assistant', {
      hvc: 'change',
      intent: 'correct',
      requestId: original,
      context: '最初の依頼だけ',
    })
    assert.equal(s.running('assess').job.attempt.requestId, original)
    assert.ok(other().paused)
  })

test('rechecking a shared failure clears its other copy without resuming an independently paused job', () => {
  const s = example()
  s.assign([askChoice()])
  s.assign([start('別の作業')])
  const original = s.request().id
  const other = () => s.workflow.view().requests.find((r) => r.id !== original)!
  s.submit('最初の依頼だけ見直す')
  failInput(s)
  s.restart()
  assert.ok(other().pendingInput && other().paused)
  assert.ok(s.workflow.command({ kind: 'resume', id: original }).ok)
  s.finish('assistant', { hvc: 'change', requestId: original, intent: 'correct', context: '最初の依頼だけ' })
  assert.equal(s.running('assess').job.attempt.requestId, original)
  assert.equal(other().pendingInput, false)
  assert.equal(other().paused, true)
})

for (const outcome of ['failed', 'uncertain', 'restart'] as const)
  test('a private recheck cannot attach to a later request on ' + outcome, () => {
    const s = example()
    s.assign([askChoice()])
    const original = s.request().id
    s.submit('前の依頼を訂正')
    failInput(s)
    s.assign([start('別の作業')])
    s.restart()
    const other = () => s.workflow.view().requests.find((r) => r.id !== original)!
    assert.ok(s.workflow.command({ kind: 'resume', id: original }).ok)
    if (outcome === 'restart') s.restart()
    else {
      const run = s.running('assistant')
      run.settled = true
      run.hooks.onHarnessExit({
        ok: false,
        stopped: false,
        uncertain: outcome === 'uncertain',
        error: '中断',
      })
    }
    assert.equal(other().pendingInput, false)
    assert.ok(s.request().pendingInput)
    assert.ok(s.workflow.command({ kind: 'resume', id: original }).ok)
    s.finish('assistant', { hvc: 'change', requestId: other().id, intent: 'correct', context: '誤認' })
    assert.ok(other().paused && s.request().pendingInput)
    assert.ok(!s.jobs.some((job) => !job.settled))
  })

test('recovery cannot send a saved correction through a different request', () => {
  const s = example()
  s.assign([askChoice()])
  s.assign([askChoice()])
  const [target, unrelated] = s.workflow.view().requests
  const source = s.submit('対象はこの依頼だけ')
  s.finish('assistant', { hvc: 'answer', text: '確認します' })
  const saved = s.state().requests.find((r) => r.id === target!.id)!
  saved.inputs = [
    {
      state: 'deferred',
      source,
      proposal: { hvc: 'change', requestId: unrelated!.id, intent: 'correct', context: '誤った宛先' },
    },
  ]
  s.restart()
  s.workflow.command({ kind: 'resume', id: target!.id })
  const other = s.workflow.view().requests.find((r) => r.id === unrelated!.id)!
  assert.deepEqual(other.followups, [])
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'assess'),
    false,
  )
  assert.equal(s.request().pendingInput, true)
})

test('alternating failed classifications and deferred corrections retain owner order', () => {
  const s = example()
  s.assign([askChoice()])
  const id = s.request().id
  for (const input of ['A', 'B', 'C', 'D']) {
    s.submit(input)
    if (input === 'A' || input === 'C') failInput(s)
    else s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: id, context: input })
  }
  for (const input of ['A', 'C']) {
    assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
    assert.equal(s.running('assistant').job.prompt, input)
    s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: id, context: input })
  }
  assert.deepEqual(
    s.state().requests[0]!.deliveries[0]!.issues.map((i) => i.text),
    ['A', 'B', 'C', 'D'],
  )
})

test('a failed classification holds publication without freezing independent work', () => {
  const s = example()
  s.assign([start('A')])
  s.assign([start('B')])
  s.submit('何時ですか？')
  failInput(s)
  assert.equal(s.workflow.view().requests.filter((r) => r.paused).length, 0)
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: '第一の報告' })
  assert.equal(s.jobs.filter((x) => x.job.attempt.purpose === 'final').length, 0)
  assert.equal(s.workflow.command({ kind: 'resume', id: s.request().id }).ok, true)
  s.finish('assistant', { hvc: 'answer', text: '別件です' })
  s.finish('final', { hvc: 'answer', text: '第一の報告' })
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('stopping while an earlier correction is being classified never starts a follow-up', () => {
  const s = example()
  s.assign()
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: '古い要約' })
  const id = s.request().id
  s.submit('訂正')
  failInput(s)
  s.finish('final', { hvc: 'answer', text: '古い結果' })
  assert.equal(s.workflow.command({ kind: 'resume', id }).ok, true)
  assert.equal(s.workflow.command({ kind: 'stop', id }).ok, true)
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: '中止した仕事を変更' })
  assert.equal(s.workflow.view().requests.length, 1)
  assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
  assert.equal(s.jobs.filter((j) => !j.settled).length, 0)
})

test('recovered corrections retain original order when a later instruction arrived first', () => {
  const s = example()
  s.assign()
  const id = s.request().id
  s.submit('JPEG だけにして')
  failInput(s)
  s.submit('訂正。JPEG は不要')
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: 'JPEG は不要' })
  assert.equal(
    s.jobs.some((j) => j.job.attempt.purpose === 'assess'),
    false,
  )
  assert.equal(s.workflow.command({ kind: 'resume', id }).ok, true)
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'correct', context: 'JPEG のみ' })
  const a = s.running('assess').job
  const original = (a.context as { original: { text: string }[] }).original
  assert.deepEqual(
    original.slice(-2).map((i) => i.text),
    ['JPEG だけにして', '訂正。JPEG は不要'],
  )
})

test('a failed final generation allows only an explicit retry and cannot publish its summary as an Assistant answer', () => {
  const s = example()
  s.assign()
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: '担当者の要約' })
  const a = s.running('final')
  a.settled = true
  a.hooks.onHarnessExit({ ok: false, stopped: false, error: '生成失敗' })
  assert.equal(s.request().active, true)
  assert.equal(
    s.request().reports.some((p) => p.kind === 'completed'),
    false,
  )
  assert.equal(s.workflow.command({ kind: 'resume', id: s.request().id }).ok, true)
  s.finish('final', { hvc: 'answer', text: '最終報告' })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  assert.deepEqual(
    s
      .request()
      .reports.filter((r) => r.kind === 'completed')
      .map((r) => r.text),
    ['最終報告'],
  )
})

test('a stopped review is identified even when another same-named item passes review', () => {
  const s = example()
  s.assign([start('説明'), start('説明')], 'required')
  const first = s.finish('work', done('画像')).job.attempt
  const second = s.finish('work', done('起動')).job.attempt
  const stopped = s.jobs.find((j) => j.job.attempt.review && j.job.attempt.workId === second.workId)!
  s.submit('起動のレビューだけ中止')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'cancel',
    context: '起動のレビューだけ',
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'reviews', workId: second.workId! }] })
  assert.deepEqual(
    s.cancelled.map((a) => a.id),
    [stopped.job.attempt.id],
  )
  s.finish('review', done('遅れて届いた合格'), stopped.job.attempt.threadId)
  const passed = s.finish('review', done('画像を確認')).job.attempt
  assert.equal(passed.workId, first.workId)
  s.reply('画像をレビューしました')
  const result = s.request().reports.at(-1)!
  assert.equal(result.kind, 'partial')
  assert.ok(
    result.unverified?.some(
      (text) => text.includes('起動') && text.includes('レビュー') && text.includes('中止'),
    ),
  )
  assert.deepEqual(
    s.state().requests[0]?.deliveries[0]?.works.map((w) => w.review?.phase),
    [4, 13],
  )
})

test('a published correction never picks the first of two identically named authors', () => {
  const s = example()
  s.assign([start('説明'), start('説明')])
  const first = s.finish('work', done('画像')).job.attempt
  const second = s.finish('work', done('起動')).job.attempt
  s.reply('両方完了')
  s.submit('起動の説明だけに補足して')
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: s.request().id, context: '起動のみ' })
  s.finish('plan', { hvc: 'plan', actions: [start('説明')] })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 2)
  assert.match(JSON.stringify(s.running('plan').job.context), /threadId を指定/)
  s.finish('plan', {
    hvc: 'plan',
    actions: [
      {
        kind: 'start',
        title: '説明',
        instruction: '起動のみ',
        threadId: second.threadId,
        access: 'write',
        review: 'none',
      },
    ],
  })
  assert.equal(s.running('work').job.attempt.threadId, second.threadId)
  assert.notEqual(first.threadId, second.threadId)
  s.finish('work', done('起動のみ変更'))
  s.reply('補足しました')
  assert.equal(s.request().reports[0]?.text, '両方完了')
})

test('stopping one work removes its pending recovery decision and preserves a genuine failure on another', () => {
  const s = example()
  s.assign([start('画像'), start('起動')])
  const failed = { hvc: 'work', status: 'failed', text: '書込不可', checked: '', unverified: '本文' } as const
  const first = s.finish('work', failed).job.attempt
  const second = s.finish('work', failed).job.attempt
  s.submit('起動を中止')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'cancel',
    context: '起動だけ中止',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'abandon', workId: first.workId!, instruction: '保存先が使用不可' }],
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'work', workId: second.workId! }] })
  s.reply('画像は保存できず、起動は中止')
  assert.equal(s.request().reports.at(-1)?.kind, 'failed')
})

test('a prerequisite cannot be chosen by an ambiguous title during plan validation', () => {
  const s = example()
  s.assign([
    start('説明'),
    start('説明'),
    {
      kind: 'start',
      title: '発行',
      instruction: '発行内容を確認',
      access: 'read',
      review: 'none',
      dependsOn: ['説明'],
    },
  ])
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 0)
  assert.equal(s.request().tasks.filter((t) => t.role === 'work').length, 0)
  assert.equal(s.request().paused, true)
})

test('correcting B leaves the unanswered choice about planned work A active and answerable', async () => {
  const s = example()
  s.assign([
    {
      kind: 'ask',
      situation: 'Aを公開しますか',
      choices: [
        { option: '公開', impact: '共有する' },
        { option: '非公開', impact: '下書きのみ' },
      ],
      recommendation: '非公開',
      reason: '確認前',
    },
    start('B'),
  ])
  const b = s.running('work').job.attempt
  const q = s.request().reports[0]!
  for (const tool of ['read', 'write']) {
    assert.equal(
      await s.workflow.operations.authorize(b, 'full', false, tool, project, '{}', () => true),
      true,
    )
  }
  s.submit('Bの対象だけ変更')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: 'Bの範囲を変更',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: b.workId!, instruction: 'Bの範囲を変更' }],
  })
  s.finish('work', done('旧版B'))
  s.finish('work', done('Bを訂正'))
  assert.equal(s.request().reports[0]?.response, 'open')
  assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'summary'))
  s.submit('Aは非公開で')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'answer',
    requestId: s.request().id,
    questionId: q.id,
    context: '非公開',
  })
  s.finish('assess', { hvc: 'plan', actions: [start('Aを下書き')] })
  s.finish('work', done('Aの下書き'))
  s.reply('Aの下書きと訂正済みのB')
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('the coordinator can retire one superseded choice while another remains open', () => {
  const s = example()
  const ask = (situation: string): Action => ({
    kind: 'ask',
    situation,
    choices: [
      { option: 'A', impact: '公開' },
      { option: 'B', impact: '非公開' },
    ],
    recommendation: 'B',
    reason: '確認前',
  })
  s.assign([ask('画像'), ask('動画')])
  const [images, video] = s.request().reports
  s.submit('画像は不要。説明だけ書いて')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '画像は不要',
  })
  assert.ok(JSON.stringify(s.running('assess').job.context).includes(images!.id))
  s.finish('assess', { hvc: 'plan', supersedes: [images!.id], actions: [start('説明')] })
  assert.deepEqual(
    s.request().reports.map((p) => p.response),
    ['handled', 'open'],
  )
  s.finish('work', done('説明'))
  s.submit('動画は非公開')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'answer',
    requestId: s.request().id,
    questionId: video!.id,
    context: '非公開',
  })
  s.finish('assess', { hvc: 'plan', actions: [start('動画')] })
  s.finish('work', done('非公開の動画'))
  s.reply('完了')
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('a superseded answer received during correction assessment never reaches a worker', () => {
  const s = example()
  s.assign([
    {
      kind: 'ask',
      situation: '画像の公開先',
      choices: [
        { option: 'A', impact: '社内' },
        { option: 'B', impact: '一般' },
      ],
      recommendation: 'A',
      reason: '公開前',
    },
  ])
  const q = s.request().reports[0]!
  s.submit('画像の公開を取り止めて説明を用意して')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '公開を取り止める',
  })
  s.submit('先ほどの画像はBで一般公開')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'answer',
    questionId: q.id,
    requestId: s.request().id,
    context: 'Bで一般公開',
  })
  s.finish('assess', { hvc: 'plan', supersedes: [q.id], actions: [start('説明')] })
  assert.doesNotMatch(JSON.stringify(s.running('work').job.context), /Bで一般公開/)
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'assess').length, 1)
  s.finish('work', done('説明のみ'))
  s.reply('説明のみ用意しました')
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('a new request retains a returning author’s direct instruction without changing the published request', () => {
  const s = example()
  s.assign([start('画像'), start('起動')])
  const author = s.running('work').job.attempt
  s.submit('画像の注記を必ず残して', author.threadId)
  s.finish('work', done('初版'), author.threadId)
  s.finish('work', done('注記を反映'), author.threadId)
  s.finish('work', done('起動を確認'))
  s.reply('確認済み')
  const old = s.state().requests[0]!.deliveries[0]!.instructions
  s.submit('画像の例に補足')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '画像の説明を追記',
  })
  assert.equal(s.running('plan').job.prompt, '画像の例に補足')
  s.finish('plan', { hvc: 'plan', actions: [start('画像')] })
  assert.match(JSON.stringify(s.running('work').job.context), /画像の注記を必ず残して/)
  assert.deepEqual(s.state().requests[0]!.deliveries[0]!.instructions, old)
})

test('stopping a review cancels its pending fact inquiry and ignores late facts', () => {
  const s = example()
  s.assign([start()], 'required')
  const author = s.finish('work', done()).job.attempt
  s.finish('review', {
    hvc: 'work',
    status: 'findings',
    text: '規約と衝突',
    checked: 'README',
    unverified: '',
  })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'inquire', workId: author.workId!, instruction: '規約を確認' }],
  })
  const probe = s.running('work')
  s.submit('レビューはここで中止')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'cancel',
    requestId: s.request().id,
    context: 'レビュー中止',
  })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'reviews' }] })
  assert.equal(probe.stopped, true)
  s.finish('work', done('遅れて返った回答'))
  s.reply('作成完了、レビューは中止')
  assert.equal(s.request().reports.at(-1)?.kind, 'partial')
  assert.equal(s.jobs.filter((j) => j.job.attempt.probe).length, 1)
})

test('a correction requiring review applies it only to the selected obligation', () => {
  const s = example()
  s.assign([start('説明'), start('説明')])
  s.finish('work', done('画像'))
  const second = s.finish('work', done('起動')).job.attempt
  s.submit('起動だけ修正して独立レビューも付けて')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    review: 'required',
    context: '起動だけ再確認',
  })
  s.finish('summary', { hvc: 'summary', text: '旧版' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: second.workId!, instruction: '起動を修正' }],
  })
  s.finish('work', done('修正済み'))
  const reviews = s.jobs.filter((j) => j.job.attempt.purpose === 'review')
  assert.deepEqual(
    reviews.map((j) => j.job.attempt.workId),
    [second.workId],
  )
  s.finish('review', done('起動を再確認'))
  s.reply('起動を修正して再確認しました')
  assert.equal(s.request().reports.at(-1)?.kind, 'completed')
})

test('admission and process spawn preserve a reservation until the matching harness reports start', () => {
  const s = example(false)
  s.submit()
  const origin = s.running('assistant')
  origin.hooks.started()
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  const plan = s.running('plan')
  plan.hooks.spawned(97)
  assert.equal(s.request().tasks[0]?.activity, 'starting')
  assert.equal(s.state().active[0]?.slot.phase, 1)
  assert.equal(s.state().requests[0]?.deliveries[0]?.decisions[0]?.phase, 0)
  plan.hooks.started()
  plan.hooks.started()
  assert.equal(s.request().tasks[0]?.activity, 'running')
  assert.equal(s.state().active[0]?.slot.phase, 2)
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  const task = s.running('work')
  const work = () => s.state().requests[0]!.deliveries[0]!.works[0]!
  assert.equal(work().phase, 1)
  assert.equal(s.request().tasks[1]?.activity, 'starting')
  assert.equal(work().instructionPhase, 1)
  task.hooks.started()
  assert.equal(s.request().tasks[1]?.activity, 'running')
  assert.equal(work().phase, 2)
  assert.equal(work().instructionPhase, 3)
  s.finish('work', done())
  task.hooks.started()
  assert.equal(work().phase, 4)
})

test('a result without a confirmed harness start pauses the request without dispatching it again', () => {
  const s = example(false)
  s.submit()
  s.running('assistant').hooks.started()
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  assert.ok(s.request().paused)
  assert.equal(s.jobs.length, 2)
  s.restart()
  assert.equal(s.jobs.length, 2)
})

test('a live correction is delivered in the existing attempt and only that attempt can acknowledge it', () => {
  let receipt: Parameters<Steer>[1] | undefined
  const s = example(true, (instruction, status) => {
    assert.equal(instruction.text, 'JPEGだけ')
    receipt = status
    return true
  })
  s.assign()
  const a = s.running('work').job.attempt
  const source = { threadId: a.threadId, turnId: a.turnId + 1, messageId: 'correction' }
  let revoked = false
  s.workflow.operations.watchNative(
    a,
    false,
    () => true,
    () => {
      revoked = true
    },
  )
  const resend = () =>
    s.workflow.send(source, { role: 'task', project }, 'JPEGだけ', undefined, undefined, [], 'interrupt')
  assert.ok(resend().ok)
  assert.equal(s.jobs.length, 3)
  assert.ok(receipt)
  const work = () => s.state().requests[0]!.deliveries[0]!.works[0]!
  assert.equal(s.request().tasks[1]?.pendingMessages?.[0]?.state, 'sending')
  assert.equal(work().instructionPhase, 1)
  assert.equal(a.version, 1)
  assert.equal(revoked, false)
  receipt('received')
  assert.equal(revoked, false)
  assert.deepEqual(
    s.request().adjustments?.map((i) => [i.threadId, i.turnId, i.text]),
    [[a.threadId, a.turnId, 'JPEGだけ']],
  )
  assert.equal(work().instructionPhase, 3)
  assert.equal(a.version, 2)
  assert.ok(resend().ok)
  assert.equal(work().version, 2)
  s.finish('work', done('JPEGだけ確認'))
  assert.equal(work().instructionPhase, 5)
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  s.reply()
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

for (const outcome of ['rejected', 'uncertain'] as const) {
  test('a ' + outcome + ' steer remains reserved and an old reply cannot acknowledge it', () => {
    let receipt: Parameters<Steer>[1] | undefined
    const s = example(true, (_, notify) => {
      receipt = notify
      return true
    })
    s.assign()
    const a = s.running('work').job.attempt
    const source = { threadId: a.threadId, turnId: a.turnId + 1, messageId: 'steer' }
    assert.ok(
      s.workflow.send(source, { role: 'task', project }, '追加', undefined, undefined, [], 'interrupt').ok,
    )
    receipt!(outcome)
    s.finish('work', done('古い報告'))
    assert.equal(s.request().tasks.find((t) => t.threadId === a.threadId)?.queued, 1)
    assert.ok(s.request().paused)
    assert.equal(s.jobs.length, 3)
    assert.equal(s.state().requests[0]?.deliveries[0]?.works[0]?.result, undefined)
    s.restart()
    assert.equal(s.jobs.length, 3)
  })
}

test('a refused live delivery before writing to Pi falls back to a FIFO reservation', () => {
  let sends = 0
  const s = example(true, () => {
    sends++
    return false
  })
  s.assign()
  const a = s.running('work').job.attempt
  function correction(messageId: string, text: string, files: Execution['files'] = []) {
    return s.workflow.send(
      { threadId: a.threadId, turnId: a.turnId + 1, messageId },
      { role: 'task', project },
      text,
      undefined,
      undefined,
      files,
      'interrupt',
    )
  }
  assert.ok(correction('first', '予定1').ok)
  assert.ok(correction('second', '予定2', [{ type: 'text', name: '2.txt', data: '添付' }]).ok)
  assert.equal(sends, 1)
  assert.equal(s.request().paused, false)
  s.finish('work', done('旧版'))
  const next = s.running('work').job
  assert.equal(next.prompt, '予定1')
  assert.equal(next.readOnly, true)
  assert.equal(next.attempt.version, 3)
  assert.equal(s.state().requests[0]?.deliveries[0]?.works[0]?.result, undefined)
  s.finish('work', done('予定1'))
  assert.equal(s.running('work').job.prompt, '予定2')
  assert.equal(s.running('work').job.files.at(-1)?.name, '2.txt')
  s.finish('work', done('両方確認'))
  s.reply()
  assert.equal(s.request().reports[0]?.kind, 'completed')
})

test('a crash after the steering write leaves the receipt uncertain, even if a late receipt arrives', () => {
  let receipt: Parameters<Steer>[1] | undefined
  const s = example(true, (_, notify) => {
    receipt = notify
    return true
  })
  s.assign()
  const a = s.running('work').job.attempt
  const source = { threadId: a.threadId, turnId: a.turnId + 1, messageId: 'before-crash' }
  assert.ok(
    s.workflow.send(source, { role: 'task', project }, '追加', undefined, undefined, [], 'interrupt').ok,
  )
  assert.ok(receipt)
  s.restart()
  receipt('received')
  const w = s.state().requests[0]!.deliveries[0]!.works[0]!
  assert.equal(w.queued?.[0]?.steering, 'uncertain')
  assert.equal(w.instructionPhase, 4)
  assert.ok(s.request().paused)
  assert.equal(s.jobs.length, 3)
})

test('a live review correction can only replace its own review report', () => {
  let receipt: Parameters<Steer>[1] | undefined
  const s = example(true, (_, notify) => {
    receipt = notify
    return true
  })
  s.assign([start()], 'required')
  s.finish('work', done())
  const a = s.running('review').job.attempt
  const source = { threadId: a.threadId, turnId: a.turnId + 1, messageId: 'review-correction' }
  let revoked = false
  s.workflow.operations.watchNative(
    a,
    true,
    () => true,
    () => {
      revoked = true
    },
  )
  assert.ok(
    s.workflow.send(source, { role: 'task', project }, 'JPEGも照合', undefined, undefined, [], 'interrupt')
      .ok,
  )
  assert.equal(revoked, false)
  receipt!('received')
  assert.equal(revoked, false)
  const work = () => s.state().requests[0]!.deliveries[0]!.works[0]!
  assert.equal(work().review?.phase, 3)
  s.finish('review', done('JPEGを照合'))
  assert.equal(work().review?.result?.attemptId, a.id)
  assert.equal(work().result?.report.text, '更新済み')
  s.reply()
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'review').length, 1)
})

test('a known launch failure is recorded without marking the assignment started', () => {
  const s = example(false)
  s.submit()
  s.running('assistant').hooks.started()
  s.finish('assistant', { hvc: 'delegate', targets: [target()] })
  s.running('plan').hooks.started()
  s.finish('plan', { hvc: 'plan', actions: [start()] })
  const failed = s.running('work')
  failed.settled = true
  failed.hooks.onHarnessExit({ ok: false, stopped: false, error: 'Piが起動できません。' })
  const w = s.state().requests[0]!.deliveries[0]!.works[0]!
  assert.equal(w.phase, 5)
  assert.equal(w.problem, 'Piが起動できません。')
  assert.equal(w.result, undefined)
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 1)
  failed.hooks.started()
  assert.equal(failed.job.attempt.slot.phase, 0)
})

test('a scoped owner question invalidates grants until its answer is applied; independent work keeps its authority', async () => {
  const s = example()
  s.assign([start('README'), start('起動')])
  const [a, b] = s.jobs.filter((j) => j.job.attempt.purpose === 'work').map((j) => j.job.attempt)
  const authorize = (attempt: Attempt, permission: 'ask' | 'full') =>
    s.workflow.operations.authorize(
      attempt,
      permission,
      false,
      'edit',
      project,
      '{"path":"README"}',
      () => true,
    )
  const first = authorize(a!, 'ask')
  const approval = s.workflow.view().approvals[0]!
  s.submit('README を編集する前にどちらの案にするか確認して')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: '方針の確認',
  })
  assert.equal(s.workflow.view().approvals.length, 0)
  assert.equal(await first, false)
  assert.equal(
    s.workflow.command({ kind: 'approve', id: approval.id, threadId: a!.threadId, allow: true }).ok,
    false,
  )
  assert.equal(await authorize(a!, 'full'), false)
  s.finish('assess', {
    hvc: 'plan',
    actions: [
      {
        kind: 'ask',
        workId: a!.workId!,
        situation: '方針の選択',
        recommendation: '案A',
        reason: '小さく済む',
        choices: [
          { option: '案A', impact: '短い' },
          { option: '案B', impact: '長い' },
        ],
      },
    ],
  })
  assert.equal(await authorize(a!, 'full'), false)
  assert.equal(await authorize(b!, 'full'), true)
  const question = s.request().reports.find((r) => r.kind === 'question')!
  s.submit('案Aで')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'answer',
    requestId: s.request().id,
    questionId: question.id,
    context: '案A',
  })
  assert.equal(await authorize(a!, 'full'), false)
  assert.equal(await authorize(b!, 'full'), true)
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: a!.workId!, instruction: '案AでREADMEを直す' }],
  })
  assert.equal(await authorize(a!, 'full'), false)
  s.finish('work', done('前の版'), a!.threadId)
  assert.equal(await authorize(s.running('work', a!.threadId).job.attempt, 'full'), true)
})

test('an explicit owner correction permits only the reassessed edit on this version of that task', async () => {
  const s = example()
  s.submit('両方の README を調査するだけ')
  s.finish('assistant', { hvc: 'delegate', targets: [{ ...target(), access: 'read' }] })
  s.finish('plan', { hvc: 'plan', actions: [start('A'), start('B')] })
  const [a, b] = s.jobs.filter((j) => j.job.attempt.purpose === 'work')
  assert.equal(a!.job.readOnly, true)
  s.submit('Aの調査が済んだのでAだけ編集して。Bは引き続き調査だけ。')
  s.finish('assistant', {
    hvc: 'change',
    requestId: s.request().id,
    intent: 'correct',
    context: 'Aだけ編集',
    access: 'write',
  })
  assert.equal(
    await s.workflow.operations.authorize(
      a!.job.attempt,
      'full',
      false,
      'write',
      project,
      'README',
      () => true,
    ),
    false,
  )
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: a!.job.attempt.workId!, instruction: 'Aを編集', access: 'write' }],
  })
  s.finish('work', done(), a!.job.attempt.threadId)
  const edit = s.running('work', a!.job.attempt.threadId).job
  assert.equal(edit.readOnly, false)
  const editReadme = (attempt: Attempt) =>
    s.workflow.operations.authorize(attempt, 'full', false, 'edit', project, '{"path":"README"}', () => true)
  assert.equal(await editReadme(edit.attempt), true)
  assert.equal(await editReadme(b!.job.attempt), false)
  s.submit('もう一度チェックだけ')
  s.finish('assistant', { hvc: 'change', requestId: s.request().id, intent: 'correct', context: '確認' })
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: edit.attempt.workId!, instruction: '再確認', access: 'write' }],
  })
  s.finish('work', done(), edit.attempt.threadId)
  assert.equal(s.running('work', edit.attempt.threadId).job.readOnly, true)
})

test('a confirmed spoken cancellation supersedes an unclassified instruction without waiting for its recheck', () => {
  const s = example()
  s.assign()
  const id = s.request().id
  s.submit('前の依頼を訂正')
  failInput(s)
  s.submit('この作業を全部中止')
  s.finish('assistant', { hvc: 'change', requestId: id, intent: 'cancel', context: '依頼全体を中止' })
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] })
  s.finish('work', done('遅い通知'))
  assert.equal(s.request().active, false)
  assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
  assert.equal(s.workflow.command({ kind: 'resume', id }).ok, false)
})

test('the stopped request remains stopping until its private recheck exits', () => {
  const s = example()
  s.assign()
  const id = s.request().id
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: '旧版' })
  s.submit('一部訂正')
  failInput(s)
  s.finish('final', { hvc: 'answer', text: '古い下書き' })
  assert.ok(s.workflow.command({ kind: 'resume', id }).ok)
  const live = s.running('assistant')
  assert.ok(s.workflow.command({ kind: 'stop', id }).ok)
  assert.ok(live.stopped)
  assert.ok(s.request().active)
  assert.ok(s.request().stopping)
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId: id, context: '対象中止済' })
  assert.equal(s.request().active, false)
  assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
  assert.equal(s.jobs.filter((j) => !j.settled).length, 0)
})

test('a read restriction on A after reassessment does not revoke independent B', async () => {
  const s = example()
  s.assign([start('A'), start('B')])
  const [a, b] = s.jobs.filter((j) => j.job.attempt.purpose === 'work').map((j) => j.job.attempt)
  const edit = () => s.workflow.operations.authorize(b!, 'full', false, 'edit', project, '{}', () => true)
  assert.equal(await edit(), true)
  s.submit('Aだけ調査に限定、Bの編集は継続')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'correct',
    requestId: s.request().id,
    context: 'Aだけ調査',
    access: 'read',
  })
  assert.ok(s.running('assess').job.readOnly)
  s.finish('assess', {
    hvc: 'plan',
    actions: [{ kind: 'revise', workId: a!.workId!, instruction: '調査だけ' }],
  })
  assert.equal(await edit(), true)
  s.finish('work', done(), a!.threadId)
  assert.equal(s.running('work', a!.threadId).job.readOnly, true)
})

test('owner can withdraw an ambiguous addition while both original assignments finish', () => {
  const s = example()
  s.assign([start('A')])
  s.assign([start('B')])
  const which = s.submit('そちらの例は一つだけにして')
  s.finish('assistant', { hvc: 'clarify', scope: 'request', text: 'AとBのどちらですか？' })
  s.submit('別の話')
  s.finish('assistant', { hvc: 'answer', text: '別件の相談です' })
  assert.ok(s.workflow.view().requests.every((r) => r.pendingTarget))
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: 'A' })
  s.finish('work', done())
  s.finish('summary', { hvc: 'summary', text: 'B' })
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'final').length, 0)
  assert.ok(!s.workflow.command({ kind: 'withdraw-followup', id: which.messageId, threadId: 'elsewhere' }).ok)
  assert.ok(
    s.workflow.command({ kind: 'withdraw-followup', id: which.messageId, threadId: which.threadId }).ok,
  )
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'final').length, 2)
  assert.equal(s.jobs.filter((j) => j.job.attempt.purpose === 'work').length, 2)
  assert.ok(
    !s.workflow.command({ kind: 'withdraw-followup', id: which.messageId, threadId: which.threadId }).ok,
  )
})

for (const scoped of [false, true])
  test(
    'one common stop across projects shares no correction text or files, explicit scopes ' + scoped,
    () => {
      const s = twoProjects()
      s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
      s.finish('plan', { hvc: 'plan', actions: [start('A')] }, coordinator)
      s.finish('plan', { hvc: 'plan', actions: [start('B')] }, 'other-project')
      const text = '両方止めて'
      s.submit(text, assistant, [{ type: 'text', name: 'control.txt', data: 'secret' }])
      const scopes = scoped
        ? [project, secondProject].map((project) => ({
            project,
            sources: [{ excerpts: [text], attachments: [] }],
          }))
        : undefined
      s.finish('assistant', {
        hvc: 'change',
        intent: 'cancel',
        requestId: s.request().id,
        context: '中止',
        scopes,
      })
      for (const thread of [coordinator, 'other-project']) {
        const plan = s.running('assess', thread)
        assert.ok(!plan.job.files.some((f) => f.name === 'control.txt'))
        assert.ok(!JSON.stringify(plan.job.context).includes(text))
        s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] }, thread)
      }
      assert.equal(s.cancelled.length, 2)
      s.finish('work', done())
      s.finish('work', done())
      assert.equal(s.request().reports.at(-1)?.kind, 'cancelled')
    },
  )

test('a second choice about unassigned A keeps the existing B independent', async () => {
  const s = example()
  const ask = (situation: string): Action => ({
    kind: 'ask',
    situation,
    choices: [
      { option: '公開', impact: '共有する' },
      { option: '非公開', impact: '下書きのみ' },
    ],
    recommendation: '非公開',
    reason: '確認前',
  })
  s.assign([ask('Aの本文を公開しますか'), start('B')])
  const b = s.running('work').job.attempt
  const edit = () => s.workflow.operations.authorize(b, 'full', false, 'write', project, '{}', () => true)
  for (const part of ['添付', '索引']) {
    assert.equal(await edit(), true)
    s.submit('非公開で')
    s.finish('assistant', {
      hvc: 'change',
      intent: 'answer',
      requestId: s.request().id,
      questionId: s.request().reports.at(-1)!.id,
      context: '非公開で',
    })
    s.finish('assess', { hvc: 'plan', actions: [ask('Aの' + part + 'を公開しますか')] })
    assert.equal(await edit(), true)
  }
  assert.equal(s.request().reports.filter((r) => r.response === 'open').length, 1)
})

test('selecting only A for cancellation cannot silently broaden a review stop', () => {
  const s = twoProjects()
  s.finish('assistant', { hvc: 'delegate', targets: scopedTargets })
  s.finish('plan', { hvc: 'plan', actions: [start('A', 'required')] }, coordinator)
  s.finish('plan', { hvc: 'plan', actions: [start('B')] }, 'other-project')
  const text = 'Aのレビューだけ止めて'
  s.submit(text)
  s.finish('assistant', {
    hvc: 'change',
    intent: 'cancel',
    projects: [project],
    requestId: s.request().id,
    context: text,
  })
  assert.equal(
    s.jobs.some((x) => x.job.attempt.purpose === 'assess'),
    false,
  )
  assert.equal(s.request().reports.at(-1)?.kind, 'question')
  assert.equal(s.cancelled.length, 0)
  s.submit('Aのレビューのみ')
  s.finish('assistant', {
    hvc: 'change',
    intent: 'cancel',
    projects: [project],
    requestId: s.request().id,
    context: text,
    stopScope: 'reviews',
  })
  assert.equal(s.jobs.filter((x) => x.job.attempt.purpose === 'assess').length, 1)
  assert.match(s.running('assess', coordinator).job.prompt, /レビューだけ/)
  s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'reviews' }] }, coordinator)
  assert.equal(s.cancelled.length, 0)
  s.finish('work', done())
  s.finish('work', done())
  assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'review'))
})

for (const afterAnswer of [false, true])
  test(
    'a review cancellation cannot be promoted to an author stop, after clarification ' + afterAnswer,
    () => {
      const s = example()
      s.assign([start('A', 'required')])
      s.submit('レビューだけ止めて')
      s.finish('assistant', {
        hvc: 'change',
        intent: 'cancel',
        requestId: s.request().id,
        context: 'レビューだけ',
        stopScope: 'reviews',
      })
      if (afterAnswer) {
        s.finish('assess', {
          hvc: 'plan',
          actions: [
            {
              kind: 'ask',
              situation: 'どのレビューを中止しますか',
              choices: [
                { option: 'A', impact: 'Aを中止' },
                { option: '続行', impact: '中止しない' },
              ],
              recommendation: 'A',
              reason: '指定されたレビュー',
            },
          ],
        })
        s.submit('Aです')
        s.finish('assistant', {
          hvc: 'change',
          intent: 'answer',
          requestId: s.request().id,
          context: 'Aです',
          questionId: s.request().reports.at(-1)!.id,
        })
      }
      s.finish('assess', { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] })
      assert.equal(s.cancelled.length, 0)
      assert.equal(s.running('work').stopped, false)
      assert.ok(s.request().reports.at(-1)?.kind === 'question' || s.request().paused)
    },
  )

test('projectless handling closes only the specified Assistant selection, even after restart', () => {
  for (const hvc of ['answer', 'clarify'] as const) {
    const s = example()
    s.submit('もう一つの依頼')
    s.finish('assistant', { hvc: 'clarify', scope: 'project', text: 'どちらで？' })
    const other = s.request().id
    s.submit('dshのテストをしたい')
    s.finish('assistant', { hvc: 'clarify', scope: 'project', text: 'どのPJですか？' })
    const id = s.workflow.view().requests[1]!.id
    s.submit('deepseek harnes プロジェクトなしで')
    s.finish('assistant', { hvc, resolveProjectRequestId: id, text: 'DeepSeek Harnessの何を試しますか？' })
    s.restart()
    s.submit('はい')
    assert.deepEqual(
      s.workflow.view().requests.map((r) => r.id),
      [other],
    )
    assert.ok(!JSON.stringify(s.running('assistant').job.context).includes(id))
    s.finish('assistant', { hvc: 'answer', text: '目的を確認します。' })
    assert.ok(s.jobs.every((j) => j.job.attempt.purpose === 'assistant'))
  }
})

test('a pre-delivery correction keeps the exact amendment with its open project choice', () => {
  const s = example()
  s.submit('dshのテストをしたい')
  s.finish('assistant', { hvc: 'clarify', scope: 'project', text: 'どのPJですか？' })
  const requestId = s.request().id
  s.submit('deepseek harnes プロジェクトなしで')
  s.finish('assistant', { hvc: 'answer', text: 'dshを実行しますか？' })
  s.submit('はい')
  s.finish('assistant', { hvc: 'answer', text: 'コマンドの確認が必要です。' })
  const correction = 'dshってコマンドじゃないですが'
  s.submit(correction)
  s.finish('assistant', { hvc: 'change', intent: 'correct', requestId, context: '解釈を再確認します。' })
  assert.deepEqual(s.request().reports, [])
  s.submit('HVCで調べて')
  assert.ok(JSON.stringify(s.running('assistant').job.context).includes(correction))
  s.finish('assistant', { hvc: 'delegate', requestId, targets: [target()] })
  assert.ok(JSON.stringify(s.running('plan').job.context).includes(correction))
})

const constraints = '添付の設定を調べてください。編集は禁止です。'
const sample = { type: 'text' as const, name: '設定.txt', data: '許可された設定' }
const unrelated = { type: 'text' as const, name: '別件.txt', data: '別件だけの内容' }

test('a confirmed direct Coordinator plan sends the original conditions and file across restart', () => {
  for (const prior of [
    { hvc: 'clarify', text: 'この設定について調査しますか？' },
    { hvc: 'answer', text: 'この設定について調査しますか？', awaitingConfirmation: true },
  ] as const) {
    const s = example()
    s.submit('前回の無関係な相談', coordinator, [unrelated])
    s.finish('coordinator', { hvc: 'answer', text: '説明しました。' })
    s.submit(constraints, coordinator, [sample])
    s.finish('coordinator', prior)
    s.restart()
    s.submit('はい', coordinator)
    s.finish('coordinator', { hvc: 'plan', actions: [start()] })
    const work = s.running('work').job
    assert.deepEqual(work.files, [sample])
    assert.ok(JSON.stringify(work.context).includes(constraints))
    assert.ok(!JSON.stringify(work.context).includes('前回の無関係な相談'))
    assert.equal(s.request().origin.turnId, 2)
  }
})

test('two successive clarifications keep the initial file and both owner decisions after restart', () => {
  const s = example()
  s.submit(constraints, coordinator, [sample])
  s.finish('coordinator', { hvc: 'clarify', text: 'どちらの形式ですか？' })
  s.submit('両方', coordinator)
  s.finish('coordinator', { hvc: 'clarify', text: '既存のテストを使いますか？' })
  s.restart()
  s.submit('はい', coordinator)
  s.finish('coordinator', { hvc: 'plan', actions: [start()] })
  const work = s.running('work').job
  assert.deepEqual(work.files, [sample])
  assert.deepEqual(
    (work.context as { original: { text: string }[] }).original.map((i) => i.text),
    [constraints, '両方', 'はい'],
  )
})

test('starting a separate clarification never attaches the abandoned request to its answer', () => {
  const s = example()
  s.submit('別の相談', coordinator, [unrelated])
  s.finish('coordinator', { hvc: 'clarify', text: '最初の件を進めますか？' })
  s.submit(constraints, coordinator, [sample])
  s.finish('coordinator', { hvc: 'clarify', text: '今回の件を進めますか？', newRequest: true })
  s.submit('はい', coordinator)
  s.finish('coordinator', { hvc: 'plan', actions: [start()] })
  const work = s.running('work').job
  assert.deepEqual(work.files, [sample])
  assert.ok(!JSON.stringify(work.context).includes('別の相談'))
})

test('a plan may select just the prior owner request after a plain confirmation', () => {
  const s = example()
  s.submit(constraints, coordinator, [sample])
  s.finish('coordinator', { hvc: 'answer', text: 'この条件で進めますか？' })
  s.submit('はい', coordinator)
  s.finish('coordinator', {
    hvc: 'plan',
    sources: [{ turnId: 1, excerpts: [constraints], attachments: [0] }],
    actions: [start()],
  })
  assert.deepEqual(s.running('work').job.files, [sample])
})

test('direct plan sources select the exact earlier excerpts and attachments after an ordinary reply', () => {
  const s = example()
  s.submit('別件の相談です。' + constraints, coordinator, [unrelated, sample])
  s.finish('coordinator', { hvc: 'answer', text: '調査してよいですか？' })
  s.submit('はい', coordinator)
  assert.ok(JSON.stringify(s.running('coordinator').job.context).includes('設定.txt'))
  s.finish('coordinator', {
    hvc: 'plan',
    sources: [
      { turnId: 1, excerpts: [constraints], attachments: [1] },
      { turnId: 2, excerpts: ['はい'] },
    ],
    actions: [start()],
  })
  const work = s.running('work').job
  assert.deepEqual(work.files, [sample])
  assert.ok(JSON.stringify(work.context).includes(constraints))
  assert.ok(!JSON.stringify(work.context).includes('別件の相談です。'))
})

test('direct plan sources for a new task exclude the adjacent outstanding clarification', () => {
  const s = example()
  s.submit('前回の相談', coordinator, [unrelated])
  s.finish('coordinator', { hvc: 'clarify', text: '検討しますか？' })
  s.submit('新しい仕事を始めて', coordinator)
  s.finish('coordinator', {
    hvc: 'plan',
    actions: [start()],
    sources: [{ turnId: 2, excerpts: ['新しい仕事を始めて'] }],
  })
  assert.deepEqual(s.running('work').job.files, [])
  assert.ok(!JSON.stringify(s.running('work').job.context).includes('前回の相談'))
})

test('a confirmed direct plan only inherits a clarification in the same project thread and next turn', () => {
  const s = example()
  s.submit('最初の相談', coordinator, [unrelated])
  s.finish('coordinator', { hvc: 'clarify', text: '開始しますか？' })
  const elsewhere = s.add('other-coordinator', { role: 'coordinator', project: '/Projects/Other' })
  s.submit('別PJの依頼', elsewhere)
  s.finish('coordinator', { hvc: 'plan', actions: [start()] }, elsewhere)
  const other = s.running('work')
  assert.deepEqual(other.job.files, [])
  assert.ok(!JSON.stringify(other.job.context).includes('最初の相談'))
  s.submit('今回は保留します', coordinator)
  s.finish('coordinator', { hvc: 'answer', text: '了解しました。' }, coordinator)
  s.submit('新規の調査を始めて', coordinator)
  s.finish('coordinator', { hvc: 'plan', actions: [start()] }, coordinator)
  const direct = s.jobs.findLast((j) => j.job.attempt.purpose === 'work')!.job
  assert.deepEqual(direct.files, [])
  assert.ok(!JSON.stringify(direct.context).includes('最初の相談'))
})

test('direct plan sources reject a relayed turn or an invalid selection before creating a worker', () => {
  for (const invalid of ['relay', 'file', 'excerpt'] as const) {
    const s = example()
    s.submit('本人の依頼', coordinator, [sample])
    s.finish('coordinator', { hvc: 'answer', text: '確認しますか？' })
    if (invalid === 'relay')
      s.threads.get(coordinator)!.turns[0]!.relay = { from: 'assistant', requestId: 'relay' }
    s.submit('はい', coordinator)
    if (invalid === 'relay')
      assert.ok(!JSON.stringify(s.running('coordinator').job.context).includes(sample.name))
    s.finish('coordinator', {
      hvc: 'plan',
      sources: [
        {
          turnId: 1,
          excerpts: [invalid === 'excerpt' ? '別の原文' : '本人の依頼'],
          attachments: [invalid === 'file' ? 2 : 0],
        },
        { turnId: 2, excerpts: ['はい'] },
      ],
      actions: [start()],
    })
    assert.ok(!s.jobs.some((j) => j.job.attempt.purpose === 'work'))
  }
})

test('a projectless local clarification can ask about the task before any project request exists', () => {
  const s = example()
  s.submit('プロジェクトなしでdshを試したい')
  s.finish('assistant', { hvc: 'clarify', scope: 'local', text: '確かめたい動作は何ですか？' })
  assert.deepEqual(s.workflow.view().requests, [])
})
