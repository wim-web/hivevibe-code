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
  const reply = { role: 'assistant' as const, text: 'answer' }
  for (const phase of Object.keys(allowed) as Phase[]) {
    for (const event of ['start', 'update', 'reply', 'settle', 'stop', 'fail'] as const) {
      const target = event === 'start' ? 43 : 42
      for (const id of [0, 41, 42, 43, 44, 42.5, 2 ** 32 + 42, -1, NaN]) {
        const expected = id === target ? allowed[phase][event] : null
        assert.equal(
          decide({ id: 42, phase, reply }, id, event, reply.text),
          expected ?? null,
          [phase, id, event].join(' '),
        )
      }
    }
  }
  assert.equal(decide({ id: 0xffffffff, phase: 'completed', reply }, 0x100000000, 'start'), null)
})

test('reply examines the proposed body and settle examines the stored body', () => {
  const id = 42
  for (const body of ['', ' \t\r\n', '\uFEFF\u2003\u3000', '\u0000', ' \u0085 ', '\u200B', ' 🐝 ']) {
    const reply = { role: 'assistant' as const, text: body }
    const expected = !!body.trim()
    assert.equal(
      decide({ id, phase: 'running', reply: null }, id, 'reply', body),
      expected ? 'answered' : null,
    )
    assert.equal(
      decide({ id, phase: 'answered', reply }, id, 'settle', 'unrelated candidate'),
      expected ? 'completed' : null,
    )
  }
})

test('both Wasm transitions reject absent evidence and classify every UTF-16 code unit like trim', () => {
  const { transition } = decide.exports
  assert.ok(typeof transition === 'function')
  for (const [phase, event, accepted] of [
    [1, 3, 2],
    [2, 4, 3],
  ] as const) {
    assert.equal(transition(42, phase, 42, event), 0)
    for (const invalid of [0, -1, 0x10001]) assert.equal(transition(42, phase, 42, event, invalid), 0)
    for (let unit = 0; unit <= 0xffff; unit++) {
      const expected = String.fromCharCode(unit).trim() ? accepted : 0
      assert.equal(transition(42, phase, 42, event, unit + 1), expected, 'U+' + unit.toString(16))
    }
  }
})
