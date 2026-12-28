import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  after,
  decodeDecision,
  encodeDecision,
  isFuture,
  localInput,
  parseLocal,
  tomorrowMorning,
} from '../src/ui/snooze.ts'

test('relative durations, local dates and tomorrow roll over to the expected time', () => {
  const start = new Date(2026, 11, 31, 23, 50).getTime()
  assert.equal(localInput(after(15, 'minutes', start)), '2027-01-01T00:05')
  assert.equal(localInput(after(2, 'hours', start)), '2027-01-01T01:50')
  assert.equal(localInput(after(1, 'days', start)), '2027-01-01T23:50')
  assert.equal(localInput(tomorrowMorning(start)), '2027-01-01T09:00')
  assert.equal(parseLocal(localInput(start)), start)
  for (const invalid of ['2026-02-29T09:00', '2026-13-01T09:00', '', '2026-02-22T24:00'])
    assert.ok(Number.isNaN(parseLocal(invalid)))
  for (const value of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER, Infinity])
    assert.equal(isFuture(after(value, 'hours', start), start), false)
})

test('decision encoding supports legacy values and protects turn boundaries and expiry', () => {
  const now = Date.now()
  for (const next of ['handled', 'later', null, { until: now + 1 }] as const) {
    const key = encodeDecision(2, next)
    assert.deepEqual(decodeDecision(2, key, now), next)
    assert.equal(decodeDecision(3, key, now), null)
  }
  assert.equal(decodeDecision(2, encodeDecision(2, { until: now + 1 }), now + 1), null)
})
