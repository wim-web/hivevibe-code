import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Ledger, Source } from './delegation-state.ts'
import type { ProjectDisplay } from '../project-registration.ts'
import { providerKind } from '../providers.ts'
import {
  FIRST_THREAD,
  type Scope,
  type Phase,
  type SearchHit,
  type Thread,
  type ThreadId,
  type Turn,
} from '../thread.ts'

interface Row {
  options: string | null
  relay: string | null
  telemetry: string | null
  id: number
  phase: Phase
  model: string | null
  prompt: string
  reply: string | null
  error: string | null
}

function asTurn(row: Row): Turn {
  const options: Turn['options'] = row.options ? JSON.parse(row.options) : undefined
  return {
    id: row.id,
    phase: row.phase,
    ...(options ? { options } : {}),
    ...(row.relay ? { relay: JSON.parse(row.relay) } : {}),
    ...(row.telemetry ? { telemetry: JSON.parse(row.telemetry) } : {}),
    error: row.error,
    agent: { harness: providerKind(options?.selection?.provider), model: row.model },
    prompt: { role: 'user', text: row.prompt },
    reply: row.reply === null ? null : { role: 'assistant', text: row.reply },
  }
}

function transaction(db: DatabaseSync, write: () => void) {
  if (db.isTransaction) return write()
  db.exec('BEGIN IMMEDIATE')
  try {
    write()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function initialize(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  const version = db.prepare('PRAGMA user_version').get()!.user_version
  if (version === 1) return
  if (version !== 0) throw new Error('Unsupported history version')
  transaction(db, () => {
    db.exec(`
      CREATE TABLE threads (id TEXT NOT NULL PRIMARY KEY) STRICT;
      CREATE TABLE thread_turns (
        thread_id TEXT NOT NULL REFERENCES threads(id),
        id INTEGER NOT NULL CHECK (id BETWEEN 1 AND 4294967295),
        phase TEXT NOT NULL CHECK (phase IN ('running','answered','completed','cancelled','failed')),
        model TEXT, prompt TEXT NOT NULL, reply TEXT, error TEXT,
        PRIMARY KEY(thread_id, id)
      ) STRICT;
      CREATE TABLE thread_sessions (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id), session BLOB NOT NULL
      ) STRICT;
    `)
    db.prepare('INSERT INTO threads VALUES (?)').run(FIRST_THREAD)
    // The single-thread preview used these two tables without a schema version.
    // Keep both originals untouched and advance the version only with a complete copy.
    const legacy = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('turns','context')")
      .all()
    if (legacy.length) {
      db.prepare(
        `
        INSERT INTO thread_turns (thread_id,id,phase,model,prompt,reply,error)
        SELECT ?,id,phase,model,prompt,reply,error FROM turns
      `,
      ).run(FIRST_THREAD)
      db.prepare('INSERT INTO thread_sessions SELECT ?,session FROM context WHERE id=1').run(FIRST_THREAD)
    }
    db.exec('PRAGMA user_version = 1')
  })
}

export interface ProjectRecord {
  display: ProjectDisplay
  detached: boolean
}

export class History {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    try {
      initialize(this.db)
      // Additive metadata keeps old conversations and their Pi checkpoints intact.
      this.db.exec(`
       CREATE TABLE IF NOT EXISTS thread_scope (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id),
        role TEXT NOT NULL CHECK(role IN ('assistant','task','coordinator')), project TEXT,
        CHECK((role='assistant')=(project IS NULL))
       ) STRICT;
       CREATE TABLE IF NOT EXISTS turn_options (
        thread_id TEXT NOT NULL, id INTEGER NOT NULL, options TEXT NOT NULL,
        PRIMARY KEY(thread_id,id), FOREIGN KEY(thread_id,id) REFERENCES thread_turns(thread_id,id)
       ) STRICT;
       CREATE TABLE IF NOT EXISTS workspace_settings (
        name TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data))
       ) STRICT;
       CREATE TABLE IF NOT EXISTS turn_relay (
        thread_id TEXT NOT NULL, id INTEGER NOT NULL, relay TEXT NOT NULL CHECK(json_valid(relay)),
        PRIMARY KEY(thread_id,id), FOREIGN KEY(thread_id,id) REFERENCES thread_turns(thread_id,id)
       ) STRICT;
       CREATE TABLE IF NOT EXISTS turn_telemetry (
        thread_id TEXT NOT NULL, id INTEGER NOT NULL, telemetry TEXT NOT NULL CHECK(json_valid(telemetry)),
        PRIMARY KEY(thread_id,id), FOREIGN KEY(thread_id,id) REFERENCES thread_turns(thread_id,id)
       ) STRICT;
       CREATE TABLE IF NOT EXISTS submitted_messages (
        message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id INTEGER NOT NULL,
        UNIQUE(thread_id,turn_id), FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id)
       ) STRICT;
       CREATE TABLE IF NOT EXISTS accepted_inputs (
        message_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
       ) STRICT;
       CREATE TABLE IF NOT EXISTS delegated_requests (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id INTEGER NOT NULL,
        report_id TEXT UNIQUE, data TEXT NOT NULL CHECK(json_valid(data)),
        UNIQUE(thread_id,turn_id), FOREIGN KEY(thread_id,turn_id) REFERENCES thread_turns(thread_id,id)
       ) STRICT;
       CREATE TABLE IF NOT EXISTS project_display (
        project TEXT PRIMARY KEY, name TEXT NOT NULL,
        icon TEXT NOT NULL CHECK(icon IN ('folder','honey','tool','book'))
       ) STRICT;
       CREATE TABLE IF NOT EXISTS project_registration (
        project TEXT PRIMARY KEY REFERENCES project_display(project), folder TEXT,
        detached INTEGER NOT NULL CHECK(detached IN (0,1))
       ) STRICT;
       CREATE TABLE IF NOT EXISTS pi_history_snapshots (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id), title TEXT NOT NULL
       ) STRICT;
       CREATE TABLE IF NOT EXISTS execution_slots (
        thread_id TEXT PRIMARY KEY, attempt_id TEXT UNIQUE NOT NULL,
        data TEXT NOT NULL CHECK(json_valid(data))
       ) STRICT;`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  providerUsed(id: string) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM turn_options
      WHERE json_extract(options, '$.selection.provider') = ? LIMIT 1`,
      )
      .get(id)
  }

  value(key: string): unknown {
    const data = this.db.prepare('SELECT data FROM workspace_settings WHERE name=?').get(key)?.data
    return typeof data === 'string' ? JSON.parse(data) : undefined
  }

  setValue(key: string, data: unknown) {
    this.db
      .prepare(
        'INSERT INTO workspace_settings VALUES (?,?) ON CONFLICT(name) DO UPDATE SET data=excluded.data',
      )
      .run(key, JSON.stringify(data))
  }

  recordMessage(messageId: string, threadId: string, turnId: number) {
    this.db.prepare('INSERT INTO submitted_messages VALUES (?,?,?)').run(messageId, threadId, turnId)
  }

  receipt(messageId: string) {
    const accepted = this.db
      .prepare('SELECT fingerprint FROM accepted_inputs WHERE message_id=?')
      .get(messageId)
    return (
      accepted ??
      this.db.prepare('SELECT thread_id,turn_id FROM submitted_messages WHERE message_id=?').get(messageId)
    )
  }

  ledger(): Ledger {
    const requests = this.db.prepare('SELECT data FROM delegated_requests ORDER BY rowid').all()
    const active = this.db.prepare('SELECT data FROM execution_slots').all()
    const clarifications = this.value('coordinator-clarifications') as Ledger['coordinatorClarifications']
    return {
      ...(clarifications && { coordinatorClarifications: clarifications }),
      requests: requests.map((row) => JSON.parse(String(row.data))),
      active: active.map((row) => JSON.parse(String(row.data))),
    }
  }

  saveLedger(state: Ledger, accepted?: Source) {
    transaction(this.db, () => {
      if (state.coordinatorClarifications)
        this.setValue('coordinator-clarifications', state.coordinatorClarifications)
      if (accepted?.fingerprint)
        this.db
          .prepare('INSERT INTO accepted_inputs VALUES (?,?)')
          .run(accepted.messageId, accepted.fingerprint)
      const save = this.db.prepare(`
        INSERT INTO delegated_requests VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET report_id=excluded.report_id, data=excluded.data
        WHERE delegated_requests.data<>excluded.data
      `)
      for (const r of state.requests)
        save.run(r.id, r.origin.threadId, r.origin.turnId, r.published ?? null, JSON.stringify(r))
      this.db.exec('DELETE FROM execution_slots')
      const slot = this.db.prepare('INSERT INTO execution_slots VALUES (?,?,?)')
      for (const a of state.active) slot.run(a.threadId, a.id, JSON.stringify(a))
    })
  }

  threads(): ThreadHistory[] {
    return this.db
      .prepare(
        `
        SELECT id,role,project,title FROM threads
        LEFT JOIN thread_scope ON thread_scope.thread_id=id
        LEFT JOIN pi_history_snapshots ON pi_history_snapshots.thread_id=id
        ORDER BY threads.rowid
        `,
      )
      .all()
      .map(
        (row) =>
          new ThreadHistory(
            this.db,
            String(row.id),
            row.role === null
              ? undefined
              : row.role === 'assistant'
                ? { role: 'assistant' }
                : { role: row.role as 'task' | 'coordinator', project: String(row.project) },
            typeof row.title === 'string' ? row.title : undefined,
          ),
      )
  }

  projectDisplays(): Map<string, ProjectRecord> {
    const rows = this.db
      .prepare(
        `
      SELECT d.project,d.name,d.icon,r.folder,r.detached FROM project_display d
      LEFT JOIN project_registration r ON d.project=r.project
    `,
      )
      .all()
    return new Map(
      rows.map(({ project, name, icon, folder, detached }) => [
        String(project),
        {
          display: {
            name: String(name),
            icon: icon as ProjectDisplay['icon'],
            ...(typeof folder === 'string' ? { folder } : {}),
          },
          detached: detached === 1,
        },
      ]),
    )
  }

  registerProject(project: string, { display, detached }: ProjectRecord, needsCoordinator: boolean) {
    let coordinator: ThreadHistory | undefined
    transaction(this.db, () => {
      if (needsCoordinator) coordinator = this.create({ role: 'coordinator', project })
      this.db
        .prepare(
          `
        INSERT INTO project_display VALUES (?,?,?)
        ON CONFLICT(project) DO UPDATE SET name=excluded.name
      `,
        )
        .run(project, display.name, display.icon)
      this.db
        .prepare(
          `
        INSERT INTO project_registration VALUES (?,?,?)
        ON CONFLICT(project) DO UPDATE SET folder=excluded.folder, detached=excluded.detached
      `,
        )
        .run(project, display.folder ?? null, Number(detached))
    })
    return { coordinator }
  }

  private insertThread(id: string, scope?: Scope) {
    this.db.prepare('INSERT INTO threads VALUES (?)').run(id)
    if (scope)
      this.db
        .prepare('INSERT INTO thread_scope VALUES(?,?,?)')
        .run(id, scope.role, scope.role === 'assistant' ? null : scope.project)
  }

  create(scope?: Scope): ThreadHistory {
    const id = randomUUID()
    transaction(this.db, () => this.insertThread(id, scope))
    return new ThreadHistory(this.db, id, scope)
  }

  search(query: string): SearchHit[] {
    if (typeof query !== 'string' || !query.trim()) return []
    const term = query.trim().slice(0, 512)
    // Search each conversation backwards on its composite key. A long chat with
    // many matching turns must not crowd another thread out of the picker.
    const matches = this.db
      .prepare(
        `
      SELECT t.thread_id AS threadId, t.id AS turnId,
        CASE WHEN instr(lower(t.prompt),lower(?)) > 0 THEN t.prompt ELSE t.reply END AS text
      FROM threads s JOIN thread_turns t ON t.thread_id=s.id AND t.id=(
        SELECT id FROM thread_turns WHERE thread_id=s.id
          AND (instr(lower(prompt),lower(?)) > 0 OR instr(lower(reply),lower(?)) > 0)
        ORDER BY id DESC LIMIT 1
      )
    `,
      )
      .all(term, term, term) as unknown as SearchHit[]
    return matches.map(({ threadId, turnId, text }) => {
      const start = Math.max(0, text.toLowerCase().indexOf(term.toLowerCase()) - 10)
      return { threadId, turnId, text: (start ? '…' : '') + text.slice(start, start + 100) }
    })
  }

  close() {
    this.db.close()
  }
}

// A conversation is given only its own history. All reads, writes and Pi checkpoints
// are bound to the same ID, including when two conversations both have a Turn 1.
export class ThreadHistory {
  private readonly db: DatabaseSync
  readonly id: ThreadId
  readonly scope?: Scope
  private readonly snapshotTitle?: string
  constructor(db: DatabaseSync, id: ThreadId, scope?: Scope, snapshotTitle?: string) {
    this.snapshotTitle = snapshotTitle
    this.scope = scope
    this.db = db
    this.id = id
  }

  get readOnlyHistory() {
    return this.snapshotTitle !== undefined
  }

  read(): Thread {
    const rows = this.db
      .prepare(
        'SELECT * FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) LEFT JOIN turn_relay USING(thread_id,id) LEFT JOIN turn_telemetry USING(thread_id,id) WHERE thread_id=? ORDER BY id',
      )
      .all(this.id) as unknown as Row[]
    return { id: this.id, turns: rows.map(asTurn) }
  }

  latest(): Turn | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) LEFT JOIN turn_relay USING(thread_id,id) LEFT JOIN turn_telemetry USING(thread_id,id) WHERE thread_id=? ORDER BY id DESC LIMIT 1',
      )
      .get(this.id)
    return row ? asTurn(row as unknown as Row) : undefined
  }

  at(id: number): Turn | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) LEFT JOIN turn_relay USING(thread_id,id) LEFT JOIN turn_telemetry USING(thread_id,id) WHERE thread_id=? AND id=?',
      )
      .get(this.id, id)
    return row ? asTurn(row as unknown as Row) : undefined
  }

  firstPrompt(): string {
    if (this.snapshotTitle !== undefined) return this.snapshotTitle
    return String(
      this.db
        .prepare(
          "SELECT COALESCE(NULLIF(prompt,''),json_extract(options,'$.files[0].name')) AS prompt FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) WHERE thread_id=? ORDER BY id LIMIT 1",
        )
        .get(this.id)?.prompt ?? '',
    )
  }

  lastModel(): string | null {
    const model = this.db
      .prepare(
        'SELECT model FROM thread_turns WHERE thread_id=? AND model IS NOT NULL ORDER BY id DESC LIMIT 1',
      )
      .get(this.id)?.model
    return typeof model === 'string' ? model : null
  }

  session(): Uint8Array | undefined {
    return this.db.prepare('SELECT session FROM thread_sessions WHERE thread_id=?').get(this.id)?.session as
      Uint8Array | undefined
  }

  save(turn: Turn, session?: Uint8Array, admitted?: () => void) {
    if (this.readOnlyHistory) throw new Error('Imported Pi history is read-only')
    if (turn.phase === 'completed' && !session?.length) throw new Error('Missing conversation session')
    transaction(this.db, () => {
      this.db
        .prepare(
          `
        INSERT INTO thread_turns (thread_id,id,phase,model,prompt,reply,error) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(thread_id,id) DO UPDATE SET phase=excluded.phase, model=excluded.model,
          reply=excluded.reply, error=excluded.error
      `,
        )
        .run(
          this.id,
          turn.id,
          turn.phase,
          turn.agent.model,
          turn.prompt.text,
          turn.reply?.text ?? null,
          turn.error,
        )
      if (turn.options && !turn.reply && turn.agent.model === null && turn.phase === 'running') {
        this.db
          .prepare('INSERT OR IGNORE INTO turn_options VALUES (?,?,?)')
          .run(this.id, turn.id, JSON.stringify(turn.options))
      }
      if (session && turn.phase === 'completed') {
        this.db
          .prepare('INSERT OR REPLACE INTO thread_sessions (thread_id,session) VALUES (?,?)')
          .run(this.id, session)
      }
      if (turn.relay && turn.phase === 'running') {
        this.db
          .prepare('INSERT OR IGNORE INTO turn_relay VALUES (?,?,?)')
          .run(this.id, turn.id, JSON.stringify(turn.relay))
      }
      if (turn.phase !== 'running') {
        if (turn.telemetry) {
          this.db
            .prepare('INSERT OR REPLACE INTO turn_telemetry VALUES (?,?,?)')
            .run(this.id, turn.id, JSON.stringify(turn.telemetry))
        } else {
          this.db.prepare('DELETE FROM turn_telemetry WHERE thread_id=? AND id=?').run(this.id, turn.id)
        }
      }
      admitted?.()
    })
  }
}
