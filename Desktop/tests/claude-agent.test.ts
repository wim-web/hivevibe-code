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
  const start = async (options: Partial<AgentOpenOptions> = {}, retryBudgetMs?: number) => {
    const setup: AgentOpenOptions = {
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
    }
    const session = await open(setup, { retryBudgetMs })
    t.after(() => session.close())
    return session
  }
  const events = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { start, events, home, config, saved, approvals, changed, pids }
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

test('Claude review uses the native tool preset, settings, skills and configured permission mode', async (t) => {
  const f = fixture(t)
  const skill = join(f.home, '.claude', 'skills', 'inspect')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\ndescription: Inspect a project\n---\nInspect it.')
  const session = await f.start({
    readOnly: true,
    mcp: [{ name: 'example', type: 'http', url: 'http://127.0.0.1:1' }],
  })
  assert.ok(session.skills?.some(({ name }) => name === 'inspect'))
  await session.turn(turn('$inspect first', { context: 'Thread A mentions $inspect' }))
  await session.turn(turn('run shell', { context: 'Thread B' }))
  await session.close()
  const events = f.events()
  const launches = events.filter((e) => e.args)
  assert.equal(launches.length, 1)
  const args: string[] = launches[0].args
  assert.ok(args.includes('--tools=default'))
  assert.ok(args.includes('--permission-mode=auto'))
  assert.ok(args.includes('--setting-sources=user,project,local'))
  const denied = args
    .find((arg) => arg.startsWith('--disallowedTools='))
    ?.split('=')[1]
    ?.split(',')
  assert.deepEqual(new Set(denied), new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']))
  for (const flag of [
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--system-prompt-snapshot',
  ])
    assert.ok(
      args.every((arg) => !arg.startsWith(flag)),
      flag,
    )
  assert.match(JSON.stringify(events.find((e) => e.control === 'mcp_set_servers')), /example/)
  const initialize = events.find((e) => e.control === 'initialize').request.appendSystemPrompt
  assert.match(initialize, /Return the result as JSON/)
  assert.doesNotMatch(initialize, /Thread [AB]/)
  assert.deepEqual(
    events.filter((e) => e.prompt).map((e) => e.prompt),
    [
      [
        { type: 'text', text: 'Thread A mentions $inspect' },
        { type: 'text', text: '/inspect first' },
      ],
      [
        { type: 'text', text: 'Thread B' },
        { type: 'text', text: 'run shell' },
      ],
    ],
  )
  assert.deepEqual(
    events.filter((e) => e.decision).map((e) => e.decision),
    ['deny', 'allow'],
  )
  assert.deepEqual(f.approvals, [{ tool: 'Bash', details: 'pwd' }])
  assert.deepEqual(f.changed, [])
  assert.equal(f.saved.length, 1)
})

test('Claude private turns use isolated settings, disable tools and skip session persistence', async (t) => {
  const f = fixture(t)
  const session = await f.start({ privateTurn: true, permission: 'fullAccess' })
  await session.turn(turn('Check.'))
  await session.close()
  const events = f.events()
  const args: string[] = events[0].args
  assert.equal(events[0].accountEndpoint, 'http://127.0.0.1:1')
  assert.equal(events[0].unrelated, false)
  assert.equal(events.find((e) => e.decision)?.decision, 'deny')
  assert.deepEqual(f.approvals, [])
  assert.deepEqual(f.changed, [])
  for (const flag of ['--tools=', '--safe-mode', '--strict-mcp-config', '--no-session-persistence'])
    assert.ok(args.includes(flag), flag)
  assert.equal(f.saved.length, 0)
})

test('Claude delivers a steer on the live query and resumes after stopping only the next turn', async (t) => {
  const f = fixture(t)
  const session = await f.start()
  const started = Promise.withResolvers<void>()
  const run = session.turn(turn('wait', { context: 'Initial state', onActivity: () => started.resolve() }))
  await started.promise
  assert.equal(await session.steer?.({ text: 'Look again.', interrupt: true }), true)
  assert.equal((await run).text, '{"done":true}')
  assert.equal(await session.steer?.({ text: 'Too late.' }), false)

  const stop = new AbortController()
  const stopped = await session.turn(turn('wait', { signal: stop.signal, onActivity: () => stop.abort() }))
  assert.equal(stopped.text, '')
  const after = await session.turn(turn('Continue.', { context: 'Updated state' }))
  assert.equal(after.text, '{"done":true}')
  await session.close()

  const events = f.events()
  assert.equal(events.find((e) => e.prompt === 'Look again.').priority, 'now')
  assert.equal(events.filter((e) => e.args).length, 2)
  assert.ok(events.filter((e) => e.args)[1].args.includes('--resume=' + f.saved[0]))
  assert.deepEqual(events.filter((e) => e.prompt).at(-1).prompt, [
    { type: 'text', text: 'Updated state' },
    { type: 'text', text: 'Continue.' },
  ])
})

test('Claude confirms steer receipt from native delivery events', async (t) => {
  for (const correction of ['reject steer', 'lose steer', 'unconfirmed steer', 'start steer', 'echo steer']) {
    const f = fixture(t)
    const session = await f.start({}, 150)
    const started = Promise.withResolvers<void>()
    const run = session.turn(turn('wait', { onActivity: () => started.resolve() }))
    await started.promise
    let acknowledgments = 0
    const delivery = session.steer!({
      text: correction,
      interrupt: true,
      onAccepted() {
        acknowledgments++
        return true
      },
    })
    assert.equal(acknowledgments, 0)
    const uncertain = correction === 'lose steer' || correction === 'unconfirmed steer'
    if (uncertain) await assert.rejects(delivery)
    else assert.equal(await delivery, correction !== 'reject steer')
    const outcome = await run
    assert.equal(acknowledgments, Number(correction === 'start steer' || correction === 'echo steer'))
    if (correction === 'reject steer') assert.equal(outcome.text, 'Original reply')
    else if (!uncertain) assert.equal(outcome.text, '{"done":true}')
    await session.close()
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

test('Claude readOnly uses default permission mode across every configured permission and launch flag', async (t) => {
  const cases: Array<Partial<AgentOpenOptions>> = [
    { permission: 'supervised' },
    { permission: 'autoAcceptEdits' },
    { permission: 'auto' },
    { permission: 'fullAccess' },
    { permission: 'supervised', runtime: { launchArgs: '--permission-mode=auto' } },
    { permission: 'supervised', runtime: { launchArgs: '--dangerously-skip-permissions' } },
  ]
  for (const extra of cases) {
    const f = fixture(t)
    const session = await f.start({
      readOnly: true,
      ...extra,
      ...(extra.runtime && {
        runtime: {
          binaryPath: join(f.home, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
          namedClaude: true,
          home: f.config,
          env: {
            HOME: f.home,
            PATH: dirname(process.execPath) + ':/bin:/usr/bin',
            CLAUDE_TEST_LOG: join(f.home, 'protocol.jsonl'),
          },
          ...extra.runtime,
        },
      }),
    })
    await session.turn(turn('run shell'))
    await session.close()
    const args: string[] = f.events().find((e) => e.args).args
    const mode = args.find((arg) => arg.startsWith('--permission-mode='))
    assert.equal(mode, '--permission-mode=default')
  }
})

