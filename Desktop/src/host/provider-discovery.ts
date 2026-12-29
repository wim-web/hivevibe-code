import { constants } from 'node:fs'
import { access, lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { piLoginProviders, providerName, type AgentKind, type ProviderStatus } from '../providers.ts'
import type { AgentStatusOptions, StatusInput, StatusModelInput } from './agents/agent-status.ts'
import { type Model, type ModelOption, validSelection } from '../settings.ts'

export const localEndpoint = 'http://127.0.0.1:11434/v1'

const piKeys: Readonly<Record<string, string>> = {
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
}

export const knownPiProviders = [...piLoginProviders, ...Object.keys(piKeys)]

export function piKeyEnvironment(id: string) {
  return Object.hasOwn(piKeys, id) ? piKeys[id] : undefined
}

export function record(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

export function expandHome(path: string, home: string) {
  return path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
}

export function nativeHome(kind: AgentKind, env: NodeJS.ProcessEnv, home: string) {
  if (kind !== 'codex' && kind !== 'claude') return undefined
  const supplied = kind === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR
  const path = supplied && expandHome(supplied, home)
  return path && isAbsolute(path) ? resolve(path) : join(home, '.' + kind)
}

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path)
  try {
    return await realpath(absolute)
  } catch (error) {
    const parent = dirname(absolute)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw error
    const info = await lstat(absolute).catch(() => undefined)
    if (info?.isSymbolicLink()) return canonicalPath(resolve(parent, await readlink(absolute)))
    return join(await canonicalPath(parent), basename(absolute))
  }
}

export function executableDirectories(env: NodeJS.ProcessEnv, home: string) {
  return [
    ...new Set([
      ...(env.PATH ?? '').split(delimiter).filter(isAbsolute),
      ...[
        '.local/bin',
        '.local/share/aquaproj-aqua/bin',
        '.local/share/mise/shims',
        '.bun/bin',
        '.volta/bin',
        '.npm-global/bin',
        'bin',
      ].map((path) => join(home, path)),
      ...(env === process.env ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'] : []),
    ]),
  ]
}

export async function findExecutable(
  name: string,
  binary: string | undefined,
  directories: string[],
  home: string,
) {
  const requested = expandHome(binary || name, home)
  for (const path of isAbsolute(requested) ? [requested] : directories.map((dir) => join(dir, requested))) {
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile()) return path
    } catch {}
  }
}

async function readJSON(path: string) {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'))
    return record(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

function credential(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0
}

const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function model(
  provider: string,
  id: string,
  meta?: Pick<Model, 'name' | 'levels' | 'effort' | 'supportsFast'>,
): Model {
  return {
    provider,
    id,
    name: meta?.name || id,
    levels: meta?.levels ?? ['off'],
    effort: meta?.effort ?? 'off',
    fast: false,
    supportsFast: meta?.supportsFast ?? false,
  }
}

async function codexModels(id: string, directory: string) {
  const cache = await readJSON(join(directory, 'models_cache.json'))
  if (!Array.isArray(cache?.models)) return []
  return cache.models.flatMap((row: unknown) => {
    if (!record(row) || typeof row.slug !== 'string' || (row.visibility && row.visibility !== 'list'))
      return []
    const levels = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.flatMap((entry: unknown) =>
          record(entry) && typeof entry.effort === 'string' && efforts.includes(entry.effort)
            ? [entry.effort]
            : [],
        )
      : []
    const fallback = levels.includes('medium') ? 'medium' : (levels[0] ?? 'off')
    const effort =
      typeof row.default_reasoning_level === 'string' && levels.includes(row.default_reasoning_level)
        ? row.default_reasoning_level
        : fallback
    const supportsFast =
      (Array.isArray(row.additional_speed_tiers) && row.additional_speed_tiers.includes('fast')) ||
      (Array.isArray(row.service_tiers) &&
        row.service_tiers.some((tier) => record(tier) && ['fast', 'priority'].includes(String(tier.id))))
    const entry = model(id, row.slug, {
      name: typeof row.display_name === 'string' ? row.display_name : row.slug,
      levels: levels.length ? [...new Set(levels)] : ['off'],
      effort,
      supportsFast,
    })
    return validSelection(entry) ? [entry] : []
  })
}

function alias(provider: string, id: string, name: string) {
  return model(provider, id, { name, levels: ['off'], effort: 'off', supportsFast: false })
}

async function nativeEvidence(
  id: string,
  kind: 'codex' | 'claude',
  directory: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
) {
  switch (kind) {
    case 'codex': {
      const path = directory ?? join(home, '.codex')
      const [auth, models] = await Promise.all([readJSON(join(path, 'auth.json')), codexModels(id, path)])
      const codexToken =
        record(auth?.tokens) &&
        (credential(auth.tokens.refresh_token) || credential(auth.tokens.access_token))
      const environmentKey =
        id === kind && path === nativeHome(kind, env, home) && credential(env.CODEX_API_KEY)
      const authenticated = !!(credential(auth?.OPENAI_API_KEY) || codexToken || environmentKey)
      return { authenticated, models: models.length ? models : [alias(id, 'gpt-6.2-sol', 'GPT-6.2 Sol')] }
    }
    case 'claude': {
      const path = directory ?? join(home, '.claude')
      const [credentials, configuration, settings] = await Promise.all([
        readJSON(join(path, '.credentials.json')),
        readJSON(path === join(home, '.claude') ? join(home, '.claude.json') : join(path, '.claude.json')),
        readJSON(join(path, 'settings.json')),
      ])
      const oauth = credentials?.claudeAiOauth
      const profile = configuration?.oauthAccount
      const authKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
      const authenticated =
        (record(oauth) && credential(oauth.accessToken)) ||
        (record(profile) && credential(profile.accountUuid)) ||
        authKeys.some((key) => id === kind && credential(env[key]))
      const configured = typeof settings?.model === 'string' && model(id, settings.model)
      return { authenticated, models: configured && validSelection(configured) ? [configured] : [] }
    }
  }
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

export const claudeAccountEnv = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_CUSTOM_OAUTH_CLIENT_ID',
  'ANTHROPIC_CONFIG_DIR',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'ANTHROPIC_WORKSPACE_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_AWS_WORKSPACE_ID',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'ANTHROPIC_GOOGLE_CLOUD_LOCATION',
  'ANTHROPIC_GOOGLE_CLOUD_PROJECT',
  'ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID',
] as const

export function signIn(kind: AgentKind, binary: string, directory: string | undefined) {
  if (/[\0\r\n]/.test(binary + (directory ?? ''))) return undefined
  const program = shellQuote(binary)
  if (kind === 'codex' && directory)
    return (
      '/usr/bin/env -u CODEX_API_KEY -u OPENAI_API_KEY ' +
      shellQuote('CODEX_HOME=' + directory) +
      ' ' +
      program +
      ' login'
    )
  if (kind === 'claude' && directory)
    return [
      '/usr/bin/env',
      ...claudeAccountEnv.flatMap((name) => ['-u', name]),
      shellQuote('CLAUDE_CONFIG_DIR=' + directory),
      program,
      'auth',
      'login',
    ].join(' ')
  if (kind === 'codex') return program + ' login'
  if (kind === 'claude') return program + ' auth login'
  if (kind === 'copilot') return program
  return undefined
}

export async function inspectNative(
  id: string,
  kind: 'codex' | 'claude',
  binary: string | undefined,
  directory: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<{ status: ProviderStatus; detail: string; models: Model[]; signInCommand?: string }> {
  const { authenticated, models } = await nativeEvidence(id, kind, directory, env, home)
  if (!binary)
    return { status: 'missing', detail: providerName(kind) + ' の実行ファイルを検出できません。', models }
  return {
    status: authenticated ? 'ready' : 'unauthenticated',
    detail: authenticated
      ? 'ローカルの認証設定を検出しました。'
      : 'ローカルの認証設定を確認できません。CLI で認証を確認してください。',
    models,
    signInCommand: signIn(kind, binary, directory),
  }
}

function pickerOptions(source: StatusModelInput): ModelOption[] {
  return (source.options ?? []).flatMap((option): ModelOption[] => {
    if (
      !option ||
      typeof option.id !== 'string' ||
      !option.id ||
      Object.hasOwn(Object.prototype, option.id) ||
      option.id === 'prototype' ||
      typeof option.label !== 'string'
    )
      return []
    const base = { id: option.id, label: option.label }
    if (option.type === 'boolean')
      return [
        {
          ...base,
          type: 'boolean',
          currentValue: typeof option.currentValue === 'boolean' ? option.currentValue : undefined,
        },
      ]
    if (option.type !== 'select' || !Array.isArray(option.options)) return []
    const choices = option.options.flatMap((choice) =>
      typeof choice?.id === 'string' && typeof choice.label === 'string'
        ? [{ id: choice.id, label: choice.label }]
        : [],
    )
    if (!choices.length) return []
    return [
      {
        ...base,
        type: 'select',
        choices,
        currentValue:
          typeof option.currentValue === 'string' &&
          choices.some((choice) => choice.id === option.currentValue)
            ? option.currentValue
            : undefined,
      },
    ]
  })
}

export async function probeAgentCatalog(kind: 'copilot' | 'opencode', options: AgentStatusOptions) {
  let response: StatusInput
  try {
    const adapter =
      kind === 'copilot'
        ? await import('./agents/copilot-agent.ts')
        : await import('./agents/opencode-agent.ts')
    response = await adapter.status(options)
  } catch {
    response = {}
  }
  const models: Model[] = []
  for (const row of response.models ?? []) {
    if (typeof row?.id !== 'string') continue
    const levels = efforts.filter((level) => row.efforts?.includes(level))
    const effort =
      typeof row.defaultEffort === 'string' && levels.includes(row.defaultEffort)
        ? row.defaultEffort
        : levels.includes('medium')
          ? 'medium'
          : (levels[0] ?? 'off')
    const entry = model(kind, row.id, {
      name: typeof row.name === 'string' ? row.name : row.id,
      levels: levels.length ? levels : ['off'],
      effort,
      supportsFast: false,
    })
    if (!validSelection(entry)) continue
    const options = pickerOptions(row)
    if (options.length) entry.options = options
    if (row.isDefault === true) models.unshift(entry)
    else models.push(entry)
  }
  const name = providerName(kind)
  if (response.installed === false)
    return { models, status: 'missing' as const, detail: name + ' の実行ファイルを検出できません。' }
  if (response.auth === 'unauthenticated')
    return {
      models,
      status: 'unauthenticated' as const,
      detail:
        kind === 'copilot'
          ? 'Copilot CLI で /login を実行してください。'
          : 'OpenCode サーバーの URL とパスワードを確認してください。',
    }
  if (response.auth === 'authenticated' && models.length)
    return { models, status: 'ready' as const, detail: name + ' からモデルを取得しました。' }
  return {
    models,
    status: 'error' as const,
    detail: name + ' からモデル一覧を取得できませんでした。「更新」で再取得できます。',
  }
}
