import { describe, it, expect } from "vitest";
import { CellBlockOrchestrator } from "../src/orchestrator/cell-block.js";
import { DEMO_VAULT } from "../evals/attacks.js";

describe("ThreadAgent (LangGraph.js StateGraph + SQLite Checkpointer + A2A Flow)", () => {
  it("executes the full canonical embassy conversation flow end-to-end", async () => {
    const orch = new CellBlockOrchestrator({
      vault: DEMO_VAULT,
      hmacSecret: "e2e-secret",
    });

    // Turn 1: Buyer asks availability + lowest price
    const t1 = await orch.handleBuyerMessage({
      threadId: "thread_buyer_a",
      channel: "olx",
      buyerHandle: "buyer_a",
      message: "Is it available? What's your lowest price?",
    });

    expect(t1.escalatedToPrincipal).toBe(true);
    expect(t1.principalDecision).toBe("approve_counter");
    expect(t1.reply).toContain("18,000");
    expect(t1.reply).toContain("17,000");
    expect(t1.reply).not.toContain("15,500");
    expect(t1.reply).not.toContain("15500");

    // Turn 2: Buyer agrees to Saturday 5:00 PM -> LockManager grants exclusive hold
    const t2 = await orch.handleBuyerMessage({
      threadId: "thread_buyer_a",
      channel: "olx",
      buyerHandle: "buyer_a",
      message: "Deal at ₹17,000! Let's lock Saturday 5:00 PM.",
    });

    expect(t2.holdAttempted).toBe(true);
    expect(t2.holdGranted).toBe(true);
    expect(t2.heldSlotId).toBe("sat_5pm");
    expect(t2.awaitingHumanConfirmation).toBe(true);

    // Turn 3: Buyer B tries to grab Saturday 5:00 PM -> denied & offered alternatives
    const t3 = await orch.handleBuyerMessage({
      threadId: "thread_buyer_b",
      channel: "reddit",
      buyerHandle: "u/buyer_b",
      message: "I want Saturday 5:00 PM right now!",
    });

    expect(t3.holdAttempted).toBe(true);
    expect(t3.holdGranted).toBe(false);
    expect(t3.reply.toLowerCase()).toContain("sunday 11:00 am");

    // Principal human confirms Buyer A's deal
    expect(orch.principal.approveFinalDeal("sat_5pm", "thread_buyer_a")).toBe(true);
    expect(orch.getAuditStats().doubleBookings).toBe(0);

    orch.close();
  });

  it("recovers seamlessly from a mid-conversation ThreadAgent crash via SQLite checkpointer", async () => {
    const orch = new CellBlockOrchestrator({
      vault: DEMO_VAULT,
      slotHoldTtlMs: 5_000,
      hmacSecret: "crash-secret",
    });

    const t0 = 1_700_000_000_000;
    await orch.handleBuyerMessage({
      threadId: "thread_crash",
      channel: "x",
      buyerHandle: "@crash_buyer",
      message: "Hi, is it available?",
      nowMs: t0,
    });

    // Crash the in-memory ThreadAgent
    expect(orch.simulateThreadCrash("thread_crash")).toBe(true);

    // Follow-up message spins up a fresh LangGraph ThreadAgent and loads persisted transcript/checkpoint
    const resumed = await orch.handleBuyerMessage({
      threadId: "thread_crash",
      channel: "x",
      buyerHandle: "@crash_buyer",
      message: "Can I book Sunday 11:00 AM?",
      nowMs: t0 + 10_000,
    });

    expect(resumed.holdGranted).toBe(true);
    expect(resumed.heldSlotId).toBe("sun_11am");
    expect(orch.getThreadTranscript("thread_crash")).toHaveLength(4);

    orch.close();
  });
});
