import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import type { RegisterProject, RegisterResult } from '../src/project-registration.ts'
import { summarize, type ThreadBridge, type ThreadSummary } from '../src/thread.ts'

const registered = '/fixture/ghq/github.com/example/registered'
const repo = '/fixture/ghq/github.com/example/river-tool'
const alternate = '/fixture/ghq/forge.example/group/team/river-tool'
const canonicalRepo = '/fixture/canonical/river-tool'
const local = '/fixture/private/personal/Notes'
const shared = '/fixture/private/shared/Notes'
const browsed = '/fixture/private/browsed'
const clone = 'https://github.com/example/clone.git'

function projectSummary(project: string, name = project.split('/').at(-1)!) {
  return {
    ...summarize(project, '', null),
    scope: { role: 'coordinator', project } as const,
    projectDisplay: { name, icon: 'book' as const },
  }
}

for (const phone of [false, true]) {
  test('registers projects on ' + (phone ? 'phone' : 'desktop'), async (t) => {
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const width = phone ? 390 : 960
    const page = await browser.newPage({
      hasTouch: phone,
      isMobile: phone,
      viewport: { width, height: 730 },
      reducedMotion: 'reduce',
      locale: 'ja-JP',
    })
    page.setDefaultTimeout(2500)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', async (route) => {
      if (route.request().url().startsWith('file:')) await route.continue()
      else {
        errors.push(route.request().url())
        await route.abort()
      }
    })
    const calls: RegisterProject[] = []
    const items: ThreadSummary[] = [projectSummary(local), projectSummary(shared), projectSummary(registered)]
    let finishClone: ((result: RegisterResult) => void) | undefined
    let catalogCount = 0
    let browseCount = 0
    let historyCount = 0
    await page.exposeFunction('fixtureList', () => items)
    await page.exposeFunction('fixtureBrowse', () => {
      browseCount++
      return browsed
    })
    await page.exposeFunction('fixtureCatalog', () => {
      catalogCount++
      return {
        root: '/fixture/ghq',
        repositories: [registered, repo, alternate].map((path) => {
          const relativePath = path.slice('/fixture/ghq/'.length)
          return {
            path,
            relativePath,
            name: relativePath.split('/').at(-1),
            location: relativePath.slice(0, relativePath.lastIndexOf('/')),
            registered: path === registered,
          }
        }),
      }
    })
    await page.exposeFunction('fixtureHistory', () => {
      historyCount++
      throw new Error('project registration must never load Pi history')
    })
    await page.exposeFunction('fixtureAdd', async (request: RegisterProject): Promise<RegisterResult> => {
      calls.push(request)
      assert.ok('input' in request)
      if (request.source === 'url')
        return new Promise((resolve) => {
          finishClone = resolve
        })
      const project = request.input === repo ? canonicalRepo : request.input
      const existing = items.find((item) => item.id === project)
      if (!existing) items.push(projectSummary(project, request.name))
      return { ok: true, project, items }
    })
    await page.exposeFunction('fixtureCancel', () => {
      finishClone?.({ ok: false, error: '取得を中止しました。', cancelled: true })
      finishClone = undefined
    })
    await page.addInitScript(() => {
      type Projects = NonNullable<ThreadBridge['projects']>
      const source = window as unknown as {
        fixtureList: ThreadBridge['list']
        fixtureBrowse: Projects['browse']
        fixtureCatalog: Projects['catalog']
        fixtureHistory: () => never
        fixtureAdd: Projects['add']
        fixtureCancel: Projects['cancel']
      }
      const projects = {
        browse: source.fixtureBrowse,
        catalog: source.fixtureCatalog,
        history: source.fixtureHistory,
        add: source.fixtureAdd,
        cancel: source.fixtureCancel,
        droppedPath: (file: File) => '/fixture/private/drop/' + file.name,
      }
      window.thread = {
        list: source.fixtureList,
        projects,
        read: async (id) => ({ id, turns: [] }),
        create: async () => {
          throw new Error('unexpected create')
        },
        search: async () => [],
        stop: async () => {
          throw new Error('unexpected stop')
        },
        send: async () => {
          throw new Error('unexpected send')
        },
        onTurn: () => () => {},
      }
      window.lifecycle = {
        onPhoneMode: (listener) => {
          listener(matchMedia('(pointer: coarse)').matches)
          return () => {}
        },
        onResume: () => () => {},
        onQuitRequest: () => () => {},
        respondToQuit: async () => {},
      }
    })
    await page.goto(new URL('../dist/index.html', import.meta.url).href)

    const header = page.locator(phone ? '.phone-heading' : '.workspace-bar')
    const headerAdd = header.getByRole('button', { name: 'プロジェクトを追加', exact: true })
    const dialog = page.getByRole('dialog', { name: 'プロジェクトを追加' })
    const button = (name: string) => dialog.getByRole('button', { name, exact: true })
    const search = dialog.getByRole('searchbox', { name: /リポジトリを検索/ })
    const folder = dialog.getByRole('textbox', { name: '作業フォルダ' })
    const open = async () => {
      await headerAdd.click()
      await dialog.waitFor()
      assert.equal(await button('ghq').getAttribute('aria-pressed'), 'true')
    }
    const dismiss = async () => {
      await button('キャンセル').click()
      await dialog.waitFor({ state: 'hidden' })
    }
    const screenshot = async (stage: string) => {
      if (process.env.HVC_PROJECT_SCREENSHOTS)
        await page.screenshot({
          path: fileURLToPath(
            new URL(`../../.build/project-${phone ? 'phone' : 'desktop'}-${stage}.png`, import.meta.url),
          ),
        })
    }
    const assertNoPath = async (selector: string) => {
      const surface = page.locator(selector)
      const copy = await surface.evaluateAll((elements) =>
        elements.map((element) => element.outerHTML).join(' '),
      )
      assert.doesNotMatch(copy, /\/fixture\//)
      assert.equal(await surface.locator('.project-icon').count(), 0)
    }

    const projectControl = header.locator(phone ? 'button[aria-label="プロジェクト"]' : '.projects')
    await projectControl.waitFor()
    const plusBounds = (await headerAdd.boundingBox())!
    const projectBounds = (await projectControl.boundingBox())!
    const searchBounds = (await header.getByRole('button', { name: 'ウィンドウで探す' }).boundingBox())!
    assert.ok(plusBounds.x >= projectBounds.x + projectBounds.width - 1)
    assert.ok(plusBounds.x - projectBounds.x - projectBounds.width <= 12)
    assert.ok(searchBounds.x >= plusBounds.x + plusBounds.width - 1)
    assert.equal(await headerAdd.textContent(), '')
    assert.equal(await headerAdd.locator('svg').count(), 1)
    assert.ok(plusBounds.width >= (phone ? 44 : 24) && plusBounds.height >= (phone ? 44 : 24))
    if (!phone) assert.ok(searchBounds.x - (plusBounds.x + plusBounds.width) > 80)
    const picker = page.getByRole('dialog', { name: 'プロジェクト', exact: true })
    if (phone) {
      await projectControl.click()
      await picker.waitFor()
      assert.equal(await picker.getByRole('button', { name: 'Notes', exact: true }).count(), 2)
      await picker.getByText('personal', { exact: true }).waitFor()
      await picker.getByText('shared', { exact: true }).waitFor()
      await assertNoPath('.popover')
      await picker.getByRole('button', { name: 'Notes', exact: true }).first().click()
      await picker.waitFor({ state: 'hidden' })
    } else {
      assert.equal(await projectControl.getByRole('button', { name: 'Notes', exact: true }).count(), 2)
      await projectControl.getByText('personal', { exact: true }).waitFor()
      await projectControl.getByText('shared', { exact: true }).waitFor()
    }
    await assertNoPath(phone ? '.phone-heading' : '.project-row')
    await screenshot('tabs')
    await header.getByRole('button', { name: 'ウィンドウで探す' }).click()
    await page.getByRole('main', { name: 'ウィンドウ' }).waitFor()
    await page.locator('.window-cells .search-project').first().waitFor()
    await assertNoPath('.window-cells')
    await header.getByRole('button', { name: '戻る', exact: true }).click()

    await open()
    await dialog.getByRole('button', { name: 'registered', exact: true }).waitFor()
    assert.equal(catalogCount, 1)
    assert.equal(browseCount, 0)
    assert.equal(calls.length, 0)
    assert.deepEqual(
      await dialog.getByRole('group', { name: '追加元' }).getByRole('button').allTextContents(),
      ['ghq', 'フォルダ'],
    )
    assert.equal(await dialog.getByRole('searchbox').count(), 1)
    assert.equal(await dialog.getByRole('radio').count(), 0)
    assert.equal(await dialog.locator('.project-sources svg').count(), 0)
    await assertNoPath('.project-dialog')
    await screenshot('ghq')
    await dismiss()
    assert.equal(await headerAdd.evaluate((el) => document.activeElement === el), true)

    await open()
    await button('フォルダ').click()
    await button('参照').click()
    await page.waitForFunction(
      (path) => document.querySelector<HTMLInputElement>('.project-folder-field input')?.value === path,
      browsed,
    )
    assert.equal(await folder.inputValue(), browsed)
    await dialog.getByRole('textbox', { name: '名前' }).fill('調査ノート')
    await button('追加').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls[0], { source: 'folder', input: browsed, name: '調査ノート' })
    await page.getByText('調査ノート', { exact: true }).first().waitFor()
    await page.getByRole('button', { name: 'Coordinator とチャット' }).click()
    const draft = page.getByRole('textbox', { name: 'メッセージ' })
    await draft.fill('保存された相談の下書き')

    await open()
    await page.setViewportSize({ width: 320, height: 390 })
    const dialogBounds = await dialog.boundingBox()
    assert.ok(dialogBounds && dialogBounds.width <= 320 && dialogBounds.height <= 390)
    await screenshot('narrow')
    await page.setViewportSize({ width, height: 730 })
    await dismiss()
    assert.equal(await draft.inputValue(), '保存された相談の下書き')

    await open()
    await search.fill('rvt')
    await button('river-tool（example · github.com）').click()
    assert.equal(
      await dialog.getByRole('button', { name: 'river-tool（team · forge.example）', exact: true }).count(),
      1,
    )
    await assertNoPath('.project-dialog')
    await button('追加').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls.at(-1), { source: 'ghq', input: repo })
    if (!phone) {
      const current = header.locator('.project[data-current=true]')
      await current.getByRole('button', { name: 'river-tool', exact: true }).waitFor()
    } else {
      await header.getByText('river-tool', { exact: true }).waitFor()
    }

    await open()
    await search.fill('git@GITHUB.COM:example/registered.git')
    await button('開く').waitFor()
    assert.equal(await dialog.getByRole('textbox', { name: '名前' }).isDisabled(), true)
    await button('開く').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls.at(-1), { source: 'ghq', input: registered })

    await open()
    await search.fill('registered')
    await button('registered').click()
    await button('開く').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls.at(-1), { source: 'ghq', input: registered })

    await open()
    const beforeClone = calls.length
    await search.fill('https://user:secret@github.com/example/clone.git')
    await dialog.getByText('パスワードを含まないGit URLを使ってください。').waitFor()
    assert.equal(await button('追加').isDisabled(), true)
    await search.fill(clone)
    const confirmClone = button('取得して追加')
    await confirmClone.waitFor()
    assert.equal(await dialog.getByRole('searchbox').count(), 1)
    const name = dialog.getByRole('textbox', { name: '名前' })
    await name.dispatchEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    assert.equal(await confirmClone.evaluate((el) => document.activeElement === el), true)
    assert.equal(calls.length, beforeClone)
    await screenshot('clone-confirm')
    await dismiss()
    assert.equal(calls.length, beforeClone)

    await open()
    await search.fill(clone)
    await button('取得して追加').click()
    await dialog.getByText('リポジトリを取得しています…').waitFor()
    assert.deepEqual(calls.at(-1), { source: 'url', input: clone })
    await button('取得を中止').click()
    await dialog.getByText('取得を中止しました。').waitFor()
    await button('フォルダ').click()
    await folder.fill('relative')
    assert.equal(await button('追加').isDisabled(), true)
    await folder.fill('~/typed-project')
    await button('追加').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls.at(-1), { source: 'folder', input: '~/typed-project' })

    await header.evaluate((el) => {
      const drop = new DataTransfer()
      drop.items.add(new File([], 'third'))
      drop.items.add(new File([], 'first'))
      const target = el.querySelector('.project-row') ?? el
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: drop }))
    })
    await dialog.waitFor()
    assert.equal(await button('フォルダ').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(
      await dialog.getByRole('list', { name: '追加するフォルダ' }).getByRole('listitem').allTextContents(),
      ['third', 'first'],
    )
    await assertNoPath('.project-dialog')
    await button('追加').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(calls.slice(-2), [
      { source: 'folder', input: '/fixture/private/drop/third' },
      { source: 'folder', input: '/fixture/private/drop/first' },
    ])

    await page.setViewportSize({ width: 320, height: 500 })
    assert.equal(
      await headerAdd.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      }),
      true,
    )
    if (!phone) assert.equal(await projectControl.evaluate((el) => el.scrollWidth > el.clientWidth), true)
    await open()
    await dismiss()
    assert.equal(historyCount, 0)
    assert.deepEqual(errors, [])
  })
}
