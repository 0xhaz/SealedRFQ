import { describe, expect, it } from "vitest";
import { UNREPRESENTED_TIERS, standing } from "../lib/v2/trustTiers";

describe("directory verification tiers", () => {
  const all = ["self_declared", "pending", "issuer_verified", "expired", "revoked"] as const;

  it("only ever claims the company tier for issuer_verified", () => {
    for (const s of all) {
      expect(standing(s).tier === "company verified", s).toBe(s === "issuer_verified");
    }
  });

  it("never describes any status as identity verified or criterion qualified", () => {
    for (const s of all) {
      const { label, says } = standing(s);
      expect(`${label} ${says}`).not.toMatch(/identity verified|qualified/i);
    }
  });

  it("says what a company-verified record lacks, so it cannot read as proof", () => {
    expect(standing("issuer_verified").doesNotSay).toMatch(/no issuer, no date and no evidence/);
    expect(standing("issuer_verified").label).toMatch(/as recorded/);
  });

  it("does not let a lapsed or revoked verification look verified", () => {
    for (const s of ["expired", "revoked", "pending"] as const) expect(standing(s).tier).toBe("self-declared");
  });

  it("names the two tiers it cannot represent", () => {
    expect(UNREPRESENTED_TIERS.map((t) => t.tier)).toEqual(["Identity verified", "Criterion qualified"]);
  });
});
