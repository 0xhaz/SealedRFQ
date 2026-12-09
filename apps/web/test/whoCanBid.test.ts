import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { QUALIFICATION_POLICY } from "../lib/v2/qualification";

/**
 * The eligibility section on the landing page.
 *
 * WHY IT EXISTS. The page described sealed bidding, two award gates and milestone payment, and
 * said nothing about identity — on a product whose distinguishing claim is that bidders were
 * checked against Concordium first. A reader could finish it believing anyone with a wallet can
 * bid.
 *
 * WHAT THESE GUARD, AND IT IS MOSTLY HONESTY. A marketing section about an identity check is the
 * easiest place in a codebase to overclaim, and the overclaim is invisible: nothing breaks, no
 * test goes red, and the page simply says something that is not true. Three statements on it are
 * load-bearing — the testnet issuer checks nothing, the proof is about a person rather than a
 * company, and the nullifier's secret is held off-chain — and each is asserted here so that a
 * later edit tightening the copy cannot quietly drop one.
 *
 * The country list is pinned to `QUALIFICATION_POLICY` for the same reason the post-award figures
 * are pinned to `milestoneGross`: the landing page restating a policy it does not import is a
 * copy that drifts the first time the policy changes.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const COMPONENT = "components/site/landing/WhoCanBid.tsx";
const PAGE = "app/page.tsx";
const CSS = "app/styles/ledger.css";

describe("the eligibility section's claims", () => {
  it("lists exactly the countries the policy accepts", () => {
    const src = read(COMPONENT);
    const listed = /const COUNTRIES = \[([^\]]+)\]/.exec(src)?.[1] ?? "";
    const parsed = [...listed.matchAll(/"([A-Z]{2})"/g)].map((m) => m[1]);
    expect(parsed).toEqual([...QUALIFICATION_POLICY.allowedCountries]);
  });

  it("says the proof is about residence, which is what the policy asks", () => {
    expect(QUALIFICATION_POLICY.basis).toBe("residence");
    // The claim is that the page says the proof is about residence, not that it uses one
    // particular phrasing — the first version of this asserted `/resident in/` and went red on a
    // copy edit that said exactly the same thing.
    expect(read(COMPONENT)).toMatch(/residen(ce|t)\b/i);
  });

  it("calls the testnet issuer what it is", () => {
    /*
     * Identity provider 0 on Concordium testnet attests without checking anything. A page that
     * said "verified company" over that would be false, and it is the single most tempting
     * sentence to write here.
     */
    const src = read(COMPONENT);
    expect(src).toMatch(/identity provider 0 on testnet/i);
    expect(src).toMatch(/attests without checking/i);
    expect(src).toMatch(/testnet identity/i);
    /*
     * "verified company" may appear only under a negation. Checking for the phrase alone was the
     * first version of this and it failed on the very sentence it exists to protect — "not a
     * verified company" — which is the honest use. What matters is the claim, not the words.
     */
    for (const m of src.matchAll(/verified compan(?:y|ies)/gi)) {
      const before = src.slice(Math.max(0, (m.index ?? 0) - 28), m.index);
      expect(before, `"${m[0]}" at ${m.index} is not negated`).toMatch(
        /\b(not|never|rather than)\b/i,
      );
    }
  });

  it("says a residence proof is not evidence about the company", () => {
    // The proof is an attribute of the person signing. Trading, solvency and authority to
    // contract are all things it does not establish, and `/qualify` says so too.
    const src = read(COMPONENT);
    expect(src).toMatch(/person signing/i);
    expect(src).toMatch(/trading/i);
    expect(src).toMatch(/solvent/i);
    expect(src).toMatch(/contract for it/i);
  });

  it("admits the nullifier's secret is held off-chain", () => {
    // The chain enforces that one nullifier is claimed once per tender; deriving it honestly is
    // the verifier's job. Presenting it as trustless would be the overclaim.
    const src = read(COMPONENT);
    expect(src).toMatch(/HMAC/);
    expect(src).toMatch(/server-held secret/i);
  });

  it("names the contract's own refusals rather than inventing copy", () => {
    const src = read(COMPONENT);
    for (const err of ["NullifierAlreadyUsed", "NotQualified", "QualificationExpired"]) {
      expect(src).toContain(err);
    }
  });

  it("says the lapsed bidder loses the tender and keeps the deposit", () => {
    // The award is refused, not the reveal — which is the whole point of re-checking at award.
    expect(read(COMPONENT)).toMatch(/not the deposit/i);
  });
});

describe("the eligibility section", () => {
  it("imports", async () => {
    const m = await import("../components/site/landing/WhoCanBid");
    expect(typeof m.WhoCanBid).toBe("function");
  });

  it("is rendered before the lifecycle steps, because it happens before them", () => {
    const page = read(PAGE);
    const gate = page.indexOf("<WhoCanBid />");
    const story = page.indexOf('<section className="story">');
    const after = page.indexOf("<AfterTheAward />");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(story);
    expect(story).toBeLessThan(after);
  });

  it("honours prefers-reduced-motion, and sets no timer when it is on", () => {
    const src = read(COMPONENT);
    expect(src).toContain("prefers-reduced-motion");
    const effect = src.slice(src.indexOf("if (reduced)"));
    expect(effect.slice(0, 110)).toContain("return");
  });

  it("drives the rows with real buttons that announce their state", () => {
    const src = read(COMPONENT);
    expect(src).toContain('type="button"');
    expect(src).toContain("aria-pressed");
    expect(src).toContain('aria-live="polite"');
    // The redaction blocks are decoration over a meaning, so they carry it in a label.
    expect(src).toContain('aria-label="not disclosed"');
  });

  it("sends a reader to the policy page for the full disclosures", () => {
    expect(read(COMPONENT)).toContain('href="/qualify"');
  });

  it("is styled, and collapses to one column on a phone", () => {
    const css = read(CSS);
    const block = css.slice(css.indexOf(".gate {"), css.indexOf(".after {"));
    expect(block).toContain(".gate-cred");
    expect(block).toContain("@media (max-width: 820px)");
  });
});
