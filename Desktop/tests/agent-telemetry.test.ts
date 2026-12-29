import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentTelemetry } from '../src/host/agent-telemetry.ts'
import { createClaudeSubagents, createCodexSubagents } from '../src/host/agents/provider-subagents.ts'
import type { AgentTelemetry } from '../src/thread.ts'

test('native subagent messages replace streaming versions without changing earlier snapshots', () => {
  const snapshots: AgentTelemetry[] = []
  const host = agentTelemetry((snapshot) => snapshots.push(snapshot))
  host.subagent({ nativeId: 'child', status: 'running', title: 'Review', thinking: 'private reasoning' })
  host.subagentMessage({ nativeId: 'child', role: 'user', id: 'prompt:0', text: 'Review the change' })
  host.subagentMessage({ nativeId: 'child', role: 'assistant', id: 'm1', text: 'Checking' })
  host.subagentActivity({ nativeId: 'child', text: 'TOKEN=private-token tests' })
  host.subagentMessage({ nativeId: 'child', role: 'assistant', id: 'm1', text: 'Checks passed' })
  host.subagent({ nativeId: 'child', status: 'completed', title: 'Review', result: 'Checks passed' })
  const child = snapshots.at(-1)!.subagents[0]!
  assert.equal(child.status, 'completed')
  assert.equal(child.title, 'Review')
  assert.deepEqual(
    child.messages.map(({ text }) => text),
    ['Review the change', 'Checks passed'],
  )
  assert.equal(snapshots[2]?.subagents[0]?.messages[1]?.text, 'Checking')
  assert.equal(snapshots[3]?.subagents[0]?.activity, 'ツールを実行中')
  assert.doesNotMatch(JSON.stringify(snapshots), /private reasoning|private-token/)
})

test('background snapshots replace prior tasks; context callbacks update independently', () => {
  const snapshots: AgentTelemetry[] = []
  const host = agentTelemetry((snapshot) => snapshots.push(snapshot))
  host.backgroundTasks([
    {
      id: 't',
      kind: 'monitor',
      label: 'Tests',
      startedAt: 1,
      command: 'private-command',
      outputFile: 'private-file',
    },
  ])
  host.contextWindow('fixture', 1000)
  host.contextUsage({ usedTokens: 100, maxTokens: 1000, autoCompactThreshold: 800 })
  host.contextCompaction(20, { beforeTokens: 100 })
  host.resumeCompactionDismissed()
  const active = snapshots.at(-1)!
  assert.equal(active.backgroundTasks[0]?.label, 'Tests')
  assert.deepEqual(active.contextWindows, { fixture: 1000 })
  assert.deepEqual(active.usage, { usedTokens: 100, maxTokens: 1000, autoCompactThreshold: 800 })
  assert.deepEqual(active.compaction, { beforeTokens: 100, afterTokens: 20 })
  assert.equal(active.resumeCompactionDismissed, true)
  host.contextUsage(undefined)
  host.backgroundTasks([])
  assert.equal(snapshots.at(-1)!.usage, undefined)
  assert.deepEqual(snapshots.at(-1)!.backgroundTasks, [])
  assert.doesNotMatch(JSON.stringify(snapshots), /private-command|private-file/)
})

test('native provider events expose public child messages and exclude reasoning and tool payloads', () => {
  const snapshots: AgentTelemetry[] = []
  const host = agentTelemetry((snapshot) => snapshots.push(snapshot))
  const claude = createClaudeSubagents(host)
  claude.receive({
    type: 'system',
    subtype: 'task_started',
    task_id: 'claude',
    tool_use_id: 'call',
    prompt: 'Inspect',
  })
  claude.receive({
    type: 'assistant',
    parent_tool_use_id: 'call',
    message: {
      id: 'reply',
      content: [
        { type: 'thinking', text: 'unpublished reasoning' },
        { type: 'text', text: 'Readable message' },
        { type: 'tool_use', name: 'Read', input: { raw: 'unpublished arguments' } },
      ],
    },
  })
  const codex = createCodexSubagents(host)
  codex.notification(
    'item/started',
    {
      threadId: 'parent',
      item: {
        type: 'subAgentActivity',
        kind: 'started',
        agentThreadId: 'codex',
      },
    },
    'parent',
  )
  codex.notification(
    'item/completed',
    {
      threadId: 'codex',
      item: {
        type: 'reasoning',
        id: 'hidden',
        text: 'unpublished reasoning',
      },
    },
    'parent',
  )
  codex.notification(
    'item/completed',
    {
      threadId: 'codex',
      item: {
        type: 'agentMessage',
        phase: 'final_answer',
        id: 'report',
        text: 'Codex result',
      },
    },
    'parent',
  )
  const [first, second] = snapshots.at(-1)!.subagents
  assert.deepEqual(
    first?.messages.map((m) => m.text),
    ['Inspect', 'Readable message'],
  )
  assert.equal(first?.activity, 'Read')
  assert.equal(second?.result, 'Codex result')
  assert.doesNotMatch(JSON.stringify(snapshots), /unpublished/)
})
