import assert from 'node:assert/strict'
import { test } from 'node:test'
import { _electron } from 'playwright-core'
import { launch } from './electron.ts'

test('visible Electron requires explicit opt-in, including in CI and for packaged apps', async (t) => {
  const start = t.mock.method(_electron, 'launch', async () => {
    throw new Error('unexpected Electron launch')
  })
  t.mock.property(process, 'env', {})

  for (const env of [{}, { CI: 'true' }, { HVC_TEST_APP: '/fixture/app' }, { HVC_ALLOW_VISIBLE_E2E: '0' }]) {
    process.env = env
    await assert.rejects(launch('profile'), /HVC_ALLOW_VISIBLE_E2E=1/)
    assert.equal(start.mock.callCount(), 0)
  }
})

test('explicit opt-in allows the packaged Electron launcher to run', async (t) => {
  const reached = new Error('mock Electron launch')
  const start = t.mock.method(_electron, 'launch', async () => {
    throw reached
  })
  t.mock.property(process, 'env', { HVC_ALLOW_VISIBLE_E2E: '1', HVC_TEST_APP: '/fixture/app' })

  await assert.rejects(launch('profile'), (error) => error === reached)
  assert.equal(start.mock.callCount(), 1)
  const options = start.mock.calls[0]?.arguments[0]
  assert.equal(options?.executablePath, '/fixture/app')
  assert.deepEqual(options?.args, [])
})
