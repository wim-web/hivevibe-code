import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ProviderEntry } from '../providers.ts'
import { agentKind } from '../providers.ts'
import { validSelection, type Selection } from '../settings.ts'
import { ConversationError } from './harness.ts'
import { cancelled, homePath, nativeBinary, nativeEnv, runNative, stdoutText } from './native-process.ts'
import { claudeAccountEnv } from './provider-discovery.ts'
import { claudeReply } from './native-claude.ts'
import { openCodeReply } from './native-opencode.ts'

export type NativeMode = 'full' | 'read' | 'search'

interface NativeInput {
  mode?: NativeMode
  onFileChange?(path: string): void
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
    const full = kind !== 'codex' && input.mode === 'full'
    const copilotTokens = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']
    if (full) {
      const account =
        kind === 'claude'
          ? [...claudeAccountEnv, 'CLAUDE_CONFIG_DIR']
          : kind === 'copilot'
            ? [...copilotTokens, 'COPILOT_HOME', 'GH_HOST']
            : ['OPENCODE_API_KEY']
      const allowed = new Set([
        'HOME',
        'PATH',
        'SHELL',
        'USER',
        'LOGNAME',
        'LANG',
        'LC_ALL',
        'TMPDIR',
        'TEMP',
        'TMP',
        'NO_COLOR',
        'AQUA_GLOBAL_CONFIG',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
        'XDG_CACHE_HOME',
        ...account,
      ])
      for (const key of Object.keys(processEnv)) if (!allowed.has(key)) delete processEnv[key]
    }
    const command = {
      binary,
      cwd: full ? directory : cwd,
      env: processEnv,
      input: text,
      label,
      signal,
      onStart,
    }
    const model = entry.models.find((model) => model.id === selection.id && model.provider === entry.id)
    const fast = selection.fast && model?.supportsFast === true

    if (kind === 'opencode') return await openCodeReply(command, selection, folder, home, input.mode)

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
      const args = [
        '--silent',
        '--no-color',
        '--no-auto-update',
        '--disable-client-telemetry',
        '--no-custom-instructions',
        '--disable-builtin-mcps',
        ...(full
          ? ['--allow-all', '--secret-env-vars=' + copilotTokens.join(',')]
          : ['--available-tools=ask_user']),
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
      const { mode } = input
      const full = mode === 'full'
      const shell = full || mode === 'read'
      // Start a local executor even when HVC was launched from inside another agent session.
      for (const key of Object.keys(processEnv)) {
        if (
          key.startsWith('CODEX_') &&
          !['CODEX_HOME', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_CA_CERTIFICATE'].includes(key)
        )
          delete processEnv[key]
      }
      const restricted = [
        'mcp_servers={}',
        'features.shell_tool=' + shell,
        'features.view_image=' + shell,
        'features.unified_exec=' + shell,
        'features.apply_patch_freeform=false',
        'features.browser_use=false',
        'features.browser_use_external=false',
        'features.computer_use=false',
        'features.image_generation=false',
        'features.plugins=false',
        'features.apps=false',
        'features.hooks=false',
        'features.goals=false',
        'features.multi_agent=false',
        'features.multi_agent_v2=false',
        'features.memories=false',
        'features.skip_host_skill_discovery=true',
        'features.skill_mcp_dependency_install=false',
        'shell_environment_policy.inherit="core"',
        'allow_login_shell=false',
      ]
      const settings = [
        ...(full ? [] : restricted),
        'shell_environment_policy.ignore_default_excludes=false',
        'approval_policy="never"',
        ...(full ? [] : ['cli_auth_credentials_store="auto"']),
        ...(fast ? ['service_tier="fast"'] : []),
        `model_reasoning_effort="${selection.effort === 'off' ? 'none' : selection.effort}"`,
      ]
      const args = [
        ...runtime.args,
        '--no-daemon',
        'exec',
        ...(full ? [] : ['--ignore-user-config', '--ignore-rules']),
        ...(mode === 'read' ? ['--cd', directory] : []),
        '--ephemeral',
        '--skip-git-repo-check',
        '--color',
        'never',
        '--sandbox',
        full ? 'danger-full-access' : 'read-only',
        '--web-search',
        mode ? 'live' : 'disabled',
        '--model',
        selection.id,
        '--json',
        ...settings.flatMap((setting) => ['--config', setting]),
        '-',
      ]
      const launch = { ...command, cwd: full ? directory : cwd, args }
      return await runNative(launch, async ({ stdout, exited }) => {
        const output = await stdoutText(stdout, label)
        let failed = (await exited) !== 0
        let finalReply: string | undefined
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
          if (['item.started', 'item.updated', 'item.completed'].includes(event.type)) {
            const item = event.item
            if (item?.type === 'agent_message') {
              if (event.type === 'item.completed')
                finalReply =
                  item.phase !== 'commentary' && typeof item.text === 'string' ? item.text : undefined
              continue
            }
            if (['reasoning', 'todo_list'].includes(item?.type)) continue
            if (item?.type === 'error') {
              if (item.severity === 'warning' && typeof item.message === 'string') continue
              failed = true
              continue
            }
            const readTool =
              item?.type === 'command_execution' || (item?.type === 'tool_call' && item.tool === 'view_image')
            const allowed =
              (full && typeof item?.type === 'string') ||
              (mode && item?.type === 'web_search') ||
              (mode === 'read' && readTool)
            if (!allowed) throw new ConversationError('Codexが許可されていない操作を開始しました。')
            if (
              full &&
              event.type === 'item.completed' &&
              item.type === 'file_change' &&
              Array.isArray(item.changes)
            ) {
              for (const change of item.changes)
                if (typeof change?.path === 'string') input.onFileChange?.(change.path)
            }
            finalReply = undefined
            continue
          }
          throw new ConversationError('Codexから有効な応答を受け取れませんでした。')
        }
        if (failed)
          throw new ConversationError('Codexの応答に失敗しました。CLIの終了前に返信を確認できませんでした。')
        if (completed && finalReply?.trim()) return finalReply
        throw new ConversationError('Codexから有効な応答を受け取れませんでした。')
      })
    }

    return await claudeReply(command, selection, runtime.args, fast, home, input.mode)
  } catch (error) {
    if (signal.aborted) throw cancelled()
    if (error instanceof ConversationError) throw error
    throw new ConversationError(label + 'から有効な応答を受け取れませんでした。')
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}
