import { readFileSync } from 'node:fs'
import { delegationKernel, type DelegationKernel } from './delegation-kernel.ts'
import type { Phase, Turn } from '../thread.ts'

// Wire values shared with kernel/turn.rs. Zero is idle on input and rejection on output.
const phases = { running: 1, answered: 2, completed: 3, cancelled: 4, failed: 5 } satisfies Record<
  Phase,
  number
>
const events = { start: 1, update: 2, reply: 3, settle: 4, stop: 5, fail: 6 }
export type TurnEvent = keyof typeof events
export type Decide = (
  last: Pick<Turn, 'id' | 'phase' | 'reply'> | undefined,
  id: number,
  event: TurnEvent,
  replyText?: string,
) => Phase | null

export type Kernel = Decide & { delegation: DelegationKernel; exports: WebAssembly.Exports }

export function loadKernel(file: string): Kernel {
  const module = new WebAssembly.Module(readFileSync(file))
  const { exports } = new WebAssembly.Instance(module)
  const { transition, reply_unit } = exports
  if (typeof transition !== 'function' || typeof reply_unit !== 'function')
    throw new Error('Missing turn kernel')
  const witness = (body?: string) => {
    if (typeof body !== 'string') return 0
    for (let i = 0; i < body.length; ++i) {
      const unit = body.charCodeAt(i) + 1
      if (reply_unit(unit)) return unit
    }
    return 0
  }
  const byCode = new Map(Object.entries(phases).map(([phase, code]) => [code, phase as Phase]))
  const decide: Decide = (last, id, event, replyText) => {
    // WebAssembly would otherwise silently truncate or wrap the ID.
    if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff) return null
    const body = event === 'reply' ? replyText : event === 'settle' ? last?.reply?.text : undefined
    const result = transition(last?.id ?? 0, last ? phases[last.phase] : 0, id, events[event], witness(body))
    if (result === 0) return null
    const phase = byCode.get(result)
    if (!phase) throw new Error('Unknown turn state')
    return phase
  }
  return Object.assign(decide, { delegation: delegationKernel(exports, witness), exports })
}
