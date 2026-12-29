import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { launchHeadless } from './headless.ts'
import type { Turn } from '../src/thread.ts'
import type { DelegationView } from '../src/delegation.ts'
import type { DelegationFixture } from './delegation-ui.fixture.tsx'

const desktop = resolve(import.meta.dirname, '..')
let output: string

before(async () => {
  output = await mkdtemp(join(desktop, '.delegation-ui-'))
  await Promise.all([
    build({
      entryPoints: [join(desktop, 'tests/delegation-ui.fixture.tsx')],
      outfile: join(output, 'fixture.js'),
      bundle: true,
      jsx: 'automatic',
      target: 'chrome140',
    }),
    build({
      entryPoints: [join(desktop, 'src/ui/app.css')],
      outfile: join(output, 'app.css'),
      bundle: true,
      target: 'chrome140',
    }),
    writeFile(
      join(output, 'index.html'),
      '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="fixture.js"></script></html>',
    ),
  ])
})

after(async () => {
  if (output) await rm(output, { recursive: true, force: true })
})

const detail = '  operation: write\n  target: /work/' + 'very-long-folder-'.repeat(24) + '/README.md\n'
const title = 'README.md の添付'.repeat(20)
const fresh: DelegationView = {
  revision: 1,
  requests: [
    {
      id: 'readme',
      origin: { threadId: 'origin', turnId: 11 },
      tasks: [
        { threadId: 'coordinator', title: 'HVC の相談', role: 'coordinator' },
        { threadId: 'work', title, role: 'work' },
      ],
      active: false,
      reports: [
        {
          id: 'readme-result',
          kind: 'completed',
          text: '**PNG と JPEG** を追記しました。 [資料](https://example.invalid/ref) ![添付の説明](https://example.invalid/image.png)',
          read: false,
          response: 'open',
        },
        {
          id: 'notes-result',
          kind: 'failed',
          text: '別の成果物を保存できませんでした。',
          read: false,
          response: 'open',
        },
      ],
    },
    {
      id: 'review',
      origin: { threadId: 'origin', turnId: 13 },
      tasks: [{ threadId: 'review', title: '添付の確認', role: 'review' }],
      active: true,
      reports: [
        { id: 'question', kind: 'question', text: 'JPEG の例を追加しますか？', read: true, response: 'open' },
        {
          id: 'work-approval',
          kind: 'approval',
          text: 'README.md の更新を待っています。',
          read: true,
          response: 'open',
          target: 'work',
        },
      ],
    },
  ],
  approvals: [
    { id: 'work-approval', threadId: 'work', turnId: 11, tool: 'write', detail },
    { id: 'review-approval', threadId: 'review', turnId: 11, tool: 'review-operation', detail: '別の操作' },
  ],
}

function turn(id: number, text: string, reply: string | null = '承知しました。'): Turn {
  return {
    id,
    agent: { harness: 'pi', model: null },
    prompt: { role: 'user', text },
    reply: reply === null ? null : { role: 'assistant', text: reply },
    phase: reply === null ? 'running' : 'completed',
    error: null,
  }
}

const fixture: DelegationFixture = {
  initial: fresh,
  threads: {
    origin: [
      turn(11, '添付方法を書いて'),
      turn(12, '別の相談', '別件の詳しい説明です。\n\n'.repeat(45) + title),
      turn(13, '成果物を確認して'),
    ],
    coordinator: [turn(11, '相談を受け付ける'), turn(12, '次の相談')],
    work: [turn(11, 'README.md を更新する', null), turn(12, '別の依頼')],
    review: [turn(11, '添付の記載を確認する', null)],
  },
  commands: [],
  opened: [],
  sent: [],
}

for (const phone of [false, true]) {
  test(
    (phone ? 'Touch' : 'Desktop') + ' anchors delegation and scopes approval to the action turn',
    async (t) => {
      const browser = await launchHeadless()
      t.after(() => browser.close())
      const page = await browser.newPage({
        viewport: { width: phone ? 320 : 960, height: phone ? 535 : 720 },
        locale: 'ja-JP',
        reducedMotion: 'reduce',
        hasTouch: phone,
        isMobile: phone,
      })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('request', (request) => {
        const url = request.url()
        if (!url.startsWith('file:')) errors.push(url)
      })
      await page.route('https://example.invalid/**', (route) => route.abort())
      page.setDefaultTimeout(4000)
      await page.addInitScript((state) => (window.delegationFixture = state), fixture)
      await page.goto(pathToFileURL(join(output, 'index.html')).href)

      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const commands = () => page.evaluate(() => window.delegationFixture.commands)
      const lastAction = async () => (await commands()).filter(({ kind }) => kind !== 'read').at(-1)
      const opened = () => page.evaluate(() => window.delegationFixture.opened.at(-1))
      const navigate = (id: string) => page.evaluate((id) => window.delegationFixture.navigate!(id), id)
      const replace = (view: DelegationView) =>
        page.evaluate((view) => window.delegationFixture.replace!(view), view)
      const fits = () => page.getByRole('log').evaluate((log) => log.scrollWidth === log.clientWidth)

      await page.getByText('この会話で回答してください。').waitFor()
      assert.deepEqual(await commands(), [])
      assert.equal(await button('許可する').count(), 0)
      assert.equal(await button('拒否する').count(), 0)
      assert.equal(await page.getByText('返答が届きました', { exact: true }).count(), 0)
      assert.equal(await button('片付ける').count(), 0)
      const log = page.getByRole('log')
      assert.equal(await log.getByRole('button', { name: /停止/ }).count(), 0)
      assert.equal(await log.getByText('回答を待っています').count(), 0)
      assert.ok(await fits())

      await page.getByRole('textbox', { name: 'メッセージ' }).fill('JPEG の例も追加してください')
      await button('送信').click()
      assert.deepEqual(await page.evaluate(() => window.delegationFixture.sent), [
        { threadId: 'origin', text: 'JPEG の例も追加してください' },
      ])
      assert.deepEqual(await commands(), [])

      await button('承認するスレッドを開く').click()
      await page.getByRole('heading', { name: '承認が必要な操作' }).waitFor()
      assert.deepEqual(await opened(), { id: 'work', turnId: 11 })
      const approval = page.locator('#turn-11').getByRole('region', { name: '承認が必要な操作' })
      assert.equal(await approval.locator('code').textContent(), 'write')
      assert.equal(await approval.locator('pre').textContent(), detail)
      assert.equal(await page.getByText('別の操作', { exact: true }).count(), 0)
      assert.equal(await page.locator('#turn-12').getByRole('button', { name: '許可する' }).count(), 0)
      assert.ok(await fits())
      if (phone) assert.ok((await button('許可する').boundingBox())!.height >= 44)
      await button('拒否する').click()
      assert.deepEqual(await commands(), [
        { kind: 'approve', id: 'work-approval', threadId: 'work', allow: false },
      ])

      const next = structuredClone(fresh)
      next.revision++
      next.approvals = next.approvals.filter(({ id }) => id !== 'work-approval')
      await replace(next)
      await button('許可する').waitFor({ state: 'detached' })
      await navigate('review')
      await button('許可する').click()
      assert.deepEqual(await lastAction(), {
        kind: 'approve',
        id: 'review-approval',
        threadId: 'review',
        allow: true,
      })

      await navigate('origin')
      await button('レビュー「添付の確認」を開く').waitFor()
      const result = page.getByRole('region', { name: /完了報告/ })
      const problem = page.getByRole('region', { name: /作業に失敗しました/ })
      assert.equal(
        await page
          .locator('#turn-12')
          .getByRole('button', { name: /README.md.*を開く/ })
          .count(),
        0,
      )
      assert.equal(
        await page
          .locator('#turn-11')
          .getByRole('region', { name: /完了報告/ })
          .count(),
        1,
      )
      assert.equal(await result.getByText('PNG と JPEG', { exact: true }).count(), 1)
      assert.equal(await result.getByRole('link').count(), 0)
      assert.equal(await result.getByRole('img').count(), 0)
      await result.getByRole('heading').scrollIntoViewIfNeeded()
      await page.waitForFunction(() =>
        window.delegationFixture.commands.some(({ kind, id }) => kind === 'read' && id === 'readme-result'),
      )
      const handle = result.getByRole('button', { name: '対応済みにする', exact: true })
      const defer = result.getByRole('button', { name: 'スヌーズ', exact: true })
      const body = await result.getByText('PNG と JPEG', { exact: true }).boundingBox()
      for (const action of [handle, defer]) {
        const bounds = await action.boundingBox()
        assert.ok(body && bounds && bounds.y + bounds.height <= body.y)
        assert.equal(await action.innerText(), '')
      }
      await handle.click()
      assert.deepEqual(await lastAction(), { kind: 'handled', id: 'readme-result' })
      const handled = next.requests[0]!.reports[0]!
      next.revision++
      handled.read = true
      handled.response = 'handled'
      await replace(next)
      await result.getByText('対応済み', { exact: true }).waitFor()
      await result.getByRole('button', { name: '対応済みを取り消す' }).click()
      assert.deepEqual(await lastAction(), { kind: 'reopen', id: 'readme-result' })

      await problem.getByRole('button', { name: 'スヌーズ', exact: true }).click()
      await button('15分後').click()
      const snooze = (await lastAction())!
      assert.ok(snooze.kind === 'later' && snooze.id === 'notes-result' && snooze.until! > Date.now())
      assert.equal(
        (await commands()).filter(({ kind, id }) => kind === 'read' && id === 'readme-result').length,
        1,
      )
      next.revision++
      Object.assign(next.requests[0]!.reports[1]!, { response: 'later', read: true, until: snooze.until })
      await replace(next)
      await problem.getByRole('button', { name: '今すぐ戻す', exact: true }).click()
      assert.deepEqual(await lastAction(), { kind: 'reopen', id: 'notes-result' })
      assert.equal(await result.getByText('対応済み', { exact: true }).count(), 1)

      await page
        .locator('#turn-11')
        .getByRole('button', { name: /作業「README.md.*を開く/ })
        .click()
      assert.equal((await opened())?.id, 'work')
      await page.getByText('別の依頼', { exact: true }).waitFor()
      assert.equal(await button('片付ける').count(), 0)
      assert.equal(await button('スヌーズ').count(), 0)
      assert.equal(await button('許可する').count(), 0)
      const awaiting = structuredClone(fresh)
      const source = { threadId: 'origin', turnId: 12, messageId: 'follow-up' }
      for (const request of awaiting.requests) request.pendingTarget = source
      await replace(awaiting)
      await navigate('origin')
      const undoFollowup = button('この追記を取り消す')
      await undoFollowup.waitFor()
      assert.equal(await undoFollowup.count(), 1)
      assert.equal(
        await page.locator('#turn-12').getByRole('button', { name: 'この追記を取り消す' }).count(),
        1,
      )
      await undoFollowup.click()
      assert.deepEqual(await lastAction(), { kind: 'withdraw-followup', threadId: 'origin', id: 'follow-up' })
      assert.deepEqual(errors, [])
    },
  )
}

for (const phone of [false, true])
  test(
    (phone ? 'Phone' : 'Desktop') +
      ' opens a newly delivered result at its original Turn without replacing another draft',
    async (t) => {
      const browser = await launchHeadless()
      t.after(() => browser.close())
      const page = await browser.newPage({
        hasTouch: phone,
        isMobile: phone,
        locale: 'ja-JP',
        viewport: { width: phone ? 390 : 960, height: phone ? 780 : 730 },
        reducedMotion: 'reduce',
      })
      page.setDefaultTimeout(4000)
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.addInitScript(() => {
        const original = 'HVC の README に、PNG と JPEG の添付方法を書いて'
        const summary = (id: string, firstPrompt: string, scope: import('../src/thread.ts').Scope) => ({
          id,
          firstPrompt,
          latestPrompt: firstPrompt,
          scope,
          phase: 'completed' as const,
          model: null,
          lastId: 1,
          preview: '',
        })
        const threads = [
          summary('origin', original, { role: 'assistant' }),
          summary('other', '別の相談', { role: 'assistant' }),
          summary('pj', 'HVC の相談', { role: 'coordinator', project: '/Projects/HVC' }),
        ]
        localStorage.setItem('thread-layout-v1', JSON.stringify({ tabs: [], overview: true, chat: 'other' }))
        let delivered = false
        const work = summary('author', '添付方法の追記', { role: 'task', project: '/Projects/HVC' })
        window.thread = {
          list: async () => (delivered ? [...threads, work] : threads),
          create: async () => work,
          search: async () => [],
          catalog: async () => ({ models: [] }),
          read: async (id) => ({
            id,
            turns: [
              {
                id: 1,
                prompt: {
                  role: 'user',
                  text: id === 'origin' ? original : id === 'author' ? '添付方法の追記' : '別の相談',
                },
                reply:
                  id === 'origin'
                    ? null
                    : {
                        role: 'assistant',
                        text: id === 'author' ? 'PNG と JPEG を確認しました。' : '別の回答',
                      },
                agent: { harness: 'pi', model: null },
                phase: 'completed',
                error: null,
              },
            ],
          }),
          stop: async () => ({ ok: true }),
          send: async () => ({ ok: true }),
          respond: async () => ({ ok: true }),
          delegations: async () => ({ revision: 0, requests: [], approvals: [] }),
          onTurn: () => () => {},
          onDelegations: (listener) => {
            const receive = () => {
              delivered = true
              listener({
                revision: 2,
                approvals: [],
                requests: [
                  {
                    id: 'readme',
                    active: false,
                    origin: { threadId: 'origin', turnId: 1 },
                    tasks: [
                      { threadId: 'pj', role: 'coordinator', title: 'HVC の相談' },
                      { threadId: 'author', role: 'work', title: '添付方法の追記' },
                    ],
                    reports: [
                      {
                        id: 'result',
                        kind: 'completed',
                        read: false,
                        response: 'open',
                        text: 'README に **PNG と JPEG** の添付方法を追記しました。両方の例を確認しました。実機での操作は未確認です。',
                      },
                    ],
                  },
                ],
              })
            }
            window.addEventListener('fixture-result', receive)
            return () => window.removeEventListener('fixture-result', receive)
          },
        }
        window.lifecycle = {
          onResume: () => () => {},
          onQuitRequest: () => () => {},
          respondToQuit: async () => {},
        }
      })
      await page.goto(pathToFileURL(join(desktop, 'dist/index.html')).href)
      const editor = page.getByRole('textbox', { name: 'メッセージ' })
      await editor.fill('別件の下書き')
      await page.evaluate(() => {
        window.dispatchEvent(new Event('fixture-result'))
      })
      const button = (name: string | RegExp) =>
        page.getByRole('button', { name, exact: typeof name === 'string' })
      await button('作業の報告').waitFor()
      assert.equal(await editor.inputValue(), '別件の下書き')
      assert.equal(await page.locator('.delegation-report').count(), 0)
      await button('作業の報告').click()
      await button(/^完了報告\s+README/).click()
      const result = page.locator('#turn-1 #report-result')
      await result.waitFor()
      assert.match(await result.innerText(), /PNG と JPEG/)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (process.env.HVC_UI_CAPTURE)
        await page.screenshot({
          path: join(process.env.HVC_UI_CAPTURE, 'result-' + (phone ? 'phone' : 'desktop') + '.png'),
        })
      await button('作業「添付方法の追記」を開く').click()
      await page.getByText('PNG と JPEG を確認しました。', { exact: true }).waitFor()
      assert.deepEqual(errors, [])
    },
  )

test('clarification looks like a normal reply and only interrupted work offers recovery', async (t) => {
  const browser = await launchHeadless()
  t.after(() => browser.close())
  const page = await browser.newPage({ locale: 'ja-JP', reducedMotion: 'reduce' })
  page.setDefaultTimeout(3500)
  const request = {
    id: 'internal',
    origin: { threadId: 'origin', turnId: 1 },
    active: true,
    tasks: [],
    reports: [],
  }
  const view: DelegationView = { revision: 1, requests: [request], approvals: [] }
  const state: DelegationFixture = {
    ...fixture,
    initial: view,
    threads: { origin: [turn(1, 'README を確認して', 'どのプロジェクトですか？')] },
  }
  await page.addInitScript((s) => (window.delegationFixture = s), state)
  await page.goto(pathToFileURL(join(output, 'index.html')).href)
  const log = page.getByRole('log')
  await log.getByText('どのプロジェクトですか？').waitFor()
  assert.deepEqual((await log.innerText()).split(/\n+/), ['README を確認して', 'どのプロジェクトですか？'])
  await page.getByText('返答が届きました').waitFor()

  const update = async (next: DelegationView['requests'][number]) => {
    view.revision++
    view.requests = [next]
    await page.evaluate((s) => window.delegationFixture.replace!(s), view)
  }
  await update({
    ...request,
    tasks: [{ threadId: 'work', role: 'work', title: 'README の確認', activity: 'running' }],
  })
  await log.getByRole('button', { name: '作業「README の確認」を開く' }).waitFor()
  assert.equal(await log.getByRole('button', { name: /停止|再開/ }).count(), 0)
  assert.doesNotMatch(await log.innerText(), /依頼/)

  await update({ ...request, paused: true })
  await log.getByRole('button', { name: '状況を確認して再開' }).click()
  await update({ ...request, stopping: true })
  await log.getByRole('button', { name: '停止状況を確認' }).click()
  assert.deepEqual(await page.evaluate(() => window.delegationFixture.commands), [
    { kind: 'resume', id: 'internal' },
    { kind: 'reconcile', id: 'internal' },
  ])
})

test('an earlier blank handoff and a deferred correction show status at the affected input with a working recovery action', async (t) => {
  const browser = await launchHeadless()
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 840, height: 720 },
    locale: 'ja-JP',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(3500)
  const state: DelegationFixture = {
    ...fixture,
    initial: {
      revision: 1,
      approvals: [],
      requests: [
        {
          id: 'request',
          origin: { threadId: 'origin', turnId: 1 },
          active: true,
          reports: [],
          tasks: [{ threadId: 'coordinator', title: 'サンプルの相談', role: 'coordinator' }],
          pendingInput: true,
          followups: [2],
          pendingTurns: [
            { threadId: 'origin', turnId: 3, state: 'unclassified' },
            { threadId: 'origin', turnId: 5, state: 'deferred' },
          ],
        },
      ],
    },
    threads: {
      origin: [
        turn(1, '動作を確認したい', 'どのプロジェクトですか？'),
        { ...turn(2, 'サンプルです', null), phase: 'completed' },
        {
          ...turn(3, 'この接続は必要ですか？', null),
          phase: 'failed',
          error: '返答形式を確認できませんでした。',
        },
        turn(4, 'この接続は必要ですか？', 'プロジェクト自体に必要とは確認できていません。'),
        { ...turn(5, '前提を直してください', null), phase: 'completed' },
      ],
    },
    commands: [],
    opened: [],
  }
  await page.addInitScript((s) => (window.delegationFixture = s), state)
  await page.goto(pathToFileURL(join(output, 'index.html')).href)
  await page.locator('#turn-2').getByText('元の発言に追記しました。').waitFor()
  await page.locator('#turn-3').getByRole('alert').waitFor()
  await page
    .locator('#turn-5')
    .getByText(/追記は保留/)
    .waitFor()
  assert.equal(await page.getByText('返答が届きました').count(), 0)
  assert.equal(await page.getByRole('button', { name: /再開/ }).count(), 1)
  if (process.env.HVC_UI_CAPTURE)
    await page.screenshot({ path: join(process.env.HVC_UI_CAPTURE, 'assistant-pending.png') })
  await page.locator('#turn-5').getByRole('button', { name: '未反映の発言を確認して再開' }).click()
  assert.deepEqual(await page.evaluate(() => window.delegationFixture.commands), [
    { kind: 'resume', id: 'request' },
  ])
})

test('live assistant text precedes the ticking work status and current command', async (t) => {
  const browser = await launchHeadless()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 600 } })
  page.setDefaultTimeout(3000)
  const start = new Date('2026-01-01T00:00:00Z')
  await page.clock.install({ time: start })
  await page.clock.pauseAt(new Date(start.getTime() + 1000))
  const active = turn(1, '設定を調べてください。', null)
  active.live = {
    startedAt: start.getTime() - 87_000,
    text: '対象のファイルを探します。\n\n続いて設定を確認します。',
    activity: 'rg -n 設定 Desktop/src',
  }
  const state = {
    ...fixture,
    initial: { revision: 1, approvals: [], requests: [] },
    threads: { origin: [active] },
  }
  await page.addInitScript((s) => (window.delegationFixture = s), state)
  await page.goto(pathToFileURL(join(output, 'index.html')).href)
  const timer = page.getByRole('timer')
  await page.getByText('作業中 1分 28秒', { exact: true }).waitFor()
  const progress = page.getByText('続いて設定を確認します。', { exact: true })
  const command = page.getByText(active.live.activity!, { exact: true })
  const top = async (element: typeof timer) => (await element.boundingBox())!.y
  assert.ok((await top(progress)) < (await top(timer)))
  assert.ok((await top(timer)) < (await top(command)))
  assert.equal(await timer.evaluate((e) => getComputedStyle(e).borderBottomStyle), 'solid')
  assert.equal(
    await page.locator('.work-activity .spinner').evaluate((e) => getComputedStyle(e).animationName),
    'spin',
  )
  await page.clock.fastForward(1000)
  assert.equal(await timer.innerText(), '作業中 1分 29秒')
  await page.evaluate(() => {
    const bridge = window.delegationFixture
    const [active] = bridge.threads.origin!
    bridge.threads.origin = [{ ...active!, live: undefined, phase: 'cancelled' }]
    bridge.replace!({ ...bridge.initial, revision: 2 })
  })
  await page.getByText('停止しました', { exact: true }).waitFor()
  assert.equal(await timer.count(), 0)
  assert.equal(await command.count(), 0)
})

test('a native question accepts option selections and a typed reply inside the active turn', async (t) => {
  const browser = await launchHeadless()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 650 } })
  const active = turn(7, '設定を選びたい', null)
  active.live = {
    startedAt: 0,
    question: {
      id: 'choose',
      questions: [
        {
          header: '対象',
          prompt: 'どのファイルですか？',
          multiSelect: true,
          options: [{ label: 'A' }, { label: 'B' }],
        },
        { header: '形式', prompt: '見せ方を教えてください。' },
      ],
    },
  }
  const state = {
    ...fixture,
    initial: { revision: 1, approvals: [], requests: [] },
    threads: { origin: [active] },
    answers: [],
  }
  await page.addInitScript((s) => (window.delegationFixture = s), state)
  await page.goto(pathToFileURL(join(output, 'index.html')).href)
  const form = page.getByRole('form', { name: '担当からの質問' })
  const send = form.getByRole('button', { name: '回答を送信' })
  assert.ok(await send.isDisabled())
  await form.getByRole('checkbox', { name: 'A', exact: true }).check()
  await form.getByRole('checkbox', { name: 'B', exact: true }).check()
  await form.getByRole('textbox', { name: '見せ方を教えてください。への回答' }).fill('表で')
  await send.click()
  assert.deepEqual(await page.evaluate(() => window.delegationFixture.answers), [
    { threadId: 'origin', turnId: 7, requestId: 'choose', values: [['A', 'B'], '表で'] },
  ])
  assert.deepEqual(await page.evaluate(() => window.delegationFixture.commands), [])
})

test('live and completed turns show native child messages, background work and context usage', async (t) => {
  const browser = await launchHeadless()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(2000)
  const completed = turn(1, '前の調査', '完了しました。')
  completed.telemetry = {
    subagents: [
      {
        nativeId: 'done-child',
        status: 'completed',
        title: '完了した調査',
        result: '問題ありませんでした。',
        messages: [{ role: 'assistant', id: 'm0', text: '過去ターンの詳細です。' }],
      },
    ],
    contextWindows: { codex: 1000 },
    usage: { usedTokens: 250, maxTokens: 1000 },
    compaction: { beforeTokens: 600, afterTokens: 200 },
    backgroundTasks: [],
  }
  const running = turn(2, '調査して', null)
  running.live = { startedAt: Date.now() }
  running.telemetry = {
    subagents: [
      {
        nativeId: 'child',
        status: 'running',
        title: '環境の調査',
        activity: 'Inspect files',
        messages: [{ role: 'assistant', id: 'm', text: '構成を確認しました。' }],
      },
    ],
    contextWindows: { codex: 1000 },
    usage: { usedTokens: 400, maxTokens: 1000 },
    compaction: { beforeTokens: 700, afterTokens: 300 },
    backgroundTasks: [{ id: 'bg', label: 'Test service', kind: 'command', startedAt: 1 }],
  }
  await page.addInitScript((state) => (window.delegationFixture = state), {
    ...fixture,
    initial: { requests: [], approvals: [], revision: 1 },
    threads: { origin: [completed, running] },
  })
  await page.goto(pathToFileURL(join(output, 'index.html')).href)
  await page.getByText('完了した調査', { exact: false }).first().click()
  await page.getByText('過去ターンの詳細です。').waitFor()
  await page.getByText(/250\s*\/\s*1,000/).waitFor()
  await page.getByText(/600\s*→\s*200/).waitFor()
  await page.getByText('環境の調査', { exact: false }).first().click()
  await page.getByText('構成を確認しました。').waitFor()
  await page.getByText('Inspect files').waitFor()
  await page.getByText('Test service', { exact: false }).waitFor()
  await page.getByText(/400\s*\/\s*1,000/).waitFor()
  await page.getByText(/700\s*→\s*300/).waitFor()
})
