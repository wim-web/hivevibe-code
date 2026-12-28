import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron, type Page } from 'playwright-core'
import type { Phase } from '../src/thread.ts'

const executablePath = process.env.HVC_TEST_APP
export const launch = (dir: string) =>
  _electron.launch({
    args: executablePath ? [] : ['.'],
    executablePath,
    env: { ...process.env, HVC_THREAD_DATA_DIR: dir, HVC_PI_BINARY: resolve('tests/pi-fixture.mjs') },
    timeout: 15000,
  })

export async function ready(page: Page, errors: string[]) {
  page.setDefaultTimeout(5000)
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => {
    if (!request.url().startsWith('file:')) errors.push(request.url())
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('textbox').waitFor()
}

export async function waitForTurn(page: Page, id: number, phase: Phase) {
  const until = Date.now() + 5000
  for (;;) {
    const last = await page.evaluate(async () => (await window.thread.read()).turns.at(-1))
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
