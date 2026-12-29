import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyRoleSettingsChange,
  defaultRoleSettings,
  resolveProviderPermission,
  resolveRoleSettings,
  validRoleSettings,
  validRoleSettingsChange,
} from '../src/role-settings.ts'
import { offeredPermissions, validOptions, type Selection } from '../src/settings.ts'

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
