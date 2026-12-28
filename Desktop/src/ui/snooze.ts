export type Unit = 'minutes' | 'hours' | 'days'
export type Decision = 'handled' | 'later' | { until: number } | null

export function deadline(decision: Decision) {
  return decision && typeof decision === 'object' ? decision.until : null
}

export function isFuture(value: number, now = Date.now()) {
  return Number.isSafeInteger(value) && value > now && new Date(value).getFullYear() <= 9999
}

// Minutes and hours are elapsed time. Days and tomorrow morning use the Mac's
// local calendar so they stay at the expected wall time across DST changes.
export function after(n: number, unit: Unit, now = Date.now()) {
  if (!Number.isSafeInteger(n) || n <= 0) return NaN
  if (unit === 'days') {
    const date = new Date(now)
    return date.setDate(date.getDate() + n)
  }
  return now + n * 60_000 * (unit === 'minutes' ? 1 : 60)
}

export function tomorrowMorning(now = Date.now()) {
  const date = new Date(now)
  date.setDate(date.getDate() + 1)
  return date.setHours(9, 0, 0, 0)
}

function two(n: number) {
  return String(n).padStart(2, '0')
}

export function localInput(at: number) {
  const d = new Date(at)
  return (
    d.getFullYear() +
    '-' +
    two(d.getMonth() + 1) +
    '-' +
    two(d.getDate()) +
    'T' +
    two(d.getHours()) +
    ':' +
    two(d.getMinutes())
  )
}

export function parseLocal(input: string) {
  const at = new Date(input).getTime()
  // Reject skipped local times and normalization of invalid calendar dates.
  return Number.isFinite(at) && localInput(at) === input ? at : NaN
}

export function formatTime(at: number) {
  const d = new Date(at)
  const prefix = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '/'
  return prefix + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + two(d.getHours()) + ':' + two(d.getMinutes())
}

// Keep both existing encodings. A reminder belongs to a specific reply, so
// a new turn never inherits a previous snooze.
export function encodeDecision(turnId: number, value: Decision) {
  if (value === null) return ''
  if (value === 'handled') return String(turnId)
  if (value === 'later') return 'later:' + turnId
  return 'snooze:' + turnId + ':' + value.until
}

export function decodeDecision(turnId: number, saved: string | null, now = Date.now()): Decision {
  if (!turnId || !saved) return null
  if (saved === String(turnId)) return 'handled'
  if (saved === 'later:' + turnId) return 'later'
  const match = /^snooze:(\d+):(\d+)$/.exec(saved)
  if (!match || match[1] !== String(turnId)) return null
  const until = Number(match[2])
  return isFuture(until, now) ? { until } : null
}
