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
  claudeHome: env.CLAUDE_CONFIG_DIR,
  claudeKey: env.ANTHROPIC_API_KEY,
  ambientPresent: env.UNRELATED_NATIVE_TEST_VALUE !== undefined,
  copilotHome: env.COPILOT_HOME,
  copilotAllowAll: env.COPILOT_ALLOW_ALL,
  opencodeConfig: env.OPENCODE_CONFIG_CONTENT,
  ...(name === 'opencode' && existsSync(join(env.XDG_DATA_HOME, 'opencode', 'auth.json'))
    ? {
        opencodeAccounts: Object.keys(
          JSON.parse(readFileSync(join(env.XDG_DATA_HOME, 'opencode', 'auth.json'), 'utf8')),
        ),
      }
    : {}),
  opencodeEnvKey: env.OPENCODE_API_KEY !== undefined,
  opencodePassword: env.OPENCODE_SERVER_PASSWORD,
  pid: process.pid,
})
const send = (payload) => stdout.write(JSON.stringify(payload) + '\n')

if (name === 'opencode') {
  stdout.write('opencode server listening on http://127.0.0.1:42134\n')
  setInterval(() => {}, 1000)
} else if (name === 'copilot') {
  if (prompt === 'HVC request\nhang') {
    setInterval(() => {}, 1000)
  } else if (prompt === 'HVC request\nraw-failure') {
    stderr.write('Bearer private-stderr-123\n')
    stdout.write('private-stdout-123\n')
    process.exitCode = 8
  } else {
    if (prompt === 'HVC request\nstale-pipe') {
      const child = spawn(execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 'ignore'] })
      log({ descendant: child.pid })
      child.unref()
    }
    stdout.write('Copilot answer\n')
  }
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
}
