import { argv, cwd, env, stdout } from 'node:process'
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
  pid: process.pid,
})
const send = (payload) => stdout.write(JSON.stringify(payload) + '\n')

if (name === 'claude' && args.includes('stream-json')) {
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
