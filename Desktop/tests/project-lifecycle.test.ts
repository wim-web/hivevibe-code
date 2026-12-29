import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { Scope, Turn } from '../src/thread.ts'
import type { Ledger } from '../src/host/delegation-state.ts'
import type { Harness } from '../src/host/harness.ts'
import type { History, ProjectRecord, ThreadHistory } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { projectRegistration } from '../src/host/project-registration.ts'
import { Workspace } from '../src/host/workspace.ts'

type TestThread = Pick<
  ThreadHistory,
  | 'id'
  | 'scope'
  | 'readOnlyHistory'
  | 'read'
  | 'latest'
  | 'firstPrompt'
  | 'lastModel'
  | 'at'
  | 'session'
  | 'save'
>

function fakeHistory(project: string) {
  const values = new Map<string, unknown>()
  const projects = new Map<string, ProjectRecord>([
    [project, { display: { name: 'Legacy project', icon: 'book' }, detached: false }],
  ])
  const threads = new Map<string, TestThread>()
  let ledger: Ledger = { requests: [], active: [] }

  function thread(scope: Scope, snapshot?: Turn) {
    const id = 'thread-' + threads.size
    const turns = new Map<number, Turn>(snapshot ? [[snapshot.id, snapshot]] : [])
    let session: Uint8Array | undefined
    const history = {
      id,
      scope,
      readOnlyHistory: !!snapshot,
      read: () => ({ id, turns: [...turns.values()] }),
      latest: () => [...turns.values()].at(-1),
      firstPrompt: () => turns.get(1)?.prompt.text ?? '',
      lastModel: () => null,
      at: (turnId: number) => turns.get(turnId),
      session: () => session,
      save(turn: Turn, context?: Uint8Array, admitted?: () => void) {
        turns.set(turn.id, turn)
        session = context ?? session
        admitted?.()
      },
    }
    threads.set(id, history)
    return history
  }
  const coordinator = thread({ role: 'coordinator', project })
  const snapshot = thread(
    { role: 'task', project },
    {
      id: 1,
      phase: 'completed',
      agent: { harness: 'pi', model: null },
      prompt: { role: 'user', text: 'Imported history' },
      reply: null,
      error: null,
    },
  )
  const db = {
    value: (key: string) => values.get(key),
    setValue: (key: string, value: unknown) => values.set(key, value),
    projectDisplays: () => structuredClone(projects),
    threads: () => [...threads.values()],
    create: thread,
    registerProject(id: string, record: ProjectRecord, needsCoordinator: boolean) {
      projects.set(id, structuredClone(record))
      return { coordinator: needsCoordinator ? thread({ role: 'coordinator', project: id }) : undefined }
    },
    ledger: () => structuredClone(ledger),
    saveLedger: (state: Ledger) => {
      ledger = structuredClone(state)
    },
    recordMessage() {},
    search(query: string) {
      return [...threads.values()].flatMap((history) =>
        history
          .read()
          .turns.filter((turn) => turn.prompt.text.includes(query))
          .map((turn) => ({
            threadId: history.id,
            turnId: turn.id,
            text: turn.prompt.text,
          })),
      )
    },
    close() {},
  } as unknown as History
  return { db, coordinator: coordinator.id, snapshot: snapshot.id }
}

test('relink and detach preserve identity, settings, sessions, and read-only history', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hvc-project-lifecycle-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const original = join(home, 'original')
  const moved = join(home, 'moved')
  mkdirSync(original)
  mkdirSync(moved)
  symlinkSync(moved, join(home, 'alias'))
  const kernel = loadKernel(resolve('dist/turn.wasm'))
  const { db, coordinator, snapshot } = fakeHistory(original)
  const runs: (Parameters<Harness['run']>[0] & PromiseWithResolvers<Uint8Array>)[] = []
  const harness: Harness = {
    name: 'pi',
    run(request) {
      const job = { ...request, ...Promise.withResolvers<Uint8Array>() }
      request.signal.addEventListener('abort', () => job.reject(new Error('Stopped')), { once: true })
      runs.push(job)
      request.policy?.started?.()
      return job.promise
    },
  }
  const open = () => new Workspace(db, kernel, harness, () => {})
  async function finishLast(reply: string) {
    const job = runs.at(-1)!
    job.progress({ type: 'reply', text: reply, model: 'fixture' })
    job.resolve(Buffer.from(reply))
    await setImmediate()
  }

  const workspace = open()
  const registration = projectRegistration(workspace, { HOME: home, PATH: '' })
  t.after(() => workspace.close())
  const task = workspace.create({ role: 'task', project: original })
  const settings = {
    target: 'project',
    role: 'coordinator',
    project: original,
    patch: { instructions: 'Keep this' },
  } as const
  workspace.updateRoleSettings(settings)
  assert.equal(workspace.list().find(({ id }) => id === snapshot)?.readOnlyHistory, true)
  assert.equal(workspace.send(snapshot, 'read only', 1).ok, false)
  assert.equal(workspace.send(task.id, 'Initial task', 0).ok, true)
  assert.equal(runs.at(-1)?.policy?.directory, original)
  const update = { kind: 'update', project: original, name: 'Renamed', folder: '~/alias' } as const
  const detach = { kind: 'detach', project: original } as const
  assert.equal((await registration.manage(update)).ok, false)
  assert.equal((await registration.manage(detach)).ok, false)
  await finishLast('Existing session')

  const relinked = await registration.manage(update)
  assert.equal(relinked.ok && relinked.project, original)
  assert.deepEqual(relinked.ok && relinked.items.find(({ id }) => id === coordinator)?.projectDisplay, {
    name: 'Renamed',
    icon: 'book',
    folder: moved,
  })
  const fresh = await registration.add({ source: 'folder', input: original })
  assert.ok(fresh.ok && fresh.project !== original)
  const freshTask = workspace.create({ role: 'task', project: fresh.project })
  assert.equal(workspace.send(freshTask.id, 'Use the old location', 0).ok, true)
  assert.equal(runs.at(-1)?.policy?.directory, original)
  await finishLast('Other project')

  const removed = await registration.manage(detach)
  assert.ok(removed.ok)
  assert.ok(removed.items.some(({ id }) => id === freshTask.id))
  assert.ok(
    removed.items.every(({ scope }) => !scope || scope.role === 'assistant' || scope.project !== original),
  )
  assert.deepEqual(workspace.search('Initial task'), [])
  assert.throws(() => workspace.read(task.id))
  assert.equal(workspace.send(task.id, 'Stale send', 1).ok, false)
  assert.equal(workspace.stop(task.id, 1).ok, false)
  assert.throws(() => workspace.create({ role: 'task', project: original }), /Unknown project/)
  assert.throws(() => workspace.updateRoleSettings(settings), /Invalid settings/)
  assert.equal((await registration.manage(update)).ok, false)
  const assistant = workspace.create({ role: 'assistant' })
  assert.equal(workspace.send(assistant.id, 'Which projects are available?', 0).ok, true)
  assert.doesNotMatch(runs.at(-1)!.policy!.system, /Renamed/)
  await finishLast('Only the active project')
  await workspace.close()

  const restarted = open()
  t.after(() => restarted.close())
  assert.equal(
    restarted.list().some(({ id }) => id === task.id),
    false,
  )
  const revived = await projectRegistration(restarted, { HOME: home, PATH: '' }).add({
    source: 'folder',
    input: '~/alias',
  })
  assert.ok(revived.ok)
  assert.equal(revived.project, original)
  assert.equal(revived.openThreadId, coordinator)
  assert.equal(revived.items.find(({ id }) => id === snapshot)?.readOnlyHistory, true)
  assert.equal(restarted.read(snapshot).turns[0]?.prompt.text, 'Imported history')
  assert.equal(restarted.roleSettings().projects[original]?.coordinator?.instructions, 'Keep this')
  assert.equal(restarted.send(assistant.id, 'Which project is now linked?', 1).ok, true)
  const current = JSON.parse(runs.at(-1)!.policy!.system.split('\n').at(-1)!)
  assert.equal(current.projects.find((item: { project: string }) => item.project === original).folder, moved)
  await finishLast('Current folder verified')
  assert.equal(restarted.send(task.id, 'Continue same task', 1).ok, true)
  assert.equal(runs.at(-1)?.policy?.directory, moved)
  assert.equal(Buffer.from(runs.at(-1)!.session!).toString(), 'Existing session')
  await finishLast('Continued')
})
