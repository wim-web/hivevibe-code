import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  applyRoleSettingsChange,
  defaultRoleSettings,
  resolveProviderPermission,
  resolveRoleSettings,
  validRoleSettings,
  validRoleSettingsChange,
} from '../src/role-settings.ts'
import { offeredPermissions, validOptions, type Selection } from '../src/settings.ts'
import { summarize, type Scope, type ThreadBridge, type Turn, type TurnUpdate } from '../src/thread.ts'
import { ThreadStore } from '../src/ui/store.ts'

const project = '/work/team/Shared'
const sameName = '/work/personal/Shared'
const assistant = { role: 'assistant' } as const
const coordinator = { role: 'coordinator', project } as const
const task = { role: 'task', project } as const
const model: Selection = { provider: 'anthropic', id: 'fixture', effort: 'low', fast: false }
const fast: Selection = { provider: 'openai-codex', id: 'different', effort: 'high', fast: true }

test('role settings inherit independently by field and resume inheritance after reset', () => {
  let settings = defaultRoleSettings()
  assert.equal(resolveRoleSettings(settings, assistant).permission, 'ask')
  assert.equal(resolveRoleSettings(settings, coordinator).permission, 'ask')
  assert.equal(resolveRoleSettings(settings, task).permission, 'ask')

  settings = applyRoleSettingsChange(settings, {
    target: 'assistant',
    patch: { permission: 'full', selection: fast, instructions: 'Assistant 専用' },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'defaults',
    role: 'coordinator',
    patch: { permission: 'edit', selection: model, instructions: 'Coordinator の初期値' },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'defaults',
    role: 'task',
    patch: { selection: model },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'project',
    role: 'coordinator',
    project,
    patch: { selection: fast, instructions: '' },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'project',
    role: 'task',
    project,
    patch: { workFolder: '~/.hvc', permission: 'full' },
  })

  assert.equal(validRoleSettings(structuredClone(settings)), true)
  assert.deepEqual(resolveRoleSettings(settings, assistant, model), {
    permission: 'full',
    selection: fast,
    instructions: 'Assistant 専用',
  })
  assert.deepEqual(resolveRoleSettings(settings, coordinator, model), {
    permission: 'edit',
    selection: fast,
    instructions: '',
    workFolder: project,
  })
  assert.deepEqual(resolveRoleSettings(settings, task, fast), {
    permission: 'full',
    selection: fast,
    workFolder: '~/.hvc',
  })
  assert.equal(resolveRoleSettings(settings, task).selection, model)
  assert.equal(
    resolveRoleSettings(settings, { ...coordinator, project: sameName }).instructions,
    'Coordinator の初期値',
  )
  assert.equal(resolveRoleSettings(settings, { ...task, project: sameName }).workFolder, sameName)
  assert.equal(resolveRoleSettings(settings, { ...task, project: sameName }).permission, 'ask')

  settings = applyRoleSettingsChange(settings, {
    target: 'project',
    role: 'coordinator',
    project,
    patch: { selection: null, instructions: null },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'project',
    role: 'task',
    project,
    patch: { workFolder: null, permission: null },
  })
  assert.deepEqual(settings.projects, {})
  assert.deepEqual(resolveRoleSettings(settings, coordinator), {
    permission: 'edit',
    selection: model,
    instructions: 'Coordinator の初期値',
    workFolder: project,
  })
  assert.equal(resolveRoleSettings(settings, task).workFolder, project)
})

test('only role-specific settings, valid paths and supported setting values cross IPC', () => {
  for (const change of [
    { target: 'assistant', patch: { selection: model } },
    { target: 'assistant', patch: { selection: null } },
    { target: 'assistant', patch: { permission: 'provider' } },
    { target: 'defaults', role: 'task', patch: { permission: 'full' } },
    { target: 'project', role: 'task', project, patch: { workFolder: '~/.hvc' } },
    { target: 'project', role: 'task', project, patch: { workFolder: null } },
    { target: 'project', role: 'coordinator', project, patch: { instructions: '' } },
  ])
    assert.equal(validRoleSettingsChange(change), true)

  for (const change of [
    null,
    { target: 'assistant', patch: { permission: 'constructor' } },
    { target: 'assistant', patch: { permission: 'chat' } },
    { target: 'assistant', patch: { selection: { ...model, effort: 'unknown' } } },
    { target: 'assistant', patch: { instructions: 'x'.repeat(120_001) } },
    { target: 'assistant', patch: { workFolder: '~/work' } },
    { target: 'assistant', patch: JSON.parse('{"__proto__":null}') },
    { target: 'defaults', role: 'task', patch: { workFolder: '~/work' } },
    { target: 'defaults', role: 'coordinator', project, patch: {} },
    { target: 'project', role: 'task', project, patch: { instructions: 'private' } },
    { target: 'project', role: 'task', project, patch: { workFolder: 'relative/path' } },
    { target: 'project', role: 'task', project, patch: { workFolder: '/null\0byte' } },
    { target: 'project', role: 'task', project: 'Shared', patch: {} },
  ])
    assert.equal(validRoleSettingsChange(change), false)

  assert.equal(
    validRoleSettings({
      ...defaultRoleSettings(),
      projects: { [project]: { task: { instructions: 'private' } } },
    }),
    false,
  )
  assert.equal(
    validRoleSettings({ ...defaultRoleSettings(), defaults: { coordinator: {}, task: [] } }),
    false,
  )
})

test('only native connections and their supported named accounts offer automatic review', () => {
  for (const provider of ['codex', 'claude', 'copilot', 'codex--work', 'claude--work.profile-2']) {
    assert.deepEqual(offeredPermissions(provider), ['ask', 'edit', 'auto', 'full'])
  }
  for (const provider of [undefined, 'openai-codex', 'anthropic', 'opencode', 'copilot--work', 'codex--']) {
    assert.deepEqual(offeredPermissions(provider), ['ask', 'edit', 'full'])
  }
  assert.equal(validOptions({ permission: 'chat', files: [] }), true)
})

test('provider permissions follow the active connection, role scope, and project overrides', () => {
  const codex = { ...fast, provider: 'codex--work' }
  const claude = { ...model, provider: 'claude' }
  let settings = defaultRoleSettings()
  settings = applyRoleSettingsChange(settings, {
    target: 'provider',
    provider: codex.provider,
    permission: 'auto',
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'provider',
    provider: claude.provider,
    permission: 'full',
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'provider',
    provider: codex.provider,
    project,
    permission: 'edit',
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'provider',
    provider: claude.provider,
    project,
    permission: 'ask',
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'defaults',
    role: 'task',
    patch: { permission: 'full', selection: codex },
  })
  settings = applyRoleSettingsChange(settings, {
    target: 'project',
    role: 'task',
    project,
    patch: { permission: 'provider' },
  })

  const saved: unknown = JSON.parse(JSON.stringify(settings))
  assert.ok(validRoleSettings(saved))
  assert.deepEqual(resolveRoleSettings(saved, assistant, claude, codex), {
    permission: 'auto',
    selection: codex,
  })
  assert.equal(resolveRoleSettings(saved, coordinator, claude, codex).permission, 'edit')
  assert.equal(resolveRoleSettings(saved, task).permission, 'edit')
  assert.deepEqual(resolveRoleSettings(saved, task, claude, codex), {
    permission: 'ask',
    selection: claude,
    workFolder: project,
  })
  assert.equal(resolveProviderPermission(saved, codex.provider, sameName), 'auto')
  assert.equal(resolveProviderPermission(saved, 'codex', project), 'ask')

  settings = applyRoleSettingsChange(saved, {
    target: 'project',
    role: 'task',
    project,
    patch: { permission: null },
  })
  assert.equal(resolveRoleSettings(settings, task).permission, 'full')
  settings = applyRoleSettingsChange(settings, {
    target: 'defaults',
    role: 'task',
    patch: { permission: null },
  })
  assert.equal(resolveRoleSettings(settings, task).permission, 'edit')
  for (const provider of [claude.provider, codex.provider]) {
    settings = applyRoleSettingsChange(settings, { target: 'provider', provider, project, permission: null })
  }
  assert.deepEqual(settings.projects, {})
  assert.equal(resolveRoleSettings(settings, task).permission, 'auto')
  settings = applyRoleSettingsChange(settings, {
    target: 'provider',
    provider: codex.provider,
    permission: null,
  })
  assert.equal(resolveRoleSettings(settings, task).permission, 'ask')
  assert.equal(resolveRoleSettings(saved, task).permission, 'edit')
})

test('provider overrides and the start folder validate and can be unset', () => {
  let settings = defaultRoleSettings()
  for (const change of [
    { target: 'provider', provider: 'codex--work', permission: 'auto' },
    { target: 'provider', provider: 'anthropic', project, permission: 'edit' },
    { target: 'provider', provider: 'anthropic', project, permission: null },
    { target: 'provider', provider: 'codex--work', permission: null },
    { target: 'startFolder', value: '~/src' },
    { target: 'startFolder', value: null },
  ]) {
    assert.ok(validRoleSettingsChange(change))
    settings = applyRoleSettingsChange(settings, change)
    assert.ok(validRoleSettings(JSON.parse(JSON.stringify(settings))))
    if (change.target === 'startFolder' && change.value !== null) {
      assert.equal(settings.startFolder, '~/src')
    }
  }
  assert.deepEqual(settings, defaultRoleSettings())

  for (const change of [
    { target: 'provider', provider: 'anthropic', permission: 'auto' },
    { target: 'provider', provider: 'openai-codex', project, permission: 'auto' },
    { target: 'provider', provider: 'codex', permission: 'chat' },
    { target: 'provider', provider: 'codex', permission: 'provider' },
    { target: 'provider', provider: 'codex', project: 'Shared', permission: 'ask' },
    { target: 'provider', provider: 'codex/work', permission: 'full' },
    { target: 'startFolder', value: 'src' },
    { target: 'startFolder', value: '/path\0folder' },
    { target: 'startFolder', project, value: '/src' },
  ]) {
    assert.equal(validRoleSettingsChange(change), false)
  }
  for (const invalid of [
    { providerPermissions: { codex: 'chat' } },
    { providerPermissions: { codex: null } },
    { providerPermissions: { 'codex/work': 'ask' } },
    { projects: { [project]: { providerPermissions: ['ask'] } } },
    { startFolder: 'src' },
  ]) {
    assert.equal(validRoleSettings({ ...defaultRoleSettings(), ...invalid }), false)
  }
})

test('legacy chat and unsupported automatic review resolve to supervised', () => {
  const codex = { ...fast, provider: 'codex' }
  const saved: unknown = JSON.parse(
    JSON.stringify({
      assistant: { permission: 'chat', selection: codex },
      defaults: { coordinator: { permission: 'auto', selection: model }, task: { permission: 'full' } },
      projects: { [project]: { task: { permission: 'chat' } } },
      providerPermissions: { [codex.provider]: 'full', [model.provider]: 'auto' },
    }),
  )
  assert.ok(validRoleSettings(saved))
  assert.equal(resolveRoleSettings(saved, assistant).permission, 'ask')
  assert.equal(resolveRoleSettings(saved, coordinator).permission, 'ask')
  assert.equal(resolveRoleSettings(saved, task, codex).permission, 'ask')
  assert.equal(resolveProviderPermission(saved, model.provider), 'ask')
  assert.deepEqual(resolveRoleSettings(defaultRoleSettings(), assistant), { permission: 'ask' })
  assert.deepEqual(resolveRoleSettings(defaultRoleSettings(), task), {
    permission: 'ask',
    selection: undefined,
    workFolder: project,
  })
})

test('a temporary permission applies once and a transport retry retains the original submission ID', async () => {
  const calls: Parameters<ThreadBridge['send']>[] = []
  let emit: (update: TurnUpdate) => void
  const scope: Scope = task
  const bridge: ThreadBridge = {
    list: async () => [{ ...summarize('task', '', null), scope, modelOverride: fast }],
    read: async () => ({ id: 'task', turns: [] }),
    create: async () => summarize('task', '', null),
    search: async () => [],
    stop: async () => ({ ok: true }),
    onTurn(listener) {
      emit = listener
      return () => {}
    },
    roleSettings: async () => defaultRoleSettings(),
    setThreadModel: async () => ({ ok: true }),
    async send(...args) {
      calls.push(args)
      if (calls.length === 1 || calls.length === 4) throw new Error('lost response')
      return { ok: true }
    },
  }
  const store = new ThreadStore(bridge, { getItem: () => null, setItem() {}, removeItem() {} })
  store.connect()
  await setImmediate()

  store.edit('task', '依頼')
  store.setTemporaryPermission('task', 'edit')
  await store.send('task')
  assert.equal(store.getSnapshot().items[0]?.temporaryPermission, 'edit')
  const turn: Turn = {
    id: 1,
    phase: 'completed',
    error: null,
    agent: { harness: 'pi', model: fast.id },
    prompt: { role: 'user', text: '依頼' },
    reply: { role: 'assistant', text: '完了しました。' },
  }
  emit!({ threadId: 'task', turn })
  assert.equal(store.getSnapshot().items[0]?.view.lastId, 1)
  await store.send('task')
  assert.deepEqual(calls[1], calls[0])
  assert.equal(calls[0]?.[3]?.selection, fast)
  assert.equal(calls[0]?.[4], 'edit')
  assert.equal(typeof calls[0]?.[5], 'string')
  assert.equal(store.getSnapshot().items[0]?.temporaryPermission, undefined)

  await store.setTaskModel('task', null)
  store.edit('task', '依頼')
  await store.send('task')
  assert.equal(calls[2]?.[3]?.selection, undefined)
  assert.equal(calls[2]?.[3]?.permission, 'ask')
  assert.equal(calls[2]?.[4], undefined)
  assert.notEqual(calls[2]?.[5], calls[0]?.[5])

  const failed: Turn = { ...turn, id: 2, phase: 'failed', error: 'failed', reply: null }
  await store.retry('task', failed)
  assert.notEqual(calls[3]?.[5], calls[2]?.[5])
  await store.retry('task', failed)
  assert.deepEqual(calls[4], calls[3])
})

test('a lost send acknowledgement keeps the same origin ID through renderer reload and clears on edit', async () => {
  const calls: Parameters<ThreadBridge['send']>[] = []
  let lastId = 0
  const bridge: ThreadBridge = {
    list: async () => [{ ...summarize('origin', '', ''), scope: { role: 'assistant' }, lastId }],
    roleSettings: async () => defaultRoleSettings(),
    read: async (id) => ({ id, turns: [] }),
    create: async () => summarize('origin', '', ''),
    search: async () => [],
    stop: async () => ({ ok: true }),
    onTurn: () => () => {},
    async send(...args) {
      calls.push(args)
      lastId = 1
      if (calls.length < 3) throw new Error('lost acknowledgement')
      return { ok: true }
    },
  }
  const saved = new Map<string, string>()
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value)
    },
    removeItem: (key: string) => {
      saved.delete(key)
    },
  }
  const first = new ThreadStore(bridge, storage)
  const disconnect = first.connect()
  await setImmediate()
  first.edit('origin', '一度だけ頼む')
  await first.send('origin')
  disconnect()
  const next = new ThreadStore(bridge, storage)
  next.connect()
  await setImmediate()
  await next.send('origin')
  assert.equal(calls[0]?.[5], calls[1]?.[5])
  assert.equal(calls[1]?.[2], 0)
  next.edit('origin', '独立した依頼')
  await next.send('origin')
  assert.notEqual(calls[2]?.[5], calls[1]?.[5])
  assert.equal(calls[2]?.[2], 1)
  assert.equal(saved.has('origin:submission'), false)
})

test('previous task models migrate once, reset to inheritance, and never override a newer host selection', async () => {
  const saved = new Map([
    ['old:model', JSON.stringify(fast)],
    ['host:model', JSON.stringify(fast)],
  ])
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value)
    },
    removeItem: (key: string) => {
      saved.delete(key)
    },
  }
  const overrides = new Map([['host', model]])
  const changes: string[] = []
  const bridge: ThreadBridge = {
    list: async () =>
      ['old', 'host'].map((id) => ({
        ...summarize(id, '', ''),
        scope: task,
        modelOverride: overrides.get(id),
      })),
    roleSettings: async () => defaultRoleSettings(),
    read: async (id) => ({ id, turns: [] }),
    create: async () => summarize('new', '', ''),
    search: async () => [],
    stop: async () => ({ ok: true }),
    onTurn: () => () => {},
    send: async () => ({ ok: true }),
    async setThreadModel(id, selection) {
      changes.push(id)
      if (selection) overrides.set(id, selection)
      else overrides.delete(id)
      return { ok: true }
    },
  }
  const first = new ThreadStore(bridge, storage)
  const disconnect = first.connect()
  await setImmediate()
  assert.deepEqual(changes, ['old'])
  assert.deepEqual(first.sendOptions(first.getSnapshot().items[0]!).selection, fast)
  assert.deepEqual(first.sendOptions(first.getSnapshot().items[1]!).selection, model)
  await first.setTaskModel('old', null)
  disconnect()
  const next = new ThreadStore(bridge, storage)
  next.connect()
  await setImmediate()
  assert.equal(next.sendOptions(next.getSnapshot().items[0]!).selection, undefined)
  assert.deepEqual(changes, ['old', 'old'])
})
