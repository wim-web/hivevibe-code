import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import type { Harness } from '../src/host/harness.ts'
import { providerHarness } from '../src/host/provider-harness.ts'
import { Workspace } from '../src/host/workspace.ts'
import { History } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { providerVault } from '../src/host/provider-vault.ts'
import type { AgentOpenOptions, TurnInput } from '../src/host/agents/agent-adapter.ts'
import type { ProviderRuntime } from '../src/host/providers.ts'
import type { ProviderKind } from '../src/providers.ts'
import type { AgentTelemetry, Turn } from '../src/thread.ts'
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
  runtime.binary = join(dir, 'fixture-only')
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

test('OpenCode uses the configured server without placing its password in prompts or checkpoints', async (t) => {
  const f = await scenario(t, 'opencode')
  f.policy()
  f.runtime.endpoint = 'https://opencode.invalid'
  f.runtime.key = 'server-password'
  const saved = await f.harness.run(f.input)
  const options = f.opened[0]!
  assert.equal(options.runtime?.serverUrl, f.runtime.endpoint)
  assert.equal(options.runtime?.serverPassword, f.runtime.key)
  assert.equal(options.model, 'owner/beta')
  assert.doesNotMatch(Buffer.from(saved).toString() + f.calls[0] + options.instructions, /server-password/)
  assert.equal(f.started(), 1)
})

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
        nativeStarted: (revoke) => {
          release = revoke
        },
        approveNative: async () => {
          approvals.push(turn)
          return true
        },
      }
      f.setAnswer(async (_, o) => {
        assert.equal(await o.host.approve({ tool: 'Bash', details: 'pwd' }), true)
        return 'ok'
      })
      f.input.session = await f.harness.run(f.input)
      release()
    }
    assert.deepEqual(f.events, ['turn', 'turn'])
    assert.deepEqual(approvals, [1, 2])
    assert.equal(f.opened.length, 1)
    assert.equal(f.opened[0]!.instructions, 'role policy')
    assert.equal(f.opened[0]!.signal?.aborted, false)
    assert.deepEqual(
      f.turns.map((turn) => turn.context),
      ['{"turn":1}', '{"turn":2}'],
    )
    assert.equal(await f.opened[0]!.host.approve({ tool: 'Bash', details: 'pwd' }), false)
    f.input.threadId = 'b'
    f.input.session = undefined
    await f.harness.run(f.input)
    assert.equal(f.opened.length, 2)
    assert.equal(f.opened[1]!.session, undefined)
    await f.harness.close!()
    assert.deepEqual(f.events, ['turn', 'turn', 'turn', 'close', 'close'])
  })
}

test('changing the Claude role cannot restore a stale system prompt snapshot', async (t) => {
  const f = await scenario(t, 'claude')
  f.policy()
  f.input.threadId = 'role'
  f.input.session = await f.harness.run(f.input)
  f.input.policy!.system = 'new policy'
  f.input.history = () =>
    [{ phase: 'completed', prompt: { text: 'visible' }, reply: { text: 'answer' } }] as Turn[]
  await f.harness.run(f.input)
  assert.equal(f.opened[1]!.session, undefined)
  assert.equal(f.opened[1]!.instructions, 'new policy')
  assert.match(f.calls[1]!, /visible/)
  await f.harness.close!()
})

test(
  'projectless Assistant starts before native authorization and reuses the same connection',
  { timeout: 5000 },
  async (t) => {
    const f = await scenario(t, 'claude')
    const db = join(f.dir, 'history.sqlite')
    let settled = Promise.withResolvers<void>()
    const w = new Workspace(
      new History(db),
      loadKernel(resolve('dist/turn.wasm')),
      f.harness,
      ({ turn }) => {
        if (turn.phase === 'completed' || turn.phase === 'failed') settled.resolve()
      },
      { memoryRoot: join(f.dir, 'notes') },
    )
    f.setAnswer(async (text) =>
      text === 'はい'
        ? '確認しました。'
        : JSON.stringify({
            hvc: 'answer',
            text: '確認します。',
            memory: [
              { action: 'decide', key: 'target', topic: '検証用トピック123', text: 'private note detail' },
            ],
          }),
    )
    try {
      const id = w.create({ role: 'assistant' }).id
      for (const [index, prompt] of ['dshのテストをしたい', 'はい'].entries()) {
        settled = Promise.withResolvers<void>()
        assert.ok(w.send(id, prompt, index, f.input.options).ok)
        await settled.promise
        const last = w.read(id).turns.at(-1)!
        assert.equal(last.phase, 'completed', last.error ?? '')
      }
      assert.deepEqual(f.events, ['turn', 'turn'])
      assert.deepEqual(f.calls, ['dshのテストをしたい', 'はい'])
      assert.equal(f.opened.length, 1)
      assert.ok(f.turns[0]!.context)
      assert.notEqual(f.turns[0]!.context, f.turns[1]!.context)
      assert.doesNotMatch(
        f.opened[0]!.instructions!,
        /dshのテストをしたい|検証用トピック123|private note detail/,
      )
      assert.match(f.turns[1]!.context!, /検証用トピック123/)
      assert.doesNotMatch(f.turns[1]!.context!, /private note detail/)
    } finally {
      await w.close()
    }
    assert.deepEqual(f.events, ['turn', 'turn', 'close'])
  },
)

test('a private turn and a late revoke cannot take over the public thread', async (t) => {
  const f = await scenario(t, 'codex')
  f.policy()
  f.input.threadId = 'a'
  const revocations: Array<() => void> = []
  f.input.policy!.nativeStarted = (revoke) => revocations.push(revoke)
  f.input.session = await f.harness.run(f.input)
  const publicSession = f.input.session
  f.input.options!.permission = 'chat'
  assert.deepEqual(await f.harness.run(f.input), publicSession)
  assert.equal(f.opened[1]!.session, undefined)
  assert.equal(f.opened[1]!.signal?.aborted, true)
  f.input.options!.permission = 'ask'
  f.setAnswer(async () => {
    revocations[0]!()
    return 'ok'
  })
  f.input.session = await f.harness.run(f.input)
  assert.deepEqual(f.events, ['turn', 'turn', 'close', 'turn'])
  f.setAnswer(async () => {
    revocations.at(-1)!()
    return 'revoked'
  })
  await assert.rejects(f.harness.run(f.input), /権限/)
  assert.equal(f.opened[0]!.signal?.aborted, true)
  assert.equal(f.replies.at(-1), 'ok')
  f.setAnswer(async () => 'resumed')
  await f.harness.run(f.input)
  assert.equal(f.opened[2]!.session, 'native-thread-1')
  await f.harness.close!()
})

test('reused native sessions isolate per-turn subagents, usage and compaction while keeping context windows', async (t) => {
  const f = await scenario(t, 'codex')
  f.policy()
  f.input.threadId = 'telemetry-thread'
  const seen: Array<{ turn: number; type: 'update' | 'reply'; telemetry?: AgentTelemetry }> = []
  let currentTurn = 1
  f.input.progress = (p) => {
    seen.push({ turn: currentTurn, type: p.type, telemetry: p.telemetry })
  }
  f.setAnswer(async (_text, options) => {
    if (currentTurn === 1) {
      options.host.contextWindow('beta', 1000)
      options.host.subagent({ nativeId: 'child-1', status: 'running', title: 'Turn 1 child' })
      options.host.subagent({
        nativeId: 'child-1',
        status: 'completed',
        title: 'Turn 1 child',
        result: 'Done',
      })
      options.host.contextUsage({ usedTokens: 400 })
      options.host.contextCompaction(200, { beforeTokens: 400 })
      return 'turn 1 answer'
    }
    options.host.contextUsage({ usedTokens: 120 })
    return 'turn 2 answer'
  })
  f.input.session = await f.harness.run(f.input)
  currentTurn = 2
  f.input.prompt = '2回目の確認'
  f.input.session = await f.harness.run(f.input)
  assert.equal(f.opened.length, 1)
  const turn2Events = seen.filter((e) => e.turn === 2)
  assert.deepEqual(
    turn2Events.flatMap((e) => e.telemetry?.subagents.map((s) => s.nativeId) ?? []),
    [],
  )
  assert.deepEqual(turn2Events.map((e) => e.telemetry?.compaction).filter(Boolean), [])
  assert.deepEqual(
    turn2Events.map((e) => e.telemetry?.usage?.usedTokens).filter((n) => n !== undefined && n !== 120),
    [],
  )
  const turn1Reply = seen.find((e) => e.turn === 1 && e.type === 'reply')
  assert.equal(turn1Reply?.telemetry?.subagents.length, 1)
  assert.equal(turn1Reply?.telemetry?.usage?.usedTokens, 400)
  const turn2Last = turn2Events.at(-1)?.telemetry
  assert.deepEqual(turn2Last?.contextWindows, { beta: 1000 })
  assert.equal(turn2Last?.usage?.usedTokens, 120)
  await f.harness.close!()
})
