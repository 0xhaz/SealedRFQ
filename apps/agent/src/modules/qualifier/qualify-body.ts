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

export function qualifyBody(raw: unknown): QualifyBodyResult {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (
    typeof body.subject !== "string" ||
    !body.subject ||
    typeof body.bidder !== "string" ||
    !body.bidder ||
    body.tenderId === undefined
  ) {
    return { ok: false, message: "subject, bidder and tenderId are required" };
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
  let tenderId: bigint;
  try {
    tenderId = BigInt(body.tenderId as string | number);
  } catch {
    return { ok: false, message: "tenderId must be an integer" };
  }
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
