#!/usr/bin/env node
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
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

let steerScenario
const hooks = new Map()
const tools = new Map()
const responses = new Map()
function bridge(title, placeholder) {
  return new Promise((resolve) => {
    const id = 'fixture-input-' + responses.size
    responses.set(id, resolve)
    event({ type: 'extension_ui_request', method: 'input', id, title, placeholder })
  })
}

async function receive({ type, id, message, value, confirmed }) {
  const response = (data) => event({ id, type: 'response', command: type, success: true, data })
  if (type === 'extension_ui_response') {
    const respond = responses.get(id)
    responses.delete(id)
    respond?.(confirmed ?? value)
    return
  }
  if (type === 'get_available_models') {
    response({ models })
    return
  }
  if (type === 'get_state') {
    if (args.includes('-e')) {
      const extension = await import(args[args.indexOf('-e') + 1])
      extension.default({
        on: (name, callback) => hooks.set(name, callback),
        registerTool: (tool) => tools.set(tool.name, tool),
        getAllTools: () => [
          ...['read', 'edit', 'write', 'bash', 'find', 'grep', 'ls'].map((name) => ({
            name,
            sourceInfo: { source: 'builtin' },
          })),
          ...Array.from(tools.keys(), (name) => ({
            name,
            sourceInfo: { path: args[args.indexOf('-e') + 1] },
          })),
          { name: 'mcp__demo__list', sourceInfo: { source: 'builtin' } },
        ],
      })
      let installedCredential = false
      await hooks.get('session_start')(
        {},
        {
          modelRegistry: {
            runtime: {
              async setRuntimeApiKey(provider, value) {
                installedCredential = true
                assert.equal(provider, model.provider)
                if (args.includes('--fixture-no-key-api')) throw new Error('runtime unavailable')
                if (args.includes('--fixture-expect-credential')) assert.equal(value, 'hvc-fixture-saved-key')
                assert.ok(!Object.values(process.env).includes(value))
                assert.ok(!process.argv.includes(value))
                assert.equal(
                  execFileSync(
                    process.execPath,
                    ['-p', 'Object.values(process.env).includes("hvc-fixture-saved-key")'],
                    { encoding: 'utf8' },
                  ).trim(),
                  'false',
                )
              },
            },
          },
          ui: { notify: (message) => event({ type: 'extension_ui_request', method: 'notify', message }) },
        },
      )
      if (args.includes('--fixture-expect-credential')) assert.equal(installedCredential, true)
      if (hooks.has('before_provider_request'))
        appendFileSync(
          'tiers',
          JSON.stringify(hooks.get('before_provider_request')({ payload: { model: model.id } })) + '\n',
        )
    }
    response({
      sessionFile: file,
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
  if (type === 'steer') {
    appendFileSync('steers', JSON.stringify(message) + '\n')
    const queued = () => response({ disposition: 'queued' })
    const user = () =>
      event({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: message }] } })
    if (steerScenario === 'refuse')
      event({ type: 'response', command: type, id, success: false, error: 'refused' })
    else if (steerScenario === 'late-ack') user()
    else queued()
    assistant('old answer', 'stop')
    event({ type: 'queue_update', steering: [], followUp: [] })
    if (steerScenario !== 'refuse' && steerScenario !== 'lost') {
      if (steerScenario !== 'late-ack') user()
      if (steerScenario !== 'stale') {
        event({ type: 'message_start', message: { role: 'assistant' } })
        assistant('corrected answer', 'stop')
      }
    }
    writeFileSync(file, JSON.stringify([...history, message]))
    event({ type: 'agent_settled', aborted: false })
    if (steerScenario === 'late-ack') queued()
    return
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
  if (['reverse', 'queued', 'handled', 'only-event', 'wrong-id'].includes(message))
    event({ type: 'agent_start' })
  if (message === 'wrong-id')
    event({
      id: 'other',
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    })
  if (message !== 'only-event' && message !== 'wrong-id') {
    response({ disposition: message === 'queued' || message === 'handled' ? message : 'started' })
  }
  if (message !== 'only-ack') event({ type: 'agent_start' })
  if (message.startsWith('steer-')) {
    steerScenario = message.slice(6)
    return
  }
  if (message === 'only-event' || message === 'wrong-id') process.exit(1)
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
  if (message === 'pending-confirmation') {
    const ui = {
      confirm: (title, payload) =>
        new Promise((resolve) => {
          responses.set('operation', resolve)
          event({ type: 'extension_ui_request', method: 'confirm', id: 'operation', title, message: payload })
        }),
    }
    const result = await hooks.get('tool_call')({ toolName: 'read', input: { path: 'README' } }, { ui })
    text = result?.block ? 'denied' : 'approved'
  }
  if (message === 'extensions-on' || message === 'extensions-off') {
    const enabled = message === 'extensions-on'
    assert.equal(!args.includes('--no-extensions'), enabled)
    assert.equal(!args.includes('--no-mcp'), enabled)
    assert.ok(!enabled || (!args.includes('--approve') && !args.includes('--no-approve')))
    assert.ok(hooks.has('tool_call'))
    const ui = {
      confirm: (title, message) =>
        new Promise((resolve) => {
          responses.set('native-tool', resolve)
          event({ type: 'extension_ui_request', method: 'confirm', id: 'native-tool', title, message })
        }),
    }
    if (enabled) {
      const result = await hooks.get('tool_call')(
        { toolName: 'mcp__demo__list', input: { count: 1 } },
        { ui },
      )
      assert.equal(result?.block, true)
    }
  }
  if (message === 'native-tools') {
    for (const flag of [
      '--no-tools',
      '--no-context-files',
      '--no-prompt-templates',
      '--no-skills',
      '--no-approve',
    ])
      assert.ok(!args.includes(flag), flag)
    assert.ok(!args.includes('--tools'))
    const systemPromptOptions = { appendSystemPrompt: 'native instructions', selectedTools: ['grep'] }
    const result = hooks.get('before_agent_start')({
      messageType: 'user',
      systemPrompt: 'base',
      systemPromptOptions,
    })
    assert.ok(result.message.content.includes('current task state'))
    assert.equal(result.message.display, false)
    assert.equal(systemPromptOptions.appendSystemPrompt, 'native instructions\n\nrole instructions')
    delta('途中')
    event({ type: 'tool_execution_start', toolName: 'read', args: { path: 'README' } })
    event({ type: 'tool_execution_start', toolName: 'grep', args: { pattern: 'needle', path: '.' } })
  }
  if (message === 'inspect-check') {
    const inspect = tools.get('inspect')
    assert.ok(inspect)
    assert.deepEqual(
      new Set(args[args.indexOf('--tools') + 1].split(',')),
      new Set(['+read', '+find', '+grep', '+ls', '+inspect']),
    )
    assert.equal((await hooks.get('tool_call')({ toolName: 'bash' }, {})).block, true)
    assert.equal(await hooks.get('tool_call')({ toolName: 'inspect' }, {}), undefined)
    const result = await inspect.execute('test', { command: 'printf pi-ok' }, undefined, undefined, {
      ui: { input: bridge },
    })
    text = result.content[0].text
  }
  if (message === 'memory-check') {
    const tool = tools.get('hvc_read_memory')
    assert.ok(tool)
    assert.equal(args[args.indexOf('--tools') + 1], 'hvc_read_memory')
    assert.ok(args.includes('--no-mcp') && args.includes('--no-extensions'))
    const systemPromptOptions = { appendSystemPrompt: 'base' }
    const context = hooks.get('before_agent_start')({
      messageType: 'user',
      systemPrompt: 'base',
      systemPromptOptions,
    })
    assert.doesNotMatch(
      systemPromptOptions.appendSystemPrompt,
      /inbox-filters|FULL NOTE BODY|OTHER SCOPE BODY/,
    )
    assert.match(context.message.content, /inbox-filters/)
    assert.doesNotMatch(context.message.content, /FULL NOTE BODY|OTHER SCOPE BODY/)
    const gate = hooks.get('tool_call')
    for (const toolName of ['read', 'bash', 'edit', 'write'])
      assert.equal((await gate({ toolName }, {})).block, true)
    assert.equal(await gate({ toolName: tool.name }, {}), undefined)

    assistant('', 'toolUse')
    const result = await tool.execute('test', { key: 'inbox-filters', version: 1 }, undefined, undefined, {
      ui: { input: bridge },
    })
    const foreign = await bridge(tool.name, JSON.stringify({ key: 'private', version: 1 }))
    const path = await bridge(
      tool.name,
      JSON.stringify({ key: 'inbox-filters', version: 1, path: '../leak' }),
    )
    assert.equal(await bridge('unrelated', '{}'), undefined)
    text = JSON.stringify([JSON.parse(result.content[0].text), JSON.parse(foreign), JSON.parse(path)])
    event({ type: 'message_start', message: { role: 'assistant' } })
  }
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
