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

for (const invoked of [false, true]) {
  const route = invoked ? 'invocation' : 'regular'
  const raw = (body: string) => (invoked ? JSON.stringify({ body }) : body)
  const invocation = invoked
    ? {
        policy: { system: '', readOnly: true, authorize: async () => false },
        admitted() {},
        projectReply: (text: string): string => JSON.parse(text).body,
        onHarnessExit() {},
      }
    : undefined

  test(route + ' blank final reply fails visibly and preserves the preceding session', async () => {
    const { chat, attempts, last, updates, close } = setup()
    chat.send('first', 0)
    attempts[0]!.progress({ type: 'reply', text: 'first reply', model: null })
    attempts[0]!.resolve(context)
    await setImmediate()
    chat.send('again', 1, undefined, invocation)
    const attempt = attempts[1]!
    attempt.progress({ type: 'update', text: 'partial', model: null })
    attempt.progress({ type: 'reply', text: raw(' \t\u3000\uFEFF'), model: null })
    attempt.resolve(Buffer.from('blank-session'))
    await setImmediate()
    assert.equal(last().phase, 'failed')
    assert.ok(last().error?.trim())
    assert.ok(updates.filter((turn) => turn.id === 2).every((turn) => turn.phase !== 'answered'))
    assert.deepEqual(Buffer.from(chat.session()!), context)
    await close()
  })
}

test('a blank duplicate preserves the accepted regular reply', async () => {
  const { chat, attempts, last, close } = setup()
  chat.send('first', 0)
  const attempt = attempts[0]!
  attempt.progress({ type: 'reply', text: '  内容 🐝 ', model: 'first' })
  attempt.progress({ type: 'reply', text: '', model: 'second' })
  attempt.resolve(context)
  await setImmediate()
  assert.equal(last().reply?.text, '  内容 🐝 ')
  assert.equal(last().agent.model, 'first')
  assert.equal(last().phase, 'completed')
  assert.deepEqual(Buffer.from(chat.session()!), context)
  await close()
})

for (const latest of ['corrected answer', '']) {
  test('an invocation uses only its latest projection: ' + JSON.stringify(latest), async () => {
    const { chat, attempts, last, close } = setup()
    const projected: string[] = []
    chat.send('steered', 0, undefined, {
      policy: { system: '', readOnly: true, authorize: async () => false },
      admitted() {},
      projectReply(raw) {
        projected.push(raw)
        return raw
      },
      onHarnessExit() {},
    })
    const attempt = attempts[0]!
    attempt.progress({ type: 'reply', text: 'old answer', model: null })
    attempt.progress({ type: 'reply', text: latest, model: null })
    assert.deepEqual(projected, [])
    attempt.resolve(context)
    await setImmediate()
    assert.equal(last().reply?.text, latest || undefined)
    assert.equal(last().phase, latest ? 'completed' : 'failed')
    if (!latest) assert.equal(chat.session(), undefined)
    assert.deepEqual(projected, [latest])
    await close()
  })
}

test('settlement rejects an answered turn whose current reply has become blank', async () => {
  const { chat, attempts, last, close } = setup()
  chat.send('question', 0)
  const attempt = attempts[0]!
  attempt.progress({ type: 'reply', text: 'original', model: null })
  const answered = chat.at(1)!
  assert.equal(answered.phase, 'answered')
  answered.reply!.text = '\u3000'
  attempt.resolve(context)
  await setImmediate()
  assert.equal(last().phase, 'failed')
  assert.ok(last().error?.trim())
  assert.equal(chat.session(), undefined)
  await close()
})

test('scoped progress reaches an open or reopened transcript while the final decision stays private', async () => {
  const { chat, attempts, updates, last, history, close } = setup()
  const projected: string[] = []
  const decision = JSON.stringify({
    memory: [{ text: 'private-decision } "quoted"' }],
    hvc: 'answer',
    text: '調査しました。',
  })
  chat.send('調査して', 0, undefined, {
    policy: { system: 'private-policy', readOnly: true, authorize: async () => false },
    admitted() {},
    projectReply(raw) {
      projected.push(raw)
      return JSON.parse(raw).text
    },
    onHarnessExit() {},
  })
  const startedAt = last().live?.startedAt
  assert.equal(typeof startedAt, 'number')
  const attempt = attempts[0]!
  const text = 'ファイルを探します。\n\n設定も確認します。'
  attempt.progress({ type: 'update', text, model: 'codex', activity: 'rg --files' })
  assert.deepEqual(last().live, { startedAt, text, activity: 'rg --files' })
  assert.equal(updates.at(-1)?.live?.activity, 'rg --files')
  assert.equal(last().agent.model, 'codex')
  assert.equal(history.latest()?.live, undefined)
  assert.equal(history.latest()?.reply, null)
  for (const sample of [
    '呼び出しは { value } を返します。',
    '```ts\nconst f = () => {\n  return { ok: true }\n}\n```\n続きです。',
    '~~~sh\n{ echo test; }\n~~~',
    '```json\n{"nested": {"text": "} \\\""}}\n```',
    '{"settings":true}\n\nこの設定を使います。',
  ]) {
    const markdown = text + '\n\n' + sample
    attempt.progress({ type: 'update', text: markdown, model: 'codex' })
    assert.equal(last().live?.text, markdown)
  }
  for (const envelope of [decision, '```json\n' + decision + '\n```']) {
    for (let length = 1; length <= envelope.length; length++) {
      attempt.progress({ type: 'update', text: text + '\n\n' + envelope.slice(0, length), model: 'codex' })
      assert.equal(last().live?.text, text)
      assert.equal(last().live?.activity, undefined)
      assert.equal(last().reply, null)
    }
  }
  attempt.progress({ type: 'reply', text: decision, model: 'codex' })
  assert.deepEqual(projected, [])
  assert.equal(last().phase, 'running')
  attempt.resolve(context)
  await setImmediate()
  assert.deepEqual(projected, [decision])
  assert.equal(last().reply?.text, '調査しました。')
  assert.equal(last().live, undefined)
  assert.equal(last().phase, 'completed')
  assert.doesNotMatch(JSON.stringify(updates), /private-|\x22hvc\x22/)
  await close()
})

test('stopping a scoped turn clears its activity and rejects later progress', async () => {
  const { chat, attempts, last, updates, close } = setup()
  chat.send('調査して', 0, undefined, {
    policy: { system: '', readOnly: true, authorize: async () => false },
    admitted() {},
    projectReply() {
      throw new Error('unexpected decision')
    },
    onHarnessExit() {},
  })
  const a = attempts[0]!
  a.progress({ type: 'update', text: '確認します。', activity: 'ls', model: null })
  assert.equal(last().live?.activity, 'ls')
  chat.stop(1)
  assert.equal(last().live, undefined)
  assert.equal(last().reply, null)
  chat.send('次の作業', 1)
  const b = attempts[1]!
  b.progress({ type: 'update', text: '次を探します。', activity: 'pwd', model: null })
  const size = updates.length
  a.progress({ type: 'update', text: '前の作業', activity: 'ls', model: null })
  a.resolve(context)
  await setImmediate()
  assert.equal(updates.length, size)
  assert.equal(last().live?.activity, 'pwd')
  b.reject(new Error('failed'))
  await setImmediate()
  assert.equal(last().live, undefined)
  await close()
})

test('native questions belong to one live turn and request, expose only question fields, and resolve once', async () => {
  const { chat, attempts, history, last, close } = setup()
  chat.send('choose', 0)
  const run = attempts[0]!
  const options = [{ label: 'A', description: 'First', private: 'private-option' }, { label: 'B' }]
  const first = run.ask!([
    { header: 'Select', prompt: 'Which?', options },
    { header: '', prompt: 'Why?' },
  ])
  const request = last().live!.question!
  const controller = new AbortController()
  const second = run.ask!([{ header: '', prompt: 'Next?' }], controller.signal)
  assert.equal(last().live!.question!.id, request.id)
  assert.doesNotMatch(JSON.stringify(request), /private-option/)
  assert.equal(history.latest()?.live, undefined)
  run.progress({ type: 'update', text: 'working', model: null })
  assert.equal(last().live!.question!.id, request.id)
  assert.equal(chat.answer(2, request.id, [['A'], 'why']).ok, false)
  assert.equal(chat.answer(1, 'other', [['A'], 'why']).ok, false)
  assert.equal(chat.answer(1, request.id, [['A', 'B'], 'why']).ok, false)
  assert.equal(chat.answer(1, request.id, [['C'], 'why']).ok, false)
  assert.equal(chat.answer(1, request.id, [['A'], 'why']).ok, true)
  assert.deepEqual(await first, {
    status: 'answered',
    answers: [
      { questionID: '1', selected: ['A'] },
      { questionID: '2', text: 'why' },
    ],
  })
  assert.equal(chat.answer(1, request.id, null).ok, false)
  assert.equal(last().live!.question!.questions[0]?.prompt, 'Next?')
  controller.abort()
  assert.deepEqual(await second, { status: 'cancelled' })
  assert.equal(last().live?.question, undefined)
  const third = run.ask!([{ header: '', prompt: 'stop?' }])
  chat.stop(1)
  assert.deepEqual(await third, { status: 'cancelled' })
  run.resolve(context)
  await close()
})

test('telemetry-only updates reach the opened conversation and survive the next text delta', async () => {
  const { chat, attempts, last, updates, close } = setup()
  chat.send('inspect', 0)
  const a = attempts[0]!
  const telemetry = { subagents: [], backgroundTasks: [], contextWindows: {}, usage: { usedTokens: 40 } }
  a.progress({ type: 'update', text: '', model: null, telemetry })
  assert.deepEqual(updates.at(-1)?.telemetry, telemetry)
  a.progress({ type: 'update', text: 'working', model: null })
  assert.deepEqual(last().telemetry, telemetry)
  a.progress({ type: 'reply', text: 'done', model: null })
  a.resolve(context)
  await close()
})

test('completed turns keep settled telemetry without live background tasks and reload it from history', async (t) => {
  const path = database(t)
  const { chat, attempts, last, close } = setup(new History(path))
  chat.send('inspect', 0)
  const a = attempts[0]!
  a.progress({
    type: 'update',
    text: '',
    model: 'codex',
    telemetry: {
      subagents: [
        {
          nativeId: 'child-1',
          status: 'completed',
          title: 'Subtask',
          result: 'Passed',
          messages: [{ id: 'm1', role: 'assistant', text: 'Passed' }],
        },
      ],
      backgroundTasks: [{ id: 'bg-1', kind: 'command', label: 'Running check', startedAt: 1 }],
      contextWindows: { codex: 1000 },
      usage: { usedTokens: 400, maxTokens: 1000 },
      compaction: { beforeTokens: 700, afterTokens: 300 },
    },
  })
  a.progress({ type: 'reply', text: 'done', model: 'codex' })
  a.resolve(context)
  await setImmediate()
  const finished = last()
  assert.equal(finished.phase, 'completed')
  assert.equal(finished.telemetry?.subagents[0]?.nativeId, 'child-1')
  assert.deepEqual(finished.telemetry?.backgroundTasks, [])
  assert.deepEqual(finished.telemetry?.usage, { usedTokens: 400, maxTokens: 1000 })
  assert.deepEqual(finished.telemetry?.compaction, { beforeTokens: 700, afterTokens: 300 })
  await close()

  const reopened = new History(path)
  t.after(() => reopened.close())
  const persisted = reopened.threads()[0]!.read().turns[0]!
  assert.equal(persisted.telemetry?.subagents[0]?.nativeId, 'child-1')
  assert.deepEqual(persisted.telemetry?.backgroundTasks, [])
  assert.deepEqual(persisted.telemetry?.usage, { usedTokens: 400, maxTokens: 1000 })
  assert.deepEqual(persisted.telemetry?.compaction, { beforeTokens: 700, afterTokens: 300 })
})

test('stopped turns settle running subagents as cancelled in persisted telemetry', async (t) => {
  const path = database(t)
  const { chat, attempts, last, close } = setup(new History(path))
  chat.send('inspect', 0)
  const a = attempts[0]!
  a.progress({
    type: 'update',
    text: '',
    model: 'codex',
    telemetry: {
      subagents: [
        { nativeId: 'child-1', status: 'running', title: 'Inspect', activity: 'Read', messages: [] },
      ],
      backgroundTasks: [{ id: 'bg-1', kind: 'command', label: 'Running', startedAt: 1 }],
      contextWindows: {},
    },
  })
  assert.equal(chat.stop(1).ok, true)
  a.reject(new Error('stopped'))
  await setImmediate()
  assert.equal(last().telemetry?.subagents[0]?.status, 'cancelled')
  assert.equal(last().telemetry?.subagents[0]?.activity, undefined)
  assert.deepEqual(last().telemetry?.backgroundTasks, [])
  await close()

  const reopened = new History(path)
  t.after(() => reopened.close())
  const persisted = reopened.threads()[0]!.read().turns[0]!
  assert.equal(persisted.telemetry?.subagents[0]?.status, 'cancelled')
  assert.deepEqual(persisted.telemetry?.backgroundTasks, [])
})
