import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseProposal, roleInstructions } from '../src/host/proposals.ts'

test('only a whole role-appropriate decision can route a submitted message', () => {
  const transfer = {
    hvc: 'delegate',
    targets: [
      {
        project: '/dev/HVC',
        goal: 'README',
        conditions: 'PNG と JPEG',
        known: '',
        open: '',
        access: 'write',
        review: 'none',
      },
    ],
  }
  const encoded = JSON.stringify(transfer)
  assert.deepEqual(parseProposal('assistant', encoded), transfer)
  assert.deepEqual(parseProposal('assistant', '提案 ' + encoded), { hvc: 'answer', text: '提案 ' + encoded })
  for (const role of ['task', 'work', 'review', 'coordinator', 'plan', 'summary', 'final'] as const) {
    assert.throws(() => parseProposal(role, encoded))
  }
  for (const targets of [
    [],
    [transfer.targets[0], transfer.targets[0]],
    [{ ...transfer.targets[0], access: 'full' }],
  ]) {
    assert.throws(() => parseProposal('assistant', JSON.stringify({ ...transfer, targets })))
  }
})

test('ordinary Markdown passes through each reporting role without inventing verification', () => {
  const markdown = '## 結果\n\n```ts\nconst example = { value: 1 }\n```\n'
  for (const role of ['assistant', 'coordinator', 'task', 'plan', 'final'] as const) {
    assert.deepEqual(parseProposal(role, markdown), { hvc: 'answer', text: markdown })
  }
  for (const role of ['work', 'review'] as const) {
    assert.deepEqual(parseProposal(role, markdown), {
      hvc: 'work',
      status: 'complete',
      text: markdown,
      checked: '',
      unverified: '',
    })
  }
  assert.deepEqual(parseProposal('summary', markdown), { hvc: 'summary', text: markdown })
  assert.throws(() => parseProposal('assess', markdown))
  const example = '{"hvc":"answer","text":"例"}\n\n上記の JSON を使います。'
  assert.deepEqual(parseProposal('assistant', example), { hvc: 'answer', text: example })
  assert.deepEqual(parseProposal('assistant', '~~~json\n{"hvc":"answer","text":"応答"}\n~~~'), {
    hvc: 'answer',
    text: '応答',
  })
})

test('role instructions distinguish Markdown replies from state changes', () => {
  const instructions = roleInstructions('assistant', '非公開の設定', '記憶の索引')
  assert.match(instructions, /Markdown/)
  assert.match(instructions, /非公開の設定/)
  assert.match(instructions, /記憶の索引/)
  assert.match(instructions, /"hvc":"delegate"/)
  assert.doesNotMatch(instructions, /直接の返事は \{/)
  const review = roleInstructions('review')
  assert.match(review, /Markdown/)
  assert.match(review, /findings/)
})

test('work reports need evidence, approvals cannot be issued by a model, and a choice needs impacts', () => {
  assert.throws(() =>
    parseProposal(
      'work',
      JSON.stringify({ hvc: 'work', status: 'complete', text: '完了', checked: '', unverified: '' }),
    ),
  )
  assert.throws(() =>
    parseProposal('plan', JSON.stringify({ hvc: 'plan', actions: [{ kind: 'approve', id: 'x' }] })),
  )
  assert.throws(() =>
    parseProposal(
      'plan',
      JSON.stringify({ hvc: 'plan', actions: [{ kind: 'ask', situation: '衝突', choices: ['one', 'two'] }] }),
    ),
  )
  const report = {
    hvc: 'work',
    status: 'complete',
    text: '更新',
    checked: '両方の見出しを確認',
    unverified: '実機未確認',
  }
  assert.deepEqual(parseProposal('work', JSON.stringify(report)), report)
})

test('Pi isolates the host decision prompt and keeps review and chat tool restrictions', async () => {
  const { policy } = await import('../src/host/pi-policy.ts')
  const instructions = "改行\nと ' 記号を含む指示"
  for (const permission of ['chat', 'ask', 'edit', 'full'] as const) {
    for (const readOnly of [true, false]) {
      const handlers: Record<string, Function> = {}
      const compiled = await import(
        'data:text/javascript,' +
          encodeURIComponent(policy(permission, false, { system: instructions, readOnly }))
      )
      compiled.default({
        on: (name: string, fn: Function) => {
          handlers[name] = fn
        },
      })
      const systemPromptOptions = { appendSystemPrompt: '役割' }
      handlers.before_agent_start!({ systemPromptOptions })
      assert.equal(systemPromptOptions.appendSystemPrompt, '役割\n\n' + instructions)
      for (const toolName of ['read', 'edit', 'write', 'bash']) {
        const approvals: string[] = []
        const result = await handlers.tool_call!(
          { toolName, input: { path: 'README.md' } },
          {
            ui: {
              confirm: async (name: string, args: string) => {
                approvals.push(name)
                assert.deepEqual(JSON.parse(args), { path: 'README.md' })
                return true
              },
            },
          },
        )
        const deny = permission === 'chat' || (readOnly && toolName !== 'read')
        assert.equal(!!result?.block, deny)
        assert.deepEqual(approvals, deny ? [] : [toolName])
      }
    }
  }
})

test('source selectors admit only same-thread turn numbers, exact excerpt lists and unique file indexes', () => {
  const p = {
    project: '/A',
    goal: 'goal',
    conditions: '',
    known: '',
    open: '',
    access: 'read',
    review: 'none',
  }
  const good = { turnId: 1, excerpts: ['調査のみ'], attachments: [0] }
  for (const bad of [
    { ...good, threadId: '/foreign' },
    { ...good, turnId: 0 },
    { ...good, excerpts: ['   '] },
    { ...good, attachments: [0, 0] },
    { ...good, attachments: [-1] },
  ]) {
    assert.throws(() =>
      parseProposal('assistant', JSON.stringify({ hvc: 'delegate', targets: [{ ...p, sources: [bad] }] })),
    )
    assert.throws(() =>
      parseProposal(
        'assistant',
        JSON.stringify({
          hvc: 'change',
          requestId: 'r',
          intent: 'correct',
          context: '',
          scopes: [{ project: '/A', sources: [bad] }],
        }),
      ),
    )
  }
  assert.throws(() =>
    parseProposal(
      'assistant',
      JSON.stringify({ hvc: 'delegate', targets: [{ ...p, sources: [good], attachments: [] }] }),
    ),
  )
})

test('local project resolution and direct plan source selection are limited to the deciding role', () => {
  const decision = { hvc: 'answer', text: 'ここで調べます。', resolveProjectRequestId: 'pending' }
  assert.deepEqual(parseProposal('assistant', JSON.stringify(decision)), decision)
  for (const role of ['coordinator', 'task', 'plan', 'final'] as const)
    assert.throws(() => parseProposal(role, JSON.stringify(decision)))
  assert.throws(() => parseProposal('assistant', JSON.stringify({ ...decision, resolveProjectRequestId: 3 })))
  const wait = { hvc: 'answer', text: '確認しますか？', awaitingConfirmation: true }
  assert.deepEqual(parseProposal('coordinator', JSON.stringify(wait)), wait)
  assert.throws(() => parseProposal('assistant', JSON.stringify(wait)))
  const explicit = {
    hvc: 'plan',
    sources: [{ turnId: 2, excerpts: ['指定条件'], attachments: [1] }],
    actions: [{ kind: 'start', title: '調査', instruction: '確認', access: 'read', review: 'none' }],
  }
  assert.deepEqual(parseProposal('coordinator', JSON.stringify(explicit)), explicit)
  assert.throws(() => parseProposal('plan', JSON.stringify(explicit)))
  assert.throws(() => parseProposal('coordinator', JSON.stringify({ ...explicit, sources: [] })))
  assert.throws(() =>
    parseProposal(
      'coordinator',
      JSON.stringify({ ...explicit, sources: [{ ...explicit.sources[0], threadId: 'other' }] }),
    ),
  )
})
