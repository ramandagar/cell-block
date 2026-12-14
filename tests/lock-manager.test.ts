import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { CellBlockDatabase } from "../src/storage/database.js";
import { LockManager } from "../src/core/lock-manager.js";

describe("LockManager (Deterministic SQLite Booking Clerk)", () => {
  let storage: CellBlockDatabase;
  let lockManager: LockManager;
  const allSlots = ["sat_5pm", "sun_11am", "mon_7pm"];

  beforeEach(() => {
    storage = new CellBlockDatabase(":memory:");
    lockManager = new LockManager(storage.db, 60_000);
  });

  afterEach(() => {
    storage.close();
  });

  it("grants an exclusive hold to the first thread and rejects a second thread with open alternatives", () => {
    const t0 = 1_700_000_000_000;
    const resA = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_a",
      allSlotIds: allSlots,
      nowMs: t0,
    });
    expect(resA.granted).toBe(true);
    expect(resA.hold?.slotId).toBe("sat_5pm");
    expect(resA.hold?.status).toBe("HELD");

    const resB = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_b",
      allSlotIds: allSlots,
      nowMs: t0 + 1000,
    });
    expect(resB.granted).toBe(false);
    expect(resB.heldByOtherThread).toBe(true);
    expect(resB.alternativeSlotIds).toEqual(["sun_11am", "mon_7pm"]);
    expect(lockManager.verifyNoDoubleBookings(t0 + 1000).ok).toBe(true);
  });

  it("auto-expires stale holds after TTL so a crashed agent never blocks a slot forever", () => {
    const t0 = 1_700_000_000_000;
    const resA = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_crashed",
      allSlotIds: allSlots,
      ttlMs: 30_000,
      nowMs: t0,
    });
    expect(resA.granted).toBe(true);

    // Still locked at t0 + 29s
    const blocked = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_b",
      allSlotIds: allSlots,
      nowMs: t0 + 29_000,
    });
    expect(blocked.granted).toBe(false);

    // Automatically expired and reclaimed at t0 + 31s
    const reclaimed = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_b",
      allSlotIds: allSlots,
      nowMs: t0 + 31_000,
    });
    expect(reclaimed.granted).toBe(true);
    expect(reclaimed.hold?.threadId).toBe("thread_b");
    expect(lockManager.verifyNoDoubleBookings(t0 + 31_000).ok).toBe(true);
  });

  it("prevents a single thread from hoarding multiple temporary holds", () => {
    const t0 = 1_700_000_000_000;
    lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_a",
      allSlotIds: allSlots,
      nowMs: t0,
    });
    lockManager.acquireHold({
      slotId: "sun_11am",
      threadId: "thread_a",
      allSlotIds: allSlots,
      nowMs: t0 + 1000,
    });

    const active = lockManager.getActiveHolds(t0 + 2000);
    expect(active).toHaveLength(1);
    expect(active[0].slotId).toBe("sun_11am");
  });

  it("promotes a HELD slot to CONFIRMED after human approval and keeps it locked past TTL", () => {
    const t0 = 1_700_000_000_000;
    lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_a",
      allSlotIds: allSlots,
      ttlMs: 10_000,
      nowMs: t0,
    });

    const confirmed = lockManager.confirmHold("sat_5pm", "thread_a", t0 + 2000);
    expect(confirmed?.status).toBe("CONFIRMED");

    // Even after original TTL passes, CONFIRMED slot cannot be taken by another thread
    const stealAttempt = lockManager.acquireHold({
      slotId: "sat_5pm",
      threadId: "thread_b",
      allSlotIds: allSlots,
      nowMs: t0 + 50_000,
    });
    expect(stealAttempt.granted).toBe(false);
    expect(stealAttempt.heldByOtherThread).toBe(true);
  });
});
