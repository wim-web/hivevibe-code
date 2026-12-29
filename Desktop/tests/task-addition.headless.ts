import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

for (const phone of [false, true])
  test(
    (phone ? 'Touch' : 'Desktop') +
      ' sends a correction to a running author by the chosen method, preserving the default',
    async (t) => {
      const browser = await chromium.launch({ headless: true })
      t.after(() => browser.close())
      const page = await browser.newPage({
        viewport: { width: phone ? 320 : 960, height: phone ? 600 : 750 },
        isMobile: phone,
        hasTouch: phone,
        locale: 'ja-JP',
        reducedMotion: 'reduce',
      })
      page.setDefaultTimeout(3500)
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.addInitScript(() => {
        const project = '/work/HVC'
        const scope = { role: 'task', project } as const
        const model = null
        const task = {
          id: 'author',
          firstPrompt: 'READMEを修正',
          latestPrompt: 'READMEを修正',
          phase: 'running',
          lastId: 1,
          model,
          preview: '',
          scope,
        } as const
        const threadRoles = { assistant: {}, defaults: { task: {}, coordinator: {} }, projects: {} }
        if (!localStorage.getItem('thread-layout-v1'))
          localStorage.setItem(
            'thread-layout-v1',
            JSON.stringify({ tabs: [task.id], selected: task.id, overview: false, area: project }),
          )
        window.thread = {
          list: async () => [
            { ...task, id: 'review', scope: { role: 'coordinator', project }, phase: null, lastId: 0 },
            task,
          ],
          create: async () => task,
          search: async () => [],
          catalog: async () => ({ models: [] }),
          roleSettings: async () => threadRoles,
          updateRoleSettings: async () => threadRoles,
          read: async (id) => ({
            id,
            turns: [
              {
                id: 1,
                prompt: { role: 'user', text: task.firstPrompt },
                reply: null,
                agent: { harness: 'pi', model },
                phase: 'running',
                error: null,
              },
            ],
          }),
          stop: async () => ({ ok: true }),
          send: async (...args) => {
            sessionStorage.setItem('sent:' + args[1], JSON.stringify([args[0], args[6]]))
            return { ok: true }
          },
          delegations: async () => ({
            revision: 1,
            requests: [
              {
                id: 'initial',
                active: true,
                origin: { threadId: 'review', turnId: 1 },
                tasks: [{ threadId: 'author', title: 'README', role: 'work', queueable: true }],
                reports: [],
              },
            ],
            approvals: [],
          }),
          onTurn: () => () => {},
        }
        window.lifecycle = {
          onResume: () => () => {},
          onQuitRequest: () => () => {},
          respondToQuit: async () => {},
        }
      })
      await page.goto(pathToFileURL(resolve('dist/index.html')).href)
      const button = (name: string | RegExp) =>
        page.getByRole('button', { name, exact: typeof name === 'string' })
      const editor = page.getByRole('textbox', { name: 'メッセージ' })
      const sent = (message: string) =>
        page.evaluate((text) => sessionStorage.getItem('sent:' + text), message)
      await editor.fill('PNGだけにして')
      assert.equal(await button('今回だけ割り込む').count(), 1, 'There must be a per-send steering choice')
      await button('今回だけ割り込む').click()
      assert.equal(await sent('PNGだけにして'), JSON.stringify(['author', 'interrupt']))
      await editor.fill('見出しを付けて')
      if (phone) await button('次の実行に予約').click()
      else await editor.press('Enter')
      assert.equal(await sent('見出しを付けて'), JSON.stringify(['author', 'queue']))
      await button('設定を開く').click()
      await button(/^設定の対象/).click()
      await page.getByRole('menuitemradio', { name: 'デフォルト', exact: true }).click()
      await button('作業スレッド').click()
      await button(/^作業中の送信/).click()
      await page.getByRole('menuitemradio', { name: '割り込む', exact: true }).click()
      await button('設定を閉じる').click()
      await page.reload()
      await editor.fill('例を入れて')
      await button('割り込む').waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      if (process.env.HVC_UI_CAPTURE)
        await page.screenshot({
          path: join(process.env.HVC_UI_CAPTURE, 'addition-' + (phone ? 'phone' : 'desktop') + '.png'),
          scale: 'css',
        })
      if (phone) await button('今回だけ予約').click()
      else await editor.press('Meta+Enter')
      assert.equal(await sent('例を入れて'), JSON.stringify(['author', 'queue']))
      await editor.fill('例は1件')
      if (phone) await button('割り込む').click()
      else await editor.press('Enter')
      assert.equal(await sent('例は1件'), JSON.stringify(['author', 'interrupt']))
      assert.deepEqual(errors, [])
    },
  )
