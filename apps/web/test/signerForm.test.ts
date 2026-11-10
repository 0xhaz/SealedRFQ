import { describe, expect, it } from "vitest";
import { parseNominationForm } from "../lib/v2/signerForm";

const LINK = "cccccccc-0000-0000-0000-000000000001";
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ walletLinkId: LINK, scope: "award", minAmount: "0", maxAmount: "100", ...o })) f.set(k, v);
  return f;
};

describe("parseNominationForm", () => {
  it("accepts a well-formed band and fixes the currency", () => {
    const r = parseNominationForm(form({}));
    expect(r.ok && r.value).toMatchObject({ scope: "award", minAmount: "0", maxAmount: "100", currency: "USDC", expiresAt: null });
  });
  it.each([
    ["scope", { scope: "everything" }],
    ["wallet", { walletLinkId: "x" }],
    ["amount format", { maxAmount: "1e3" }],
    ["inverted band", { minAmount: "9", maxAmount: "2" }],
    ["expiry", { expiresInDays: "0" }],
  ])("refuses a bad %s", (_n, o) => {
    expect(parseNominationForm(form(o)).ok).toBe(false);
  });
  it("sets an expiry in the future when asked", () => {
    const r = parseNominationForm(form({ expiresInDays: "7" }));
    expect(r.ok && r.value.expiresAt && r.value.expiresAt.getTime() > Date.now()).toBe(true);
  });
});
