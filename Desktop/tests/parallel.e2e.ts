import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { confirmQuit, launch, ready, submit, waitForTurn } from './electron.ts'

function data(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'hvc-multi-'))
  t.after(() => rmSync(profile, { force: true, recursive: true }))
  const requests = () =>
    readFileSync(join(profile, 'thread', 'workspace', 'requests'), 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
  function release(letter: string) {
    writeFileSync(join(profile, 'thread', 'workspace', 'release-hold-' + letter), '')
  }
  return { profile, requests, release }
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const tabs = (page: Page) => page.getByRole('tab').allTextContents()
const editor = (page: Page) => page.getByRole('textbox', { name: 'メッセージ', exact: true })
async function selected(page: Page, name: string) {
  await page.getByRole('tab', { name, selected: true, exact: true }).waitFor()
}

test(
  'three live threads: reorder, stop only B, close running C, reopen and restore each Pi session',
  { timeout: 45000 },
  async (t) => {
    const { profile, requests, release } = data(t)
    const errors: string[] = []
    const first = await launch(profile)
    const ids: string[] = []
    try {
      const page = await first.firstWindow()
      await ready(page, errors)
      for (const letter of ['A', 'B', 'C']) {
        if (letter !== 'A') await button(page, '新しく始める').click()
        await selected(page, letter === 'A' ? '新しい会話' : '新しい会話 ' + (ids.length + 1))
        await submit(page, 'hold-' + letter)
        await page.getByText('途中 hold-' + letter, { exact: true }).waitFor()
        await editor(page).fill('下書き ' + letter)
        const current = await page.evaluate(async () => (await window.thread.list()).at(-1)!.id)
        ids.push(current)
      }
      assert.equal(new Set(ids).size, 3)
      assert.deepEqual(requests(), ['hold-A', 'hold-B', 'hold-C'])
      assert.equal(await page.locator('.thread-tab.running').count(), 3)
      for (const letter of ['A', 'C', 'B']) {
        await tab(page, 'hold-' + letter).click()
        await selected(page, 'hold-' + letter)
        assert.equal(await editor(page).inputValue(), '下書き ' + letter)
        assert.equal(await page.locator('.reply').innerText(), '途中 hold-' + letter)
      }
      await button(page, '停止').click()
      await waitForTurn(page, 1, 'cancelled', ids[1])
      const phases = () => page.evaluate(async () => (await window.thread.list()).map((s) => s.phase))
      assert.deepEqual(await phases(), ['running', 'cancelled', 'running'])
      await tab(page, 'hold-C').click()
      await button(page, 'タブを閉じる').click()
      await selected(page, 'hold-B')
      assert.deepEqual(await tabs(page), ['hold-A', 'hold-B'])
      release('C')
      await waitForTurn(page, 1, 'completed', ids[2])
      assert.deepEqual(await phases(), ['running', 'cancelled', 'completed'])
      assert.deepEqual(await tabs(page), ['hold-A', 'hold-B'])
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      await button(page, '見渡す').click()
      await page.locator('.work-card').getByText('受信 hold-C').waitFor()
      assert.equal(await page.locator('.thread-pill.running').count(), 1)
      await button(page, 'hold-C').click()
      await selected(page, 'hold-C')
      assert.equal(await editor(page).inputValue(), '下書き C')
      assert.equal(await page.locator('.reply').innerText(), '受信 hold-C')
      await button(page, '見渡す').click()
      await button(page, '片付ける').click()
      await button(page, 'hold-C').click()
      release('A')
      await waitForTurn(page, 1, 'completed', ids[0])
      await page.locator('.thread-tab.attention').waitFor()
      assert.equal(await page.locator('.thread-tab.handled').count(), 1)
      await selected(page, 'hold-C')
      await button(page, '返事待ちの会話を開く').click()
      await selected(page, 'hold-A')
      const source = await tab(page, 'hold-C').boundingBox()
      const dest = await tab(page, 'hold-A').boundingBox()
      assert.ok(source && dest)
      await page.mouse.move(source.x + 25, source.y + 14)
      await page.mouse.down()
      await page.mouse.move(dest.x + 20, dest.y + 14, { steps: 12 })
      await page.mouse.up()
      assert.deepEqual(await tabs(page), ['hold-C', 'hold-A', 'hold-B'])
      await selected(page, 'hold-A')
      await page.reload()
      await selected(page, 'hold-A')
      assert.equal(await editor(page).inputValue(), '下書き A')
      assert.deepEqual(await tabs(page), ['hold-C', 'hold-A', 'hold-B'])
      assert.equal(requests().length, 3)
    } finally {
      await first.close()
    }
    const second = await launch(profile)
    try {
      const page = await second.firstWindow()
      await ready(page, errors)
      await selected(page, 'hold-A')
      assert.deepEqual(await tabs(page), ['hold-C', 'hold-A', 'hold-B'])
      assert.equal(await page.locator('.thread-tab.handled').count(), 1)
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      assert.equal(requests().length, 3)
      for (const [i, letter] of ['A', 'C', 'B'].entries()) {
        await tab(page, 'hold-' + letter).click()
        await selected(page, 'hold-' + letter)
        assert.equal(await editor(page).inputValue(), '下書き ' + letter)
        if (letter === 'B') {
          await page.getByText('途中 hold-B').waitFor()
          await page.keyboard.press('Meta+Digit1')
          await selected(page, 'hold-C')
          break
        }
        await submit(page, 'context')
        await waitForTurn(page, 2, 'completed', letter === 'A' ? ids[0] : ids[2])
        assert.equal(await page.locator('.reply').last().innerText(), 'hold-' + letter)
        assert.equal(requests().length, 4 + i)
      }
      assert.deepEqual(errors, [])
    } finally {
      await second.close()
    }
  },
)

test('tab shortcuts, last tab, closed search, overview draft and overflow', { timeout: 45000 }, async (t) => {
  const { profile, requests } = data(t)
  const errors: string[] = []
  const app = await launch(profile)
  try {
    const page = await app.firstWindow()
    await ready(page, errors)
    await submit(page, 'はじめの相談')
    await waitForTurn(page, 1, 'completed')
    await page.keyboard.press('Meta+n')
    await selected(page, '新しい会話 2')
    await editor(page).fill('二つ目のメモ')
    await page.keyboard.press('Meta+n')
    await selected(page, '新しい会話 3')
    await tab(page, '新しい会話 3').press('Alt+ArrowLeft')
    assert.deepEqual(await tabs(page), ['はじめの相談', '新しい会話 3', '新しい会話 2'])
    await page.keyboard.press('Meta+w')
    await selected(page, '新しい会話 2')
    assert.equal(await editor(page).inputValue(), '二つ目のメモ')
    await page.keyboard.press('Meta+Shift+t')
    await selected(page, '新しい会話 3')
    assert.deepEqual(await tabs(page), ['はじめの相談', '新しい会話 2', '新しい会話 3'])
    await button(page, 'はじめの相談を閉じる').click()
    await page.keyboard.press('Meta+Shift+a')
    const search = page.getByRole('searchbox')
    await search.fill('はじめの相談')
    await page.locator('.picker .thread-pill').waitFor()
    await search.press('Enter')
    await selected(page, 'はじめの相談')
    await page.getByText('受信 はじめの相談').waitFor()
    await button(page, 'タブを閉じる').click()
    await button(page, 'タブを閉じる').click()
    await button(page, 'ウィンドウで探す').click()
    await button(page, '新しい会話 2を閉じる').click()
    await page.locator('.overview').waitFor()
    assert.equal(await editor(page).count(), 0)
    await button(page, 'プロジェクトごと').click()
    await button(page, 'Assistant とチャット').click()
    await editor(page).fill('一覧の下書き')
    await page.reload()
    await editor(page).waitFor()
    assert.equal(await editor(page).inputValue(), '一覧の下書き')
    await editor(page).press('Enter')
    await page.getByText('受信 一覧の下書き').waitFor()
    assert.deepEqual(requests(), ['はじめの相談', '一覧の下書き'])
    await button(page, '一覧').click()
    assert.equal(await button(page, 'プロジェクトごと').getAttribute('aria-pressed'), 'true')
    assert.equal(await page.locator('.overview').getByText('一覧の下書き').count(), 0)
    await button(page, '二つ目のメモ').click()
    await selected(page, '新しい会話 2')
    assert.equal(await editor(page).inputValue(), '二つ目のメモ')
    await page.setViewportSize({ width: 390, height: 680 })
    for (let i = 5; i <= 10; i++) {
      await button(page, '新しく始める').click()
      await selected(page, '新しい会話 ' + i)
    }
    const positions = await page.evaluate(() => {
      const row = document.querySelector('.thread-tabs')!
      const selected = document.querySelector('.thread-tab.current')!
      return [
        row.scrollWidth > row.clientWidth,
        selected.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1,
        document.body.scrollWidth <= innerWidth,
      ]
    })
    assert.deepEqual(positions, [true, true, true])
    await page.keyboard.press('Meta+Digit1')
    await selected(page, '新しい会話 2')
    assert.deepEqual(errors, [])
  } finally {
    await app.close()
  }
})

test(
  'a drag can be cancelled, reordered either way and navigated from the selected tab',
  { timeout: 30000 },
  async (t) => {
    const { profile } = data(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      const names = ['新しい会話', '新しい会話 2', '新しい会話 3']
      for (const name of names.slice(1)) {
        await button(page, '新しく始める').click()
        await selected(page, name)
      }
      const drag = async (cancel: boolean) => {
        const start = await tab(page, names[0]!).boundingBox()
        const end = await tab(page, names[2]!).boundingBox()
        assert.ok(start && end)
        await page.mouse.move(start.x + 20, start.y + 12)
        await page.mouse.down()
        await page.mouse.move(end.x + end.width - 10, end.y + 12, { steps: 8 })
        await page.locator('.tab-ghost').waitFor()
        assert.deepEqual(await tabs(page), [names[1], names[2], names[0]])
        if (cancel) await page.keyboard.press('Escape')
        await page.mouse.up()
        await page.locator('.tab-ghost').waitFor({ state: 'detached' })
      }
      await drag(true)
      assert.deepEqual(await tabs(page), names)
      await selected(page, names[2]!)
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await drag(false)
      assert.deepEqual(await tabs(page), [names[1], names[2], names[0]])
      await selected(page, names[2]!)
      await page.keyboard.press('Meta+Shift+a')
      const search = page.getByRole('searchbox')
      await search.press('ArrowRight')
      await search.press('Enter')
      await selected(page, names[0]!)
      await tab(page, names[0]!).press('ArrowRight')
      await selected(page, names[1]!)
      await page.keyboard.press('Control+Shift+Tab')
      await selected(page, names[0]!)
      await page.setViewportSize({ width: 390, height: 500 })
      await page.locator('.thread-tabs.more-left').waitFor()
      const inside = await page
        .locator('.thread-tab.current')
        .evaluate(
          (el) => el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().right + 1,
        )
      assert.equal(inside, true)
      await page.keyboard.press('Meta+Digit1')
      await page.locator('.thread-tabs.more-right:not(.more-left)').waitFor()
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)

test(
  'offscreen attention, deferring a reply and stopping from the overview are scoped to the chosen thread',
  { timeout: 35000 },
  async (t) => {
    const { profile } = data(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      for (const name of ['一つ目', '二つ目', '三つ目', '四つ目']) {
        if (name !== '一つ目') await button(page, '新しく始める').click()
        await submit(page, name)
        await page.getByText('返答が届きました').waitFor()
      }
      await page.setViewportSize({ width: 390, height: 380 })
      await button(page, 'ウィンドウで探す').click()
      await button(page, '下に2件、あなたの番').click()
      await button(page, '上に2件、あなたの番').waitFor()
      const third = page.locator('.window-item').filter({ hasText: '三つ目' })
      const before = await third.boundingBox()
      await third.getByRole('button', { name: '見た', exact: true }).click()
      assert.deepEqual(await third.boundingBox(), before)
      assert.equal(await page.locator('.bee .count').textContent(), '3')
      await button(page, '上に2件、あなたの番').click()
      await button(page, '下に1件、あなたの番').waitFor()
      await page.setViewportSize({ width: 910, height: 760 })
      await button(page, '見渡す').click()
      const second = page.locator('.work-card').filter({ hasText: '二つ目' })
      await second.getByRole('button', { name: 'あとで見る' }).click()
      assert.equal(await page.locator('.bee .count').textContent(), '2')
      await page.reload()
      const later = page.locator('.thread-pill.later')
      await later.waitFor()
      assert.equal(await later.textContent(), '二つ目')
      assert.equal(await page.locator('.bee .count').textContent(), '2')
      await later.hover()
      await button(page, 'あとで見るのをやめる').click()
      await page.mouse.move(2, 600)
      await second.waitFor()
      assert.equal(await page.locator('.bee .count').textContent(), '3')
      await second.locator('.text-preview').click({ position: { x: 20, y: 24 }, force: true })
      await selected(page, '二つ目')
      await submit(page, 'pause')
      await page.getByText('書きかけ').waitFor()
      await button(page, '見渡す').click()
      await page.locator('.thread-pill.running').hover()
      await button(page, '二つ目を停止').click()
      await page.locator('.thread-pill.idle').waitFor()
      assert.deepEqual(await page.evaluate(async () => (await window.thread.list()).map((x) => x.phase)), [
        'completed',
        'cancelled',
        'completed',
        'completed',
      ])
      assert.equal(await page.locator('.bee .count').textContent(), '2')
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)

test(
  'switching threads keeps scroll and selection, and search opens an earlier matching exchange',
  { timeout: 30000 },
  async (t) => {
    const { profile } = data(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      for (const [i, message] of ['最初の相談', 'long', '最後の相談'].entries()) {
        await submit(page, message)
        await waitForTurn(page, i + 1, 'completed')
      }
      await editor(page).fill('改行の前\n改行の後')
      await editor(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 6))
      const log = page.getByRole('log')
      await log.evaluate((el) => (el.scrollTop = 220))
      await button(page, '最新の発言へ').waitFor()
      await button(page, '新しく始める').click()
      await selected(page, '新しい会話 2')
      await submit(page, '別の相談')
      await page.getByText('返答が届きました').waitFor()
      await tab(page, '最初の相談').click()
      await selected(page, '最初の相談')
      assert.equal(await log.evaluate((el) => el.scrollTop), 220)
      assert.deepEqual(
        await editor(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]),
        [2, 6],
      )
      await button(page, 'タブを閉じる').click()
      await button(page, 'ウィンドウで探す').click()
      const search = page.getByRole('searchbox')
      await search.fill('1行目')
      await page.locator('.picker .thread-pill').waitFor()
      await search.press('Enter')
      await page.locator('#turn-2:focus').waitFor()
      await selected(page, '最初の相談')
      assert.equal(await editor(page).inputValue(), '改行の前\n改行の後')
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)

test(
  'quit stops every active Pi, including a closed tab, and never replays their requests',
  { timeout: 35000 },
  async (t) => {
    const { profile, requests } = data(t)
    const errors: string[] = []
    const first = await launch(profile)
    try {
      const page = await first.firstWindow()
      await ready(page, errors)
      for (const letter of ['A', 'B', 'C']) {
        if (letter !== 'A') await button(page, '新しく始める').click()
        await submit(page, 'hold-' + letter)
        await page.getByText('途中 hold-' + letter).waitFor()
        await editor(page).fill('再開 ' + letter)
      }
      await button(page, 'hold-Bを閉じる').click()
      await page.reload()
      await selected(page, 'hold-C')
      await page.getByText('途中 hold-C').waitFor()
      assert.equal(await page.locator('.thread-tab.running').count(), 2)
      // Closing the native window and asking the application to quit share
      // one prompt. Neither action may abort a job before the user agrees.
      const win = await first.browserWindow(page)
      await win.evaluate((w) => w.close())
      const popup = page.getByRole('dialog', { name: '実行中の会話が3件あります' })
      await popup.waitFor()
      await popup.getByText('タブは閉じています').waitFor()
      const jobs = popup.getByRole('listitem')
      assert.deepEqual(await jobs.allTextContents(), ['hold-A', 'hold-Bタブは閉じています', 'hold-C'])
      for (const job of await jobs.all()) assert.ok(await job.isVisible())
      const geometry = await popup.evaluate((el) => {
        const style = getComputedStyle(el)
        return {
          width: el.getBoundingClientRect().width,
          padding: style.padding,
          radius: style.borderRadius,
          gap: style.gap,
          buttons: Array.from(el.querySelectorAll('button'), (b) => b.getBoundingClientRect().height),
        }
      })
      assert.deepEqual(geometry, {
        width: 300,
        padding: '14px',
        radius: '19px',
        gap: '11px',
        buttons: [35, 35],
      })
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
        'キャンセル',
      )
      await first.evaluate(({ app }) => app.quit())
      assert.equal(await page.getByRole('dialog').count(), 1)
      await page.keyboard.press('Escape')
      await popup.waitFor({ state: 'detached' })
      await first.evaluate(({ app }) => app.quit())
      await popup.getByRole('button', { name: 'キャンセル' }).click()
      await popup.waitFor({ state: 'detached' })
      assert.deepEqual(await page.evaluate(async () => (await window.thread.list()).map((x) => x.phase)), [
        'running',
        'running',
        'running',
      ])
      assert.equal(await editor(page).inputValue(), '再開 C')
      await confirmQuit(first, page, 3)
    } finally {
      await first.close()
    }
    const second = await launch(profile)
    try {
      const page = await second.firstWindow()
      await ready(page, errors)
      await selected(page, 'hold-C')
      assert.deepEqual(await tabs(page), ['hold-A', 'hold-C'])
      assert.deepEqual(await page.evaluate(async () => (await window.thread.list()).map((x) => x.phase)), [
        'cancelled',
        'cancelled',
        'cancelled',
      ])
      await page.keyboard.press('Meta+Shift+t')
      await selected(page, 'hold-B')
      for (const letter of ['B', 'A', 'C']) {
        await tab(page, 'hold-' + letter).click()
        await page.getByText('途中 hold-' + letter).waitFor()
        await button(page, '再送').waitFor()
        assert.equal(await editor(page).inputValue(), '再開 ' + letter)
      }
      assert.deepEqual(requests(), ['hold-A', 'hold-B', 'hold-C'])
      assert.equal(
        readFileSync(join(profile, 'thread', 'workspace', 'aborts'), 'utf8')
          .trim()
          .split('\n').length,
        3,
      )
      assert.deepEqual(errors, [])
    } finally {
      await second.close()
    }
  },
)

test(
  'a reply keeps its position under the pointer and becomes a card after leaving the overview list',
  { timeout: 20000 },
  async (t) => {
    const { profile, release } = data(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      await submit(page, 'hold-A')
      await page.getByText('途中 hold-A').waitFor()
      await button(page, '新しく始める').click()
      await submit(page, 'fail')
      await page.locator('.thread-tab.failed').waitFor()
      await button(page, '再送').waitFor()
      assert.equal(await button(page, '片付ける').count(), 0)
      assert.equal(await button(page, 'スヌーズ').count(), 0)
      await button(page, '見渡す').click()
      await page.locator('.work-card.failed').waitFor()
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      const chip = page.locator('.thread-pill').filter({ hasText: 'hold-A' })
      await chip.hover()
      const before = await chip.boundingBox()
      release('A')
      await waitForTurn(page, 1, 'completed')
      await page.locator('.thread-pill.attention').waitFor()
      assert.deepEqual(await chip.boundingBox(), before)
      assert.equal(await page.locator('.work-card').count(), 1)
      assert.equal(await page.locator('.bee .count').textContent(), '2')
      await page.mouse.move(4, 460)
      await page.locator('.work-card.attention').waitFor()
      assert.equal(await page.locator('.work-card').count(), 2)
      await button(page, 'hold-A').click()
      await selected(page, 'hold-A')
      assert.equal(await page.locator('.bee .count').textContent(), '2')
      await button(page, '見渡す').click()
      await page.locator('.work-card.attention').getByRole('button', { name: '片付ける' }).click()
      assert.equal(await page.locator('.bee .count').textContent(), '1')
      assert.deepEqual(errors, [])
    } finally {
      release('A')
      await app.close()
    }
  },
)

test(
  'a running job in the only closed tab can finish while the confirmation is open',
  { timeout: 20000 },
  async (t) => {
    const { profile, release, requests } = data(t)
    const app = await launch(profile)
    const errors: string[] = []
    try {
      const page = await app.firstWindow()
      await ready(page, errors)
      await submit(page, 'hold-A')
      await page.getByText('途中 hold-A').waitFor()
      await button(page, 'タブを閉じる').click()
      await page.locator('.overview').waitFor()
      assert.equal(await page.getByRole('dialog').count(), 0)
      const win = await app.browserWindow(page)
      await win.evaluate((w) => w.close())
      const dialog = page.getByRole('dialog', { name: '実行中の会話が1件あります' })
      await dialog.getByText('タブは閉じています').waitFor()
      release('A')
      await page.getByRole('dialog', { name: 'すべての実行が終わりました' }).waitFor()
      await button(page, 'キャンセル').click()
      await button(page, 'hold-A').click()
      await page.getByText('受信 hold-A').waitFor()
      assert.deepEqual(requests(), ['hold-A'])
      assert.deepEqual(errors, [])
    } finally {
      release('A')
      await app.close()
    }
  },
)
