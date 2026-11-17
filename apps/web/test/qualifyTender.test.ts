import { readFileSync } from "node:fs";
import { join } from "node:path";
import { proveAvailability, tenderFrom } from "@/lib/v2/qualification";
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

/**
 * Who may make a proof, and what the page says to whoever may not.
 *
 * The sentences are asserted as literals rather than imported. An imported constant proves only
 * that the module agrees with itself, and these two have to stay different sentences: one person
 * needs an account, the other needs a company, and telling somebody who is already signed in to
 * sign in is a dead end.
 */
describe("proveAvailability", () => {
  it("lets a session with an active organisation prove", () => {
    expect(proveAvailability({ signedIn: true, organisation: true, readable: true })).toEqual({
      can: true,
    });
  });

  it("sends a visitor with no session to sign in", () => {
    expect(proveAvailability({ signedIn: false, organisation: false, readable: true })).toEqual({
      can: false,
      because: "signed-out",
      say: "Sign in to prove a qualification. The seat a proof claims belongs to a company, and which company that is is read from your session rather than from anything typed on this page.",
    });
  });

  it("sends a signed-in user with no active organisation to register, not to sign in again", () => {
    const gate = proveAvailability({ signedIn: true, organisation: false, readable: true });
    expect(gate).toEqual({
      can: false,
      because: "no-organisation",
      say: "Register your company, or switch to it, and then prove. You are signed in, but no organisation is active on this session, and a qualification is recorded for a company rather than for a person.",
    });
    // A step and not an error: a supplier arrives here straight from a public notice.
    expect(gate.can === false && gate.say).toMatch(/Register your company/);
  });

  it("blames nobody when the session could not be read, and offers no step", () => {
    // Reached by an outage, not by a state of the caller: `signedIn` is unknown rather than false,
    // so advising a sign-in would be a guess presented as advice. Checked for both inputs, because
    // a failed read must win over whatever `signedIn` happens to carry.
    for (const signedIn of [false, true]) {
      expect(proveAvailability({ signedIn, organisation: false, readable: false })).toEqual({
        can: false,
        because: "unreadable",
        say: "Your session could not be read just now, so the proof cannot be made. Nothing is wrong with your account or your credential and nothing you hold has been used; this is ours to fix. Everything else on this page still applies.",
      });
    }
  });

  it("never gives two unavailable states the same words", () => {
    const says = [
      proveAvailability({ signedIn: false, organisation: false, readable: true }),
      proveAvailability({ signedIn: true, organisation: false, readable: true }),
      proveAvailability({ signedIn: true, organisation: false, readable: false }),
    ].map((g) => (g.can === false ? g.say : "can"));
    expect(new Set(says).size).toBe(3);
  });
});

/**
 * The page is public to READ and gated to ACT, and both halves are structural.
 *
 * There is no jsdom in this suite, so a server component cannot be rendered — but these are the
 * properties a wrong edit loses silently, and a diff six months from now will not show them. If
 * the gate is removed, the prove panel renders for a visitor with no organisation, and the verify
 * route's refusal becomes the first thing they learn — after the wallet prompt they cannot undo.
 * If the page is put behind sign-in instead, the disclosures spec 1 requires in the UI stop being
 * public, which is what `/qualify` is listed in `proxy.ts` for.
 */
describe("the qualify page", () => {
  const page = readFileSync(join(process.cwd(), "app/qualify/page.tsx"), "utf8");

  it("renders the prove panel only when the session may prove", () => {
    expect(page).toContain("proveAvailability(");
    // `optionalTenant` and not `sessionTenant`: the non-throwing read, so a clone with no Clerk
    // keys still serves this page. `proxy.ts` promises that and `auth()` raises without the
    // middleware; the degraded answer is the signed-out gate, which grants nothing.
    expect(page).toContain("optionalTenant()");
    expect(page).not.toMatch(/\bsessionTenant\(/);
    // The component is reached through the gate and from nowhere else in this file.
    expect(page.match(/<ProveQualification/g)).toHaveLength(1);
    expect(page).toMatch(/gate\.can \?\s*\(?\s*<ProveQualification/);
  });

  it("reads the refusal the routes actually send, at both of the component's call sites", () => {
    // The challenge route refuses a session with `{ reason, detail }` and a malformed body with
    // `{ error }`. `ProveQualification` read `.error` alone, so the one refusal whose sentence
    // names the next step was replaced by "could not get a challenge" at the only place a human
    // reads it. Both paths now go through `lib/v2/refusal`, whose own tests feed it real responses.
    const component = readFileSync(join(process.cwd(), "components/site/ProveQualification.tsx"), "utf8");
    expect(component).toContain("refusalFrom(issued,");
    expect(component).toContain("refusalIn(result,");
    expect(component).not.toMatch(/\.json\(\)\)\.error/);
    expect(component).not.toMatch(/result\.detail \?\?/);
  });

  it("still carries the policy's disclosures for a reader who cannot prove", () => {
    // Public because its disclosures are: the description is rendered outside the gated branch.
    expect(page).toContain("QUALIFICATION_DESCRIPTION");
    expect(page).not.toContain("requireOrg");
    expect(page).not.toContain("redirectToSignIn");
  });
});
