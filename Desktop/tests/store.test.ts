import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  summarize,
  type CommandResult,
  type Phase,
  type Thread,
  type ThreadBridge,
  type ThreadSummary,
  type Turn,
  type TurnUpdate,
} from '../src/thread.ts'
import { closeTab, moveTab, openTab, restoreLayout } from '../src/ui/layout.ts'
import { ThreadStore } from '../src/ui/store.ts'

function turn(id: number, phase: Phase, text = '返信'): Turn {
  return {
    id,
    phase,
    error: null,
    agent: { harness: 'pi', model: 'fixture' },
    prompt: { role: 'user', text: '依頼 ' + id },
    reply: { role: 'assistant', text },
  }
}

function setup(
  summaries: ThreadSummary[],
  overrides: Partial<ThreadBridge> = {},
  saved = new Map<string, string>(),
) {
  let publish: (message: TurnUpdate) => void = () => assert.fail('No listener')
  const bridge: ThreadBridge = {
    async list() {
      return summaries
    },
    async read() {
      throw new Error('unexpected read')
    },
    async create() {
      throw new Error('unexpected create')
    },
    async send() {
      throw new Error('unexpected send')
    },
    async stop() {
      throw new Error('unexpected stop')
    },
    async search() {
      return []
    },
    onTurn(listener) {
      publish = listener
      return () => {}
    },
    ...overrides,
  }
  const store = new ThreadStore(bridge, {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      saved.set(key, value)
    },
    removeItem: (key) => {
      saved.delete(key)
    },
  })
  const disconnect = store.connect()
  const item = (id: string) => store.getSnapshot().items.find((item) => item.view.id === id)!
  return {
    store,
    saved,
    disconnect,
    item,
    emit: (threadId: string, turn: Turn) => publish({ threadId, turn }),
  }
}

test('restoring a layout ignores invalid entries and never resurrects intentionally closed tabs', () => {
  const ids = ['local', 'b', 'c', 'd']
  const fallback = restoreLayout(ids, null)
  assert.deepEqual(fallback.tabs, ['local'])
  for (const malformed of ['{', 'null', '{}', '{"tabs":"oops"}'])
    assert.deepEqual(restoreLayout(ids, malformed), fallback)
  const layout = restoreLayout(
    ids,
    JSON.stringify({
      tabs: ['b', 'ghost', 'b', 'local', 'c', null],
      selected: 'missing',
      grouping: 'unknown',
      closed: ['d', 'c', 'ghost', 'd'],
    }),
  )
  assert.deepEqual(layout, {
    tabs: ['b', 'local', 'c'],
    selected: 'b',
    closed: ['d'],
    overview: false,
    grouping: 'me',
  })
  const moved = moveTab(layout, 'b', 2)
  assert.deepEqual(moved.tabs, ['local', 'c', 'b'])
  assert.equal(moved.selected, 'b')
  assert.equal(moveTab(moved, 'b', Infinity), moved)
  const right = closeTab(openTab(moved, 'c'), 'c')
  assert.equal(right.selected, 'b')
  const left = closeTab(right, 'b')
  assert.equal(left.selected, 'local')
  const empty = restoreLayout(ids, JSON.stringify(closeTab(left, 'local')))
  assert.equal(empty.overview, true)
  assert.deepEqual(empty.tabs, [])
  assert.deepEqual(empty.closed, ['d', 'c', 'b', 'local'])
  assert.deepEqual(openTab(empty, 'b').tabs, ['b'])
})

test('two drafts with the same text stay independent across delayed acknowledgements and closing a tab', async () => {
  const ack = Promise.withResolvers<CommandResult>()
  const summaries = ['local', 'b'].map((id) => summarize(id, '', null))
  const calls: string[] = []
  const { store, item, saved } = setup(summaries, {
    async send(id, text, after) {
      calls.push(id)
      assert.equal(text, '同じ文')
      assert.equal(after, 0)
      return id === 'local' ? ack.promise : { ok: true }
    },
  })
  await setImmediate()
  store.edit('local', '同じ文')
  const sending = store.send('local')
  await store.send('local')
  store.edit('local', '次のメモ')
  store.open('b')
  store.edit('b', '同じ文')
  await store.send('b')
  store.edit('b', '別の依頼')
  store.close('local')
  assert.equal(item('local').pending, true)
  ack.resolve({ ok: true })
  await sending
  assert.deepEqual(calls, ['local', 'b'])
  assert.equal(item('local').pending, false)
  assert.equal(saved.get('draft'), '次のメモ')
  assert.equal(saved.get('b:draft'), '別の依頼')
  const restored = setup(summaries, {}, saved)
  await setImmediate()
  assert.equal(restored.store.getSnapshot().layout.selected, 'b')
  restored.store.reopen()
  assert.equal(restored.store.getSnapshot().layout.selected, 'local')
  assert.equal(restored.item('local').view.draft, '次のメモ')
  assert.equal(restored.item('b').view.draft, '別の依頼')
})

test('late events cannot rewind a finished turn during list or transcript reads', async () => {
  const read = Promise.withResolvers<Thread>()
  const list = [
    summarize('local', '題名', null, turn(1, 'running')),
    summarize('b', '別件', null, turn(1, 'completed')),
  ]
  let reads = 0
  const { store, emit, item } = setup(list, {
    read: async () => {
      reads++
      return read.promise
    },
  })
  emit('b', turn(1, 'running', '古い内容'))
  emit('local', turn(1, 'running', '途中'))
  await setImmediate()
  assert.equal(reads, 0)
  assert.equal(item('local').view.preview, '途中')
  assert.equal(item('b').view.state, 'attention')
  const loading = store.load('local')
  await store.load('local')
  assert.equal(reads, 1)
  emit('local', turn(1, 'answered', '確定'))
  emit('local', turn(1, 'running', '遅れた内容'))
  assert.equal(item('local').view.preview, '確定')
  emit('local', turn(1, 'completed', '確定'))
  read.resolve({ id: 'local', turns: [turn(1, 'running', '途中')] })
  await loading
  store.decide('local', 1, 'handled')
  emit('local', turn(1, 'running', '遅れた内容'))
  assert.deepEqual(item('local').turns, [turn(1, 'completed', '確定')])
  assert.equal(item('local').view.state, 'handled')
  store.decide('b', 1, 'later')
  emit('local', turn(2, 'running'))
  assert.equal(item('local').decision, null)
  assert.equal(item('b').view.state, 'later')
  store.undo()
  assert.equal(item('b').view.state, 'attention')
  assert.equal(item('local').view.state, 'running')
})

test('a closed thread receives status updates without keeping its pending transcript in memory', async () => {
  const read = Promise.withResolvers<Thread>()
  const { store, item, emit } = setup([summarize('local', '依頼', null, turn(1, 'running'))], {
    read: () => read.promise,
  })
  await setImmediate()
  const loading = store.load('local')
  store.close('local')
  emit('local', turn(1, 'completed'))
  read.resolve({ id: 'local', turns: [turn(1, 'completed')] })
  await loading
  assert.equal(item('local').turns, undefined)
  assert.equal(item('local').view.state, 'attention')
  assert.equal(store.getSnapshot().layout.overview, true)
  store.reopen()
  await store.load('local')
  assert.equal(item('local').turns?.length, 1)
})

test('an old overview draft becomes an Assistant draft without sending it or opening a work tab', async () => {
  const create = Promise.withResolvers<ThreadSummary>()
  const saved = new Map([['overview-draft', '依頼']])
  let calls = 0
  const { store, item } = setup(
    [summarize('local', '', '')],
    {
      create: async (scope) => {
        calls++
        assert.deepEqual(scope, { role: 'assistant' })
        return create.promise
      },
    },
    saved,
  )
  await setImmediate()
  store.edit('local', '前のメモ')
  store.overview()
  const pending = store.consult()
  await store.consult()
  create.resolve({ ...summarize('a', '', ''), scope: { role: 'assistant' } })
  await pending
  assert.equal(calls, 1)
  assert.equal(item('a').view.draft, '依頼')
  assert.equal(saved.get('draft'), '前のメモ')
  assert.ok(!saved.has('overview-draft'))
  assert.equal(store.getSnapshot().layout.chat, 'a')
  assert.deepEqual(store.getSnapshot().layout.tabs, ['local'])
  store.overview()
  await store.consult()
  assert.equal(calls, 1)
  assert.equal(item('a').error, '')
})

test('a snooze follows the reply, respects undo, and never wakes a later turn', async () => {
  const first = turn(1, 'completed')
  const summaries = ['local', 'b'].map((id) => summarize(id, id, null, first))
  const { store, saved, item, emit } = setup(summaries)
  await setImmediate()
  const at = Date.now() + 900_000
  assert.equal(store.decide('local', 1, { until: Date.now() - 1 }), false)
  assert.equal(store.decide('local', 1, { until: NaN }), false)
  assert.equal(store.decide('local', 1, { until: at }), true)
  store.open('b')
  store.close('local')
  store.decide('b', 1, 'later')
  store.decide('b', 1, { until: at + 60000 })
  store.undo()
  assert.equal(item('b').view.state, 'later')
  assert.equal(item('b').view.until, null)
  assert.equal(item('local').view.until, at)
  const again = setup(summaries, {}, saved)
  await setImmediate()
  assert.equal(again.item('local').view.until, at)
  assert.equal(again.item('b').view.until, null)
  assert.deepEqual(again.store.wakeDue(at - 1), [])
  assert.deepEqual(
    again.store.wakeDue(at).map((v) => v.id),
    ['local'],
  )
  assert.deepEqual(again.store.wakeDue(at + 1), [])
  assert.equal(again.item('local').view.state, 'attention')
  assert.equal(again.item('b').view.state, 'later')
  assert.equal(again.store.getSnapshot().layout.selected, 'b')
  assert.deepEqual(again.store.getSnapshot().layout.tabs, ['b'])
  emit('local', turn(2, 'running'))
  emit('local', turn(2, 'completed'))
  store.decide('local', 2, 'handled')
  assert.deepEqual(store.wakeDue(at + 100000), [])
  assert.equal(item('local').view.state, 'handled')
})

test('missed, invalid or unrelated deadlines cannot hide an unresolved failure after restart', async () => {
  const at = Date.now() + 600_000
  const ids = ['local', 'b', 'c', 'd', 'e', 'f']
  const saved = new Map([
    ['handled', 'snooze:1:' + (Date.now() - 1)],
    ['b:handled', 'snooze:1:bad'],
    ['c:handled', 'snooze:2:' + at],
    ['d:handled', 'snooze:1:' + at],
    ['e:handled', 'later:1'],
    ['f:handled', '1'],
  ])
  const { item, store } = setup(
    ids.map((id) => summarize(id, id, null, turn(1, 'failed'))),
    {},
    saved,
  )
  await setImmediate()
  assert.deepEqual(
    ids.map((id) => item(id).view.state),
    ['failed', 'failed', 'failed', 'later', 'later', 'handled'],
  )
  store.wakeDue(at)
  assert.equal(item('d').view.state, 'failed')
  assert.equal(item('e').view.state, 'later')
  assert.equal(item('f').view.state, 'handled')
})
