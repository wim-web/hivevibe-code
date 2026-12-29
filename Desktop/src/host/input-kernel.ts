export interface InputKey {
  thread: number
  turn: number
  message: number
  payload: number
  relay: boolean
}

const states = ['failed', 'uncertain', 'legacy', 'deferred'] as const
export type InputRow = InputKey & { state: (typeof states)[number]; legacyFailure?: boolean; target?: number }
export type InputEvent =
  | { kind: 'observe' | 'stop' }
  | { kind: 'failed' | 'uncertain' | 'recheckFailed' | 'recheckUncertain'; source: InputKey }
  | { kind: 'accepted' | 'recheck'; source: InputKey; assistant: boolean; target?: number }
  | {
      kind: 'recover'
      source: InputKey
      completed: boolean
      active: boolean
      unresolved: boolean
      failed: boolean
    }
  | { kind: 'routed' | 'rejected'; source: InputKey; target: number }

export interface InputPlan {
  entries: { index: number; state: InputRow['state'] }[]
  resolved: boolean
  effect: 'empty' | 'wait' | 'apply'
}

const events = [
  'observe',
  'stop',
  'failed',
  'uncertain',
  'accepted',
  'recheck',
  'recover',
  'routed',
  'rejected',
  'recheckFailed',
  'recheckUncertain',
] as const
const effects = ['empty', 'wait', 'apply'] as const
function id(value: number) {
  return Number.isInteger(value) && value > 0 && value <= 0xffff_ffff
}

function validKey(key: InputKey) {
  return (
    key &&
    id(key.thread) &&
    id(key.turn) &&
    id(key.message) &&
    id(key.payload) &&
    typeof key.relay === 'boolean'
  )
}

export function inputKernel(exports: WebAssembly.Exports) {
  function bind(name: string) {
    const fn = exports['input_' + name]
    if (typeof fn !== 'function') throw new Error('Missing input kernel export ' + name)
    return fn as (...args: number[]) => number
  }
  const reset = bind('reset')
  const push = bind('push')
  const evaluate = bind('reduce')
  const length = bind('length')
  const index = bind('index')
  const state = bind('state')

  return (request: number, queue: readonly InputRow[], event: InputEvent): InputPlan | null => {
    const kind = events.indexOf(event.kind)
    if (!id(request) || kind < 0) return null
    const hasSource = event.kind !== 'observe' && event.kind !== 'stop'
    const key = 'source' in event ? event.source : undefined
    if (hasSource && (!key || !validKey(key))) return null
    const target = 'target' in event ? event.target : undefined
    if (target !== undefined && !id(target)) return null
    if ((event.kind === 'routed' || event.kind === 'rejected') && target === undefined) return null
    if ((event.kind === 'accepted' || event.kind === 'recheck') && typeof event.assistant !== 'boolean')
      return null
    if (
      event.kind === 'recover' &&
      [event.completed, event.active, event.unresolved, event.failed].some((bit) => typeof bit !== 'boolean')
    )
      return null

    reset()
    for (const row of queue) {
      if (!validKey(row) || (row.legacyFailure !== undefined && typeof row.legacyFailure !== 'boolean'))
        return null
      if (row.target !== undefined && !id(row.target)) return null
      const stateCode = states.indexOf(row.state)
      if (stateCode < 0) return null
      push(
        row.thread,
        row.turn,
        row.message,
        row.payload,
        Number(row.relay),
        stateCode + 1,
        Number(row.legacyFailure === true),
        row.target ?? 0,
      )
    }
    const response = evaluate(
      request,
      kind,
      key?.thread ?? 0,
      key?.turn ?? 0,
      key?.message ?? 0,
      key?.payload ?? 0,
      Number(key?.relay === true),
      target ?? 0,
      Number('assistant' in event && event.assistant),
      Number(event.kind === 'recover' && event.completed),
      Number(event.kind === 'recover' && event.active),
      Number(event.kind === 'recover' && event.unresolved),
      Number(event.kind === 'recover' && event.failed),
    )
    const effect = effects[(response & 3) - 1]
    if (!effect) return null
    const count = length() >>> 0
    const entries: InputPlan['entries'] = []
    for (let i = 0; i < count; i++) {
      const rowState = states[state(i) - 1]
      if (!rowState) return null
      entries.push({ index: index(i) >>> 0, state: rowState })
    }
    return { entries, resolved: (response & 4) !== 0, effect }
  }
}
