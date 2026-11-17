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

/**
 * THE CREDENTIAL NAMESPACE IS CLOSED ON THIS ENDPOINT UNLESS AN OPERATOR REOPENS IT.
 *
 * `deriveNullifier` keeps two namespaces apart by design, and by design they can never collide. The
 * consequence is that `"credential"` is a SECOND, PARALLEL SEAT SPACE on every tender: a nullifier
 * derived under it cannot collide with any organisation's, so a qualification recorded that way
 * takes a seat nothing in the organisation namespace can see or contest.
 *
 * Nothing in production writes it any more. The web verify route sends `"organisation"`, which is
 * the whole subject of this change; the only in-repo caller of the credential kind is
 * `scripts/concordium/record-qualification.mjs`, a CLI that calls `qualify()` directly and never
 * crosses this boundary. So on the HTTP surface the namespace is unused — and an unused namespace
 * reachable by anybody holding one bearer token is a seat space with no rule in front of it, since
 * this endpoint takes the caller's word for both `subject` and `subjectKind`.
 *
 * Hence an opt-in rather than a deletion. Deleting the kind would break whoever still runs the CLI
 * against a different code path and would quietly rewrite what `deriveNullifier` means; an
 * environment variable leaves the kind intact, keeps the CLI working, and puts the production HTTP
 * path where it cannot reach the namespace at all. Read at call time and not at import, so a test
 * and an operator can both set it without restarting the module.
 */
export const ALLOW_CREDENTIAL_SUBJECT = "QUALIFICATION_ALLOW_CREDENTIAL_SUBJECT";

/**
 * Its own sentence, and not the `subjectKind` refusal above it.
 *
 * "that is not one of the two kinds" and "that kind exists and this service will not write it" are
 * different facts and different fixes — one is a caller's typo, the other is a deployment decision
 * an operator has to change. Sharing the wording would also make the two indistinguishable to any
 * test, so deleting this guard would leave a test of it green.
 */
const CREDENTIAL_NAMESPACE_CLOSED =
  `this service does not record qualifications against a credential: the subject of a qualification is the organisation, and the credential kind is a separate seat space that no production caller writes. Set ${ALLOW_CREDENTIAL_SUBJECT} on the agent if you genuinely need it reopened`;

/** Whether this deployment has reopened the credential namespace. Unset, empty, "0" and "false" are all off. */
function credentialSubjectAllowed(): boolean {
  const v = process.env[ALLOW_CREDENTIAL_SUBJECT];
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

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
  // After the union check, so a typo is still answered as a typo rather than as a closed namespace.
  if (body.subjectKind === "credential" && !credentialSubjectAllowed()) {
    return { ok: false, message: CREDENTIAL_NAMESPACE_CLOSED };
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
