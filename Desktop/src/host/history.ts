import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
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
  id: number
  phase: Phase
  model: string | null
  prompt: string
  reply: string | null
  error: string | null
}

function asTurn(row: Row): Turn {
  return {
    id: row.id,
    phase: row.phase,
    ...(row.options ? { options: JSON.parse(row.options) } : {}),
    error: row.error,
    agent: { harness: 'pi', model: row.model },
    prompt: { role: 'user', text: row.prompt },
    reply: row.reply === null ? null : { role: 'assistant', text: row.reply },
  }
}

function transaction(db: DatabaseSync, write: () => void) {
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
       ) STRICT;`)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  threads(): ThreadHistory[] {
    return this.db
      .prepare(
        'SELECT id,role,project FROM threads LEFT JOIN thread_scope ON thread_id=id ORDER BY threads.rowid',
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
          ),
      )
  }

  create(scope?: Scope): ThreadHistory {
    const id = randomUUID()
    transaction(this.db, () => {
      this.db.prepare('INSERT INTO threads VALUES (?)').run(id)
      if (scope)
        this.db
          .prepare('INSERT INTO thread_scope VALUES(?,?,?)')
          .run(id, scope.role, scope.role === 'assistant' ? null : scope.project)
    })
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
  constructor(db: DatabaseSync, id: ThreadId, scope?: Scope) {
    this.scope = scope
    this.db = db
    this.id = id
  }

  read(): Thread {
    const rows = this.db
      .prepare(
        'SELECT * FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) WHERE thread_id=? ORDER BY id',
      )
      .all(this.id) as unknown as Row[]
    return { id: this.id, turns: rows.map(asTurn) }
  }

  latest(): Turn | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM thread_turns LEFT JOIN turn_options USING(thread_id,id) WHERE thread_id=? ORDER BY id DESC LIMIT 1',
      )
      .get(this.id)
    return row ? asTurn(row as unknown as Row) : undefined
  }

  firstPrompt(): string {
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

  save(turn: Turn, session?: Uint8Array) {
    if (turn.phase === 'completed' && !session?.length) throw new Error('Missing Pi session')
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
    })
  }
}
