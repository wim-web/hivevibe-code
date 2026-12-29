import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Locator } from 'playwright-core'
import { launchHeadless } from './headless.ts'
import { Workspace } from '../src/host/workspace.ts'
import { attachmentStore, attachmentPath } from '../src/host/attachments.ts'
import type { AttachmentWrite } from '../src/settings.ts'
import { History } from '../src/host/history.ts'
import { loadKernel } from '../src/host/kernel.ts'
import { piHarness } from '../src/host/pi.ts'
import { catalog } from '../src/host/catalog.ts'
import type { RegisterProject, RegisterResult } from '../src/project-registration.ts'
import type { ThreadBridge, TurnUpdate } from '../src/thread.ts'

// Exercise the built renderer, store, SQLite, kernel and RPC with a test CLI.
// Only Electron's window and native directory dialog are replaced.
for (const phone of [false, true]) {
  test(
    (phone ? 'Touch' : 'Desktop') + ' switches list and chat without mixing tasks, drafts or settings',
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'hvc-renderer-'))
      const folder = join(root, 'sample')
      mkdirSync(folder)
      const saved = process.env.HVC_PI_BINARY,
        home = process.env.CODEX_HOME
      process.env.HVC_PI_BINARY = resolve('tests/pi-fixture.mjs')
      process.env.CODEX_HOME = root
      writeFileSync(
        join(root, 'models_cache.json'),
        JSON.stringify({ models: [{ slug: 'gpt-fixture', additional_speed_tiers: ['fast'] }] }),
      )
      const browser = await launchHeadless()
      const page = await browser.newPage({
        hasTouch: phone,
        isMobile: phone,
        viewport: { width: phone ? 390 : 960, height: 730 },
        locale: 'ja-JP',
        reducedMotion: 'reduce',
      })
      const errors: string[] = []
      page.setDefaultTimeout(3500)
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('request', (r) => {
        if (!r.url().startsWith('file:')) errors.push(r.url())
      })
      const ws = new Workspace(
        new History(join(root, 'history.sqlite')),
        loadKernel(resolve('dist/turn.wasm')),
        piHarness(root),
        (update) => {
          void page
            .evaluate((u) => window.dispatchEvent(new CustomEvent('turn', { detail: u })), update)
            .catch(() => {})
        },
      )
      t.after(async () => {
        await ws.close()
        await browser.close()
        if (saved) process.env.HVC_PI_BINARY = saved
        else delete process.env.HVC_PI_BINARY
        if (home) process.env.CODEX_HOME = home
        else delete process.env.CODEX_HOME
        rmSync(root, { force: true, recursive: true })
      })
      const attachments = attachmentStore(root)
      const api = {
        attachment: (request: AttachmentWrite) =>
          attachments.write(
            request.op === 'append'
              ? { ...request, bytes: Uint8Array.from(Object.values(request.bytes)) }
              : request,
          ),
        list: () => ws.list(),
        browseProject: () => folder,
        addProject: async (request: RegisterProject): Promise<RegisterResult> => {
          assert.equal(request.source, 'folder')
          assert.equal(request.input, folder)
          const summary = await ws.project(folder)
          return summary
            ? { ok: true, project: folder, items: [summary] }
            : { ok: false, error: '追加できませんでした。' }
        },
        catalog: () => catalog(root),
        create: ws.create.bind(ws),
        send: (...args: Parameters<ThreadBridge['send']>) =>
          attachments.send(args[3], () => ws.send(...args)),
        stop: ws.stop.bind(ws),
        read: ws.read.bind(ws),
        search: ws.search.bind(ws),
      }
      for (const [name, method] of Object.entries(api)) await page.exposeFunction(name, method)
      await page.addInitScript(() => {
        const methods = window as unknown as ThreadBridge & {
          browseProject: NonNullable<ThreadBridge['projects']>['browse']
          addProject: NonNullable<ThreadBridge['projects']>['add']
        }
        window.thread = {
          list: methods.list,
          projects: {
            browse: methods.browseProject,
            add: methods.addProject,
            catalog: async () => undefined,
            cancel: async () => {},
            droppedPath: () => '',
          },
          catalog: methods.catalog,
          attachment: methods.attachment,
          create: methods.create,
          send: methods.send,
          stop: methods.stop,
          read: methods.read,
          search: methods.search,
          onTurn(listener) {
            const receive = (e: Event) => listener((e as CustomEvent<TurnUpdate>).detail)
            window.addEventListener('turn', receive)
            return () => window.removeEventListener('turn', receive)
          },
        }
        window.lifecycle = {
          onResume: () => () => {},
          onQuitRequest: () => () => {},
          respondToQuit: async () => {},
        }
      })
      await page.goto(pathToFileURL(resolve('dist/index.html')).href)
      const tap = (loc: Locator) => (phone ? loc.tap() : loc.click())
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const hit = (name: string) => tap(button(name))
      const expectReply = async () => {
        await page.getByText('返答が届きました', { exact: true }).waitFor()
        const log = page.getByRole('log')
        assert.equal(await log.getByRole('button', { name: /^(スヌーズ|片付ける)$/ }).count(), 0)
      }
      const editor = page.locator('textarea')
      const modes = page.locator('.modebar')
      const overview = page.locator('.overview')
      const checkPlacement = async () => {
        const [rect, board] = await Promise.all([modes.boundingBox(), overview.boundingBox()])
        assert.ok(rect && board)
        assert.ok(phone ? rect.y >= board.y + board.height : rect.y + rect.height <= board.y)
        assert.equal(await editor.count(), 0)
      }
      await modes.waitFor()
      await checkPlacement()
      await hit('Assistant とチャット')
      await editor.fill('相談の下書き')
      await tap(page.locator('.choice-model'))
      const query = page.getByRole('combobox')
      await query.fill('codex')
      if (phone) await tap(page.getByRole('option'))
      else await query.press('Enter')
      for (const name of ['High', 'Fast']) await tap(page.getByRole('radio', { name, exact: true }))
      if (phone) await hit('完了')
      else await page.keyboard.press('Escape')
      if (!phone) {
        for (const [width, height] of [
          [504, 44],
          [503, 77],
        ] as const) {
          await page.setViewportSize({ width, height: 730 })
          const [box, input, prefs] = await Promise.all([
            page.locator('.composer').boundingBox(),
            editor.boundingBox(),
            page.locator('.prefs').boundingBox(),
          ])
          assert.ok(box && input && prefs)
          assert.equal(box.height, height)
          if (width === 503) assert.ok(prefs.y >= input.y + input.height)
          else assert.ok(prefs.x >= input.x + input.width)
        }
        await page.setViewportSize({ width: 960, height: 730 })
      }
      await page
        .locator('[type=file]')
        .setInputFiles({ name: 'memo.md', mimeType: 'text/plain', buffer: Buffer.from('今週の計画') })
      await button('memo.mdを外す').waitFor()
      if (phone) {
        await editor.press('Enter')
        assert.ok((await editor.inputValue()).includes('\n'))
        await editor.fill('相談の下書き')
        await page.setViewportSize({ width: 320, height: 390 })
        await page.waitForFunction(() => document.getElementById('root')?.clientHeight === 390)
        assert.equal(await modes.evaluate((m) => m.getBoundingClientRect().bottom), 390)
        await page.setViewportSize({ width: 390, height: 730 })
      }
      await page.locator('[type=file]').setInputFiles([
        { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7') },
        ...Array.from({ length: 9 }, (_, i) => ({
          name: 'memo' + i + '.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('test'),
        })),
      ])
      await button('report.pdfを外す').waitFor()
      assert.equal(await page.locator('.composer .att').count(), 11)
      assert.ok(await button('ファイルを添付').isEnabled())
      for (let i = 0; i < 9; i++) await tap(button('memo' + i + '.txtを外す'))
      for (const name of ['フルアクセス', '編集を自動承認', '要承認']) {
        await tap(page.locator('.choice-permission'))
        await tap(page.getByRole('menuitemradio', { name, exact: true }))
        assert.equal(await page.getByRole('dialog').count(), 0)
        assert.equal(await page.locator('.choice-permission').innerText(), name)
      }
      await hit('一覧')
      await checkPlacement()
      await hit('プロジェクトを追加')
      await hit('フォルダ')
      await hit('参照')
      await page.waitForFunction(
        (path) =>
          Array.from(document.querySelectorAll('dialog input')).some(
            (field) => (field as HTMLInputElement).value === path,
          ),
        folder,
      )
      await hit('追加')
      await hit('Coordinator とチャット')
      await editor.fill('作業の予定')
      await hit('送信')
      await expectReply()
      await hit('一覧')
      await hit('作業を作成')
      await editor.fill('個別作業')
      await hit('送信')
      await expectReply()
      await hit('戻る')
      await overview.getByText('個別作業', { exact: true }).waitFor()
      await button('スヌーズ').waitFor()
      await button('片付ける').waitFor()
      assert.equal(await overview.getByText('作業の予定').count(), 0)
      await hit('見渡す')
      await hit('Assistant とチャット')
      assert.equal(await editor.inputValue(), '相談の下書き')
      assert.match((await page.locator('.choice-model').getAttribute('aria-label')) ?? '', /High Fast/)
      await hit('送信')
      await expectReply()
      const assistant = ws.list().find((t) => t.scope?.role === 'assistant')!
      assert.equal(assistant.phase, 'completed')
      const turn = ws.read(assistant.id).turns[0]!
      assert.equal(turn.options?.selection?.fast, true)
      assert.equal(turn.agent.model, 'gpt-fixture')
      assert.match(turn.reply!.text, /今週の計画/)
      assert.deepEqual(await page.locator('.prompt .att').allTextContents(), ['memo.md', 'report.pdf'])
      assert.equal(turn.options?.permission, 'ask')
      assert.ok(turn.reply?.text.includes(JSON.stringify(attachmentPath(root, turn.options!.files[1]!))))
      await editor.fill('未送信')
      await page.reload()
      await editor.waitFor()
      assert.equal(await editor.inputValue(), '未送信')
      await hit('相談履歴')
      const panel = page.getByRole('dialog')
      await panel.getByText('相談の下書き', { exact: true }).waitFor()
      assert.equal(await panel.getByText('作業の予定').count(), 0)
      assert.deepEqual(errors, [])
    },
  )
}
