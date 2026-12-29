import { requireValue } from './assignments.ts'
import { snapshotIds, type DelegationKernel } from './delegation-kernel.ts'
import type { DelegationHost, Ledger, PendingInput, Request, Source, TurnRef } from './delegation-state.ts'
import type { InputEvent, InputKey, InputRow } from './input-kernel.ts'
import type { Change } from './proposals.ts'

const oldFormatFailure = '担当の回答形式を確認できませんでした。処理を保留しました。'
type Deferred = Extract<PendingInput, { state: 'deferred' }>
export type OwnerEvent =
  | { kind: 'observe' | 'stop' }
  | { kind: 'failed' | 'uncertain' | 'recheckFailed' | 'recheckUncertain'; source: Source }
  | { kind: 'accepted' | 'recheck'; source: Source; assistant: boolean; change?: Change }
  | { kind: 'recover'; source: TurnRef }
  | { kind: 'routed' | 'rejected'; input: Deferred }

export type OwnerPlan = { inputs: PendingInput[]; resolved: boolean } & (
  | { effect: 'empty' }
  | { effect: 'apply'; head: Deferred }
  | { effect: 'wait'; head: Extract<PendingInput, { state: 'unclassified' }> }
)

function successorFacts(state: Ledger, ref: TurnRef) {
  const same = (s?: TurnRef) => s?.threadId === ref.threadId && s.turnId === ref.turnId
  return {
    active: state.active.some((a) => same(a.source)),
    unresolved: state.requests.some((r) =>
      r.inputs?.some((i) => i.state === 'unclassified' && same(i.source)),
    ),
    failed: state.requests.some(
      (r) => same(r.origin) && !r.deliveries.length && r.reports.some((p) => p.kind === 'failed'),
    ),
  }
}

export function ownerPlan(
  control: DelegationKernel,
  host: DelegationHost,
  state: Ledger,
  request: Request,
  event: OwnerEvent,
): OwnerPlan {
  const id = snapshotIds()
  const queue = request.inputs ?? []
  function key(source: TurnRef): InputKey {
    const turn = host.message(source)
    const files = (turn.options?.files ?? []).map((f) => [id(f.name), id(f.type), id(f.data)])
    return {
      thread: id(source.threadId),
      turn: source.turnId,
      message: id(JSON.stringify(source.messageId ?? [source.threadId, source.turnId])),
      payload: id(JSON.stringify([id(turn.prompt.text), files])),
      relay: !!turn.relay,
    }
  }
  const rows: InputRow[] = queue.map((input) => {
    const source = key(input.source)
    if (input.state === 'deferred')
      return { ...source, state: 'deferred', target: id(input.proposal.requestId) }
    if (input.reason !== 'legacy') return { ...source, state: input.reason }
    const turn = host.message(input.source)
    return {
      ...source,
      state: 'legacy',
      legacyFailure: turn.phase === 'failed' && turn.error === oldFormatFailure,
    }
  })

  let incoming: PendingInput | undefined
  let wire: InputEvent
  switch (event.kind) {
    case 'observe':
    case 'stop':
      wire = event
      break
    case 'routed':
    case 'rejected':
      wire = { kind: event.kind, source: key(event.input.source), target: id(event.input.proposal.requestId) }
      break
    case 'recover':
      wire = {
        kind: event.kind,
        source: key(event.source),
        completed: host.message(event.source).phase === 'completed',
        ...successorFacts(state, event.source),
      }
      break
    case 'recheckFailed':
    case 'recheckUncertain':
      wire = { kind: event.kind, source: key(event.source) }
      break
    case 'failed':
    case 'uncertain':
      incoming = { state: 'unclassified', source: event.source, reason: event.kind }
      wire = { kind: event.kind, source: key(event.source) }
      break
    case 'accepted':
    case 'recheck':
      if (event.change) incoming = { state: 'deferred', source: event.source, proposal: event.change }
      wire = {
        kind: event.kind,
        source: key(event.source),
        assistant: event.assistant,
        target: event.change && id(event.change.requestId),
      }
      break
  }
  const plan = requireValue(control.inputs(id(request.id), rows, wire))
  const inputs = plan.entries.map(({ index, state: phase }): PendingInput => {
    const entry = requireValue(index === queue.length ? incoming : queue[index])
    if (phase !== 'deferred') return { state: 'unclassified', reason: phase, source: entry.source }
    return requireValue(entry.state === 'deferred' && entry)
  })
  const next = { inputs, resolved: plan.resolved }
  const head = inputs[0]
  switch (plan.effect) {
    case 'empty':
      requireValue(inputs.length === 0)
      return { ...next, effect: 'empty' }
    case 'wait':
      return { ...next, effect: 'wait', head: requireValue(head?.state === 'unclassified' && head) }
    case 'apply':
      return { ...next, effect: 'apply', head: requireValue(head?.state === 'deferred' && head) }
  }
}
