import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { inputKernel, type InputKey, type InputRow } from '../src/host/input-kernel.ts'

const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync('dist/turn.wasm')))
const reduce = inputKernel(wasm.exports)
const request = 91
function source(turn: number, thread = 11, payload = 27): InputKey {
  return { thread, turn, message: turn + thread, payload, relay: false }
}
function row(turn: number, state: InputRow['state'], thread = 11): InputRow {
  return { ...source(turn, thread), target: state === 'deferred' ? request : undefined, state }
}
const entry = (index: number, state: InputRow['state']) => ({ index, state })

test('a resend takes the original slot and its acknowledgement consumes one head', () => {
  assert.deepEqual(reduce(request, [], { kind: 'failed', source: source(1) }), {
    entries: [entry(0, 'failed')],
    resolved: false,
    effect: 'wait',
  })
  const correction = { kind: 'accepted', assistant: true, source: source(2), target: request } as const
  assert.deepEqual(reduce(request, [row(1, 'failed')], correction), {
    entries: [entry(1, 'deferred')],
    resolved: true,
    effect: 'apply',
  })
  assert.deepEqual(
    reduce(request, [row(2, 'deferred')], { kind: 'routed', source: source(2), target: request }),
    {
      entries: [],
      resolved: false,
      effect: 'empty',
    },
  )
})

test('an answer releases consecutive failures across interleaved threads in original queue order', () => {
  const queue = [row(1, 'failed'), row(7, 'deferred', 70), row(2, 'failed'), row(3, 'deferred', 30)]
  const answer = { kind: 'accepted', assistant: true, source: source(3) } as const
  assert.deepEqual(reduce(request, queue, answer), {
    entries: [entry(1, 'deferred'), entry(3, 'deferred')],
    resolved: true,
    effect: 'apply',
  })
  assert.deepEqual(reduce(request, queue, { ...answer, target: request }), {
    entries: [entry(4, 'deferred'), entry(1, 'deferred'), entry(3, 'deferred')],
    resolved: true,
    effect: 'apply',
  })
})

test('a deferred change saved under the wrong request becomes a failed blocker in its original slot', () => {
  const queue = [{ ...row(1, 'deferred'), target: request + 1 }, row(2, 'deferred')]
  for (const event of [
    { kind: 'observe' },
    { kind: 'routed', source: source(1), target: request },
  ] as const) {
    assert.deepEqual(reduce(request, queue, event), {
      entries: [entry(0, 'failed'), entry(1, 'deferred')],
      resolved: false,
      effect: 'wait',
    })
  }
})

test('ordinary retries stop at the first gap, changed payload, relay, uncertain or unverified legacy turn', () => {
  const answer = { kind: 'accepted', assistant: true, source: source(5) } as const
  for (const blocker of [
    row(3, 'uncertain'),
    row(3, 'legacy'),
    row(3, 'deferred'),
    { ...row(3, 'failed'), payload: 900 },
    { ...row(3, 'failed'), relay: true },
  ]) {
    const queue = [row(2, 'failed'), blocker, row(4, 'failed')]
    assert.deepEqual(reduce(request, queue, answer), {
      entries: [entry(0, 'failed'), entry(1, blocker.state)],
      resolved: true,
      effect: 'wait',
    })
  }
  const queue = [row(2, 'failed'), row(4, 'failed')]
  assert.deepEqual(reduce(request, queue, answer), {
    entries: [entry(0, 'failed')],
    resolved: true,
    effect: 'wait',
  })
  for (const forbidden of [
    { ...answer, assistant: false },
    { ...answer, source: { ...answer.source, relay: true } },
    { ...answer, source: source(5, 12) },
    { ...answer, source: { ...answer.source, payload: 99 } },
  ]) {
    assert.deepEqual(reduce(request, queue, forbidden), {
      entries: [entry(0, 'failed'), entry(1, 'failed')],
      resolved: false,
      effect: 'wait',
    })
  }
  assert.deepEqual(
    reduce(request, [{ ...row(2, 'failed'), turn: 0xffff_ffff }], { ...answer, source: source(1) }),
    {
      entries: [entry(0, 'failed')],
      resolved: false,
      effect: 'wait',
    },
  )
})

test('legacy recovery needs a completed unclaimed successor of a marked parse failure', () => {
  const queue = [row(1, 'failed'), { ...row(2, 'legacy'), legacyFailure: true }, row(4, 'deferred')]
  const recover = {
    kind: 'recover',
    source: source(3),
    completed: true,
    active: false,
    unresolved: false,
    failed: false,
  } as const
  assert.deepEqual(reduce(request, queue, recover), {
    entries: [entry(2, 'deferred')],
    resolved: true,
    effect: 'apply',
  })
  for (const evidence of [
    { completed: false },
    { active: true },
    { unresolved: true },
    { failed: true },
    { source: { ...source(3), relay: true } },
  ]) {
    assert.deepEqual(reduce(request, queue, { ...recover, ...evidence }), {
      entries: [entry(0, 'failed'), entry(1, 'legacy'), entry(2, 'deferred')],
      resolved: false,
      effect: 'wait',
    })
  }
  for (const immediate of [row(2, 'failed'), row(2, 'uncertain'), row(2, 'legacy')]) {
    const blocked = [queue[0]!, immediate, queue[2]!]
    assert.deepEqual(reduce(request, blocked, recover), {
      entries: [entry(0, 'failed'), entry(1, immediate.state), entry(2, 'deferred')],
      resolved: false,
      effect: 'wait',
    })
  }
})

test('an explicit recheck requires the exact original, including payload, and releases uncertain input', () => {
  const queue = [row(1, 'failed'), row(2, 'uncertain'), row(3, 'deferred')]
  const recheck = { kind: 'recheck', assistant: false, source: source(2), target: request } as const
  assert.deepEqual(reduce(request, queue, recheck), {
    entries: [entry(0, 'failed'), entry(3, 'deferred'), entry(2, 'deferred')],
    resolved: true,
    effect: 'wait',
  })
  assert.deepEqual(reduce(request, queue, { ...recheck, target: request + 1 }), {
    entries: [entry(0, 'failed'), entry(2, 'deferred')],
    resolved: true,
    effect: 'wait',
  })
  for (const mismatched of [{ thread: 12 }, { turn: 9 }, { message: 99 }, { payload: 99 }, { relay: true }]) {
    assert.deepEqual(reduce(request, queue, { ...recheck, source: { ...recheck.source, ...mismatched } }), {
      entries: [entry(0, 'failed'), entry(1, 'uncertain'), entry(2, 'deferred')],
      resolved: false,
      effect: 'wait',
    })
  }
})

test('repeated failures retain the original slot, and uncertainty survives a later failed receipt', () => {
  for (const state of ['failed', 'uncertain', 'legacy'] as const) {
    const queue = [row(1, 'failed'), row(2, state), row(3, 'deferred')]
    for (const kind of ['failed', 'uncertain'] as const) {
      assert.deepEqual(reduce(request, queue, { kind, source: source(2) }), {
        entries: [
          entry(0, 'failed'),
          entry(1, kind === 'uncertain' ? 'uncertain' : state),
          entry(2, 'deferred'),
        ],
        resolved: false,
        effect: 'wait',
      })
    }
  }
  assert.deepEqual(reduce(request, [], { kind: 'uncertain', source: source(1) }), {
    entries: [entry(0, 'uncertain')],
    resolved: false,
    effect: 'wait',
  })
})

test('an interrupted recheck can update only an existing copy of the original failure', () => {
  for (const kind of ['recheckFailed', 'recheckUncertain'] as const) {
    const event = { kind, source: source(2) }
    assert.deepEqual(reduce(request, [], event), { entries: [], resolved: false, effect: 'empty' })
    const waiting = [row(1, 'failed'), row(2, 'failed'), row(3, 'deferred')]
    assert.deepEqual(reduce(request, waiting, event), {
      entries: [
        entry(0, 'failed'),
        entry(1, kind === 'recheckFailed' ? 'failed' : 'uncertain'),
        entry(2, 'deferred'),
      ],
      resolved: false,
      effect: 'wait',
    })
  }
})

test('only a matching target and head can leave or become a failed blocker', () => {
  const queue = [row(5, 'deferred'), row(6, 'deferred')]
  const routed = { kind: 'routed', target: request, source: source(5) } as const
  const rejected = { ...routed, kind: 'rejected' } as const
  for (const event of [routed, rejected]) {
    for (const stale of [
      { ...event, target: request + 1 },
      { ...event, source: source(6) },
      ...[{ thread: 12 }, { turn: 9 }, { message: 99 }, { payload: 99 }, { relay: true }].map((field) => ({
        ...event,
        source: { ...event.source, ...field },
      })),
    ]) {
      assert.deepEqual(reduce(request, queue, stale), {
        entries: [entry(0, 'deferred'), entry(1, 'deferred')],
        resolved: false,
        effect: 'apply',
      })
    }
  }
  assert.deepEqual(reduce(request, queue, rejected), {
    entries: [entry(0, 'failed'), entry(1, 'deferred')],
    resolved: false,
    effect: 'wait',
  })
  assert.deepEqual(reduce(request, queue, routed), {
    entries: [entry(1, 'deferred')],
    resolved: false,
    effect: 'apply',
  })
  assert.deepEqual(reduce(request, queue, { kind: 'stop' }), {
    entries: [],
    resolved: false,
    effect: 'empty',
  })
  for (const bad of [
    { ...queue[0]!, target: undefined },
    { ...queue[0]!, relay: true },
  ]) {
    assert.deepEqual(reduce(request, [bad], { kind: 'observe' }), {
      entries: [entry(0, 'failed')],
      resolved: false,
      effect: 'wait',
    })
  }
})

test('fresh targeted changes append after earlier owners; a different request only receives the plain release', () => {
  const change = { kind: 'accepted', assistant: true, source: source(4), target: request } as const
  assert.deepEqual(reduce(request, [], change), {
    entries: [entry(0, 'deferred')],
    resolved: false,
    effect: 'apply',
  })
  assert.deepEqual(reduce(request, [row(1, 'failed')], change), {
    entries: [entry(0, 'failed'), entry(1, 'deferred')],
    resolved: false,
    effect: 'wait',
  })
  assert.deepEqual(reduce(request + 1, [row(3, 'failed')], change), {
    entries: [],
    resolved: true,
    effect: 'empty',
  })
})

test('the compiled reducer retains interleaved survivors for variable-size input snapshots', () => {
  for (const length of [1, 2, 7, 31, 79, 256, 2107]) {
    const queue: InputRow[] = []
    const survivors = []
    const correction = []
    let turn = 1
    let first = true
    for (let i = 0; i < length; i++) {
      if ((i * 37 + length) % 7 < 3 || i === length - 1) {
        queue.push(row(turn++, 'failed'))
        if (first) {
          correction.push(entry(length, 'deferred'))
          first = false
        }
      } else {
        const state = (['uncertain', 'deferred', 'failed'] as const)[i % 3]!
        queue.push(row(i + 1, state, 30 + (i % 4)))
        survivors.push(entry(i, state))
        correction.push(entry(i, state))
      }
    }
    const answer = { kind: 'accepted', assistant: true, source: source(turn) } as const
    for (const [event, entries] of [
      [answer, survivors],
      [{ ...answer, target: request }, correction],
    ] as const) {
      assert.deepEqual(reduce(request, queue, event), {
        entries,
        resolved: true,
        effect: entries.length === 0 ? 'empty' : entries[0]!.state === 'deferred' ? 'apply' : 'wait',
      })
    }
  }
})

test('the wire rejects identifiers and flags that Wasm would otherwise coerce', () => {
  for (const bad of [0, -1, 2 ** 32, 1.1, Infinity, NaN]) {
    const event = { kind: 'accepted', assistant: true, source: source(2) } as const
    assert.equal(reduce(bad, [], event), null)
    assert.equal(reduce(request, [], { ...event, target: bad }), null)
    for (const field of ['thread', 'turn', 'message', 'payload']) {
      assert.equal(reduce(request, [], { ...event, source: { ...source(2), [field]: bad } }), null)
      assert.equal(reduce(request, [{ ...row(1, 'failed'), [field]: bad }], event), null)
    }
  }
  assert.equal(
    reduce(request, [], { kind: 'accepted', source: source(2), assistant: 1 as unknown as boolean }),
    null,
  )
  assert.equal(reduce(request, [], { kind: 'observe' } as const)?.effect, 'empty')
})
