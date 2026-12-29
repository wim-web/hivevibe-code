import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Progress, RunPolicy } from '../src/host/harness.ts'
import { piHarness } from '../src/host/pi.ts'

function fixture(t: TestContext, binary = resolve('tests/pi-fixture.mjs')) {
  const dir = mkdtempSync(join(tmpdir(), 'hvc-pi-'))
  const original = process.env.HVC_PI_BINARY
  process.env.HVC_PI_BINARY = binary
  t.after(() => {
    if (original) process.env.HVC_PI_BINARY = original
    else delete process.env.HVC_PI_BINARY
    rmSync(dir, { recursive: true, force: true })
  })
  const harness = piHarness(dir)
  const controller = new AbortController()
  const updates: Progress[] = []
  const run = (prompt: string, session?: Uint8Array) =>
    harness.run({
      prompt,
      session,
      signal: controller.signal,
      progress: (update) => {
        updates.push(update)
        if (update.text === '書きかけ') controller.abort()
      },
    })
  return { run, updates, dir, harness }
}

test('Pi handles split UTF-8 and Unicode separators and uses the authoritative reply and saved session', async (t) => {
  const { run, updates, dir } = fixture(t)
  const session = await run('stream')
  assert.deepEqual(updates, [
    { type: 'update', text: '', model: 'fixture' },
    { type: 'update', text: '🐝\u2028続き', model: 'fixture' },
    { type: 'reply', text: '確定した本文', model: 'fixture' },
  ])
  await run('context', session)
  assert.equal(updates.at(-1)?.text, 'stream')
  assert.deepEqual(readdirSync(dir), ['requests'])
})

test('Pi waits through an automatic retry instead of treating agent_end as final', async (t) => {
  const { run, updates } = fixture(t)
  await run('retry')
  assert.equal(updates.at(-1)?.type, 'reply')
  assert.equal(updates.at(-1)?.text, '受信 retry')
})

test('a session that did not restore cannot silently start an unrelated conversation', async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('context', Buffer.from('[]')), /復元/)
  assert.deepEqual(readdirSync(dir), [])
})

test('an abort request reaches Pi and the process and working directory are cleaned up', async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('pause'), /停止/)
  assert.equal(readFileSync(join(dir, 'aborts'), 'utf8'), 'abort\n')
  assert.deepEqual(readdirSync(dir).sort(), ['aborts', 'requests'])
})

test('a process that ignores stdin and cancellation is terminated', { timeout: 5000 }, async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('hang'), /停止/)
  assert.deepEqual(readdirSync(dir), ['requests'])
})

test('an unavailable Pi gives an actionable error', async (t) => {
  const { run } = fixture(t, '/missing/pi-cli')
  await assert.rejects(run('A'), /起動/)
})

test('a descendant holding stdout cannot prevent shutdown', { timeout: 4000 }, async (t) => {
  const { run } = fixture(t)
  await assert.rejects(run('orphan'), /終了/)
})

for (const [prompt, match] of [
  ['reject', /認証/],
  ['fail', /利用上限/],
  ['malformed', /読み取れ/],
  ['exit', /終了/],
] as const) {
  test('Pi handles ' + prompt + ' without exposing diagnostics', async (t) => {
    const { run } = fixture(t)
    await assert.rejects(run(prompt), (error: Error) => {
      assert.match(error.message, match)
      assert.doesNotMatch(error.message, /CLI_PRIVATE_DATA/)
      return true
    })
  })
}

test('Pi picker, model, effort, Codex priority and attached text reach the configured RPC process', async (t) => {
  const { dir, harness } = fixture(t)
  const { catalog } = await import('../src/host/catalog.ts')
  const { writeFileSync } = await import('node:fs')
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = dir
  t.after(() => {
    if (previous) process.env.CODEX_HOME = previous
    else delete process.env.CODEX_HOME
  })
  writeFileSync(
    join(dir, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'gpt-fixture', service_tiers: [{ id: 'priority' }] }] }),
  )
  const { models, current } = await catalog(dir)
  assert.equal(current?.id, 'fixture')
  assert.equal(models.length, 2)
  assert.ok(models[1]?.supportsFast)
  const selection = { provider: 'openai-codex', id: 'gpt-fixture', effort: 'high', fast: true }
  const input = {
    prompt: '読む',
    session: undefined,
    signal: new AbortController().signal,
    progress: () => {},
    options: {
      permission: 'chat' as const,
      selection,
      files: [{ name: 'memo.md', type: 'text' as const, data: '本文' }],
    },
  }
  await harness.run(input)
  assert.equal(JSON.parse(readFileSync(join(dir, 'tiers'), 'utf8')).service_tier, 'priority')
  assert.equal(JSON.parse(readFileSync(join(dir, 'requests'), 'utf8')), '読む\n\n添付ファイル memo.md\n本文')
  await assert.rejects(
    harness.run({
      ...input,
      options: { ...input.options, selection: { ...selection, id: 'missing', fast: false } },
    }),
    /モデルまたはEffort/,
  )
})

test('supervised tools fail closed, chat denies tools and auto edit still asks for commands', async () => {
  const { policy } = await import('../src/host/pi-policy.ts')
  for (const permission of ['chat', 'ask', 'edit', 'full'] as const) {
    const hooks: Record<string, Function> = {}
    const extension = await import('data:text/javascript,' + encodeURIComponent(policy(permission, false)))
    extension.default({
      on: (key: string, fn: Function) => {
        hooks[key] = fn
      },
    })
    for (const toolName of ['read', 'edit', 'write', 'bash']) {
      let asked = 0
      const response = await hooks.tool_call!(
        { toolName, input: {} },
        {
          ui: {
            confirm: async () => {
              asked++
              return false
            },
          },
        },
      )
      const need = permission === 'ask' || (permission === 'edit' && toolName === 'bash')
      assert.equal(asked, Number(need))
      assert.equal(!!response?.block, need || permission === 'chat')
    }
  }
})

test('Pi gets the saved path of an arbitrary binary attachment, never an image or a base64 prompt', async (t) => {
  const { dir, harness } = fixture(t)
  const { attachmentStore, attachmentPath } = await import('../src/host/attachments.ts')
  const { readAttachments } = await import('../src/ui/attachments.ts')
  const store = attachmentStore(dir)
  const files = await readAttachments(
    [new File([Uint8Array.of(80, 75, 0, 1, 255)], 'a b.zip')],
    [],
    store.write,
  )
  const options = { permission: 'ask' as const, files }
  store.send(options, () => ({ ok: true }))
  const run = () =>
    harness.run({
      prompt: '展開',
      session: undefined,
      signal: new AbortController().signal,
      progress: () => {},
      options,
    })
  await run()
  store.reset()
  await run()
  const path = attachmentPath(dir, files[0]!)
  const expected = '展開\n\n添付ファイル（ローカルパス） ' + JSON.stringify(path)
  const requests = readFileSync(join(dir, 'workspace', 'requests'), 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
  assert.deepEqual(requests, [expected, expected])
  assert.deepEqual(readFileSync(path), Buffer.from([80, 75, 0, 1, 255]))
})

test(
  'Pi read-only inspection commands go through the role approval',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { harness, dir } = fixture(t)
    for (const allow of [false, true]) {
      let answer = ''
      const asked: string[] = []
      await harness.run({
        prompt: 'inspect-check',
        session: undefined,
        signal: new AbortController().signal,
        progress(p) {
          if (p.type === 'reply') answer = p.text
        },
        options: { permission: 'ask', files: [] },
        policy: {
          system: 'test',
          directory: dir,
          readOnly: true,
          async authorize(tool, _directory, payload) {
            asked.push(tool, JSON.parse(payload).command)
            return allow
          },
        },
      })
      assert.deepEqual(asked, ['inspect', 'printf pi-ok'])
      assert.equal(JSON.parse(answer).ok, allow)
      if (allow) assert.equal(JSON.parse(answer).output, 'pi-ok')
    }
  },
)

test('chat-only Pi reads indexed memory through the host and receives no filesystem tools', async (t) => {
  const { dir, harness } = fixture(t)
  const { ScopedMemory, memoryInstructions } = await import('../src/host/memory.ts')
  const wasm = new WebAssembly.Module(readFileSync(new URL('../dist/turn.wasm', import.meta.url)))
  const memory = new ScopedMemory(new WebAssembly.Instance(wasm).exports, join(dir, 'memory'))
  const scope = { role: 'task', project: dir } as const
  const assistant = { role: 'assistant' } as const
  assert.equal(
    memory.compareAndSave(scope, memory.read(scope), [
      { action: 'decide', key: 'inbox-filters', text: 'FULL NOTE BODY' },
    ]).ok,
    true,
  )
  assert.equal(
    memory.compareAndSave(assistant, memory.read(assistant), [
      { action: 'decide', key: 'private', text: 'OTHER SCOPE BODY' },
    ]).ok,
    true,
  )

  const basis = memory.read(scope)
  let result = ''
  await harness.run({
    prompt: 'memory-check',
    scope,
    session: undefined,
    signal: new AbortController().signal,
    options: { permission: 'chat', files: [] },
    progress: (update) => {
      if (update.type === 'reply') result = update.text
    },
    policy: {
      system: memoryInstructions(),
      turnContext: JSON.stringify({ index: basis.index }),
      readOnly: false,
      readMemory: (target) => memory.readDetail(scope, basis, target),
      authorize: async () => assert.fail('memory reads do not request permission for filesystem tools'),
    },
  })
  assert.deepEqual(JSON.parse(result), [
    {
      ok: true,
      detail: {
        key: 'inbox-filters',
        topic: 'inbox filters',
        version: 1,
        status: 'decision',
        text: 'FULL NOTE BODY',
      },
    },
    { ok: false, reason: 'invalid' },
    { ok: false, reason: 'invalid' },
  ])
  assert.equal(memory.compareAndSave(scope, basis, [{ action: 'forget', key: 'inbox-filters' }]).ok, true)
})

function managed(
  harness: ReturnType<typeof piHarness>,
  prompt: string,
  started: NonNullable<RunPolicy['started']>,
  replies: string[] = [],
) {
  return harness.run({
    prompt,
    session: undefined,
    signal: new AbortController().signal,
    policy: { system: '', readOnly: true, authorize: async () => false, started },
    progress(event) {
      if (event.type === 'reply') replies.push(event.text)
    },
  })
}

for (const prompt of ['reverse', 'queued', 'handled', 'only-event', 'only-ack', 'wrong-id']) {
  test('a managed Pi start requires both pieces of evidence: ' + prompt, async (t) => {
    const { harness } = fixture(t)
    let starts = 0
    const run = managed(harness, prompt, () => {
      starts++
    })
    if (prompt === 'reverse') await run
    else await assert.rejects(run, prompt === 'handled' ? /コマンド/ : /確認できません/)
    assert.equal(starts, Number(prompt === 'reverse'))
  })
}

for (const scenario of ['normal', 'late-ack', 'refuse', 'lost', 'stale']) {
  test('Pi correlates steering with a fresh user and assistant message: ' + scenario, async (t) => {
    const { harness, dir } = fixture(t)
    const replies: string[] = []
    const statuses: string[] = []
    const run = managed(
      harness,
      'steer-' + scenario,
      (steer) => {
        assert.ok(steer?.({ messageId: 'm', version: 2, text: 'JPEG' }, (status) => statuses.push(status)))
      },
      replies,
    )
    if (scenario === 'stale') await assert.rejects(run, /完了しません/)
    else await run
    assert.equal(
      JSON.parse(readFileSync(join(dir, 'steers'), 'utf8'))
        .split('\n')
        .at(-1),
      'JPEG',
    )
    assert.deepEqual(statuses, [
      scenario === 'refuse' ? 'rejected' : scenario === 'lost' ? 'uncertain' : 'received',
    ])
    if (scenario === 'normal' || scenario === 'late-ack') assert.equal(replies.at(-1), 'corrected answer')
  })
}

test('Pi appends role instructions to its native profile and streams each tool call before the reply', async (t) => {
  const { harness } = fixture(t)
  const updates: Progress[] = []
  await harness.run({
    prompt: 'native-tools',
    session: undefined,
    signal: new AbortController().signal,
    policy: {
      system: 'role instructions',
      turnContext: 'current task state',
      readOnly: false,
      authorize: async () => true,
    },
    options: { permission: 'ask', files: [] },
    progress: (update) => updates.push(update),
  })
  assert.deepEqual(
    updates.filter((update) => 'activity' in update),
    [
      { type: 'update', text: '途中', model: 'fixture', activity: 'read README' },
      { type: 'update', text: '途中', model: 'fixture', activity: 'grep needle' },
    ],
  )
  assert.equal(updates.at(-1)?.type, 'reply')
})

test('Pi installs the saved key in memory while tools still go through host approval', async (t) => {
  const { dir } = fixture(t)
  const harness = piHarness(dir, undefined, {
    args: ['--fixture-expect-credential'],
    credential: { name: 'ANTHROPIC_API_KEY', value: 'hvc-fixture-saved-key' },
  })
  const asked: string[] = []
  const updates: Progress[] = []
  const session = await harness.run({
    prompt: 'pending-confirmation',
    session: undefined,
    signal: new AbortController().signal,
    policy: {
      system: '',
      readOnly: false,
      authorize: async (tool) => {
        asked.push(tool)
        return false
      },
    },
    options: {
      permission: 'ask',
      files: [],
      selection: { provider: 'anthropic', id: 'fixture', effort: 'medium', fast: false },
    },
    progress: (update) => updates.push(update),
  })
  assert.deepEqual(asked, ['read'])
  assert.equal(updates.at(-1)?.text, 'denied')
  assert.doesNotMatch(Buffer.from(session).toString(), /hvc-fixture-saved-key/)
})

test('Pi stops before sending if the installed version cannot accept in-memory credentials', async (t) => {
  const { dir } = fixture(t)
  const harness = piHarness(dir, undefined, {
    args: ['--fixture-no-key-api'],
    credential: { name: 'ANTHROPIC_API_KEY', value: 'fixture' },
  })
  await assert.rejects(
    harness.run({
      prompt: 'never sent',
      session: undefined,
      signal: new AbortController().signal,
      progress: () => {},
      policy: { directory: dir, system: 'role', readOnly: false, authorize: async () => true },
      options: {
        permission: 'ask',
        files: [],
        selection: { provider: 'anthropic', id: 'fixture', effort: 'medium', fast: false },
      },
    }),
    /保存済みキー/,
  )
  assert.deepEqual(readdirSync(dir), [])
})

test('Pi discovers project Claude and Codex skills only within the trusted repository', async (t) => {
  const { otherAgentSkills } = await import('../src/host/pi-launch.ts')
  const { dir } = fixture(t)
  const root = realpathSync(dir)
  const repo = join(root, 'repo')
  const sub = join(repo, 'sub')
  const projectSkill = join(repo, '.claude', 'skills')
  const nestedSkill = join(sub, '.codex', 'skills')
  const outside = join(root, '.codex', 'skills')
  for (const folder of [outside, projectSkill, nestedSkill, join(repo, '.git')])
    mkdirSync(folder, { recursive: true })
  const oldHome = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = root
  t.after(() => {
    if (oldHome === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldHome
  })
  assert.ok(!(await otherAgentSkills(sub)).includes(projectSkill))
  writeFileSync(join(root, 'trust.json'), JSON.stringify({ [repo]: true }))
  const trusted = await otherAgentSkills(sub)
  assert.ok(trusted.includes(projectSkill) && trusted.includes(nestedSkill))
  assert.ok(!trusted.includes(outside))
  writeFileSync(join(root, 'trust.json'), JSON.stringify({ [repo]: true, [sub]: false }))
  assert.ok(!(await otherAgentSkills(sub)).includes(nestedSkill))
})

test('Pi loads native packages and MCP for every public tool mode and keeps host authorization', async (t) => {
  const { dir } = fixture(t)
  for (const [permission, readOnly, key, enabled] of [
    ['full', false, false, true],
    ['full', true, false, true],
    ['full', false, true, true],
    ['ask', false, false, true],
    ['ask', false, true, true],
    ['ask', true, true, true],
    ['edit', false, false, true],
    ['edit', false, true, true],
    ['auto', false, false, true],
    ['chat', false, false, false],
    ['chat', true, true, false],
  ] as const) {
    let approval = ''
    const harness = piHarness(dir, undefined, {
      args: [],
      credential: key ? { name: 'ANTHROPIC_API_KEY', value: 'hvc-fixture-saved-key' } : undefined,
    })
    await harness.run({
      prompt: enabled ? 'extensions-on' : 'extensions-off',
      session: undefined,
      signal: new AbortController().signal,
      policy: {
        directory: dir,
        system: 'role',
        readOnly,
        approveNative: async (tool) => {
          approval = 'native ' + tool
          return false
        },
        authorize: async (tool) => {
          approval = tool
          return false
        },
      },
      options: {
        permission,
        files: [],
        selection: { provider: 'anthropic', id: 'fixture', effort: 'medium', fast: false },
      },
      progress: () => {},
    })
    assert.equal(approval, enabled ? (readOnly ? 'native ' : '') + 'mcp__demo__list' : '')
  }
})

test('Pi saved-key profiles retain installed user resources with a private settings and account layer', async (t) => {
  const { dir } = fixture(t)
  const { prepareKeyProfile } = await import('../src/host/pi-launch.ts')
  const home = join(dir, 'user-profile')
  const overlay = join(dir, 'overlay')
  mkdirSync(home)
  mkdirSync(overlay)
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  })
  const resources = ['extensions', 'themes', 'git', 'npm', 'packages']
  for (const name of resources) mkdirSync(join(home, name))
  writeFileSync(join(home, 'mcp.json'), '{"mcpServers":{}}')
  writeFileSync(join(home, 'auth.json'), '{"other":"unrelated credential"}')
  writeFileSync(join(home, 'models.json'), '{"providers":{"other":{"apiKey":"unrelated credential"}}}')
  const settings = {
    extensions: ['+./custom/main.ts', '-builtin:tool-search'],
    packages: ['npm:fixture', { source: '../local-package', skills: [] }],
    defaultTools: ['+find'],
  }
  writeFileSync(join(home, 'settings.json'), JSON.stringify(settings))
  await prepareKeyProfile(overlay, 'openai', true)
  for (const resource of [...resources, 'mcp.json'])
    assert.equal(realpathSync(join(overlay, resource)), realpathSync(join(home, resource)))
  assert.deepEqual(JSON.parse(readFileSync(join(overlay, 'settings.json'), 'utf8')), {
    ...settings,
    extensions: ['+' + join(home, 'custom/main.ts'), '-builtin:tool-search'],
    packages: ['npm:fixture', { source: join(dir, 'local-package'), skills: [] }],
  })
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')), settings)
  assert.deepEqual(JSON.parse(readFileSync(join(overlay, 'models.json'), 'utf8')), {
    providers: { openai: { apiKey: 'hvc-awaiting-credential' } },
  })
  assert.ok(!readdirSync(overlay).includes('auth.json'))
})
