import { describe, expect, it } from "vitest";
import { qualifyBody } from "../src/modules/qualifier/qualify-body.js";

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
});
