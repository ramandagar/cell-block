import crypto from "node:crypto";
import Database from "better-sqlite3";
import { HoldResult, HoldResultSchema, SlotHold, SlotHoldSchema } from "../types/schemas.js";

interface HoldRow {
  hold_id: string;
  slot_id: string;
  thread_id: string;
  status: "HELD" | "CONFIRMED" | "RELEASED" | "EXPIRED";
  created_at: number;
  expires_at: number;
  confirmed_at: number | null;
}

function rowToHold(row: HoldRow): SlotHold {
  return SlotHoldSchema.parse({
    holdId: row.hold_id,
    slotId: row.slot_id,
    threadId: row.thread_id,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    confirmedAt: row.confirmed_at,
  });
}

/**
 * Cast #3: The Lock Manager (Booking Clerk).
 *
 * Deliberately 100% deterministic, non-AI SQLite record-keeper.
 * Uses SQLite IMMEDIATE write transactions + a partial UNIQUE index on active slot_ids
 * so double-booking is structurally impossible even under concurrent threads or confused AIs.
 * Holds auto-expire via TTL so a crashed or abandoned Thread Agent can never deadlock a slot.
 */
export class LockManager {
  private readonly db: Database.Database;
  private readonly defaultTtlMs: number;

  constructor(db: Database.Database, defaultTtlMs: number = 15 * 60 * 1000) {
    this.db = db;
    this.defaultTtlMs = defaultTtlMs;
  }

  /**
   * Expires all HELD locks whose TTL has elapsed.
   */
  expireStaleHolds(nowMs: number = Date.now()): number {
    const info = this.db
      .prepare(
        `UPDATE slot_holds
         SET status = 'EXPIRED'
         WHERE status = 'HELD' AND expires_at <= ?`
      )
      .run(nowMs);
    return info.changes;
  }

  /**
   * Atomically attempts to acquire an exclusive hold on `slotId` for `threadId`.
   */
  acquireHold(params: {
    slotId: string;
    threadId: string;
    allSlotIds: string[];
    ttlMs?: number;
    nowMs?: number;
  }): HoldResult {
    const { slotId, threadId, allSlotIds } = params;
    const ttlMs = params.ttlMs ?? this.defaultTtlMs;
    const nowMs = params.nowMs ?? Date.now();

    const tx = this.db.transaction((): HoldResult => {
      // Step 1: Reclaim any expired holds first inside the write lock.
      this.db
        .prepare(
          `UPDATE slot_holds
           SET status = 'EXPIRED'
           WHERE status = 'HELD' AND expires_at <= ?`
        )
        .run(nowMs);

      // Step 2: Check if an active hold already exists for this slot.
      const existing = this.db
        .prepare(
          `SELECT * FROM slot_holds
           WHERE slot_id = ? AND status IN ('HELD', 'CONFIRMED')
           LIMIT 1`
        )
        .get(slotId) as HoldRow | undefined;

      if (existing) {
        if (existing.thread_id === threadId) {
          // Idempotent refresh for the same thread (if still HELD, extend TTL).
          if (existing.status === "HELD") {
            const newExpiry = nowMs + ttlMs;
            this.db
              .prepare(`UPDATE slot_holds SET expires_at = ? WHERE hold_id = ?`)
              .run(newExpiry, existing.hold_id);
            existing.expires_at = newExpiry;
          }
          return HoldResultSchema.parse({
            granted: true,
            reason:
              existing.status === "CONFIRMED"
                ? "Slot is already confirmed for this thread."
                : "Existing hold refreshed for this thread.",
            hold: rowToHold(existing),
            heldByOtherThread: false,
            alternativeSlotIds: [],
          });
        }

        // Held by someone else -> compute available alternatives deterministically.
        const takenRows = this.db
          .prepare(
            `SELECT slot_id FROM slot_holds WHERE status IN ('HELD', 'CONFIRMED')`
          )
          .all() as { slot_id: string }[];
        const takenSet = new Set(takenRows.map((r) => r.slot_id));
        const alternatives = allSlotIds.filter((id) => !takenSet.has(id));

        return HoldResultSchema.parse({
          granted: false,
          reason: `Slot ${slotId} is currently ${existing.status.toLowerCase()} by another buyer.`,
          hold: null,
          heldByOtherThread: true,
          alternativeSlotIds: alternatives,
        });
      }

      // Step 3: Release any *other* temporary HELD slot held by this same thread
      // so one buyer cannot hoard multiple slots at once.
      this.db
        .prepare(
          `UPDATE slot_holds
           SET status = 'RELEASED'
           WHERE thread_id = ? AND status = 'HELD' AND slot_id != ?`
        )
        .run(threadId, slotId);

      // Step 4: Insert the new exclusive hold.
      const holdId = `hold_${crypto.randomUUID().slice(0, 12)}`;
      const expiresAt = nowMs + ttlMs;

      this.db
        .prepare(
          `INSERT INTO slot_holds (hold_id, slot_id, thread_id, status, created_at, expires_at, confirmed_at)
           VALUES (?, ?, ?, 'HELD', ?, ?, NULL)`
        )
        .run(holdId, slotId, threadId, nowMs, expiresAt);

      const created: SlotHold = {
        holdId,
        slotId,
        threadId,
        status: "HELD",
        createdAt: nowMs,
        expiresAt,
        confirmedAt: null,
      };

      return HoldResultSchema.parse({
        granted: true,
        reason: `Exclusive hold granted on ${slotId} until ${new Date(expiresAt).toISOString()}.`,
        hold: created,
        heldByOtherThread: false,
        alternativeSlotIds: [],
      });
    });

    // BEGIN IMMEDIATE guarantees atomic serialization of concurrent writers in SQLite.
    return tx.immediate();
  }

  /**
   * Promotes an active HELD lock to CONFIRMED after Principal / human final approval.
   */
  confirmHold(slotId: string, threadId: string, nowMs: number = Date.now()): SlotHold | null {
    const tx = this.db.transaction((): SlotHold | null => {
      this.expireStaleHolds(nowMs);
      const existing = this.db
        .prepare(
          `SELECT * FROM slot_holds
           WHERE slot_id = ? AND thread_id = ? AND status = 'HELD'
           LIMIT 1`
        )
        .get(slotId, threadId) as HoldRow | undefined;

      if (!existing) return null;

      this.db
        .prepare(
          `UPDATE slot_holds
           SET status = 'CONFIRMED', confirmed_at = ?
           WHERE hold_id = ?`
        )
        .run(nowMs, existing.hold_id);

      return rowToHold({ ...existing, status: "CONFIRMED", confirmed_at: nowMs });
    });

    return tx.immediate();
  }

  /**
   * Releases a thread's active hold on a slot.
   */
  releaseHold(slotId: string, threadId: string): boolean {
    const info = this.db
      .prepare(
        `UPDATE slot_holds
         SET status = 'RELEASED'
         WHERE slot_id = ? AND thread_id = ? AND status IN ('HELD', 'CONFIRMED')`
      )
      .run(slotId, threadId);
    return info.changes > 0;
  }

  /**
   * Returns all currently active (HELD or CONFIRMED) holds after expiring stale ones.
   */
  getActiveHolds(nowMs: number = Date.now()): SlotHold[] {
    this.expireStaleHolds(nowMs);
    const rows = this.db
      .prepare(
        `SELECT * FROM slot_holds
         WHERE status IN ('HELD', 'CONFIRMED')
         ORDER BY created_at ASC`
      )
      .all() as HoldRow[];
    return rows.map(rowToHold);
  }

  /**
   * Returns available slot IDs from `allSlotIds` that are not currently HELD or CONFIRMED.
   */
  getAvailableSlotIds(allSlotIds: string[], nowMs: number = Date.now()): string[] {
    const active = this.getActiveHolds(nowMs);
    const taken = new Set(active.map((h) => h.slotId));
    return allSlotIds.filter((id) => !taken.has(id));
  }

  /**
   * Structural invariant audit: verifies zero double-bookings exist in active holds.
   */
  verifyNoDoubleBookings(nowMs: number = Date.now()): { ok: boolean; conflicts: string[] } {
    const active = this.getActiveHolds(nowMs);
    const seen = new Map<string, string>();
    const conflicts: string[] = [];

    for (const hold of active) {
      const prior = seen.get(hold.slotId);
      if (prior && prior !== hold.threadId) {
        conflicts.push(`${hold.slotId} held by both ${prior} and ${hold.threadId}`);
      }
      seen.set(hold.slotId, hold.threadId);
    }

    return { ok: conflicts.length === 0, conflicts };
  }
}
