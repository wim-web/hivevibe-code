import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { open, turnPermissions } from '../src/host/agents/codex-agent.ts'
import type { AgentOpenOptions, AgentSession } from '../src/host/agents/agent-adapter.ts'

function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codex-app-server-'))
  const cwd = join(root, 'project')
  const binaryPath = join(root, 'codex')
  const log = join(root, 'rpc')
  mkdirSync(cwd)
  const script = join(import.meta.dirname, 'fixtures/codex-app-server.ts')
  writeFileSync(
    binaryPath,
    '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' "$@"\n',
    { mode: 0o700 },
  )
  writeFileSync(log, '')
  const trace = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  const approvals: string[] = [],
    sessions: string[] = [],
    files: string[] = [],
    pids: number[] = []
  const controller = new AbortController()
  let agent: AgentSession | undefined
  t.after(async () => {
    await agent?.close()
    rmSync(root, { recursive: true, force: true })
  })
  const host: AgentOpenOptions['host'] = {
    saveSession: (id) => sessions.push(id),
    approve: async (approval) => {
      approvals.push(approval.tool)
      return true
    },
    ask: async () => ({ status: 'answered', answers: [{ questionID: '1', text: 'Yes' }] }),
    notice() {},
    contextUsage() {},
    contextCompaction() {},
    resumeCompactionDismissed() {},
    contextWindow() {},
    subagent() {},
    subagentMessage() {},
    subagentActivity() {},
    backgroundTasks() {},
  }
  return {
    trace,
    approvals,
    sessions,
    files,
    pids,
    controller,
    request: (method: string) => trace().find((row) => row.method === method)?.params,
    start: async (options: Partial<AgentOpenOptions> = {}) =>
      (agent = await open({
        cwd,
        model: 'gpt-test',
        permission: 'autoAcceptEdits',
        instructions: 'HVC role.',
        signal: controller.signal,
        host,
        runtime: { binaryPath, env: { HOME: root, PATH: '/usr/bin:/bin', CODEX_TEST_LOG: log, ...env } },
        mcp: [{ name: 'hvc_editor', type: 'http', url: 'http://127.0.0.1:1/mcp' }],
        onFileChange: (file) => files.push(file),
        spawned: (pid) => pids.push(pid),
        ...options,
      })),
  }
}
const turn = (agent: AgentSession, signal: AbortSignal) =>
  agent.turn({ text: 'Raw user message.', signal, onActivity() {}, onText() {} })

test('Codex starts an app-server thread, sends separate instructions and user text, and forwards completed edits', async (t) => {
  const f = fixture(t)
  const result = await turn(await f.start(), f.controller.signal)
  const start = f.request('thread/start'),
    input = f.request('turn/start')
  assert.equal(f.trace()[0].args[0], 'app-server')
  assert.match(start.developerInstructions, /^User config\.[\s\S]*wait_agent[\s\S]*HVC role\.$/)
  assert.deepEqual(f.sessions, ['new-session'])
  assert.deepEqual(f.pids, [f.trace()[0].pid])
  assert.deepEqual(f.files, ['a.ts', 'b.ts'])
  assert.deepEqual(input.input, [{ type: 'text', text: 'Raw user message.', text_elements: [] }])
  assert.equal(input.sandboxPolicy.type, 'workspaceWrite')
  assert.equal(result.progress, 'Working.')
  assert.deepEqual(JSON.parse(result.text).questions, { answers: { q1: { answers: ['Yes'] } } })
  assert.deepEqual(f.approvals, ['bash', 'edit', 'network access', 'app access'])
})

test('Codex resumes with HVC instructions when reading config fails', async (t) => {
  const f = fixture(t, { CODEX_TEST_UNREADABLE: '1' })
  await turn(await f.start({ session: 'saved-session' }), f.controller.signal)
  assert.equal(f.request('turn/start').threadId, 'saved-session')
  assert.match(f.request('thread/resume').developerInstructions, /wait_agent[\s\S]*HVC role\.$/)
  assert.equal(f.request('thread/inject_items').items[0].role, 'developer')
  assert.equal(f.request('thread/inject_items').items[0].content[0].text, 'HVC role.')
  assert.equal(f.request('thread/start'), undefined)
})

test('read-only threads always deny elevations and disable configured MCP and plugins', async (t) => {
  const f = fixture(t)
  const result = await turn(
    await f.start({ readOnly: true, permission: 'fullAccess', session: 'saved-session' }),
    f.controller.signal,
  )
  const start = f.request('thread/resume'),
    input = f.request('turn/start')
  assert.ok(f.trace()[0].args.includes('features.plugins=false'))
  assert.equal(start.sandbox, 'read-only')
  assert.equal(start.approvalPolicy, 'never')
  assert.deepEqual(start.config.mcp_servers, { editor: { enabled: false } })
  assert.equal(start.config['mcp_servers.hvc_editor'], undefined)
  assert.equal(input.approvalPolicy, 'never')
  assert.deepEqual(input.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.deepEqual(f.approvals, [])
  const { command, edit, permissions, app } = JSON.parse(result.text)
  assert.deepEqual([command, edit], [{ decision: 'decline' }, { decision: 'decline' }])
  assert.deepEqual(permissions, { permissions: {}, scope: 'turn' })
  assert.equal(app.action, 'cancel')
})

test('an internal turn starts a fresh isolated ephemeral thread', async (t) => {
  const f = fixture(t)
  const result = await turn(
    await f.start({ privateTurn: true, session: 'ignore-this', permission: 'fullAccess' }),
    f.controller.signal,
  )
  const start = f.request('thread/start')
  assert.equal(start.isolatedDynamicTools, true)
  assert.equal(start.ephemeral, true)
  assert.deepEqual(start.environments, [])
  assert.deepEqual(start.dynamicTools, [])
  assert.equal(f.request('thread/resume'), undefined)
  assert.deepEqual(f.request('turn/start').environments, [])
  assert.equal(f.request('turn/start').approvalPolicy, 'never')
  assert.deepEqual(f.approvals, [])
  assert.deepEqual(JSON.parse(result.text).questions, { answers: {} })
  assert.deepEqual(f.sessions, [])
})

test('a server without confirmed tool isolation receives no private turn input', async (t) => {
  const f = fixture(t, { CODEX_TEST_OLD_SERVER: '1' })
  const agent = await f.start({ privateTurn: true })
  await assert.rejects(turn(agent, f.controller.signal), /cannot start an isolated/)
  assert.equal(f.request('turn/start'), undefined)
})

test('read-only setup stops when Codex cannot identify configured servers', async (t) => {
  const f = fixture(t, { CODEX_TEST_UNREADABLE: '1' })
  await assert.rejects(f.start({ readOnly: true }), /configured Codex tools/)
  assert.equal(f.request('thread/start'), undefined)
})

for (const blocked of ['initialize', 'config/read', 'thread/resume']) {
  test('abort reaps the app-server while waiting for ' + blocked, { timeout: 3000 }, async (t) => {
    const f = fixture(t, { CODEX_TEST_HANG: blocked })
    const opening = f.start({ session: 'saved' })
    const rejected = assert.rejects(opening)
    while (!f.trace().some((row) => row.method === blocked)) await delay(10)
    f.controller.abort()
    await rejected
    assert.throws(() => process.kill(f.trace()[0].pid, 0), { code: 'ESRCH' })
  })
}

test('normal permission modes retain the production turn policies', () => {
  assert.equal(turnPermissions('supervised').approvalPolicy, 'untrusted')
  assert.equal(turnPermissions('auto').approvalsReviewer, 'auto_review')
  assert.equal(turnPermissions('fullAccess').sandboxPolicy.type, 'dangerFullAccess')
})
