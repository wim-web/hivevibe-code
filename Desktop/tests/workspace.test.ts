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
