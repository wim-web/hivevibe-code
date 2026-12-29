import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { loadKernel } from '../src/host/kernel.ts'
import { displayReply, parseProposal, type Proposal } from '../src/host/proposals.ts'

const policy = loadKernel(resolve('dist/turn.wasm')).delegation
const present = (proposal: Proposal) => displayReply(proposal, policy)

const target = {
  project: '/home/fixtures/river',
  goal: '対象の動作を確認する',
  conditions: '変更しない',
  known: '',
  open: '手順を確認',
  access: 'read' as const,
  review: 'none' as const,
}

test('a submitted handoff or correction always has a visible, non-final response at the new message', () => {
  const sent = present({ hvc: 'delegate', targets: [target] })
  assert.ok(sent.includes(target.goal))
  assert.doesNotMatch(sent, /\/home|完了|成功|実行中/)
  for (const intent of ['correct', 'cancel', 'answer', 'resume', 'status'] as const) {
    const reply = present({ hvc: 'change', requestId: 'r', intent, context: '' })
    assert.ok(reply.trim(), intent)
    assert.doesNotMatch(reply, /完了|成功|実行中/)
    if (intent === 'status') assert.doesNotMatch(reply, /元の依頼/)
  }
  const correction = present({
    hvc: 'change',
    requestId: 'r',
    intent: 'correct',
    context: '前提を見直し、手順を調べる',
  })
  assert.match(correction, /前提を見直し/)
  assert.ok(
    present({
      hvc: 'plan',
      actions: [
        { kind: 'start', title: '確認', instruction: '試験の方法を調べる', access: 'read', review: 'none' },
      ],
    }).trim(),
  )
})

test('a single fenced decision can be read without showing protocol JSON or routing prose examples', () => {
  const reply = JSON.stringify({ hvc: 'answer', text: '試験自体に認証が必要な根拠はありません。' })
  assert.equal(present(parseProposal('assistant', '```json\n' + reply + '\n```')), JSON.parse(reply).text)
  assert.equal(present(parseProposal('assistant', 'これは短い相談です。')), 'これは短い相談です。')
  const framed = '```json\n' + JSON.stringify({ hvc: 'delegate', targets: [target] }) + '\n```'
  assert.equal(parseProposal('assistant', framed).hvc, 'delegate')
  assert.equal(parseProposal('assistant', '使い方の例\n' + framed).hvc, 'answer')
  assert.throws(() => parseProposal('assistant', '```json\n{"hvc":"delegate","targets":[]}\n```'))
  assert.throws(() =>
    parseProposal('assistant', '{"hvc":"change","requestId":"r","intent":"correct","access":"full"}'),
  )
})

test('conversational corrections can address the owner and route the requested change together', () => {
  const value = {
    hvc: 'change',
    intent: 'correct',
    requestId: 'request',
    context: '確認手順を修正',
    reply: '前提を取り違えていました。確認手順を修正します。',
  }
  assert.equal(present(parseProposal('assistant', JSON.stringify(value))), value.reply)
  assert.equal(
    present(
      parseProposal(
        'assistant',
        JSON.stringify({
          hvc: 'change',
          intent: 'status',
          requestId: 'request',
          text: '担当は回答待ちです。',
        }),
      ),
    ),
    '担当は回答待ちです。',
  )
  assert.throws(() =>
    parseProposal(
      'assistant',
      JSON.stringify({ hvc: 'change', intent: 'correct', requestId: 'unknown', reply: '...' }),
    ),
  )
})

test('structured decisions keep the complete owner reply or show the localized receipt', () => {
  const reply = '  引き継ぎます。\n\n条件を確認します。\n'
  const decisions: Proposal[] = [
    { hvc: 'delegate', targets: [target] },
    { hvc: 'change', intent: 'correct', requestId: 'request', context: '次の確認' },
    { hvc: 'plan', actions: [{ kind: 'stop', scope: 'all' }] },
  ]
  for (const decision of decisions) {
    assert.equal(present({ ...decision, reply }), reply)
    assert.ok(present({ ...decision, reply: ' \n　' }).trim())
  }
})

test('ordinary replies and work reports require original text before rendering owner feedback', () => {
  const answer = '  本文\n'
  for (const hvc of ['answer', 'summary', 'clarify'] as const) {
    assert.equal(present({ hvc, text: answer, reply: 'other' }), answer)
    assert.throws(() => present({ hvc, text: '　\n', reply: 'other' }))
  }
  const work = {
    hvc: 'work',
    status: 'complete',
    text: answer,
    checked: '確認済み',
    unverified: '未実施',
  } as const
  assert.equal(present(work), answer + '\n\n確認したこと　確認済み\n\n未確認　未実施')
  assert.throws(() => present({ ...work, text: '' }))
})
