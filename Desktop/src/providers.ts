import type { Catalog, Model, Selection } from './settings.ts'

export const agentKinds = ['codex', 'claude', 'copilot', 'opencode'] as const
export type AgentKind = (typeof agentKinds)[number]
export type ProviderKind = AgentKind | 'pi' | 'local'
export type ProviderStatus = 'checking' | 'ready' | 'unauthenticated' | 'missing' | 'disabled' | 'error'
export const providerColors = ['標準', '黄', '緑', '青', '紫', '赤'] as const
export type ProviderColor = (typeof providerColors)[number]

export interface ProviderPreferences {
  label?: string
  color?: ProviderColor
  enabled?: boolean
  hidden?: string[]
  order?: string[]
  customModels?: string[]
  binary?: string
  home?: string
  args?: string
  endpoint?: string
  contextWindow?: number
  tools?: boolean
  images?: boolean
}

export interface ProviderEntry {
  id: string
  kind: ProviderKind
  name: string
  account?: string
  enabled: boolean
  status: ProviderStatus
  detail?: string
  signInCommand?: string
  extra?: boolean
  keySaved?: boolean
  auth: 'cli' | 'pi' | 'key' | 'local'
  models: Model[]
  preferences: ProviderPreferences
}
export interface ProviderCandidate {
  id: string
  name: string
  kind: 'codex' | 'claude' | 'pi' | 'local'
  auth: ProviderEntry['auth']
}
export interface Providers {
  entries: ProviderEntry[]
  addable: ProviderCandidate[]
  current?: Selection
  error?: string
}

export type ProviderChange =
  | { kind: 'edit'; id: string; patch: ProviderPreferences }
  | { kind: 'reset' | 'remove'; id: string }
  | { kind: 'add'; candidate: string; name?: string; home?: string }
  | { kind: 'secret'; id: string; value: string | null }

export type ProviderResult = { ok: true; list: Providers; selected?: string } | { ok: false; error: string }

export interface ProviderBridge {
  list(refresh?: boolean): Promise<Providers>
  update(change: ProviderChange): Promise<ProviderResult>
}

export function agentKind(id: string): AgentKind | undefined {
  return agentKinds.find((k) => id === k || ((k === 'codex' || k === 'claude') && id.startsWith(k + '--')))
}

export function providerKind(id: string | undefined): ProviderKind {
  return id === 'local' ? 'local' : (agentKind(id ?? '') ?? 'pi')
}

export const piLoginProviders: readonly string[] = ['openai-codex', 'anthropic', 'github-copilot']

const providerNames = new Map([
  ['codex', 'Codex'],
  ['claude', 'Claude'],
  ['copilot', 'GitHub Copilot'],
  ['opencode', 'OpenCode'],
  ['openai-codex', 'ChatGPT'],
  ['anthropic', 'Claude'],
  ['github-copilot', 'GitHub Copilot'],
  ['openai', 'OpenAI（API キー）'],
  ['google', 'Google（API キー）'],
  ['mistral', 'Mistral（API キー）'],
  ['groq', 'Groq（API キー）'],
  ['openrouter', 'OpenRouter（API キー）'],
  ['xai', 'xAI（API キー）'],
  ['deepseek', 'DeepSeek（API キー）'],
  ['local', 'ローカル（OpenAI 互換）'],
])

export function providerName(id: string): string {
  return providerNames.get(agentKind(id) ?? id) ?? id
}

export function accountName(entry: Pick<ProviderEntry, 'id' | 'name' | 'preferences'>): string {
  if (entry.preferences.label) return entry.preferences.label
  return piLoginProviders.includes(entry.id) ? entry.name + '（Pi）' : entry.name
}

export function providerCatalog(list: Providers): Catalog {
  const models = list.entries
    .filter((e) => e.enabled && e.status === 'ready')
    .flatMap((e) => e.models.filter((m) => !e.preferences.hidden?.includes(m.id)))
  const current = list.current
  const first = list.entries.find((entry) => entry.status === 'checking' || entry.id === models[0]?.provider)
  const active =
    current && models.some((m) => m.provider === current.provider && m.id === current.id)
      ? current
      : first?.status === 'checking'
        ? undefined
        : models[0]
  return {
    models,
    ...(active
      ? { current: { provider: active.provider, id: active.id, effort: active.effort, fast: active.fast } }
      : {}),
  }
}
