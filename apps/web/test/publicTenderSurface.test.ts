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

  /**
   * The privacy notice says what is recorded, and the sentence it replaced is forbidden.
   *
   * THE GAP THIS CLOSES. The route's behaviour is tripwired twice — the organisation is produced in
   * one place and only behind `relatedToRequest` — and the *paragraph that tells a visitor about it*
   * had nothing at all. So the one thing the finding was actually about could have been reverted to
   * "an opaque token in a cookie and nothing else about you" with every behavioural test still
   * green, and the page would be lying again while the code was right.
   *
   * The negative is the load-bearing half: that exact claim is false for a signed-in buyer or
   * invited supplier, whose organisation the row names. The positives are the three facts a visitor
   * is deciding on — what the row holds, that the token is scoped to this tender and not to the
   * surface, and that the log cannot be pruned — plus the exception stated rather than omitted,
   * because an omitted exception is how the sentence became false the first time.
   *
   * Over `code(PAGE)` and not the raw file, like everything else here: the notice is rendered text,
   * so stripping comments is what stops this passing on a comment that merely discusses it.
   */
  it("tells a visitor what the download log records, and the exception to it", () => {
    const src = code(PAGE);
    expect(src).not.toContain("nothing else about you");
    expect(src).toMatch(/opaque random token/);
    expect(src).toMatch(/cookie scoped to this tender/);
    expect(src).toMatch(/append-only/);
    expect(src).toMatch(/invited to this tender, the row names your[\s\n]+organisation/);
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
    // Every line that mentions an organisation id, in order. A seventh one is a failure whatever
    // it says, which is the point: this is the list a reviewer has to look at again.
    const lines = src
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("orgId"));
    expect(lines).toEqual([
      "let orgId: string | null = null;",
      // The assignment is now behind a relation test as well as behind the session, which is the
      // fix for the false privacy notice: a signed-in visitor with no part in this tender is
      // recorded as a token, not as its organisation. `relatedToRequest` decides what the row
      // *says* and never whether the bytes are served — the policy has already served them.
      "if (tenant !== null && (await relatedToRequest(tenant.userId, tenant.orgId, requestId))) {",
      "orgId = tenant.orgId;",
      "let downloader: { orgId: string } | { anonToken: string; tokenPresented: boolean };",
      "if (orgId !== null) {",
      "downloader = { orgId };",
    ]);
  });

  /**
   * The organisation is recorded only for an organisation with a part in the tender, and the
   * relation is asked of the database rather than worked out here.
   *
   * Held structurally for the same reason the rest of this block is: there is no database in this
   * suite. What it can hold is that the *shape* survives — one call, inside the same `try`, with
   * the session's own user and organisation and this url's request id, and the assignment inside
   * its branch. `packages/db/test/packAccess.test.ts` is where the predicate's answers are proved.
   *
   * Why this matters enough for a tripwire: dropping the call restores the finding. Every
   * signed-in visitor's organisation goes back into a buyer's permanent downloader list — a table
   * with no UPDATE and no DELETE path through this role — and the paragraph on the page that says
   * otherwise becomes false again. The page and the route have to agree about this, and only one
   * of them can enforce it.
   */
  it("records a signed-in organisation only when it has a part in the tender", () => {
    const src = code(ROUTE);
    const block = src.slice(src.indexOf("let orgId"), src.indexOf("const jar = await cookies()"));
    expect(block).toContain("const tenant = await sessionTenant();");
    expect(block).toContain("relatedToRequest(tenant.userId, tenant.orgId, requestId)");
    // Exactly one call site, and the assignment it guards.
    expect(src.match(/relatedToRequest\(/g) ?? []).toHaveLength(1);
    expect(block).toMatch(/\)\) \{\s*orgId = tenant\.orgId;\s*\}/);
    // And the relation is not re-stated as a term of its own: the two predicates live in the
    // database, where the pack policies already ask them.
    for (const restated of [/request_invitations/, /owns_request/, /invited_to_request/]) {
      expect([String(restated), restated.test(src)]).toEqual([String(restated), false]);
    }
  });

  it("degrades to anonymous when the session cannot be resolved", () => {
    /*
     * This is the only public surface in the application that calls Clerk `auth()` — through
     * `sessionTenant` — and `proxy.ts`'s keyless branch promises that a clone with no Clerk keys
     * still serves everything that needs no account. `auth()` raises when it cannot tell that
     * `clerkMiddleware` ran, so an unwrapped call would render the public pack page and 500 on every
     * download.
     *
     * Held as structure because there is no way to exercise it here: the keyless path needs the dev
     * server restarted without keys. What the test can hold is that the call is inside a `try` whose
     * `catch` leaves `orgId` at its `null` initialiser rather than rethrowing — which is the
     * *anonymous* branch, strictly the less privileged of the two, and admits nothing that would
     * otherwise be refused.
     */
    const src = code(ROUTE);
    const block = src.slice(src.indexOf("let orgId"), src.indexOf("const jar = await cookies()"));
    expect(block).toMatch(/let orgId: string \| null = null;\s*try \{/);
    expect(block).toMatch(/\} catch \(e\) \{[\s\S]*console\.error\([\s\S]*\}/);
    // No rethrow, and no second assignment inside the catch: the initialiser is the fallback.
    expect(block.slice(block.indexOf("catch"))).not.toContain("throw");
    expect(block.slice(block.indexOf("catch"))).not.toContain("orgId =");
  });

  it("never touches the incoming request object, in either handler", () => {
    /*
     * Held as "the request parameter is unused": each handler names it with a leading underscore and
     * that name occurs once, in the signature. Reading anything off it means renaming it, which
     * fails this test. The cookie still reaches the route, through `cookies()` from `next/headers`,
     * and that is the one request-scoped value it is allowed — a value this process minted itself on
     * an earlier response, and one that authorises nothing.
     *
     * Two handlers now, because `HEAD` must not log and the alternative — one handler branching on
     * `request.method` — is the thing this test forbids. So the rule is stated over every `Request`
     * parameter in the file rather than over one name, and a third handler is covered the day it
     * lands.
     */
    const src = code(ROUTE);
    const params = [...src.matchAll(/(\w+): Request,/g)].map((m) => m[1]);
    expect(params.length).toBeGreaterThanOrEqual(2);
    for (const name of params) {
      expect([name, name.startsWith("_")]).toEqual([name, true]);
      expect([name, (src.match(new RegExp(name, "g")) ?? []).length]).toEqual([name, 1]);
    }
    for (const reach of [
      /searchParams/,
      /nextUrl/,
      /\.headers/,
      /\bheaders\(\)/,
      /\.json\(\)/,
      /formData\(\)/,
      /new URL\(/,
      /\.method/,
    ]) {
      expect([String(reach), reach.test(src)]).toEqual([String(reach), false]);
    }
  });
});

describe("the download route's two load-bearing sequencing rules", () => {
  it("reads the document before it logs the download", () => {
    /*
     * The order is argued at length in the route and had no test, which is the gap fix round 1
     * closes. Reversed, two things go wrong at once:
     *
     *   `recordDownload`'s INSERT policy admits a *published invite-only* tender — its only term is
     *   `pack_is_published` — while the read is admitted only by `pack_is_public`. So a log-first
     *   route writes a permanent, unremovable row saying somebody took a document it then refused.
     *
     *   And `recordDownload` *refuses* an unpublished tender, so a log-first route answers 503 there
     *   and 404 for the invite-only one — which lets a stranger tell a tender being prepared from a
     *   tender it was not invited to. That is the distinction this whole surface exists to refuse,
     *   and it is observable without looking in the database.
     *
     * Asserted as an order rather than as two adjacent lines, so a reformat or an extracted helper
     * between them does not break it.
     */
    const src = code(ROUTE);
    const read = src.indexOf("publicPackDocumentBytes(");
    const log = src.indexOf("recordDownload(");
    expect(read).toBeGreaterThan(-1);
    expect(log).toBeGreaterThan(-1);
    expect(read).toBeLessThan(log);
  });

  it("refuses the bytes when the download could not be logged", () => {
    /*
     * A download outside the log is a supplier outside the addendum notification scope, which is the
     * one thing `pack_downloads` exists for. So the `catch` around `recordDownload` must *return*,
     * not fall through to the response — and it must log the cause, because the route's own comment
     * says this arm fires only for reasons it does not model, and an arm that discards the evidence
     * of why it fired leaves an operator with a 503 and nothing else.
     */
    const src = code(ROUTE);
    const from = src.indexOf("await recordDownload(");
    const block = src.slice(from, src.indexOf("return new Response(new Uint8Array"));
    expect(block).toContain("console.error(");
    expect(block).toMatch(/return refused\(503, NOT_RECORDED\);/);
  });

  /**
   * Every download is logged, and the row says whether the token was presented or minted.
   *
   * THE SHAPE OF A DECLINED FIX, kept as a test because the declined version is the tempting one. A
   * reviewer proposed that a tokenless `GET` write nothing, to stop a cookieless crawler padding
   * the buyer's notification scope. That would also drop a supplier behind a privacy extension or
   * a cookie-stripping proxy, who takes the documents and then never receives the addendum that
   * amends them — the failure every regime surveyed treats as fatal. So both branches log, and the
   * boolean is what the buyer reads instead.
   *
   * Asserted as "both branches carry a provenance and neither skips the call": a `recordDownload`
   * inside either `if` arm, or a `return` before it, is what this would become if somebody
   * reintroduced the gate.
   */
  it("logs both the minted and the presented token, and labels which", () => {
    const src = code(ROUTE);
    expect(src).toContain("downloader = { anonToken: minted, tokenPresented: false };");
    expect(src).toContain("downloader = { anonToken: reused, tokenPresented: true };");
    // One log call, after both branches, taking whichever downloader was built — so neither arm
    // can be the one that does not log.
    expect(src).toMatch(
      /await recordDownload\(\{ requestId, packDocumentId: documentId, \.\.\.downloader \}\)/,
    );
    const built = src.slice(src.indexOf("let downloader"), src.indexOf("await recordDownload("));
    expect(built).not.toContain("return");
  });

  it("logs the download in GET and not in HEAD", () => {
    /*
     * Next answers `HEAD` from `GET` when no `HEAD` is exported, so without the export a `HEAD`
     * probe would write a row asserting a download that transferred nothing — a false statement in
     * an evidentiary table with no UPDATE and no DELETE path through this role.
     */
    const src = code(ROUTE);
    expect(src).toMatch(/export async function GET\(/);
    expect(src).toMatch(/export async function HEAD\(/);
    const head = src.slice(src.indexOf("export async function HEAD("));
    expect(head).not.toContain("recordDownload");
    expect(head).not.toContain("mintAnonToken");
    expect(head).not.toContain("jar.set");
    // Exactly one call site, and it is in GET.
    expect(src.match(/recordDownload\(/g) ?? []).toHaveLength(1);
  });

  it("builds its headers with the lib rather than by hand", () => {
    // M6 proved the wiring at one moment with a live transcript; nothing held it afterwards. Delete
    // the call and the header becomes whatever a later hand writes.
    const src = code(ROUTE);
    expect(src).toContain("contentDisposition(file.filename)");
    expect(src).toContain("servableMediaType(file.mediaType)");
    expect(src).toContain("tokenCookiePath(requestId)");
    expect(src).toContain("DOCUMENT_RESPONSE_HEADERS");
  });
});

describe("the download token is scoped to one tender", () => {
  it("never sets a cookie that spans the whole public surface", () => {
    /*
     * `path: "/tender"` with a year's life is one token for every tender on the platform, and
     * `downloadersFor` hands it to each tender's *buyer* — so a buyer running five tenders would see
     * that one anonymous party took all five packs, and two buyers comparing lists could follow a
     * bidder between organisations. That is a stronger linkage than deriving the token from an
     * address, which `packDownload.ts` rejects at length. The path therefore names the tender, and
     * `tokenCookiePath` is the only thing that builds it.
     */
    const src = code(ROUTE);
    expect(src).not.toMatch(/path:\s*"\/tender"/);
    expect(src).not.toMatch(/path:\s*`\/tender`/);
    expect(src).toContain("const path = tokenCookiePath(requestId);");
    expect(src).toMatch(/jar\.set\(PACK_TOKEN_COOKIE, minted, \{\s*path,/);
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
