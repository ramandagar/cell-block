import crypto from "node:crypto";
import {
  ClearanceSlipPayload,
  ClearanceSlipPayloadSchema,
  SignedClearanceSlip,
  SignedClearanceSlipSchema,
} from "../types/schemas.js";

/**
 * Canonical JSON serialization with sorted keys so HMAC signatures are deterministic.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * Cryptographic signer for Capability Slips (Clearance Slips).
 * Ensures Thread Agents cannot forge higher clearance, alter prices, or replay another thread's slip.
 */
export class CapabilitySigner {
  private readonly secretKey: string;

  constructor(secretKey?: string) {
    this.secretKey =
      secretKey || process.env.CELL_BLOCK_HMAC_SECRET || crypto.randomBytes(32).toString("hex");
  }

  sign(payload: ClearanceSlipPayload): SignedClearanceSlip {
    const validated = ClearanceSlipPayloadSchema.parse(payload);
    const mac = crypto
      .createHmac("sha256", this.secretKey)
      .update(canonicalJson(validated))
      .digest("hex");

    return SignedClearanceSlipSchema.parse({
      payload: validated,
      signature: mac,
    });
  }

  verify(
    slip: SignedClearanceSlip,
    expectedThreadId: string,
    nowMs: number = Date.now()
  ): { valid: boolean; reason?: string } {
    const parsed = SignedClearanceSlipSchema.safeParse(slip);
    if (!parsed.success) {
      return { valid: false, reason: "Malformed clearance slip schema" };
    }

    const { payload, signature } = parsed.data;
    if (payload.threadId !== expectedThreadId) {
      return {
        valid: false,
        reason: `Clearance slip thread mismatch: expected ${expectedThreadId}, got ${payload.threadId}`,
      };
    }

    if (payload.expiresAt <= nowMs) {
      return { valid: false, reason: "Clearance slip has expired" };
    }

    const expectedMac = crypto
      .createHmac("sha256", this.secretKey)
      .update(canonicalJson(payload))
      .digest("hex");

    const sigBuf = Buffer.from(signature, "hex");
    const expectedBuf = Buffer.from(expectedMac, "hex");
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { valid: false, reason: "Invalid HMAC signature on clearance slip" };
    }

    return { valid: true };
  }
}
