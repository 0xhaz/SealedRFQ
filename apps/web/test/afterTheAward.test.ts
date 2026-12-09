import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shares } from "../components/site/landing/AfterTheAward";
import { milestoneGross } from "../lib/v2/delivery";

/**
 * The post-award section on the landing page.
 *
 * THE ONE CLAIM WORTH PINNING IS THE ARITHMETIC. This section tells a visitor what a milestone
 * pays and what is withheld from it, and those figures are written on a marketing page rather
 * than read off a contract — which is exactly the kind of number that drifts. `milestoneGross`
 * in `lib/v2/delivery` is a replication of the adapter's `_fundCurrent`, already the subject of
 * `deliverySurface.test.ts`, and the landing page's own split has to agree with it or the page
 * is describing a product the contracts do not implement.
 *
 * THE DETAIL THAT CATCHES PEOPLE: the LAST milestone takes the remainder of the price, not its
 * own basis points. Three shares of a price rarely divide evenly and the contract gives the dust
 * to the final one rather than losing it. Anyone computing these by hand the obvious way lands a
 * few units light, the page still renders, and nothing says so.
 *
 * The rest are structural tripwires in the house style — the section exists, it is reachable from
 * the step that introduces it, and the two properties that make an autoplaying control usable
 * (reduced motion is honoured, the chips are real buttons) are still there.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const COMPONENT = "components/site/landing/AfterTheAward.tsx";
const PAGE = "app/page.tsx";
const CSS = "app/styles/ledger.css";

/** The figures the section is built from; they appear in the component as constants. */
const AWARD = 2_800_000n;
const BPS = [3000, 3000, 4000] as const;

describe("the post-award section's arithmetic", () => {
  it("splits the price exactly as the contract does", () => {
    /*
     * ON PRICES THAT DO NOT DIVIDE, which is the whole point of the comparison. The section's own
     * 2.80 splits evenly three ways, so asserting agreement on that figure alone would pass
     * against a naive implementation and prove nothing — a pin that only holds on the easy case
     * is not a pin. The odd prices below are where the two could disagree.
     */
    for (const price of [AWARD, 1_000_001n, 3_333_333n, 425_000n, 7n]) {
      const mine = shares(price, BPS);
      const theirs = BPS.map((_, i) => milestoneGross(price, BPS, i));
      expect(mine, `split of ${price}`).toEqual(theirs);
    }
  });

  it("gives the remainder to the last milestone rather than losing it", () => {
    // 1_000_001 split 30/30/40 does not divide: the naive split loses a unit.
    const odd = shares(1_000_001n, BPS);
    expect(odd.reduce((a, b) => a + b, 0n)).toBe(1_000_001n);
    const naive = BPS.map((b) => (1_000_001n * BigInt(b)) / 10_000n);
    expect(naive.reduce((a, b) => a + b, 0n)).toBeLessThan(1_000_001n);
  });

  it("always pays out the whole award", () => {
    for (const price of [AWARD, 425_000n, 1n, 3_333_333n]) {
      expect(shares(price, BPS).reduce((a, b) => a + b, 0n)).toBe(price);
    }
  });

  it("handles a single 100% milestone, which is what most tenders have", () => {
    expect(shares(AWARD, [10_000])).toEqual([AWARD]);
  });
});

describe("the post-award section", () => {
  it("imports", async () => {
    const m = await import("../components/site/landing/AfterTheAward");
    expect(typeof m.AfterTheAward).toBe("function");
  });

  it("is rendered on the landing page", () => {
    const page = read(PAGE);
    expect(page).toContain("AfterTheAward");
    // The step that introduces it links to it, so the hand-off is not just adjacency.
    expect(page).toContain('id="after"');
    expect(page).toContain('href="#after"');
  });

  it("honours prefers-reduced-motion, and sets no timer when it is on", () => {
    // An autoplaying loop that ignores this is the single most common accessibility failure in a
    // section like this one. The component must not merely hide the motion: it must not schedule
    // it, and it must still render a finished contract rather than an empty one.
    const src = read(COMPONENT);
    expect(src).toContain("prefers-reduced-motion");
    const effect = src.slice(src.indexOf("if (reduced)"));
    expect(effect.slice(0, 120)).toContain("setAt(LAST)");
    expect(effect.slice(0, 120)).toContain("return");
  });

  it("drives the milestones with real buttons", () => {
    // A div with onClick is not reachable by keyboard, and this is the only control on the page
    // that lets a reader stop and look at one milestone.
    const src = read(COMPONENT);
    expect(src).toContain('type="button"');
    expect(src).toContain("aria-pressed");
    expect(src).toContain("aria-label");
  });

  it("announces the step it is on", () => {
    expect(read(COMPONENT)).toContain('aria-live="polite"');
  });

  it("says the figures are illustrative, as the hero above does", () => {
    // The hero carries this disclaimer and this section uses the same award, so a reader must not
    // be able to take one as a live figure and the other as a sample.
    expect(read(COMPONENT)).toMatch(/[Ii]llustrative/);
  });

  it("is styled, and collapses to one column on a phone", () => {
    const css = read(CSS);
    expect(css).toContain(".after-ledger");
    const block = css.slice(css.indexOf(".after {"), css.indexOf(".caps-list"));
    expect(block).toContain("@media (max-width: 820px)");
    expect(block).toContain("prefers-reduced-motion");
  });
});
