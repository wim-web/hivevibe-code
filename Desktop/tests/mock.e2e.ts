import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import type { ElectronApplication, Page } from 'playwright-core'
import { launch, ready, submit, waitForTurn } from './electron.ts'

const displays = [
  [900, 'light'],
  [1100, 'dark'],
  [899, 'light'],
  [760, 'dark'],
  [561, 'light'],
  [560, 'dark'],
  [390, 'light'],
] as const

// Render the tracked original in the same Chromium as the app. The split navigation reserves
// 68px for Back. The rest of the tab strip still follows the original mock.
async function measure(page: Page, reference: boolean, empty: boolean) {
  return page.evaluate(
    ({ reference, empty }) => {
      function part(original: string, product: string) {
        const selector = reference ? original : product
        const el = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
          (el) => el.getClientRects().length,
        )
        if (!el) throw Error('Missing visible ' + selector)
        const { x, y, width, height } = el.getBoundingClientRect()
        const styles = getComputedStyle(el)
        return {
          x,
          y,
          width,
          height,
          background: styles.backgroundColor,
          radius: styles.borderRadius,
          size: styles.fontSize,
          line: styles.lineHeight,
        }
      }
      const swatch = document.createElement('i')
      swatch.style.setProperty('transition', 'none', 'important')
      document.querySelector(reference ? '#hvc' : '#root')!.append(swatch)
      const colors = Object.fromEntries(
        [
          'paper',
          'ink',
          'mid',
          'sub',
          'soft',
          'soft2',
          'line',
          'line2',
          'cell',
          'tap',
          'hy',
          'on',
          'hs',
          'hl',
          'oc',
          'h1',
          'ok',
          'ng',
          'bl',
        ].map((key) => {
          swatch.style.color = 'var(--' + key + ')'
          return [key, getComputedStyle(swatch).color]
        }),
      )
      swatch.remove()
      const upper = part('#bar .up', '.project-row')
      const lower = part('#bar .lo', '.thread-row')
      const bee = part('#bar .bee', '.project-row .bee')
      const mark = part('#bar .bee .mark', '.project-row .bee img')
      const tab = part('#bar .tab.on', '.thread-tab')
      const button = part('.comp .row .go', '.button-send')
      const pane = empty
        ? {
            bee: part('.pane .hi .mark', '.empty img'),
            tabWidth: tab.width,
            tabColor: tab.background,
          }
        : {
            prompt: part('.pane .talk .u', '.prompt'),
            response: part('.pane .talk .a', '.reply'),
          }
      return {
        upper,
        lower,
        bee,
        mark,
        colors,
        pane,
        tab: [tab.y, tab.height, tab.size, tab.radius],
        composer: part('.pane .comp', '.composer'),
        input: part('.pane .comp textarea', '.composer textarea'),
        attach: part('.pane .comp [data-a^="add:"]', '.composer [aria-label="ファイルを添付"]'),

        mic: part('.pane .comp .mic', '.composer [aria-label="話す"]'),
        settings: part('.pane .comp .ai', '.composer .prefs'),
        send: [button.x, button.y, button.height, button.width, button.radius],
      }
    },
    { reference, empty },
  )
}

async function openMock(app: ElectronApplication) {
  const created = app.waitForEvent('window')
  await app.evaluate(async ({ BrowserWindow }, path) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    await win.loadFile(path)
  }, resolve('../docs/hvc-final-mock.html'))
  const mock = await created
  mock.setDefaultTimeout(5000)
  await mock.addStyleTag({
    content:
      '#demo{display:none}#bar .lo{margin-left:68px}#hvc{height:100vh;grid-template-rows:minmax(0,1fr)}',
  })
  await mock.emulateMedia({ reducedMotion: 'reduce' })
  return mock
}

test(
  'single Thread follows the original mock at Mac and compact widths in light and dark',
  { timeout: 30000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), 'hvc-reference-'))
    t.after(() => rmSync(profile, { recursive: true, force: true }))
    const app = await launch(profile)
    try {
      const errors: string[] = []
      const page = await app.firstWindow()
      await ready(page, errors)
      const controlsEnd = () =>
        page.evaluate(() => {
          const { windowControlsOverlay } = navigator as Navigator & {
            windowControlsOverlay?: { getTitlebarAreaRect(): DOMRect }
          }
          return windowControlsOverlay?.getTitlebarAreaRect().x ?? 0
        })
      if (process.platform === 'darwin') {
        const win = await app.browserWindow(page)
        const start = await controlsEnd()
        assert.ok(start > 0)
        for (const zoom of [0.8, 1.25, 1]) {
          await win.evaluate((w, scale) => w.webContents.setZoomFactor(scale), zoom)
          await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())))
          const bee = await page.locator('.bee').evaluate((el) => el.getBoundingClientRect().x)
          assert.ok(Math.abs(bee * zoom - start) <= 1, 'The bee must stay beside the native window buttons')
        }
      }
      const mock = await openMock(app)
      await mock.evaluate(() => {
        document.querySelector<HTMLElement>('[data-a="open:sync"]')!.click()
        document.querySelector<HTMLElement>('[data-a="new:hvc"]')!.click()
      })
      await mock.locator('.pane .hi:visible').waitFor()
      for (let i = 0; i < 8; i++) {
        const close = mock.locator('.lo .tab:not(.on) .x').first()
        if (!(await close.count())) break
        await close.evaluate((el) => (el as HTMLElement).click())
      }
      assert.equal(await mock.locator('.lo .tab').count(), 1)
      async function compare(empty: boolean) {
        for (const [width, scheme] of displays) {
          for (const view of [mock, page]) {
            await view.setViewportSize({ width, height: 780 })
            await view.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
            await view.evaluate(
              () =>
                new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
            )
          }
          const expected = await measure(mock, true, empty)
          const actual = await measure(page, false, empty)
          // macOS owns the left edge while its window buttons are visible.
          const inset = Math.max(0, (await controlsEnd()) - expected.bee.x)
          expected.bee.x += inset
          expected.mark.x += inset
          // The composer no longer has a terminal button. The settings occupy the
          // old model slot, or a dedicated 32px row with a 1px gap on narrow screens.
          const compact = expected.composer.width <= 485
          expected.input.x = expected.attach.x + expected.attach.width + 1
          const end = expected.mic.x - 1
          if (compact) {
            expected.composer.y -= 33
            expected.composer.height += 33
            if (expected.pane.bee) expected.pane.bee.y -= 16.5
            expected.settings.x = expected.attach.x
            expected.settings.width = expected.composer.width - 12
            // Settings stay at the bottom. The message and its controls occupy the row above.
            expected.input.y -= 33
            expected.attach.y -= 33
            expected.mic.y -= 33
            expected.send[1] = Number(expected.send[1]) - 33
          } else {
            assert.ok(actual.settings.width > 120 && actual.settings.width < 350)
            expected.settings.width = actual.settings.width
            expected.settings.x = end - actual.settings.width
          }
          expected.settings.radius = '0px'
          expected.input.width = (compact ? end : expected.settings.x - 1) - expected.input.x
          for (const key of Object.keys(actual) as (keyof typeof actual)[])
            assert.deepEqual(actual[key], expected[key])
        }
      }
      await compare(true)
      await mock.locator('.pane .comp textarea:visible').fill('こんにちは')
      await mock.locator('.pane .comp textarea:visible').press('Enter')
      await submit(page, 'こんにちは')
      await waitForTurn(page, 1, 'completed')
      await mock.locator('.pane .talk .a:visible').getByText('わかりました。取りかかります。').waitFor()
      await compare(false)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)

async function measureWorkspace(page: Page, reference: boolean, mode: 'tabs' | 'home' | 'windows') {
  return page.evaluate(
    ({ reference, mode }) => {
      function nodes(mock: string, real: string) {
        const selector = reference ? mock : real
        const found = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
          (e) => e.getClientRects().length,
        )
        if (!found.length) throw new Error('Missing visible element ' + selector)
        return found.map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect()
          const css = getComputedStyle(el)
          return { x, y, width, height, radius: css.borderRadius, color: css.backgroundColor }
        })
      }
      if (mode === 'tabs') {
        const tabs = nodes('#bar .lo .tab', '.thread-tab')
        const badge = nodes('#bar .bee .cnt', '.bee .count')[0]!
        const bee = nodes('#bar .bee', '.bee')[0]!
        return {
          tabs: tabs.map((t) => ({ ...t, x: t.x - tabs[0]!.x })),
          add: nodes('#bar .lo>.ib', '.thread-row>.button-icon')[0],
          badge: { ...badge, x: badge.x - bee.x },
        }
      }
      if (mode === 'home') {
        // The approved desktop mode bar replaces the overview composer.
        const offset = reference ? 49 : 0
        const cards = nodes('.tz.me .card', '.your-turn .work-card')
        const compact = nodes('.tz .pill', '.other-work .thread-pill').find((p) => p.width > 80)!
        // Approved B puts the arrow in the original clock slot. The clock
        // keeps the same size and moves one button plus a 1px gap to the left.
        const clock = nodes('.tz.me .ct .ib', '.your-turn .work-title [aria-label="あとで見る"]')[0]!
        const title = nodes('.tz.me .ph', '.your-turn .overview-title')[0]!
        const snooze = nodes('.tz.me .ct .ib', '.your-turn .work-title .snooze-trigger')[0]!
        return {
          cards: cards.slice(0, 2).map(({ x, width, radius, color }) => ({ x, width, radius, color })),
          cardTop: cards[0]!.y + offset,
          title: { ...title, y: title.y + offset },
          small: [compact.height, compact.radius],
          group: reference
            ? [76, 34, 47]
            : Array.from(document.querySelectorAll<HTMLElement>('.modebar .list-sort')).flatMap((g) => [
                g.offsetWidth,
                g.offsetHeight,
                g.getBoundingClientRect().y,
              ]),
          hasComposer: reference ? false : !!document.querySelector('.composer'),
          clock: reference ? { ...clock, y: clock.y + offset, x: clock.x - clock.width - 1 } : clock,
          snooze: { ...snooze, y: snooze.y + offset },
        }
      }
      return {
        items: nodes('.wins .wn', '.window-item').slice(0, 4),
        header: nodes('.wins .wh', '.window-title')[0],
        search: nodes('.cw input[data-k=tq]', '.picker input')[0],
      }
    },
    { reference, mode },
  )
}

test(
  'four-tab strip, attention cards, grouping controls and tab finder follow the mock',
  { timeout: 40000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), 'hvc-multi-mock-'))
    t.after(() => rmSync(profile, { force: true, recursive: true }))
    const app = await launch(profile)
    try {
      const errors: string[] = []
      const page = await app.firstWindow()
      await ready(page, errors)
      const mock = await openMock(app)
      const clickMock = (action: string) =>
        mock.evaluate((a) => {
          document.querySelector<HTMLElement>('[data-a="' + a + '"]')!.click()
        }, action)
      await clickMock('open:sync')
      const names = await mock.locator('#bar .lo .tab .el').allTextContents()
      assert.equal(names.length, 4)
      for (const [index, name] of names.entries()) {
        if (index) {
          await page.getByRole('button', { name: '新しく始める' }).click()
          await page.getByRole('tab', { name: '新しい会話 ' + (index + 1) }).waitFor()
        }
        await submit(page, name)
        await page.getByText('返答が届きました').waitFor()
        if (index >= 2) {
          await page.getByRole('button', { name: '見渡す', exact: true }).click()
          const open = page.getByRole('button', { name, exact: true })
          const card = page.getByRole('article').filter({ has: open })
          await card.getByRole('button', { name: '片付ける', exact: true }).click()
          await open.click()
        }
      }
      await page.reload()
      await page.getByRole('tab', { selected: true }).waitFor()
      for (const mode of ['tabs', 'home', 'windows'] as const) {
        if (mode !== 'tabs') {
          await clickMock(mode === 'home' ? 'home' : 'tabs')
          await page
            .getByRole('button', { name: mode === 'home' ? '見渡す' : 'ウィンドウで探す', exact: true })
            .click()
        }
        if (mode === 'windows') {
          // The demo also has open tabs from two unrelated projects. Close them
          // through the mock so both windows contain the same four tabs.
          for (let i = 0; i < 8; i++) {
            const cards = mock.locator('.wins .wn:visible')
            if ((await cards.count()) <= 4) break
            await cards
              .last()
              .locator('.wh button')
              .evaluate((el) => (el as HTMLElement).click())
          }
          assert.equal(await mock.locator('.wins .wn:visible').count(), 4)
        }
        for (const [width, scheme] of displays) {
          for (const view of [mock, page]) {
            await view.setViewportSize({ width, height: 780 })
            await view.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
            await view.mouse.move(1, 390)
            await view.evaluate(
              () =>
                new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
            )
          }
          const actual = await measureWorkspace(page, false, mode)
          const expected = await measureWorkspace(mock, true, mode)
          assert.deepEqual(actual, expected, mode + ' ' + width + ' ' + scheme)
        }
      }
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  },
)
