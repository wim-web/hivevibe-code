import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import type { Harness } from '../src/host/harness.ts'
import { providerHarness } from '../src/host/provider-harness.ts'
import { providerVault } from '../src/host/provider-vault.ts'
import type { AgentOpenOptions, TurnInput } from '../src/host/agents/agent-adapter.ts'
import type { ProviderRuntime } from '../src/host/providers.ts'
import type { ProviderKind } from '../src/providers.ts'
import type { Turn } from '../src/thread.ts'
import type { Selection } from '../src/settings.ts'

type Input = Parameters<Harness['run']>[0]

async function scenario(t: TestContext, kind: ProviderKind, override?: Selection) {
  const dir = await mkdtemp(join(tmpdir(), 'hvc-provider-spec-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const selection = override ?? {
    provider: kind,
    id: kind === 'opencode' ? 'owner/beta' : 'beta',
    effort: 'off',
    fast: false,
  }
  const runtime: ProviderRuntime = {
    entry: {
      kind,
      id: selection.provider,
      name: 'Test',
      auth: kind === 'local' ? 'local' : 'cli',
      enabled: true,
      status: 'ready',
      preferences: {},
      models: [{ ...selection, name: 'test', levels: ['off'], supportsFast: false }],
    },
    args: [],
  }
  const calls: string[] = []
  const opened: AgentOpenOptions[] = []
  let missing = false
  const turns: TurnInput[] = []
  const updates: string[] = []
  const events: string[] = []
  const replies: string[] = []
  const confirmations: string[] = []
  let start = 0
  const input: Input = {
    prompt: 'README の確認',
    session: undefined,
    signal: new AbortController().signal,
    progress: (p) => {
      if (p.type === 'reply') replies.push(p.text)
      else updates.push(p.activity ?? p.text)
    },
    options: { selection, permission: 'ask', files: [] },
  }
  const harness = providerHarness(
    dir,
    {
      current: () => selection,
      list: async () => ({ entries: [runtime.entry], current: selection, addable: [] }),
      runtime: async (id) => {
        assert.equal(id, selection.provider)
        return runtime
      },
    },
    async (tool, detail) => {
      confirmations.push(tool, detail)
      return true
    },
    async (family, options) => {
      assert.equal(family, kind)
      opened.push(options)
      let lost = false
      return {
        supportsImages: true,
        async prepare() {
          lost = missing
        },
        get lostSession() {
          return lost
        },
        async turn(turn: TurnInput) {
          events.push('turn')
          turns.push(turn)
          calls.push(turn.text)
          if (!options.privateTurn) options.host.saveSession('native-thread-1')
          turn.onText('まず手元を確認します。')
          turn.onActivity('command -v dsh')
          return { text: await answer(turn.text, options) }
        },
        async close() {
          events.push('close')
        },
      }
    },
  )
  let answer: (text: string, options: AgentOpenOptions) => Promise<string> = async () => 'model answer'
  return {
    harness,
    dir,
    input,
    selection,
    confirmations,
    opened,
    updates,
    events,
    turns,
    loseSession: () => {
      missing = true
    },
    calls,
    replies,
    runtime,
    setAnswer: (fn: typeof answer) => {
      answer = fn
    },
    policy: () => {
      input.policy = {
        readOnly: false,
        system: 'role policy',
        directory: dir,
        authorize: async () => false,
        started: () => {
          start++
        },
      }
    },
    started: () => start,
  }
}

for (const provider of ['codex', 'claude'] as const) {
  test(
    provider + ' uses the native session with raw input, separate instructions and native permissions',
    async (t) => {
      const f = await scenario(t, provider)
      f.policy()
      f.input.prompt = 'dshのテストをしたい'
      for (const [permission, mode] of [
        ['auto', 'auto'],
        ['ask', 'supervised'],
        ['edit', 'autoAcceptEdits'],
        ['full', 'fullAccess'],
      ] as const) {
        f.input.options!.permission = permission
        f.input.session = await f.harness.run(f.input)
        const launched = f.opened.at(-1)!
        assert.equal(launched.permission, mode)
        assert.equal(launched.cwd, f.dir)
        assert.equal(launched.session, f.calls.length === 1 ? undefined : 'native-thread-1')
        assert.match(launched.instructions!, /role policy/)
        assert.equal(f.calls.at(-1), f.input.prompt)
        assert.deepEqual(f.updates.slice(-2), ['まず手元を確認します。', 'command -v dsh'])
        assert.doesNotMatch(Buffer.from(f.input.session).toString(), /dsh|model answer|role policy/)
        f.input.prompt = 'はい'
      }
      assert.equal(f.started(), 4)
      assert.equal(f.replies.length, 4)
      assert.equal(f.events.at(-1), 'close')
    },
  )

  test(provider + ' isolates private calls and never resumes them for the next user', async (t) => {
    const f = await scenario(t, provider)
    f.policy()
    f.input.session = await f.harness.run(f.input)
    f.input.options!.permission = 'chat'
    f.input.policy!.readOnly = true
    await f.harness.run(f.input)
    const call = f.opened[1]!
    assert.ok(call.privateTurn)
    assert.equal(call.session, undefined)
    assert.equal(await call.host.approve({ tool: 'bash', details: 'pwd' }), false)
  })
}

test('a saved Claude selection can omit effort after the CLI starts reporting levels', async (t) => {
  const f = await scenario(t, 'claude')
  f.runtime.entry.models[0]!.levels = ['medium', 'high']
  await f.harness.run(f.input)
  assert.deepEqual(f.replies, ['model answer'])
  f.selection.effort = 'max'
  await assert.rejects(f.harness.run(f.input), /推論設定/)
})

test('a direct model switch carries visible history but not foreign session bytes or failed messages', async (t) => {
  const f = await scenario(t, 'codex')
  f.policy()
  f.input.session = Buffer.from('unrelated private provider session')
  f.input.history = () =>
    [
      { phase: 'completed', prompt: { text: 'prior input' }, reply: { text: 'prior answer' } },
      { phase: 'failed', prompt: { text: 'failed input' }, reply: null },
    ] as Turn[]
  const session = await f.harness.run(f.input)
  assert.equal(f.started(), 1)
  assert.match(f.calls[0]!, /prior answer/)
  assert.doesNotMatch(f.calls[0]!, /private provider|failed input/)
  assert.deepEqual(f.replies, ['model answer'])
  assert.doesNotMatch(Buffer.from(session).toString(), /prior answer/)
  f.runtime.entry.enabled = false
  await assert.rejects(f.harness.run(f.input), /接続先/)
  assert.equal(f.calls.length, 1)
})

test('native approval requests reach the owner once with the original operation', async (t) => {
  const f = await scenario(t, 'claude')
  f.setAnswer(async (_text, options) => {
    const allowed = await options.host.approve({ tool: 'Read', details: 'README' })
    return allowed ? '確認済み' : '拒否'
  })
  await f.harness.run(f.input)
  assert.equal(f.confirmations[0], 'Read')
  assert.match(f.confirmations[1]!, /README/)
  assert.deepEqual(f.replies, ['確認済み'])
  assert.equal(f.calls.length, 1)
})

test('local image permission and endpoint credential reach only the explicit local request', async (t) => {
  const f = await scenario(t, 'local')
  f.policy()
  f.runtime.endpoint = 'http://127.0.0.1:11434/v1'
  f.runtime.key = 'fixture-only'
  f.input.options!.files.push({ type: 'image/png', data: 'YQ==', name: 'small.png' })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    calls++
    assert.equal(url.href, 'http://127.0.0.1:11434/v1/chat/completions')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer fixture-only')
    assert.equal(options.redirect, 'error')
    const body = JSON.parse(String(options.body))
    assert.equal(body.messages[0].content[1].image_url.url, 'data:image/png;base64,YQ==')
    return Response.json({ choices: [{ message: { content: '確認済み' } }] })
  })
  await assert.rejects(f.harness.run(f.input), /画像/)
  assert.equal(calls, 0)
  f.runtime.entry.preferences.images = true
  const stored = await f.harness.run(f.input)
  assert.equal(calls, 1)
  assert.deepEqual(f.replies, ['確認済み'])
  assert.doesNotMatch(Buffer.from(stored).toString(), /fixture-only|YQ==/)
  f.runtime.endpoint = 'https://external.invalid/'
  await assert.rejects(f.harness.run(f.input), /ローカル/)
  assert.equal(calls, 1)
})

for (const allowed of [true, false]) {
  test(
    'configured OpenCode validates version and deny permissions before sending, permission echoed ' + allowed,
    async (t) => {
      const f = await scenario(t, 'opencode')
      f.policy()
      f.runtime.endpoint = 'https://opencode.invalid'
      f.runtime.key = 'server-password'
      const paths: string[] = []
      let emit!: ReadableStreamDefaultController<Uint8Array>
      const events = new ReadableStream<Uint8Array>({
        start(c) {
          emit = c
        },
      })
      const event = (type: string, data?: unknown) =>
        emit.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type, data }) + '\n\n'))
      t.mock.method(globalThis, 'fetch', async (href: string, req: RequestInit) => {
        const url = new URL(href)
        assert.equal(url.origin, f.runtime.endpoint)
        assert.equal(req.redirect, 'error')
        assert.equal(
          new Headers(req.headers).get('Authorization'),
          'Basic ' + Buffer.from('opencode:server-password').toString('base64'),
        )
        const p = url.pathname
        paths.push(p)
        if (p === '/api/info') return Response.json({ version: '2.2.0' })
        if (p === '/api/event') {
          event('server.connected')
          return new Response(events)
        }
        if (p === '/api/session') {
          const data = JSON.parse(String(req.body))
          assert.equal(data.location, undefined)
          assert.deepEqual(data.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
          return Response.json({ data: { id: 'ses_one', permissions: allowed ? data.permissions : [] } })
        }
        if (p === '/api/session/ses_one/prompt') {
          assert.match(String(req.body), /README/)
          event('session.text.ended', { sessionID: 'ses_one', text: 'done' })
          event('session.execution.succeeded', { sessionID: 'ses_one' })
          return Response.json({})
        }
        assert.equal(req.method, 'DELETE')
        return Response.json({})
      })
      if (allowed) await f.harness.run(f.input)
      else await assert.rejects(f.harness.run(f.input), /無効/)
      assert.equal(
        paths.some((p) => p.endsWith('/prompt')),
        allowed,
      )
      assert.equal(f.started(), allowed ? 1 : 0)
      assert.equal(f.calls.length, 0)
    },
  )
}

test('saved credentials never appear in the renderer payload or outgoing text, names or attachments', async () => {
  let storage: unknown
  const locker = new Map<string, string>()
  const vault = providerVault(
    {
      value: () => storage,
      setValue: (_, next) => {
        storage = next
      },
    },
    {
      isEncryptionAvailable: () => true,
      encryptString: (value) => {
        locker.set('opaque', value)
        return Buffer.from('opaque')
      },
      decryptString: (bytes) => locker.get(bytes.toString())!,
    },
  )
  const key = 'fixture-credential'
  await vault.set('api', key)
  assert.ok(!JSON.stringify(storage).includes(key))
  assert.equal(await vault.get('api'), key)
  assert.ok(!vault.safeInput('oops ' + key))
  for (const [name, data] of [
    [key, 'other'],
    ['note', key],
  ] as const)
    assert.ok(!vault.safeInput('message', { permission: 'ask', files: [{ type: 'text', name, data }] }))
  assert.ok(vault.safeInput('ordinary text'))
  await vault.set('api', null)
  assert.ok(vault.safeInput(key))
})

test('Codex auto delegates automatic review to the provider in a projectless thread', async (t) => {
  const f = await scenario(t, 'codex')
  f.input.options!.permission = 'auto'
  await f.harness.run(f.input)
  assert.equal(f.opened[0]!.cwd, join(f.dir, 'workspace'))
  assert.equal(f.opened[0]!.permission, 'auto')
  assert.equal(f.calls.length, 1)
  assert.equal(f.confirmations.length, 0)
})

test('an unreadable credential can be removed without disabling other providers', async () => {
  let storage: unknown
  const store = providerVault(
    {
      value: () => storage,
      setValue: (_, data) => {
        storage = data
      },
    },
    {
      isEncryptionAvailable: () => true,
      encryptString: () => Buffer.from('opaque'),
      decryptString: () => {
        throw new Error('old encryption key unavailable')
      },
    },
  )
  await store.set('stale', 'fixture')
  await assert.rejects(store.get('stale'))
  assert.equal(store.safeInput('unrelated'), true)
  await store.set('stale', null)
  assert.equal(await store.get('stale'), undefined)
})

test('disabling a projectless Pi provider cancels a pending operation even after a positive answer', async (t) => {
  const f = await scenario(t, 'pi', { provider: 'anthropic', id: 'fixture', effort: 'off', fast: false })
  let revision = 1
  f.runtime.binary = fileURLToPath(new URL('./pi-fixture.mjs', import.meta.url))
  f.input.prompt = 'pending-confirmation'
  const run = providerHarness(
    f.dir,
    {
      current: () => f.selection,
      generation: () => revision,
      list: async () => ({ entries: [f.runtime.entry], addable: [] }),
      runtime: async () => f.runtime,
    },
    async () => {
      revision++
      return true
    },
  )
  await run.run(f.input)
  assert.equal(revision, 2)
  assert.deepEqual(f.replies, ['denied'])
})

test('a missing provider session transfers public context without invoking skills in old chat or files', async (t) => {
  const f = await scenario(t, 'claude')
  f.input.session = await f.harness.run(f.input)
  f.loseSession()
  f.input.history = () =>
    [{ phase: 'completed', prompt: { text: '$old' }, reply: { text: 'context only' } }] as Turn[]
  f.input.prompt = 'use $new'
  f.input.options!.files = [{ type: 'text', name: 'example.txt', data: '$attachment' }]
  await f.harness.run(f.input)
  const last = f.turns.at(-1)!
  assert.match(last.text, /context only/)
  assert.match(last.text, /\$attachment/)
  assert.equal(last.text.slice(last.mentions!.from, last.mentions!.to), 'use $new')
})

test('private rechecks use completed public context in a separate session', async (t) => {
  const f = await scenario(t, 'codex')
  f.input.session = await f.harness.run(f.input)
  f.input.history = () =>
    [
      { phase: 'completed', prompt: { text: 'original request' }, reply: { text: 'awaiting choice' } },
    ] as Turn[]
  f.input.options!.permission = 'chat'
  f.input.prompt = 'yes'
  await f.harness.run(f.input)
  assert.equal(f.opened.at(-1)!.session, undefined)
  assert.match(f.calls.at(-1)!, /original request/)
  assert.equal(f.turns.at(-1)?.mentions?.to, 0)
})

test('native questions forward to the active turn and never ask for a tool approval', async (t) => {
  const f = await scenario(t, 'codex')
  f.input.ask = async (questions) => ({
    status: 'answered',
    answers: [{ questionID: '1', text: questions[0]!.prompt + 'OK' }],
  })
  f.setAnswer(async (_text, opts) => {
    const result = await opts.host.ask([{ header: 'Confirm', prompt: '試しますか？' }])
    return result.answers?.[0]?.text ?? 'unanswered'
  })
  await f.harness.run(f.input)
  assert.deepEqual(f.replies, ['試しますか？OK'])
  assert.deepEqual(f.confirmations, [])
})

test('Pi keeps a native session only for the original connection and working directory', async (t) => {
  const f = await scenario(t, 'pi', { provider: 'anthropic', id: 'fixture', effort: 'off', fast: false })
  f.runtime.binary = fileURLToPath(new URL('./pi-fixture.mjs', import.meta.url))
  f.input.prompt = 'private tool result'
  f.input.session = await f.harness.run(f.input)
  f.input.prompt = 'context'
  f.input.session = await f.harness.run(f.input)
  assert.equal(f.replies.at(-1), 'private tool result')
  f.policy()
  f.input.history = () =>
    [{ phase: 'completed', prompt: { text: 'visible' }, reply: { text: 'prior reply' } }] as Turn[]
  f.input.prompt = 'new folder'
  f.input.session = await f.harness.run(f.input)
  assert.match(f.replies.at(-1)!, /prior reply/)
  assert.doesNotMatch(Buffer.from(f.input.session).toString(), /private tool result/)
})

for (const kind of ['claude', 'codex', 'copilot', 'opencode'] as const) {
  test(kind + ' keeps the native process and refreshes context and callbacks per thread', async (t) => {
    const f = await scenario(t, kind)
    f.policy()
    f.input.threadId = 'a'
    const approvals: number[] = []
    let release!: () => void
    for (const turn of [1, 2]) {
      f.input.policy = {
        ...f.input.policy!,
        turnContext: JSON.stringify({ turn }),
        nativeStarted: (revoke) => { release = revoke },
        approveNative: async () => { approvals.push(turn); return true },
      }
      f.setAnswer(async (_, o) => {
        assert.equal(await o.host.approve({ tool: 'Bash', details: 'pwd' }), true)
        return 'ok'
      })
      f.input.session = await f.harness.run(f.input)
      release()
    }
    assert.deepEqual(f.events, ['turn','turn'])
    assert.deepEqual(approvals,[1,2])
    assert.equal(f.opened.length, 1)
    assert.equal(f.opened[0]!.instructions, 'role policy')
    assert.equal(f.opened[0]!.signal?.aborted,false)
    assert.deepEqual(f.turns.map(turn => turn.context), ['{"turn":1}','{"turn":2}'])
    assert.equal(await f.opened[0]!.host.approve({tool:'Bash', details:'pwd'}),false)
    f.input.threadId = 'b'
    f.input.session = undefined
    await f.harness.run(f.input)
    assert.equal(f.opened.length,2)
    assert.equal(f.opened[1]!.session,undefined)
    await f.harness.close!()
    assert.deepEqual(f.events,['turn','turn','turn','close','close'])
  })
}

test('changing the Claude role cannot restore a stale system prompt snapshot',async(t)=>{
  const f = await scenario(t,'claude')
  f.policy()
  f.input.threadId = 'role'
  f.input.session = await f.harness.run(f.input)
  f.input.policy!.system = 'new policy'
  f.input.history = () => [{ phase:'completed', prompt:{text:'visible'}, reply:{text:'answer'} }] as Turn[]
  await f.harness.run(f.input)
  assert.equal(f.opened[1]!.session,undefined)
  assert.equal(f.opened[1]!.instructions,'new policy')
  assert.match(f.calls[1]!,/visible/)
  await f.harness.close!()
})
