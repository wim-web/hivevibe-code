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

test('Codex full access runs native tools in the assigned worktree and returns the final answer', async (t) => {
  const { input, calls } = await setup(t, 'codex', 'codex--work')
  const changed: string[] = []
  assert.equal(
    await nativeReply({
      ...input,
      mode: 'full',
      onFileChange: (file) => changed.push(file),
      text: 'tools:command_execution,file_change,mcp_tool_call,web_search',
    }),
    'Result after tools',
  )
  assert.deepEqual(changed, ['notes.md'])
  const [call] = await calls()
  assert.equal(call!.cwd, input.directory)
  assert.equal(call!.codexHome, input.runtime.home)
  assert.ok(call!.args.includes('danger-full-access'))
  assert.ok(call!.args.includes('live'))
  assert.ok(!call!.args.includes('--ignore-user-config'))
  assert.ok(!call!.args.includes('mcp_servers={}'))
  assert.ok(!call!.args.includes('features.shell_tool=false'))
})

test('Codex read access can inspect the worktree and search with native read-only permissions', async (t) => {
  const { input, calls } = await setup(t, 'codex')
  const env = process.env
  process.env = { ...env, CODEX_EXEC_SERVER_URL: 'http://127.0.0.1:1', CODEX_PERMISSION_PROFILE: 'ambient' }
  t.after(() => {
    process.env = env
  })
  assert.equal(
    await nativeReply({
      ...input,
      mode: 'read',
      text: 'tools:command_execution,tool_call=view_image,web_search',
    }),
    'Result after tools',
  )
  const [call] = await calls()
  assert.notEqual(call!.cwd, input.directory)
  assert.equal(call!.args[call!.args.indexOf('--cd') + 1], input.directory)
  assert.equal(call!.codexExecServer, undefined)
  assert.equal(call!.codexPermissionProfile, undefined)
  for (const flag of [
    '--ignore-user-config',
    '--ignore-rules',
    'read-only',
    'approval_policy="never"',
    'live',
    'features.plugins=false',
    'features.hooks=false',
    'mcp_servers={}',
  ])
    assert.ok(call!.args.includes(flag), flag)
  assert.ok(!call!.args.includes('features.shell_tool=false'))
  await assert.rejects(nativeReply({ ...input, mode: 'read', text: 'tools:mcp_tool_call' }), /許可/)
})

test('Codex managed commands use an isolated work directory and only native web search', async (t) => {
  const { input, calls } = await setup(t, 'codex')
  assert.equal(
    await nativeReply({ ...input, mode: 'search', text: 'tools:web_search' }),
    'Result after tools',
  )
  const [call] = await calls()
  assert.notEqual(call!.cwd, input.directory)
  assert.ok(call!.args.includes('features.shell_tool=false'))
  assert.ok(call!.args.includes('live'))
  await assert.rejects(readFile(call!.cwd), { code: 'ENOENT' })
  await assert.rejects(nativeReply({ ...input, mode: 'search', text: 'tools:command_execution' }), /許可/)
  await assert.rejects(nativeReply({ ...input, text: 'tools:web_search' }), /許可/)
})

test('Codex requires a fresh reply after native tool activity', async (t) => {
  const { input } = await setup(t, 'codex')
  await assert.rejects(
    nativeReply({ ...input, mode: 'full', text: 'tools:command_execution,missing-answer' }),
    /有効な応答/,
  )
  await assert.rejects(
    nativeReply({ ...input, mode: 'full', text: 'tools:command_execution,commentary-only' }),
    /有効な応答/,
  )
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

test('Claude exposes full workspace tools or isolated WebSearch using the assigned account', async (t) => {
  const { input, calls } = await setup(t, 'claude', 'claude--work')
  for (const mode of ['full', 'search'] as const) {
    assert.equal(await nativeReply({ ...input, mode }), 'Claude answer')
    const call = (await calls()).at(-1)!
    const tools = call.args[call.args.indexOf('--tools') + 1]
    const allowed = call.args[call.args.indexOf('--allowedTools') + 1]
    assert.equal(call.claudeHome, input.runtime.home)
    assert.equal(JSON.parse(call.args[call.args.indexOf('--settings') + 1]!).disableAllHooks, true)
    if (mode === 'full') {
      assert.equal(call.cwd, input.directory)
      assert.equal(call.claudeScrub, '1')
      assert.equal(tools, 'default')
      for (const tool of ['Bash', 'Read', 'Edit', 'WebSearch']) assert.ok(allowed?.split(',').includes(tool))
    } else {
      assert.notEqual(call.cwd, input.directory)
      assert.equal(tools, 'WebSearch')
      assert.equal(allowed, 'WebSearch')
    }
  }
})

test('Copilot grants full workspace tools without forwarding login tokens to its shell', async (t) => {
  const { input, calls } = await setup(t, 'copilot')
  const previous = process.env
  process.env = { ...previous, UNRELATED_NATIVE_TEST_VALUE: 'private' }
  t.after(() => {
    process.env = previous
  })
  assert.equal(await nativeReply({ ...input, mode: 'full' }), 'Copilot answer')
  const [call] = await calls()
  assert.equal(call!.cwd, input.directory)
  assert.equal(call!.ambientPresent, false)
  assert.ok(call!.args.includes('--allow-all'))
  assert.ok(call!.args.every((arg) => !arg.startsWith('--available-tools')))
  const secrets = call!.args
    .find((arg) => arg.startsWith('--secret-env-vars='))
    ?.split('=')[1]
    ?.split(',')
  for (const name of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) assert.ok(secrets?.includes(name))
})

for (const mode of ['full', 'search'] as const) {
  test('OpenCode honors the ' + mode + ' session rule before processing tool events', async (t) => {
    const { input, calls } = await setup(t, 'opencode')
    await writeFile(
      join(input.runtime.home!, 'auth.json'),
      JSON.stringify({
        openai: { type: 'api', key: 'test-selected' },
        unrelated: { type: 'api', key: 'test-other' },
      }),
    )
    const rule = { action: '*', resource: '*', effect: mode === 'full' ? 'allow' : 'deny' }
    const rules = mode === 'full' ? [rule] : [rule, { action: 'websearch', resource: '*', effect: 'allow' }]
    let directory: string | undefined
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const emit = (type: string, data: object = {}) =>
      stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ type, data }) + '\n\n'))
    let promptSent = false
    t.mock.method(globalThis, 'fetch', async (href: string, options: RequestInit) => {
      switch (new URL(href).pathname) {
        case '/api/info':
          return Response.json({ version: '2.6.7' })
        case '/api/event':
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller
                emit('server.connected')
              },
            }),
          )
        case '/api/session': {
          const body = JSON.parse(String(options.body))
          assert.deepEqual(body.permissions, rules)
          directory = body.location.directory
          return Response.json({ data: { id: 'ses_local', permissions: body.permissions } })
        }
        case '/api/session/ses_local/prompt':
          promptSent = true
          emit('session.text.ended', {
            sessionID: 'ses_local',
            assistantMessageID: 'progress',
            ordinal: 0,
            text: '調査します。',
          })
          emit('session.tool.input.started', {
            sessionID: 'ses_local',
            name: mode === 'full' ? 'bash' : 'websearch',
          })
          emit('session.tool.called', { sessionID: 'ses_local' })
          emit('session.text.ended', {
            sessionID: 'ses_local',
            assistantMessageID: 'answer',
            ordinal: 0,
            text: 'Answer',
          })
          emit('session.execution.succeeded', { sessionID: 'ses_local' })
          return Response.json({})
        case '/api/session/ses_local':
          return new Response(null, { status: 204 })
        default:
          throw new Error('unexpected OpenCode request')
      }
    })
    assert.equal(await nativeReply({ ...input, mode }), 'Answer')
    const [call] = await calls()
    assert.equal(promptSent, true)
    assert.equal(directory, call?.cwd)
    assert.equal(directory === input.directory, mode === 'full')
    if (mode === 'full') {
      assert.deepEqual(call?.opencodeAccounts, ['openai'])
      assert.equal(call?.opencodeEnvKey, false)
    }
    const config = JSON.parse(String(call?.opencodeConfig))
    assert.deepEqual(
      config.permission,
      mode === 'full' ? { '*': 'allow' } : { '*': 'deny', websearch: 'allow' },
    )
  })
}
