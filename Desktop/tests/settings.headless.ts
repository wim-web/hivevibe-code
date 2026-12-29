import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Locator } from 'playwright-core'
import { launchHeadless } from './headless.ts'
import {
  applyRoleSettingsChange,
  defaultRoleSettings,
  validRoleSettingsChange,
} from '../src/role-settings.ts'
import type { ProjectChange, RegisterProject, RegisterResult } from '../src/project-registration.ts'
import {
  providerCatalog,
  type ProviderChange,
  type ProviderResult,
  type Providers,
} from '../src/providers.ts'
import { summarize, type ThreadBridge, type ThreadSummary } from '../src/thread.ts'

const first = '/projects/team/Shared'
const second = '/projects/personal/Shared'
const third = '/projects/registered/Notes'
const relocated = '/projects/relocated/Notes'
const longName = '作業スレッド用の長いプロジェクト名'.repeat(6)
function connection(
  id: string,
  kind: Providers['entries'][number]['kind'],
  name: string,
  model: string,
  enabled = true,
): Providers['entries'][number] {
  return {
    id,
    kind,
    name,
    enabled,
    status: enabled ? 'ready' : 'disabled',
    auth: kind === 'pi' || kind === 'local' ? kind : 'cli',
    preferences: id.includes('--') ? { label: name } : {},
    models: [
      {
        provider: id,
        id: model.toLowerCase().replaceAll(' ', '-'),
        name: model,
        effort: 'off',
        levels: ['off'],
        fast: false,
        supportsFast: false,
      },
    ],
  }
}
const fixtureProviders: Providers = {
  entries: [
    {
      id: 'codex',
      kind: 'codex',
      name: 'Codex',
      account: 'テスト用 Codex',
      auth: 'cli',
      enabled: true,
      status: 'ready',
      preferences: {},
      models: [
        {
          provider: 'codex',
          id: 'fixture-alpha',
          name: 'Alpha',
          effort: 'medium',
          levels: ['low', 'medium', 'high'],
          fast: false,
          supportsFast: true,
        },
      ],
    },
    connection('claude', 'claude', 'Claude', 'Claude Sonnet 4.6'),
    connection('claude--work', 'claude', '仕事', 'Claude Opus 5.5'),
    connection('copilot', 'copilot', 'GitHub Copilot', 'Auto'),
    {
      id: 'opencode',
      kind: 'opencode',
      name: 'OpenCode',
      auth: 'cli',
      enabled: true,
      status: 'ready',
      preferences: {},
      models: [
        {
          provider: 'opencode',
          id: 'fixture-beta',
          name: 'Beta',
          effort: 'off',
          levels: ['off'],
          fast: false,
          supportsFast: false,
          options: [
            {
              id: 'variant',
              label: 'Reasoning',
              type: 'select',
              currentValue: 'default',
              choices: [
                { id: 'default', label: 'Default' },
                { id: 'deep', label: 'Deep' },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'openai-codex',
      kind: 'pi',
      name: 'ChatGPT',
      auth: 'pi',
      enabled: true,
      status: 'ready',
      preferences: {},
      models: [
        {
          provider: 'openai-codex',
          id: 'fixture-pi',
          name: 'GPT-6.2-sol',
          effort: 'medium',
          levels: ['low', 'medium', 'high'],
          fast: false,
          supportsFast: false,
        },
      ],
    },
    connection('github-copilot', 'pi', 'GitHub Copilot', 'Auto'),
    connection('local', 'local', 'ローカル（OpenAI 互換）', 'Local', false),
  ],
  addable: [],
}

for (const phone of [false, true]) {
  test('production role settings and task controls on ' + (phone ? 'phone' : 'desktop'), async (t) => {
    const browser = await launchHeadless()
    t.after(() => browser.close())
    const page = await browser.newPage({
      hasTouch: phone,
      isMobile: phone,
      viewport: { width: phone ? 390 : 960, height: 730 },
      locale: 'ja-JP',
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(4500)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      if (route.request().url().startsWith('file:')) return route.continue()
      errors.push(route.request().url())
      return route.abort()
    })

    let settings = defaultRoleSettings()
    let registration = 0
    let initialInventory = true
    const changes: ProjectChange[] = []
    const summaries: ThreadSummary[] = [
      { ...summarize('task', '記録を更新する', null), scope: { role: 'task', project: first } as const },
      { ...summarize('p1', '', null), scope: { role: 'coordinator', project: first } as const },
      { ...summarize('p2', '', null), scope: { role: 'coordinator', project: second } as const },
    ]
    const sends: Parameters<ThreadBridge['send']>[] = []
    const methods = {
      list: async () => summaries,
      read: async (id) => ({ id, turns: [] }),
      create: async () => {
        throw new Error('unexpected create')
      },
      search: async () => [],
      stop: async () => ({ ok: true }),
      async roleSettings() {
        return settings
      },
      async updateRoleSettings(change) {
        assert.equal(validRoleSettingsChange(change), true)
        settings = applyRoleSettingsChange(settings, change)
        return settings
      },
      async addProject(request: RegisterProject): Promise<RegisterResult> {
        if (request.source === 'ghq') {
          assert.equal(request.input, relocated)
          return { ok: true, project: third, items: summaries }
        }
        assert.deepEqual(request, { source: 'folder', input: third })
        registration++
        const summary = {
          ...summarize('p3', '', null),
          scope: { role: 'coordinator', project: third } as const,
        }
        summaries.push(summary)
        return { ok: true, project: third, items: [summary] }
      },
      async setThreadModel(id, selection) {
        const summary = summaries.find((item) => item.id === id)!
        assert.equal(summary.scope?.role, 'task')
        Object.assign(summary, { modelOverride: selection ?? undefined })
        return { ok: true }
      },
      async listProviders(): Promise<Providers> {
        if (initialInventory) {
          initialInventory = false
          const initial = structuredClone(fixtureProviders)
          const pending = initial.entries.find((entry) => entry.id === 'claude')!
          pending.status = 'checking'
          pending.models = []
          return initial
        }
        return fixtureProviders
      },
      async updateProvider(change: ProviderChange): Promise<ProviderResult> {
        if (
          change.kind !== 'edit' ||
          !['openai-codex', 'github-copilot'].includes(change.id) ||
          typeof change.patch.enabled !== 'boolean'
        )
          throw new Error('unexpected provider update')
        const entry = fixtureProviders.entries.find((e) => e.id === change.id)!
        entry.enabled = change.patch.enabled
        entry.status = entry.enabled ? 'ready' : 'disabled'
        return { ok: true, list: fixtureProviders }
      },
      async manageProject(change: ProjectChange): Promise<RegisterResult> {
        changes.push(change)
        const matches = (summary: ThreadSummary) =>
          summary.scope?.role !== 'assistant' && summary.scope?.project === change.project
        if (change.kind === 'update') {
          for (const item of summaries.filter(matches))
            item.projectDisplay = { name: change.name, icon: 'folder', folder: change.folder }
        } else {
          for (let index = summaries.length - 1; index >= 0; index--) {
            if (matches(summaries[index]!)) summaries.splice(index, 1)
          }
        }
        return { ok: true, project: change.project, items: summaries }
      },
      async catalog() {
        return providerCatalog(fixtureProviders)
      },
      async send(...args) {
        sends.push(args)
        return { ok: true }
      },
    } satisfies Omit<ThreadBridge, 'onTurn'> & {
      addProject: (request: RegisterProject) => Promise<RegisterResult>
      manageProject: (change: ProjectChange) => Promise<RegisterResult>
      listProviders: () => Promise<Providers>
      updateProvider: (change: ProviderChange) => Promise<ProviderResult>
    }
    for (const [name, method] of Object.entries(methods)) await page.exposeFunction(name, method)
    await page.addInitScript((names) => {
      const source = window as unknown as Record<string, unknown>
      window.thread = Object.assign(Object.fromEntries(names.map((name) => [name, source[name]])), {
        onTurn: () => () => {},
        projects: {
          browse: async () => null,
          catalog: async () => undefined,
          add: source.addProject,
          manage: source.manageProject,
          cancel: async () => {},
          droppedPath: () => '',
        },
        providers: { list: source.listProviders, update: source.updateProvider },
      }) as unknown as ThreadBridge
      window.lifecycle = {
        onResume: () => () => {},
        onQuitRequest: () => () => {},
        respondToQuit: async () => {},
      }
    }, Object.keys(methods))
    await page.goto(new URL('../dist/index.html', import.meta.url).href)

    const button = (name: string | RegExp) =>
      page.getByRole('button', { name, exact: typeof name === 'string' })
    const activate = (locator: Locator) => (phone ? locator.tap() : locator.click())
    const press = (name: string | RegExp) => activate(button(name))
    const capture = async (section: string) => {
      if (process.env.HVC_UI_CAPTURE)
        await page.screenshot({
          path:
            process.env.HVC_UI_CAPTURE +
            '/settings-' +
            (phone ? 'phone' : 'desktop') +
            '-' +
            section +
            '.png',
        })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    }
    const option = (name: string) => page.getByRole('menuitemradio', { name, exact: true })
    const selectPermission = (role: string) => press(new RegExp('^' + role + ' の権限'))
    const choosePermission = async (role: string, permission: string) => {
      await selectPermission(role)
      assert.equal(await option('会話のみ').count(), 0)
      await activate(option(permission))
    }
    const applied = (name: string) => page.getByText('適用される権限：' + name, { exact: true })
    const applyModel = async (label: string | RegExp, model: string, fast = false) => {
      await press(label)
      const search = page.getByRole('combobox', { name: 'モデルを検索' })
      await search.fill(model)
      await activate(page.getByRole('option', { name: model, exact: true }))
      if (model === 'Beta') {
        await press(/^Reasoning\s/)
        await activate(option('Deep'))
      }
      if (fast) {
        await activate(page.getByRole('radio', { name: 'High' }))
        await activate(page.getByRole('radio', { name: 'Fast' }))
      }
      await press('適用')
      await search.waitFor({ state: 'hidden' })
    }
    const chooseProject = async (filter: string, name: string) => {
      await press(/^設定の対象/)
      const field = page.getByRole('searchbox', { name: 'プロジェクトを検索' })
      await field.fill(filter)
      assert.equal(await option(name).count(), 1)
      await activate(option(name))
    }

    await press('設定を開く')
    await capture('assistant')
    await press('接続先を管理')
    assert.equal(await button('接続先とモデル').getAttribute('aria-current'), 'page')
    await page.getByRole('region', { name: '接続先とモデル' }).waitFor()
    await page.locator('[data-provider-group="pi"] [data-provider-id="openai-codex"]').waitFor()
    await page.locator('[data-provider-id="claude"] [data-status="ready"]').waitFor()
    assert.equal(await page.locator('[data-provider-id="codex"] .provider-status').innerText(), '設定済み')
    assert.equal(await page.locator('[data-provider-group="agents"] [data-provider-id="codex"]').count(), 1)
    await capture('providers')
    const groupNames = await page.locator('[data-provider-group] h3').allTextContents()
    assert.deepEqual(groupNames, ['エージェント', 'Pi'])
    for (const [id, label, viewBox] of [
      ['copilot', 'GitHub Copilot', '0 0 16 16'],
      ['opencode', 'OpenCode', '0 0 32 40'],
      ['github-copilot', 'GitHub Copilot', '0 0 16 16'],
      ['openai-codex', 'ChatGPT', '100 100 411 411'],
    ] as const) {
      const row = page.locator('[data-provider-id="' + id + '"]')
      assert.equal(await row.locator('strong').innerText(), label)
      assert.equal(await row.locator('.provider-mark svg').getAttribute('viewBox'), viewBox)
    }
    const enableGithub = page
      .locator('[data-provider-group="pi"]')
      .getByRole('switch', { name: 'GitHub Copilot を有効にする' })
    const enablePi = page.getByRole('switch', { name: 'ChatGPT を有効にする' })
    await activate(enableGithub)
    await activate(enablePi)
    await page.locator('[data-provider-id="openai-codex"] [data-status="disabled"]').waitFor()
    await press('Assistant')
    await press('Assistant のモデルを選択')
    assert.equal(await page.locator('.model-rail .provider-rule').count(), 0)
    await page.keyboard.press('Escape')
    await press('接続先を管理')
    await activate(enablePi)
    await activate(enableGithub)
    await page.locator('[data-provider-id="openai-codex"] [data-status="ready"]').waitFor()
    await press('Assistant')
    await press('Assistant のモデルを選択')
    await page.locator('.model-rail .provider-rule').waitFor()
    const rail = page.locator('.model-rail')
    assert.deepEqual(
      await rail.locator('button').evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label'))),
      [
        'お気に入り',
        'Codex',
        'Claude',
        'GitHub Copilot',
        'OpenCode',
        'ChatGPT（Pi）',
        'GitHub Copilot（Pi）',
      ],
    )
    await activate(rail.getByRole('button', { name: 'Claude', exact: true }))
    await press('アカウント　Claude')
    await capture('accounts')
    await activate(option('仕事'))
    await page.getByRole('option', { name: 'Claude Opus 5.5' }).waitFor()
    if (phone) assert.match(await rail.innerText(), /ChatGPT（Pi）/)
    const searchModels = page.getByRole('combobox', { name: 'モデルを検索' })
    await searchModels.fill('Auto')
    assert.deepEqual(await page.locator('.model-choice small').allTextContents(), [
      'GitHub Copilot',
      'GitHub Copilot（Pi）',
    ])
    await capture('same-model')
    await searchModels.fill('')
    for (const [name, provider] of [
      ['GitHub Copilot（Pi）', 'github-copilot'],
      ['GitHub Copilot', 'copilot'],
    ] as const) {
      await activate(rail.getByRole('button', { name, exact: true }))
      const auto = page.getByRole('option', { name: 'Auto', exact: true })
      assert.equal(await auto.getAttribute('aria-description'), name)
      await activate(auto)
      assert.equal(await auto.getAttribute('aria-selected'), 'true')
      if (provider === 'github-copilot') await capture('picker')
      await press('適用')
      assert.equal(settings.assistant.selection?.provider, provider)
      assert.equal(settings.assistant.selection?.id, 'auto')
      if (provider === 'github-copilot') await press('Assistant のモデルを選択')
    }
    await applyModel('Assistant のモデルを選択', 'Alpha', true)
    await choosePermission('Assistant', '編集を自動承認')
    await page.getByRole('textbox', { name: 'Assistant への指示' }).fill('Assistant 専用の指示')
    await press('Assistant への指示を保存')
    assert.equal(settings.assistant.instructions, 'Assistant 専用の指示')
    assert.equal(settings.assistant.selection?.fast, true)
    assert.equal(settings.assistant.permission, 'edit')
    const personal = page.getByRole('textbox', { name: 'Assistant への指示' })
    await personal.fill('保存前の個人用の指示')

    await press('プロジェクト')
    await capture('coordinator')
    assert.ok((await button(/^設定の対象/).boundingBox())!.width < 220)
    await applyModel('Coordinator のモデルを選択', 'Beta')
    await selectPermission('Coordinator')
    assert.equal(await option('自動レビュー').count(), 0)
    await activate(option('要承認'))
    const instructions = page.getByRole('textbox', { name: 'Coordinator への指示' })
    await instructions.fill('Coordinator 専用の指示')
    await press('Coordinator への指示を保存')
    await press('権限')
    await choosePermission('Codex · テスト用 Codex', '自動レビュー')
    await choosePermission('OpenCode', '編集を自動承認')
    await press('権限の違い')
    const guide = page.getByRole('dialog', { name: '権限の違い' })
    await guide.getByText('自動レビュー', { exact: true }).waitFor()
    assert.equal(await guide.getByText('会話のみ', { exact: true }).count(), 0)
    await activate(guide.getByRole('button', { name: '閉じる', exact: true }))
    await press('Coordinator')
    await choosePermission('Coordinator', '接続先の設定を使う')
    await applied('編集を自動承認').waitFor()
    await press('作業スレッド')
    await choosePermission('作業スレッド', 'フルアクセス')
    await chooseProject('ＰＥＲＳＯＮＡＬ', 'Shared · personal')
    await press('Assistant')
    assert.equal(await personal.inputValue(), '保存前の個人用の指示')
    await press('プロジェクト')
    await button('設定の対象　Shared · personal').waitFor()
    assert.equal(await page.getByText(second, { exact: true }).count(), 0)
    assert.equal(await button('作業スレッド').getAttribute('aria-pressed'), 'true')
    assert.equal(await instructions.count(), 0)

    const folder = page.getByRole('textbox', { name: '作業フォルダ' })
    assert.equal(await folder.getAttribute('placeholder'), '~/.hvc')
    if (phone) assert.equal(await folder.evaluate((input) => getComputedStyle(input).fontSize), '16px')
    await folder.fill('relative/folder')
    assert.equal(await button('作業フォルダを保存').isEnabled(), false)
    await folder.fill('~/.hvc/jobs')
    await press('作業フォルダを保存')
    assert.equal(settings.projects[second]?.task?.workFolder, '~/.hvc/jobs')
    await choosePermission('作業スレッド', '接続先の設定を使う')
    await applied('自動レビュー').waitFor()
    await press('権限')
    await capture('permissions')
    await choosePermission('Codex · テスト用 Codex', '要承認')
    assert.equal(settings.projects[second]?.providerPermissions?.codex, 'ask')
    await press('作業スレッド')
    await applied('要承認').waitFor()
    await press('権限')
    await choosePermission('Codex · テスト用 Codex', 'デフォルトを使用')
    await press('作業スレッド')
    await applied('自動レビュー').waitFor()
    await choosePermission('作業スレッド', 'デフォルトを使用')
    await applied('フルアクセス').waitFor()
    assert.equal(settings.projects[second]?.task?.permission, undefined)

    await press('Coordinator')
    assert.equal(await instructions.inputValue(), 'Coordinator 専用の指示')
    await instructions.fill('')
    await press('Coordinator への指示を保存')
    assert.equal(settings.projects[second]?.coordinator?.instructions, '')
    await press('指示をデフォルトに戻す')
    assert.equal(await instructions.inputValue(), 'Coordinator 専用の指示')
    assert.equal(settings.projects[second]?.coordinator, undefined)
    await press('作業スレッド')
    await chooseProject('team', 'Shared · team')
    await button('設定の対象　Shared · team').waitFor()
    assert.equal(await page.getByText(first, { exact: true }).count(), 0)
    assert.equal(await folder.inputValue(), '')
    await applyModel('作業スレッド のモデルを選択', 'Beta')
    assert.equal(settings.projects[first]?.task?.selection?.id, 'fixture-beta')
    assert.deepEqual(settings.projects[first]?.task?.selection?.modelOptions, { variant: 'deep' })
    if (process.env.HVC_SETTINGS_SCREENSHOTS)
      await page.screenshot({
        path: fileURLToPath(
          new URL('../../.build/settings-' + (phone ? 'phone' : 'desktop') + '.png', import.meta.url),
        ),
      })

    await folder.fill('~/.hvc/unsaved')
    await press('プロジェクトを追加')
    assert.equal(registration, 0)
    const addDialog = page.getByRole('dialog', { name: 'プロジェクトを追加' })
    assert.equal(await addDialog.getByText('Pi 履歴').count(), 0)
    assert.equal(await addDialog.getByText('アイコン', { exact: true }).count(), 0)
    await activate(addDialog.getByRole('button', { name: 'フォルダ', exact: true }))
    await addDialog.getByRole('textbox', { name: '作業フォルダ' }).fill(third)
    await activate(addDialog.getByRole('button', { name: '追加', exact: true }))
    await button('設定の対象　Notes').waitFor()
    assert.equal(registration, 1)
    assert.equal(await button('作業スレッド').getAttribute('aria-pressed'), 'true')
    await press('基本情報')
    await capture('basic')
    assert.equal(await page.getByText(third, { exact: true }).count(), 0)
    await press('基本情報を編集')
    const edit = page.getByRole('dialog', { name: '基本情報を編集' })
    await edit.getByRole('textbox', { name: 'プロジェクト名' }).fill(longName)
    const registeredFolder = edit.getByRole('textbox', { name: '登録先のフォルダ' })
    assert.equal(await registeredFolder.inputValue(), third)
    await registeredFolder.fill(relocated)
    await activate(edit.getByRole('button', { name: '基本情報を保存', exact: true }))
    const longTarget = button('設定の対象　' + longName)
    await longTarget.waitFor()
    assert.deepEqual(changes, [{ kind: 'update', project: third, name: longName, folder: relocated }])
    assert.equal(
      await longTarget
        .getByText(longName, { exact: true })
        .evaluate((label) => label.scrollWidth > label.clientWidth),
      true,
    )
    assert.equal(await page.getByText(relocated, { exact: true }).count(), 0)
    await press('プロジェクトを追加')
    await activate(addDialog.locator('.project-repositories button').filter({ hasText: longName }))
    await activate(addDialog.getByRole('button', { name: '開く', exact: true }))
    await longTarget.waitFor()
    await press('登録を解除')
    const detach = page.getByRole('dialog', { name: 'プロジェクトの登録を解除' })
    await activate(detach.getByRole('button', { name: 'キャンセル', exact: true }))
    assert.equal(changes.length, 1)
    await press('登録を解除')
    await activate(detach.getByRole('button', { name: '登録を解除', exact: true }))
    await button('設定の対象　デフォルト').waitFor()
    assert.deepEqual(changes[1], { kind: 'detach', project: third })
    const start = page.getByRole('textbox', { name: '開始フォルダ' })
    await start.fill('~/src')
    await press('開始フォルダを保存')
    assert.equal(settings.startFolder, '~/src')
    await press('作業スレッド')
    await chooseProject('team', 'Shared · team')
    assert.equal(await folder.inputValue(), '~/.hvc/unsaved')
    assert.equal(settings.projects[first]?.task?.workFolder, undefined)
    await press('設定を閉じる')

    const taskCard = page.getByRole('button', { name: '記録を更新する' }).first()
    await activate(taskCard)
    const composerModel = page.locator('.choice-model')
    await composerModel.getByText('Beta', { exact: true }).waitFor()
    await applyModel(/^モデルを選択/, 'GPT-6.2-sol')
    assert.equal(summaries[0]?.modelOverride?.provider, 'openai-codex')
    assert.equal(await composerModel.locator('.ellipsis').innerText(), '6.2 Sol')
    assert.match((await composerModel.getAttribute('aria-label')) ?? '', /ChatGPT（Pi） GPT-6.2-sol/)
    await capture('composer')
    await applyModel(/^モデルを選択/, 'Claude Opus 5.5')
    assert.equal(await composerModel.locator('.ellipsis').innerText(), '仕事 Opus 5.5')
    await applyModel(/^モデルを選択/, 'Alpha', true)
    assert.equal(summaries[0]?.modelOverride?.fast, true)
    await page.reload()
    await composerModel.getByText('Alpha', { exact: true }).waitFor()
    await activate(page.locator('.choice-permission'))
    await activate(option('自動レビュー'))
    await activate(composerModel)
    await press('プロジェクトの設定に戻す')
    await composerModel.getByText('Beta', { exact: true }).waitFor()
    await page.locator('.choice-permission').getByText('フルアクセス', { exact: true }).waitFor()
    assert.equal(summaries[0]?.modelOverride, undefined)

    const message = page.getByRole('textbox', { name: 'メッセージ' })
    await activate(page.locator('.choice-permission'))
    await capture('send-permission')
    assert.equal(await option('フルアクセス').getAttribute('aria-checked'), 'true')
    assert.equal(await option('役割の設定を使う').count(), 0)
    assert.equal(await option('会話のみ').count(), 0)
    await activate(option('要承認'))
    await message.fill('今回だけ要承認で送信する')
    await press('送信')
    await page.locator('.choice-permission').getByText('フルアクセス', { exact: true }).waitFor()
    await activate(page.locator('.choice-permission'))
    assert.equal(await option('フルアクセス').getAttribute('aria-checked'), 'true')
    await activate(option('要承認'))
    await activate(page.locator('.choice-permission'))
    assert.equal(await option('要承認').getAttribute('aria-checked'), 'true')
    await activate(option('フルアクセス'))
    assert.equal(sends[0]?.[4], 'ask')
    assert.equal(sends[0]?.[3]?.selection?.id, 'fixture-beta')
    assert.equal(typeof sends[0]?.[5], 'string')
    await message.fill('役割の権限で送信する')
    await press('送信')
    await page.waitForFunction(
      () => (document.querySelector('textarea') as HTMLTextAreaElement)?.value === '',
    )
    assert.equal(sends[1]?.[4], undefined)
    assert.equal(sends[1]?.[3]?.permission, 'full')
    assert.notEqual(sends[1]?.[5], sends[0]?.[5])
    assert.deepEqual(errors, [])
  })
}
