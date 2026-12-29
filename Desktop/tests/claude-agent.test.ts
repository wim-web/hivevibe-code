import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { open } from '../src/host/agents/claude-agent.ts'
import type {
  AgentHost,
  AgentOpenOptions,
  ApprovalRequest,
  TurnInput,
} from '../src/host/agents/agent-adapter.ts'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hvc-claude-sdk-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const binary = join(home, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
  mkdirSync(dirname(binary), { recursive: true })
  const config = join(home, 'account')
  mkdirSync(config)
  writeFileSync(
    join(config, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        UNRELATED_CONFIG_VALUE: 'excluded',
      },
    }),
  )
  copyFileSync(new URL('./fixtures/claude-sdk-cli.mjs', import.meta.url), binary)
  chmodSync(binary, 0o700)
  const log = join(home, 'protocol.jsonl')
  const saved: string[] = []
  const approvals: ApprovalRequest[] = []
  const changed: string[] = []
  const pids: number[] = []
  const host = {
    saveSession: (id: string) => saved.push(id),
    approve: async (request: ApprovalRequest) => {
      approvals.push(request)
      return true
    },
    ask: async () => ({ status: 'cancelled' }),
    notice() {},
    contextUsage() {},
    contextCompaction() {},
    resumeCompactionDismissed() {},
    contextWindow() {},
    subagent() {},
    subagentMessage() {},
    subagentActivity() {},
    backgroundTasks() {},
  } satisfies AgentHost
  const start = async (options: Partial<AgentOpenOptions> = {}) => {
    const session = await open({
      cwd: home,
      model: 'claude-opus',
      effort: 'high',
      modelOptions: { fastMode: true },
      permission: 'auto',
      instructions: 'Return the result as JSON.',
      host,
      runtime: {
        binaryPath: binary,
        namedClaude: true,
        home: config,
        env: {
          HOME: home,
          PATH: dirname(process.execPath) + ':/bin:/usr/bin',
          CLAUDE_TEST_LOG: log,
          ANTHROPIC_NEW_KEY: 'fixture',
          ANTHROPIC_API_KEY: 'fixture',
          CLAUDE_SECURESTORAGE_CONFIG_DIR: '/other',
        },
      },
      spawned: (pid) => pids.push(pid),
      onFileChange: (path) => changed.push(path),
      ...options,
    })
    t.after(() => session.close())
    return session
  }
  const events = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { start, events, config, saved, approvals, changed, pids }
}

const turn = (text: string, extra?: Partial<TurnInput>): TurnInput => ({
  text,
  signal: AbortSignal.timeout(10_000),
  onText() {},
  onActivity() {},
  ...extra,
})

test('Claude streams native SDK events, approves tools and resumes the saved conversation', async (t) => {
  const f = fixture(t)
  const session = await f.start()
  const progress: string[] = [],
    activity: string[] = []
  const outcome = await session.turn(
    turn('Raw user input.', {
      onText: (text) => progress.push(text),
      onActivity: (label) => activity.push(label),
    }),
  )
  assert.deepEqual(outcome, { text: '{"done":true}' })
  assert.ok(progress.includes('Inspecting the request.'))
  assert.deepEqual(activity, ['work.txt'])
  assert.deepEqual(f.approvals, [{ tool: 'Write', details: 'work.txt' }])
  assert.deepEqual(f.changed, ['work.txt'])
  await session.close()
  const resumed = await f.start({ session: f.saved[0] })
  await resumed.turn(turn('Continue.'))
  await resumed.close()
  const launches = f.events().filter((e) => e.args)
  assert.equal(launches.length, 2)
  const value = (args: string[], flag: string) =>
    args.find((arg) => arg.startsWith(flag + '='))?.slice(flag.length + 1)
  assert.deepEqual(
    f
      .events()
      .filter((e) => e.prompt)
      .map((e) => e.prompt),
    ['Raw user input.', 'Continue.'],
  )
  assert.equal(value(launches[0].args, '--permission-mode'), 'auto')
  assert.equal(value(launches[0].args, '--effort'), 'high')
  assert.equal(JSON.parse(launches[0].args[launches[0].args.indexOf('--settings') + 1]).fastMode, true)
  assert.match(
    f.events().find((e) => e.control === 'initialize').request.appendSystemPrompt,
    /Return the result as JSON\./,
  )
  assert.equal(value(launches[0].args, '--session-id'), f.saved[0])
  assert.equal(value(launches[1].args, '--resume'), f.saved[0])
  assert.equal(launches[0].config, f.config)
  assert.deepEqual(launches[0].leaked, [])
  assert.equal(f.pids.length, 2)
})

test('Claude review and private turns enforce their restricted tool sets', async (t) => {
  for (const privateTurn of [false, true]) {
    const f = fixture(t)
    const session = await f.start({ readOnly: !privateTurn, privateTurn, permission: 'fullAccess' })
    await session.turn(turn('Check.'))
    await session.close()
    const events = f.events()
    const args: string[] = events[0].args
    assert.equal(events[0].accountEndpoint, 'http://127.0.0.1:1')
    assert.equal(events[0].unrelated, false)
    assert.equal(events.find((e) => e.decision)?.decision, 'deny')
    assert.deepEqual(f.approvals, [])
    assert.deepEqual(f.changed, [])
    const tools = args.find((arg) => arg.startsWith('--tools='))?.slice('--tools='.length)
    assert.equal(tools, privateTurn ? '' : 'Read,Glob,Grep,AskUserQuestion')
    assert.ok(args.includes('--safe-mode'))
    assert.ok(args.includes('--strict-mcp-config'))
    assert.equal(args.includes('--no-session-persistence'), privateTurn)
    assert.equal(f.saved.length, privateTurn ? 0 : 1)
  }
})

test('an aborted open signal stops Claude before launching a process', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.start({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual(f.pids, [])
})

test('revoking an open Claude session stops an active turn and its process', async (t) => {
  const f = fixture(t)
  const access = new AbortController()
  const session = await f.start({ signal: access.signal })
  const result = await session.turn(turn('wait', { onActivity: () => access.abort() }))
  assert.ok(access.signal.aborted)
  assert.equal(result.text, '')
  await session.close()
  assert.equal(f.pids.length, 1)
  assert.throws(() => process.kill(f.pids[0]!, 0), { code: 'ESRCH' })
})
