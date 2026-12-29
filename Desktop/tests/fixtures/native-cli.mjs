import { execPath, argv, cwd, env, stdout, stderr } from 'node:process'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const binary = argv[1]
const name = basename(binary, '.mjs')
const args = argv.slice(2)
const log = (fields) => appendFileSync(join(dirname(binary), 'calls.jsonl'), JSON.stringify(fields) + '\n')
const prompt = readFileSync(0, 'utf8')
log({
  args,
  aqua: env.AQUA_GLOBAL_CONFIG,
  prompt,
  cwd: cwd(),
  mode: statSync(cwd()).mode & 0o777,
  codexHome: env.CODEX_HOME,
  claudeHome: env.CLAUDE_CONFIG_DIR,
  claudeKey: env.ANTHROPIC_API_KEY,
  codexKey: env.OPENAI_API_KEY,
  claudeMcp: env.ENABLE_CLAUDEAI_MCP_SERVERS,
  copilotHome: env.COPILOT_HOME,
  copilotAllowAll: env.COPILOT_ALLOW_ALL,
  opencodeConfig: env.OPENCODE_CONFIG_CONTENT,
  opencodePassword: env.OPENCODE_SERVER_PASSWORD,
  pid: process.pid,
})
const send = (payload) => stdout.write(JSON.stringify(payload) + '\n')

if (name === 'opencode') {
  stdout.write('opencode server listening on http://127.0.0.1:42134\n')
  setInterval(() => {}, 1000)
} else if (prompt === 'hang') {
  setInterval(() => {}, 1000)
} else if (prompt === 'raw-failure') {
  stderr.write('Bearer private-stderr-123\n')
  send({ type: 'error', message: 'private-stdout-123' })
  process.exitCode = 8
} else if (name === 'codex') {
  if (prompt.startsWith('failed:')) {
    const message = prompt.slice(7) + ' private-data'
    send({ type: 'error', message })
    send({ type: 'turn.failed', error: { message } })
    process.exitCode = 1
  } else if (prompt === 'completed-tool') {
    send({ type: 'item.completed', item: { type: 'command_execution', command: 'sensitive-output' } })
  } else {
    if (prompt === 'warning') {
      send({
        type: 'item.completed',
        item: { type: 'error', severity: 'warning', message: 'private-warning' },
      })
    }
    if (prompt === 'reconnect') send({ type: 'error', message: 'Reconnecting... 2/5' })
    if (prompt === 'stale-pipe') {
      const child = spawn(execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 'ignore'] })
      log({ descendant: child.pid })
      child.unref()
    }
    send({ type: 'item.completed', item: { type: 'reasoning', text: 'private-thinking' } })
    send({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex answer' } })
    send({ type: 'turn.completed' })
  }
} else if (name === 'copilot') {
  stdout.write('Copilot answer\n')
} else if (name === 'claude' && args.includes('stream-json')) {
  const request = JSON.parse(prompt)
  if (request.type !== 'control_request' || request.request.subtype !== 'initialize') process.exit(2)
  const file = join(env.CLAUDE_CONFIG_DIR, 'models.fixture.json')
  const models = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [{ value: 'fixture-claude' }]
  send({ type: 'system', subtype: 'ui_invalidate' })
  send({ type: 'control_response', response: { request_id: 'other', subtype: 'error' } })
  send({
    type: 'control_response',
    response: { request_id: request.request_id, subtype: 'success', response: { models } },
  })
  setInterval(() => {}, 1000)
} else if (name === 'claude') {
  send({ type: 'result', is_error: false, result: 'Claude answer' })
}
