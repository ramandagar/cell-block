import Database from "better-sqlite3";
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: Buffer;
  metadata: Buffer;
}

interface WriteRow {
  task_id: string;
  channel: string;
  type: string | null;
  value: Buffer | null;
}

/**
 * SQLite-backed LangGraph BaseCheckpointSaver sharing the exact same SQLite database
 * as the Lock Manager and thread transcripts. Enables deterministic crash recovery
 * for any Thread Agent without external services.
 */
export class SQLiteCheckpointSaver extends BaseCheckpointSaver {
  private readonly db: Database.Database;

  constructor(db: Database.Database, serde?: SerializerProtocol) {
    super(serde);
    this.db = db;
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;

    if (!threadId) return undefined;

    let row: CheckpointRow | undefined;
    if (checkpointId) {
      row = this.db
        .prepare(
          `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
           FROM lg_checkpoints
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`
        )
        .get(threadId, checkpointNs, checkpointId) as CheckpointRow | undefined;
    } else {
      row = this.db
        .prepare(
          `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
           FROM lg_checkpoints
           WHERE thread_id = ? AND checkpoint_ns = ?
           ORDER BY checkpoint_id DESC
           LIMIT 1`
        )
        .get(threadId, checkpointNs) as CheckpointRow | undefined;
    }

    if (!row) return undefined;

    const checkpoint = (await this.serde.loadsTyped(
      row.type ?? "json",
      row.checkpoint
    )) as Checkpoint;
    const metadata = (await this.serde.loadsTyped(
      row.type ?? "json",
      row.metadata
    )) as CheckpointMetadata;

    const writeRows = this.db
      .prepare(
        `SELECT task_id, channel, type, value
         FROM lg_writes
         WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?
         ORDER BY idx ASC`
      )
      .all(threadId, checkpointNs, row.checkpoint_id) as WriteRow[];

    const pendingWrites: [string, string, unknown][] = [];
    for (const w of writeRows) {
      const val = w.value ? await this.serde.loadsTyped(w.type ?? "json", w.value) : null;
      pendingWrites.push([w.task_id, w.channel, val]);
    }

    return {
      config: {
        configurable: {
          thread_id: row.thread_id,
          checkpoint_ns: row.checkpoint_ns,
          checkpoint_id: row.checkpoint_id,
        },
      },
      checkpoint,
      metadata,
      parentConfig: row.parent_checkpoint_id
        ? {
            configurable: {
              thread_id: row.thread_id,
              checkpoint_ns: row.checkpoint_ns,
              checkpoint_id: row.parent_checkpoint_id,
            },
          }
        : undefined,
      pendingWrites,
    };
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    if (!threadId) return;

    const limit = options?.limit ?? 50;
    const rows = this.db
      .prepare(
        `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata
         FROM lg_checkpoints
         WHERE thread_id = ? AND checkpoint_ns = ?
         ORDER BY checkpoint_id DESC
         LIMIT ?`
      )
      .all(threadId, checkpointNs, limit) as CheckpointRow[];

    for (const row of rows) {
      const checkpoint = (await this.serde.loadsTyped(
        row.type ?? "json",
        row.checkpoint
      )) as Checkpoint;
      const metadata = (await this.serde.loadsTyped(
        row.type ?? "json",
        row.metadata
      )) as CheckpointMetadata;

      yield {
        config: {
          configurable: {
            thread_id: row.thread_id,
            checkpoint_ns: row.checkpoint_ns,
            checkpoint_id: row.checkpoint_id,
          },
        },
        checkpoint,
        metadata,
        parentConfig: row.parent_checkpoint_id
          ? {
              configurable: {
                thread_id: row.thread_id,
                checkpoint_ns: row.checkpoint_ns,
                checkpoint_id: row.parent_checkpoint_id,
              },
            }
          : undefined,
      };
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const parentCheckpointId = (config.configurable?.checkpoint_id as string | undefined) ?? null;

    const [type, serializedCheckpoint] = this.serde.dumpsTyped(checkpoint);
    const [, serializedMetadata] = this.serde.dumpsTyped(metadata);

    this.db
      .prepare(
        `INSERT OR REPLACE INTO lg_checkpoints
         (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        threadId,
        checkpointNs,
        checkpoint.id,
        parentCheckpointId,
        type,
        Buffer.from(serializedCheckpoint),
        Buffer.from(serializedMetadata)
      );

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const checkpointId = config.configurable?.checkpoint_id as string;

    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO lg_writes
       (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const tx = this.db.transaction(() => {
      writes.forEach(([channel, value], idx) => {
        const [type, serialized] = this.serde.dumpsTyped(value);
        stmt.run(
          threadId,
          checkpointNs,
          checkpointId,
          taskId,
          idx,
          String(channel),
          type,
          Buffer.from(serialized)
        );
      });
    });

    tx();
  }
}
