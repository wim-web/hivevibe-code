import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import type { Phase } from '../src/thread.ts'

export async function launch(dir: string) {
  if (process.env.HVC_ALLOW_VISIBLE_E2E !== '1') {
    throw new Error(
      'Electron の E2E テストは画面を開きます。隔離されたデスクトップでのみ HVC_ALLOW_VISIBLE_E2E=1 を設定してください。',
    )
  }
  const executablePath = process.env.HVC_TEST_APP
  return _electron.launch({
    args: executablePath ? [] : ['.'],
    executablePath,
    env: { ...process.env, HVC_THREAD_DATA_DIR: dir, HVC_PI_BINARY: resolve('tests/pi-fixture.mjs') },
    timeout: 15000,
  })
}

export async function ready(page: Page, errors: string[]) {
  page.setDefaultTimeout(5000)
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => {
    if (!request.url().startsWith('file:')) errors.push(request.url())
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.overview,#thread').first().waitFor()
  const first = page.getByRole('button', { name: '新しい会話', exact: true })
  if (await first.isVisible()) {
    await first.click()
    await page.getByRole('textbox').waitFor()
  }
}

export async function waitForTurn(page: Page, id: number, phase: Phase, threadId = 'local') {
  const until = Date.now() + 5000
  for (;;) {
    const last = await page.evaluate(async (id) => (await window.thread.read(id)).turns.at(-1), threadId)
    if (last?.id === id && last.phase === phase) return
    if (Date.now() > until) assert.fail('Expected ' + id + ' ' + phase + ', got ' + JSON.stringify(last))
    await delay(20)
  }
}

export async function submit(page: Page, text: string) {
  const input = page.getByRole('textbox')
  await input.fill(text)
  await input.press('Enter')
}

export async function confirmQuit(app: ElectronApplication, page: Page, expected: number) {
  await app.evaluate(({ app }) => app.quit())
  const popup = page.getByRole('dialog', { name: '実行中の会話が' + expected + '件あります' })
  await popup.waitFor()
  assert.equal(await popup.getByRole('listitem').count(), expected)
  const done = app.waitForEvent('close', { timeout: 8000 })
  await popup.getByRole('button', { name: '中断して終了' }).click()
  await done
}
