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
      const item = (name: string) => page.getByRole('menuitem', { name, exact: true })
      const focused = async () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
      const selectAdd = async (name: string) => {
        await button('添える').click()
        await item(name).click()
      }
      await page.setViewportSize({ width: 390, height: 720 })
      assert.ok(await button('新しく始める').isEnabled())
      for (const name of ['端末', '話す']) {
        assert.ok(await button(name).isDisabled())
        assert.ok(await button(name).getAttribute('aria-description'))
      }
      await button('添える').press('ArrowDown')
      await item('コードブロックを挿入').waitFor()
      assert.equal(await focused(), 'コードブロックを挿入')
      assert.ok(await item('直前の返答を引用').isDisabled())
      await page.keyboard.press('Escape')
      assert.equal(await focused(), '添える')
      await input.fill('const x = 1')
      await input.selectText()
      await selectAdd('コードブロックを挿入')
      assert.equal(await input.inputValue(), '```\nconst x = 1\n```\n')
      await selectAdd('下書きを破棄…')
      const dialog = page.getByRole('dialog', { name: '下書きを破棄しますか？' })
      await dialog.waitFor()
      assert.equal(await focused(), 'キャンセル')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.match(await input.inputValue(), /const x/)
      await selectAdd('下書きを破棄…')
      await page.evaluate(() => {
        const remove = Storage.prototype.removeItem
        Storage.prototype.removeItem = function (key) {
          Storage.prototype.removeItem = remove
          throw new Error('Could not clear ' + key)
        }
      })
      await button('破棄する').click()
      await dialog.getByRole('alert').waitFor()
      assert.match(await input.inputValue(), /const x/)
      await button('破棄する').click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await input.inputValue(), '')
      assert.equal((await page.evaluate(() => window.thread.read('local'))).turns.length, 0)

      await submit(page, '短い相談')
      await waitForTurn(page, 1, 'completed')
      await button('片付ける').waitFor()
      assert.equal(await page.locator('.count').count(), 2)
      assert.equal(await page.getByRole('tab').innerText(), '短い相談')
      await selectAdd('直前の返答を引用')
      assert.equal(await input.inputValue(), '> 受信 短い相談\n\n')
      await button('見渡す').click()
      await input.waitFor({ state: 'hidden' })
      await button('短い相談').click()
      await button('片付ける').waitFor()
      assert.ok(await input.inputValue())
      await page.setViewportSize({ width: 1100, height: 730 })
      await button('タブを閉じる').click()
      await button('返事待ちの会話を開く').click()
      await button('片付ける').waitFor()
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
      await button('片付ける').click()
      await button('取り消す').waitFor()
      assert.equal(await page.locator('.count').count(), 0)
      await button('取り消す').click()
      await button('片付ける').click()
      await page.reload()
      await input.waitFor()
      assert.equal(await page.locator('.count').count(), 0)
      assert.equal(await page.locator('.thread-tab.handled').count(), 1)
      assert.equal(await input.inputValue(), '> 受信 短い相談\n\n')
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
      await button('片付ける').waitFor()
      assert.equal(await page.locator('.thread-tab.attention').count(), 1)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)
