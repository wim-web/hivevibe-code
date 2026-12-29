import { randomUUID } from 'node:crypto'
import type { Attachment } from '../settings.ts'
import type { Scope } from '../thread.ts'
import { Assignments, issue, requireValue, summaryData } from './assignments.ts'
import {
  associated,
  localConsultation,
  report,
  type Delivery,
  type Instruction,
  type Ledger,
  type Request,
  type Source,
  type TurnRef,
  type DelegationHost,
} from './delegation-state.ts'
import type { Access, Change, Proposal, Review, SourceSelection, Target } from './proposals.ts'
import type { DelegationKernel } from './delegation-kernel.ts'

function consultation(scope: Scope | undefined, project: string) {
  return scope?.role === 'coordinator' && scope.project === project
}

export function projectContext(host: DelegationHost, project: string) {
  return host
    .list()
    .filter((t) => t.scope?.role === 'task' && t.scope.project === project)
    .map((t) => ({ threadId: t.id, title: t.firstPrompt, state: t.phase, lastInstruction: t.latestPrompt }))
}

export function originals(host: DelegationHost, instructions: Instruction[], workId?: string) {
  const files: Attachment[] = []
  const original = instructions
    .filter((i) => !i.withdrawn && (!workId || !i.workId || i.workId === workId))
    .map((i) => {
      const source = { threadId: i.source.threadId, turnId: i.source.turnId }
      if (i.steered) return { source, text: i.steered.text, supplement: i.note, attachments: [] }
      const turn = host.message(i.source)
      const attached = turn.options?.files ?? []
      const selected = i.attachments?.map((index) => requireValue(attached[index])) ?? attached
      files.push(...selected)
      return {
        source,
        text:
          i.ranges?.map(([from, to]) => turn.prompt.text.slice(from, to)).join('\n\n') ?? turn.prompt.text,
        supplement: i.note,
        attachments: selected.map((f) => f.name),
      }
    })
  return { original, files }
}

function sourceDetails(host: DelegationHost, source: TurnRef) {
  const turn = host.message(source)
  return {
    turnId: turn.id,
    text: turn.prompt.text,
    attachments: (turn.options?.files ?? []).map(({ name, type }, index) => ({ index, name, type })),
  }
}

function pendingClarification(state: Ledger, project: string, threadId: string, turnId: number) {
  return (
    state.coordinatorClarifications?.find(
      (c) =>
        c.project === project &&
        c.sources[0]?.threadId === threadId &&
        c.sources.at(-1)?.turnId === turnId - 1,
    )?.sources ?? []
  )
}

export function inputContext(
  state: Ledger,
  host: DelegationHost,
  scope: Scope,
  threadId: string,
  turnId: number,
  files: Attachment[],
) {
  const attachments = files.map(({ name, type }, index) => ({ index, name, type }))
  const requests = state.requests
    .filter((r) => !localConsultation(r) && associated(r, threadId))
    .map((r) => {
      const owner = r.origin.threadId === threadId
      const deliveries = r.deliveries.filter(
        (d) =>
          owner ||
          d.key.threadId === threadId ||
          d.works.some((w) => w.threadId === threadId || w.review?.threadId === threadId),
      )
      const intake = owner ? host.message(r.origin) : undefined
      const visible =
        intake?.prompt.text ??
        deliveries.flatMap((d) => {
          const w = d.works.find((w) => w.threadId === threadId || w.review?.threadId === threadId)
          return originals(host, d.instructions, w?.id).original
        })
      return {
        requestId: r.id,
        original: visible,
        ...(owner &&
          r.projectCorrections?.length && {
            projectCorrections: r.projectCorrections.map((source) => sourceDetails(host, source)),
          }),
        pendingInputs: r.inputs
          ?.filter((i) => i.source.threadId === threadId)
          .map((i) => {
            const turn = host.message(i.source)
            return {
              turnId: turn.id,
              text: turn.prompt.text,
              attachments: turn.options?.files.map((f) => f.name) ?? [],
              state: i.state,
              ...(i.state === 'deferred' ? { intent: i.proposal.intent } : {}),
            }
          }),
        pendingTarget:
          r.pendingTarget?.threadId === threadId
            ? {
                turnId: r.pendingTarget.turnId,
                messageId: r.pendingTarget.messageId,
                text: host.message(r.pendingTarget).prompt.text,
                attachments: host.message(r.pendingTarget).options?.files.map((f) => f.name),
              }
            : undefined,
        originAttachments: intake?.options?.files.map((f) => f.name),
        originTurnId: owner ? r.origin.turnId : undefined,
        scopeQuestion:
          r.scopeQuestion?.source.threadId === threadId
            ? {
                proposal: r.deliveries.length ? 'change' : 'delegate',
                turnId: r.scopeQuestion.source.turnId,
                text: host.message(r.scopeQuestion.source).prompt.text,
                attachments: host.message(r.scopeQuestion.source).options?.files.map((f) => f.name),
              }
            : undefined,
        status: r.scopeQuestion
          ? '引き継ぐ範囲を確認中'
          : r.published
            ? '報告済み'
            : r.paused
              ? '確認待ち'
              : r.routing === 2
                ? '対象確認中'
                : '進行中',
        projects: deliveries.map((d) => ({
          project: d.key.projectId,
          goal: d.brief.goal,
          summary: d.summary,
          works: summaryData(d)
            .works.filter(
              (w) =>
                scope.role !== 'task' ||
                w.threadId === threadId ||
                (typeof w.review === 'object' && w.review.threadId === threadId),
            )
            .map((w) => ({ workId: w.workId, title: w.title, state: w.state })),
        })),
        questions: r.questions
          .filter((q) => q.phase === 1 && (owner || deliveries.some((d) => d.key.projectId === q.project)))
          .map((q) => ({ questionId: q.id, text: r.reports.find((x) => x.id === q.id)?.text })),
        approvals: r.reports
          .filter(
            (note) =>
              note.kind === 'approval' &&
              (owner ||
                note.target === threadId ||
                deliveries.some(
                  (d) =>
                    d.key.threadId === threadId &&
                    d.works.some((w) => w.threadId === note.target || w.review?.threadId === note.target),
                )),
          )
          .map((note) => note.text),
        result: owner ? r.reports.find((x) => x.id === r.published)?.text : undefined,
      }
    })
  if (scope.role === 'coordinator') {
    const previous = { threadId, turnId: turnId - 1 }
    const prior = turnId > 1 ? host.message(previous) : undefined
    return {
      ...(prior?.phase === 'completed' &&
        !prior.relay && { previousUserTurn: sourceDetails(host, previous) }),
      pendingClarifications: pendingClarification(state, scope.project, threadId, turnId).map((s) =>
        sourceDetails(host, s),
      ),
      project: scope.project,
      turnId,
      attachments,
      requests,
      threads: projectContext(host, scope.project),
    }
  }
  if (scope.role === 'task') return { project: scope.project, turnId, attachments, requests }
  const projects = new Map<
    string,
    { project: string; name: string; folder: string; consultations: string[] }
  >()
  for (const t of host.list())
    if (t.scope?.role === 'coordinator') {
      const project = t.scope.project
      const entry = projects.get(project) ?? {
        project,
        folder: t.projectDisplay?.folder ?? project,
        name: t.projectDisplay?.name || project.split('/').at(-1) || project,
        consultations: [],
      }
      entry.consultations.push(t.id)
      projects.set(project, entry)
    }
  return { projects: [...projects.values()], turnId, attachments, requests }
}

function fresh(source: Source): Request {
  return {
    id: randomUUID(),
    origin: source,
    routing: 0,
    phase: 0,
    version: 1,
    deliveries: [],
    questions: [],
    reports: [],
  }
}

interface RecipientChange {
  delivery: Delivery
  instructions: Instruction[]
  access?: Access
  review?: Review
}

export class Routing {
  private readonly host: DelegationHost
  private readonly state: Ledger
  private readonly assignments: Assignments
  private readonly control: DelegationKernel
  constructor(state: Ledger, host: DelegationHost, assignments: Assignments, control: DelegationKernel) {
    this.host = host
    this.state = state
    this.assignments = assignments
    this.control = control
    this.isolateLegacySources()
  }

  private isolateLegacySources() {
    const shared = new Set<string>()
    const firstProject = new Map<string, string>()
    const unscoped = this.state.requests.flatMap((request) =>
      request.deliveries.flatMap((d) =>
        d.instructions
          .filter((i) => !i.ranges && !i.workId)
          .map((instruction) => {
            const { threadId, turnId } = instruction.source
            const key = JSON.stringify([threadId, turnId])
            const project = firstProject.get(key)
            if (
              (request.deliveries.length > 1 && threadId === request.origin.threadId) ||
              (project !== undefined && project !== d.key.projectId)
            )
              shared.add(key)
            firstProject.set(key, d.key.projectId)
            return { key, instruction, request }
          }),
      ),
    )
    for (const { key, instruction, request } of unscoped) {
      if (!shared.has(key)) continue
      instruction.ranges = []
      instruction.attachments = []
      instruction.note = ''
      if (!request.published && !request.cancelled) this.askScope(request, request.origin)
    }
  }

  private selected(source: Source, id: string) {
    return requireValue(
      this.state.requests.find(
        (r) =>
          r.id === id &&
          !localConsultation(r) &&
          (r.origin.threadId === source.threadId ||
            r.deliveries.some((d) => d.key.threadId === source.threadId)),
      ),
    )
  }

  private askScope(
    r: Request,
    source: Source,
    text = 'どのプロジェクトに、どの発言・条件と添付を渡しますか？',
  ) {
    if (!r.deliveries.length && r.routing === 0) r.routing = this.assignments.move(1, 0, 'ask-project')
    if (r.scopeQuestion) return
    const id = randomUUID()
    r.scopeQuestion = { id, source }
    r.reports.push(report(id, 'question', text))
  }

  resolvedScope(r: Request) {
    const question = r.scopeQuestion
    if (!question) return
    const prompt = r.reports.find((p) => p.id === question.id)
    if (prompt) prompt.response = 'handled'
    r.scopeQuestion = undefined
  }

  private selectSources(
    project: string,
    primary: Source,
    current: Source,
    required: boolean,
    selections?: SourceSelection[],
    legacyFiles?: number[],
    additional?: Source[],
  ): Instruction[] | undefined {
    if (primary.threadId !== current.threadId || (required && !selections)) return
    const parts = selections ?? [
      { turnId: primary.turnId, excerpts: undefined, attachments: legacyFiles },
      ...(additional ?? [])
        .filter((s) => s.turnId !== current.turnId && s.turnId !== primary.turnId)
        .map((s) => ({ turnId: s.turnId, excerpts: undefined, attachments: undefined })),
      ...(primary.turnId === current.turnId
        ? []
        : [{ turnId: current.turnId, excerpts: undefined, attachments: undefined }]),
    ]
    const result: Instruction[] = []
    for (const part of parts) {
      const turnId = part.turnId ?? primary.turnId
      if (turnId > current.turnId || result.some((i) => i.source.turnId === turnId)) return
      const source: TurnRef = { threadId: current.threadId, turnId }
      const turn = this.host.message(source)
      if (turn.relay) return
      const text = turn.prompt.text
      const count = turn.options?.files.length ?? 0
      if (required && count && !part.attachments) return
      const attachments = part.attachments ?? (selections ? [] : Array.from({ length: count }, (_, i) => i))
      if (attachments.some((i) => i >= count)) return
      const ranges: [number, number][] = []
      let offset = 0
      for (const excerpt of part.excerpts ?? [text]) {
        const start = text.indexOf(excerpt, offset)
        if (start < 0) return
        offset = start + excerpt.length
        ranges.push([start, offset])
      }
      if (
        !ranges.length &&
        (!attachments.length || (text.trim() && (turnId === primary.turnId || turnId === current.turnId)))
      )
        return
      if (
        turnId !== primary.turnId &&
        turnId !== current.turnId &&
        !this.historyAllows(project, source, ranges, attachments)
      )
        return
      result.push({ source, ranges, attachments, note: '' })
    }
    if (!result.some((i) => i.source.turnId === primary.turnId || i.source.turnId === current.turnId)) {
      const thread = this.host.list().find((t) => t.id === current.threadId)
      if (
        !consultation(thread?.scope, project) ||
        !result.some(
          (i) => i.source.turnId === current.turnId - 1 && this.host.message(i.source).phase === 'completed',
        )
      )
        return
    }
    return result.sort(
      (a, b) => Number(b.source.turnId === primary.turnId) - Number(a.source.turnId === primary.turnId),
    )
  }

  private historyAllows(project: string, source: TurnRef, ranges: [number, number][], files: number[]) {
    const used = this.state.requests.flatMap((r) =>
      r.deliveries.flatMap((d) =>
        d.instructions
          .filter((i) => i.source.threadId === source.threadId && i.source.turnId === source.turnId)
          .map((i) => ({ project: d.key.projectId, instruction: i })),
      ),
    )
    if (!used.length) return true
    const previous = used.filter((u) => u.project === project).map((u) => u.instruction)
    return (
      ranges.every(([a, b]) =>
        previous.some((i) => !i.ranges || i.ranges.some(([x, y]) => x <= a && b <= y)),
      ) && files.every((n) => previous.some((i) => !i.attachments || i.attachments.includes(n)))
    )
  }

  private broadcastsWhole(parts: (Instruction[] | undefined)[], source: Source) {
    if (parts.length <= 1) return false
    const length = this.host.message(source).prompt.text.length
    return (
      length > 0 &&
      parts.every((instructions) =>
        instructions?.some((i) => {
          if (i.source.threadId !== source.threadId || i.source.turnId !== source.turnId) return false
          let end = 0
          for (const range of i.ranges ?? []) {
            if (range[0] !== end) return false
            end = range[1]
          }
          return end === length
        }),
      )
    )
  }

  private route(r: Request, source: Source, targets: Target[], previous?: Map<string, Instruction[]>) {
    const threads = this.host.list()
    const selected = targets.map((t) => t.coordinator ?? this.host.recent(t.project))
    const { move } = this.assignments
    if (
      targets.some((t, i) => !threads.some((c) => c.id === selected[i] && consultation(c.scope, t.project)))
    ) {
      if (r.routing !== 2) r.routing = move(1, 0, 'ask-project')
      if (!r.reports.some((p) => p.kind === 'question' && p.response === 'open'))
        r.reports.push(
          report(
            randomUUID(),
            'question',
            'どのプロジェクトに依頼しますか？ 登録済みの名前かフォルダを指定してください。',
          ),
        )
      if (targets.length > 1) this.askScope(r, r.origin)
      return
    }
    const required = targets.length > 1 || !!r.scopeQuestion
    const selections = targets.map(
      (t) =>
        previous?.get(t.project) ??
        this.selectSources(
          t.project,
          r.origin,
          source,
          required,
          t.sources,
          t.attachments,
          r.projectCorrections,
        ),
    )
    if (
      selections.some((s) => !s) ||
      (!previous && (this.broadcastsWhole(selections, r.origin) || this.broadcastsWhole(selections, source)))
    ) {
      this.askScope(r, r.origin)
      return
    }
    if (r.routing === 2) {
      r.routing = move(1, r.routing, 'answer', r.origin.threadId === source.threadId)
      for (const q of r.reports) if (q.kind === 'question') q.response = 'handled'
    }
    this.resolvedScope(r)
    r.routing = move(1, r.routing, 'select-project', targets.length > 0 && selected.every(Boolean))
    r.deliveries = targets.map((target, i) => {
      const instructions = requireValue(selections[i])
      return this.assignments.delivery(r, target, requireValue(selected[i]), instructions)
    })
    r.routing = move(1, r.routing, 'delegate', r.deliveries.length > 0)
    r.phase = move(12, 0, 'plan', r.deliveries.length > 0)
  }

  private continueAfter(r: Request, primary: Source, changes: RecipientChange[]) {
    const next = fresh(primary)
    next.previous = r.id
    const targets = changes.map(({ delivery: d, access, review }) => ({
      ...d.brief,
      project: d.key.projectId,
      coordinator: d.key.threadId,
      access: access ?? d.brief.access,
      review: review ?? d.brief.review,
    }))
    this.route(
      next,
      primary,
      targets,
      new Map(changes.map((c) => [c.delivery.key.projectId, c.instructions])),
    )
    for (const d of next.deliveries) {
      const previous = requireValue(
        changes.find((c) => c.delivery.key.projectId === d.key.projectId),
      ).delivery
      d.issues[0]!.text = d.instructions[0]!.note
      d.instructions = [...previous.instructions, ...d.instructions]
    }
    this.state.requests.push(next)
  }

  revise(r: Request) {
    const { move } = this.assignments
    if (r.draft) {
      if ([3, 5].includes(r.draft.phase)) r.draft.phase = move(13, r.draft.phase, 'invalidate')
      r.draft = undefined
    }
    if (r.phase === 2 || r.phase === 3) r.phase = move(12, r.phase, 'revise')
    r.version++
  }

  private changeOrigin(r: Request, source: Source, change: Change) {
    if (r.scopeQuestion) return r.scopeQuestion.source
    if (
      (change.intent === 'cancel' || change.intent === 'correct') &&
      r.pendingTarget?.threadId === source.threadId
    )
      return r.pendingTarget
    return source
  }

  private selectChanges(r: Request, source: Source, change: Change, shared: boolean) {
    if (r.routing === 2 && change.intent === 'cancel') return []
    const owner = r.origin.threadId === source.threadId
    const projects = change.projects ?? change.scopes?.map((s) => s.project)
    let targets = r.deliveries.filter(
      (d) =>
        (owner || d.key.threadId === source.threadId) && (!projects || projects.includes(d.key.projectId)),
    )
    if (change.intent === 'answer') {
      const q = requireValue(r.questions.find((q) => q.id === change.questionId))
      targets = targets.filter((d) => d.key.projectId === q.project)
    }
    if (!targets.length) return
    const required = (owner && (r.deliveries.length > 1 || shared)) || !!r.scopeQuestion
    const primary = this.changeOrigin(r, source, change)
    const updates: RecipientChange[] = []
    for (const delivery of targets) {
      const scope = change.scopes?.find((s) => s.project === delivery.key.projectId)
      if (change.scopes && !scope) return
      const instructions = this.selectSources(
        delivery.key.projectId,
        primary,
        source,
        required,
        scope?.sources,
      )
      if (!instructions) return
      instructions[0]!.note = scope?.context ?? (required || scope ? '' : change.context)
      updates.push({
        delivery,
        instructions,
        access: scope?.access ?? change.access,
        review: scope?.review ?? change.review,
      })
    }
    return updates
  }

  private change(r: Request, source: Source, change: Change, recipients: RecipientChange[]) {
    if (change.intent === 'status') return
    const primary = this.changeOrigin(r, source, change)
    if (r.routing === 2 && change.intent === 'cancel') {
      this.resolvedScope(r)
      r.routing = this.assignments.move(1, r.routing, 'withdraw')
      r.cancelled = true
      return
    }
    if (r.published) {
      requireValue(change.intent === 'correct' || change.intent === 'resume')
      this.resolvedScope(r)
      this.continueAfter(r, primary, recipients)
      return
    }
    requireValue(!r.cancelled)
    if (change.intent === 'answer') {
      const fromOrigin = r.origin.threadId === source.threadId
      const q = requireValue(r.questions.find((q) => q.id === change.questionId))
      const {
        delivery: d,
        access,
        review,
        instructions,
      } = requireValue(recipients.find((c) => c.delivery.key.projectId === q.project))
      const w = d.works.find((w) => w.id === q.workId)
      const key = { requestId: r.id, questionId: q.id, version: q.version }
      const currentVersion = w?.version ?? q.version
      const valid = this.control.matchQuestion({
        phase: q.phase,
        expected: key,
        received: {
          requestId: change.requestId,
          questionId: requireValue(change.questionId),
          version: currentVersion,
        },
        currentVersion,
      })
      q.phase = this.assignments.move(8, q.phase, 'answer', valid && fromOrigin)
      const previous = d.decisions.find((p) => p.id === q.issue.id)
      if (previous?.phase === 4) previous.phase = this.assignments.move(3, 4, 'answer', valid)
      else if (previous?.phase === 10) previous.phase = this.assignments.move(3, 10, 'owner-response', valid)
      if (w?.review?.phase === 10) w.review.phase = this.assignments.move(11, 10, 'answer', valid)
      const question = requireValue(r.reports.find((x) => x.id === q.id))
      question.response = 'handled'
      this.resolvedScope(r)
      if (w) {
        if (review === 'only') w.reviewOnly = true
        if (access === 'read' || w.reviewOnly) w.readOnly = true
        if (review === 'required') this.assignments.requireReview(d.key.projectId, w)
        for (const instruction of instructions) instruction.workId = w.id
      }
      for (const item of instructions) item.questionId = q.id
      d.instructions.push(...instructions)
      d.issues.push({
        ...issue(
          q.issue.kind === 'cancel' ? 'cancel' : 'answer',
          question.text + '\n' + instructions[0]!.note,
          q.workId,
        ),
        questionId: q.id,
        planned: q.issue.kind === 'request' || q.issue.planned,
        stopScope: q.issue.stopScope,
        requireReview: q.issue.requireReview || review === 'required',
        readOnly: access === 'read' || (q.issue.readOnly && access !== 'write'),
        reviewOnly: review === 'only' || q.issue.reviewOnly,
        ...(access === 'write' ? { allowEdits: true } : {}),
      })
      this.revise(r)
      return
    }
    requireValue(recipients.every((c) => !c.delivery.stopped))
    this.resolvedScope(r)
    this.revise(r)
    for (const { delivery: d, instructions, access, review } of recipients) {
      d.summary = undefined
      d.failure = undefined
      if (change.intent === 'correct') {
        d.conditionsVersion++
      }
      d.instructions.push(...instructions)
      const event = issue(
        change.intent,
        instructions[0]!.note || originals(this.host, instructions).original[0]!.text,
      )
      if (change.intent === 'correct' && access === 'write') event.allowEdits = true
      if (access === 'read') event.readOnly = true
      if (review === 'only') event.reviewOnly = true
      if (review === 'required') event.requireReview = true
      if (change.intent === 'cancel') {
        event.stopScope = change.stopScope
        d.issues.unshift(event)
      } else d.issues.push(event)
    }
  }

  withdrawFollowup(threadId: string, messageId: string) {
    let removed = false
    for (const r of this.state.requests) {
      if (!r.published && r.pendingTarget?.threadId === threadId && r.pendingTarget.messageId === messageId) {
        r.pendingTarget = undefined
        removed = true
      }
    }
    return removed
  }

  accept(source: Source, proposal: Proposal) {
    const scope = requireValue(this.host.list().find((t) => t.id === source.threadId)?.scope)
    const { move } = this.assignments
    if ((proposal.hvc === 'answer' || proposal.hvc === 'clarify') && proposal.resolveProjectRequestId) {
      const r = this.selected(source, proposal.resolveProjectRequestId)
      requireValue(
        scope.role === 'assistant' &&
          r.origin.threadId === source.threadId &&
          r.routing === 2 &&
          !r.deliveries.length &&
          !r.cancelled &&
          !r.published,
      )
      this.resolvedScope(r)
      for (const q of r.reports) if (q.kind === 'question') q.response = 'handled'
      r.routing = move(1, move(1, r.routing, 'answer', true), 'consult')
      return
    }
    if (
      scope.role === 'coordinator' &&
      ((proposal.hvc === 'clarify' && (!proposal.scope || proposal.scope === 'local')) ||
        (proposal.hvc === 'answer' && proposal.awaitingConfirmation))
    ) {
      if (this.host.list().find((t) => t.id === source.threadId)?.lastId === source.turnId) {
        const pending = proposal.newRequest
          ? []
          : pendingClarification(this.state, scope.project, source.threadId, source.turnId)
        const others = (this.state.coordinatorClarifications ?? []).filter(
          (c) => c.sources[0]?.threadId !== source.threadId,
        )
        this.state.coordinatorClarifications = [
          ...others,
          { project: scope.project, sources: [...pending, source] },
        ]
      }
    }
    if (proposal.hvc === 'answer') {
      if (proposal.withdrawFollowup) this.withdrawFollowup(source.threadId, proposal.withdrawFollowup)
      move(1, 0, 'consult')
      return
    }
    if (proposal.hvc === 'change') {
      const requests = [proposal.requestId, ...(proposal.additionalRequests ?? [])].map((id) =>
        this.selected(source, id),
      )
      if (proposal.intent === 'status') return
      const pending = requests[0]
      if (
        proposal.intent === 'correct' &&
        requests.length === 1 &&
        pending?.routing === 2 &&
        !pending.deliveries.length &&
        !pending.published &&
        !pending.cancelled &&
        pending.origin.threadId === source.threadId &&
        !proposal.scopes &&
        !proposal.projects
      ) {
        const corrections = (pending.projectCorrections ??= [])
        if (!corrections.some((c) => c.messageId === source.messageId)) corrections.push(source)
        return
      }
      if (requests.length > 1)
        requireValue(
          requests.every((r) => !r.published && !r.cancelled && r.deliveries.every((d) => !d.stopped)),
        )
      const eligible = new Set(
        requests.flatMap((r) =>
          r.deliveries
            .filter((d) => r.origin.threadId === source.threadId || d.key.threadId === source.threadId)
            .map((d) => d.key.projectId),
        ),
      )
      requireValue(
        !proposal.projects?.some((p) => !eligible.has(p)) &&
          !proposal.scopes?.some((s) => !eligible.has(s.project)),
      )
      const shared = eligible.size > 1
      if (
        proposal.intent === 'cancel' &&
        requests.length === 1 &&
        requests[0]?.published &&
        requests[0].scopeQuestion?.source.threadId === source.threadId
      ) {
        this.resolvedScope(requests[0])
        return
      }
      const originals = requests.map((r) => this.changeOrigin(r, source, proposal))
      const changes = requests.map((r) => this.selectChanges(r, source, proposal, shared))
      const recipients = changes.flatMap((cs) => cs ?? [])
      const projects = new Set(recipients.map((c) => c.delivery.key.projectId))
      const selections = recipients.map((c) => c.instructions)
      const wrongScope =
        proposal.projects?.some((p) => !projects.has(p)) ||
        proposal.scopes?.some((s) => !projects.has(s.project))
      const broadcasts =
        projects.size > 1 && [source, ...originals].some((s) => this.broadcastsWhole(selections, s))
      if (proposal.intent === 'cancel' && shared && (proposal.stopScope || !proposal.scopes || broadcasts)) {
        const limited = proposal.projects ?? proposal.scopes?.map((item) => item.project)
        if (proposal.scopes && proposal.projects)
          requireValue(
            proposal.scopes.length === proposal.projects.length &&
              proposal.scopes.every((s) => proposal.projects!.includes(s.project)),
          )
        const targets = requests.map((r) =>
          r.deliveries.filter(
            (d) =>
              eligible.has(d.key.projectId) &&
              (source.threadId === r.origin.threadId || source.threadId === d.key.threadId) &&
              (!limited || limited.includes(d.key.projectId)),
          ),
        )
        if (
          !proposal.stopScope &&
          (limited?.length === 1 ||
            targets.flat().some((d) => d.works.length !== 1 || d.works[0]!.review || d.works[0]!.reviewOnly))
        ) {
          for (const [i, r] of requests.entries())
            this.askScope(
              r,
              originals[i]!,
              'どの仕事を中止しますか？ レビューだけなら、その旨を教えてください。',
            )
          return
        }
        const note =
          proposal.stopScope === 'reviews'
            ? '本人からの中止指示です。この依頼のレビューだけを中止してください。'
            : proposal.stopScope === 'all'
              ? '本人からの中止指示です。この依頼の未完了分をすべて中止してください。'
              : '本人からの中止指示です。この依頼の対象を確認して中止してください。'
        for (const [i, deliveries] of targets.entries()) {
          requireValue(deliveries.length > 0 && deliveries.every((d) => !d.stopped))
          changes[i] = deliveries.map((delivery) => ({
            delivery,
            instructions: [{ source, note, ranges: [], attachments: [] }],
          }))
        }
      } else if (changes.some((cs) => !cs) || wrongScope || broadcasts) {
        for (const r of requests) this.askScope(r, this.changeOrigin(r, source, proposal))
        return
      }
      for (const [i, r] of requests.entries())
        this.change(r, source, { ...proposal, requestId: r.id }, requireValue(changes[i]))
      for (const r of this.state.requests) {
        if (r.pendingTarget && originals.some((o) => o.messageId === r.pendingTarget?.messageId))
          r.pendingTarget = undefined
      }
      return
    }
    if (proposal.hvc === 'clarify') {
      if (proposal.scope === 'request') {
        for (const r of this.related(source.threadId))
          if (!r.cancelled && r.routing !== 2) r.pendingTarget ??= source
      } else if (scope.role === 'assistant' && proposal.scope !== 'local') {
        const r = fresh(source)
        r.routing = move(1, 0, 'ask-project')
        this.state.requests.push(r)
      }
      return
    }
    if (proposal.hvc === 'delegate') {
      const r = proposal.requestId ? this.selected(source, proposal.requestId) : fresh(source)
      requireValue(
        scope.role === 'assistant' &&
          !r.published &&
          !r.cancelled &&
          (proposal.requestId ? r.routing === 2 : r.routing === 0),
      )
      this.route(r, source, proposal.targets)
      if (!proposal.requestId) this.state.requests.push(r)
      return
    }
    if (proposal.hvc === 'plan' && scope.role === 'coordinator') {
      const pending = pendingClarification(this.state, scope.project, source.threadId, source.turnId)
      const primary =
        pending.find((s) => !proposal.sources || proposal.sources.some((p) => p.turnId === s.turnId)) ??
        source
      const inputs = requireValue(
        this.selectSources(scope.project, primary, source, false, proposal.sources, undefined, pending),
      )
      const r = fresh(primary)
      r.routing = move(1, 0, 'select-project', !!this.host.recent(scope.project))
      const d = this.assignments.delivery(
        r,
        {
          project: scope.project,
          goal: originals(this.host, inputs)
            .original.map((i) => i.text)
            .join('\n\n'),
          conditions: '',
          known: '',
          open: '',
          access: 'write',
          review: 'none',
        },
        source.threadId,
        inputs,
        true,
      )
      r.deliveries.push(d)
      r.routing = move(1, r.routing, 'delegate', d.phase === 3)
      r.phase = move(12, 0, 'plan', r.deliveries.length > 0)
      const decision = requireValue(d.issues.shift())
      d.decisions.push({ id: decision.id, phase: move(3, 0, 'start', d.phase === 3) })
      this.assignments.apply(r, d, decision, proposal.actions)
      this.state.requests.push(r)
    }
  }

  related(threadId: string) {
    return this.state.requests.filter((r) => !localConsultation(r) && !r.published && associated(r, threadId))
  }
}
