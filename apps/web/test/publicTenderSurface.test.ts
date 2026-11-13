import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Structural tripwires over the three files that serve a tender to somebody with no account.
 *
 * There is no jsdom and no React Testing Library in this suite, so a server component cannot be
 * rendered here and a route handler cannot be invoked against a real database. What *can* be held is
 * the property that none of these files restates a rule belonging to the database — and that is
 * exactly the property a reviewer cannot check by reading a diff six months from now.
 *
 * WHY A TEST OVER SOURCE TEXT AT ALL. `packages/db/test/publicPack.test.ts` proves migration 0026's
 * terms by deleting them: it drops `published_at IS NOT NULL` from `clarifications_public_pack` and
 * watches an undisclosed answer reach a reader with no session. That run is only honest while the
 * policy is the **one** layer. If the public page grows a disclosure filter, or the download route
 * grows an invite-only check, the deletion stops being observable and the proof silently becomes a
 * proof of the second layer. Nothing in either package would report it. The coupling is real and it
 * is invisible, so it gets a test.
 *
 * WHAT TO DO IF ONE OF THESE FAILS AND YOU BELIEVE THE FILTER IS RIGHT: do not widen the test. Stop,
 * and say so — the cost is a security proof that no longer proves anything, and whoever reviews your
 * change needs to make that trade deliberately rather than inherit it. The argument is in
 * `packages/db/src/publicPack.ts` under "one layer, deliberately".
 */

const PAGE = "app/tender/[request]/page.tsx";
const ROUTE = "app/tender/[request]/download/[document]/route.ts";
const LIB = "lib/v2/packDownload.ts";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/**
 * Source with its comments removed, because every rule below is one these files discuss at length
 * and a check over the raw text would be counting how often the right thing was *said*.
 *
 * Three forms: a JSX comment expression, a block comment, and a line comment — the last guarded so
 * that the `//` in a URL is not mistaken for one.
 */
function code(path: string): string {
  return read(path)
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:])\/\/.*$/gm, "$1");
}

/**
 * The rule that lives in migration 0026 and must live nowhere else, spelled every way a
 * reimplementation would plausibly reach for it — plus the shape of a filter, whatever it filters.
 */
const ENTITLEMENT = [
  /invite_only/,
  /inviteOnly/,
  /published_at/,
  /pack_is_public/,
  /packIsPublic/,
  /isPublished/,
  /\.filter\(/,
];

describe("the public tender surface restates no entitlement rule", () => {
  it("strips comments, so the checks below count code and not prose", () => {
    // Both files argue about these terms in their own comments, which is what makes them a usable
    // self-test: if the stripper ever stops working, every assertion below fails loudly rather than
    // passing on prose.
    expect(read(PAGE)).toContain("published_at");
    expect(code(PAGE)).not.toContain("published_at");
    expect(read(ROUTE)).toContain("invite_only");
    expect(code(ROUTE)).not.toContain("invite_only");
    // And the right files are being read at all.
    expect(code(PAGE)).toContain("publicTender");
    expect(code(ROUTE)).toContain("publicPackDocumentBytes");
  });

  it("has no publication, disclosure or invite-only test on the page", () => {
    const src = code(PAGE);
    expect(ENTITLEMENT.filter((r) => r.test(src)).map(String)).toEqual([]);
  });

  it("has no publication, disclosure or invite-only test on the download route", () => {
    const src = code(ROUTE);
    expect(ENTITLEMENT.filter((r) => r.test(src)).map(String)).toEqual([]);
  });

  it("renders the register row the accessor returned, undisclosed included", () => {
    /*
     * The positive half, and the reason the negative half is not enough on its own. Deleting
     * `published_at IS NOT NULL` from the policy has to be *observable on this page*: the entry must
     * render whatever `publishedAt` it was handed, null included, rather than being skipped. A page
     * whose register read `r.publishedAt !== null && <row/>` has no `.filter(` in it, would pass the
     * check above, and would hide the mutation just as completely.
     */
    const src = code(PAGE);
    expect(src).toContain("register.map(");
    expect(src).toMatch(/r\.publishedAt === null \? "—" : instant\(r\.publishedAt\)/);
    expect(src).not.toMatch(/r\.publishedAt !== null &&/);
    expect(src).not.toMatch(/r\.answer !== null &&/);
  });
});

describe("the download route's organisation comes from the session", () => {
  /*
   * The whole of the reason, here rather than only in the route's comment, because a comment is not
   * a test: anybody who can reach this url could otherwise pad a tender's downloader list with any
   * organisation's id. That list is the addendum notification scope and the buyer's own view of who
   * is pricing the work, and `pack_downloads` has no UPDATE or DELETE path through this role — so a
   * forged row is permanent and nobody, the buyer included, can take it out.
   */
  it("produces an organisation id in one place, out of the verified session", () => {
    const src = code(ROUTE);
    expect(src).toContain("await sessionTenant()");
    // Every line that mentions an organisation id, in order. A sixth one is a failure whatever it
    // says, which is the point: this is the list a reviewer has to look at again.
    const lines = src
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("orgId"));
    expect(lines).toEqual([
      "const orgId = tenant?.orgId ?? null;",
      "let downloader: { orgId: string } | { anonToken: string };",
      "if (orgId !== null) {",
      "downloader = { orgId };",
    ]);
  });

  it("never touches the incoming request object", () => {
    /*
     * Held as "the request parameter is unused": it is named `_request` and that name occurs once,
     * in the signature. Reading anything off it means renaming it, which fails this test. The
     * cookie still reaches the route, through `cookies()` from `next/headers`, and that is the one
     * request-scoped value it is allowed — a value this process minted itself on an earlier
     * response, and one that authorises nothing.
     */
    const src = code(ROUTE);
    expect(src).toMatch(/_request: Request,/);
    expect(src.match(/_request/g) ?? []).toHaveLength(1);
    for (const reach of [
      /searchParams/,
      /nextUrl/,
      /\.headers/,
      /\bheaders\(\)/,
      /\.json\(\)/,
      /formData\(\)/,
      /new URL\(/,
    ]) {
      expect([String(reach), reach.test(src)]).toEqual([String(reach), false]);
    }
  });
});

describe("the anonymous download token is opaque", () => {
  it("is minted from randomBytes and derived from nothing", () => {
    /*
     * Every way the next person would make the token "more useful". A token derived from an address
     * turns the buyer's notification list into a record of where each anonymous supplier sat, and
     * hashing does not fix it: the whole IPv4 space is enumerable in seconds, so a hash of an
     * address *is* the address. A user agent is a weak fingerprint alone and a strong one joined to
     * anything else.
     */
    const lib = code(LIB);
    const route = code(ROUTE);
    expect(lib).toContain("randomBytes(24)");
    for (const derivation of [
      /createHash/,
      /createHmac/,
      /sha256/i,
      /md5/i,
      /x-forwarded-for/i,
      /x-real-ip/i,
      /user-?agent/i,
      /\bip\b/i,
      /Math\.random/,
    ]) {
      expect([String(derivation), derivation.test(lib)]).toEqual([String(derivation), false]);
      expect([String(derivation), derivation.test(route)]).toEqual([String(derivation), false]);
    }
  });
});

describe("the page and the route agree on one url", () => {
  it("links each document at the route that serves it", () => {
    // Two files, one url shape. A page that linked somewhere else would render a list of 404s, and
    // nothing in this suite would see it, because nothing here renders the page.
    expect(code(PAGE)).toContain("/tender/${tender.id}/download/${d.id}");
  });
});
