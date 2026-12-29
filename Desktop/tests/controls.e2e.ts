import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { launch, ready, submit, waitForTurn } from './electron.ts'

test(
  'shared controls preserve draft, focus and the human decision across every entry point',
  { timeout: 35000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hvc-controls-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const app = await launch(dir)
    try {
      const page = await app.firstWindow()
      const errors: string[] = []
      await ready(page, errors)
      const input = page.getByRole('textbox', { name: 'メッセージ' })
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await page.setViewportSize({ width: 390, height: 720 })
      assert.equal(await button('添える').count(), 0)
      assert.equal(await button('話す').isDisabled(), true)
      assert.ok(await button('ファイルを添付').isEnabled())
      await input.fill('const x = 1')
      await page
        .locator('input[type=file]')
        .setInputFiles({ name: 'lesson.ts', mimeType: 'text/plain', buffer: Buffer.from('hello') })
      await button('lesson.tsを外す').click()
      await page.locator('.choice-model').click()
      const query = page.getByRole('combobox')
      await query.fill('codex')
      await query.press('Enter')
      await page.getByRole('radio', { name: 'High', exact: true }).click()
      await page.keyboard.press('Escape')
      assert.ok(await page.locator('.choice-model').evaluate((e) => document.activeElement === e))
      assert.equal(await input.inputValue(), 'const x = 1')
      await page.locator('.choice-model').click()
      await button('デフォルトを使用').click()
      await page.keyboard.press('Escape')
      await page.locator('.choice-permission').click()
      for (const mode of ['フルアクセス', '編集を自動承認']) {
        await page.getByRole('menuitemradio', { name: mode }).click()
        await button('権限　' + mode).waitFor()
        assert.equal(await page.getByRole('dialog').count(), 0)
        await button('権限　' + mode).click()
      }
      await page.getByRole('menuitemradio', { name: '要承認' }).click()
      assert.equal((await page.evaluate(() => window.thread.read('local'))).turns.length, 0)
      await submit(page, '短い相談')
      await waitForTurn(page, 1, 'completed')
      await page.getByText('返答が届きました').waitFor()
      assert.equal(await button('片付ける').count(), 0)
      assert.equal(await button('スヌーズ').count(), 0)
      assert.equal(await page.locator('.count').count(), 2)
      assert.equal(await page.getByRole('tab').innerText(), '短い相談')
      await input.fill('次の下書き')
      assert.equal(await input.inputValue(), '次の下書き')
      await button('見渡す').click()
      await input.waitFor({ state: 'hidden' })
      await button('短い相談').click()
      assert.equal(await input.inputValue(), '次の下書き')
      await page.setViewportSize({ width: 1100, height: 730 })
      await button('タブを閉じる').click()
      await button('返事待ちの会話を開く').click()
      await page.getByText('返答が届きました').waitFor()
      await button('ウィンドウで探す').click()
      const search = page.getByRole('searchbox')
      await search.fill('短い')
      await search.press('Enter')
      await search.waitFor({ state: 'hidden' })
      for (const entry of await button('Pi の情報').all()) {
        await entry.click()
        await page.getByRole('dialog', { name: 'Pi の情報' }).getByText('fixture').waitFor()
        await page.keyboard.press('Escape')
      }
      await button('見渡す').click()
      await button('片付ける').click()
      await button('取り消す').waitFor()
      assert.equal(await page.locator('.count').count(), 0)
      await button('取り消す').click()
      await button('片付ける').click()
      await button('短い相談').click()
      await page.reload()
      await input.waitFor()
      assert.equal(await page.locator('.count').count(), 0)
      assert.equal(await page.locator('.thread-tab.handled').count(), 1)
      assert.equal(await input.inputValue(), '次の下書き')
      await button('見渡す').click()
      await button('短い相談').hover()
      await button('片付けたのを戻す').click()
      await button('片付ける').click()
      await button('短い相談').click()
      await page.locator('.thread-tab.handled').waitFor()
      await button('取り消す').click()
      await page.locator('.thread-tab.attention').waitFor()
      await submit(page, '次の相談')
      await waitForTurn(page, 2, 'completed')
      await page.locator('.thread-tab.attention').waitFor()
      assert.equal(await button('片付ける').count(), 0)
      assert.equal(await button('スヌーズ').count(), 0)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)
