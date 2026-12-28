import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { loadKernel, type TurnEvent } from '../src/host/kernel.ts'
import type { Phase } from '../src/thread.ts'

const decide = loadKernel(resolve('dist/turn.wasm'))
const allowed: Record<Phase, Partial<Record<TurnEvent, Phase>>> = {
  running: { update: 'running', reply: 'answered', stop: 'cancelled', fail: 'failed' },
  answered: { settle: 'completed', stop: 'cancelled', fail: 'failed' },
  completed: { start: 'running' },
  cancelled: { start: 'running' },
  failed: { start: 'running' },
}

test('the production Wasm follows the state table and rejects stale, duplicate and future IDs', () => {
  assert.equal(decide(undefined, 1, 'start'), 'running')
  assert.equal(decide(undefined, 1, 'reply'), null)
  assert.equal(decide(undefined, 2, 'start'), null)
  for (const phase of Object.keys(allowed) as Phase[]) {
    for (const event of ['start', 'update', 'reply', 'settle', 'stop', 'fail'] as const) {
      const target = event === 'start' ? 43 : 42
      for (const id of [0, 41, 42, 43, 44, 42.5, 2 ** 32 + 42, -1, NaN]) {
        const expected = id === target ? allowed[phase][event] : null
        assert.equal(decide({ id: 42, phase }, id, event), expected ?? null, [phase, id, event].join(' '))
      }
    }
  }
  assert.equal(decide({ id: 0xffffffff, phase: 'completed' }, 0x100000000, 'start'), null)
})
