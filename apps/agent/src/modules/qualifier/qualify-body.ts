import type { Hex } from "viem";

/**
 * Validates the body of `POST /qualifications`, kept apart from the controller so the refusals can
 * be tested without constructing it. An HTTP boundary silently drops a field it does not read, so
 * `subjectKind` being required is only true if something here says so and a test holds it to that.
 *
 * `subjectKind` has no default, deliberately: a default is how two nullifier namespaces merge by
 * accident. It is exactly the two kinds; a verified company registration number would be a third,
 * added deliberately and not before.
 */
export type QualifyArgs = {
  subject: string;
  subjectKind: "credential" | "organisation";
  bidder: Hex;
  tenderId: bigint;
  synthetic: boolean;
};

export type QualifyBodyResult =
  | { ok: true; args: QualifyArgs }
  | { ok: false; message: string };

/** Generous for a DID or an organisation id, and small enough that the value cannot be abused as a payload. */
export const MAX_SUBJECT_LENGTH = 256;

export function qualifyBody(raw: unknown): QualifyBodyResult {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (
    typeof body.subject !== "string" ||
    !body.subject.trim() ||
    typeof body.bidder !== "string" ||
    !body.bidder ||
    body.tenderId === undefined
  ) {
    return { ok: false, message: "subject, bidder and tenderId are required" };
  }
  if (body.subject.length > MAX_SUBJECT_LENGTH) {
    return { ok: false, message: `subject must be at most ${MAX_SUBJECT_LENGTH} characters` };
  }
  if (body.subjectKind !== "credential" && body.subjectKind !== "organisation") {
    return { ok: false, message: 'subjectKind must be "credential" or "organisation"' };
  }
  if (typeof body.synthetic !== "boolean") {
    return { ok: false, message: "synthetic must be stated as true or false" };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(body.bidder)) {
    return { ok: false, message: "bidder must be an address" };
  }
  // A tender id is a positive integer. Anything else is refused rather than coerced: `BigInt("")`
  // is 0n, `BigInt(false)` is 0n and `BigInt("0x10")` is 16n, and any of them would spend a real
  // transaction against a tender nobody meant. A number or a string of digits, nothing else.
  const rawTender =
    typeof body.tenderId === "number" && Number.isSafeInteger(body.tenderId)
      ? String(body.tenderId)
      : body.tenderId;
  if (typeof rawTender !== "string" || !/^[1-9][0-9]{0,15}$/.test(rawTender)) {
    return { ok: false, message: "tenderId must be a positive integer" };
  }
  const tenderId = BigInt(rawTender);
  return {
    ok: true,
    args: {
      subject: body.subject,
      subjectKind: body.subjectKind,
      bidder: body.bidder as Hex,
      tenderId,
      synthetic: body.synthetic,
    },
  };
}
