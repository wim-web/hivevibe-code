import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ProviderEntry } from '../providers.ts'
import { agentKind } from '../providers.ts'
import { validSelection, type Selection } from '../settings.ts'
import { ConversationError } from './harness.ts'
import { cancelled, homePath, nativeBinary, nativeEnv, runNative, stdoutText } from './native-process.ts'
import { openCodeReply } from './native-opencode.ts'

export type NativeMode = 'full' | 'search'

interface NativeInput {
  mode?: NativeMode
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

const labels = { copilot: 'GitHub Copilot', opencode: 'OpenCode' }

export async function nativeReply(input: NativeInput): Promise<string> {
  const { runtime, selection, text, signal, directory, onStart } = input
  const { entry } = runtime
  if (signal.aborted) throw cancelled()
  const kind = agentKind(entry.id)
  if (kind === 'codex' || kind === 'claude') {
    throw new ConversationError('このプロバイダーは専用のアダプターで実行してください。')
  }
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
  const safeArg = kind === 'copilot' ? '--no-color' : undefined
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
  if (home && !isAbsolute(home)) {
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
    const full = input.mode === 'full'
    const copilotTokens = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']
    if (full) {
      const account =
        kind === 'copilot' ? [...copilotTokens, 'COPILOT_HOME', 'GH_HOST'] : ['OPENCODE_API_KEY']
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
    if (kind === 'opencode') return await openCodeReply(command, selection, folder, home, input.mode)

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
  } catch (error) {
    if (signal.aborted) throw cancelled()
    if (error instanceof ConversationError) throw error
    throw new ConversationError(label + 'から有効な応答を受け取れませんでした。')
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}
