import type { AgentTelemetry } from '../thread.ts'
import type { AgentHost } from './agents/agent-adapter.ts'
import { subagentStatuses, isWorkingSubagent } from './agents/provider-subagents.ts'
import { activityLabel } from './harness.ts'

type TelemetryHost = Pick<
  AgentHost,
  | 'subagent'
  | 'subagentMessage'
  | 'subagentActivity'
  | 'backgroundTasks'
  | 'contextUsage'
  | 'contextCompaction'
  | 'contextWindow'
  | 'resumeCompactionDismissed'
>
type Child = AgentTelemetry['subagents'][number]

const label = (value: unknown) => (typeof value === 'string' ? activityLabel(value) || undefined : undefined)
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function excerpt(value: string) {
  return value.length <= 4096 ? value : value.slice(0, 4095) + '…'
}

export function agentTelemetry(publish: (snapshot: AgentTelemetry) => void): TelemetryHost {
  let state: AgentTelemetry = { subagents: [], backgroundTasks: [], contextWindows: {} }
  function update(patch: Partial<AgentTelemetry>) {
    state = { ...state, ...patch }
    publish(state)
  }
  function replace(child: Child) {
    const children = state.subagents
    update({
      subagents: children.some((c) => c.nativeId === child.nativeId)
        ? children.map((c) => (c.nativeId === child.nativeId ? child : c))
        : [...children, child],
    })
  }
  return {
    subagent(record) {
      const { nativeId } = record
      const status = subagentStatuses.find((status) => status === record.status)
      if (typeof nativeId !== 'string' || !nativeId || !status) return
      const existing = state.subagents.find((c) => c.nativeId === nativeId)
      replace({
        nativeId,
        status,
        title: label(record.title),
        model: label(record.model),
        effort: label(record.effort),
        activity: isWorkingSubagent(status) ? (label(record.progress) ?? existing?.activity) : undefined,
        result: typeof record.result === 'string' ? excerpt(record.result) : undefined,
        messages: existing?.messages ?? [],
      })
    },
    subagentMessage({ nativeId, id, role, text }) {
      const child = state.subagents.find((c) => c.nativeId === nativeId)
      if (!child || !id || (role !== 'user' && role !== 'assistant') || !text) return
      const message = { id, role, text: excerpt(text) }
      const messages = child.messages.some((m) => m.id === id)
        ? child.messages.map((m) => (m.id === id ? message : m))
        : [...child.messages.slice(-23), message]
      replace({ ...child, messages })
    },
    subagentActivity({ nativeId, text }) {
      const child = state.subagents.find((c) => c.nativeId === nativeId)
      if (child && isWorkingSubagent(child.status)) replace({ ...child, activity: label(text) })
    },
    backgroundTasks(tasks) {
      update({
        backgroundTasks: tasks.map(({ id, kind, label, startedAt }) => ({
          id,
          kind,
          label: activityLabel(label),
          startedAt,
        })),
      })
    },
    contextWindow(model, tokens) {
      if (model && count(tokens) && tokens > 0)
        update({ contextWindows: { ...state.contextWindows, [model]: tokens } })
    },
    contextUsage(value) {
      if (!value) return update({ usage: undefined })
      if (!count(value.usedTokens)) return
      const usage: NonNullable<AgentTelemetry['usage']> = { usedTokens: value.usedTokens }
      for (const key of [
        'maxTokens',
        'autoCompactThreshold',
        'promptCacheTtlMs',
        'promptCacheExpiresAt',
      ] as const) {
        if (count(value[key])) usage[key] = value[key]
      }
      update({ usage })
    },
    contextCompaction(afterTokens, details) {
      const compaction: NonNullable<AgentTelemetry['compaction']> = {}
      if (count(afterTokens)) compaction.afterTokens = afterTokens
      if (count(details?.beforeTokens)) compaction.beforeTokens = details.beforeTokens
      if (details?.idleAge) compaction.idleAge = label(details.idleAge)
      if (details?.ignored) compaction.ignored = true
      update({ compaction })
    },
    resumeCompactionDismissed() {
      update({ resumeCompactionDismissed: true })
    },
  }
}
