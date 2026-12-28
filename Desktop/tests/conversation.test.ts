import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { Conversation } from '../src/host/conversation.ts'
import { History } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { ConversationError, type Harness } from '../src/host/harness.ts'
import { MAX_INPUT, type Turn } from '../src/thread.ts'

const decide = loadKernel(resolve('dist/turn.wasm'))
const context = Buffer.from('completed-session')
function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hvc-history-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'history.sqlite')
}

function setup(db = new History(':memory:')) {
  const history = db.threads()[0]!
  const attempts: (Parameters<Harness['run']>[0] & PromiseWithResolvers<Uint8Array>)[] = []
  const harness: Harness = {
    name: 'pi',
    run(request) {
      const attempt = { ...request, ...Promise.withResolvers<Uint8Array>() }
      attempts.push(attempt)
      return attempt.promise
    },
  }
  const updates: Turn[] = []
  const chat = new Conversation(history, decide, harness, (turn) => updates.push(turn))
  return {
    attempts,
    updates,
    chat,
    history,
    close: async () => {
      await chat.close()
      db.close()
    },
    last: () => chat.read().turns.at(-1)!,
  }
}

test('admission is durable before a run, rejects duplicate sends, and separates reply from completion', async () => {
  const { chat, attempts, last, updates, close } = setup()
  for (const bad of ['', ' \n\t', 'a'.repeat(MAX_INPUT + 1), 123 as unknown as string]) {
    assert.equal(chat.send(bad, 0).ok, false)
  }
  assert.equal(chat.send('日本語\nと 🐝', 0).ok, true)
  assert.equal(last().prompt.text, '日本語\nと 🐝')
  assert.equal(chat.send('duplicate', 0).ok, false)
  assert.equal(chat.send('duplicate', 1).ok, false)
  assert.equal(attempts.length, 1)
  const a = attempts[0]!
  a.progress({ type: 'update', text: 'partial', model: 'test' })
  assert.equal(last().reply?.text, 'partial')
  a.progress({ type: 'reply', text: 'final', model: 'test' })
  assert.equal(last().phase, 'answered')
  assert.equal(chat.send('too early', 1).ok, false)
  a.resolve(context)
  await setImmediate()
  assert.equal(last().phase, 'completed')
  assert.equal(chat.stop(1).ok, false)
  assert.equal(chat.send('stale double click', 0).ok, false)
  assert.deepEqual(
    updates.map((turn) => turn.phase),
    ['running', 'running', 'answered', 'completed'],
  )
  assert.equal(last().reply?.text, 'final')
  await close()
})

test('a late reply, completion and stop for A cannot touch B, even when B is settling', async () => {
  const { chat, attempts, last, close } = setup()
  chat.send('A', 0)
  const a = attempts[0]!
  a.progress({ type: 'update', text: '途中', model: null })
  assert.equal(chat.stop(1).ok, true)
  assert.equal(a.signal.aborted, true)
  assert.equal(chat.stop(1).ok, false)
  chat.send('B', 1)
  const b = attempts[1]!
  a.progress({ type: 'reply', text: '遅い返答', model: null })
  assert.equal(last().reply, null)
  b.progress({ type: 'reply', text: 'Bの返答', model: null })
  a.resolve(Buffer.from('stale'))
  await setImmediate()
  assert.equal(chat.stop(1).ok, false)
  assert.equal(b.signal.aborted, false)
  assert.equal(last().phase, 'answered')
  assert.equal(last().reply?.text, 'Bの返答')
  b.resolve(context)
  await setImmediate()
  assert.equal(chat.read().turns[0]?.reply?.text, '途中')
  chat.send('C', 2)
  assert.deepEqual(Buffer.from(attempts[2]!.session!), context)
  attempts[2]!.reject(new ConversationError('接続に失敗しました'))
  await setImmediate()
  assert.equal(last().phase, 'failed')
  assert.equal(last().error, '接続に失敗しました')
  await close()
})

test('only the last successful session survives a failure, an interruption and a restart', async (t) => {
  const path = database(t)
  const { chat, attempts, last, close } = setup(new History(path))
  chat.send('first', 0)
  attempts[0]!.progress({ type: 'reply', text: 'reply', model: 'Pi test' })
  attempts[0]!.resolve(context)
  await setImmediate()
  chat.send('failure', 1)
  attempts[1]!.reject(new Error('secret from CLI'))
  await setImmediate()
  assert.doesNotMatch(last().error!, /secret/)
  chat.send('stop me', 2)
  const waiting = attempts[2]!
  waiting.signal.addEventListener('abort', () => waiting.reject(new Error()))
  await close()
  const restored = setup(new History(path))
  assert.deepEqual(
    restored.chat.read().turns.map((x) => x.phase),
    ['completed', 'failed', 'cancelled'],
  )
  assert.equal(restored.attempts.length, 0)
  assert.equal(restored.chat.send('follow-up', 3).ok, true)
  assert.deepEqual(Buffer.from(restored.attempts[0]!.session!), context)
  restored.attempts[0]!.resolve(Buffer.from('without reply'))
  await setImmediate()
  assert.equal(restored.last().phase, 'failed')
  await restored.close()
})

for (const phase of ['running', 'answered'] as const) {
  test('crash recovery marks ' + phase + ' interrupted without replaying a prompt', async (t) => {
    const path = database(t)
    const original = new History(path)
    original.threads()[0]!.save({
      id: 1,
      phase,
      prompt: { role: 'user', text: 'a' },
      agent: { harness: 'pi', model: null },
      reply: { role: 'assistant', text: 'b' },
      error: null,
    })
    original.close()
    const { attempts, last, close } = setup(new History(path))
    assert.equal(last().phase, 'cancelled')
    assert.equal(last().reply?.text, 'b')
    assert.equal(attempts.length, 0)
    await close()
  })
}

test('storage failure blocks dispatch and stops a live run before accepting another', async () => {
  const { chat, last, attempts, history, close } = setup()
  const save = history.save.bind(history)
  history.save = () => {
    throw new Error('disk full')
  }
  assert.equal(chat.send('not saved', 0).ok, false)
  assert.equal(attempts.length, 0)
  history.save = save
  chat.send('go', 0)
  history.save = () => {
    throw new Error('disk full')
  }
  const run = attempts[0]!
  run.progress({ type: 'update', text: 'partial', model: null })
  assert.equal(run.signal.aborted, true)
  assert.equal(last().phase, 'failed')
  run.reject(new Error())
  history.save = save
  assert.equal(chat.send('again', 1).ok, true)
  assert.equal(chat.read().turns[0]?.phase, 'failed')
  attempts[1]!.reject(new Error())
  await close()
})
