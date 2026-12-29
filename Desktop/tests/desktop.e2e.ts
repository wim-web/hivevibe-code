import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { confirmQuit, launch, ready, submit, waitForTurn } from './electron.ts'

test(
  'one local Thread across send, reload, stop, resend, failure and restart',
  { timeout: 45000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hvc-desktop-'))
    const errors: string[] = []
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const requests = () =>
      readFileSync(join(dir, 'thread', 'workspace', 'requests'), 'utf8')
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s))

    const first = await launch(dir)
    try {
      const page = await first.firstWindow()
      await ready(page, errors)
      const input = page.getByRole('textbox')
      assert.equal(await page.getByRole('button', { name: '送信' }).isDisabled(), true)
      assert.equal(await page.evaluate(() => typeof window.require), 'undefined')
      await input.fill('漢字')
      await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      assert.equal(await input.inputValue(), '漢字')
      await input.press('Shift+Enter')
      await input.pressSequentially('test')
      await page.getByRole('button', { name: '送信' }).click()
      await waitForTurn(page, 1, 'completed')
      assert.deepEqual(requests(), ['漢字\ntest'])
      assert.equal(await input.inputValue(), '')

      await submit(page, 'stream')
      await page.getByText('🐝', { exact: false }).waitFor()
      await page.getByText('確定した本文').waitFor()
      await waitForTurn(page, 2, 'completed')
      assert.doesNotMatch(await page.locator('body').innerText(), /never render/)

      await submit(page, 'pause')
      await page.getByText('書きかけ').waitFor()
      await page.reload()
      await page.getByText('書きかけ').waitFor()
      await input.fill('次の下書き')
      await input.press('Enter')
      await page.getByRole('button', { name: '停止' }).click()
      await waitForTurn(page, 3, 'cancelled')
      await page.getByRole('button', { name: '再送' }).click()
      await page.getByText('書きかけ').nth(1).waitFor()
      await waitForTurn(page, 4, 'running')
      await input.press('Escape')
      await waitForTurn(page, 4, 'cancelled')
      assert.equal(await input.inputValue(), '次の下書き')
      assert.deepEqual(requests(), ['漢字\ntest', 'stream', 'pause', 'pause'])

      await submit(page, 'fail')
      await waitForTurn(page, 5, 'failed')
      assert.match(await page.getByRole('alert').innerText(), /利用上限/)
      assert.doesNotMatch(await page.locator('body').innerText(), /CLI_PRIVATE_DATA/)
      await submit(page, 'quit')
      await page.getByText('書きかけ').nth(2).waitFor()
      await input.fill('明日の下書き')
      await confirmQuit(first, page, 1)
    } finally {
      await first.close()
    }

    const second = await launch(dir)
    try {
      const page = await second.firstWindow()
      await ready(page, errors)
      assert.equal(await page.getByRole('textbox').inputValue(), '明日の下書き')
      await waitForTurn(page, 6, 'cancelled')
      assert.equal(requests().length, 6)
      await submit(page, 'context')
      await waitForTurn(page, 7, 'completed')
      assert.equal(await page.locator('.reply').last().textContent(), '漢字\ntest → stream')
      assert.equal(requests().length, 7)

      await submit(page, 'markdown')
      await waitForTurn(page, 8, 'completed')
      await page.getByText('強調').waitFor()
      assert.equal(await page.locator('.reply img, .reply script').count(), 0)
      assert.equal(await page.locator('pre').innerText(), 'const code = 1\n')

      await submit(page, 'long')
      await waitForTurn(page, 9, 'completed')
      await submit(page, 'slow')
      await page.getByText('段落 0').waitFor()
      await page.locator('.viewport').evaluate((el) => {
        // Reproduce a reply rendering before the first scroll notification arrives.
        el.addEventListener('scroll', (event) => event.stopImmediatePropagation(), {
          capture: true,
          once: true,
        })
        el.scrollTop = 0
      })
      await page.getByRole('button', { name: '最新の発言へ' }).waitFor()
      await waitForTurn(page, 10, 'completed')
      assert.equal(await page.locator('.viewport').evaluate((el) => el.scrollTop), 0)
      await page.getByRole('button', { name: '最新の発言へ' }).click()
      await page.getByRole('button', { name: '最新の発言へ' }).waitFor({ state: 'hidden' })

      for (const width of [900, 1100]) {
        await page.setViewportSize({ width, height: 660 })
        const geometry = await page.evaluate(() => {
          const viewport = document.querySelector('.viewport')!
          const editor = document.querySelector('textarea')!
          return {
            page: document.body.scrollWidth,
            overflow: viewport.scrollWidth - viewport.clientWidth,
            canType: editor.getBoundingClientRect().bottom <= innerHeight,
          }
        })
        assert.deepEqual(geometry, { page: width, overflow: 0, canType: true })
      }
      assert.deepEqual(errors, [])
    } finally {
      await second.close()
    }
  },
)
