import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readUsage } from '../src/host/usage.ts'

const now = Date.parse('2026-12-30T03:00:00Z')
const time = (minutes: number) => new Date(now + minutes * 60_000).toISOString()

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'hvc-usage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.property(process, 'env', { ...process.env, QUOTA_MONITOR_HOME: dir })
  t.mock.method(Date, 'now', () => now)
  const file = join(dir, 'usage.json')
  const publish = (accounts: unknown[]) =>
    writeFile(file, JSON.stringify({ version: 1, updatedAt: time(0), accounts }))
  return { file, publish }
}

const window = {
  label: '5時間枠 残量',
  unit: 'ratio',
  quality: 'measured',
  value: 0.67,
  observedAt: time(-5),
  resetsAt: time(12),
}

test('reads each quota account and its profile aliases without passing through private fields', async (t) => {
  const { publish } = await fixture(t)
  const codex = { provider: 'codex', enabled: true, status: 'ok', staleAfterMinutes: 30 }
  await publish([
    {
      ...codex,
      id: 'account-id',
      active: true,
      selected: true,
      profiles: [{ name: '仕事', directoryId: 'directory-id', path: '/private/path' }, { name: '作業用' }],
      error: 'raw error',
      metrics: [
        { ...window, key: 'codex_primary' },
        { ...window, key: 'balance', label: 'クレジット残高', unit: 'credits' },
      ],
    },
    {
      ...codex,
      id: 'other-account-id',
      active: false,
      selected: false,
      profiles: [{ name: '個人用' }],
      metrics: [{ ...window, key: 'codex_primary', value: 0 }],
    },
    {
      ...codex,
      provider: 'claude',
      selected: true,
      profiles: [{ name: 'default' }],
      metrics: [{ ...window, label: 'Fable 7日枠 残量', value: 1, resetsAt: undefined }],
    },
  ])

  const primary = {
    label: '5時間枠',
    remaining: 0.67,
    observedAt: time(-5),
    resetsAt: time(12),
    freshness: 'current',
  }
  assert.deepEqual(await readUsage(), {
    accounts: [
      { provider: 'codex', profiles: ['仕事', '作業用'], selected: true, status: 'ok', windows: [primary] },
      {
        provider: 'codex',
        profiles: ['個人用'],
        selected: false,
        status: 'ok',
        windows: [{ ...primary, remaining: 0 }],
      },
      {
        provider: 'claude',
        profiles: ['default'],
        selected: true,
        status: 'ok',
        windows: [{ label: 'Fable 7日枠', remaining: 1, observedAt: time(-5), freshness: 'current' }],
      },
    ],
  })
})

test('marks old and reset readings and retains an account error and retry time', async (t) => {
  const { publish } = await fixture(t)
  const claude = { provider: 'claude', status: 'error', profiles: [{ name: '仕事' }], staleAfterMinutes: 30 }
  await publish([
    {
      ...claude,
      retryAt: time(6),
      metrics: [
        { ...window, observedAt: time(-31) },
        { ...window, label: '7日枠 残量', resetsAt: time(0) },
        { ...window, label: 'Opus 7日枠 残量', observedAt: time(1) },
        { ...window, label: 'Sonnet 7日枠 残量' },
      ],
    },
    { ...claude, enabled: false, retryAt: time(-1), metrics: [] },
  ])

  const snapshot = await readUsage()
  assert.ok('accounts' in snapshot)
  const [error, disabled] = snapshot.accounts
  assert.equal(error?.status, 'error')
  assert.equal(error.retryAt, time(6))
  assert.deepEqual(
    error.windows.map((reading) => reading.freshness),
    ['stale', 'expired', 'stale', 'current'],
  )
  assert.equal(disabled?.status, 'disabled')
  assert.equal(disabled.retryAt, undefined)
})

test('ignores malformed ratios and serves the next valid snapshot after replacement', async (t) => {
  const { publish } = await fixture(t)
  await publish([
    null,
    { provider: 'unsupported', metrics: [window] },
    {
      provider: 'codex',
      status: 'ok',
      staleAfterMinutes: 30,
      metrics: [
        { ...window, value: -0.2 },
        { ...window, value: 1.2 },
        { ...window, value: '0.67' },
        { ...window, quality: 'estimated' },
        { ...window, observedAt: 'bad-timestamp' },
        { ...window, resetsAt: 'bad-timestamp' },
      ],
    },
  ])
  assert.deepEqual(await readUsage(), {
    accounts: [{ provider: 'codex', profiles: [], selected: false, status: 'waiting', windows: [] }],
  })

  await publish([{ provider: 'codex', status: 'ok', metrics: [window] }])
  const next = await readUsage()
  assert.ok('accounts' in next)
  assert.equal(next.accounts[0]?.windows[0]?.remaining, 0.67)
  assert.equal(next.accounts[0]?.windows[0]?.freshness, 'stale')
})

test('distinguishes missing, unsupported, and empty snapshots', async (t) => {
  const { file, publish } = await fixture(t)
  assert.deepEqual(await readUsage(), { error: 'Quota Monitor の使用量データが見つかりません。' })

  for (const data of ['{', '{"version":2,"accounts":[]}', '{"version":1,"accounts":{}}']) {
    await writeFile(file, data)
    assert.deepEqual(await readUsage(), { error: 'Quota Monitor の使用量データの形式を確認してください。' })
  }

  await publish([])
  assert.deepEqual(await readUsage(), { accounts: [] })
})
