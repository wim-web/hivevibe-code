#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

if (process.argv.includes('--version')) {
  process.stdout.write('GitHub Copilot CLI 1.0.129.\n')
  process.exit(0)
}
const log = (value) => appendFileSync(process.env.COPILOT_TEST_LOG, JSON.stringify(value) + '\n')
log({ args: process.argv.slice(2), home: process.env.COPILOT_HOME, cwd: process.cwd(), pid: process.pid })
const reply = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const result = (id, result) => reply({ id, result })
const notify = (method, params) => reply({ method, params })
const update = (sessionId, data) => notify('session/update', { sessionId, update: data })
const text = (sessionId, value) =>
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
const pending = new Map()
let requestId = 0
let held
let session
const picker = (id, category, currentValue, choices) => ({
  type: 'select', id, category, currentValue, options: choices.map((value) => ({ value, name: value })),
})
let configOptions = [
  picker('model', 'model', 'auto', ['auto', 'fixture-model']),
  picker('effort', 'thought_level', 'low', ['low', 'high']),
  picker('allow_all', 'permissions', 'on', ['off', 'auto', 'on']),
]
function request(method, params) {
  const id = 'request-' + ++requestId
  const resolver = Promise.withResolvers()
  pending.set(id, resolver.resolve)
  reply({ id, method, params })
  return resolver.promise
}
const end = (id) => result(id, { stopReason: 'end_turn' })
const permission = (toolCallId) => request('session/request_permission', {
  sessionId: session,
  toolCall: { toolCallId },
  options: [
    { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'no', kind: 'reject_once', name: 'Decline once' },
  ],
})
async function handle(frame) {
  log(frame)
  const { id, method, params } = frame
  if (!method) {
    pending.get(id)?.(frame.result)
    pending.delete(id)
    return
  }
  switch (method) {
    case 'initialize':
      if (process.env.COPILOT_TEST_HANG === 'initialize') return
      return result(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} }, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
        _meta: { steering: { supported: true } },
      })
    case 'session/load':
      text(params.sessionId, 'Old response replayed while loading.')
    case 'session/new':
      session = params.sessionId ?? 'saved-copilot-session'
      return result(id, { sessionId: session, configOptions })
    case 'session/set_config_option':
      configOptions = configOptions.map((o) => o.id === params.configId ? { ...o, currentValue: params.value } : o)
      return result(id, { configOptions })
    case 'session/prompt': {
      const prompt = params.prompt[0].text
      if (['edit', 'read', 'execute'].includes(prompt)) {
        text(session, 'Inspecting the request.')
        update(session, { sessionUpdate: 'tool_call', toolCallId: 'call', title: 'work.txt', kind: prompt,
          locations: [{ path: 'work.txt' }], rawInput: prompt === 'execute' ? { command: 'ls' } : { path: 'work.txt' } })
        const approval = await permission('call')
        const allowed = approval?.outcome.optionId === 'yes'
        update(session, { sessionUpdate: 'tool_call_update', toolCallId: 'call', status: allowed ? 'completed' : 'failed' })
        text(session, allowed ? '{"done":' : '{"denied":')
        text(session, 'true}')
      } else if (prompt === 'question') {
        const answer = await request('elicitation/create', { sessionId: session, mode: 'form', message: 'Select a city.',
          requestedSchema: { type: 'object', properties: { city: { type: 'string', oneOf: [{ const: 'TYO', title: 'Tokyo' }] } }, required: ['city'] } })
        text(session, JSON.stringify(answer))
      } else if (prompt === 'wait') {
        held = id
        text(session, 'Waiting.')
        return
      } else text(session, 'Reply to ' + prompt)
      return end(id)
    }
    case 'session/cancel':
      if (held) result(held, { stopReason: 'cancelled' })
      return
    case '_session/steering':
      result(id, { outcome: 'injected' })
      text(session, 'Received ' + params.prompt[0].text)
      return end(held)
    case 'session/delete':
      return result(id, {})
    default:
      return reply({ id, error: { code: -32601, message: 'Unknown method' } })
  }
}
createInterface({ input: process.stdin }).on('line', (line) => void handle(JSON.parse(line)))
