import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import { describeBinding } from "../lib/v2/packBinding";

const h = (c: string) => `0x${c.repeat(64)}` as Hex;
const V1_ROOT = h("a");
const V2_ROOT = h("b");
const OTHER_TENDER_ROOT = h("c");
const versions = [
  { ordinal: 1, manifestRoot: V1_ROOT },
  { ordinal: 2, manifestRoot: V2_ROOT },
];

describe("describeBinding", () => {
  it("separates a root from another tender from an older root of this one", () => {
    expect(describeBinding(OTHER_TENDER_ROOT, versions).match).toBe("unknown");
    expect(describeBinding(V1_ROOT, versions).match).toBe("stale");
  });
  it("reports the latest root as current regardless of list order", () => {
    expect(describeBinding(V2_ROOT, versions).match).toBe("current");
    expect(describeBinding(V2_ROOT, [...versions].reverse()).match).toBe("current");
  });
  it("names the ordinal a stale bid was priced against", () => {
    expect(describeBinding(V1_ROOT, versions).detail).toMatch(/version 1/);
    expect(describeBinding(V1_ROOT, versions).detail).toMatch(/version 2/);
  });
  it("reports a bid carrying no root as absent rather than unknown", () => {
    for (const none of [null, undefined, ""]) {
      expect(describeBinding(none as unknown as Hex, versions).match).toBe("absent");
    }
    expect(describeBinding(null, []).match).toBe("absent");
  });
  it("says what a buyer may do about a stale bid, rather than rejecting it", () => {
    // Staleness is a commercial decision, not an automatic refusal.
    const d = describeBinding(V1_ROOT, versions).detail;
    expect(d).not.toMatch(/rejected/i);
    expect(d).toMatch(/accept/);
  });
  it("treats a root differing only in case as the same root", () => {
    expect(describeBinding(`0x${"B".repeat(64)}` as Hex, versions).match).toBe("current");
    expect(
      describeBinding(V1_ROOT, [
        { ordinal: 1, manifestRoot: `0x${"A".repeat(64)}` as Hex },
        { ordinal: 2, manifestRoot: V2_ROOT },
      ]).match,
    ).toBe("stale");
  });
  it("reports a tender with no published pack as no-pack, not as an unknown root", () => {
    // The anomaly is the buyer's, so the words must not accuse the bidder.
    for (const none of [[], [{ ordinal: 1, manifestRoot: undefined as unknown as Hex }]]) {
      const r = describeBinding(V1_ROOT, none);
      expect(r.match).toBe("no-pack");
      expect(r.detail).not.toMatch(/different|damaged|fraud|rejected|mismatch/i);
      expect(r.detail).toMatch(/not done anything wrong/);
    }
    // Presenting nothing is still absent, even against a tender with no pack.
    expect(describeBinding(null, []).match).toBe("absent");
  });
  it("does not throw on malformed input", () => {
    expect(describeBinding("0xabc" as Hex, versions).match).toBe("unknown");
    expect(describeBinding(123 as unknown as Hex, versions).match).toBe("unknown");
    const bad = [{ ordinal: 1, manifestRoot: undefined as unknown as Hex }, ...versions];
    expect(describeBinding(V2_ROOT, bad).match).toBe("current");
    // A bad row is only reached when the presented root matches nothing earlier in the list.
    expect(describeBinding(OTHER_TENDER_ROOT, bad).match).toBe("unknown");
    expect(describeBinding(V1_ROOT, bad).match).toBe("stale");
    const badOrdinal = [{ ordinal: Number.NaN, manifestRoot: V1_ROOT }, ...versions];
    expect(describeBinding(V2_ROOT, badOrdinal).match).toBe("current");
    expect(describeBinding(V2_ROOT, undefined as unknown as []).match).toBe("no-pack");
  });
  it("gives the same answer for duplicate roots whatever the list order", () => {
    const dup = [
      { ordinal: 1, manifestRoot: V1_ROOT },
      { ordinal: 3, manifestRoot: V1_ROOT },
    ];
    expect(describeBinding(V1_ROOT, dup).match).toBe("current");
    expect(describeBinding(V1_ROOT, [...dup].reverse()).match).toBe("current");
  });
});
