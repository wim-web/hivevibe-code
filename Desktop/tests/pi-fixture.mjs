#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as pause } from 'node:timers/promises'

const args = process.argv.slice(2)
if (args[args.indexOf('--mode') + 1] !== 'rpc' || (!args.includes('--no-tools') && !args.includes('-e')))
  process.exit(2)
const models = [
  {
    provider: 'anthropic',
    id: 'fixture',
    name: 'Claude Fixture',
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null },
  },
  {
    provider: 'openai-codex',
    id: 'gpt-fixture',
    name: 'GPT-Fixture',
    api: 'openai-codex-responses',
    reasoning: true,
    thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' },
  },
]
const model = models.find((m) => args.includes(m.provider + '/' + m.id)) ?? models[0]
const file = args[args.indexOf('--session') + 1]
const history = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
const event = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const delta = (text) =>
  event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } })
const assistant = (text, reason, error) =>
  event({
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: reason,
      errorMessage: error,
      content: [
        { type: 'thinking', thinking: 'never render this' },
        { type: 'text', text },
      ],
    },
  })

async function receive({ type, id, message }) {
  const response = (data) => event({ id, type: 'response', command: type, success: true, data })
  if (type === 'get_available_models') {
    response({ models })
    return
  }
  if (type === 'get_state') {
    if (args.includes('-e')) {
      const extension = await import(args[args.indexOf('-e') + 1])
      const events = {}
      extension.default({ on: (name, callback) => (events[name] = callback) })
      events.session_start(
        {},
        { ui: { notify: (message) => event({ type: 'extension_ui_request', method: 'notify', message }) } },
      )
      if (events.before_provider_request)
        appendFileSync(
          'tiers',
          JSON.stringify(events.before_provider_request({ payload: { model: model.id } })) + '\n',
        )
    }
    response({
      model,
      thinkingLevel: args.includes('--thinking') ? args[args.indexOf('--thinking') + 1] : 'medium',
      messageCount: history.length,
    })
    return
  }
  if (type === 'abort') {
    appendFileSync('aborts', 'abort\n')
    response({})
    process.exit(0)
  }
  if (type !== 'prompt') process.exit(2)
  appendFileSync('requests', JSON.stringify(message) + '\n')
  if (message === 'malformed') {
    process.stdout.write('invalid json\n')
    return
  }
  if (message === 'exit') process.exit(1)
  if (message === 'orphan') {
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'ignore'] })
    process.exit(1)
  }
  if (message === 'reject') {
    event({ type: 'response', command: type, id, success: false, error: '401 CLI_PRIVATE_DATA' })
    return
  }
  response({ disposition: 'started' })
  event({ type: 'agent_start' })
  event({ type: 'message_start', message: { role: 'assistant' } })
  if (message === 'fail' || message === 'retry') {
    assistant('', 'error', '429 CLI_PRIVATE_DATA')
    event({ type: 'agent_end', willRetry: message === 'retry' })
    if (message === 'fail') return event({ type: 'agent_settled', aborted: false })
    event({ type: 'auto_retry_start', attempt: 1 })
    event({ type: 'message_start', message: { role: 'assistant' } })
  }
  if (/^hold-[ABC]$/.test(message)) {
    delta('途中 ' + message)
    for (let attempt = 0; attempt < 600; attempt++) {
      if (existsSync('release-' + message)) break
      await pause(50)
    }
  }
  if (message === 'pause' || message === 'quit' || message === 'hang') {
    delta('書きかけ')
    if (message === 'hang') {
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 1000)
    }
    return
  }
  if (message === 'stream') {
    const record = Buffer.from(
      JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: '🐝\u2028続き' },
      }) + '\r\n',
    )
    const mid = record.indexOf('🐝') + 1
    process.stdout.write(record.subarray(0, mid))
    await pause(15)
    process.stdout.write(record.subarray(mid))
    await pause(140)
  }
  let text = '受信 ' + message
  if (message === 'こんにちは') text = 'わかりました。取りかかります。'
  if (message === 'context') text = history.join(' → ')
  if (message === 'long') text = '1行目\n\n' + '長い会話の段落です。\n\n'.repeat(65)
  if (message === 'markdown')
    text =
      '**強調**\n\n~~~ts\nconst code = 1\n~~~\n\n![非表示](https://example.invalid/picture)\n\n<script>alert(1)</script>'
  if (message === 'stream') text = '確定した本文'
  if (message === 'slow') {
    for (let i = 0; i < 10; i++) {
      delta('段落 ' + i + '\n\n')
      await pause(100)
    }
  }
  assistant(text, 'stop')
  event({ type: 'agent_end', willRetry: false })
  if (message === 'stream') await pause(150)
  writeFileSync(file, JSON.stringify([...history, message]))
  event({ type: 'agent_settled', aborted: false })
}

const input = createInterface({ input: process.stdin })
let hung = false
input.on('line', (line) => {
  if (hung) return
  const request = JSON.parse(line)
  if (request.message === 'hang') hung = true
  void receive(request)
})
