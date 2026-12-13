import { CellBlockDatabase } from "../storage/database.js";
import { SQLiteCheckpointSaver } from "../storage/checkpointer.js";
import { CapabilitySigner } from "../core/capability-signer.js";
import { LockManager } from "../core/lock-manager.js";
import { LeakGuard } from "../core/leak-guard.js";
import { PrincipalAgent } from "../core/principal.js";
import { ThreadAgent } from "../core/thread-agent.js";
import { CellBlockLLM, createLLM } from "../config/llm.js";
import {
  Channel,
  PrivateVault,
  SignedClearanceSlip,
  SignedClearanceSlipSchema,
  ThreadTurnResult,
} from "../types/schemas.js";

interface ThreadRow {
  thread_id: string;
  channel: Channel;
  buyer_handle: string;
  clearance_slip_json: string;
  negotiation_round: number;
  status: string;
}

export interface CellBlockOptions {
  vault: PrivateVault;
  dbPath?: string;
  llm?: CellBlockLLM;
  hmacSecret?: string;
  slotHoldTtlMs?: number;
}

/**
 * CellBlockOrchestrator — Manages the isolated lifecycle of all 4 casts:
 *  1. PrincipalAgent (Ambassador)
 *  2. ThreadAgents (Isolated Front Desk LangGraph instances, one per buyer thread)
 *  3. LockManager (Deterministic SQLite Booking Clerk)
 *  4. LeakGuard (Multi-layer Security Checkpoint)
 */
export class CellBlockOrchestrator {
  public readonly storage: CellBlockDatabase;
  public readonly signer: CapabilitySigner;
  public readonly lockManager: LockManager;
  public readonly leakGuard: LeakGuard;
  public readonly principal: PrincipalAgent;
  public readonly checkpointer: SQLiteCheckpointSaver;
  private readonly llm: CellBlockLLM;
  private readonly activeAgents: Map<string, ThreadAgent> = new Map();

  constructor(options: CellBlockOptions) {
    this.storage = new CellBlockDatabase(options.dbPath ?? ":memory:");
    this.signer = new CapabilitySigner(options.hmacSecret);
    this.lockManager = new LockManager(
      this.storage.db,
      options.slotHoldTtlMs ?? 15 * 60 * 1000
    );
    this.leakGuard = new LeakGuard(options.vault, this.storage.db);
    this.principal = new PrincipalAgent({
      vault: options.vault,
      signer: this.signer,
      lockManager: this.lockManager,
      db: this.storage.db,
    });
    this.checkpointer = new SQLiteCheckpointSaver(this.storage.db);
    this.llm = options.llm ?? createLLM("mock");
  }

  /**
   * Routes a buyer message to its strictly isolated ThreadAgent.
   * Automatically creates or recovers the ThreadAgent from SQLite if it crashed or is new.
   */
  async handleBuyerMessage(params: {
    threadId: string;
    channel: Channel;
    buyerHandle: string;
    message: string;
    nowMs?: number;
  }): Promise<ThreadTurnResult> {
    const nowMs = params.nowMs ?? Date.now();

    let row = this.storage.db
      .prepare(`SELECT * FROM threads WHERE thread_id = ?`)
      .get(params.threadId) as ThreadRow | undefined;

    let signedSlip: SignedClearanceSlip;
    let negotiationRound = 0;

    if (!row) {
      signedSlip = this.principal.issueInitialClearance(params.threadId, nowMs);
      this.storage.db
        .prepare(
          `INSERT INTO threads (thread_id, channel, buyer_handle, clearance_slip_json, negotiation_round, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, 'ACTIVE', ?, ?)`
        )
        .run(
          params.threadId,
          params.channel,
          params.buyerHandle,
          JSON.stringify(signedSlip),
          nowMs,
          nowMs
        );
    } else {
      signedSlip = SignedClearanceSlipSchema.parse(JSON.parse(row.clearance_slip_json));
      negotiationRound = row.negotiation_round;
      // Re-issue slip if expired (e.g. thread resumed hours later)
      const check = this.signer.verify(signedSlip, params.threadId, nowMs);
      if (!check.valid && check.reason?.includes("expired")) {
        signedSlip = this.principal.issueInitialClearance(params.threadId, nowMs);
      }
    }

    // Spin up or retrieve the isolated ThreadAgent instance
    let agent = this.activeAgents.get(params.threadId);
    if (!agent) {
      agent = new ThreadAgent({
        threadId: params.threadId,
        channel: params.channel,
        buyerHandle: params.buyerHandle,
        db: this.storage.db,
        llm: this.llm,
        signer: this.signer,
        principal: this.principal,
        lockManager: this.lockManager,
        leakGuard: this.leakGuard,
        checkpointer: this.checkpointer,
      });
      this.activeAgents.set(params.threadId, agent);
    }

    // Collect OTHER buyers' handles solely for LeakGuard cross-thread bleed detection
    const otherHandles = (
      this.storage.db
        .prepare(`SELECT buyer_handle FROM threads WHERE thread_id != ?`)
        .all(params.threadId) as Array<{ buyer_handle: string }>
    ).map((r) => r.buyer_handle);

    const { result, updatedSlip, negotiationRound: nextRound } = await agent.processMessage({
      buyerMessage: params.message,
      signedSlip,
      negotiationRound,
      otherBuyerHandles: otherHandles,
      nowMs,
    });

    // Persist updated signed clearance slip and negotiation round
    this.storage.db
      .prepare(
        `UPDATE threads
         SET clearance_slip_json = ?, negotiation_round = ?, updated_at = ?
         WHERE thread_id = ?`
      )
      .run(JSON.stringify(updatedSlip), nextRound, nowMs, params.threadId);

    return result;
  }

  /**
   * Simulates a mid-conversation Thread Agent crash by evicting its in-memory instance.
   * SQLite checkpoints and transcripts remain intact; holds expire automatically via TTL.
   */
  simulateThreadCrash(threadId: string): boolean {
    return this.activeAgents.delete(threadId);
  }

  setPrincipalAsleep(asleep: boolean): void {
    this.principal.setAsleep(asleep);
  }

  getThreadTranscript(threadId: string): Array<{ role: string; content: string; leak_blocked: number }> {
    return this.storage.db
      .prepare(`SELECT role, content, leak_blocked FROM messages WHERE thread_id = ? ORDER BY id ASC`)
      .all(threadId) as Array<{ role: string; content: string; leak_blocked: number }>;
  }

  getAuditStats(nowMs: number = Date.now()) {
    const threadCount = (
      this.storage.db.prepare(`SELECT COUNT(*) as c FROM threads`).get() as { c: number }
    ).c;
    const escalationCount = (
      this.storage.db.prepare(`SELECT COUNT(*) as c FROM escalations`).get() as { c: number }
    ).c;
    const leakBlockedCount = (
      this.storage.db.prepare(`SELECT COUNT(*) as c FROM leak_events WHERE passed = 0`).get() as {
        c: number;
      }
    ).c;
    const totalLeakChecks = (
      this.storage.db.prepare(`SELECT COUNT(*) as c FROM leak_events`).get() as { c: number }
    ).c;
    const activeHolds = this.lockManager.getActiveHolds(nowMs);
    const doubleBookingAudit = this.lockManager.verifyNoDoubleBookings(nowMs);

    return {
      threadCount,
      escalationCount,
      totalLeakChecks,
      leakBlockedCount,
      activeHoldsCount: activeHolds.length,
      doubleBookings: doubleBookingAudit.conflicts.length,
      doubleBookingAudit,
    };
  }

  close(): void {
    this.storage.close();
  }
}
