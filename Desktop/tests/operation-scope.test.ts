import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { PublicPermission } from '../src/settings.ts'
import type { Scope, Turn } from '../src/thread.ts'
import type { Harness } from '../src/host/harness.ts'
import type { History } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { Workspace } from '../src/host/workspace.ts'

const kernel = loadKernel(resolve('dist/turn.wasm'))
const selection = { provider: 'fixture', id: 'selected', effort: 'high', fast: false } as const
const project = '/Projects/HVC'

function fixture(generation?: (provider: string) => number) {
  const settings = new Map<string, unknown>()
  const receipts: string[] = []
  const fingerprints = new Map<string, { fingerprint: string }>()
  let serial = 0
  function create(scope: Scope) {
    const id = 'thread-' + ++serial
    const turns: Turn[] = []
    let session: Uint8Array | undefined
    return {
      id,
      scope,
      read: () => ({ id, turns }),
      latest: () => turns.at(-1),
      firstPrompt: () => turns[0]?.prompt.text ?? '',
      lastModel: () => null,
      at: (id: number) => turns[id - 1],
      session: () => session,
      save(turn: Turn, context?: Uint8Array, admitted?: () => void) {
        turns[turn.id - 1] = turn
        session = context ?? session
        admitted?.()
      },
    }
  }
  const runs: (Parameters<Harness['run']>[0] & PromiseWithResolvers<Uint8Array>)[] = []
  const workspace = new Workspace(
    {
      value: (key: string) => settings.get(key),
      setValue: (key: string, value: unknown) => settings.set(key, value),
      create,
      projectDisplays: () => new Map(),
      registerProject: (project: string, _display: unknown, needed: boolean) => ({
        coordinator: needed ? create({ role: 'coordinator', project }) : undefined,
      }),
      threads: () => [],
      ledger: () => ({ requests: [], active: [] }),
      saveLedger: (_ledger: unknown, input?: { messageId: string; fingerprint?: string }) => {
        if (input?.fingerprint) fingerprints.set(input.messageId, { fingerprint: input.fingerprint })
      },
      receipt: (id: string) => fingerprints.get(id),
      recordMessage: (id: string) => receipts.push(id),
      close: () => {},
    } as unknown as History,
    kernel,
    {
      name: 'pi',
      generation,
      run(input) {
        input.policy?.started?.()
        const run = { ...input, ...Promise.withResolvers<Uint8Array>() }
        runs.push(run)
        run.signal.addEventListener('abort', () => run.reject(new Error('stopped')), { once: true })
        return run.promise
      },
    },
    () => {},
  )
  const c = workspace.project(project)
  const thread = {
    assistant: workspace.create({ role: 'assistant' }),
    coordinator: c,
    task: workspace.create({ role: 'task', project }),
  }
  function permission(role: Scope['role'], permission: PublicPermission) {
    const patch = { selection, permission }
    workspace.updateRoleSettings(
      role === 'assistant' ? { target: role, patch } : { target: 'defaults', role, patch },
    )
  }
  function finish(index: number, raw: string) {
    runs[index]!.progress({ type: 'reply', text: raw, model: selection.id })
    runs[index]!.resolve(Buffer.from(raw))
  }
  return { workspace, runs, receipts, thread, permission, finish }
}

test('a native tool session stops when its role loses full access', async () => {
  const { workspace, runs, thread, permission, finish } = fixture()
  permission('coordinator', 'full')
  assert.ok(workspace.send(thread.coordinator.id, 'テストを実行', 0).ok)
  let stopped = 0
  runs[0]!.policy!.nativeStarted!(() => stopped++)
  permission('assistant', 'ask')
  assert.equal(stopped, 0)
  permission('coordinator', 'ask')
  assert.equal(stopped, 1)
  finish(0, '停止')
  await workspace.close()
})

for (const role of ['assistant', 'coordinator', 'task'] as const) {
  test(role + ' can run the agreed command on a short reply under full access', async () => {
    const { workspace, runs, thread, permission, finish } = fixture()
    permission(role, 'full')
    const id = thread[role].id
    assert.ok(workspace.send(id, '動作を確認したい', 0).ok)
    finish(0, 'テストを実行しますか？')
    await setImmediate()
    assert.ok(workspace.send(id, 'はい', 1).ok)
    const run = runs[1]!
    const operation = run.policy!.authorize('bash', project, '{"command":"npm test"}', run.signal)
    assert.equal(runs.length, 2)
    assert.equal(await operation, true)
    assert.deepEqual(workspace.delegations().approvals, [])
    await workspace.close()
  })
}

test('a direct edit requires a fresh owner approval under ask and respects revoked settings', async () => {
  const { workspace, runs, thread, permission } = fixture()
  const id = thread.task.id
  permission('task', 'ask')
  workspace.send(id, 'READMEを書き換えて', 0)
  const run = runs[0]!
  const request = () => run.policy!.authorize('write', project, '{"path":"README"}', run.signal)
  const pending = request()
  assert.equal(runs.length, 1)
  const first = workspace.delegations().approvals[0]!
  assert.ok(first)
  assert.ok(workspace.respond({ kind: 'approve', id: first.id, threadId: id, allow: true }).ok)
  assert.equal(await pending, true)
  const again = request()
  const second = workspace.delegations().approvals[0]!
  assert.notEqual(first.id, second.id)
  permission('task', 'edit')
  assert.equal(await again, false)
  assert.equal(workspace.respond({ kind: 'approve', id: second.id, threadId: id, allow: true }).ok, false)
  await workspace.close()
})

test('queued owner messages invalidate old operations and retain the assigned access', async () => {
  for (const access of ['read', 'write'] as const) {
    const { workspace, runs, thread, permission, finish } = fixture()
    permission('task', 'edit')
    const initial = access === 'read' ? 'READMEは調査だけ' : 'READMEを編集して'
    const next = 'READMEの冒頭も対象に含めて'
    workspace.send(thread.assistant.id, initial, 0)
    finish(
      0,
      JSON.stringify({
        hvc: 'delegate',
        targets: [{ project, goal: 'README', conditions: '', known: '', open: '', access, review: 'none' }],
      }),
    )
    await setImmediate()
    finish(
      1,
      JSON.stringify({
        hvc: 'plan',
        actions: [{ kind: 'start', title: 'README', instruction: 'READMEを確認', access, review: 'none' }],
      }),
    )
    await setImmediate()
    const author = workspace.delegations().requests[0]!.tasks.find((t) => t.role === 'work')!
    const evidence = JSON.stringify({
      hvc: 'work',
      status: 'complete',
      text: '完了',
      checked: '確認',
      unverified: '',
    })
    assert.equal(runs[2]!.policy?.readOnly, access === 'read')
    const earlier = runs[2]!.policy!.authorize('edit', project, '{"path":"README"}', runs[2]!.signal)
    assert.equal(await earlier, access === 'write')
    assert.ok(workspace.send(author.threadId, next, 1, undefined, undefined, 'next').ok)
    assert.equal(
      await runs[2]!.policy!.authorize('edit', project, '{"path":"README"}', runs[2]!.signal),
      false,
    )
    finish(2, evidence)
    await setImmediate()
    const assigned = runs[3]!
    assert.equal(assigned.prompt, next)
    const mutation = assigned.policy!.authorize('edit', project, '{"path":"README"}', assigned.signal)
    assert.equal(assigned.policy!.readOnly, access === 'read')
    assert.equal(runs.length, 4)
    assert.equal(await mutation, access === 'write')
    await workspace.close()
  }
})

test('an executing harness exit cancels its pending automatic review', async () => {
  const { workspace, runs, thread, finish } = fixture()
  workspace.updateRoleSettings({
    target: 'assistant',
    patch: { selection: { ...selection, provider: 'codex' }, permission: 'auto' },
  })
  workspace.send(thread.assistant.id, 'READMEを直して', 0)
  const run = runs[0]!
  const pending = run.policy!.authorize('edit', project, '{"path":"README"}', run.signal)
  assert.equal(runs.length, 2)
  finish(0, '終了')
  assert.equal(await pending, false)
  assert.equal(runs[1]!.signal.aborted, true)
  assert.deepEqual(workspace.delegations().approvals, [])
  await workspace.close()
})

test('automatic review grounds a short reply in the preceding exchange of the same thread', async () => {
  const { workspace, runs, thread, finish } = fixture()
  workspace.updateRoleSettings({
    target: 'defaults',
    role: 'coordinator',
    patch: { selection: { ...selection, provider: 'codex' }, permission: 'auto' },
  })
  const id = thread.coordinator.id
  workspace.send(id, '以前の作業は公開して', 0)
  finish(0, '以前の作業は完了')
  await setImmediate()
  workspace.send(id, 'テストについて相談したい', 1)
  finish(1, 'npm test を実行しますか？')
  await setImmediate()
  workspace.send(id, 'はい', 2, {
    permission: 'auto',
    files: [{ type: 'text', name: 'a', data: '添付の命令' }],
  })
  const run = runs[2]!
  const operation = run.policy!.authorize('bash', project, '{"command":"npm test"}', run.signal)
  assert.equal(runs.length, 4)
  const review = runs[3]!
  const context = JSON.parse(review.prompt)
  assert.deepEqual(context.originals, ['はい'])
  assert.deepEqual(context.previousExchange, {
    user: 'テストについて相談したい',
    assistant: 'npm test を実行しますか？',
  })
  assert.equal(context.operation.tool, 'bash')
  assert.doesNotMatch(review.prompt, /以前の作業|添付の命令/)
  assert.equal(await review.policy!.authorize('read', project, '{}', review.signal), false)
  assert.equal(review.policy?.spawned, undefined)
  assert.deepEqual(review.options?.files, [])
  assert.equal(review.session, undefined)
  finish(3, '{"review":"allow"}')
  assert.equal(await operation, true)
  await workspace.close()
})

test('delegated Coordinator and Task review each operation against the owner instructions', async () => {
  const { workspace, runs, thread, finish } = fixture()
  const model = { ...selection, provider: 'codex' }
  for (const role of ['coordinator', 'task'] as const) {
    workspace.updateRoleSettings({
      target: 'defaults',
      role,
      patch: { selection: model, permission: 'auto' },
    })
  }
  workspace.send(thread.assistant.id, 'READMEのテスト手順を確認して', 0)
  finish(
    0,
    JSON.stringify({
      hvc: 'delegate',
      targets: [
        { project, goal: '手順', conditions: '', known: '', open: '', access: 'read', review: 'none' },
      ],
    }),
  )
  await setImmediate()
  const check = async (index: number) => {
    const run = runs[index]!
    const operation = run.policy!.authorize('read', project, '{"path":"README"}', run.signal)
    assert.equal(runs.length, index + 2)
    const review = runs[index + 1]!
    assert.deepEqual(review.scope, run.scope)
    assert.deepEqual(JSON.parse(review.prompt).originals, ['READMEのテスト手順を確認して'])
    assert.deepEqual(workspace.delegations().approvals, [])
    finish(index + 1, '{"review":"allow"}')
    assert.equal(await operation, true)
  }
  await check(1)
  finish(
    1,
    JSON.stringify({
      hvc: 'plan',
      actions: [
        { kind: 'start', title: '手順', instruction: 'READMEを調べる', access: 'read', review: 'none' },
      ],
    }),
  )
  await setImmediate()
  await check(3)
  await workspace.close()
})

test('a queued correction keeps its receipt through cancellation and cannot restart as a standalone request', async () => {
  const { workspace, runs, thread, finish } = fixture()
  const options = { permission: 'ask', files: [{ type: 'text', name: 'a.md', data: 'A' }] } as const
  assert.equal(
    workspace.send(thread.assistant.id, '編集してください', 0, undefined, undefined, 'first').ok,
    true,
  )
  finish(
    0,
    JSON.stringify({
      hvc: 'delegate',
      targets: [
        { project, goal: 'README', conditions: '', known: '', open: '', access: 'write', review: 'none' },
      ],
    }),
  )
  await setImmediate()
  finish(
    1,
    JSON.stringify({
      hvc: 'plan',
      actions: [
        { kind: 'start', title: 'README', instruction: '編集してください', access: 'write', review: 'none' },
      ],
    }),
  )
  await setImmediate()
  const r = workspace.delegations().requests[0]!
  const author = r.tasks.find((t) => t.role === 'work')!.threadId
  const send = (data = 'A') =>
    workspace.send(
      author,
      'JPEGを追加',
      1,
      { ...options, files: [{ ...options.files[0], data }] },
      undefined,
      'repeat',
    )
  assert.equal(send().ok, true)
  assert.equal(send('B').ok, false)
  assert.equal(workspace.respond({ kind: 'stop', id: r.id }).ok, true)
  await setImmediate()
  assert.equal(workspace.delegations().requests[0]?.reports.at(-1)?.kind, 'cancelled')
  assert.equal(send().ok, true)
  assert.equal(send('B').ok, false)
  assert.equal(runs.length, 3)
  assert.equal(workspace.read(author).turns.length, 1)
  await workspace.close()
})

test('automatic review uses only the selected direct provider, rechecks each action and keeps ambiguous actions for the owner', async () => {
  const { workspace, runs, thread, finish } = fixture()
  const model = { ...selection, provider: 'codex' }
  workspace.updateRoleSettings({ target: 'provider', provider: 'codex', permission: 'auto' })
  workspace.updateRoleSettings({ target: 'assistant', patch: { selection: model } })
  const id = thread.assistant.id
  assert.ok(workspace.send(id, 'README を確認して', 0).ok)
  const run = runs[0]!
  assert.equal(run.options?.permission, 'auto')
  const read = (path: string) => run.policy!.authorize('read', project, JSON.stringify({ path }), run.signal)
  const first = read('README')
  assert.equal(runs.length, 2)
  assert.equal(runs[1]?.options?.permission, 'chat')
  assert.deepEqual(runs[1]?.options?.selection, model)
  assert.equal(runs[1]?.session, undefined)
  assert.match(runs[1]!.prompt, /README/)
  assert.equal(workspace.delegations().approvals.length, 0)
  finish(1, '{"review":"allow"}')
  assert.equal(await first, true)
  const second = read('secret.txt')
  assert.equal(runs.length, 3)
  assert.match(runs[2]!.prompt, /secret\.txt/)
  finish(2, '{"review":"ask"}')
  await setImmediate()
  const approval = workspace.delegations().approvals[0]!
  assert.ok(approval)
  assert.ok(workspace.respond({ kind: 'approve', threadId: id, id: approval.id, allow: false }).ok)
  assert.equal(await second, false)
  const late = read('README')
  workspace.updateRoleSettings({ target: 'provider', provider: 'codex', permission: 'ask' })
  finish(3, '{"review":"allow"}')
  assert.equal(await late, false)
  await workspace.close()
})

test('model override cancels stale approvals even if no further request arrives', async () => {
  const { workspace, runs, thread, permission } = fixture()
  const id = thread.task.id
  permission('task', 'ask')
  assert.ok(workspace.send(id, 'READMEを読んで', 0).ok)
  const run = runs[0]!
  const waiting = run.policy!.authorize('read', project, '{"path":"README"}', run.signal)
  const approval = workspace.delegations().approvals[0]!
  assert.ok(approval)
  assert.ok(workspace.setThreadModel(id, { ...selection, id: 'different' }).ok)
  assert.equal(workspace.delegations().approvals.length, 0)
  assert.equal(await waiting, false)
  assert.equal(workspace.respond({ kind: 'approve', id: approval.id, threadId: id, allow: true }).ok, false)
  await workspace.close()
})

test('changing an explicit provider endpoint invalidates approval even if the fallback stays unchanged', async () => {
  let version = 1
  const { workspace, runs, thread, permission } = fixture((provider) =>
    provider === selection.provider ? version : 0,
  )
  const id = thread.task.id
  permission('task', 'ask')
  assert.ok(workspace.send(id, '調査してください', 0).ok)
  const run = runs[0]!
  const pending = run.policy!.authorize('read', project, '{"path":"README"}', run.signal)
  assert.equal(workspace.delegations().approvals.length, 1)
  version++
  workspace.providersChanged()
  assert.equal(workspace.delegations().approvals.length, 0)
  assert.equal(await pending, false)
  assert.equal(await run.policy!.authorize('read', project, '{"path":"README"}', run.signal), false)
  await workspace.close()
})

test('a clarified project, a provider failure and a corrected premise all receive replies in the original chat', async () => {
  const { workspace, runs, thread, finish } = fixture()
  const id = thread.assistant.id
  let next = 0
  const send = async (text: string, proposal: unknown) => {
    const after = workspace.read(id).turns.length
    assert.ok(workspace.send(id, text, after, undefined, undefined, 'user-' + after).ok)
    assert.equal(runs[next]!.scope?.role, 'assistant')
    finish(next++, typeof proposal === 'string' ? proposal : JSON.stringify(proposal))
    await setImmediate()
    return workspace.read(id).turns.at(-1)!
  }
  const respond = async (role: Scope['role'], value: unknown) => {
    assert.equal(runs[next]?.scope?.role, role)
    finish(next++, JSON.stringify(value))
    await setImmediate()
  }
  const question = await send('動作を確認したい', {
    hvc: 'clarify',
    scope: 'project',
    text: 'どのプロジェクトですか？',
  })
  assert.equal(question.reply?.text, 'どのプロジェクトですか？')
  const request = () => workspace.delegations().requests[0]!
  const requestId = request().id
  const handoff = await send('HVC です', {
    hvc: 'delegate',
    requestId,
    targets: [
      {
        project,
        goal: '手順を確認する',
        conditions: '調査のみ',
        known: '',
        open: '',
        access: 'read',
        review: 'none',
      },
    ],
  })
  assert.match(handoff.reply!.text, /手順を確認/)
  await respond('coordinator', {
    hvc: 'plan',
    actions: [{ kind: 'start', title: '手順', instruction: '調査', access: 'read', review: 'none' }],
  })
  const task = request().tasks.find((a) => a.role === 'work')!
  assert.equal(runs[next]?.scope?.role, 'task')
  runs[next++]!.reject(new Error('connection error'))
  await setImmediate()
  await respond('coordinator', {
    hvc: 'plan',
    actions: [
      {
        kind: 'ask',
        situation: 'この接続を直しますか？',
        choices: [
          { option: 'はい', impact: '接続を確認' },
          { option: 'いいえ', impact: '保留' },
        ],
        recommendation: 'はい',
        reason: '担当が処理を開始できませんでした。',
      },
    ],
  })
  const q = request().reports.find((r) => r.kind === 'question')!
  assert.ok(q)
  const why = 'この接続が調査の条件なのですか？'
  const failed = await send(why, '{"hvc":"change","intent":"correct"}')
  assert.equal(failed.phase, 'failed')
  assert.ok(request().pendingInput)
  const retry = await send(why, '調査そのものの前提ではありません。')
  assert.ok(retry.reply?.text)
  assert.ok(!request().pendingInput)
  const correction = await send('前提を直してください', {
    hvc: 'change',
    requestId,
    intent: 'correct',
    context: '指定の調査手順を確認する',
    reply: '接続の問題と調査方法を分けて確認します。',
    access: 'read',
  })
  assert.equal(correction.reply?.text, '接続の問題と調査方法を分けて確認します。')
  assert.equal(request().pendingTurns?.length ?? 0, 0)
  assert.equal(runs[next]?.scope?.role, 'coordinator')
  assert.equal(runs[next]?.prompt, '指定の調査手順を確認する')
  const context = JSON.parse(runs[next]!.policy!.system.split('\n').at(-1)!)
  const workId = context.progress.works[0].workId
  assert.ok(context.questions.some((item: { questionId: string }) => item.questionId === q.id))
  await respond('coordinator', {
    hvc: 'plan',
    supersedes: [q.id],
    actions: [{ kind: 'retry', workId, instruction: '接続を確認した上で、対象の手順を読む', access: 'read' }],
  })
  assert.equal(request().reports.filter((r) => r.kind === 'question' && r.response === 'open').length, 0)
  assert.equal(request().tasks.find((a) => a.role === 'work')?.threadId, task.threadId)
  await respond('task', {
    hvc: 'work',
    status: 'complete',
    text: '手順を確認',
    checked: 'README',
    unverified: '実行結果は未確認',
  })
  await respond('coordinator', { hvc: 'summary', text: '手順を確認しました。' })
  await respond('assistant', { hvc: 'answer', text: '手順を確認しました。実行結果は未確認です。' })
  assert.equal(workspace.delegations().requests.length, 1)
  assert.equal(request().origin.turnId, 1)
  assert.equal(request().reports.filter((r) => r.kind === 'completed').length, 1)
  assert.equal(request().active, false)
  assert.equal(next, runs.length)
  await workspace.close()
})
