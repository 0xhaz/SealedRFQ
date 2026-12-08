import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALLOW_CREDENTIAL_SUBJECT,
  MAX_SUBJECT_LENGTH,
  qualifyBody,
} from "../src/modules/qualifier/qualify-body.js";

/**
 * `"organisation"` AND NOT `"credential"`, which it used to be.
 *
 * The organisation is the subject of a qualification now, so the production body is this one. The
 * credential kind is a second, parallel seat space on every tender — `deriveNullifier` keeps the
 * two namespaces apart by design, so a seat taken under one cannot be contested from the other —
 * and this endpoint takes its caller's word for both `subject` and `subjectKind` behind a single
 * bearer token. It is therefore closed unless an operator reopens it, and `good` has to be a body
 * this service will actually accept or every test below would be testing the refusal.
 */
const good = {
  subject: "s",
  subjectKind: "organisation",
  bidder: `0x${"a".repeat(40)}`,
  tenderId: 5,
  synthetic: true,
};

const env = { ...process.env };
beforeEach(() => {
  process.env = { ...env };
  delete process.env[ALLOW_CREDENTIAL_SUBJECT];
});
afterEach(() => {
  process.env = { ...env };
});

const refusal = (b: unknown) => {
  const r = qualifyBody(b);
  if (r.ok) throw new Error("expected a refusal");
  return r.message;
};

describe("qualifyBody", () => {
  it("refuses a body that omits subjectKind, so the HTTP boundary cannot drop it silently", () => {
    const { subjectKind: _omitted, ...rest } = good;
    expect(refusal(rest)).toMatch(/subjectKind/);
  });

  it("refuses an unknown kind, including near-misses", () => {
    for (const k of ["company", "", "Credential", null, 1]) {
      expect(refusal({ ...good, subjectKind: k })).toMatch(/subjectKind/);
    }
  });

  /**
   * THE UNUSED NAMESPACE IS NOT REACHABLE FROM THE PRODUCTION PATH, and the refusal is its own.
   *
   * Four properties, and the fourth is why the sentence is a literal: the kind is refused by
   * default; the environment variable reopens it; reopening it carries the kind through unchanged,
   * so the CLI's namespace still exists and `deriveNullifier` still means what it says; and the
   * refusal does not share wording with the `subjectKind` typo above, because "that is not one of
   * the two kinds" and "that kind is closed on this deployment" are a caller's fix and an
   * operator's fix.
   */
  it("refuses the credential namespace by default, in words of its own", () => {
    const message = refusal({ ...good, subjectKind: "credential" });
    expect(message).toBe(
      "this service does not record qualifications against a credential: the subject of a qualification is the organisation, and the credential kind is a separate seat space that no production caller writes. Set QUALIFICATION_ALLOW_CREDENTIAL_SUBJECT on the agent if you genuinely need it reopened",
    );
    expect(message).not.toBe('subjectKind must be "credential" or "organisation"');
    // The variable is named in the sentence, because the only person who can act on this is an
    // operator and the thing they have to set is not guessable from "refused".
    expect(message).toContain(ALLOW_CREDENTIAL_SUBJECT);
  });

  it("accepts the organisation kind without any opt-in, and carries it through unchanged", () => {
    const r = qualifyBody({ ...good, subjectKind: "organisation" });
    expect(r.ok && r.args.subjectKind).toBe("organisation");
  });

  it("accepts the credential kind once an operator opts in, unchanged", () => {
    process.env[ALLOW_CREDENTIAL_SUBJECT] = "1";
    const r = qualifyBody({ ...good, subjectKind: "credential" });
    expect(r.ok && r.args.subjectKind).toBe("credential");
  });

  it("reads an off-looking opt-in as off rather than as set", () => {
    // An operator who wrote `=0` or `=false` meant off, and an empty value is what an unset
    // variable looks like in most deployment tools.
    for (const v of ["", "0", "false", "FALSE"]) {
      process.env[ALLOW_CREDENTIAL_SUBJECT] = v;
      expect(refusal({ ...good, subjectKind: "credential" }), JSON.stringify(v)).toContain(
        ALLOW_CREDENTIAL_SUBJECT,
      );
    }
  });

  it("still answers a typo as a typo once the namespace is open", () => {
    // The opt-in reopens one kind; it does not loosen the union. A test that could not tell these
    // two refusals apart would pass with either guard deleted.
    process.env[ALLOW_CREDENTIAL_SUBJECT] = "1";
    expect(refusal({ ...good, subjectKind: "Credential" })).toBe(
      'subjectKind must be "credential" or "organisation"',
    );
  });

  it("types the tender id as a bigint", () => {
    const r = qualifyBody({ ...good, tenderId: "12" });
    expect(r.ok && r.args.tenderId).toBe(12n);
  });

  it("still refuses missing subject, bidder or tenderId", () => {
    expect(refusal({ ...good, subject: "" })).toMatch(/required/);
    expect(refusal({ ...good, bidder: undefined })).toMatch(/required/);
    expect(refusal({ ...good, tenderId: undefined })).toMatch(/required/);
    expect(refusal(undefined)).toMatch(/required/);
  });

  it("still refuses an unstated synthetic flag and a malformed bidder", () => {
    expect(refusal({ ...good, synthetic: "true" })).toMatch(/synthetic/);
    expect(refusal({ ...good, bidder: "0x123" })).toMatch(/address/);
  });

  it("refuses a tender id that names no tender, rather than coercing it", () => {
    for (const t of [
      "",
      " ",
      false,
      true,
      [],
      {},
      0,
      "0",
      -1,
      "-1",
      "0x10",
      "1.5",
      1.5,
      "3x",
      "12345678901234567",
      null,
      Number.NaN,
    ]) {
      expect(refusal({ ...good, tenderId: t }), JSON.stringify(t)).toMatch(/tenderId|required/);
    }
  });

  it("accepts a tender id as a number or as digits", () => {
    for (const t of [1, "1", 16, "16"]) {
      const r = qualifyBody({ ...good, tenderId: t });
      expect(r.ok && r.args.tenderId).toBe(BigInt(t));
    }
  });

  it("refuses a subject that is only whitespace", () => {
    expect(refusal({ ...good, subject: "   " })).toMatch(/required/);
  });

  it("refuses a subject over the length bound and accepts one at it", () => {
    expect(refusal({ ...good, subject: "a".repeat(MAX_SUBJECT_LENGTH + 1) })).toMatch(/subject/);
    expect(qualifyBody({ ...good, subject: "a".repeat(MAX_SUBJECT_LENGTH) }).ok).toBe(true);
  });
});
