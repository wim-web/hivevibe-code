import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import type { Harness } from '../src/host/harness.ts'
import { providerHarness } from '../src/host/provider-harness.ts'
import { providerVault } from '../src/host/provider-vault.ts'
import { decodeAgentSession } from '../src/host/agent-call.ts'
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
  const modes: unknown[] = []
  const replies: string[] = []
  const confirmations: string[] = []
  let start = 0
  const input: Input = {
    prompt: 'README の確認',
    session: undefined,
    signal: new AbortController().signal,
    progress: (p) => {
      if (p.type === 'reply') replies.push(p.text)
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
    async (data) => {
      assert.equal(data.selection.provider, kind)
      calls.push(data.text)
      modes.push(data.mode)
      data.onStart(3)
      return answer(data.text)
    },
  )
  let answer = (s: string): string => (s ? 'model answer' : '')
  return {
    harness,
    dir,
    input,
    selection,
    confirmations,
    modes,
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

test('Codex uses native tools in the chosen workspace, keeping private checks isolated', async (t) => {
  const f = await scenario(t, 'codex')
  f.policy()
  for (const [permission, readOnly, mode] of [
    ['full', false, 'full'],
    ['full', true, 'read'],
    ['auto', false, 'search'],
    ['ask', false, 'search'],
    ['edit', true, 'search'],
    ['chat', true, undefined],
  ] as const) {
    f.input.options!.permission = permission
    f.input.policy!.readOnly = readOnly
    await f.harness.run(f.input)
    assert.equal(f.modes.at(-1), mode)
    const prompt = f.calls.at(-1)!
    assert.match(prompt, /role policy/)
    if (permission === 'full' || permission === 'chat') assert.doesNotMatch(prompt, /hvcTool/)
    else assert.match(prompt, /hvcTool/)
  }
})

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
  assert.equal(decodeAgentSession(session)?.length, 2)
  f.runtime.entry.enabled = false
  await assert.rejects(f.harness.run(f.input), /接続先/)
  assert.equal(f.calls.length, 1)
})

test('unscoped direct native reads require owner confirmation and bind the current selection', async (t) => {
  const f = await scenario(t, 'claude')
  f.setAnswer((text) => {
    if (f.calls.length > 1) return '確認済み'
    const nonce = /"hvcTool":"([^"]+)"/.exec(text)?.[1]
    return JSON.stringify({ hvcTool: nonce, tool: 'read', input: { path: 'README' } })
  })
  await mkdir(join(f.dir, 'workspace'), { recursive: true })
  await writeFile(join(f.dir, 'workspace', 'README'), 'document')
  await f.harness.run(f.input)
  assert.equal(f.confirmations[0], 'read')
  assert.match(f.confirmations[1]!, /README/)
  assert.deepEqual(f.replies, ['確認済み'])
  assert.match(f.calls[1]!, /document/)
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

test('an automatic review in a projectless thread uses a separate tool-free invocation', async (t) => {
  const f = await scenario(t, 'codex')
  const folder = join(f.dir, 'workspace')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'README'), 'automatic review test input')
  f.input.options!.permission = 'auto'
  f.setAnswer((text) => {
    if (f.calls.length === 1) {
      const hvcTool = /"hvcTool":"([^"]+)"/.exec(text)?.[1]
      return JSON.stringify({ hvcTool, tool: 'read', input: { path: 'README' } })
    }
    if (f.calls.length === 2) return '{"review":"allow"}'
    return '完了'
  })
  await f.harness.run(f.input)
  assert.equal(f.calls.length, 3)
  assert.deepEqual(f.modes, ['search', undefined, 'search'])
  assert.doesNotMatch(f.calls[1]!, /hvcTool/)
  assert.match(f.calls[1]!, /operation/)
  assert.match(f.calls[2]!, /automatic review test input/)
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
