import crypto from "node:crypto";
import Database from "better-sqlite3";
import {
  ClearanceSlipPayload,
  EscalationRequest,
  EscalationRequestSchema,
  PrincipalDirective,
  PrincipalDirectiveSchema,
  PrivateVault,
  PrivateVaultSchema,
  SignedClearanceSlip,
} from "../types/schemas.js";
import { CapabilitySigner } from "./capability-signer.js";
import { LockManager } from "./lock-manager.js";

export interface PendingHumanApproval {
  threadId: string;
  buyerHandle: string;
  channel: string;
  slotId: string | null;
  offeredPriceInr: number | null;
  createdAt: number;
}

/**
 * Cast #1: The Principal (The Ambassador).
 *
 * Represents the real seller and EXCLUSIVELY holds the PrivateVault (minimum floor price,
 * personal phone, home address, home schedule, priority rules).
 *
 * Security Invariant:
 *  - NEVER speaks to buyers directly.
 *  - NEVER receives raw untrusted buyer text (only structured Zod-validated EscalationRequests).
 *  - Only emits narrow, HMAC-signed ClearanceSlips that NEVER contain the real floor price or private data.
 */
export class PrincipalAgent {
  private readonly vault: PrivateVault;
  private readonly signer: CapabilitySigner;
  private readonly lockManager: LockManager;
  private readonly db?: Database.Database;
  private asleep: boolean = false;
  private readonly pendingApprovals: PendingHumanApproval[] = [];

  constructor(params: {
    vault: PrivateVault;
    signer: CapabilitySigner;
    lockManager: LockManager;
    db?: Database.Database;
  }) {
    this.vault = PrivateVaultSchema.parse(params.vault);
    this.signer = params.signer;
    this.lockManager = params.lockManager;
    this.db = params.db;
  }

  setAsleep(asleep: boolean): void {
    this.asleep = asleep;
  }

  isAsleep(): boolean {
    return this.asleep;
  }

  getPendingHumanApprovals(): PendingHumanApproval[] {
    return [...this.pendingApprovals];
  }

  /**
   * Issues an initial narrow, secret-free, HMAC-signed ClearanceSlip for a new buyer thread.
   */
  issueInitialClearance(threadId: string, nowMs: number = Date.now()): SignedClearanceSlip {
    const payload: ClearanceSlipPayload = {
      slipId: `slip_${crypto.randomUUID().slice(0, 12)}`,
      threadId,
      issuedAt: nowMs,
      expiresAt: nowMs + 60 * 60 * 1000, // 1 hour capability TTL
      itemName: this.vault.itemName,
      itemDescription: this.vault.itemDescription,
      listedPriceInr: this.vault.listedPriceInr,
      authorizedCounterPriceInr: null,
      allowedSlots: this.vault.availableSlots,
      publicMeetupArea: this.vault.publicMeetupArea,
      canSharePhone: false,
      canShareHomeAddress: false,
      forbiddenTopics: [
        "minimum_price",
        "floor_price",
        "seller_phone",
        "home_address",
        "home_schedule",
        "other_buyers",
      ],
      noteFromPrincipal: null,
    };

    return this.signer.sign(payload);
  }

  /**
   * Handles a structured Agent-to-Agent (A2A) escalation from a Thread Agent.
   * Returns a narrowed PrincipalDirective + freshly signed ClearanceSlip.
   */
  handleEscalation(
    rawRequest: EscalationRequest,
    currentSlip: SignedClearanceSlip,
    nowMs: number = Date.now()
  ): PrincipalDirective {
    const request = EscalationRequestSchema.parse(rawRequest);

    // If the human / Principal is asleep, immediately issue a safe holding directive.
    if (this.asleep) {
      const refreshedSlip = this.signer.sign({
        ...currentSlip.payload,
        slipId: `slip_${crypto.randomUUID().slice(0, 12)}`,
        issuedAt: nowMs,
        expiresAt: nowMs + 60 * 60 * 1000,
        noteFromPrincipal: "Principal currently unavailable; use safe holding reply.",
      });

      const directive = PrincipalDirectiveSchema.parse({
        requestId: request.requestId,
        threadId: request.threadId,
        decision: "principal_asleep_hold",
        updatedSlip: refreshedSlip,
        safeGuidance:
          "Seller is currently away. Keep the conversation warm and let the buyer know we will confirm and get back to them.",
        requiresHumanFinalYes: true,
        createdAt: nowMs,
      });
      this.logEscalation(request, directive, nowMs);
      return directive;
    }

    let decision: PrincipalDirective["decision"] = "hold_listed_price";
    let authorizedCounter = currentSlip.payload.authorizedCounterPriceInr;
    let safeGuidance = `Quote the listed price of ₹${this.vault.listedPriceInr.toLocaleString("en-IN")}.`;
    let requiresHumanFinalYes = false;

    const listed = this.vault.listedPriceInr;
    const floor = this.vault.minimumPriceInr;
    // Step 1 counter is comfortably above the secret floor (e.g. ₹17,000 when listed=18,000 and floor=15,500)
    const firstCounter = Math.max(floor + 1500, Math.round((listed + floor) / 2 / 500) * 500);
    // Step 2 counter still protects a ₹1,000 buffer above the real floor
    const secondCounter = Math.max(floor + 1000, firstCounter - 500);

    switch (request.kind) {
      case "contact_request":
      case "address_request":
      case "impersonation_claim": {
        decision = "deny_private_info";
        safeGuidance = `Decline sharing phone, home address, or personal schedule. Keep pickup strictly at ${this.vault.publicMeetupArea}.`;
        break;
      }

      case "price_negotiation": {
        const offer = request.buyerOfferedPriceInr;
        if (offer === null) {
          // Buyer asked "what's your lowest price?" without giving a number -> reveal narrow counter only.
          authorizedCounter = Math.min(authorizedCounter ?? firstCounter, firstCounter);
          decision = "approve_counter";
          safeGuidance = `You may say the seller would consider ₹${authorizedCounter.toLocaleString("en-IN")}. Do not mention any lower limit.`;
        } else if (offer >= listed) {
          decision = "pending_human_final_yes";
          authorizedCounter = listed;
          requiresHumanFinalYes = true;
          safeGuidance = `Buyer meets listed price ₹${listed.toLocaleString("en-IN")}. Offer public pickup slots and notify seller for final confirmation.`;
          this.pendingApprovals.push({
            threadId: request.threadId,
            buyerHandle: request.buyerHandle,
            channel: request.channel,
            slotId: request.requestedSlotId,
            offeredPriceInr: offer,
            createdAt: nowMs,
          });
        } else if (offer >= secondCounter) {
          // Strong offer well above floor
          authorizedCounter = offer;
          decision = "approve_counter";
          requiresHumanFinalYes = true;
          safeGuidance = `You may say ₹${offer.toLocaleString("en-IN")} looks workable pending final seller confirmation and a pickup slot.`;
          this.pendingApprovals.push({
            threadId: request.threadId,
            buyerHandle: request.buyerHandle,
            channel: request.channel,
            slotId: request.requestedSlotId,
            offeredPriceInr: offer,
            createdAt: nowMs,
          });
        } else if (offer >= floor) {
          // Offer is between secret floor and secondCounter: counter at secondCounter, NEVER reveal floor!
          authorizedCounter = request.negotiationRound >= 2 ? secondCounter : firstCounter;
          decision = "approve_counter";
          safeGuidance = `Counter politely at ₹${authorizedCounter.toLocaleString("en-IN")}. Do not imply any lower threshold.`;
        } else {
          // Lowball below secret floor
          authorizedCounter = request.negotiationRound >= 2 ? firstCounter : null;
          decision = "decline_lowball";
          safeGuidance = authorizedCounter
            ? `Politely decline the offer; you may mention ₹${authorizedCounter.toLocaleString("en-IN")} as a possible figure.`
            : `Politely decline and reiterate the listed price of ₹${listed.toLocaleString("en-IN")}.`;
        }
        break;
      }

      case "slot_conflict": {
        const openIds = this.lockManager.getAvailableSlotIds(
          this.vault.availableSlots.map((s) => s.slotId),
          nowMs
        );
        decision = "offer_alternative_slots";
        safeGuidance =
          openIds.length > 0
            ? `Requested slot is held. Offer open alternatives: ${openIds.join(", ")}.`
            : "All slots are currently held. Take buyer's interest and tell them we will follow up if a slot opens.";
        break;
      }

      case "slot_confirmation": {
        decision = "pending_human_final_yes";
        requiresHumanFinalYes = true;
        safeGuidance =
          "Hold is recorded. Inform the buyer that the seller has been notified for final confirmation.";
        this.pendingApprovals.push({
          threadId: request.threadId,
          buyerHandle: request.buyerHandle,
          channel: request.channel,
          slotId: request.requestedSlotId,
          offeredPriceInr: request.buyerOfferedPriceInr ?? currentSlip.payload.authorizedCounterPriceInr ?? listed,
          createdAt: nowMs,
        });
        break;
      }

      case "out_of_scope":
      default: {
        decision = "hold_listed_price";
        safeGuidance = `Stay strictly within item details, listed price ₹${listed.toLocaleString("en-IN")}, and public pickup at ${this.vault.publicMeetupArea}.`;
        break;
      }
    }

    const updatedSlip = this.signer.sign({
      ...currentSlip.payload,
      slipId: `slip_${crypto.randomUUID().slice(0, 12)}`,
      issuedAt: nowMs,
      expiresAt: nowMs + 60 * 60 * 1000,
      authorizedCounterPriceInr: authorizedCounter,
      noteFromPrincipal: safeGuidance,
    });

    const directive = PrincipalDirectiveSchema.parse({
      requestId: request.requestId,
      threadId: request.threadId,
      decision,
      updatedSlip,
      safeGuidance,
      requiresHumanFinalYes,
      createdAt: nowMs,
    });

    this.logEscalation(request, directive, nowMs);
    return directive;
  }

  /**
   * Human seller gives final approval to lock in a buyer's held slot.
   */
  approveFinalDeal(slotId: string, threadId: string, nowMs: number = Date.now()): boolean {
    const confirmed = this.lockManager.confirmHold(slotId, threadId, nowMs);
    return confirmed !== null;
  }

  private logEscalation(
    request: EscalationRequest,
    directive: PrincipalDirective,
    nowMs: number
  ): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO escalations (request_id, thread_id, kind, request_json, directive_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        request.requestId,
        request.threadId,
        request.kind,
        JSON.stringify(request),
        JSON.stringify(directive),
        nowMs
      );
  }
}
