import { DatabaseSync } from 'node:sqlite'
import type { Phase, Thread, Turn } from '../thread.ts'

interface Row {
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
    error: row.error,
    agent: { harness: 'pi', model: row.model },
    prompt: { role: 'user', text: row.prompt },
    reply: row.reply === null ? null : { role: 'assistant', text: row.reply },
  }
}

export class History {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 4294967295),
        phase TEXT NOT NULL CHECK (phase IN ('running','answered','completed','cancelled','failed')),
        model TEXT, prompt TEXT NOT NULL, reply TEXT, error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS context (
        id INTEGER PRIMARY KEY CHECK (id = 1), session BLOB NOT NULL
      ) STRICT;
    `)
  }

  read(): Thread {
    const rows = this.db.prepare('SELECT * FROM turns ORDER BY id').all() as unknown as Row[]
    return { id: 'local', turns: rows.map(asTurn) }
  }

  latest(): Turn | undefined {
    const row = this.db.prepare('SELECT * FROM turns ORDER BY id DESC LIMIT 1').get()
    return row ? asTurn(row as unknown as Row) : undefined
  }

  session(): Uint8Array | undefined {
    return this.db.prepare('SELECT session FROM context WHERE id=1').get()?.session as Uint8Array | undefined
  }

  // A failed or interrupted attempt stays visible but never replaces the last usable Pi session.
  save(turn: Turn, session?: Uint8Array) {
    if (turn.phase === 'completed' && !session?.length) throw new Error('Missing Pi session')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare(
          `
        INSERT INTO turns (id,phase,model,prompt,reply,error) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET phase=excluded.phase, model=excluded.model,
          reply=excluded.reply, error=excluded.error
      `,
        )
        .run(turn.id, turn.phase, turn.agent.model, turn.prompt.text, turn.reply?.text ?? null, turn.error)
      if (session && turn.phase === 'completed') {
        this.db.prepare('INSERT OR REPLACE INTO context (id, session) VALUES (1, ?)').run(session)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.db.close()
  }
}
