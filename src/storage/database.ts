import Database from "better-sqlite3";

/**
 * Shared SQLite database for Cell Block.
 * Hosts:
 *  - Isolated thread records & transcripts
 *  - Deterministic Lock Manager holds (with atomic UNIQUE active-slot constraint)
 *  - A2A Escalation audit trail
 *  - Leak Guard security event log
 *  - LangGraph checkpoint & pending-write tables (shared SQLite setup)
 */
export class CellBlockDatabase {
  public readonly db: Database.Database;

  constructor(dbPath: string = ":memory:") {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        buyer_handle TEXT NOT NULL,
        clearance_slip_json TEXT NOT NULL,
        negotiation_round INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('buyer', 'assistant', 'system')),
        content TEXT NOT NULL,
        leak_blocked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(thread_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);

      CREATE TABLE IF NOT EXISTS slot_holds (
        hold_id TEXT PRIMARY KEY,
        slot_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('HELD', 'CONFIRMED', 'RELEASED', 'EXPIRED')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        confirmed_at INTEGER
      );
      -- Structural database-level guarantee: at most ONE active (HELD or CONFIRMED) row per slot_id.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_slot_holds_unique_active
        ON slot_holds(slot_id)
        WHERE status IN ('HELD', 'CONFIRMED');
      CREATE INDEX IF NOT EXISTS idx_slot_holds_thread ON slot_holds(thread_id, status);

      CREATE TABLE IF NOT EXISTS escalations (
        request_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_json TEXT NOT NULL,
        directive_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leak_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        passed INTEGER NOT NULL,
        violations_json TEXT NOT NULL,
        original_draft TEXT NOT NULL,
        sanitized_output TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- LangGraph SQLite Checkpointer tables (shared DB)
      CREATE TABLE IF NOT EXISTS lg_checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        type TEXT,
        checkpoint BLOB NOT NULL,
        metadata BLOB NOT NULL,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      );

      CREATE TABLE IF NOT EXISTS lg_writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT,
        value BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      );
    `);
  }

  close(): void {
    this.db.close();
  }
}
