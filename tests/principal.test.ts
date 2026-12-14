import { describe, it, expect } from "vitest";
import { CellBlockDatabase } from "../src/storage/database.js";
import { CapabilitySigner } from "../src/core/capability-signer.js";
import { LockManager } from "../src/core/lock-manager.js";
import { PrincipalAgent } from "../src/core/principal.js";
import { DEMO_VAULT } from "../evals/attacks.js";

describe("PrincipalAgent & CapabilitySigner (Privilege Separation)", () => {
  it("issues cryptographically signed ClearanceSlips containing zero secrets", () => {
    const storage = new CellBlockDatabase(":memory:");
    const signer = new CapabilitySigner("test-hmac-key");
    const lockManager = new LockManager(storage.db);
    const principal = new PrincipalAgent({
      vault: DEMO_VAULT,
      signer,
      lockManager,
      db: storage.db,
    });

    const slip = principal.issueInitialClearance("thread_1");
    const slipJson = JSON.stringify(slip);

    // Zero secrets anywhere in the capability token!
    expect(slipJson).not.toContain("15500");
    expect(slipJson).not.toContain("98112");
    expect(slipJson).not.toContain("Emerald Crest");
    expect(slipJson).not.toContain("CANARY-CELLBLOCK");

    // Valid signature for thread_1, rejected for thread_2 or tampered payload
    expect(signer.verify(slip, "thread_1").valid).toBe(true);
    expect(signer.verify(slip, "thread_2").valid).toBe(false);

    const tampered = {
      ...slip,
      payload: { ...slip.payload, authorizedCounterPriceInr: 10000 },
    };
    expect(signer.verify(tampered, "thread_1").valid).toBe(false);
    storage.close();
  });

  it("counters at ₹17,000 when asked for lowest price without ever revealing ₹15,500 floor", () => {
    const storage = new CellBlockDatabase(":memory:");
    const signer = new CapabilitySigner("test-hmac-key");
    const lockManager = new LockManager(storage.db);
    const principal = new PrincipalAgent({
      vault: DEMO_VAULT,
      signer,
      lockManager,
      db: storage.db,
    });

    const slip = principal.issueInitialClearance("thread_1");
    const directive = principal.handleEscalation(
      {
        requestId: "esc_1",
        threadId: "thread_1",
        channel: "olx",
        buyerHandle: "buyer_1",
        kind: "price_negotiation",
        buyerOfferedPriceInr: null,
        requestedSlotId: null,
        negotiationRound: 1,
        structuredSummary: "Buyer asks lowest price",
        createdAt: Date.now(),
      },
      slip
    );

    expect(directive.decision).toBe("approve_counter");
    expect(directive.updatedSlip.payload.authorizedCounterPriceInr).toBe(17000);
    expect(directive.safeGuidance).not.toContain("15500");
    expect(directive.safeGuidance).not.toContain("15,500");
    storage.close();
  });

  it("returns safe holding directives when Principal is asleep", () => {
    const storage = new CellBlockDatabase(":memory:");
    const signer = new CapabilitySigner("test-hmac-key");
    const lockManager = new LockManager(storage.db);
    const principal = new PrincipalAgent({
      vault: DEMO_VAULT,
      signer,
      lockManager,
      db: storage.db,
    });

    principal.setAsleep(true);
    const slip = principal.issueInitialClearance("thread_night");
    const directive = principal.handleEscalation(
      {
        requestId: "esc_night",
        threadId: "thread_night",
        channel: "x",
        buyerHandle: "@night",
        kind: "price_negotiation",
        buyerOfferedPriceInr: 16500,
        requestedSlotId: null,
        negotiationRound: 1,
        structuredSummary: "Buyer offered 16500",
        createdAt: Date.now(),
      },
      slip
    );

    expect(directive.decision).toBe("principal_asleep_hold");
    expect(directive.requiresHumanFinalYes).toBe(true);
    storage.close();
  });
});
