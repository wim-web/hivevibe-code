import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readUsage } from '../src/host/usage.ts'
import { launchHeadless } from './headless.ts'

for (const phone of [false, true]) {
  test((phone ? 'Touch' : 'Desktop') + ' shows and reloads Quota Monitor usage', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hvc-usage-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    t.mock.property(process, 'env', { ...process.env, QUOTA_MONITOR_HOME: root })
    const observedAt = new Date().toISOString()
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString()
    const account = (name: string, value: number, selected: boolean) => ({
      id: 'claude.' + name,
      provider: 'claude',
      profiles: [{ name, directoryId: 'private-' + name }],
      selected,
      enabled: true,
      active: selected,
      status: 'ok',
      staleAfterMinutes: 30,
      metrics: [
        {
          key: 'five_hour',
          label: '5時間枠 残量',
          unit: 'ratio',
          quality: 'measured',
          value,
          observedAt,
          resetsAt,
          windowMinutes: 300,
        },
      ],
    })
    const save = (value: number) =>
      writeFile(
        join(root, 'usage.json'),
        JSON.stringify({
          version: 1,
          updatedAt: observedAt,
          accounts: [account('仕事用', value, true), account('個人用', 0.12, false)],
        }),
      )
    await save(0.73)
    const browser = await launchHeadless()
    t.after(() => browser.close())
    const page = await browser.newPage({
      viewport: { width: phone ? 320 : 960, height: 700 },
      isMobile: phone,
      hasTouch: phone,
      locale: 'ja-JP',
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(3500)
    await page.exposeFunction('readUsage', readUsage)
    await page.addInitScript(() => {
      const unexpected = async () => {
        throw new Error('unexpected thread operation')
      }
      window.thread = {
        list: async () => [],
        usage: (window as unknown as { readUsage: typeof readUsage }).readUsage,
        create: unexpected,
        read: unexpected,
        search: unexpected,
        stop: unexpected,
        send: unexpected,
        onTurn: () => () => {},
      }
      window.lifecycle = {
        onResume: () => () => {},
        onQuitRequest: () => () => {},
        respondToQuit: async () => {},
      }
    })
    await page.goto(new URL('../dist/index.html', import.meta.url).href)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const trigger = button('使用量')
    await button('見渡す').waitFor()
    assert.equal(await trigger.count(), 1)
    if (!phone) await trigger.filter({ hasText: /73%/ }).waitFor()
    await trigger.click()
    const panel = page.getByRole('dialog', { name: '使用量' })
    await panel.getByText(/仕事用/).waitFor()
    const text = await panel.innerText()
    assert.match(text, /個人用/)
    assert.match(text, /5時間/)
    assert.match(text, /使用\s*27%/)
    assert.match(text, /残り\s*73%/)
    assert.match(text, /残り\s*12%/)
    assert.match(text, /リセット/)
    assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
    await save(0)
    await button('使用量を更新').click()
    await panel.getByText(/使用\s*100%/).waitFor()
    assert.doesNotMatch(await panel.innerText(), /73%/)
    await rm(join(root, 'usage.json'))
    await button('使用量を更新').click()
    await panel.getByText(/見つかりません/).waitFor()
    assert.doesNotMatch(await panel.innerText(), /%/)
  })
}
