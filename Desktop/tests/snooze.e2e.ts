import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { launch, ready, submit, waitForTurn } from './electron.ts'

function profileFor(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hvc-snooze-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test(
  'snoozing a closed thread wakes only its badge and card, without sending or changing tabs',
  { timeout: 30000 },
  async (t) => {
    const profile = profileFor(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      await page.clock.install({ time: new Date('2031-01-02T10:00:00') })
      await submit(page, '確認してほしいこと')
      await waitForTurn(page, 1, 'completed')
      await button(page, '新しく始める').click()
      await page.getByRole('textbox').fill('別の会話の下書き')
      await button(page, '確認してほしいことを閉じる').click()
      await button(page, '見渡す').click()
      const card = page.locator('.work-card')
      const clock = card.getByRole('button', { name: 'あとで見る', exact: true })
      const arrow = card.getByRole('button', { name: 'スヌーズ', exact: true })
      await arrow.waitFor()
      const left = await clock.boundingBox()
      const right = await arrow.boundingBox()
      assert.ok(left && right)
      assert.equal(right.y, left.y)
      assert.ok(right.x >= left.x + left.width)
      assert.deepEqual([left.width, left.height, right.width, right.height], [26, 26, 26, 26])
      assert.equal(await arrow.textContent(), '')
      assert.equal(await arrow.locator('svg').evaluate((el) => getComputedStyle(el).rotate), '90deg')
      assert.equal(await card.locator('.work-actions button').count(), 1)
      await arrow.press('ArrowDown')
      await button(page, '15分後').waitFor()
      await page.keyboard.press('Escape')
      assert.ok(await arrow.evaluate((el) => document.activeElement === el))
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      await arrow.click()
      await button(page, '15分後').click()
      await button(page, 'スヌーズを変更').waitFor()
      assert.equal(await page.locator('.bee .count').count(), 0)
      assert.match(await button(page, 'スヌーズを変更').innerText(), /1\/2 10:15/)
      await button(page, '取り消す').click()
      await page.mouse.move(5, 500)
      await page.locator('.work-card').waitFor()
      await button(page, 'スヌーズ').click()
      await button(page, '15分後').click()
      await button(page, '別の会話の下書き').click()
      await page.reload()
      await page.getByRole('tab', { name: '新しい会話 2', selected: true }).waitFor()
      await page.clock.fastForward(14 * 60_000)
      assert.equal(await page.locator('.bee .count').count(), 0)
      await page.clock.fastForward(61_000)
      await page.locator('.bee .count').waitFor()
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      assert.equal(await page.getByRole('tab').count(), 1)
      assert.equal(await page.getByRole('textbox').inputValue(), '別の会話の下書き')
      await page.locator('.toast').getByRole('button', { name: '開く' }).click()
      await page.getByRole('tab', { name: '確認してほしいこと', selected: true }).waitFor()
      await page.getByText('返答が届きました').waitFor()
      assert.equal(await button(page, '片付ける').count(), 0)
      assert.equal(
        readFileSync(join(profile, 'thread', 'workspace', 'requests'), 'utf8').trim(),
        JSON.stringify('確認してほしいこと'),
      )
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)

test(
  'custom snooze validates date and duration, survives relaunch and allows immediate return',
  { timeout: 35000 },
  async (t) => {
    const profile = profileFor(t)
    const errors: string[] = []
    const first = await launch(profile)
    let stored = ''
    try {
      const page = await first.firstWindow()
      await ready(page, errors)
      await page.setViewportSize({ width: 390, height: 360 })
      await submit(page, 'テスト予定の確認')
      await waitForTurn(page, 1, 'completed')
      await button(page, '見渡す').click()
      await button(page, 'スヌーズ').click()
      const panel = page.getByRole('dialog', { name: 'スヌーズ' })
      const input = panel.getByRole('spinbutton')
      await input.fill('0')
      await button(page, '設定').click()
      await panel.getByRole('alert').waitFor()
      await input.fill('2')
      await button(page, '日').click()
      await button(page, '設定').click()
      assert.ok(
        Number((await page.evaluate(() => localStorage.getItem('handled')))?.split(':')[2]) >
          Date.now() + 86400_000,
      )
      await button(page, 'スヌーズを変更').click()
      const date = panel.getByLabel('戻す日時')
      await date.fill('2001-01-02T12:00')
      await button(page, '設定').click()
      await panel.getByText('未来の日時を指定してください。').waitFor()
      await date.fill('2042-05-10T14:25')
      await button(page, '設定').click()
      stored = (await page.evaluate(() => localStorage.getItem('handled')))!
      assert.equal(stored, 'snooze:1:' + new Date('2042-05-10T14:25').getTime())
      await button(page, 'スヌーズを変更').click()
      const rect = await panel.boundingBox()
      assert.ok(
        rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 390 && rect.y + rect.height <= 360,
      )
      await page.keyboard.press('Escape')
      await panel.waitFor({ state: 'detached' })
      assert.equal(await page.locator('.overview').count(), 1)
    } finally {
      await first.close()
    }
    const second = await launch(profile)
    try {
      const page = await second.firstWindow()
      await ready(page, errors)
      assert.equal(await page.evaluate(() => localStorage.getItem('handled')), stored)
      await button(page, 'スヌーズを変更').waitFor()
      assert.match(await button(page, 'スヌーズを変更').innerText(), /2042\/5\/10 14:25/)
      await button(page, '今すぐ戻す').click()
      await page.mouse.move(5, 500)
      await page.locator('.work-card').waitFor()
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      await button(page, 'あとで見る').click()
      assert.equal(await page.evaluate(() => localStorage.getItem('handled')), 'later:1')
      await button(page, 'スヌーズ').click()
      await button(page, '明日 9:00').click()
      assert.match(await button(page, 'スヌーズを変更').innerText(), /09:00/)
      await button(page, 'スヌーズを変更').click()
      await button(page, '期限なしであとで見る').click()
      assert.equal(await page.evaluate(() => localStorage.getItem('handled')), 'later:1')
      assert.deepEqual(errors, [])
    } finally {
      await second.close()
    }
  },
)

test(
  'Mac resume catches a deadline missed during sleep without waiting for a JS timer',
  { timeout: 20000 },
  async (t) => {
    const profile = profileFor(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      await page.clock.install({ time: new Date('2031-04-20T10:30:00') })
      await submit(page, '画面の確認')
      await waitForTurn(page, 1, 'completed')
      await button(page, '見渡す').click()
      await button(page, 'スヌーズ').click()
      await button(page, '1時間後').click()
      await button(page, 'スヌーズを変更').waitFor()
      await button(page, '画面の確認').click()
      await page.getByText('返答が届きました').waitFor()
      assert.equal(await button(page, 'スヌーズを変更').count(), 0)
      assert.equal(await button(page, '今すぐ戻す').count(), 0)
      await page.clock.setSystemTime(new Date('2031-04-20T13:10:00'))
      assert.equal(await page.locator('.bee .count').count(), 0)
      await app.evaluate(({ powerMonitor }) => powerMonitor.emit('resume'))
      await page.locator('.bee .count').waitFor()
      assert.equal(await button(page, '片付ける').count(), 0)
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      assert.equal(await page.evaluate(() => localStorage.getItem('handled')), null)
      assert.equal(await page.locator('.exchange').count(), 1)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)
