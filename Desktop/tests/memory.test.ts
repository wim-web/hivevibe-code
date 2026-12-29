import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import {
  memoryInstructions,
  ScopedMemory,
  type MemoryChange,
  type MemorySnapshot,
} from '../src/host/memory.ts'
import type { Scope } from '../src/thread.ts'

const wasm = new WebAssembly.Module(readFileSync(new URL('../dist/turn.wasm', import.meta.url)))
const exports = new WebAssembly.Instance(wasm).exports
const assistant: Scope = { role: 'assistant' }
const coordinator: Scope = { role: 'coordinator', project: '/registered/alpha' }
const task: Scope = { role: 'task', project: '/registered/alpha' }
const otherProject: Scope = { role: 'task', project: '/registered/beta' }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hvc-memory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const memory = new ScopedMemory(exports, root)
  const save = (scope: Scope, changes: MemoryChange[], basis = memory.read(scope)): MemorySnapshot => {
    const result = memory.compareAndSave(scope, basis, changes)
    assert.equal(result.ok, true)
    return result.snapshot
  }
  return { root, memory, save }
}

function readDetail(memory: ScopedMemory, scope: Scope, basis: MemorySnapshot, key: string, version: number) {
  const result = memory.readDetail(scope, basis, { key, version })
  assert.equal(result.ok, true)
  return result.detail
}

test('Coordinator and task share an index and Markdown details across host reloads', (t) => {
  const { root, memory, save } = fixture(t)
  const key = 'notifications'
  const topic = '通知の表示時間'
  const text = '通知は **4秒** で消す。'
  const initial = memory.read(coordinator)
  assert.deepEqual(initial.entries, [])
  const saved = save(task, [{ action: 'decide', key, topic, text }], initial)
  assert.deepEqual(memory.read(coordinator), saved)
  assert.deepEqual(memory.read(assistant).entries, [])
  assert.deepEqual(memory.read(otherProject).entries, [])

  const [folder] = readdirSync(root)
  assert.ok(folder)
  const index = readFileSync(join(root, folder, 'MEMORY.md'), 'utf8')
  assert.match(index, /## Decisions/)
  assert.match(index, /\[notifications\]\(notifications\.1\.md\) — 通知の表示時間/)
  assert.equal(readFileSync(join(root, folder, 'notifications.1.md'), 'utf8'), text)

  save(assistant, [{ action: 'decide', key, text: 'Use a personal timer.' }])
  save(otherProject, [{ action: 'decide', key, text: '6 seconds in beta.' }])
  const reopened = new ScopedMemory(exports, root)
  const restored = reopened.read(task)
  assert.deepEqual(restored, saved)
  assert.equal(readDetail(reopened, coordinator, restored, key, 1).text, text)
  assert.equal(
    readDetail(reopened, assistant, reopened.read(assistant), key, 1).text,
    'Use a personal timer.',
  )
  assert.equal(
    readDetail(reopened, otherProject, reopened.read(otherProject), key, 1).text,
    '6 seconds in beta.',
  )
  assert.match(memoryInstructions(restored), /通知の表示時間/)
  assert.doesNotMatch(memoryInstructions(restored), /4秒|personal timer|seconds in beta/)
})

test('a candidate is separate and every change to an active note requires reading its detail', (t) => {
  const { memory, save } = fixture(t)
  const key = 'notifications'
  const text = '4 seconds'
  const proposed = save(coordinator, [{ action: 'candidate', key, text }])
  assert.match(proposed.index, /## Candidates/)
  assert.doesNotMatch(proposed.index, /## Decisions|4 seconds/)

  const confirm = [{ action: 'confirm', key }] as const
  assert.deepEqual(memory.compareAndSave(task, proposed, confirm), {
    ok: false,
    reason: 'unread',
    snapshot: proposed,
  })
  const candidate = readDetail(memory, task, proposed, key, 1)
  assert.equal(candidate.status, 'candidate')
  assert.equal(candidate.text, text)
  const confirmed = save(task, [...confirm], proposed)
  assert.match(confirmed.index, /## Decisions/)
  assert.doesNotMatch(confirmed.index, /## Candidates/)
  assert.deepEqual(save(task, [{ action: 'candidate', key, text: '5 seconds?' }], confirmed), confirmed)
  assert.equal(
    memory.compareAndSave(task, confirmed, [{ action: 'decide', key, text: '5 seconds' }]).ok,
    false,
  )

  const correction = [{ action: 'correct', key, text: '6 seconds' }] as const
  assert.deepEqual(memory.compareAndSave(task, confirmed, correction), {
    ok: false,
    reason: 'unread',
    snapshot: confirmed,
  })
  assert.equal(readDetail(memory, coordinator, confirmed, key, 2).text, text)
  const corrected = save(coordinator, [...correction], confirmed)
  const forget = [{ action: 'forget', key }] as const
  assert.deepEqual(memory.compareAndSave(task, corrected, forget), {
    ok: false,
    reason: 'unread',
    snapshot: corrected,
  })
  assert.equal(readDetail(memory, task, corrected, key, 3).text, '6 seconds')
  const forgotten = save(task, [...forget], corrected)
  assert.deepEqual(forgotten.entries, [])
  assert.doesNotMatch(memoryInstructions(forgotten), /notifications|6 seconds/)
  assert.deepEqual(memory.readDetail(task, corrected, { key, version: 3 }), { ok: false, reason: 'conflict' })
})

test('same-note conflicts are atomic and survive forget, restore and host reload', (t) => {
  const { memory, root, save } = fixture(t)
  const key = 'notifications'
  const text = '4 seconds'
  const initial = memory.read(task)
  const original = save(task, [{ action: 'decide', key, text }], initial)
  assert.equal(readDetail(memory, task, original, key, 1).text, text)
  save(coordinator, [{ action: 'decide', key: 'tone', text: 'Neutral' }], initial)
  const forget = save(task, [{ action: 'forget', key }], original)
  const restored = save(coordinator, [{ action: 'decide', key, text }], forget)
  assert.deepEqual(memory.readDetail(task, original, { key, version: 1 }), { ok: false, reason: 'conflict' })
  assert.deepEqual(memory.readDetail(task, original, { key, version: 3 }), { ok: false, reason: 'invalid' })

  const conflict = memory.compareAndSave(task, original, [
    { action: 'decide', key: 'color', text: 'Blue' },
    { action: 'correct', key, text: '5 seconds' },
  ])
  assert.deepEqual(conflict, { ok: false, reason: 'conflict', snapshot: restored })
  assert.deepEqual(new ScopedMemory(exports, root).read(task), restored)

  const correction = [{ action: 'correct', key, text: '5 seconds' }] as const
  assert.equal(memory.compareAndSave(task, conflict.snapshot, correction).ok, false)
  assert.equal(readDetail(memory, task, conflict.snapshot, key, 3).text, text)
  const refreshed = save(task, [...correction], conflict.snapshot)
  assert.equal(readDetail(memory, task, refreshed, key, 4).text, '5 seconds')
})

test('invalid proposals and bases cannot modify any scope', (t) => {
  const { memory, root, save } = fixture(t)
  const key = 'editor'
  const text = 'Dark theme'
  const personal = save(assistant, [{ action: 'decide', key, text }])
  const project = memory.read(coordinator)
  const badChanges = [
    { action: 'decide', key: '../../assistant/editor', text },
    { action: 'decide', key: 'wrong\n', text },
    { action: 'decide', key, text: ' ' },
    { action: 'decide', key, text, scope: assistant },
    { action: 'decide', key, text, path: '/tmp/MEMORY.md' },
    { action: 'decide', key, text, version: 1 },
    { action: 'decide', key, text, topic: 'wrong\nsecond line' },
    { action: 'infer', key, text },
    { action: 'forget', key, text },
    { action: 'decide', key: 'valid', text },
  ]
  for (const change of badChanges) {
    assert.deepEqual(
      memory.compareAndSave(task, project, [{ action: 'decide', key: 'valid', text }, change]),
      {
        ok: false,
        reason: 'invalid',
        snapshot: project,
      },
    )
  }
  const proposed = [{ action: 'decide', key, text }]
  assert.deepEqual(memory.compareAndSave(assistant, project, proposed), {
    ok: false,
    reason: 'invalid',
    snapshot: project,
  })
  const forged = structuredClone(project)
  assert.deepEqual(memory.compareAndSave(task, forged, proposed), {
    ok: false,
    reason: 'invalid',
    snapshot: forged,
  })
  assert.deepEqual(memory.readDetail(task, personal, { key, version: 1 }), { ok: false, reason: 'invalid' })
  assert.deepEqual(memory.readDetail(assistant, structuredClone(personal), { key, version: 1 }), {
    ok: false,
    reason: 'invalid',
  })
  for (const target of [
    { key, version: 1, path: '/tmp/MEMORY.md' },
    { key, version: '1' },
    { key: '../../assistant/editor', version: 1 },
  ]) {
    assert.deepEqual(memory.readDetail(assistant, personal, target), { ok: false, reason: 'invalid' })
  }
  assert.deepEqual(memory.read(task), project)
  assert.deepEqual(memory.read(assistant), personal)
  assert.equal(readdirSync(root).length, 1)
})

test('a failed detail write leaves every published note readable at its old revision', (t) => {
  const { memory, root, save } = fixture(t)
  const original = save(assistant, [
    { action: 'decide', key: 'first', text: 'First decision' },
    { action: 'decide', key: 'second', text: 'Second decision' },
  ])
  const obstruction = join(root, 'assistant', 'second.2.md')
  mkdirSync(obstruction)
  const changes = [
    { action: 'correct', key: 'first', text: 'New first decision' },
    { action: 'correct', key: 'second', text: 'New second decision' },
  ] satisfies MemoryChange[]
  assert.equal(readDetail(memory, assistant, original, 'first', 1).text, 'First decision')
  assert.equal(readDetail(memory, assistant, original, 'second', 1).text, 'Second decision')
  assert.throws(() => memory.compareAndSave(assistant, original, changes), { code: 'EISDIR' })
  assert.deepEqual(new ScopedMemory(exports, root).read(assistant), original)

  rmSync(obstruction, { recursive: true })
  const repaired = save(assistant, changes, original)
  assert.equal(readDetail(memory, assistant, repaired, 'first', 2).text, 'New first decision')
  assert.equal(readDetail(memory, assistant, repaired, 'second', 2).text, 'New second decision')
})

test('the index gives the model a topic without injecting the note body', (t) => {
  const { memory, save } = fixture(t)
  save(task, [{ action: 'decide', key: 'notification-duration', text: 'Synthetic private body' }])
  const prompt = memoryInstructions(memory.read(coordinator))
  assert.match(prompt, /notification-duration/)
  assert.doesNotMatch(prompt, /Synthetic private body/)
})

test('legacy entries open on demand and broken unrelated details do not suppress the index', (t) => {
  const { memory, root, save } = fixture(t)
  const dir = join(root, 'assistant')
  mkdirSync(dir)
  const heads = [
    { key: 'inbox-filters', version: 1, status: 'decision' },
    { key: 'broken', version: 1, status: 'candidate' },
  ]
  writeFileSync(join(dir, 'MEMORY.md'), '<!-- hvc-memory/1 ' + JSON.stringify(heads) + ' -->\n# Memory\n')
  writeFileSync(join(dir, 'inbox-filters.1.md'), 'Old inbox filters')
  symlinkSync('inbox-filters.1.md', join(dir, 'broken.1.md'))

  const index = memory.read(assistant)
  assert.match(index.index, /\[inbox-filters\]\(inbox-filters\.1\.md\) — inbox filters/)
  assert.match(index.index, /## Candidates/)
  assert.equal(readDetail(memory, assistant, index, 'inbox-filters', 1).text, 'Old inbox filters')
  assert.deepEqual(memory.readDetail(assistant, index, { key: 'broken', version: 1 }), {
    ok: false,
    reason: 'unavailable',
  })
  const updated = save(assistant, [{ action: 'decide', key: 'reminders', text: 'Monday' }], index)
  assert.match(updated.index, /inbox-filters/)
  assert.equal(readDetail(memory, assistant, updated, 'reminders', 1).text, 'Monday')

  writeFileSync(join(dir, 'MEMORY.md'), 'Invalid header')
  assert.throws(() => memory.read(assistant), /Invalid memory index/)
})
