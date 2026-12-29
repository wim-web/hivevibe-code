import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable } from 'node:stream'
import { validSelection, type Model, type Selection } from '../settings.ts'
import type { NativeMode } from './native.ts'
import { ConversationError } from './harness.ts'
import { nativeBinary, nativeEnv, outputLimit, runNative, stdoutText } from './native-process.ts'
import { claudeAccountEnv, model, record } from './provider-discovery.ts'

const label = 'Claude Code'
const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const discoveryFailed = () => new ConversationError('Claude Codeのモデル一覧を取得できませんでした。')

function configure(env: NodeJS.ProcessEnv, provider: string, home?: string) {
  if (home) {
    if (provider !== 'claude') {
      for (const key of claudeAccountEnv) delete env[key]
      for (const key of Object.keys(env)) {
        if (/^(ANTHROPIC_|CLAUDE_CODE_(OAUTH|API_KEY|USE_|CUSTOM_OAUTH|SECURESTORAGE_CONFIG_DIR$))/.test(key))
          delete env[key]
      }
    }
    env.CLAUDE_CONFIG_DIR = home
  }
  Object.assign(env, {
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  })
}

function claudeArgs(options: string[], fastMode?: boolean, mode?: NativeMode) {
  const allowed =
    mode === 'full'
      ? 'Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,WebFetch,WebSearch'
      : mode === 'search'
        ? 'WebSearch'
        : ''
  return [
    '--print',
    ...options,
    '--settings',
    JSON.stringify({ disableAllHooks: true, fastMode }),
    '--tools',
    mode === 'full' ? 'default' : allowed,
    ...(allowed ? ['--allowedTools', allowed] : []),
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--permission-mode',
    'dontAsk',
    '--setting-sources',
    '',
  ]
}

function modelList(provider: string, rows: unknown[]): Model[] {
  const models = new Map<string, Model>()
  let preferred = ''
  for (const row of rows) {
    if (!record(row)) continue
    const value = typeof row.value === 'string' ? row.value.trim() : ''
    const resolved = typeof row.resolvedModel === 'string' ? row.resolvedModel.trim() : ''
    if (value === 'default') {
      preferred ||= resolved.toLowerCase()
      continue
    }
    const id = resolved || value
    const key = id.toLowerCase()
    if (!id || models.has(key)) continue
    const levels: string[] =
      row.supportsEffort === true && Array.isArray(row.supportedEffortLevels)
        ? [...new Set(row.supportedEffortLevels.filter((level) => efforts.has(level)))]
        : []
    const name = typeof row.displayName === 'string' ? row.displayName.trim() : ''
    const entry = model(provider, id, {
      name: name.length <= 120 && !/[\u0000-\u001f\u007f]/u.test(name) ? name : id,
      levels: levels.length ? levels : ['off'],
      effort: levels.includes('medium') ? 'medium' : (levels[0] ?? 'off'),
      supportsFast: row.supportsFastMode === true,
    })
    if (validSelection(entry)) models.set(key, entry)
  }
  const first = models.get(preferred)
  if (!first) return [...models.values()]
  models.delete(preferred)
  return [first, ...models.values()]
}

function readResponse(provider: string, line: string) {
  if (!line.trim()) return
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    throw discoveryFailed()
  }
  if (!record(event) || event.type !== 'control_response') return
  const reply = event.response
  if (!record(reply) || reply.request_id !== 'models') return
  if (reply.subtype !== 'success' || !record(reply.response) || !Array.isArray(reply.response.models))
    throw discoveryFailed()
  return modelList(provider, reply.response.models)
}

async function readModels(provider: string, stdout: Readable) {
  let size = 0
  let partial = ''
  stdout.setEncoding('utf8')
  for await (const chunk of stdout.iterator({ destroyOnReturn: false }) as AsyncIterable<string>) {
    size += Buffer.byteLength(chunk)
    if (size > outputLimit) throw discoveryFailed()
    const lines = chunk.split('\n')
    lines[0] = partial + lines[0]
    partial = lines.pop()!
    for (const line of lines) {
      const models = readResponse(provider, line)
      if (models) return models
    }
  }
  const models = readResponse(provider, partial)
  if (models) return models
  throw discoveryFailed()
}

export async function discoverClaudeModels(
  id: string,
  binary: string,
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<Model[]> {
  if (!isAbsolute(home) || !isAbsolute(binary)) throw discoveryFailed()
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'hvc-claude-models-'))
  try {
    const processEnv = nativeEnv(env)
    if (nativeBinary(binary, 'claude', cwd, processEnv) !== binary) throw discoveryFailed()
    Object.assign(processEnv, { TMPDIR: cwd, TEMP: cwd, TMP: cwd, NO_COLOR: '1' })
    configure(processEnv, id, home)
    const args = claudeArgs(['--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json'])
    const input =
      JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) +
      '\n'
    return await runNative(
      { binary, cwd, env: processEnv, args, input, label, signal: AbortSignal.timeout(25_000) },
      ({ stdout }) => readModels(id, stdout),
    )
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

export async function claudeReply(
  command: Omit<Parameters<typeof runNative>[0], 'args'>,
  selection: Selection,
  extra: string[],
  fast: boolean,
  home?: string,
  mode?: NativeMode,
) {
  if (mode === 'full') command.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1'
  configure(command.env, selection.provider, home)
  const args = claudeArgs(
    [
      ...extra,
      '--input-format',
      'text',
      '--output-format',
      'json',
      '--model',
      selection.id,
      ...(efforts.has(selection.effort) ? ['--effort', selection.effort] : []),
    ],
    fast,
    mode,
  )
  return runNative({ ...command, args }, async ({ stdout, exited }) => {
    const output = await stdoutText(stdout, label)
    if ((await exited) !== 0)
      throw new ConversationError('Claude Codeの応答に失敗しました。CLIの認証と設定を確認してください。')
    const value = JSON.parse(output)
    const answer = Array.isArray(value) ? value.findLast((item) => item?.type === 'result') : value
    if (
      answer?.type === 'result' &&
      answer.is_error === false &&
      typeof answer.result === 'string' &&
      answer.result.trim()
    )
      return answer.result
    throw new ConversationError('Claude Codeから有効な応答を受け取れませんでした。')
  })
}
