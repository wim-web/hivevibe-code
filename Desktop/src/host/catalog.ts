import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Model, type Catalog, type Selection, modelKey, validSelection } from '../settings.ts'
import { isRecord, runRpc } from './pi-rpc.ts'

// Pi is the authority for available accounts. Only intersect its Codex routes
// with the speeds announced by the local Codex CLI.
export async function fastModels(): Promise<Set<string>> {
  const ids = new Set<string>()
  try {
    const dir = process.env.CODEX_HOME || join(homedir(), '.codex')
    const cache = JSON.parse(await readFile(join(dir, 'models_cache.json'), 'utf8'))
    for (const row of cache.models) {
      if (
        row.additional_speed_tiers?.includes('fast') ||
        row.service_tiers?.some((tier: { id: string }) => ['priority', 'fast'].includes(tier.id))
      )
        ids.add(row.slug)
    }
  } catch {
    /* No cached capability information. */
  }
  return ids
}

export function modelInfo(raw: unknown, fast: Set<string>): Model | undefined {
  if (!isRecord(raw) || typeof raw.provider !== 'string' || typeof raw.id !== 'string') return
  const map = isRecord(raw.thinkingLevelMap) ? raw.thinkingLevelMap : {}
  const levels =
    raw.reasoning === true
      ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(
          (level) => map[level] !== null && (!['xhigh', 'max'].includes(level) || !!map[level]),
        )
      : ['off']
  const model = {
    id: raw.id,
    provider: raw.provider,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    effort: levels.includes('medium') ? 'medium' : (levels[0] ?? 'off'),
    levels,
    fast: false,
    supportsFast: raw.provider === 'openai-codex' && raw.api === 'openai-codex-responses' && fast.has(raw.id),
  }
  return validSelection(model) ? model : undefined
}

export async function catalog(root: string): Promise<Catalog> {
  const dir = await mkdtemp(join(root, 'catalog-'))
  try {
    const fast = await fastModels()
    let current: Selection | undefined
    let models: Model[] = []
    await runRpc({
      cwd: root,
      file: join(dir, 'catalog.jsonl'),
      signal: AbortSignal.timeout(15000),
      receive(record, send) {
        if (record.type !== 'response') return
        const data = isRecord(record.data) ? record.data : {}
        if (record.id === 'state') {
          const m = modelInfo(data.model, fast)
          if (m)
            current = {
              provider: m.provider,
              id: m.id,
              effort:
                typeof data.thinkingLevel === 'string' && m.levels.includes(data.thinkingLevel)
                  ? data.thinkingLevel
                  : m.effort,
              fast: false,
            }
          send({ id: 'models', type: 'get_available_models' })
        } else if (record.id === 'models') {
          if (Array.isArray(data.models))
            models = data.models.map((m) => modelInfo(m, fast)).filter((m): m is Model => !!m)
          return 'done'
        }
      },
    })
    if (current && !models.some((m) => modelKey(m) === modelKey(current!))) current = undefined
    return { models, current }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
