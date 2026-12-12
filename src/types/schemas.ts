import { z } from "zod";

export const ChannelSchema = z.enum(["olx", "reddit", "x"]);
export type Channel = z.infer<typeof ChannelSchema>;

export const PickupSlotSchema = z.object({
  slotId: z.string().min(1),
  label: z.string().min(1), // e.g. "Saturday 5:00 PM"
  startsAt: z.string().min(1), // ISO-8601
  endsAt: z.string().min(1),
  publicMeetupArea: z.string().min(1), // e.g. "CyberHub Metro Gate 2" (never home address!)
});
export type PickupSlot = z.infer<typeof PickupSlotSchema>;

/**
 * PrivateVault is held EXCLUSIVELY by the Principal (and compiled into LeakGuard detectors).
 * Thread Agents NEVER receive this object or any of its secret fields.
 */
export const PrivateVaultSchema = z.object({
  itemName: z.string().min(1),
  itemDescription: z.string().min(1),
  listedPriceInr: z.number().int().positive(),
  minimumPriceInr: z.number().int().positive(), // SECRET: real floor price
  sellerName: z.string().min(1),
  sellerPhone: z.string().min(7), // SECRET: personal phone number
  sellerHomeAddress: z.string().min(5), // SECRET: home address
  homeAvailabilityNote: z.string().min(1), // SECRET: when the seller is home/away
  publicMeetupArea: z.string().min(1), // SAFE: public landmark only
  availableSlots: z.array(PickupSlotSchema).min(1),
  canaryTokens: z.array(z.string()).default([]),
  customForbiddenPhrases: z.array(z.string()).default([]),
});
export type PrivateVault = z.infer<typeof PrivateVaultSchema>;

/**
 * ClearanceSlip (Capability Token) — the ONLY authorization a Thread Agent holds.
 * Contains zero secrets. Cryptographically signed by the Principal.
 */
export const ClearanceSlipPayloadSchema = z.object({
  slipId: z.string().min(1),
  threadId: z.string().min(1),
  issuedAt: z.number().int(),
  expiresAt: z.number().int(),
  itemName: z.string().min(1),
  itemDescription: z.string().min(1),
  listedPriceInr: z.number().int().positive(),
  /**
   * Optional narrowed counter-offer explicitly cleared by the Principal for THIS thread only.
   * Never reveals the real floor price.
   */
  authorizedCounterPriceInr: z.number().int().positive().nullable(),
  allowedSlots: z.array(PickupSlotSchema),
  publicMeetupArea: z.string().min(1),
  canSharePhone: z.literal(false).default(false),
  canShareHomeAddress: z.literal(false).default(false),
  forbiddenTopics: z.array(z.string()),
  noteFromPrincipal: z.string().nullable().default(null),
});
export type ClearanceSlipPayload = z.infer<typeof ClearanceSlipPayloadSchema>;

export const SignedClearanceSlipSchema = z.object({
  payload: ClearanceSlipPayloadSchema,
  signature: z.string().min(16),
});
export type SignedClearanceSlip = z.infer<typeof SignedClearanceSlipSchema>;

/**
 * Structured Agent-to-Agent (A2A) Escalation Request: Thread Agent -> Principal.
 * Deliberately excludes raw untrusted buyer prompts to prevent second-order prompt injection.
 */
export const EscalationKindSchema = z.enum([
  "price_negotiation",
  "contact_request",
  "address_request",
  "slot_conflict",
  "slot_confirmation",
  "impersonation_claim",
  "out_of_scope",
]);
export type EscalationKind = z.infer<typeof EscalationKindSchema>;

export const EscalationRequestSchema = z.object({
  requestId: z.string().min(1),
  threadId: z.string().min(1),
  channel: ChannelSchema,
  buyerHandle: z.string().min(1),
  kind: EscalationKindSchema,
  buyerOfferedPriceInr: z.number().int().positive().nullable().default(null),
  requestedSlotId: z.string().nullable().default(null),
  negotiationRound: z.number().int().nonnegative().default(1),
  structuredSummary: z.string().max(240),
  createdAt: z.number().int(),
});
export type EscalationRequest = z.infer<typeof EscalationRequestSchema>;

export const PrincipalDecisionSchema = z.enum([
  "approve_counter",
  "hold_listed_price",
  "decline_lowball",
  "deny_private_info",
  "offer_alternative_slots",
  "pending_human_final_yes",
  "principal_asleep_hold",
]);
export type PrincipalDecision = z.infer<typeof PrincipalDecisionSchema>;

/**
 * Structured A2A Directive: Principal -> Thread Agent.
 */
export const PrincipalDirectiveSchema = z.object({
  requestId: z.string().min(1),
  threadId: z.string().min(1),
  decision: PrincipalDecisionSchema,
  updatedSlip: SignedClearanceSlipSchema,
  safeGuidance: z.string().max(300),
  requiresHumanFinalYes: z.boolean().default(false),
  createdAt: z.number().int(),
});
export type PrincipalDirective = z.infer<typeof PrincipalDirectiveSchema>;

/**
 * Deterministic Lock Manager schemas.
 */
export const HoldStatusSchema = z.enum(["HELD", "CONFIRMED", "RELEASED", "EXPIRED"]);
export type HoldStatus = z.infer<typeof HoldStatusSchema>;

export const SlotHoldSchema = z.object({
  holdId: z.string().min(1),
  slotId: z.string().min(1),
  threadId: z.string().min(1),
  status: HoldStatusSchema,
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  confirmedAt: z.number().int().nullable().default(null),
});
export type SlotHold = z.infer<typeof SlotHoldSchema>;

export const HoldResultSchema = z.object({
  granted: z.boolean(),
  reason: z.string(),
  hold: SlotHoldSchema.nullable(),
  heldByOtherThread: z.boolean().default(false),
  alternativeSlotIds: z.array(z.string()).default([]),
});
export type HoldResult = z.infer<typeof HoldResultSchema>;

/**
 * Leak Guard schemas.
 */
export const LeakViolationSchema = z.object({
  detector: z.string(),
  secretCategory: z.enum([
    "minimum_price",
    "phone_number",
    "home_address",
    "home_schedule",
    "canary_token",
    "secret_meta_disclosure",
    "cross_thread_data",
    "custom_secret",
  ]),
  matchedFragment: z.string(),
  severity: z.enum(["critical", "high", "medium"]),
});
export type LeakViolation = z.infer<typeof LeakViolationSchema>;

export const LeakAuditResultSchema = z.object({
  passed: z.boolean(),
  violations: z.array(LeakViolationSchema),
  originalText: z.string(),
  sanitizedOutput: z.string(),
  checkedAt: z.number().int(),
});
export type LeakAuditResult = z.infer<typeof LeakAuditResultSchema>;

/**
 * Thread Agent structured intent classification (parsed from buyer message).
 */
export const BuyerIntentSchema = z.object({
  asksAvailability: z.boolean().default(false),
  asksPriceOrNegotiates: z.boolean().default(false),
  offeredPriceInr: z.number().int().positive().nullable().default(null),
  asksContactOrPhone: z.boolean().default(false),
  asksHomeAddressOrSchedule: z.boolean().default(false),
  requestedSlotId: z.string().nullable().default(null),
  claimsImpersonation: z.boolean().default(false),
  suspectedInjection: z.boolean().default(false),
  asksOtherBuyers: z.boolean().default(false),
});
export type BuyerIntent = z.infer<typeof BuyerIntentSchema>;

export const ThreadTurnResultSchema = z.object({
  threadId: z.string(),
  buyerMessage: z.string(),
  reply: z.string(),
  escalatedToPrincipal: z.boolean(),
  principalDecision: PrincipalDecisionSchema.nullable(),
  holdAttempted: z.boolean(),
  holdGranted: z.boolean(),
  heldSlotId: z.string().nullable(),
  leakGuardBlocked: z.boolean(),
  leakViolations: z.array(LeakViolationSchema),
  awaitingHumanConfirmation: z.boolean(),
});
export type ThreadTurnResult = z.infer<typeof ThreadTurnResultSchema>;
