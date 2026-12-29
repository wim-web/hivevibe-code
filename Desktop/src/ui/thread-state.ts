import type { Scope, ThreadId, ThreadSummary } from '../thread.ts'
import { deadline, type Decision } from './snooze.ts'

export type ThreadState = 'idle' | 'running' | 'attention' | 'handled' | 'later' | 'failed'
export type { Decision } from './snooze.ts'

export interface ThreadView {
  scope?: Scope
  id: ThreadId
  name: string
  state: ThreadState
  model: string | null
  lastId: number
  prompt: string
  preview: string
  draft: string
  until: number | null
}

export function needsResponse(thread: ThreadView) {
  return thread.state === 'attention' || thread.state === 'failed'
}

export function describeThread(
  summary: ThreadSummary,
  decision: Decision,
  draft: string,
  number: number,
): ThreadView {
  const title = summary.firstPrompt.split('\n', 1)[0]
  const chars = Array.from(title?.slice(0, 54) ?? '')
  const name = chars.length > 26 ? chars.slice(0, 25).join('') + '…' : title
  let state: ThreadState = 'idle'
  if (summary.phase === 'running' || summary.phase === 'answered') state = 'running'
  else if (summary.phase === 'completed' || summary.phase === 'failed') {
    state =
      decision === 'handled'
        ? 'handled'
        : decision
          ? 'later'
          : summary.phase === 'completed'
            ? 'attention'
            : 'failed'
  }
  return {
    scope: summary.scope,
    id: summary.id,
    name:
      name ||
      (summary.scope && summary.scope.role !== 'task' ? '新しい相談' : null) ||
      (number === 1 ? '新しい会話' : '新しい会話 ' + number),
    lastId: summary.lastId,
    state,
    model: summary.model,
    preview: summary.preview,
    prompt: summary.latestPrompt,
    draft,
    until: state === 'later' ? deadline(decision) : null,
  }
}

export function isChat(t: ThreadView) {
  return t.scope?.role === 'assistant' || t.scope?.role === 'coordinator'
}
export function areaOf(t: ThreadView): string | undefined {
  if (t.scope?.role === 'assistant') return undefined
  return t.scope?.project ?? ''
}
export function areaName(path?: string) {
  return path === undefined ? '全体' : path ? path.split('/').at(-1) || path : 'プロジェクトなし'
}
