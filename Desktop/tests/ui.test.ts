import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { describeThread } from '../src/ui/thread-state.ts'
import { summarize, type Turn } from '../src/thread.ts'

const files = readdirSync('src/ui', { recursive: true, encoding: 'utf8' })

test('all screens use the common controls, menu and confirmation dialog', () => {
  for (const file of files.filter((name) => /\.(tsx|html)$/.test(name))) {
    const source = readFileSync(resolve('src/ui', file), 'utf8')
    if (file !== 'shared/controls.tsx')
      assert.doesNotMatch(source, /<\s*(button|textarea|input|select)\b/, file)
    if (file !== 'shared/floating.tsx')
      assert.doesNotMatch(source, /<\s*dialog\b|\b(?:alert|confirm|prompt)\(/, file)
  }
})

test('shared tokens own colors and motion durations', () => {
  for (const name of files.filter((name) => name.endsWith('.css') && name !== 'shared/tokens.css')) {
    const css = readFileSync(resolve('src/ui', name), 'utf8')
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\d(?:m?s)\b/i, name)
  }
})

test('attention is independent from running, reading and acknowledging a previous result', () => {
  assert.equal(describeThread(summarize('local', '', ''), null, '', 1).name, '新しい会話')
  const previous: Turn = {
    id: 1,
    prompt: { role: 'user', text: '最初の依頼\n次の行' },
    reply: { role: 'assistant', text: '返答' },
    phase: 'completed',
    error: null,
    agent: { harness: 'pi', model: 'fixture' },
  }
  const first = summarize('local', previous.prompt.text, null, previous)
  assert.equal(describeThread(first, null, '', 1).state, 'attention')
  assert.equal(describeThread(first, 'handled', '', 1).state, 'handled')
  const answered = summarize('local', previous.prompt.text, null, { ...previous, id: 2, phase: 'answered' })
  assert.equal(describeThread(answered, null, '', 1).state, 'running')
  const updated = describeThread(
    summarize('local', previous.prompt.text, null, { ...previous, id: 2 }),
    null,
    '',
    1,
  )
  assert.equal(updated.state, 'attention')
  assert.equal(updated.name, '最初の依頼')
})
