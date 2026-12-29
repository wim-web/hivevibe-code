import { randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  agentKind,
  agentKinds,
  piLoginProviders,
  providerCatalog,
  providerColors,
  providerName,
  type AgentKind,
  type ProviderBridge,
  type ProviderCandidate,
  type ProviderChange,
  type ProviderEntry,
  type ProviderKind,
  type ProviderPreferences,
  type ProviderResult,
  type Providers,
} from '../providers.ts'
import { type Catalog, type Model, type Selection, validSelection } from '../settings.ts'
import { discoverClaudeModels } from './native-claude.ts'
import {
  canonicalPath,
  executableDirectories,
  expandHome,
  findExecutable,
  inspectNative,
  knownPiProviders,
  localEndpoint,
  model,
  nativeHome,
  piKeyEnvironment,
  probeAgentCatalog,
  record,
  signIn,
} from './provider-discovery.ts'

export { piKeyEnvironment } from './provider-discovery.ts'

interface ProviderOptions {
  root: string
  load: () => unknown
  save: (value: unknown) => void
  pi: () => Promise<Catalog>
  inUse: (id: string) => boolean
  onBindingChanged?: () => void
  vault: {
    get: (id: string) => Promise<string | undefined>
    set: (id: string, value: string | null) => Promise<void>
  }
  env?: NodeJS.ProcessEnv
}

export interface ProviderRuntime {
  entry: ProviderEntry
  binary?: string
  home?: string
  args: string[]
  endpoint?: string
  key?: string
}

class SettingsError extends Error {}
const invalid = () => new SettingsError('接続先の設定が無効です。')
const unavailable = () => new SettingsError('この接続先は利用できません。')
const idPattern = /^[\w][\w.-]{0,127}$/
const modelPattern = /^[\w][\w./:+-]{0,511}$/
const isID = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value)

function line(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || /[\0-\x1f\x7f]/.test(value)) throw invalid()
  return value.trim()
}

function modelIDs(value: unknown) {
  if (
    !Array.isArray(value) ||
    value.length > 4096 ||
    !value.every((id) => typeof id === 'string' && modelPattern.test(id))
  )
    throw invalid()
  return [...new Set<string>(value)]
}

function parsePreferences(raw: unknown): ProviderPreferences {
  if (!record(raw)) throw invalid()
  const out: ProviderPreferences = {}
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'label':
      case 'binary':
      case 'home':
      case 'args':
      case 'endpoint':
        out[key] = line(value, key === 'label' ? 100 : 4096)
        break
      case 'enabled':
      case 'tools':
      case 'images':
        if (typeof value !== 'boolean') throw invalid()
        out[key] = value
        break
      case 'contextWindow':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 8192 || value > 2000000)
          throw new SettingsError('コンテキスト長は 8,192〜2,000,000 トークンを指定してください。')
        out[key] = value
        break
      case 'color': {
        const color = providerColors.find((choice) => choice === value)
        if (!color) throw invalid()
        out.color = color
        break
      }
      case 'hidden':
      case 'order':
      case 'customModels':
        out[key] = modelIDs(value)
        break
      default:
        throw invalid()
    }
  }
  return out
}

function fields(raw: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(raw).some((key) => !allowed.includes(key))) throw invalid()
}

function parseChange(raw: unknown): ProviderChange {
  if (!record(raw)) throw invalid()
  if (raw.kind === 'add' && isID(raw.candidate)) {
    fields(raw, ['kind', 'candidate', 'name', 'home'])
    return {
      kind: raw.kind,
      candidate: raw.candidate,
      name: raw.name === undefined ? undefined : line(raw.name, 100),
      home: raw.home === undefined ? undefined : line(raw.home, 4096),
    }
  }
  if (!isID(raw.id)) throw invalid()
  switch (raw.kind) {
    case 'edit':
      fields(raw, ['kind', 'id', 'patch'])
      return { kind: raw.kind, id: raw.id, patch: parsePreferences(raw.patch) }
    case 'remove':
    case 'reset':
      fields(raw, ['kind', 'id'])
      return { kind: raw.kind, id: raw.id }
    case 'secret':
      fields(raw, ['kind', 'id', 'value'])
      if (raw.value === null) return { kind: raw.kind, id: raw.id, value: null }
      if (
        typeof raw.value !== 'string' ||
        !raw.value.trim() ||
        raw.value.length > 4096 ||
        /[\0-\x1f\x7f]/.test(raw.value)
      )
        throw new SettingsError('認証情報は 1 行で入力してください。')
      return { kind: raw.kind, id: raw.id, value: raw.value }
    default:
      throw invalid()
  }
}

function normalizeEndpoint(value: string, local: boolean) {
  const url = URL.parse(value)
  const authority = value.match(/^https?:\/\/([^/?#]+)/i)?.[1] ?? ''
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    !authority ||
    url.username ||
    url.password ||
    /[?#\\\s]/.test(value) ||
    (local && !loopback) ||
    (!loopback && url.protocol !== 'https:')
  ) {
    throw new SettingsError(
      local
        ? 'http://127.0.0.1:11434/v1 のようなループバック URL を指定してください。'
        : '認証情報を含まない HTTPS のサーバー URL を指定してください。この端末では HTTP も使えます。',
    )
  }
  return url.href.replace(/\/+$/, '')
}

const safeFlags: Record<ProviderKind, readonly string[]> = {
  codex: ['--no-alt-screen'],
  claude: ['--verbose'],
  copilot: ['--no-color'],
  opencode: [],
  pi: [
    '--no-context-files',
    '-nc',
    '--no-skills',
    '-ns',
    '--no-prompt-templates',
    '-np',
    '--no-themes',
    '--verbose',
  ],
  local: [],
}

function launchArgs(kind: ProviderKind, input?: string) {
  const args = input?.split(/ +/).filter(Boolean) ?? []
  if (args.some((arg) => !safeFlags[kind].includes(arg)))
    throw new SettingsError(
      'この接続先で指定できる起動引数は ' + (safeFlags[kind].join('、') || 'ありません') + '。',
    )
  return args
}

function configuredBinary(value: string, home: string) {
  const path = expandHome(value, home)
  if (path && !isAbsolute(path) && !/^[\w][\w.-]*$/.test(path))
    throw new SettingsError('実行ファイルの絶対パスまたは PATH 上のコマンド名を指定してください。')
  return path
}

function configuredHome(value: string, home: string) {
  const path = expandHome(value, home)
  if (path && !isAbsolute(path))
    throw new SettingsError('設定ディレクトリには絶対パスまたは ~/ で始まるパスを指定してください。')
  return path
}

function authKind(id: string): ProviderEntry['auth'] {
  if (agentKind(id)) return 'cli'
  if (id === 'local') return 'local'
  return piKeyEnvironment(id) ? 'key' : 'pi'
}

function credentialSlot(id: string, preferences: ProviderPreferences) {
  if (id === 'local') return 'local:' + (preferences.endpoint || localEndpoint)
  if (id === 'opencode' && preferences.endpoint) return id + ':server:' + preferences.endpoint
  if (authKind(id) === 'key') return id
  return undefined
}

function orderedModels(id: string, models: Model[], preferences: ProviderPreferences) {
  const entries = new Map(models.map((entry) => [entry.id, entry]))
  for (const custom of preferences.customModels ?? []) {
    if (!entries.has(custom)) entries.set(custom, model(id, custom))
  }
  return [...new Set([...(preferences.order ?? []), ...entries.keys()])].flatMap((key) => {
    const entry = entries.get(key)
    return entry ? [entry] : []
  })
}

function validPiModel(value: unknown): value is Model {
  return (
    record(value) &&
    validSelection(value) &&
    isID(value.provider) &&
    !agentKind(value.provider) &&
    value.provider !== 'local' &&
    typeof value.name === 'string' &&
    Array.isArray(value.levels) &&
    value.levels.includes(value.effort) &&
    value.levels.every((effort) => validSelection({ ...value, effort })) &&
    typeof value.supportsFast === 'boolean'
  )
}

interface InventoryState {
  preferences: Map<string, ProviderPreferences>
  removed: Set<string>
}

function storage(raw: unknown, home: string): InventoryState {
  const preferences = new Map<string, ProviderPreferences>()
  const removed = new Set<string>()
  if (!record(raw) || raw.version !== 1) return { preferences, removed }
  if (record(raw.preferences))
    for (const [id, input] of Object.entries(raw.preferences)) {
      if (!isID(id)) continue
      try {
        const prefs = parsePreferences(input)
        const kind: ProviderKind = agentKind(id) ?? (id === 'local' ? 'local' : 'pi')
        if (prefs.binary) prefs.binary = configuredBinary(prefs.binary, home)
        if (prefs.home) prefs.home = configuredHome(prefs.home, home)
        if (prefs.endpoint) {
          if (kind !== 'local' && kind !== 'opencode') continue
          prefs.endpoint = normalizeEndpoint(prefs.endpoint, kind === 'local')
        }
        launchArgs(kind, prefs.args)
        if (agentKind(id) && kind !== id && (!prefs.label || !prefs.home)) continue
        preferences.set(id, prefs)
      } catch {}
    }
  if (Array.isArray(raw.removed))
    for (const id of raw.removed) {
      if (isID(id) && !agentKind(id) && id !== 'local') removed.add(id)
    }
  return { preferences, removed }
}

const piError = 'Pi のモデル情報を読み込めません。Pi のインストールと設定を確認してください。'

export function createProviders({
  root,
  load,
  save,
  pi,
  inUse,
  onBindingChanged,
  vault,
  env = process.env,
}: ProviderOptions): ProviderBridge & {
  initial(): Promise<Providers>
  entry(id: string): Promise<ProviderEntry | undefined>
  runtime(id: string): Promise<ProviderRuntime | undefined>
  current(): Selection | undefined
  generation(id: string): number
} {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : env === process.env ? homedir() : root
  let state = storage(load(), home)
  let current: Selection | undefined
  let piTask: Promise<void> | undefined
  let piResult: { catalog: Catalog; error?: string; checked: number } | undefined
  let listRevision = 0
  const versions = new Map<string, number>()
  const claudeCatalogs = new Map<string, { binary: string; home: string; models: Promise<Model[]> }>()
  const agentCatalogs = new Map<
    string,
    { binary?: string; endpoint?: string; task: ReturnType<typeof probeAgentCatalog>; complete: boolean }
  >()
  const generation = (id: string) => versions.get(id) ?? 0
  let mutation = Promise.resolve<unknown>(undefined)

  async function piCatalog(refresh: boolean): Promise<{ catalog: Catalog; error?: string }> {
    if (!piTask && (refresh || !piResult || Date.now() - piResult.checked > 30000)) {
      piTask = Promise.resolve()
        .then(pi)
        .then((value) => {
          const models = Array.isArray(value?.models)
            ? value.models
                .filter(validPiModel)
                .map(({ provider, id, name, levels, effort, fast, supportsFast }) => ({
                  provider,
                  id,
                  name,
                  levels: [...levels],
                  effort,
                  fast,
                  supportsFast,
                }))
            : []
          const selected = value?.current
          const current = validSelection(selected)
            ? { provider: selected.provider, id: selected.id, effort: selected.effort, fast: selected.fast }
            : undefined
          piResult = { catalog: { models, current }, checked: Date.now() }
        })
        .catch(() => {
          piResult = { catalog: piResult?.catalog ?? { models: [] }, error: piError, checked: Date.now() }
        })
        .finally(() => {
          piTask = undefined
        })
    }
    await piTask
    return piResult ?? { catalog: { models: [] } }
  }

  function commit(next: InventoryState) {
    save(
      structuredClone({
        version: 1,
        preferences: Object.fromEntries(next.preferences),
        removed: [...next.removed],
      }),
    )
    state = next
  }

  function homeFor(kind: AgentKind, prefs: ProviderPreferences) {
    return prefs.home || nativeHome(kind, env, home)
  }

  function binaryFor(kind: ProviderKind, prefs: ProviderPreferences) {
    return kind === 'local'
      ? undefined
      : findExecutable(kind, prefs.binary, executableDirectories(env, home), home)
  }

  async function keyStatus(id: string, preferences: ProviderPreferences) {
    const slot = credentialSlot(id, preferences)
    if (!slot) return {}
    try {
      return { keySaved: !!(await vault.get(slot)) }
    } catch {
      return {
        keySaved: true,
        keyError: '保存済みの認証情報を読み込めません。再設定するか、保存した認証情報を消去してください。',
      }
    }
  }

  async function entryFor(
    id: string,
    preferences: ProviderPreferences,
    available: Model[],
    piUnavailable: boolean,
    purpose: 'initial' | 'catalog' | 'runtime',
  ): Promise<ProviderEntry> {
    const family = agentKind(id)
    const kind: ProviderKind = family ?? (id === 'local' ? 'local' : 'pi')
    const name = preferences.label || providerName(id)
    const enabled = preferences.enabled ?? id !== 'opencode'
    const { keySaved, keyError } = await keyStatus(id, preferences)
    const base = {
      id,
      kind,
      name,
      account: family && id !== family ? preferences.label : undefined,
      enabled,
      auth: authKind(id),
      extra: id !== family,
      keySaved,
      preferences: structuredClone(preferences),
    }
    if (family) {
      const endpoint = family === 'opencode' ? preferences.endpoint : undefined
      const binary = endpoint ? undefined : await binaryFor(family, preferences)
      const directory = homeFor(family, preferences)
      if (family === 'copilot' || family === 'opencode') {
        const baseEntry = {
          ...base,
          models: [],
          signInCommand: binary ? signIn(family, binary, directory) : undefined,
        }
        if (!enabled) return { ...baseEntry, status: 'disabled' }
        if (keyError) return { ...baseEntry, status: 'error', detail: keyError }
        if (!endpoint && !binary)
          return { ...baseEntry, status: 'missing', detail: name + ' の実行ファイルを検出できません。' }
        if (purpose === 'initial')
          return { ...baseEntry, status: 'checking', detail: 'モデルを確認しています…' }
        let cached = agentCatalogs.get(id)
        if (!cached || cached.binary !== binary || cached.endpoint !== endpoint) {
          const discover = async () => {
            const slot = credentialSlot(id, preferences)
            const password = slot && keySaved ? await vault.get(slot).catch(() => undefined) : undefined
            if (keySaved && !password)
              return { status: 'error' as const, detail: '保存済みの認証情報を読み込めません。', models: [] }
            return probeAgentCatalog(family, {
              cwd: home,
              provider: id,
              runtime: {
                binaryPath: binary,
                home: directory,
                launchArgs: preferences.args,
                serverUrl: endpoint,
                serverPassword: password,
                env,
              },
            })
          }
          const item = {
            binary,
            endpoint,
            complete: false,
            task: discover().finally(() => {
              item.complete = true
            }),
          }
          agentCatalogs.set(id, item)
          cached = item
        }
        const reported = await cached.task
        return { ...baseEntry, ...reported, models: orderedModels(id, reported.models, preferences) }
      }
      const native = await inspectNative(id, family, binary, directory, env, home)
      const status = !enabled ? 'disabled' : keyError ? 'error' : native.status
      let detail = keyError ?? native.detail
      let availableModels = native.models
      if (family === 'claude' && status === 'ready' && binary && directory) {
        if (purpose === 'initial')
          return { ...base, ...native, status: 'checking', detail: 'モデルを確認しています…', models: [] }
        let catalog = claudeCatalogs.get(id)
        if (!catalog || catalog.binary !== binary || catalog.home !== directory) {
          const models = discoverClaudeModels(id, binary, directory, env).catch(() => [])
          catalog = { binary, home: directory, models }
          claudeCatalogs.set(id, catalog)
        }
        const reported = await catalog.models
        if (reported.length)
          availableModels = purpose === 'runtime' ? [...native.models, ...reported] : reported
        else detail = 'Claude Code からモデル一覧を取得できませんでした。「更新」で再取得できます。'
      }
      const models = orderedModels(id, availableModels, preferences)
      return {
        ...base,
        ...native,
        detail,
        status: status === 'ready' && !models.length ? 'error' : status,
        models,
      }
    }

    const models = orderedModels(id, available, preferences)
    if (!enabled) return { ...base, status: 'disabled', models }
    if (keyError) return { ...base, status: 'error', detail: keyError, models }
    if (kind === 'pi' && piUnavailable && !preferences.binary)
      return { ...base, status: 'error', detail: piError, models }
    if (preferences.binary && !(await binaryFor(kind, preferences))) {
      return { ...base, status: 'missing', detail: '指定された Pi の実行ファイルを検出できません。', models }
    }
    if (kind === 'local')
      return {
        ...base,
        models,
        status: models.length ? 'ready' : 'error',
        detail: models.length
          ? '接続設定を保存しました。接続状態は送信時に確認します。'
          : '実行するモデル ID を追加してください。',
      }
    if (available.length || (base.auth === 'key' && keySaved && models.length))
      return { ...base, status: 'ready', models }
    if (base.auth === 'key' && keySaved)
      return {
        ...base,
        status: 'error',
        detail: 'API キーを保存しました。モデルが表示されない場合はモデル ID を追加してください。',
        models,
      }
    const signInCommand = piLoginProviders.includes(id) ? 'pi' : undefined
    return {
      ...base,
      status: 'unauthenticated',
      signInCommand,
      models,
      detail:
        base.auth === 'key'
          ? 'API キーを保存してください。'
          : 'Pi を開いて /login から接続先を設定してください。',
    }
  }

  async function inventory(
    purpose: 'initial' | 'catalog' | 'runtime',
    refresh = false,
    target?: string,
  ): Promise<Providers> {
    const revision = purpose !== 'runtime' ? ++listRevision : undefined
    const { catalog, error } = await piCatalog(refresh === true)
    const snapshot = state
    const byProvider = new Map<string, Model[]>()
    for (const entry of catalog.models) {
      const rows = byProvider.get(entry.provider) ?? []
      rows.push(entry)
      byProvider.set(entry.provider, rows)
    }
    const ids = new Set<string>([
      ...agentKinds.flatMap((family) => [
        family,
        ...[...snapshot.preferences.keys()].filter((id) => id !== family && agentKind(id) === family),
      ]),
      ...[...snapshot.preferences.keys()].filter((id) => !agentKind(id)),
      ...[...byProvider.keys()].filter((id) => !snapshot.removed.has(id)),
    ])
    const addable: ProviderCandidate[] = [
      { id: 'codex', name: providerName('codex'), kind: 'codex', auth: 'cli' },
      { id: 'claude', name: providerName('claude'), kind: 'claude', auth: 'cli' },
    ]
    if (!ids.has('local'))
      addable.push({ id: 'local', name: providerName('local'), kind: 'local', auth: 'local' })
    if (!error)
      for (const id of new Set([...knownPiProviders, ...byProvider.keys()])) {
        if (!ids.has(id)) addable.push({ id, name: providerName(id), kind: 'pi', auth: authKind(id) })
      }
    const entries = await Promise.all(
      [...ids]
        .filter((id) => !target || target === id)
        .map((id) =>
          entryFor(id, snapshot.preferences.get(id) ?? {}, byProvider.get(id) ?? [], !!error, purpose),
        ),
    )
    const result = { entries, addable, current: catalog.current, error }
    result.current = providerCatalog(result).current
    if (revision === listRevision) {
      const changed = JSON.stringify(current) !== JSON.stringify(result.current)
      current = result.current
      if (changed) onBindingChanged?.()
    }
    return result
  }

  function list(refresh = false) {
    if (refresh) {
      claudeCatalogs.clear()
      for (const [id, entry] of agentCatalogs) if (entry.complete) agentCatalogs.delete(id)
    }
    return inventory('catalog', refresh)
  }

  async function accountDirectory(id: string, kind: AgentKind, value: string) {
    const path = await canonicalPath(configuredHome(value, home))
    const reserved = nativeHome(kind, env, home)!
    if (id !== kind && path === (await canonicalPath(reserved)))
      throw new SettingsError('この設定ディレクトリは既定のアカウントで使われています。')
    const ids = new Set([kind, ...state.preferences.keys()])
    for (const other of ids) {
      if (other === id || agentKind(other) !== kind) continue
      const assigned = homeFor(kind, state.preferences.get(other) ?? {})
      if (assigned && (await canonicalPath(assigned)) === path)
        throw new SettingsError('この設定ディレクトリは別のアカウントで使われています。')
    }
    try {
      if (!(await stat(path)).isDirectory()) throw new SettingsError('設定ディレクトリを指定してください。')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return path
  }

  function accountLabel(id: string, kind: AgentKind, label: string) {
    const key = label.toLocaleLowerCase().normalize('NFC')
    const ids = new Set([kind, ...state.preferences.keys()])
    for (const other of ids) {
      if (other === id || agentKind(other) !== kind) continue
      const name = state.preferences.get(other)?.label ?? providerName(kind)
      if (name.toLocaleLowerCase().normalize('NFC') === key)
        throw new SettingsError('同じ名前のアカウントがあります。')
    }
  }

  async function apply(change: ProviderChange): Promise<string | undefined> {
    const available = await inventory('runtime')
    const next = { preferences: new Map(state.preferences), removed: new Set(state.removed) }
    if (change.kind === 'add') {
      const candidate = available.addable.find((entry) => entry.id === change.candidate)
      if (!candidate) throw unavailable()
      let id = candidate.id
      const prefs: ProviderPreferences = {}
      if (candidate.kind === 'codex' || candidate.kind === 'claude') {
        const kind = candidate.kind
        id = kind + '--' + randomUUID()
        if (!change.name) throw new SettingsError('アカウント名を入力してください。')
        accountLabel(id, kind, change.name)
        prefs.label = change.name
        prefs.home = await accountDirectory(id, kind, change.home || join(root, kind + '-accounts', id))
        if (!change.home) await mkdir(prefs.home, { recursive: true, mode: 0o700 })
      } else {
        if (change.home) throw invalid()
        if (change.name) prefs.label = change.name
      }
      next.preferences.set(id, prefs)
      next.removed.delete(id)
      commit(next)
      return id
    }

    const entry = available.entries.find((value) => value.id === change.id)
    if (!entry) throw unavailable()
    const { id, kind } = entry
    const previous = entry.preferences
    const family = agentKind(id)
    switch (change.kind) {
      case 'edit': {
        const prefs = { ...previous }
        const patch = change.patch
        if (patch.home !== undefined) {
          if (id !== kind || (kind !== 'codex' && kind !== 'claude')) throw invalid()
          if (patch.home) patch.home = await accountDirectory(id, kind, patch.home)
        }
        if (patch.label !== undefined && family) {
          if (entry.extra && !patch.label) throw new SettingsError('アカウント名を入力してください。')
          accountLabel(id, family, patch.label || providerName(family))
        }
        if (patch.binary !== undefined) {
          if (kind === 'local' && patch.binary) throw invalid()
          patch.binary = configuredBinary(patch.binary, home)
        }
        launchArgs(kind, patch.args)
        if (patch.endpoint !== undefined) {
          if (kind !== 'local' && kind !== 'opencode') throw invalid()
          if (patch.endpoint) patch.endpoint = normalizeEndpoint(patch.endpoint, kind === 'local')
        }
        if (
          kind !== 'local' &&
          (patch.contextWindow !== undefined || patch.tools !== undefined || patch.images !== undefined)
        )
          throw invalid()
        Object.assign(prefs, patch)
        for (const key of ['label', 'binary', 'home', 'args', 'endpoint'] as const) {
          if (prefs[key] === '') delete prefs[key]
        }
        next.preferences.set(id, prefs)
        next.removed.delete(id)
        break
      }
      case 'reset': {
        const prefs: ProviderPreferences = {}
        if (previous.enabled !== undefined) prefs.enabled = previous.enabled
        if (family && entry.extra) {
          prefs.home = previous.home
          prefs.label = previous.label
        } else if (family === 'codex' || family === 'claude') {
          accountLabel(id, family, providerName(family))
        }
        if ((kind === 'local' || kind === 'opencode') && entry.keySaved && previous.endpoint)
          prefs.endpoint = previous.endpoint
        next.preferences.set(id, prefs)
        break
      }
      case 'remove': {
        if (!entry.extra) throw new SettingsError('標準の接続先は無効にできます。')
        if (inUse(id)) throw new SettingsError('使用中の接続先は削除できません。')
        const slot = credentialSlot(id, previous)
        const saved = slot ? await vault.get(slot) : undefined
        if (slot && saved) await vault.set(slot, null)
        try {
          if (inUse(id)) throw new SettingsError('使用中の接続先は削除できません。')
          next.preferences.delete(id)
          if (kind === 'pi') next.removed.add(id)
          commit(next)
        } catch (error) {
          if (slot && saved) await vault.set(slot, saved)
          throw error
        }
        return undefined
      }
      case 'secret': {
        const slot = credentialSlot(id, previous)
        if (!slot) throw invalid()
        await vault.set(slot, change.value)
        return id
      }
    }
    commit(next)
    return id
  }

  function update(raw: ProviderChange): Promise<ProviderResult> {
    let change: ProviderChange
    try {
      change = parseChange(raw)
    } catch (error) {
      return Promise.resolve({
        ok: false,
        error: error instanceof SettingsError ? error.message : invalid().message,
      })
    }
    const next = mutation.then(async (): Promise<ProviderResult> => {
      try {
        const selected = await apply(change)
        if (
          change.kind !== 'add' &&
          (change.kind !== 'edit' ||
            Object.keys(change.patch).some((key) => !['color', 'label', 'order', 'hidden'].includes(key)))
        ) {
          versions.set(change.id, generation(change.id) + 1)
          claudeCatalogs.delete(change.id)
          agentCatalogs.delete(change.id)
          onBindingChanged?.()
        }
        return { ok: true, list: await list(), selected }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof SettingsError ? error.message : '接続先の設定を保存できませんでした。',
        }
      }
    })
    mutation = next
    return next
  }

  async function entry(id: string) {
    return (await inventory('runtime', false, id)).entries.find((entry) => entry.id === id)
  }

  async function runtime(id: string): Promise<ProviderRuntime | undefined> {
    const found = await entry(id)
    if (!found?.enabled) return undefined
    const prefs = found.preferences
    const family = agentKind(id)
    const needBinary = !(family === 'opencode' && prefs.endpoint) && !!(family || prefs.binary)
    const binary = needBinary ? await binaryFor(found.kind, prefs) : undefined
    if (needBinary && !binary) return undefined
    const slot = credentialSlot(id, prefs)
    let key: string | undefined
    if (slot && found.keySaved) {
      key = await vault.get(slot).catch(() => undefined)
      if (!key)
        throw new SettingsError('保存した認証情報を読み込めません。接続先の認証情報を再設定してください。')
    }
    return {
      entry: found,
      binary,
      home: family ? homeFor(family, prefs) : undefined,
      args: launchArgs(found.kind, prefs.args),
      endpoint: prefs.endpoint || (id === 'local' ? localEndpoint : undefined),
      key,
    }
  }

  return {
    initial: () => inventory('initial'),
    list,
    update,
    entry,
    runtime,
    generation,
    current: () => current && { ...current },
  }
}
