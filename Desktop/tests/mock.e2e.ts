import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import type { Page } from 'playwright-core'
import { launch, ready, submit, waitForTurn } from './electron.ts'

// Render the tracked original in the same Chromium as the app. The only
// modifications remove the demo controls outside the simulated product window.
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
        attach: part('.pane .comp [data-a^="add:"]', '.composer [aria-label="添える"]'),
        terminal: part('.pane .comp [data-a^="term:"]', '.composer [aria-label="端末"]'),
        mic: part('.pane .comp .mic', '.composer [aria-label="話す"]'),
        agent: part('.pane .comp .ai', '.composer .agent'),
        send: [button.x, button.y, button.height, button.width, button.radius],
      }
    },
    { reference, empty },
  )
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
        content: '#demo{display:none}#hvc{height:100vh;grid-template-rows:minmax(0,1fr)}',
      })
      await mock.emulateMedia({ reducedMotion: 'reduce' })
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
        for (const [width, scheme] of [
          [900, 'light'],
          [1100, 'dark'],
          [390, 'light'],
        ] as const) {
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
