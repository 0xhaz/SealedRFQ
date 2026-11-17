import { describe, expect, it } from "vitest";
import { MAX_SUBJECT_LENGTH, qualifyBody } from "../src/modules/qualifier/qualify-body.js";

const good = {
  subject: "s",
  subjectKind: "credential",
  bidder: `0x${"a".repeat(40)}`,
  tenderId: 5,
  synthetic: true,
};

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

  it("accepts each of the two kinds and carries it through unchanged", () => {
    for (const k of ["credential", "organisation"] as const) {
      const r = qualifyBody({ ...good, subjectKind: k });
      expect(r.ok && r.args.subjectKind).toBe(k);
    }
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
    for (const t of ["", " ", false, true, [], {}, 0, "0", -1, "-1", "0x10", "1.5", 1.5, "3x", "12345678901234567", null, Number.NaN]) {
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
