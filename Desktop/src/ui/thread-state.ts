import { isActive, type Turn } from '../thread.ts'

export type ThreadState = 'idle' | 'running' | 'attention' | 'handled' | 'failed'
export interface ThreadView {
  name: string
  state: ThreadState
  model: string | null
}

export function describeThread(turns: Turn[], handled: number | null): ThreadView {
  const last = turns.at(-1)
  const title = turns[0]?.prompt.text.trim().split('\n', 1)[0] ?? '新しい会話'
  const chars = Array.from(title)
  let state: ThreadState = 'idle'
  if (isActive(last)) state = 'running'
  else if (last?.phase === 'completed') state = last.id === handled ? 'handled' : 'attention'
  else if (last?.phase === 'failed') state = 'failed'
  return {
    name: chars.length > 26 ? chars.slice(0, 25).join('') + '…' : title,
    state,
    model: turns.findLast((turn) => turn.agent.model)?.agent.model ?? null,
  }
}
