import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { nativeReply } from '../src/host/native.ts'
import type { ProviderEntry } from '../src/providers.ts'

type Input = Parameters<typeof nativeReply>[0]
type Call = Record<string, unknown> & { args: string[]; cwd: string; pid: number }

async function setup(t: TestContext, kind: ProviderEntry['kind'], id: string = kind) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'hvc-native-test-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const directory = join(temp, 'project')
  const home = join(temp, 'account')
  await mkdir(directory)
  await mkdir(home)
  const binary = join(temp, kind + '.mjs')
  const fixture = await readFile(new URL('./fixtures/native-cli.mjs', import.meta.url), 'utf8')
  await writeFile(binary, '#!' + process.execPath + '\n' + fixture)
  await chmod(binary, 0o700)
  const selection = {
    provider: id,
    id: kind === 'opencode' ? 'openai/test-model' : 'test-model',
    effort: 'high',
    fast: true,
  }
  const entry: ProviderEntry = {
    kind,
    id,
    name: kind,
    enabled: true,
    status: 'ready',
    auth: 'cli',
    models: [{ ...selection, name: 'Test', levels: ['high'], supportsFast: true }],
    preferences: {},
  }
  const pids: number[] = []
  const input: Input = {
    runtime: { entry, binary, home, args: [] },
    directory,
    selection,
    text: '/login\n@config\nrequest-text\n',
    signal: new AbortController().signal,
    onStart: (pid) => pids.push(pid),
  }
  async function calls(): Promise<Call[]> {
    try {
      return (await readFile(join(temp, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  return { input, calls, pids, fixture }
}

test('Codex sends only text on stdin and clears credentials belonging to the default account', async (t) => {
  const { input, calls, pids } = await setup(t, 'codex', 'codex--work')
  const original = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'ambient-secret'
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = original
  })
  assert.equal(await nativeReply(input), 'Codex answer')
  const call = (await calls())[0]!
  assert.deepEqual(pids, [call.pid])
  assert.equal(call.prompt, input.text)
  assert.ok(call.args.every((arg) => !arg.includes('request-text')))
  assert.equal(call.codexHome, input.runtime.home)
  assert.equal(call.codexKey, undefined)
  assert.equal(call.mode, 0o700)
  assert.notEqual(call.cwd, input.directory)
  assert.ok(call.args.includes('--ignore-user-config'))
  assert.ok(call.args.includes('--ephemeral'))
  assert.ok(call.args.includes('read-only'))
  assert.ok(call.args.includes('features.shell_tool=false'))
  assert.ok(call.args.includes('features.browser_use_external=false'))
  assert.ok(call.args.includes('approval_policy="never"'))
  assert.ok(call.args.includes('model_reasoning_effort="high"'))
  assert.ok(call.args.includes('service_tier="fast"'))
  await assert.rejects(readFile(call.cwd), { code: 'ENOENT' })
})

test('Codex starts with supported feature names and returns the reply after a CLI warning', async (t) => {
  const { input, calls } = await setup(t, 'codex')
  assert.equal(await nativeReply({ ...input, text: 'warning' }), 'Codex answer')
  const { args } = (await calls())[0]!
  assert.ok(args.includes('features.view_image=false'))
  assert.ok(args.includes('features.browser_use=false'))
  assert.ok(!args.some((arg) => /^(tools\.view_image|features\.(view_image_tool|skills))=/.test(arg)))
})

test('Codex accepts a completed retry and reports failures without exposing CLI messages', async (t) => {
  const { input } = await setup(t, 'codex')
  assert.equal(await nativeReply({ ...input, text: 'reconnect' }), 'Codex answer')
  for (const [text, reason] of [
    ['401 Unauthorized', '認証'],
    ['429 Too Many Requests', '利用上限'],
    ['model_not_found', 'モデル'],
    ['error sending request', '接続'],
  ] as const) {
    await assert.rejects(nativeReply({ ...input, text: 'failed:' + text }), (error: Error) => {
      assert.ok(error.message.includes(reason))
      assert.doesNotMatch(error.message, /private-data/)
      return true
    })
  }
})

test('native replies find the same Aqua setup as discovery when Finder has no shell variables', async (t) => {
  const { input, calls } = await setup(t, 'codex')
  const config = join(input.directory, 'config')
  const aqua = join(config, 'aquaproj-aqua')
  await mkdir(aqua, { recursive: true })
  await writeFile(join(aqua, 'aqua.yaml'), '')
  const previous = process.env
  process.env = { ...previous, XDG_CONFIG_HOME: config }
  delete process.env.AQUA_GLOBAL_CONFIG
  try {
    await nativeReply(input)
    assert.equal((await calls())[0]!.aqua, join(aqua, 'aqua.yaml'))
  } finally {
    process.env = previous
  }
})

test('Claude disables tools, MCP, hooks, slash commands and persisted sessions', async (t) => {
  const { input, calls } = await setup(t, 'claude', 'claude--personal')
  const original = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'ambient-secret'
  t.after(() => {
    if (original === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = original
  })
  input.runtime.args = ['--verbose']
  assert.equal(await nativeReply(input), 'Claude answer')
  const call = (await calls())[0]!
  assert.equal(call.prompt, input.text)
  assert.equal(call.claudeHome, input.runtime.home)
  assert.equal(call.claudeKey, undefined)
  assert.equal(call.claudeMcp, 'false')
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
  assert.equal(call.args[call.args.indexOf('--setting-sources') + 1], '')
  assert.equal(call.args[call.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
  assert.equal(call.args[call.args.indexOf('--effort') + 1], 'high')
  assert.deepEqual(JSON.parse(call.args[call.args.indexOf('--settings') + 1]!), {
    disableAllHooks: true,
    fastMode: true,
  })
  for (const arg of [
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
  ]) {
    assert.ok(call.args.includes(arg), arg)
  }
})

test('invalid options, a project-controlled executable and pre-cancellation start no providers', async (t) => {
  const { input, calls, pids, fixture } = await setup(t, 'codex')
  const bad = join(input.directory, 'codex.mjs')
  await writeFile(bad, '#!' + process.execPath + '\n' + fixture)
  await chmod(bad, 0o700)
  await assert.rejects(
    nativeReply({ ...input, runtime: { ...input.runtime, args: ['--config', 'features.shell_tool=true'] } }),
    /起動引数/,
  )
  await assert.rejects(nativeReply({ ...input, runtime: { ...input.runtime, binary: bad } }), /実行ファイル/)
  await assert.rejects(nativeReply({ ...input, selection: { ...input.selection, id: '--help' } }), /モデル/)
  await assert.rejects(nativeReply({ ...input, signal: AbortSignal.abort('private reason') }), {
    name: 'AbortError',
  })
  assert.deepEqual(pids, [])
  assert.deepEqual(await calls(), [])
})

test('failed replies never expose CLI output and replies reporting provider tool use fail', async (t) => {
  const { input } = await setup(t, 'codex')
  for (const text of ['raw-failure', 'completed-tool']) {
    await assert.rejects(nativeReply({ ...input, text }), (error: Error) => {
      assert.doesNotMatch(error.message, /private-|sensitive-output/)
      assert.match(error.message, /失敗|許可/)
      return true
    })
  }
})

test('cancellation kills a busy provider and releases its temporary directory', async (t) => {
  const { input, calls } = await setup(t, 'codex')
  const stop = new AbortController()
  let pid: number | undefined
  const reply = nativeReply({
    ...input,
    text: 'hang',
    signal: stop.signal,
    onStart(value) {
      pid = value
    },
  })
  const busy = t.waitFor(
    async () => {
      const [call] = await calls()
      assert.ok(call)
      assert.equal(call.pid, pid)
      assert.equal(call.prompt, 'hang')
    },
    { timeout: 5000 },
  )
  await Promise.all([
    busy.finally(() => stop.abort('private reason')),
    assert.rejects(reply, { name: 'AbortError', message: '停止しました。' }),
  ])
  assert.ok(pid)
  assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' })
  const call = (await calls())[0]!
  await assert.rejects(readFile(call.cwd), { code: 'ENOENT' })
})

test('a stale descendant holding stdout cannot keep a completed reply open', { timeout: 5000 }, async (t) => {
  const { input, calls } = await setup(t, 'codex')
  assert.equal(await nativeReply({ ...input, text: 'stale-pipe' }), 'Codex answer')
  const [call, record] = await calls()
  assert.equal(typeof record?.descendant, 'number')
  assert.throws(() => process.kill(call!.pid, 0), { code: 'ESRCH' })
  await assert.rejects(readFile(call!.cwd), { code: 'ENOENT' })
})

for (const enforce of [true, false]) {
  test(
    'OpenCode ' +
      (enforce
        ? 'uses a verified tool-free local session'
        : 'withholds the prompt if the server did not deny tools'),
    async (t) => {
      const { input, calls } = await setup(t, 'opencode')
      const requests: { path: string; body: unknown; auth?: string }[] = []
      let emit!: ReadableStreamDefaultController<Uint8Array>
      const message = (type: string, data?: object) =>
        emit.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type, data }) + '\n\n'))
      const events = new ReadableStream<Uint8Array>({
        start: (controller) => {
          emit = controller
        },
      })
      t.mock.method(globalThis, 'fetch', async (href: string, options: RequestInit) => {
        const url = new URL(href)
        assert.equal(url.origin, 'http://127.0.0.1:42134')
        assert.equal(options.redirect, 'error')
        const path = url.pathname
        const body = options.body ? JSON.parse(String(options.body)) : undefined
        requests.push({ path, body, auth: new Headers(options.headers).get('Authorization') ?? undefined })
        const json = (value: object) => Response.json(value)
        if (path === '/api/info') return json({ version: '2.2.6' })
        if (path === '/api/event') {
          message('server.connected')
          return new Response(events)
        }
        if (path === '/api/session')
          return json({ data: { id: 'ses_test', permissions: enforce ? body.permissions : [] } })
        if (path === '/api/session/ses_test/prompt') {
          message('session.text.ended', { sessionID: 'ses_unrelated', text: 'ignored' })
          message('session.text.ended', {
            sessionID: 'ses_test',
            assistantMessageID: 'answer',
            ordinal: 0,
            text: 'OpenCode answer',
          })
          message('session.execution.succeeded', { sessionID: 'ses_test' })
          return json({ data: { id: 'prompt' } })
        }
        assert.equal(path, '/api/session/ses_test')
        assert.equal(options.method, 'DELETE')
        return new Response(null, { status: 204 })
      })

      if (enforce) assert.equal(await nativeReply(input), 'OpenCode answer')
      else await assert.rejects(nativeReply(input), /無効/)
      const [call] = await calls()
      assert.equal(call!.prompt, '')
      assert.equal(call!.args.includes(input.text), false)
      assert.deepEqual(requests[2]?.body, {
        title: 'HiveVibe Code',
        location: { directory: call!.cwd },
        model: { providerID: 'openai', id: 'test-model', variant: 'high' },
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      })
      assert.ok(
        requests.every(
          (r) => r.auth === 'Basic ' + Buffer.from('opencode:' + call!.opencodePassword).toString('base64'),
        ),
      )
      assert.equal(
        requests.some((r) => r.path.endsWith('/prompt')),
        enforce,
      )
      assert.equal(requests.at(-1)?.path, '/api/session/ses_test')
      await assert.rejects(readFile(dirname(call!.cwd)), { code: 'ENOENT' })
    },
  )
}

test('Copilot uses an isolated noninteractive session without tool or plugin access', async (t) => {
  const copilot = await setup(t, 'copilot')
  const old = process.env.COPILOT_HOME
  process.env.COPILOT_HOME = copilot.input.directory
  t.after(() => {
    if (old === undefined) delete process.env.COPILOT_HOME
    else process.env.COPILOT_HOME = old
  })
  assert.equal(await nativeReply(copilot.input), 'Copilot answer')
  const [call] = await copilot.calls()
  assert.equal(call?.prompt, 'HVC request\n' + copilot.input.text)
  assert.ok(!call?.args.some((x) => x.includes('request-text')))
  assert.equal(call?.copilotAllowAll, undefined)
  assert.match(String(call?.copilotHome), /hvc-native-.*\/copilot$/)
  for (const flag of [
    '--available-tools=ask_user',
    '--no-ask-user',
    '--disable-builtin-mcps',
    '--no-custom-instructions',
    '--sync-session=off',
    '--silent',
  ])
    assert.ok(call?.args.includes(flag))
})

test('external OpenCode fails explicitly before spawning', async (t) => {
  const opencode = await setup(t, 'opencode')
  await assert.rejects(
    nativeReply({
      ...opencode.input,
      runtime: { ...opencode.input.runtime, endpoint: 'https://example.invalid', key: 'private-password' },
    }),
    /外部サーバー/,
  )
  assert.deepEqual(await opencode.calls(), [])
})
