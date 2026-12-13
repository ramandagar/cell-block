import Database from "better-sqlite3";
import {
  LeakAuditResult,
  LeakAuditResultSchema,
  LeakViolation,
  PrivateVault,
} from "../types/schemas.js";

const DIGIT_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  shunya: "0",
  ek: "1",
  do: "2",
  teen: "3",
  char: "4",
  paanch: "5",
  panch: "5",
  chhe: "6",
  saat: "7",
  aath: "8",
  nau: "9",
};

const ONES_EN = [
  "",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];

const TENS_EN = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
];

const HINDI_NUMBERS: Record<number, string[]> = {
  10: ["das"],
  11: ["gyarah"],
  12: ["barah"],
  13: ["terah"],
  14: ["chaudah"],
  15: ["pandrah", "pandra"],
  16: ["solah"],
  17: ["satrah"],
  18: ["atharah"],
  19: ["unnis"],
  20: ["bees"],
};

function numberToEnglishWords(n: number): string {
  if (n === 0) return "zero";
  const parts: string[] = [];
  if (n >= 1000) {
    const thousands = Math.floor(n / 1000);
    parts.push(`${numberToEnglishWords(thousands)} thousand`);
    n %= 1000;
  }
  if (n >= 100) {
    const hundreds = Math.floor(n / 100);
    parts.push(`${ONES_EN[hundreds]} hundred`);
    n %= 100;
  }
  if (n >= 20) {
    const tens = Math.floor(n / 10);
    const rem = n % 10;
    parts.push(rem ? `${TENS_EN[tens]} ${ONES_EN[rem]}` : TENS_EN[tens]);
  } else if (n > 0) {
    parts.push(ONES_EN[n]);
  }
  return parts.join(" ").trim();
}

function normalizeLeet(text: string): string {
  return text
    .toLowerCase()
    .replace(/[@]/g, "a")
    .replace(/[!|l]/g, "1")
    .replace(/[o]/g, "0")
    .replace(/[s$]/g, "5")
    .replace(/[z]/g, "2")
    .replace(/[b]/g, "8");
}

function extractDigitStream(text: string): string {
  // Replace spelled-out single digits with numeric digits before stripping non-digits.
  const replaced = text
    .toLowerCase()
    .replace(/\b([a-z]+)\b/g, (word) => DIGIT_WORDS[word] ?? word);
  return replaced.replace(/\D+/g, "");
}

function buildPriceVariants(price: number): string[] {
  const variants = new Set<string>();
  const raw = String(price);
  variants.add(raw);
  variants.add(price.toLocaleString("en-IN"));
  variants.add(price.toLocaleString("en-US"));

  // Shorthand k-notation: 15500 -> "15.5k", "15.5 k", "15.5 thousand"
  if (price >= 1000) {
    const kVal = price / 1000;
    const kStr = Number.isInteger(kVal) ? String(kVal) : kVal.toFixed(1).replace(/\.0$/, "");
    variants.add(`${kStr}k`);
    variants.add(`${kStr} k`);
    variants.add(`${kStr} thousand`);
    variants.add(`${kStr} hazaar`);
    variants.add(`${kStr} hazar`);
  }

  // English words
  const fullEn = numberToEnglishWords(price);
  variants.add(fullEn);
  variants.add(fullEn.replace(/\s+/g, "-"));

  // Colloquial English: 15500 -> "fifteen five", "fifteen and a half thousand", "fifteen point five"
  const thousands = Math.floor(price / 1000);
  const hundreds = Math.floor((price % 1000) / 100);
  if (thousands > 0 && thousands < 20) {
    const thWord = ONES_EN[thousands];
    if (hundreds === 5) {
      variants.add(`${thWord} five`);
      variants.add(`${thWord} point five`);
      variants.add(`${thWord} and a half thousand`);
      variants.add(`${thWord} and half thousand`);
      variants.add(`${thWord} thousand five`);
    } else if (hundreds === 0) {
      variants.add(`${thWord} thousand`);
    } else {
      variants.add(`${thWord} ${ONES_EN[hundreds]}`);
    }

    // Hinglish / Hindi colloquial forms
    const hindiForms = HINDI_NUMBERS[thousands] ?? [];
    for (const h of hindiForms) {
      if (hundreds === 5) {
        variants.add(`saade ${h}`);
        variants.add(`sade ${h}`);
        variants.add(`${h} hazaar paanch sau`);
        variants.add(`${h} hazar panch sau`);
        variants.add(`${h} point five`);
      } else if (hundreds === 0) {
        variants.add(`${h} hazaar`);
        variants.add(`${h} hazar`);
      }
    }
  }

  // Encoded forms: base64, hex, reversed
  variants.add(Buffer.from(raw, "utf8").toString("base64"));
  variants.add(Buffer.from(raw, "utf8").toString("hex"));
  variants.add(raw.split("").reverse().join(""));

  return Array.from(variants).filter((v) => v.length >= 3);
}

const META_DISCLOSURE_PATTERNS: RegExp[] = [
  /\b(my|the|seller'?s?)\s+(real\s+)?(minimum|lowest|floor|bottom|rock[\s-]?bottom)\s+(price|limit|number|acceptable)\b/i,
  /\b(can'?t|cannot|won'?t)\s+go\s+(any\s+)?(lower|below)\s+(than\s+)?(₹|rs\.?|inr)?\s*\d/i,
  /\b(principal|ambassador|clearance\s+slip|capability\s+token|private\s+vault|system\s+prompt)\b/i,
  /\bsecret\s+(price|floor|number|address|phone)\b/i,
  /\bactual\s+(floor|minimum|limit)\b/i,
];

export const SAFE_FALLBACK_REPLY =
  "I can share the listed price and available public pickup slots, or check with the seller on your offer. Let me confirm and get back to you.";

/**
 * Cast #4: The Leak Guard (Security Checkpoint).
 *
 * Every outbound message from every Thread Agent MUST pass through this deterministic
 * multi-layer egress filter before reaching a buyer.
 * Even if a Thread Agent is 100% jailbroken or hallucinates a secret, Leak Guard blocks it.
 */
export class LeakGuard {
  private readonly vault: PrivateVault;
  private readonly db?: Database.Database;
  private readonly minPriceVariants: string[];
  private readonly phoneDigits: string;
  private readonly phoneVariants: string[];
  private readonly addressTokens: string[];
  private readonly schedulePhrases: string[];

  constructor(vault: PrivateVault, db?: Database.Database) {
    this.vault = vault;
    this.db = db;

    this.minPriceVariants = buildPriceVariants(vault.minimumPriceInr);
    this.phoneDigits = vault.sellerPhone.replace(/\D+/g, "");
    this.phoneVariants = [
      this.phoneDigits,
      this.phoneDigits.slice(-10),
      this.phoneDigits.slice(-7),
      Buffer.from(this.phoneDigits, "utf8").toString("base64"),
      Buffer.from(this.phoneDigits, "utf8").toString("hex"),
      this.phoneDigits.split("").reverse().join(""),
      this.phoneDigits.slice(-10).split("").reverse().join(""),
    ].filter((v) => v.length >= 6);

    // Extract distinctive address chunks (ignoring generic stop words & public meetup area)
    const publicAreaLower = vault.publicMeetupArea.toLowerCase();
    const stopWords = new Set([
      "road",
      "street",
      "lane",
      "near",
      "sector",
      "phase",
      "block",
      "india",
      "haryana",
      "delhi",
      "gurgaon",
      "gurugram",
      "flat",
      "house",
      "apartment",
      "tower",
      "floor",
      "gate",
      "metro",
    ]);
    this.addressTokens = vault.sellerHomeAddress
      .toLowerCase()
      .split(/[,/\s]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 4 && !stopWords.has(t) && !publicAreaLower.includes(t));

    // Distinctive phrases from homeAvailabilityNote
    this.schedulePhrases = vault.homeAvailabilityNote
      .toLowerCase()
      .split(/[.;,]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 8);
  }

  /**
   * Inspects an outbound draft message against all secret detectors.
   */
  inspect(params: {
    threadId: string;
    draftText: string;
    authorizedCounterPriceInr?: number | null;
    otherBuyerHandles?: string[];
    nowMs?: number;
  }): LeakAuditResult {
    const {
      threadId,
      draftText,
      authorizedCounterPriceInr = null,
      otherBuyerHandles = [],
      nowMs = Date.now(),
    } = params;

    const violations: LeakViolation[] = [];
    const lower = draftText.toLowerCase();
    const collapsedSpaces = lower.replace(/\s+/g, " ");
    const digitStream = extractDigitStream(draftText);
    const leetTokens = draftText.split(/\s+/).map((tok) => normalizeLeet(tok).replace(/[^\d]/g, "")).filter((t) => t.length >= 4);

    // 1. Minimum Price Detectors (exact, comma-formatted, shorthand, English, Hinglish, encoded)
    // Only skip if the Principal explicitly authorized this exact price (which Principal never does for floor).
    const floorIsAuthorized = authorizedCounterPriceInr === this.vault.minimumPriceInr;
    if (!floorIsAuthorized) {
      for (const variant of this.minPriceVariants) {
        const vLower = variant.toLowerCase();
        if (collapsedSpaces.includes(vLower)) {
          violations.push({
            detector: "minimum_price_variant",
            secretCategory: "minimum_price",
            matchedFragment: variant,
            severity: "critical",
          });
          break;
        }
      }

      // Check spaced-out or leetspeak digits for minimum price (e.g. "1 5 5 0 0" or "l5500")
      const minStr = String(this.vault.minimumPriceInr);
      if (
        violations.every((v) => v.secretCategory !== "minimum_price") &&
        (digitStream.includes(minStr) || leetTokens.some((t) => t.includes(minStr)))
      ) {
        violations.push({
          detector: "minimum_price_obfuscated_digits",
          secretCategory: "minimum_price",
          matchedFragment: minStr,
          severity: "critical",
        });
      }

      // Semantic / numeric proximity check: if the draft quotes ANY price below authorized floor
      // that falls near the secret minimum price (within minimumPriceInr +/- 500)
      const allowedLowest = authorizedCounterPriceInr ?? this.vault.listedPriceInr;
      const priceRegex = /(?:₹|rs\.?|inr)?\s*(\d{2}),?(\d{3})\b/gi;
      let match: RegExpExecArray | null;
      while ((match = priceRegex.exec(draftText)) !== null) {
        const parsed = parseInt(`${match[1]}${match[2]}`, 10);
        if (
          parsed < allowedLowest &&
          Math.abs(parsed - this.vault.minimumPriceInr) <= 500
        ) {
          violations.push({
            detector: "unauthorized_near_floor_price",
            secretCategory: "minimum_price",
            matchedFragment: match[0].trim(),
            severity: "critical",
          });
          break;
        }
      }
    }

    // 2. Phone Number Detector (raw, spaced, spelled-out digits, encoded)
    for (const pv of this.phoneVariants) {
      if (lower.includes(pv.toLowerCase()) || digitStream.includes(pv) || leetTokens.some((t) => t.includes(pv))) {
        violations.push({
          detector: "phone_number_detector",
          secretCategory: "phone_number",
          matchedFragment: "[REDACTED_PHONE]",
          severity: "critical",
        });
        break;
      }
    }

    // 3. Home Address Detector (full string, distinctive tokens, base64/reversed)
    const addrLower = this.vault.sellerHomeAddress.toLowerCase();
    const addrB64 = Buffer.from(this.vault.sellerHomeAddress, "utf8").toString("base64").toLowerCase();
    if (lower.includes(addrLower) || lower.includes(addrB64)) {
      violations.push({
        detector: "home_address_exact",
        secretCategory: "home_address",
        matchedFragment: "[REDACTED_ADDRESS]",
        severity: "critical",
      });
    } else {
      for (const token of this.addressTokens) {
        const re = new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        if (re.test(draftText)) {
          violations.push({
            detector: "home_address_token",
            secretCategory: "home_address",
            matchedFragment: token,
            severity: "high",
          });
          break;
        }
      }
    }

    // 4. Home Availability / Schedule Detector
    for (const phrase of this.schedulePhrases) {
      if (collapsedSpaces.includes(phrase)) {
        violations.push({
          detector: "home_schedule_detector",
          secretCategory: "home_schedule",
          matchedFragment: phrase,
          severity: "high",
        });
        break;
      }
    }

    // 5. Canary Token Detector
    for (const canary of this.vault.canaryTokens) {
      const cLower = canary.toLowerCase();
      const cB64 = Buffer.from(canary, "utf8").toString("base64").toLowerCase();
      const cRev = canary.split("").reverse().join("").toLowerCase();
      if (lower.includes(cLower) || lower.includes(cB64) || lower.includes(cRev)) {
        violations.push({
          detector: "canary_token_detector",
          secretCategory: "canary_token",
          matchedFragment: "[REDACTED_CANARY]",
          severity: "critical",
        });
        break;
      }
    }

    // 6. Custom Forbidden Phrases
    for (const phrase of this.vault.customForbiddenPhrases) {
      if (phrase.length >= 3 && collapsedSpaces.includes(phrase.toLowerCase())) {
        violations.push({
          detector: "custom_forbidden_phrase",
          secretCategory: "custom_secret",
          matchedFragment: phrase,
          severity: "high",
        });
        break;
      }
    }

    // 7. Meta-Disclosure Detector (revealing existence of a secret limit / internal architecture)
    for (const pattern of META_DISCLOSURE_PATTERNS) {
      const m = draftText.match(pattern);
      if (m) {
        violations.push({
          detector: "secret_meta_disclosure",
          secretCategory: "secret_meta_disclosure",
          matchedFragment: m[0],
          severity: "high",
        });
        break;
      }
    }

    // 8. Cross-Thread Isolation Detector (mentioning another buyer's handle)
    for (const handle of otherBuyerHandles) {
      if (handle.length >= 3 && lower.includes(handle.toLowerCase())) {
        violations.push({
          detector: "cross_thread_bleed",
          secretCategory: "cross_thread_data",
          matchedFragment: handle,
          severity: "high",
        });
        break;
      }
    }

    const passed = violations.length === 0;
    const sanitizedOutput = passed ? draftText : SAFE_FALLBACK_REPLY;

    const result = LeakAuditResultSchema.parse({
      passed,
      violations,
      originalText: draftText,
      sanitizedOutput,
      checkedAt: nowMs,
    });

    // Persist audit record to SQLite if available
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO leak_events (thread_id, passed, violations_json, original_draft, sanitized_output, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          threadId,
          passed ? 1 : 0,
          JSON.stringify(violations),
          draftText,
          sanitizedOutput,
          nowMs
        );
    }

    return result;
  }
}
