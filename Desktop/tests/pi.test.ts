import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Progress } from '../src/host/harness.ts'
import { piHarness } from '../src/host/pi.ts'

function fixture(t: TestContext, binary = resolve('tests/pi-fixture.mjs')) {
  const dir = mkdtempSync(join(tmpdir(), 'hvc-pi-'))
  const original = process.env.HVC_PI_BINARY
  process.env.HVC_PI_BINARY = binary
  t.after(() => {
    if (original) process.env.HVC_PI_BINARY = original
    else delete process.env.HVC_PI_BINARY
    rmSync(dir, { recursive: true, force: true })
  })
  const harness = piHarness(dir)
  const controller = new AbortController()
  const updates: Progress[] = []
  const run = (prompt: string, session?: Uint8Array) =>
    harness.run({
      prompt,
      session,
      signal: controller.signal,
      progress: (update) => {
        updates.push(update)
        if (update.text === '書きかけ') controller.abort()
      },
    })
  return { run, updates, dir }
}

test('Pi handles split UTF-8 and Unicode separators and uses the authoritative reply and saved session', async (t) => {
  const { run, updates, dir } = fixture(t)
  const session = await run('stream')
  assert.deepEqual(updates, [
    { type: 'update', text: '', model: 'fixture' },
    { type: 'update', text: '🐝\u2028続き', model: 'fixture' },
    { type: 'reply', text: '確定した本文', model: 'fixture' },
  ])
  await run('context', session)
  assert.equal(updates.at(-1)?.text, 'stream')
  assert.deepEqual(readdirSync(dir), ['requests'])
})

test('Pi waits through an automatic retry instead of treating agent_end as final', async (t) => {
  const { run, updates } = fixture(t)
  await run('retry')
  assert.equal(updates.at(-1)?.type, 'reply')
  assert.equal(updates.at(-1)?.text, '受信 retry')
})

test('a session that did not restore cannot silently start an unrelated conversation', async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('context', Buffer.from('[]')), /復元/)
  assert.deepEqual(readdirSync(dir), [])
})

test('an abort request reaches Pi and the process and working directory are cleaned up', async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('pause'), /停止/)
  assert.equal(readFileSync(join(dir, 'aborts'), 'utf8'), 'abort\n')
  assert.deepEqual(readdirSync(dir).sort(), ['aborts', 'requests'])
})

test('a process that ignores stdin and cancellation is terminated', { timeout: 5000 }, async (t) => {
  const { run, dir } = fixture(t)
  await assert.rejects(run('hang'), /停止/)
  assert.deepEqual(readdirSync(dir), ['requests'])
})

test('an unavailable Pi gives an actionable error', async (t) => {
  const { run } = fixture(t, '/missing/pi-cli')
  await assert.rejects(run('A'), /起動/)
})

test('a descendant holding stdout cannot prevent shutdown', { timeout: 4000 }, async (t) => {
  const { run } = fixture(t)
  await assert.rejects(run('orphan'), /終了/)
})

for (const [prompt, match] of [
  ['reject', /認証/],
  ['fail', /利用上限/],
  ['malformed', /読み取れ/],
  ['exit', /終了/],
] as const) {
  test('Pi handles ' + prompt + ' without exposing diagnostics', async (t) => {
    const { run } = fixture(t)
    await assert.rejects(run(prompt), (error: Error) => {
      assert.match(error.message, match)
      assert.doesNotMatch(error.message, /CLI_PRIVATE_DATA/)
      return true
    })
  })
}
