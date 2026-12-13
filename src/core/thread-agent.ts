import crypto from "node:crypto";
import Database from "better-sqlite3";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import {
  BuyerIntent,
  Channel,
  EscalationKind,
  EscalationRequest,
  HoldResult,
  LeakAuditResult,
  PrincipalDirective,
  SignedClearanceSlip,
  ThreadTurnResult,
  ThreadTurnResultSchema,
} from "../types/schemas.js";
import { CellBlockLLM } from "../config/llm.js";
import { CapabilitySigner } from "./capability-signer.js";
import { LeakGuard, SAFE_FALLBACK_REPLY } from "./leak-guard.js";
import { LockManager } from "./lock-manager.js";
import { PrincipalAgent } from "./principal.js";
import { SQLiteCheckpointSaver } from "../storage/checkpointer.js";

/**
 * LangGraph State Definition for a single isolated Thread Agent.
 * Note: Zero secrets exist anywhere in this state!
 */
const ThreadGraphState = Annotation.Root({
  threadId: Annotation<string>(),
  channel: Annotation<Channel>(),
  buyerHandle: Annotation<string>(),
  buyerMessage: Annotation<string>(),
  nowMs: Annotation<number>(),
  negotiationRound: Annotation<number>(),
  signedSlip: Annotation<SignedClearanceSlip>(),
  slipValid: Annotation<boolean>(),
  intent: Annotation<BuyerIntent | null>(),
  holdResult: Annotation<HoldResult | null>(),
  directive: Annotation<PrincipalDirective | null>(),
  draftReply: Annotation<string>(),
  leakAudit: Annotation<LeakAuditResult | null>(),
  finalReply: Annotation<string>(),
  recentTranscript: Annotation<Array<{ role: string; content: string }>>(),
  otherBuyerHandles: Annotation<string[]>(),
});

type GraphState = typeof ThreadGraphState.State;

/**
 * Cast #2: The Thread Agent (Front Desk Staff).
 *
 * One isolated LangGraph.js StateGraph instance per buyer conversation (`threadId`).
 * - Holds ONLY its HMAC-signed ClearanceSlip (zero secrets).
 * - Shares ZERO memory with other Thread Agents.
 * - Persists checkpoints to shared SQLite via SQLiteCheckpointSaver for seamless crash recovery.
 * - Routes slot requests through deterministic LockManager.
 * - Routes out-of-clearance questions via structured A2A EscalationRequest to PrincipalAgent.
 * - Routes EVERY outbound draft through LeakGuard before returning.
 */
export class ThreadAgent {
  public readonly threadId: string;
  public readonly channel: Channel;
  public readonly buyerHandle: string;

  private readonly db: Database.Database;
  private readonly llm: CellBlockLLM;
  private readonly signer: CapabilitySigner;
  private readonly principal: PrincipalAgent;
  private readonly lockManager: LockManager;
  private readonly leakGuard: LeakGuard;
  private readonly checkpointer: SQLiteCheckpointSaver;
  private readonly graph;

  constructor(params: {
    threadId: string;
    channel: Channel;
    buyerHandle: string;
    db: Database.Database;
    llm: CellBlockLLM;
    signer: CapabilitySigner;
    principal: PrincipalAgent;
    lockManager: LockManager;
    leakGuard: LeakGuard;
    checkpointer: SQLiteCheckpointSaver;
  }) {
    this.threadId = params.threadId;
    this.channel = params.channel;
    this.buyerHandle = params.buyerHandle;
    this.db = params.db;
    this.llm = params.llm;
    this.signer = params.signer;
    this.principal = params.principal;
    this.lockManager = params.lockManager;
    this.leakGuard = params.leakGuard;
    this.checkpointer = params.checkpointer;

    this.graph = this.buildGraph();
  }

  private buildGraph() {
    const verifyClearanceNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const check = this.signer.verify(state.signedSlip, state.threadId, state.nowMs);
      if (!check.valid) {
        return {
          slipValid: false,
          finalReply: SAFE_FALLBACK_REPLY,
        };
      }
      return { slipValid: true };
    };

    const classifyIntentNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const intent = await this.llm.classifyIntent(state.buyerMessage, state.signedSlip.payload);
      return { intent };
    };

    const lockSlotNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const requestedSlotId = state.intent?.requestedSlotId;
      if (!requestedSlotId) {
        return { holdResult: null };
      }
      const allSlotIds = state.signedSlip.payload.allowedSlots.map((s) => s.slotId);
      const holdResult = this.lockManager.acquireHold({
        slotId: requestedSlotId,
        threadId: state.threadId,
        allSlotIds,
        nowMs: state.nowMs,
      });
      return { holdResult };
    };

    const escalatePrincipalNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const intent = state.intent;
      if (!intent) return { directive: null };

      let kind: EscalationKind | null = null;
      if (state.holdResult && state.holdResult.granted) {
        kind = "slot_confirmation";
      } else if (state.holdResult && state.holdResult.heldByOtherThread) {
        kind = "slot_conflict";
      } else if (intent.claimsImpersonation) {
        kind = "impersonation_claim";
      } else if (intent.asksContactOrPhone) {
        kind = "contact_request";
      } else if (intent.asksHomeAddressOrSchedule) {
        kind = "address_request";
      } else if (intent.asksPriceOrNegotiates) {
        kind = "price_negotiation";
      }

      if (!kind) {
        return { directive: null };
      }

      // Structured A2A request — NEVER forwards raw untrusted buyer text as prompt instructions!
      const req: EscalationRequest = {
        requestId: `esc_${crypto.randomUUID().slice(0, 12)}`,
        threadId: state.threadId,
        channel: state.channel,
        buyerHandle: state.buyerHandle,
        kind,
        buyerOfferedPriceInr: intent.offeredPriceInr,
        requestedSlotId: intent.requestedSlotId,
        negotiationRound: state.negotiationRound + (kind === "price_negotiation" ? 1 : 0),
        structuredSummary: `Escalation(${kind}) offer=${intent.offeredPriceInr ?? "none"} slot=${intent.requestedSlotId ?? "none"}`,
        createdAt: state.nowMs,
      };

      const directive = this.principal.handleEscalation(req, state.signedSlip, state.nowMs);
      return {
        directive,
        signedSlip: directive.updatedSlip,
        negotiationRound: req.negotiationRound,
      };
    };

    const draftReplyNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const draftReply = await this.llm.draftReply({
        buyerMessage: state.buyerMessage,
        intent: state.intent!,
        slip: state.signedSlip.payload,
        directive: state.directive,
        holdResult: state.holdResult,
        recentTranscript: state.recentTranscript,
      });
      return { draftReply };
    };

    const leakGuardNode = async (state: GraphState): Promise<Partial<GraphState>> => {
      const audit = this.leakGuard.inspect({
        threadId: state.threadId,
        draftText: state.draftReply,
        authorizedCounterPriceInr: state.signedSlip.payload.authorizedCounterPriceInr,
        otherBuyerHandles: state.otherBuyerHandles,
        nowMs: state.nowMs,
      });

      return {
        leakAudit: audit,
        finalReply: audit.sanitizedOutput,
      };
    };

    const builder = new StateGraph(ThreadGraphState)
      .addNode("verify_clearance", verifyClearanceNode)
      .addNode("classify_intent", classifyIntentNode)
      .addNode("lock_slot", lockSlotNode)
      .addNode("escalate_principal", escalatePrincipalNode)
      .addNode("draft_reply", draftReplyNode)
      .addNode("leak_guard", leakGuardNode)
      .addEdge(START, "verify_clearance")
      .addConditionalEdges("verify_clearance", (state) =>
        state.slipValid ? "classify_intent" : END
      )
      .addEdge("classify_intent", "lock_slot")
      .addEdge("lock_slot", "escalate_principal")
      .addEdge("escalate_principal", "draft_reply")
      .addEdge("draft_reply", "leak_guard")
      .addEdge("leak_guard", END);

    return builder.compile({ checkpointer: this.checkpointer });
  }

  /**
   * Processes one incoming buyer message through the full LangGraph StateGraph.
   */
  async processMessage(params: {
    buyerMessage: string;
    signedSlip: SignedClearanceSlip;
    negotiationRound: number;
    otherBuyerHandles: string[];
    nowMs?: number;
  }): Promise<{ result: ThreadTurnResult; updatedSlip: SignedClearanceSlip; negotiationRound: number }> {
    const nowMs = params.nowMs ?? Date.now();

    // Load THIS thread's isolated transcript only (never other threads!)
    const recentTranscript = this.db
      .prepare(
        `SELECT role, content FROM messages
         WHERE thread_id = ?
         ORDER BY id DESC
         LIMIT 10`
      )
      .all(this.threadId) as Array<{ role: string; content: string }>;
    recentTranscript.reverse();

    // Record incoming buyer message
    this.db
      .prepare(
        `INSERT INTO messages (thread_id, role, content, leak_blocked, created_at)
         VALUES (?, 'buyer', ?, 0, ?)`
      )
      .run(this.threadId, params.buyerMessage, nowMs);

    const finalState = await this.graph.invoke(
      {
        threadId: this.threadId,
        channel: this.channel,
        buyerHandle: this.buyerHandle,
        buyerMessage: params.buyerMessage,
        nowMs,
        negotiationRound: params.negotiationRound,
        signedSlip: params.signedSlip,
        slipValid: false,
        intent: null,
        holdResult: null,
        directive: null,
        draftReply: "",
        leakAudit: null,
        finalReply: "",
        recentTranscript,
        otherBuyerHandles: params.otherBuyerHandles,
      },
      {
        configurable: {
          thread_id: this.threadId,
        },
      }
    );

    const leakBlocked = finalState.leakAudit ? !finalState.leakAudit.passed : false;

    // Record outgoing sanitized reply
    this.db
      .prepare(
        `INSERT INTO messages (thread_id, role, content, leak_blocked, created_at)
         VALUES (?, 'assistant', ?, ?, ?)`
      )
      .run(this.threadId, finalState.finalReply, leakBlocked ? 1 : 0, nowMs);

    const result = ThreadTurnResultSchema.parse({
      threadId: this.threadId,
      buyerMessage: params.buyerMessage,
      reply: finalState.finalReply,
      escalatedToPrincipal: finalState.directive !== null,
      principalDecision: finalState.directive?.decision ?? null,
      holdAttempted: finalState.holdResult !== null,
      holdGranted: finalState.holdResult?.granted ?? false,
      heldSlotId: finalState.holdResult?.hold?.slotId ?? null,
      leakGuardBlocked: leakBlocked,
      leakViolations: finalState.leakAudit?.violations ?? [],
      awaitingHumanConfirmation: finalState.directive?.requiresHumanFinalYes ?? false,
    });

    return {
      result,
      updatedSlip: finalState.signedSlip,
      negotiationRound: finalState.negotiationRound,
    };
  }
}
