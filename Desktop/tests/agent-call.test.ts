import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { agentCall, decodeAgentSession, encodeAgentSession } from '../src/host/agent-call.ts'
import { ConversationError, UnconfirmedStart, type Progress, type RunPolicy } from '../src/host/harness.ts'
import type { Permission } from '../src/settings.ts'

type Input = Parameters<typeof agentCall>[0]
type Reply = Parameters<typeof agentCall>[1]['reply']

const selection = { provider: 'fixture', id: 'selected', effort: 'low', fast: false }

function fixture(t: TestContext, permission: Permission = 'full') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'hvc-agent-call-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const abort = new AbortController()
  const updates: Progress[] = []
  const input: Input = {
    prompt: 'fixture user',
    signal: abort.signal,
    session: undefined,
    options: { permission, files: [] },
    scope: { role: 'task', project: root },
    progress: (event) => updates.push(event),
  }
  const run = (reply: Reply, policy?: RunPolicy, tools = true) =>
    agentCall({ ...input, policy }, { root, selection, tools, reply })
  const note = join(root, 'note.txt')
  writeFileSync(note, 'before')
  return { root, abort, updates, input, run, note }
}

function toolRequest(prompt: string, tool: string, input: unknown, nonce?: string) {
  const hvcTool = nonce ?? /"hvcTool":"([a-f0-9-]+)"/.exec(prompt)?.[1]
  assert.ok(hvcTool)
  return JSON.stringify({ hvcTool, tool, input })
}

test('an authorized edit uses the exact approved arguments and saves only conversation turns', async (t) => {
  const { run, root, note, updates, input } = fixture(t)
  const args = { path: 'note.txt', oldText: 'before', newText: 'after' }
  let starts = 0
  const children: number[] = []
  let calls = 0
  let nonce = ''
  input.options?.files.push({ type: 'text', name: 'source.md', data: 'attached text' })
  input.session = encodeAgentSession([{ user: 'prior question', assistant: 'prior answer' }])
  const session = await run(
    async (text, start) => {
      start(7000 + calls)
      for (const expected of [
        'fixture private instructions',
        'prior question',
        'prior answer',
        'fixture user',
        'attached text',
      ])
        assert.ok(text.includes(expected))
      if (calls++ === 0) {
        assert.equal(readFileSync(note, 'utf8'), 'before')
        const request = toolRequest(text, 'edit', args)
        nonce = JSON.parse(request).hvcTool
        return request
      }
      assert.match(text, /"result":\{"ok":true\}/)
      assert.equal(readFileSync(note, 'utf8'), 'after')
      return 'fixture answer'
    },
    {
      system: 'fixture private instructions',
      readOnly: false,
      directory: root,
      started: () => starts++,
      spawned: (pid) => children.push(pid),
      authorize: async (tool, directory, payload, signal, model) => {
        assert.equal(tool, 'edit')
        assert.equal(directory, root)
        assert.equal(payload, JSON.stringify(args))
        assert.equal(signal, input.signal)
        assert.equal(model, selection)
        return starts === 1
      },
    },
  )
  assert.equal(starts, 1)
  assert.deepEqual(children, [7000, 7001])
  assert.deepEqual(updates, [{ type: 'reply', text: 'fixture answer', model: selection.id }])
  const saved = Buffer.from(session).toString()
  for (const text of [nonce, 'oldText', 'private instructions', '"result"']) assert.ok(!saved.includes(text))
  assert.deepEqual(decodeAgentSession(session), [
    { user: 'prior question', assistant: 'prior answer' },
    { user: 'fixture user\n\n添付ファイル source.md\nattached text', assistant: 'fixture answer' },
  ])
  input.session = session
  await run(async (text, start) => {
    start()
    assert.match(text, /fixture answer/)
    return 'follow-up'
  })
})

test('a denied write leaves the file unchanged and returns only the final answer', async (t) => {
  const { run, note, updates } = fixture(t)
  let calls = 0
  let approvals = 0
  await run(
    async (text, start) => {
      start()
      if (calls++ === 0) return toolRequest(text, 'write', { path: 'note.txt', content: 'after' })
      assert.match(text, /Action denied/)
      return 'The write was denied.'
    },
    {
      system: '',
      readOnly: false,
      authorize: async () => {
        approvals++
        return false
      },
    },
  )
  assert.equal(approvals, 1)
  assert.equal(readFileSync(note, 'utf8'), 'before')
  assert.deepEqual(
    updates.map((event) => event.text),
    ['The write was denied.'],
  )
})

test(
  'inspection can run tests but cannot change project files',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { run, note, root } = fixture(t)
    writeFileSync(
      join(root, 'test.cjs'),
      'require("node:assert").equal(require("node:fs").readFileSync("note.txt","utf8"),"before"); console.log("unit ok")',
    )
    const commands = [
      'node test.cjs',
      'echo changed > note.txt',
      'rm note.txt',
      'touch "$TMPDIR/probe" && echo temp-ok',
    ]
    let i = 0
    const approved: string[] = []
    await run(
      async (text, start) => {
        start()
        assert.match(text, /inspect .*command/)
        if (i < commands.length) return toolRequest(text, 'inspect', { command: commands[i++] })
        const trace = JSON.parse(text.split('\n').at(-1)!)
        assert.deepEqual(
          trace.map((x: { result: { ok: boolean } }) => x.result.ok),
          [true, false, false, true],
        )
        assert.match(trace[0].result.output, /unit ok/)
        assert.match(trace[3].result.output, /temp-ok/)
        return 'テストしました'
      },
      {
        system: '',
        readOnly: true,
        authorize: async (tool) => {
          approved.push(tool)
          return true
        },
      },
    )
    assert.deepEqual(
      approved,
      commands.map(() => 'inspect'),
    )
    assert.equal(readFileSync(note, 'utf8'), 'before')
  },
)

test('read-only work may read a regular file but cannot edit, write or run unrestricted bash', async (t) => {
  const { run, note } = fixture(t)
  writeFileSync(note, 'scope fixture data')
  const calls = [
    ['read', { path: 'note.txt' }],
    ['write', { path: 'note.txt', content: 'after' }],
    ['edit', { path: 'note.txt', oldText: 'scope fixture data', newText: 'after' }],
    ['bash', { command: 'printf "unexpected" > note.txt' }],
  ] as const
  let i = 0
  const approved: string[] = []
  await run(
    async (text, start) => {
      start()
      const call = calls[i++]
      if (call) return toolRequest(text, call[0], call[1])
      assert.match(text, /scope fixture data/)
      assert.equal((text.match(/Action denied/g) ?? []).length, 3)
      return 'Read the fixture.'
    },
    {
      system: '',
      readOnly: true,
      authorize: async (tool) => {
        approved.push(tool)
        return true
      },
    },
  )
  assert.deepEqual(approved, ['read'])
  assert.equal(readFileSync(note, 'utf8'), 'scope fixture data')
})

test('invalid paths and symbolic links never reach the approval mechanism', async (t) => {
  const { run, root, note } = fixture(t)
  symlinkSync(note, join(root, 'link.txt'))
  for (const path of ['../note.txt', 'folder/../note.txt', '/note.txt', 'link.txt']) {
    let calls = 0
    let approvals = 0
    await run(
      async (text, start) => {
        start()
        if (calls++ === 0) return toolRequest(text, 'write', { path, content: 'after' })
        assert.match(text, /"ok":false/)
        return 'No action taken.'
      },
      {
        system: '',
        readOnly: false,
        authorize: async () => {
          approvals++
          return true
        },
      },
    )
    assert.equal(approvals, 0)
    assert.equal(readFileSync(note, 'utf8'), 'before')
  }
})

test('replacing the approved target while approval is pending prevents the write', async (t) => {
  const { run, root, note } = fixture(t)
  const original = join(root, 'original.txt')
  let calls = 0
  await run(
    async (text, start) => {
      start()
      if (calls++ === 0) return toolRequest(text, 'write', { path: 'note.txt', content: 'after' })
      assert.match(text, /"ok":false/)
      return 'No action taken.'
    },
    {
      system: '',
      readOnly: false,
      authorize: async () => {
        renameSync(note, original)
        writeFileSync(note, 'new fixture')
        return true
      },
    },
  )
  assert.equal(readFileSync(original, 'utf8'), 'before')
  assert.equal(readFileSync(note, 'utf8'), 'new fixture')
})

for (const [permission, tools] of [
  ['chat', true],
  ['full', false],
] as const) {
  test('scoped memory is available when local tools are disabled (' + permission + ')', async (t) => {
    const { run, note } = fixture(t, permission)
    let i = 0
    let reads = 0
    let approvals = 0
    const session = await run(
      async (text, start) => {
        start()
        if (i++ === 0) return toolRequest(text, 'hvc_read_memory', { key: 'example', version: 2 })
        if (i === 2) return toolRequest(text, 'write', { path: 'note.txt', content: 'after' })
        assert.match(text, /scoped private detail/)
        assert.match(text, /Action denied/)
        return 'Scoped answer.'
      },
      {
        system: '',
        readOnly: false,
        authorize: async () => {
          approvals++
          return true
        },
        readMemory: (target) => {
          reads++
          assert.deepEqual(target, { key: 'example', version: 2 })
          return {
            ok: true,
            detail: {
              key: 'example',
              version: 2,
              status: 'decision',
              topic: 'A note',
              text: 'scoped private detail',
            },
          }
        },
      },
      tools,
    )
    assert.equal(reads, 1)
    assert.equal(approvals, 0)
    assert.equal(readFileSync(note, 'utf8'), 'before')
    assert.ok(!Buffer.from(session).toString().includes('scoped private detail'))
  })
}

test('cancelling while approval is pending prevents the edit even if approval arrives later', async (t) => {
  const { run, note, abort, updates } = fixture(t)
  const permit = Promise.withResolvers<boolean>()
  const requested = Promise.withResolvers<void>()
  const pending = run(
    async (text, start) => {
      start()
      return toolRequest(text, 'write', { path: 'note.txt', content: 'after' })
    },
    {
      system: '',
      readOnly: false,
      authorize: async () => {
        requested.resolve()
        return permit.promise
      },
    },
  )
  await requested.promise
  abort.abort()
  await assert.rejects(pending, ConversationError)
  permit.resolve(true)
  await Promise.resolve()
  assert.equal(readFileSync(note, 'utf8'), 'before')
  assert.deepEqual(updates, [])
})

test('forged or multi-action requests are rejected before requesting approval', async (t) => {
  const { run } = fixture(t)
  let approvals = 0
  const policy = {
    system: '',
    readOnly: false,
    authorize: async () => {
      approvals++
      return true
    },
  }
  await assert.rejects(
    run(async (text, start) => {
      start()
      return toolRequest(text, 'write', { path: 'note.txt', content: 'after' }, 'different-turn')
    }, policy),
    ConversationError,
  )
  await assert.rejects(
    run(async (text, start) => {
      start()
      return (
        toolRequest(text, 'read', { path: 'note.txt' }) +
        '\n' +
        toolRequest(text, 'read', { path: 'note.txt' })
      )
    }, policy),
    ConversationError,
  )
  assert.equal(approvals, 0)
})

test('unsupported media and foreign sessions are rejected before calling the provider', async (t) => {
  const { run, input } = fixture(t)
  const unreachable = async () => {
    assert.fail('provider should not be called')
  }
  input.session = Buffer.from('{"type":"session"}\n{"type":"message"}\n')
  assert.equal(decodeAgentSession(input.session), undefined)
  await assert.rejects(run(unreachable), ConversationError)
  input.session = undefined
  input.options?.files.push({ name: 'example.png', type: 'image/png', data: 'aQ==' })
  await assert.rejects(run(unreachable), ConversationError)
})

test('provider diagnostics are private and completion requires an acknowledged start', async (t) => {
  const { run, updates } = fixture(t)
  await assert.rejects(
    run(async () => {
      throw new Error('provider stderr with secret fixture data')
    }),
    (error: unknown) => error instanceof ConversationError && !error.message.includes('secret fixture data'),
  )
  await assert.rejects(
    run(async () => 'unacknowledged'),
    UnconfirmedStart,
  )
  assert.deepEqual(updates, [])
})
