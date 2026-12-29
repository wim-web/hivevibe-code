import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createProviders, piKeyEnvironment } from '../src/host/providers.ts'
import {
  accountName,
  providerCatalog,
  providerName,
  type ProviderChange,
  type ProviderResult,
  type Providers,
} from '../src/providers.ts'
import { type Catalog, type Model, validModelOptions, validSelection } from '../src/settings.ts'

function row(provider: string, id: string): Model {
  return {
    provider,
    id,
    name: id,
    effort: 'medium',
    levels: ['medium', 'high'],
    fast: false,
    supportsFast: false,
  }
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hvc-providers-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const keys = new Map<string, string>()
  const used = new Set<string>()
  let settings: unknown
  let pi: () => Promise<Catalog> = async () => ({ models: [] })
  let save: (value: unknown) => void = (value) => {
    settings = JSON.parse(JSON.stringify(value))
  }
  const open = () =>
    createProviders({
      root,
      env: {
        HOME: root,
        PATH: bin,
        COPILOT_TEST_LOG: join(root, 'acp.jsonl'),
        ANTHROPIC_API_KEY: 'fixture-default-environment-key',
      },
      load: () => settings,
      save: (value) => save(value),
      pi: () => pi(),
      inUse: (id) => used.has(id),
      vault: {
        async get(id) {
          return keys.get(id)
        },
        async set(id, value) {
          if (value === null) keys.delete(id)
          else keys.set(id, value)
        },
      },
    })
  return {
    root,
    keys,
    used,
    open,
    app: open(),
    settings: () => settings,
    catalog: (callback: () => Promise<Catalog>) => {
      pi = callback
    },
    save: (callback: (value: unknown) => void) => {
      save = callback
    },
    async file(name: string, data: unknown) {
      const path = join(root, name)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, JSON.stringify(data))
      return path
    },
    async binary(name: string) {
      const path = join(bin, name)
      const script =
        name === 'claude' ? await readFile(new URL('./fixtures/native-cli.mjs', import.meta.url), 'utf8') : ''
      const fixtureName =
        name === 'copilot' ? 'copilot-acp.mjs' : name === 'opencode' ? 'opencode-server.ts' : undefined
      const command = fixtureName
        ? '#!' +
          process.execPath +
          '\nvoid import(' +
          JSON.stringify(new URL('./fixtures/' + fixtureName, import.meta.url).href) +
          ')\n'
        : script && '#!' + process.execPath + '\n' + script
      await writeFile(path, command)
      await chmod(path, 0o700)
      return path
    },
  }
}

function entry(list: Providers, id: string) {
  const value = list.entries.find((row) => row.id === id)
  assert.ok(value, id)
  return value
}

function success(result: ProviderResult) {
  assert.ok(result.ok, !result.ok ? result.error : '')
  return result
}

test('inventory names identify the provider or API key in settings and when adding an account', async (t) => {
  const f = await fixture(t)
  const initial = await f.app.list()
  assert.deepEqual(
    initial.entries.map(({ name }) => name),
    ['Codex', 'Claude', 'GitHub Copilot', 'OpenCode'],
  )
  const candidates = Object.fromEntries(initial.addable.map(({ id, name }) => [id, name]))
  assert.partialDeepStrictEqual(candidates, {
    codex: 'Codex',
    claude: 'Claude',
    local: 'ローカル（OpenAI 互換）',
    'openai-codex': 'ChatGPT',
    anthropic: 'Claude',
    'github-copilot': 'GitHub Copilot',
    openai: 'OpenAI（API キー）',
    google: 'Google（API キー）',
    mistral: 'Mistral（API キー）',
    groq: 'Groq（API キー）',
    openrouter: 'OpenRouter（API キー）',
    xai: 'xAI（API キー）',
    deepseek: 'DeepSeek（API キー）',
  })
  f.catalog(async () => ({
    models: ['openai-codex', 'anthropic', 'github-copilot', 'openai', 'custom-pi'].map((id) =>
      row(id, 'demo'),
    ),
  }))
  const withModels = await f.app.list(true)
  assert.deepEqual(
    withModels.entries.filter(({ kind }) => kind === 'pi').map(({ name }) => name),
    ['ChatGPT', 'Claude', 'GitHub Copilot', 'OpenAI（API キー）', 'custom-pi'],
  )
})

test('flat account names distinguish Pi sign-ins and preserve custom labels', () => {
  for (const [id, expected] of [
    ['codex--work', 'Codex'],
    ['claude--work', 'Claude'],
    ['openai-codex', 'ChatGPT（Pi）'],
    ['anthropic', 'Claude（Pi）'],
    ['github-copilot', 'GitHub Copilot（Pi）'],
    ['openai', 'OpenAI（API キー）'],
    ['local', 'ローカル（OpenAI 互換）'],
    ['custom-pi', 'custom-pi'],
  ] as const) {
    const entry = { id, name: providerName(id), preferences: {} }
    assert.equal(accountName(entry), expected)
    assert.equal(accountName({ ...entry, preferences: { label: 'Work' } }), 'Work')
  }
})

test('native and Pi routes stay separate and native cache capabilities feed the ordered picker', async (t) => {
  const f = await fixture(t)
  const app = f.app
  const codex = await f.binary('codex')
  await f.binary('copilot')
  await f.file('.codex/auth.json', { tokens: { access_token: 'fixture-native-only' } })
  await f.file('.codex/models_cache.json', {
    models: [
      {
        slug: 'fixture-common',
        display_name: 'Fixture common',
        visibility: 'list',
        default_reasoning_level: 'xhigh',
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'xhigh' }],
        additional_speed_tiers: ['fast'],
      },
      { slug: 'fixture-next', visibility: 'list' },
      { slug: 'fixture-hidden-from-cli', visibility: 'hide' },
    ],
  })
  const selected = row('openai-codex', 'fixture-common')
  f.catalog(async () => ({
    models: [{ ...selected, secret: 'fixture-catalog-metadata' }, row('anthropic', 'fixture-claude')],
    current: selected,
  }))
  const initial = await app.list()
  assert.deepEqual(
    initial.entries.map((row) => [row.id, row.kind, row.status]),
    [
      ['codex', 'codex', 'ready'],
      ['claude', 'claude', 'missing'],
      ['copilot', 'copilot', 'ready'],
      ['opencode', 'opencode', 'disabled'],
      ['openai-codex', 'pi', 'ready'],
      ['anthropic', 'pi', 'ready'],
    ],
  )
  assert.equal(JSON.stringify(initial).includes('fixture-native-only'), false)
  assert.equal(JSON.stringify(initial).includes('fixture-catalog-metadata'), false)
  assert.equal(entry(initial, 'codex').models[0]?.supportsFast, true)
  assert.deepEqual(entry(initial, 'codex').models[0]?.levels, ['medium', 'xhigh'])
  assert.equal(entry(initial, 'openai-codex').models[0]?.supportsFast, false)
  assert.equal(app.current()?.provider, 'openai-codex')
  assert.equal((await app.runtime('codex'))?.binary, codex)
  assert.equal(await app.runtime('claude'), undefined)
  assert.equal(await app.runtime('opencode'), undefined)
  const edited = success(
    await app.update({
      kind: 'edit',
      id: 'codex',
      patch: {
        label: 'Fixture',
        order: ['fixture-custom', 'fixture-next'],
        hidden: ['fixture-next'],
        customModels: ['fixture-custom'],
      },
    }),
  )
  assert.deepEqual(
    entry(edited.list, 'codex').models.map((row) => row.id),
    ['fixture-custom', 'fixture-next', 'fixture-common'],
  )
  assert.deepEqual(
    providerCatalog(edited.list)
      .models.filter((model) => model.provider === 'codex')
      .map((model) => model.id),
    ['fixture-custom', 'fixture-common'],
  )
  const disabled = success(await app.update({ kind: 'edit', id: 'openai-codex', patch: { enabled: false } }))
  assert.equal(
    providerCatalog(disabled.list).models.some((model) => model.provider === 'openai-codex'),
    false,
  )
  assert.equal(app.current()?.id, 'fixture-custom')
  assert.equal(await app.runtime('openai-codex'), undefined)
})

test('Copilot uses the ACP catalog without a local auth file and shares a probe between list and runtime', async (t) => {
  const f = await fixture(t)
  await f.binary('copilot')
  assert.equal(entry(await f.app.initial(), 'copilot').status, 'checking')
  const [first, runtime] = await Promise.all([f.app.list(), f.app.runtime('copilot')])
  const listed = entry(first, 'copilot')
  assert.equal(listed.status, 'ready')
  assert.deepEqual(
    listed.models.map(({ id }) => id),
    ['auto', 'fixture-model'],
  )
  assert.deepEqual(listed.models[1]?.levels, ['low', 'high'])
  assert.deepEqual(runtime?.entry.models, listed.models)
  const calls = async () =>
    (await readFile(join(f.root, 'acp.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  assert.equal((await calls()).filter((m) => m.method === 'session/new').length, 1)
  await f.app.list(true)
  assert.equal((await calls()).filter((m) => m.method === 'session/new').length, 2)
  assert.equal(
    (await calls()).some((m) => m.method === 'session/prompt'),
    false,
  )
})

test('local OpenCode lists free models, efforts, and provider-specific variants without a login', async (t) => {
  const f = await fixture(t)
  await f.binary('opencode')
  const result = success(await f.app.update({ kind: 'edit', id: 'opencode', patch: { enabled: true } }))
  const found = entry(result.list, 'opencode')
  assert.equal(found.status, 'ready')
  assert.equal(found.models[0]?.id, 'opencode/hy4-flash-free')
  assert.deepEqual(found.models.find((m) => m.id === 'openai/gpt-5.5')?.levels, [
    'off',
    'low',
    'medium',
    'high',
    'xhigh',
  ])
  const thinker = found.models.find((m) => m.id === 'custom/thinker')!
  assert.ok(thinker)
  const selected = { ...thinker, modelOptions: { variant: 'deep' } }
  assert.ok(validSelection(selected) && validModelOptions(thinker, selected))
  assert.equal(validModelOptions(thinker, { ...thinker, modelOptions: { variant: 'unknown' } }), false)
  assert.equal(validModelOptions(thinker, { ...thinker, modelOptions: { allow_all: 'on' } }), false)
})

test('initial discovery and a Codex send do not wait for Claude or start its CLI', async (t) => {
  const f = await fixture(t)
  await f.binary('claude')
  await f.binary('codex')
  await f.file('.codex/auth.json', { OPENAI_API_KEY: 'fixture' })
  const initial = await f.app.initial()
  assert.equal(entry(initial, 'claude').status, 'checking')
  assert.equal(initial.current?.provider, 'codex')
  assert.equal((await f.app.runtime('codex'))?.entry.status, 'ready')
  await assert.rejects(readFile(join(f.root, 'bin/calls.jsonl')), { code: 'ENOENT' })
  assert.equal(entry(await f.app.list(), 'claude').status, 'ready')
})

test('a pending default does not silently switch a conversation to a lower-priority provider', async (t) => {
  const f = await fixture(t)
  await f.binary('claude')
  f.catalog(async () => ({ models: [row('anthropic', 'pi-only')] }))
  assert.equal((await f.app.initial()).current, undefined)
  assert.equal((await f.app.list()).current?.provider, 'claude')
})

test('the configured Claude alias stays runnable without duplicating its resolved model in the picker', async (t) => {
  const f = await fixture(t)
  await f.binary('claude')
  await f.file('.claude/settings.json', { model: 'sonnet' })
  await f.file('.claude/models.fixture.json', [{ value: 'sonnet', resolvedModel: 'future-sonnet' }])
  assert.deepEqual(
    entry(await f.app.list(), 'claude').models.map((m) => m.id),
    ['future-sonnet'],
  )
  assert.ok((await f.app.runtime('claude'))?.entry.models.some((m) => m.id === 'sonnet'))
})

test('Claude uses only the account’s reported models and refreshes without sending a prompt', async (t) => {
  const f = await fixture(t)
  await f.binary('claude')
  const file = '.claude/models.fixture.json'
  await f.file(file, [
    { value: 'default', resolvedModel: 'new-model' },
    { value: 'light', displayName: 'Light' },
    {
      value: 'alias',
      resolvedModel: 'new-model',
      displayName: 'New',
      supportsEffort: true,
      supportedEffortLevels: ['medium', 'invalid', 'max'],
      supportsFastMode: true,
    },
    { value: 'NEW-model' },
    { value: 'bad model' },
    { value: 'older', overflow: true },
  ])
  const [first, concurrent] = await Promise.all([f.app.list(), f.app.list()])
  const models = entry(first, 'claude').models
  assert.deepEqual(
    models.map((m) => m.id),
    ['new-model', 'light', 'older'],
  )
  assert.partialDeepStrictEqual(models[0], { name: 'New', levels: ['medium', 'max'], supportsFast: true })
  assert.deepEqual(entry(concurrent, 'claude').models, models)
  assert.deepEqual((await f.app.runtime('claude'))?.entry.models, models)
  const calls = async () =>
    (await readFile(join(f.root, 'bin/calls.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  const [call] = await calls()
  assert.equal((await calls()).length, 1)
  assert.deepEqual(JSON.parse(call.prompt).request, { subtype: 'initialize' })
  assert.ok(call.args.includes('--no-session-persistence'))
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
  await assert.rejects(realpath(call.cwd), { code: 'ENOENT' })
  await f.file(file, [{ value: 'refreshed' }])
  assert.deepEqual(
    entry(await f.app.list(true), 'claude').models.map((m) => m.id),
    ['refreshed'],
  )
  await f.file(file, [])
  const failed = entry(await f.app.list(true), 'claude')
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.models, [])
  const manual = success(
    await f.app.update({ kind: 'edit', id: 'claude', patch: { customModels: ['custom'] } }),
  )
  assert.deepEqual(
    entry(manual.list, 'claude').models.map((m) => m.id),
    ['custom'],
  )
  await f.app.update({ kind: 'edit', id: 'claude', patch: { enabled: false } })
  const count = (await calls()).length
  await f.app.list(true)
  assert.equal((await calls()).length, count)
})

test('named accounts require unique identities, isolate authentication, and preserve identity through reset', async (t) => {
  const f = await fixture(t)
  const app = f.app
  await f.binary('claude')
  await mkdir(join(f.root, '.claude'))
  await symlink(join(f.root, '.claude'), join(f.root, 'alias'))
  const aliased = await app.update({ kind: 'add', candidate: 'claude', name: 'Alias', home: '~/alias' })
  assert.equal(aliased.ok, false)
  const requests = await Promise.all([
    app.update({ kind: 'add', candidate: 'claude', name: 'Work' }),
    app.update({ kind: 'add', candidate: 'claude', name: 'work' }),
  ])
  const added = success(requests[0]!)
  assert.equal(requests[1]?.ok, false)
  const id = added.selected!
  assert.match(id, /^claude--[a-f\d-]+$/)
  assert.equal(entry(added.list, 'claude').status, 'ready')
  assert.equal(entry(added.list, id).status, 'unauthenticated')
  const home = entry(added.list, id).preferences.home!
  assert.ok(entry(added.list, id).signInCommand?.includes(home))
  assert.ok(entry(added.list, id).signInCommand?.includes('auth login'))
  assert.equal((await app.update({ kind: 'edit', id, patch: { home: '~/another' } })).ok, false)
  await writeFile(
    join(home, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-named-only' } }),
  )
  await writeFile(join(home, 'models.fixture.json'), JSON.stringify([{ value: 'work-only' }]))
  const work = entry(await app.list(true), id)
  assert.equal(work.status, 'ready')
  assert.deepEqual(
    work.models.map((m) => [m.provider, m.id]),
    [[id, 'work-only']],
  )
  const probes = (await readFile(join(f.root, 'bin/calls.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert.ok(probes.some((probe) => probe.claudeHome === home && !probe.claudeKey))
  const changed = success(
    await app.update({
      kind: 'edit',
      id,
      patch: { color: '青', enabled: false, args: '--verbose', customModels: ['custom'] },
    }),
  )
  assert.equal(entry(changed.list, id).status, 'disabled')
  const reset = success(await app.update({ kind: 'reset', id }))
  assert.deepEqual(entry(reset.list, id).preferences, { label: 'Work', enabled: false, home })
  f.used.add(id)
  assert.equal((await app.update({ kind: 'remove', id })).ok, false)
  assert.equal((await app.update({ kind: 'remove', id: 'claude' })).ok, false)
  f.used.delete(id)
  const removed = success(await app.update({ kind: 'remove', id }))
  assert.equal(
    removed.list.entries.some((entry) => entry.id === id),
    false,
  )
  assert.match(await readFile(join(home, '.credentials.json'), 'utf8'), /fixture-named-only/)
})

test('Pi refresh preserves exact route IDs and a removed route stays addable after restart', async (t) => {
  const f = await fixture(t)
  const app = f.app
  const github = row('github-copilot', 'fixture-model')
  let changed = false
  let failing = false
  f.catalog(async () => {
    if (failing) throw new Error('fixture-raw-error-credential')
    return { models: changed ? [github, row('openrouter', 'fixture-provider/model')] : [] }
  })
  const initial = await app.list()
  assert.ok(initial.addable.find((entry) => entry.id === 'github-copilot' && entry.auth === 'pi'))
  assert.equal(
    entry(success(await app.update({ kind: 'add', candidate: 'github-copilot' })).list, 'github-copilot')
      .status,
    'unauthenticated',
  )
  changed = true
  const refreshed = await app.list(true)
  assert.equal(entry(refreshed, 'github-copilot').status, 'ready')
  assert.equal(entry(refreshed, 'openrouter').status, 'ready')
  success(await app.update({ kind: 'remove', id: 'openrouter' }))
  const restarted = await f.open().list()
  assert.equal(
    restarted.entries.some((entry) => entry.id === 'openrouter'),
    false,
  )
  assert.ok(restarted.addable.some((entry) => entry.id === 'openrouter'))
  failing = true
  const unavailable = await app.list(true)
  assert.equal(entry(unavailable, 'github-copilot').status, 'error')
  assert.ok(unavailable.error)
  assert.equal(JSON.stringify(unavailable).includes('fixture-raw-error-credential'), false)
  assert.equal(providerCatalog(unavailable).models.length, 0)
})

test('credentials stay in the vault and a local key is scoped to its loopback endpoint', async (t) => {
  const f = await fixture(t)
  const app = f.app
  success(await app.update({ kind: 'add', candidate: 'local' }))
  assert.equal(entry(await app.list(), 'local').status, 'error')
  success(
    await app.update({
      kind: 'edit',
      id: 'local',
      patch: {
        endpoint: 'http://LOCALHOST:11434/v1/',
        customModels: ['fixture'],
        contextWindow: 16384,
        tools: true,
        images: true,
      },
    }),
  )
  const secret = 'fixture-local-private-key'
  const saved = success(await app.update({ kind: 'secret', id: 'local', value: secret }))
  assert.equal(entry(saved.list, 'local').keySaved, true)
  assert.equal(JSON.stringify(saved).includes(secret), false)
  assert.equal(JSON.stringify(f.settings()).includes(secret), false)
  assert.equal((await app.runtime('local'))?.endpoint, 'http://localhost:11434/v1')
  assert.equal((await app.runtime('local'))?.key, secret)
  success(await app.update({ kind: 'edit', id: 'local', patch: { endpoint: 'http://127.0.0.1:8080/v1' } }))
  assert.equal((await app.runtime('local'))?.key, undefined)
  for (const endpoint of [
    'https://example.test/v1',
    'http://localhost@127.0.0.1/v1',
    'http://127.0.0.1/v1?key=private',
    'http://127.0.1/v1',
  ]) {
    assert.equal((await app.update({ kind: 'edit', id: 'local', patch: { endpoint } })).ok, false)
  }
  success(await app.update({ kind: 'edit', id: 'local', patch: { endpoint: 'http://localhost:11434/v1' } }))
  assert.equal((await app.runtime('local'))?.key, secret)
  success(await app.update({ kind: 'secret', id: 'local', value: null }))
  assert.equal((await app.runtime('local'))?.key, undefined)
})

test('Pi runtime overrides accept bounded argv and malformed settings leave the account unchanged', async (t) => {
  const f = await fixture(t)
  const app = f.app
  const customPi = await f.binary('my-pi')
  success(await app.update({ kind: 'add', candidate: 'openai' }))
  assert.equal(piKeyEnvironment('openai'), 'OPENAI_API_KEY')
  success(await app.update({ kind: 'secret', id: 'openai', value: 'fixture-api-key' }))
  assert.equal(entry(await app.list(), 'openai').status, 'error')
  success(
    await app.update({
      kind: 'edit',
      id: 'openai',
      patch: { binary: customPi, args: '--no-context-files --no-skills', customModels: ['fixture-model'] },
    }),
  )
  assert.equal(entry(await app.list(), 'openai').status, 'ready')
  assert.deepEqual((await app.runtime('openai'))?.args, ['--no-context-files', '--no-skills'])
  assert.equal((await app.runtime('openai'))?.binary, customPi)
  assert.equal((await app.runtime('openai'))?.key, 'fixture-api-key')
  const before = f.settings()
  for (const patch of [
    { args: '--tools bash' },
    { args: '/work/project' },
    { args: '--api-key=fixture-private' },
    { binary: 'relative/path' },
    { label: 'line\nbreak' },
    { contextWindow: 8191 },
    { hidden: ['--model'] },
    { secret: 'fixture-private' },
    JSON.parse('{"__proto__": {"enabled":true}}'),
  ]) {
    assert.equal((await app.update({ kind: 'edit', id: 'openai', patch } as ProviderChange)).ok, false)
  }
  assert.deepEqual(f.settings(), before)
  f.save(() => {
    throw new Error('fixture-storage-failure')
  })
  assert.equal((await app.update({ kind: 'remove', id: 'openai' })).ok, false)
  assert.equal((await app.runtime('openai'))?.key, 'fixture-api-key')
  assert.equal(entry(await app.list(), 'openai').status, 'ready')
})

test('direct local models and explicit OpenCode servers do not require a Pi catalog or local OpenCode CLI', async (t) => {
  const f = await fixture(t)
  f.catalog(async () => {
    throw Error('offline')
  })
  const app = f.app
  success(await app.update({ kind: 'add', candidate: 'local' }))
  const local = success(
    await app.update({ kind: 'edit', id: 'local', patch: { images: true, customModels: ['vision'] } }),
  )
  assert.equal(entry(local.list, 'local').status, 'ready')
  const key = 'test-server-password'
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, 'fixtures/opencode-server.ts'), 'serve', '--hostname=127.0.0.1', '--port=0'],
    {
      env: { HOME: f.root, FAKE_OPENCODE_PASSWORD: key },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  t.after(() => {
    child.kill()
  })
  const lines = createInterface({ input: child.stdout })
  const first = await lines[Symbol.asyncIterator]().next()
  const endpoint = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(first.value ?? '')?.[1]
  lines.close()
  assert.ok(endpoint)
  const configured = success(
    await app.update({ kind: 'edit', id: 'opencode', patch: { enabled: true, endpoint } }),
  )
  assert.equal(entry(configured.list, 'opencode').status, 'unauthenticated')
  const connected = success(await app.update({ kind: 'secret', id: 'opencode', value: key }))
  assert.equal(entry(connected.list, 'opencode').status, 'ready')
  assert.ok(entry(connected.list, 'opencode').models.some((m) => m.id === 'custom/thinker'))
  assert.equal((await app.runtime('opencode'))?.endpoint, endpoint)
  assert.equal((await app.runtime('opencode'))?.key, key)
  assert.ok(!JSON.stringify(await app.list()).includes(key))
  success(await app.update({ kind: 'edit', id: 'opencode', patch: { endpoint: endpoint + '/other' } }))
  assert.equal((await app.runtime('opencode'))?.key, undefined)
  assert.equal(
    (await app.update({ kind: 'edit', id: 'opencode', patch: { endpoint: 'http://public.invalid' } })).ok,
    false,
  )
})

test('provider execution revisions change on runtime and credential edits only', async (t) => {
  const f = await fixture(t)
  f.catalog(async () => ({ models: [row('openai', 'fixture')] }))
  const app = f.app
  await app.list()
  const before = app.generation('openai')
  const other = app.generation('claude')
  success(await app.update({ kind: 'edit', id: 'openai', patch: { color: '緑' } }))
  assert.equal(app.generation('openai'), before)
  success(await app.update({ kind: 'secret', id: 'openai', value: 'test-provided-key' }))
  assert.ok(app.generation('openai') > before)
  const saved = app.generation('openai')
  success(await app.update({ kind: 'edit', id: 'openai', patch: { enabled: false } }))
  assert.ok(app.generation('openai') > saved)
  assert.equal(app.generation('claude'), other)
})

test('background discovery cannot switch the selected route or substitute credentials', async (t) => {
  const f = await fixture(t)
  let failure = false
  let checks = 0
  const saved = () => Promise.resolve(failure && ++checks > 1 ? undefined : 'only-this-account')
  const native = await f.binary('claude')
  const app = createProviders({
    root: f.root,
    env: { HOME: f.root, PATH: join(f.root, 'bin') },
    load: () => undefined,
    save: () => {},
    pi: async () => ({ models: [row('openai', 'demo')] }),
    inUse: () => false,
    vault: { get: saved, set: async () => {} },
  })
  await app.list()
  assert.equal(app.current()?.provider, 'openai')
  await f.file('.claude/.credentials.json', { claudeAiOauth: { accessToken: 'test-value' } })
  assert.equal((await app.runtime('claude'))?.binary, native)
  assert.equal(app.current()?.provider, 'openai')
  await app.list(true)
  assert.equal(app.current()?.provider, 'claude')
  failure = true
  await assert.rejects(app.runtime('openai'), /認証情報/)
})
