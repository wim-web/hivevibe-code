import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { TurnUpdate } from '../src/thread.ts'
import type { Harness } from '../src/host/harness.ts'
import { History } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { Workspace } from '../src/host/workspace.ts'

const decide = loadKernel(resolve('dist/turn.wasm'))
function pathFor(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hvc-parallel-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return join(dir, 'history.sqlite')
}

function start(path: string) {
  const runs: (Parameters<Harness['run']>[0] & PromiseWithResolvers<Uint8Array>)[] = []
  const updates: TurnUpdate[] = []
  const workspace = new Workspace(
    new History(path),
    decide,
    {
      name: 'pi',
      run(request) {
        const job = { ...request, ...Promise.withResolvers<Uint8Array>() }
        runs.push(job)
        request.policy?.started?.()
        return job.promise
      },
    },
    (event) => updates.push(event),
  )
  async function finish(index: number, value: string) {
    const run = runs[index]!
    run.progress({ type: 'reply', text: value, model: 'fixture' })
    run.resolve(Buffer.from(value))
    await setImmediate()
  }
  return { workspace, runs, updates, finish }
}

test('three independent Turn 1s support targeted cancellation, late notifications and out-of-order replies', async (t) => {
  const db = pathFor(t)
  const { workspace: w, runs, updates, finish } = start(db)
  const ids = ['local', w.create().id, w.create().id]
  for (const id of ids) {
    assert.equal(w.send(id, 'hello ' + id, 0).ok, true)
    assert.equal(w.send(id, 'again', 1).ok, false)
  }
  assert.equal(runs.length, 3)
  assert.ok(runs.every((r) => !r.session))
  assert.throws(() => w.stop('unknown', 1), /Unknown thread/)
  runs[1]!.progress({ type: 'update', text: 'B partial', model: 'fixture' })
  assert.equal(w.stop(ids[1]!, 1).ok, true)
  assert.deepEqual(
    runs.map((x) => x.signal.aborted),
    [false, true, false],
  )
  assert.equal(w.send(ids[1]!, 'B retry', 1).ok, true)
  await finish(1, 'B stale')
  assert.equal(w.read(ids[1]!).turns[0]?.reply?.text, 'B partial')
  assert.equal(w.read(ids[1]!).turns[1]?.reply, null)
  await finish(2, 'C success')
  await finish(0, 'A success')
  await finish(3, 'B success')
  assert.deepEqual(
    updates.filter((x) => x.turn.phase === 'completed').map((x) => x.threadId),
    [ids[2], ids[0], ids[1]],
  )
  assert.deepEqual(
    w.list().map((x) => x.preview),
    ['A success', 'B success', 'C success'],
  )
  assert.deepEqual(
    w.search('A SUCCESS').map((x) => x.threadId),
    ['local'],
  )
  await w.close()

  const again = start(db)
  assert.deepEqual(
    again.workspace.list().map((x) => x.id),
    ids,
  )
  assert.equal(again.runs.length, 0)
  for (const info of again.workspace.list()) {
    assert.ok(again.workspace.send(info.id, 'continue', info.lastId).ok)
  }
  assert.deepEqual(
    again.runs.map((x) => Buffer.from(x.session!).toString()),
    ['A success', 'B success', 'C success'],
  )
  for (const job of again.runs) job.signal.addEventListener('abort', () => job.reject(new Error()))
  await again.workspace.close()
  const final = start(db)
  assert.deepEqual(
    final.workspace.list().map((x) => x.phase),
    ['cancelled', 'cancelled', 'cancelled'],
  )
  assert.equal(final.runs.length, 0)
  await final.workspace.close()
})

test('single-thread preview upgrades once with the original messages, session and interruption marker', async (t) => {
  const path = pathFor(t)
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE turns(id INTEGER PRIMARY KEY,phase TEXT,model TEXT,prompt TEXT,reply TEXT,error TEXT);
    CREATE TABLE context(id INTEGER PRIMARY KEY CHECK(id=1),session BLOB NOT NULL);
    INSERT INTO turns VALUES(1,'completed','pi-1','前の相談','前の返答',NULL);
    INSERT INTO turns VALUES(2,'running','pi-1','続き','未完了',NULL);
  `)
  legacy.prepare('INSERT INTO context VALUES(1,?)').run(Buffer.from('original session'))
  legacy.close()
  const { workspace: w, runs, finish } = start(path)
  assert.equal(runs.length, 0)
  assert.equal(w.list().length, 1)
  assert.deepEqual(
    w.read('local').turns.map((t) => t.phase),
    ['completed', 'cancelled'],
  )
  assert.equal(w.read('local').turns[0]?.reply?.text, '前の返答')
  assert.equal(w.read('local').turns[1]?.reply?.text, '未完了')
  const newId = w.create().id
  w.send(newId, '新規', 0)
  w.send('local', '再開', 2)
  assert.equal(runs[0]?.session, undefined)
  assert.equal(Buffer.from(runs[1]!.session!).toString(), 'original session')
  await finish(0, 'new session')
  await finish(1, 'continued session')
  await w.close()
  const second = start(path)
  assert.equal(second.workspace.read('local').turns.length, 3)
  assert.equal(second.workspace.read(newId).turns.length, 1)
  second.workspace.send('local', 'next', 3)
  assert.equal(Buffer.from(second.runs[0]!.session!).toString(), 'continued session')
  await second.finish(0, 'done')
  await second.workspace.close()
  const check = new DatabaseSync(path, { readOnly: true })
  assert.equal(check.prepare('SELECT count(*) AS n FROM turns').get()?.n, 2)
  check.close()
})

test('an incomplete migration rolls back and never overwrites old data', (t) => {
  const path = pathFor(t)
  const db = new DatabaseSync(path)
  db.exec(
    "CREATE TABLE turns(id INTEGER PRIMARY KEY,phase TEXT,model TEXT,prompt TEXT,reply TEXT,error TEXT); INSERT INTO turns VALUES(1,'completed',NULL,'相談','回答',NULL)",
  )
  assert.throws(() => new History(path))
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 0)
  assert.equal(db.prepare('SELECT reply FROM turns').get()?.reply, '回答')
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='threads'").get(), undefined)
  db.close()
})

test('search returns the latest matching turn of each conversation even after 200 hits in one', (t) => {
  const db = new History(pathFor(t))
  t.after(() => db.close())
  const a = db.threads()[0]!
  const b = db.create()
  for (const thread of [a, b]) {
    for (let id = 1; id <= (thread === a ? 205 : 2); id++) {
      thread.save({
        id,
        phase: 'cancelled',
        agent: { harness: 'pi', model: null },
        prompt: { role: 'user', text: id % 2 ? 'ABC ' + id : '普通の依頼' },
        reply: { role: 'assistant', text: '途中' },
        error: null,
      })
    }
  }
  const hits = db.search('abc')
  assert.equal(hits.length, 2)
  assert.equal(hits.find((h) => h.threadId === a.id)?.turnId, 205)
  assert.equal(hits.find((h) => h.threadId === b.id)?.turnId, 1)
  assert.deepEqual(
    db
      .search('途中')
      .map((h) => h.turnId)
      .sort((a, b) => a - b),
    [2, 205],
  )
  assert.deepEqual(db.search('  '), [])
})

test('a projectless Assistant and a confirmed Coordinator task survive a real SQLite restart', async (t) => {
  const db = pathFor(t)
  const first = start(db)
  const assistant = first.workspace.create({ role: 'assistant' }).id
  const coordinator = first.workspace.project(join(tmpdir(), 'fixture')).id
  assert.ok(first.workspace.send(assistant, 'dshのテストをしたい', 0).ok)
  await first.finish(0, JSON.stringify({ hvc: 'clarify', scope: 'project', text: '対象は？' }))
  const pending = first.workspace.delegations().requests[0]!
  assert.ok(first.workspace.send(assistant, 'DeepSeek Harness、プロジェクトなしで', 1).ok)
  await first.finish(
    1,
    JSON.stringify({ hvc: 'answer', text: 'ここで確認します', resolveProjectRequestId: pending.id }),
  )
  const files = [{ name: 'sample.txt', type: 'text' as const, data: 'テスト対象' }]
  assert.ok(first.workspace.send(coordinator, '添付をテスト。編集は禁止', 0, { files, permission: 'ask' }).ok)
  await first.finish(2, JSON.stringify({ hvc: 'clarify', text: 'どのテストですか？' }))
  assert.ok(first.workspace.send(coordinator, '単体テスト', 1).ok)
  await first.finish(3, JSON.stringify({ hvc: 'clarify', text: '両方ですか？' }))
  await first.workspace.close()

  const next = start(db)
  assert.deepEqual(next.workspace.delegations().requests, [])
  assert.ok(next.workspace.send(coordinator, 'はい', 2).ok)
  await next.finish(
    0,
    JSON.stringify({
      hvc: 'plan',
      actions: [{ kind: 'start', title: '確認', instruction: '単体テスト', access: 'read', review: 'none' }],
    }),
  )
  const work = next.runs[1]!
  assert.equal(work.scope?.role, 'task')
  assert.deepEqual(work.options?.files, files)
  assert.match(work.policy!.turnContext!, /添付をテスト。編集は禁止/)
  assert.doesNotMatch(work.policy!.turnContext!, /DeepSeek/)
  assert.doesNotMatch(work.policy!.system, /添付をテスト。編集は禁止|DeepSeek/)
  assert.equal(work.policy!.readOnly, true)
  await next.finish(
    1,
    JSON.stringify({ hvc: 'work', status: 'complete', text: '成功', checked: '両方', unverified: '' }),
  )
  await next.finish(2, JSON.stringify({ hvc: 'summary', text: '両方成功' }))
  assert.equal(next.workspace.delegations().requests[0]?.reports.at(-1)?.kind, 'completed')
  await next.workspace.close()
})

test('consultations and work retain their own scope, options and attachments on restart', async (t) => {
  const db = pathFor(t)
  const { workspace: w, runs, finish } = start(db)
  const folder = join(tmpdir(), 'Project')
  assert.throws(() => w.create({ role: 'task', project: folder }), /Unknown project/)
  const coordinator = w.project(folder)
  assert.equal(w.project(folder).id, coordinator.id)
  const task = w.create({ role: 'task', project: folder })
  const assistant = w.create({ role: 'assistant' })
  const selection = { provider: 'openai-codex', id: 'gpt-fixture', effort: 'high', fast: true }
  const options = {
    permission: 'ask',
    selection,
    files: [{ name: 'note.md', type: 'text', data: 'abc' }],
  } as const
  const request = { ...options, files: [...options.files] }
  assert.equal(w.send(assistant.id, '', 0, request).ok, true)
  assert.deepEqual(runs[0]?.options, request)
  assert.deepEqual(runs[0]?.scope, { role: 'assistant' })
  await finish(0, 'ok')
  assert.equal(
    w.send(task.id, 'hello', 0, { ...request, selection: { ...selection, id: '--bad' } }).ok,
    false,
  )
  assert.equal(w.send(task.id, 'hello', 0, { ...request, files: Array(9).fill(options.files[0]) }).ok, true)
  await finish(1, 'accepted')
  await w.close()
  const next = start(db)
  const roles = next.workspace.list().map((t) => t.scope)
  assert.deepEqual(roles, [
    undefined,
    { role: 'coordinator', project: folder },
    { role: 'task', project: folder },
    { role: 'assistant' },
  ])
  assert.deepEqual(next.workspace.read(assistant.id).turns[0]?.options, request)
  assert.equal(next.workspace.list().at(-1)?.firstPrompt, 'note.md')
  assert.equal(next.workspace.read(coordinator.id).turns.length, 0)
  await next.workspace.close()
})

test('a saved failure, its answered resend and a later correction survive restart without double delivery', async (t) => {
  const path = pathFor(t)
  const initial = start(path)
  const project = resolve(path, '..')
  const coordinator = initial.workspace.project(project)
  const assistant = initial.workspace.create({ role: 'assistant' }).id
  assert.ok(initial.workspace.send(assistant, 'README の手順を確認して', 0).ok)
  await initial.finish(
    0,
    JSON.stringify({
      hvc: 'delegate',
      targets: [
        {
          project,
          goal: '手順を調べる',
          conditions: '',
          known: '',
          open: '',
          access: 'read',
          review: 'none',
        },
      ],
    }),
  )
  const receipt = initial.workspace.read(assistant).turns[0]!
  assert.equal(receipt.phase, 'completed')
  assert.ok(receipt.reply?.text.includes('手順を調べる'))
  assert.equal(initial.runs[1]?.scope?.role, 'coordinator')
  await initial.finish(
    1,
    JSON.stringify({
      hvc: 'plan',
      actions: [
        {
          kind: 'ask',
          situation: '接続の修復が必要ですか？',
          choices: [
            { option: '修復', impact: '接続を調べる' },
            { option: '保留', impact: '接続を変更しない' },
          ],
          recommendation: '保留',
          reason: '確認待ち',
        },
      ],
    }),
  )
  const request = initial.workspace.delegations().requests[0]!
  const question = request.reports.find((r) => r.kind === 'question')!
  const why = 'README の調査に接続は必要？'
  assert.ok(initial.workspace.send(assistant, why, 1, undefined, undefined, 'attempt').ok)
  await initial.finish(2, '{"hvc":"change"}')
  assert.ok(initial.workspace.delegations().requests[0]!.pendingInput)
  await initial.workspace.close()

  const retry = start(path)
  assert.equal(retry.runs.length, 0)
  assert.equal(retry.workspace.read(assistant).turns[1]!.phase, 'failed')
  assert.ok(retry.workspace.send(assistant, why, 2, undefined, undefined, 'retry').ok)
  await retry.finish(0, '調査そのものには不要です。')
  assert.equal(retry.workspace.delegations().requests[0]!.pendingInput, false)
  await retry.workspace.close()

  const continued = start(path)
  const correction = '前提を訂正して調査だけ続けて'
  const sendCorrection = () =>
    continued.workspace.send(assistant, correction, 3, undefined, undefined, 'correction')
  assert.equal(continued.runs.length, 0)
  assert.ok(sendCorrection().ok)
  await continued.finish(
    0,
    JSON.stringify({
      hvc: 'change',
      requestId: request.id,
      intent: 'correct',
      context: 'README を調査する',
      reply: '  ',
    }),
  )
  assert.ok(sendCorrection().ok)
  assert.equal(continued.runs.length, 2)
  assert.equal(continued.runs[1]!.scope?.role, 'coordinator')
  assert.equal(continued.runs[1]!.prompt, 'README を調査する')
  assert.equal(continued.workspace.read(coordinator.id).turns.length, 2)
  await continued.finish(
    1,
    JSON.stringify({
      hvc: 'plan',
      supersedes: [question.id],
      actions: [
        { kind: 'start', title: '調査', instruction: 'README を読む', access: 'read', review: 'none' },
      ],
    }),
  )
  await continued.finish(
    2,
    JSON.stringify({
      hvc: 'work',
      status: 'complete',
      text: '調査しました。',
      checked: 'README',
      unverified: '',
    }),
  )
  await continued.finish(3, JSON.stringify({ hvc: 'summary', text: '確認済みです。' }))
  await continued.finish(4, '手順を確認しました。')
  await continued.workspace.close()

  const saved = start(path)
  const turns = saved.workspace.read(assistant).turns
  assert.deepEqual(
    turns.map((turn) => turn.phase),
    ['completed', 'failed', 'completed', 'completed'],
  )
  assert.ok(turns[0]!.reply?.text.includes('手順を調べる'))
  assert.ok(turns[3]!.reply?.text.includes('README を調査する'))
  const result = saved.workspace.delegations().requests[0]!
  assert.equal(result.id, request.id)
  assert.equal(result.origin.turnId, 1)
  assert.equal(result.reports.filter((r) => r.kind === 'completed').length, 1)
  assert.equal(result.reports.find((r) => r.id === question.id)?.response, 'handled')
  assert.equal(saved.runs.length, 0)
  await saved.workspace.close()
})
