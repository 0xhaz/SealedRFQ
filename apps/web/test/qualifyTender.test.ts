import { tenderFrom } from "@/lib/v2/qualification";
import { describe, expect, it } from "vitest";

/**
 * Which tender a proof gets bound to, read off the query string.
 *
 * This page hard-coded tender `1` and is the only qualification surface, so a supplier could
 * qualify for RFQ 1 and nothing else — while the publish form gates every tender by default and
 * `requireConcordium` cannot be undone, so publishing with the defaults made a tender nobody could
 * ever bid on.
 *
 * The parsing matters more than it looks. The proof is bound to this number and the server refuses
 * a proof presented for a different one, so a coerced value does not fail loudly: it produces a
 * valid proof for a tender nobody meant, which the holder then cannot use and cannot re-make,
 * because one credential qualifies one wallet per tender and the nullifier is already spent.
 */
describe("tenderFrom", () => {
  it("reads a tender number", () => {
    expect(tenderFrom("3")).toBe(3);
    expect(tenderFrom("42")).toBe(42);
  });

  it("ignores surrounding space, which a copied URL can carry", () => {
    expect(tenderFrom(" 7 ")).toBe(7);
  });

  it("refuses anything that is not a positive integer", () => {
    // `Number("")` is 0 and `parseInt("3x")` is 3; both would bind a proof to the wrong tender.
    for (const bad of ["", "   ", "0", "-1", "3x", "x3", "3.5", "1e3", "0x3", "abc", "٣"]) {
      expect(tenderFrom(bad)).toBeNull();
    }
  });

  it("refuses a missing parameter rather than choosing a tender", () => {
    expect(tenderFrom(undefined)).toBeNull();
  });

  it("takes the first of a repeated parameter rather than concatenating", () => {
    // `?tender=3&tender=9` arrives as an array. Joining them would read as "39".
    expect(tenderFrom(["3", "9"])).toBe(3);
    expect(tenderFrom([])).toBeNull();
  });

  it("refuses a number too long to be an id rather than losing precision", () => {
    expect(tenderFrom("1".repeat(17))).toBeNull();
  });
});
