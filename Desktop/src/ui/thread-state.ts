import type { ProjectDisplay } from '../project-registration.ts'
import type { Scope, ThreadId, ThreadSummary } from '../thread.ts'
import { deadline, type Decision } from './snooze.ts'

export type ThreadState = 'idle' | 'running' | 'attention' | 'handled' | 'later' | 'failed'
export type { Decision } from './snooze.ts'

export interface ThreadView {
  scope?: Scope
  projectDisplay?: ProjectDisplay
  readOnlyHistory?: boolean
  id: ThreadId
  name: string
  state: ThreadState
  model: string | null
  provider?: string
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
  if (summary.readOnlyHistory) state = 'idle'
  else if (summary.phase === 'running' || summary.phase === 'answered') state = 'running'
  else if (!summary.relayed && (summary.phase === 'completed' || summary.phase === 'failed')) {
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
    projectDisplay: summary.projectDisplay,
    readOnlyHistory: summary.readOnlyHistory,
    id: summary.id,
    name:
      name ||
      (summary.scope && summary.scope.role !== 'task' ? '新しい相談' : null) ||
      (number === 1 ? '新しい会話' : '新しい会話 ' + number),
    lastId: summary.lastId,
    state,
    model: summary.model,
    provider: summary.selection?.provider,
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
export type ProjectIndex = ReadonlyMap<string, ProjectDisplay>

export function projectIndex(threads: ThreadView[]): ProjectIndex {
  const projects = new Map<string, ProjectDisplay>()
  for (const thread of threads) {
    const path = areaOf(thread)
    if (path !== undefined && !projects.has(path))
      projects.set(path, { name: areaName(path), icon: 'folder' })
  }
  for (const thread of threads) {
    const path = areaOf(thread)
    if (path !== undefined && thread.projectDisplay) projects.set(path, thread.projectDisplay)
  }
  return projects
}

export function areaName(path?: string, projects?: ProjectIndex) {
  return path === undefined
    ? '全体'
    : path
      ? (projects?.get(path)?.name ?? path.split('/').at(-1) ?? path)
      : 'プロジェクトなし'
}
