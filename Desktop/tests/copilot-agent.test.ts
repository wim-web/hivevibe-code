import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentHost, AgentOpenOptions, ApprovalRequest, Question, TurnInput } from '../src/host/agents/agent-adapter.ts'
import { open } from '../src/host/agents/copilot-agent.ts'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hvc-copilot-acp-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  const binaryPath = join(home, 'copilot')
  copyFileSync(new URL('./fixtures/copilot-acp.mjs', import.meta.url), binaryPath)
  chmodSync(binaryPath, 0o700)
  const log = join(home, 'protocol.jsonl')
  const saved: string[] = [], edits: string[] = [], pids: number[] = []
  const approvals: ApprovalRequest[] = [], questions: Question[][] = []
  const account = join(home, 'account')
  const runtime = { binaryPath, home: account,
    env: { HOME: home, PATH: dirname(process.execPath) + ':/bin:/usr/bin', COPILOT_TEST_LOG: log } }
  const host: AgentHost = {
    saveSession: (id) => saved.push(id),
    async approve(card) { approvals.push(card); return true },
    async ask(q) { questions.push(q); return { status: 'answered', answers: [{ questionID: '1', selected: ['Tokyo'] }] } },
    notice() {}, contextUsage() {}, contextCompaction() {}, resumeCompactionDismissed() {},
    contextWindow() {}, subagent() {}, subagentMessage() {}, subagentActivity() {}, backgroundTasks() {},
  }
  const start = async (options?: Partial<AgentOpenOptions>) => {
    const agent = await open({ runtime, cwd, host, model: 'fixture-model', effort: 'high',
      permission: 'supervised', instructions: 'Return JSON.', spawned: (pid) => pids.push(pid),
      onFileChange: (path) => edits.push(path), ...options })
    t.after(() => agent.close())
    return agent
  }
  const frames = () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const params = (method: string) => frames().filter((f) => f.method === method).map((f) => f.params)
  return { start, frames, params, account, cwd, runtime, pids, saved, edits, approvals, questions }
}

function input(text: string, extra?: Partial<TurnInput> & { context?: string }) {
  return { text, signal: AbortSignal.timeout(7500), onActivity() {}, onText() {}, ...extra }
}

test('Copilot keeps its account, working directory, selected model, and session across turns and reloads', async (t) => {
  const f = fixture(t)
  const agent = await f.start({ mcp: [{ name: 'memory', type: 'http', url: 'http://127.0.0.1:9' }] })
  const stream: string[] = [], activity: string[] = []
  const result = await agent.turn(input('edit', { context: 'current task',
    onText: (text) => stream.push(text), onActivity: (label) => activity.push(label) }))
  assert.deepEqual(result, { text: '{"done":true}', progress: 'Inspecting the request.' })
  assert.deepEqual(stream, ['Inspecting the request.', '{"done":', '{"done":true}'])
  assert.deepEqual(activity, ['work.txt'])
  assert.deepEqual(f.edits, ['work.txt'])
  assert.equal(f.approvals[0]?.tool, 'edit')
  assert.equal((await agent.turn(input('second'))).text, 'Reply to second')
  assert.deepEqual(f.saved, ['saved-copilot-session'])
  const [start] = f.frames()
  assert.deepEqual(start.args, ['--acp'])
  assert.equal(start.home, f.account)
  assert.equal(start.cwd, realpathSync(f.cwd))
  assert.deepEqual(f.pids, [start.pid])
  assert.equal(f.params('session/new')[0].mcpServers[0].name, 'memory')
  assert.deepEqual(f.params('session/set_config_option').map((p) => [p.configId, p.value]),
    [['model', 'fixture-model'], ['effort', 'high'], ['allow_all', 'off']])
  const [first, second] = f.params('session/prompt')
  assert.equal(first.prompt[0].text, 'edit')
  assert.match(first.prompt[1].text, /Return JSON\./)
  assert.equal(first.prompt[2].text, 'current task')
  assert.deepEqual(second.prompt, [{ type: 'text', text: 'second' }])
  await agent.close()
  const resumed = await f.start({ session: f.saved[0], model: 'auto', permission: 'auto' })
  assert.equal((await resumed.turn(input('third'))).text, 'Reply to third')
  assert.equal(f.params('session/load')[0].sessionId, 'saved-copilot-session')
  assert.equal(f.params('session/new').length, 1)
  assert.deepEqual(f.params('session/set_config_option').slice(-3).map((p) => p.value), ['auto', 'high', 'auto'])
})

test('Copilot bridges native form answers and steering receipts', async (t) => {
  const f = fixture(t)
  const agent = await f.start()
  assert.deepEqual(f.params('initialize')[0].clientCapabilities.elicitation, { form: {} })
  assert.deepEqual(JSON.parse((await agent.turn(input('question'))).text), { action: 'accept', content: { city: 'TYO' } })
  assert.equal(f.questions[0]?.[0]?.prompt, 'Select a city.')
  assert.equal(f.questions[0]?.[0]?.options?.[0]?.label, 'Tokyo')
  const waiting = Promise.withResolvers<void>()
  const reply = agent.turn(input('wait', { onText: () => waiting.resolve() }))
  await waiting.promise
  let previous = ''
  assert.equal(await agent.steer?.({ text: 'new direction', onAccepted: (text) => { previous = text; return true } }), true)
  assert.equal(previous, 'Waiting.')
  assert.deepEqual(await reply, { text: 'Received new direction' })
})

test('read-only research uses native search and shell while refusing explicit edits, and private turns disable tools', async (t) => {
  const f = fixture(t)
  const readOnly = await f.start({ readOnly: true, permission: 'fullAccess' })
  assert.deepEqual(f.frames()[0].args, ['--acp', '--deny-tool=write'])
  assert.equal((await readOnly.turn(input('read'))).text, '{"done":true}')
  assert.equal((await readOnly.turn(input('execute'))).text, '{"done":true}')
  assert.equal((await readOnly.turn(input('edit'))).text, '{"denied":true}')
  assert.deepEqual(f.approvals.map((card) => card.tool), ['bash'])
  assert.deepEqual(f.edits, [])
  await readOnly.close()
  const privateAgent = await f.start({ privateTurn: true, permission: 'fullAccess', session: 'should-not-load' })
  assert.ok(f.frames().filter((e) => e.args).at(-1).args.includes('--no-ask-user'))
  assert.equal((await privateAgent.turn(input('read'))).text, '{"denied":true}')
  assert.deepEqual(JSON.parse((await privateAgent.turn(input('question'))).text), { action: 'cancel' })
  await privateAgent.close()
  assert.deepEqual(f.params('session/load'), [])
  assert.deepEqual(f.params('session/delete'), [{ sessionId: 'saved-copilot-session' }])
})

test('Copilot stops a pending turn and releases the CLI when the session ends, including during initialization', async (t) => {
  const f = fixture(t)
  const lifetime = new AbortController()
  const agent = await f.start({ signal: lifetime.signal })
  const cancel = new AbortController()
  const reply = await agent.turn(input('wait', { signal: cancel.signal, onText: () => cancel.abort() }))
  assert.equal(reply.text, 'Waiting.')
  assert.equal(f.params('session/cancel').length, 1)
  assert.equal((await agent.turn(input('again'))).text, 'Reply to again')
  lifetime.abort()
  await agent.close()
  assert.throws(() => process.kill(f.pids[0]!, 0))
  const before = new AbortController()
  let started = 0
  await assert.rejects(f.start({ signal: before.signal,
    runtime: { ...f.runtime, env: { ...f.runtime.env, COPILOT_TEST_HANG: 'initialize' } },
    spawned(pid) { started = pid; setImmediate(() => before.abort()) } }))
  assert.ok(started)
  assert.throws(() => process.kill(started, 0))
})

test('Copilot stops before prompting when the requested model disappears', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.start({ model: 'missing' }), /Unsupported model/)
  assert.deepEqual(f.params('session/prompt'), [])
})
