import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UsageAccount, UsageSnapshot, UsageWindow } from '../thread.ts'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function displayText(value: unknown) {
  if (typeof value === 'string') return value.replace(/\p{C}/gu, '').trim().slice(0, 120) || undefined
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function usageWindow(metric: unknown, now: number, staleAfter: number): UsageWindow | undefined {
  if (!record(metric) || metric.unit !== 'ratio' || metric.quality !== 'measured') return
  const remaining = metric.value
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return
  const label = displayText(metric.label)?.replace(/ 残量$/, '')
  const observed = timestamp(metric.observedAt)
  const reset = timestamp(metric.resetsAt)
  if (!label || observed === undefined || (metric.resetsAt != null && reset === undefined)) return
  const freshness =
    reset !== undefined && reset <= now
      ? 'expired'
      : observed > now || now - observed > staleAfter
        ? 'stale'
        : 'current'
  return {
    label,
    remaining,
    observedAt: new Date(observed).toISOString(),
    ...(reset !== undefined && { resetsAt: new Date(reset).toISOString() }),
    freshness,
  }
}

function usageAccount(raw: unknown, now: number): UsageAccount | undefined {
  if (!record(raw) || (raw.provider !== 'codex' && raw.provider !== 'claude')) return
  const profiles = (Array.isArray(raw.profiles) ? raw.profiles : []).flatMap((profile) => {
    const name = record(profile) && displayText(profile.name)
    return name ? [name] : []
  })
  const minutes = raw.staleAfterMinutes
  const staleAfter =
    typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 1 && minutes <= 525_600
      ? minutes * 60_000
      : -1
  const windows = (Array.isArray(raw.metrics) ? raw.metrics : []).flatMap((metric) => {
    const window = usageWindow(metric, now, staleAfter)
    return window ? [window] : []
  })
  let status: UsageAccount['status'] = 'waiting'
  if (raw.enabled === false) status = 'disabled'
  else if (raw.status === 'error' || raw.status === 'unconfigured' || raw.status === 'collecting')
    status = raw.status
  else if (raw.status === 'ok' && windows.length) status = 'ok'
  const retry = timestamp(raw.retryAt)
  return {
    provider: raw.provider,
    profiles,
    selected: raw.selected === true,
    status,
    ...(retry !== undefined && retry > now && { retryAt: new Date(retry).toISOString() }),
    windows,
  }
}

export async function readUsage(): Promise<UsageSnapshot> {
  const dir = process.env.QUOTA_MONITOR_HOME || join(homedir(), '.quota-monitor')
  let contents: string
  try {
    contents = await readFile(join(dir, 'usage.json'), 'utf8')
  } catch (error) {
    return {
      error:
        record(error) && error.code === 'ENOENT'
          ? 'Quota Monitor の使用量データが見つかりません。'
          : 'Quota Monitor の使用量データを読み込めませんでした。',
    }
  }
  const invalid = { error: 'Quota Monitor の使用量データの形式を確認してください。' }
  let snapshot: unknown
  try {
    snapshot = JSON.parse(contents)
  } catch {
    return invalid
  }
  if (!record(snapshot) || snapshot.version !== 1 || !Array.isArray(snapshot.accounts)) return invalid
  const now = Date.now()
  return {
    accounts: snapshot.accounts.flatMap((raw) => {
      const account = usageAccount(raw, now)
      return account ? [account] : []
    }),
  }
}
