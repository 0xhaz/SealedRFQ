import { readFileSync } from "node:fs";
import { join } from "node:path";
import { proveAvailability, seatWarningFor, tenderFrom } from "@/lib/v2/qualification";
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
 * Which sentence the prove panel says about the wallet, and what each one has to carry.
 *
 * A PURE FUNCTION AND NOT JSX, for a reason this suite cannot work around: there is no jsdom and no
 * React Testing Library here, so a component cannot be rendered in a test. A copy decision written
 * as ternaries inside the panel would be a decision nothing checks — the same reason
 * `packDocumentFromForm` is tested rather than the form it fills. The component keeps the call and
 * a source tripwire below asserts it still makes it.
 *
 * EVERY SENTENCE IS A LITERAL, written out here rather than imported, because an imported constant
 * only proves the module agrees with itself. These are what somebody reads at the moment they
 * decide which address to spend a seat that can never be freed on.
 */
describe("seatWarningFor", () => {
  it("says nothing before the server has been asked about the address", () => {
    // No fact yet, so no reassurance: the account type arrives with the challenge.
    expect(seatWarningFor({})).toBeNull();
    expect(seatWarningFor({ accountType: undefined, recorded: undefined })).toBeNull();
  });

  it("warns, bluntly, that a personal wallet holds the seat for good — and names the Safe as the path", () => {
    const seat = seatWarningFor({ accountType: "eoa" });
    expect(seat).toEqual({
      because: "personal-wallet",
      tone: "warn",
      heading: "That is a personal wallet, and the seat will not come off it.",
      say: "That address is a personal wallet of your company's rather than a company Safe. Prove with it and your company's one seat on this tender is held by that address for good: revoking the qualification does not free the seat, and nobody — not you, not an operator here — can move it to another address, because transferring a seat is not built. A company-owned Safe is the wallet to bid from, because the seat then outlives whoever holds the keys.",
    });
    // The three facts that make it unrecoverable rather than inconvenient, each asserted on its own
    // so a softened rewrite cannot keep the sentence and lose the warning.
    expect(seat?.say).toMatch(/revoking the qualification does not free the seat/);
    expect(seat?.say).toMatch(/not an operator here/);
    // A recommendation and not a pair of equivalent options, which is spec 1's custody decision.
    expect(seat?.say).toMatch(/A company-owned Safe is the wallet to bid from/);
  });

  it("confirms a linked Safe as the recommended wallet, and still says the seat binds", () => {
    const seat = seatWarningFor({ accountType: "contract" });
    expect(seat).toEqual({
      because: "company-safe",
      tone: "note",
      heading: "Bidding from a company Safe.",
      say: "That address is one of your company's linked Safes — linked by you or by a colleague, which counts the same — and it is the wallet to bid from: the seat it takes is held by the company and not by one person's keys. It still binds for this tender and cannot be moved to another address afterwards, so prove with the Safe you mean to bid from.",
    });
    // Reassurance is not permission to leave out the part that is still irreversible.
    expect(seat?.say).toMatch(/cannot be moved to another address/);
  });

  it("says an unlinked address is refused rather than warned about", () => {
    // Both routes refuse this before a proof is made, so it should not reach the screen as a state
    // at all. It is answered anyway, fail-closed, so a route that ever stops refusing does not
    // leave the panel silent about an address nobody checked.
    expect(seatWarningFor({ accountType: "unlinked" })).toEqual({
      because: "wallet-not-linked",
      tone: "warn",
      heading: "That address is not one of your company's.",
      say: "That address is not a live wallet link of your company's — nobody here has linked it, neither you nor a colleague — so no proof will be made for it. This is refused rather than warned about, because a seat taken by a mistyped address can never be freed: link that wallet from your own account and prove with it. If linking is refused because the address is already linked to another account, that account holds it and has to revoke its link first, because only one live link exists per address.",
    });
  });

  it("does not tell a supplier their wallet is unlinked when the truth is that we could not check", () => {
    const seat = seatWarningFor({ accountType: "unknown" });
    expect(seat).toEqual({
      because: "link-not-checked",
      tone: "warn",
      heading: "We could not check that address.",
      say: "That address could not be checked against your company's wallet links just now, so the proof cannot be made for it. That is not us saying the address is unlinked — we could not check — and it is ours to fix rather than yours.",
    });
    // A failed lookup is a fact about us. Fails closed, and says whose fault it is.
    expect(seat?.say).toMatch(/ours to fix/);
    expect(seat?.say).not.toBe(seatWarningFor({ accountType: "unlinked" })?.say);
  });

  it("says a taken seat is a colleague's and cannot be moved, rather than implying a transfer", () => {
    const seat = seatWarningFor({
      accountType: "contract",
      recorded: { status: "not-recorded", reason: "nullifier-used" },
    });
    expect(seat).toEqual({
      because: "seat-taken",
      tone: "warn",
      heading: "This tender's seat is already taken.",
      say: "The seat is your company's and a colleague's wallet is already holding it. It cannot be moved to this address, by you or by us: moving a seat between wallets is not built yet, so bid this tender from the wallet that holds the seat.",
    });
    // A colleague, not a stranger and not a fault — and no suggestion that anybody can hand it over.
    expect(seat?.say).toMatch(/colleague/);
    expect(seat?.say).toMatch(/cannot be moved/);
    expect(seat?.say).not.toMatch(/transfer the seat|we can move|ask us to move/);
  });

  it("lets a taken seat win over whatever kind of wallet this one is", () => {
    // Once a colleague holds the seat, Safe-versus-personal-key changes nothing the reader can do,
    // and wallet advice there would read as though proving again were the answer.
    for (const accountType of ["eoa", "contract", "unlinked", "unknown", undefined] as const) {
      expect(
        seatWarningFor({
          accountType,
          recorded: { status: "not-recorded", reason: "nullifier-used" },
        })?.because,
      ).toBe("seat-taken");
    }
  });

  it("keeps the wallet warning for the outcomes that are not a taken seat", () => {
    // `nullifier-used` is the one reason that means the seat is gone. The others are ours to fix or
    // are successes, and neither should replace the wallet warning with a seat sentence.
    expect(seatWarningFor({ accountType: "eoa", recorded: { status: "recorded" } })?.because).toBe(
      "personal-wallet",
    );
    expect(
      seatWarningFor({
        accountType: "eoa",
        recorded: { status: "not-recorded", reason: "registry-behind" },
      })?.because,
    ).toBe("personal-wallet");
    expect(
      seatWarningFor({ accountType: "eoa", recorded: { status: "already-qualified" } })?.because,
    ).toBe("personal-wallet");
  });

  it("never gives two of its answers the same words", () => {
    const says = (["eoa", "contract", "unlinked", "unknown"] as const).map(
      (accountType) => seatWarningFor({ accountType })?.say,
    );
    says.push(
      seatWarningFor({ recorded: { status: "not-recorded", reason: "nullifier-used" } })?.say,
    );
    expect(new Set(says).size).toBe(5);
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

  it("parses the verify response through the guarded reader, never a bare json()", () => {
    // The challenge call is guarded inside `refusalFrom`; this one could not be, because it needs
    // the value and not only the sentence, so it called `checked.json()` unguarded. A non-JSON 502
    // from a proxy in front of the app then surfaced as "Unexpected token '<'" instead of a
    // refusal. `bodyOrNull` has its own test with a real HTML 502 response.
    const component = readFileSync(join(process.cwd(), "components/site/ProveQualification.tsx"), "utf8");
    expect(component).toContain("bodyOrNull(checked)");
    expect(component).not.toMatch(/await\s+checked\.json\(\)/);
    // Null is a possible body now, so the success test has to survive it.
    expect(component).toContain("!result?.ok");
  });

  it("asks `seatWarningFor` which sentence to show, rather than deciding in the JSX", () => {
    // No jsdom here, so a decision left in the markup is a decision no test can reach. The function
    // has one assertion per branch above; this is the line that keeps the panel wired to it, and the
    // `recorded` argument is what carries the `nullifier-used` outcome into the taken-seat copy.
    const component = readFileSync(join(process.cwd(), "components/site/ProveQualification.tsx"), "utf8");
    expect(component).toContain("seatWarningFor({ accountType, recorded })");
    expect(component).toContain("{seat.say}");
    // Heading included: it is copy too, and a ternary over `because` in the markup would be a
    // decision no test can reach, which is the whole reason this function exists.
    expect(component).toContain("{seat.heading}");
    expect(component).not.toMatch(/because === "seat-taken"/);
    // Whose seat it is, on the panel that claims it, and from the one place that sentence lives.
    expect(component).toContain("SEAT_BELONGS_TO_COMPANY");
    // The sentences themselves are not copied into the component: one place to edit, one place
    // tested. A pasted literal would drift from the function and from the assertions above.
    expect(component).not.toMatch(/company-owned Safe is the wallet to bid from/);
    expect(component).not.toMatch(/a colleague's wallet is already holding it/);
    // The account type is the server's answer, carried from the challenge response rather than
    // guessed here: a client-side guess at whether an address is a contract is not the fact the
    // routes refuse on.
    expect(component).toContain("setAccountType(bidderAccountType)");
  });

  it("says whose seat it is on the half of the page anybody can read", () => {
    // The fact that changes what the act is, rather than how it works, so it belongs outside the
    // gate: a supplier arriving from a public notice is deciding on behalf of a company.
    expect(page).toContain("SEAT_BELONGS_TO_COMPANY");
    expect(page).toMatch(/cannot be moved to another address/);
    // The old model's sentence, which Task 5 made false: the subject of the nullifier is the
    // organisation now, so one credential is no longer what the count is kept in.
    expect(page).not.toMatch(/one credential can qualify one wallet per tender/);
  });

  it("still carries the policy's disclosures for a reader who cannot prove", () => {
    // Public because its disclosures are: the description is rendered outside the gated branch.
    expect(page).toContain("QUALIFICATION_DESCRIPTION");
    expect(page).not.toContain("requireOrg");
    expect(page).not.toContain("redirectToSignIn");
  });
});
