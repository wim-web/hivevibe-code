export type ReportView = {
  id: string
  kind: 'completed' | 'partial' | 'failed' | 'cancelled' | 'question' | 'approval' | 'unknown'
  text: string
  unverified?: string[]
  read: boolean
  response: 'open' | 'handled' | 'later'
  until?: number
  hold?: string
  target?: string
}

export type TaskActivity =
  | 'queued'
  | 'starting'
  | 'running'
  | 'approval'
  | 'waiting'
  | 'stopping'
  | 'stopped'
  | 'unknown'
  | 'failed'
  | 'done'
export interface PendingMessage {
  messageId: string
  text: string
  files: string[]
  state: 'queued' | 'sending' | 'rejected' | 'uncertain'
}
export type RequestView = {
  id: string
  origin: { threadId: string; turnId: number }
  tasks: {
    threadId: string
    title: string
    role: 'coordinator' | 'work' | 'review'
    queueable?: boolean
    queued?: number
    pendingMessages?: PendingMessage[]
    activity?: TaskActivity
  }[]
  adjustments?: { threadId: string; turnId: number; text: string; messageId: string }[]
  reports: ReportView[]
  active: boolean
  paused?: boolean
  pendingInput?: boolean
  followups?: number[]
  pendingTurns?: { threadId: string; turnId: number; state: 'unclassified' | 'deferred' }[]
  pendingTarget?: { threadId: string; turnId: number; messageId: string }
  stopping?: boolean
}

export type ApprovalView = { id: string; threadId: string; turnId: number; tool: string; detail: string }

export type DelegationView = { revision: number; requests: RequestView[]; approvals: ApprovalView[] }

export type DelegationCommand =
  | { kind: 'withdraw-followup'; threadId: string; id: string }
  | { kind: 'approve'; id: string; threadId: string; allow: boolean }
  | { kind: 'read' | 'handled' | 'reopen'; id: string }
  | { kind: 'later'; id: string; until?: number }
  | { kind: 'stop' | 'resume' | 'reconcile'; id: string }
