import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ProviderEntry } from '../providers.ts'
import { agentKind } from '../providers.ts'
import { validSelection, type Selection } from '../settings.ts'
import { ConversationError } from './harness.ts'
import { cancelled, homePath, nativeBinary, nativeEnv, runNative, stdoutText } from './native-process.ts'
import { claudeReply } from './native-claude.ts'
import { openCodeReply } from './native-opencode.ts'

interface NativeInput {
  runtime: {
    entry: ProviderEntry
    binary?: string
    home?: string
    args: string[]
    endpoint?: string
    key?: string
  }
  selection: Selection
  text: string
  signal: AbortSignal
  directory: string
  onStart: (pid: number) => void
}

const labels = { codex: 'Codex', claude: 'Claude Code', copilot: 'GitHub Copilot', opencode: 'OpenCode' }

export async function nativeReply(input: NativeInput): Promise<string> {
  const { runtime, selection, text, signal, directory, onStart } = input
  const { entry } = runtime
  if (signal.aborted) throw cancelled()
  const kind = agentKind(entry.id)
  if (
    !kind ||
    kind !== entry.kind ||
    !entry.enabled ||
    entry.status !== 'ready' ||
    !validSelection(selection) ||
    selection.provider !== entry.id ||
    !isAbsolute(directory) ||
    !text.trim()
  ) {
    throw new ConversationError('このプロバイダーまたはモデルを実行できません。')
  }
  const safeArg =
    kind === 'codex'
      ? '--no-alt-screen'
      : kind === 'claude'
        ? '--verbose'
        : kind === 'copilot'
          ? '--no-color'
          : undefined
  if (runtime.args.length > 1 || runtime.args.some((arg) => arg !== safeArg)) {
    throw new ConversationError('プロバイダーの追加起動引数を削除してください。')
  }
  if (runtime.endpoint || runtime.key) {
    throw new ConversationError('このプロバイダーの外部サーバー設定では、操作を制限して実行できません。')
  }
  if (kind === 'opencode' && !/^[\w.-]+\/[\w][\w./:+-]*$/.test(selection.id)) {
    throw new ConversationError('OpenCodeのモデルは「プロバイダー/モデル」で指定してください。')
  }

  const env = nativeEnv()
  const home = runtime.home ? homePath(runtime.home, env) : undefined
  if ((home && !isAbsolute(home)) || (entry.id !== kind && !home)) {
    throw new ConversationError('プロバイダーの設定フォルダを絶対パスで指定してください。')
  }
  let binary: string | undefined
  try {
    binary = nativeBinary(runtime.binary, kind, directory, env)
  } catch {}
  const label = labels[kind]
  if (!binary) throw new ConversationError(label + 'の実行ファイルを確認してください。')

  let folder: string | undefined
  try {
    folder = await mkdtemp(join(await realpath(tmpdir()), 'hvc-native-'))
    const cwd = join(folder, 'work')
    await mkdir(cwd, { mode: 0o700 })
    if (signal.aborted) throw cancelled()

    const processEnv: NodeJS.ProcessEnv = { ...env, TMPDIR: folder, TEMP: folder, TMP: folder, NO_COLOR: '1' }
    const command = { binary, cwd, env: processEnv, input: text, label, signal, onStart }
    const model = entry.models.find((model) => model.id === selection.id && model.provider === entry.id)
    const fast = selection.fast && model?.supportsFast === true

    if (kind === 'opencode') return await openCodeReply(command, selection, folder, home)

    if (kind === 'copilot') {
      const config = join(folder, 'copilot')
      await mkdir(config, { mode: 0o700 })
      const source = processEnv.COPILOT_HOME || join(processEnv.HOME || folder, '.copilot')
      for (const key of Object.keys(processEnv)) {
        if (key.startsWith('COPILOT_') && key !== 'COPILOT_GITHUB_TOKEN') delete processEnv[key]
      }
      processEnv.COPILOT_HOME = config
      if (
        !processEnv.COPILOT_GITHUB_TOKEN &&
        !processEnv.GH_TOKEN &&
        !processEnv.GITHUB_TOKEN &&
        isAbsolute(source)
      ) {
        const accounts = await readFile(join(source, 'config.json'), 'utf8')
          .then((data) => JSON.parse(data)?.logged_in_users)
          .catch(() => undefined)
        if (Array.isArray(accounts)) {
          const logged_in_users = accounts.flatMap((row) =>
            typeof row?.login === 'string' && row.host === 'https://github.com'
              ? [{ login: row.login, host: row.host }]
              : [],
          )
          await writeFile(join(config, 'config.json'), JSON.stringify({ logged_in_users }), { mode: 0o600 })
        }
      }
      // The only allowlisted tool is also disabled, leaving all operations to HVC.
      const args = [
        '--silent',
        '--no-color',
        '--no-auto-update',
        '--disable-client-telemetry',
        '--no-custom-instructions',
        '--disable-builtin-mcps',
        '--available-tools=ask_user',
        '--no-ask-user',
        '--no-bash-env',
        '--sync-session=off',
        ...(selection.id === 'auto' ? [] : ['--model', selection.id]),
      ]
      return await runNative(
        { ...command, args, input: 'HVC request\n' + text },
        async ({ stdout, exited }) => {
          const answer = (await stdoutText(stdout, label)).trim()
          if ((await exited) !== 0 || !answer)
            throw new ConversationError(
              'GitHub Copilotの応答に失敗しました。認証とCLIの設定を確認してください。',
            )
          return answer
        },
      )
    }

    if (kind === 'codex') {
      if (home) {
        Object.assign(processEnv, { CODEX_HOME: home })
        if (entry.id !== kind) {
          for (const key of [
            'OPENAI_API_KEY',
            'OPENAI_ACCESS_TOKEN',
            'OPENAI_BASE_URL',
            'CODEX_API_KEY',
            'CODEX_ACCESS_TOKEN',
          ]) {
            delete processEnv[key]
          }
        }
      }
      const settings = [
        'mcp_servers={}',
        'web_search="disabled"',
        'features.shell_tool=false',
        'features.view_image=false',
        'features.unified_exec=false',
        'features.apply_patch_freeform=false',
        'features.browser_use=false',
        'features.browser_use_external=false',
        'features.plugins=false',
        'features.apps=false',
        'features.hooks=false',
        'features.multi_agent=false',
        'features.multi_agent_v2=false',
        'features.memories=false',
        'features.skip_host_skill_discovery=true',
        'features.skill_mcp_dependency_install=false',
        'approval_policy="never"',
        'cli_auth_credentials_store="auto"',
        ...(fast ? ['service_tier="fast"'] : []),
        `model_reasoning_effort="${selection.effort === 'off' ? 'none' : selection.effort}"`,
      ]
      const args = [
        ...runtime.args,
        'exec',
        '--ignore-user-config',
        '--ephemeral',
        '--skip-git-repo-check',
        '--color',
        'never',
        '--sandbox',
        'read-only',
        '--model',
        selection.id,
        '--json',
        ...settings.flatMap((setting) => ['--config', setting]),
        '-',
      ]
      return await runNative({ ...command, args }, async ({ stdout, exited }) => {
        const output = await stdoutText(stdout, label)
        let failed = (await exited) !== 0
        let answer: string | undefined
        let completed = false
        for (const line of output.split('\n').filter(Boolean)) {
          const event = JSON.parse(line)
          if (event.type === 'turn.failed') {
            const detail = typeof event.error?.message === 'string' ? event.error.message : ''
            if (/\b429\b|rate[_ -]?limit|quota|usage limit|too many requests/i.test(detail))
              throw new ConversationError('Codexの利用上限に達しました。時間をおいて再送してください。')
            if (
              /\b(?:401|403|unauthori[sz]ed|unauthenticated|forbidden|oauth)\b|authentication|api[_ -]?key|log[ -]?in|refresh token/i.test(
                detail,
              )
            )
              throw new ConversationError('Codexの認証に失敗しました。CLIのログイン状態を確認してください。')
            if (
              /model_not_found|(?:unsupported|unknown|invalid) model|\bmodel\b.*(?:not (?:found|supported|available)|does not exist|unavailable)/i.test(
                detail,
              )
            )
              throw new ConversationError(
                '選んだCodexモデルを利用できません。モデルの設定を確認してください。',
              )
            if (/network|connect|timed? ?out|error sending request/i.test(detail))
              throw new ConversationError('Codexに接続できませんでした。ネットワークを確認してください。')
            failed = true
            continue
          }
          if (event.type === 'error') {
            if (typeof event.message === 'string' && event.message.startsWith('Reconnecting...')) continue
            failed = true
            continue
          }
          if (event.type === 'thread.started' || event.type === 'turn.started') continue
          if (event.type === 'turn.completed') {
            completed = true
            continue
          }
          if (event.type === 'item.completed') {
            if (
              event.item?.type === 'error' &&
              event.item.severity === 'warning' &&
              typeof event.item.message === 'string'
            )
              continue
            if (event.item?.type === 'agent_message' && typeof event.item.text === 'string')
              answer = event.item.text
            else if (!['reasoning', 'todo_list'].includes(event.item?.type)) {
              throw new ConversationError('Codexが許可されていない操作を開始しました。')
            }
            continue
          }
          if (
            ['item.started', 'item.updated'].includes(event.type) &&
            ['agent_message', 'reasoning', 'todo_list'].includes(event.item?.type)
          )
            continue
          throw new ConversationError('Codexから有効な応答を受け取れませんでした。')
        }
        if (failed)
          throw new ConversationError('Codexの応答に失敗しました。CLIの終了前に返信を確認できませんでした。')
        if (completed && answer?.trim()) return answer
        throw new ConversationError('Codexから有効な応答を受け取れませんでした。')
      })
    }

    return await claudeReply(command, selection, runtime.args, fast, home)
  } catch (error) {
    if (signal.aborted) throw cancelled()
    if (error instanceof ConversationError) throw error
    throw new ConversationError(label + 'から有効な応答を受け取れませんでした。')
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}
