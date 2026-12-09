import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Structural tripwires over the three files that serve a tender's notice and its pack: the public
 * page, the download route, and the header-and-token library behind the route.
 *
 * There is no jsdom and no React Testing Library in this suite, so a server component cannot be
 * rendered here and a route handler cannot be invoked against a real database. What *can* be held is
 * the property that none of these files restates a rule belonging to the database — and that is
 * exactly the property a reviewer cannot check by reading a diff six months from now.
 *
 * WHAT 0031 CHANGED, because this file was written against the surface before it. The documents and
 * the clarification register moved behind registration: the page serves the notice — the tender's
 * facts, its published versions, its addenda — and a panel saying what registering buys, and the
 * download route requires a session and reads through the organisation-scoped `packDocumentBytes`.
 * The anonymous download token is gone from the route and the rules about it are gone with it; the
 * library that mints it is deliberately still there, uncalled, and this file no longer asserts that
 * the route calls it.
 *
 * WHY A TEST OVER SOURCE TEXT AT ALL. `packages/db/test/publicPack.test.ts` proves the gate by
 * mutating it: it re-creates `pack_documents_public_pack` and watches documents reach a reader with
 * no session. That run is only honest while the policy is the **one** layer. If the public page
 * grows a publication filter, or the download route grows a participation check of its own, the
 * mutation stops being observable and the proof silently becomes a proof of the second layer.
 * Nothing in either package would report it. The coupling is real and it is invisible, so it gets a
 * test.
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
    expect(read(PAGE)).toContain("invite_only");
    expect(code(PAGE)).not.toContain("invite_only");
    expect(read(ROUTE)).toContain("invite_only");
    expect(code(ROUTE)).not.toContain("invite_only");
    // And the right files are being read at all.
    expect(code(PAGE)).toContain("publicTender");
    expect(code(ROUTE)).toContain("packDocumentBytes");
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
   * The notice states the price of the documents before a supplier pays it, and the two sentences it
   * replaced are forbidden.
   *
   * THE GAP THIS CLOSES, which is the same gap in its third form. The page's paragraph about what a
   * download records has been wrong twice — once when it promised a signed-in rival anonymity it did
   * not have, and again the moment 0031 put the documents behind registration while the paragraph
   * still said "You do not need an account to read this" of the *pack*. Behaviour has tripwires; the
   * sentence that tells a supplier what is about to happen to them had none, so it is the part that
   * silently goes false.
   *
   * THE NEGATIVES ARE THE LOAD-BEARING HALF. Both forbidden strings were true of the system as built
   * and are false now: no account reads the documents, and nothing is recorded against an opaque
   * token any more because no tokenless caller is served at all. A page that still said either would
   * be inviting a supplier to act on a promise this system no longer keeps.
   *
   * THE POSITIVES ARE THE THREE FACTS A SUPPLIER IS DECIDING ON: that the notice is free, that the
   * documents need a registered company, and — the one a page would omit first — that registering
   * puts their company's name where the buyer can see it. The design calls that a ceiling rather than
   * an accident ("Anonymity has a ceiling. It is set at the notice"), and a ceiling a supplier only
   * discovers after crossing it is not one.
   *
   * Over `code(PAGE)` and not the raw file, like everything else here: the notice is rendered text,
   * so stripping comments is what stops this passing on a comment that merely discusses it.
   */
  it("tells a supplier what registering costs before it asks them to register", () => {
    const src = code(PAGE);
    // The two promises the old surface made and this one cannot keep.
    expect(src).not.toContain("nothing else about you");
    expect(src).not.toContain("opaque random token");
    // What is free, what is not, and what registering discloses.
    expect(src).toMatch(/do not need an account to read this notice/);
    expect(src).toMatch(/documents need a registered company/);
    expect(src).toMatch(/name goes on this\s+tender's participant list, which the buyer can see/);
    // And the addenda are explained as the reason the notice is worth reading first, which is the
    // whole argument for 0031's asymmetry.
    expect(src).toMatch(/Read the addenda first/);
  });

  /**
   * The documents and the register are not on this page, held as the absence of the code that would
   * put them there.
   *
   * WHY AN ABSENCE AND NOT A POLICY TEST. The policies are proved in `packages/db`, by mutation. What
   * this file can hold is that the page does not *try*: a `publicPackDocuments` added back to
   * `@sealedrfq/db/publicPack` and called here would be a second route around 0031, in the one place
   * a reviewer reading a migration diff would not look. The import list is the narrowest place to say
   * it, because a page cannot render what it did not read.
   */
  it("reads only the notice, and nothing the gate withholds", () => {
    const src = code(PAGE);
    expect(src).toMatch(
      /import \{ publicAddenda, publicPackVersions, publicTender \} from "@sealedrfq\/db\/publicPack";/,
    );
    for (const gated of [
      /publicPackDocuments/,
      /publicClarifications/,
      /publicPackDocumentBytes/,
      /packDocumentBytes/,
      /clarificationsFor/,
      /effectivePackDocuments/,
    ]) {
      expect([String(gated), gated.test(src)]).toEqual([String(gated), false]);
    }
    // And no download link, which is also why `app/robots.ts` and this page's `nofollow` now defend
    // nothing: there is no url here whose fetch writes a row.
    expect(src).not.toContain("/download/");
    expect(src).not.toContain('rel="nofollow"');
  });

  /**
   * The addenda and the versions ARE on this page, rendered from whatever the accessor returned.
   *
   * The positive half of 0031, and the half a later reader is most likely to undo by "finishing the
   * job" — dropping `addenda_public_pack` to match `pack_documents_public_pack`, or quietly dropping
   * the panel. A supplier reading the notice must be able to see that the requirement moved before
   * they spend anything, registering included; hiding it would manufacture the staleness the manifest
   * root exists to detect.
   */
  it("renders every addendum and every version the accessors returned", () => {
    const src = code(PAGE);
    expect(src).toContain("addenda.map(");
    expect(src).toContain("versions.map(");
    // Rendered unconditionally per row: a `a.summary && <row/>` would hide the one field that says
    // what moved, with no `.filter(` for the check below to see.
    expect(src).toContain("{a.summary}");
    expect(src).not.toMatch(/a\.summary &&/);
    expect(src).not.toMatch(/v\.ordinal [!=]== /);
  });

  /**
   * THE REQUIREMENT ITSELF IS ON THE PAGE, AND IT COMES BEFORE THE PRICE OF READING THE REST.
   *
   * This is what turns a gated page into a notice. Every panel this page had before 0032 explained
   * the *gate* — what registering buys, what it records, where to go — and none of them said what
   * was being asked for. The access model puts the description in the public column with its own
   * reason: "A supplier must be able to tell whether a tender is for them before spending
   * anything." A page that asks a company to put its name on a buyer's participant list before it
   * can tell whether the work is in its line is asking for a decision nobody has the facts to make.
   *
   * ASSERTED AS AN ORDER, not merely as a presence. The description must precede both the
   * registration call to action and the version history, because the order is the argument: read
   * what is wanted, then decide whether to pay for the documents. A later edit that moves the panel
   * below the version roots would leave every string here present and the page incoherent, so
   * presence alone would not hold the property this test is for.
   *
   * Rendered unconditionally and never from a truthiness test: `description` is `NOT NULL` with
   * `CHECK (length(btrim(description)) BETWEEN 1 AND 4000)` since 0028, so there is no empty case to
   * branch on, and a `tender.description && …` would silently hide the one field this page exists to
   * carry if that constraint were ever relaxed.
   */
  it("renders the requirement itself, before the gate and before the version history", () => {
    const src = code(PAGE);
    const described = src.indexOf("{tender.description}");
    const register = src.indexOf('href="/app"');
    const versions = src.indexOf("versions.map(");
    expect([described, register, versions].every((i) => i > -1)).toBe(true);
    expect(described).toBeLessThan(register);
    expect(described).toBeLessThan(versions);
    // Unconditional, and not hidden behind a truthiness test the database makes unreachable.
    expect(src).not.toMatch(/tender\.description &&/);
    expect(src).not.toMatch(/tender\.description \?/);
  });

  /**
   * THE DESCRIPTION REACHES THE READER AS TEXT, AND THAT IS ASSERTED AS A *USAGE* RATHER THAN AS A
   * LIST OF FORBIDDEN SINKS. Read why, because the first version of this test was the list alone and
   * three plausible edits walked straight past it.
   *
   * The field is buyer-authored free text up to 4,000 characters, served to readers with no account,
   * with no sanitiser anywhere in this repository and no redaction path once published. React escapes
   * an interpolated string, so `{tender.description}` in a text node is safe exactly as written. The
   * question a test can usefully ask is therefore not "did somebody name a sink?" but "is this value
   * still in the one position where React's escaping applies?"
   *
   * WHAT THE SINK LIST MISSED, all three of which pass a four-identifier ban:
   *
   *   * ATTRIBUTE POSITION. `<a href={tender.description}>` names no sink — and still contains the
   *     literal `{tender.description}` that the order test above greps for, so both tests stayed
   *     green while React happily rendered a `javascript:` href.
   *   * A CHILD COMPONENT. `<Scope text={tender.description} />`, where `Scope` opts out in its own
   *     file. This test reads one file; the sink was never going to be in it.
   *   * A MARKDOWN RENDERER. `<ReactMarkdown rehypePlugins={[rehypeRaw]}>` — the exact "somebody
   *     wants Markdown in a buyer's scope" edit this test's own prose named as the realistic hazard —
   *     contains none of the four strings.
   *
   * THERE ARE THREE LAYERS, AND THIS IS EXACTLY WHAT EACH ONE HOLDS. An earlier version of this
   * paragraph said the first layer "closes the attribute route and the component-prop route
   * together". It does not, and the version that said so was worse than no comment at all, because a
   * guard that claims a route it does not cover is what stops the next person looking.
   *
   *   1. THE USAGE ASSERTIONS (this test) hold two things and no more: that there is exactly **one**
   *      occurrence of the literal `tender.description` in this file, and that it is not the
   *      right-hand side of an `=`. The count is what makes "the one position" a meaningful phrase —
   *      a `description: tender.description` in `generateMetadata`, which nothing else guards, lands
   *      here. What they do NOT hold is anything about a value that stops being spelled
   *      `tender.description`: `const { description } = tender`, `tender["description"]`,
   *      `const t = tender`, a `{...tender}` spread, or `tender={tender}` passed to a child all
   *      defeat every assertion in this test, and the first of those is ordinary tidying rather than
   *      an attack. These assertions key on an identifier, so they can only ever be as good as the
   *      identifier's spelling.
   *
   *   2. THE ATTRIBUTE-AXIS ASSERTION (the next test) is the one that holds the property, because it
   *      keys on nothing. No `href`, `src`, `action`, `formAction` or `dangerouslySetInnerHTML` on
   *      this page may take a `{…}` value at all, whatever is inside the braces. Aliasing,
   *      destructuring, a spread and an inline arrow function all fail it identically, since it never
   *      asks where the value came from. That is affordable here only because the notice page's one
   *      `href` is the literal `"/app"` — see that test's own note on what to do if a dynamic one is
   *      ever genuinely needed.
   *
   *   3. THE SINK LIST (below) names the identifiers somebody would reach for, Markdown components
   *      included, because that is the walk neither of the first two covers: both hold that the value
   *      is a text **child**, and a component that unescapes its children satisfies them both.
   *
   * WHAT REMAINS OPEN, stated rather than papered over. A child component in **another file** that
   * unescapes its children, reached through a name not on the list below, is not covered by any of
   * the three — layer 1 cannot see the prop once it is aliased, layer 2 is about attributes and not
   * about children, and layer 3 is a list of names. Nothing here renders anything either: there is no
   * jsdom and no React Testing Library in this suite, so `<img src=x onerror=…>` is never put through
   * a renderer and the escaping is inherited from React rather than observed. Closing both means a
   * renderer in this suite, which is a dependency decision for the whole suite rather than a line in
   * a test, and it is recorded in this task's report as such.
   *
   * AND THE GAP IS WIDER THAN `tender.description`, WHICH THIS PARAGRAPH USED TO IMPLY BY NAMING
   * ONLY IT. The usage assertions below key on the identifier `tender.description`, so they say
   * nothing at all about the other two buyer-authored world-readable free-text fields rendered on
   * this same page from the same provenance with the same absence of a sanitiser: **`a.summary`**,
   * each addendum's prose, and **`tender.title`**, which is also the `<h1>`, the `<title>` tag and
   * the text of `generateMetadata`'s description. For those two, layer 1 does not apply, layer 2
   * (the attribute-axis ban) covers them exactly as well as it covers the description because it
   * keys on nothing, and layer 3's sink list covers them for the named sinks. So the route that is
   * open for the description is open for them, and the route that is closed is closed for all
   * three — the asymmetry is in what the *identifier-keyed* assertions can see, not in the hazard.
   * No assertion is added here for them: an identifier-keyed assertion per field is more of the
   * layer the branch's own review found to be the wrong layer, and the right answer is the renderer
   * decision above.
   */
  it("uses the description exactly once, as a text node, and names no HTML sink", () => {
    // Stripper self-check, not a behaviour assertion: the page argues this rule in its own comments,
    // so `read` must find the identifier and `code` must not. See the note on `code` above.
    expect(read(PAGE)).toContain("dangerouslySetInnerHTML");

    const src = code(PAGE);
    // One use, so a reader has one place to look — and a second interpolation anywhere in the file,
    // `generateMetadata` included, has to be a deliberate change to this number.
    expect(src.match(/tender\.description/g)).toHaveLength(1);
    // Text-node position, for the one spelling this test can see. The alias forms are layer 2's.
    expect(src).not.toMatch(/=\s*\{?\s*tender\.description/);
    expect(src).toMatch(/(^|[^=])\{tender\.description\}/);

    for (const sink of [
      /dangerouslySetInnerHTML/,
      /innerHTML/,
      /<script/i,
      /new Function\(/,
      /rehype/i,
      /remark/i,
      /ReactMarkdown/,
    ]) {
      expect([String(sink), sink.test(src)]).toEqual([String(sink), false]);
    }
  });

  /**
   * NO DANGEROUS ATTRIBUTE ON THIS PAGE TAKES A DYNAMIC VALUE — and the whole point is that this
   * assertion keys on **nothing**. It does not mention `description`, `tender` or any identifier, so
   * there is no spelling to change and nothing to alias around.
   *
   * WHY THIS EXISTS, which is a hole in the test above rather than a hypothesis. Every assertion in
   * the previous test matches the literal string `tender.description`, so this passes all of them:
   *
   *     <a href={(({ description }) => description)(tender)}>x</a>
   *
   * No literal, so the count stays at one; nothing for the `=` check to see; the real text node still
   * satisfies the positive match. The file was green at 23/23 with that line in it. The exotic form is
   * not the worry — `const { description } = tender` at the top of the component is ordinary tidying
   * and reaches the same hole without anybody trying. An identifier-tracking test cannot be fixed by
   * tracking the identifier harder.
   *
   * SO THE PROPERTY IS ASSERTED ON ITS OWN AXIS: on this page, these five attributes are literals or
   * they are absent. `href` and `src` are the `javascript:` and `data:` surfaces; `action` and
   * `formAction` submit somewhere; `dangerouslySetInnerHTML` is the escape hatch itself, named here as
   * well as in the sink list because an attribute is where it would actually appear. A buyer-authored
   * value reaching any of them is the hazard, and so is a value from anywhere else — the url of a
   * tender's document, a redirect target read from a search param — which is why the rule is about the
   * attribute rather than about the field.
   *
   * THIS IS AFFORDABLE BECAUSE OF WHAT THE NOTICE PAGE IS. It is a read-only page with exactly one
   * link, to `/app`, and no form, no image and no iframe; `style` and `key` are the only attributes
   * here that take an expression at all, and neither is on the list. The asymmetry is deliberate: a
   * rule this strict belongs on an unauthenticated page that renders buyer-authored prose and almost
   * nothing else, and it would be the wrong rule on a page inside `/app`.
   *
   * IF A DYNAMIC `href` IS EVER GENUINELY NEEDED HERE — a link to a tender's addendum, say — do not
   * widen this test to let the attribute through. The value is what matters: hold it to a path this
   * file constructs from an id it validated, the way the download route builds its `Location` with
   * `encodeURIComponent`, and assert *that* instead. Replacing this assertion is a decision about
   * what the notice page may link to, which is worth making deliberately rather than by deleting a
   * line that went red.
   */
  it("gives no dangerous attribute a dynamic value", () => {
    const src = code(PAGE);
    for (const attr of ["href", "src", "action", "formAction", "dangerouslySetInnerHTML"]) {
      const dynamic = new RegExp(`\\b${attr}\\s*=\\s*\\{`);
      expect([attr, dynamic.test(src)]).toEqual([attr, false]);
    }
    /*
     * Not vacuous: the page really does carry an attribute of this family, and it is a literal.
     * Without this line the loop above would pass just as happily on a page that had been emptied,
     * or on a `code()` that had started returning "".
     */
    expect(src).toMatch(/href="\/app"/);
    expect(src).toMatch(/\{tender\.description\}/);
  });
});

describe("the download route's organisation comes from the session", () => {
  /*
   * The whole of the reason, here rather than only in the route's comment, because a comment is not
   * a test: anybody who can reach this url could otherwise pad a tender's downloader list with any
   * organisation's id. That list is the buyer's own view of who is pricing the work, and
   * `pack_downloads` has no UPDATE or DELETE path through this role — so a forged row is permanent
   * and nobody, the buyer included, can take it out.
   *
   * Since 0031 the session is also what *authorises* the read, so the same list is shorter than it
   * was: there is no `relatedToRequest` deciding what the row should say, because a caller who is not
   * a participant is not served any bytes to record. That function is still in `packages/db` and is
   * no longer called from here, which is a retirement rather than a loosening — the rule it asked for
   * is the rule `pack_documents_owner_or_invited` applies to the read.
   */
  it("produces an organisation id in one place, out of the verified session", () => {
    const src = code(ROUTE);
    expect(src).toContain("await sessionTenant()");
    // Every line that mentions the tenant or an organisation id, in order. A further one is a
    // failure whatever it says, which is the point: this is the list a reviewer has to look at
    // again.
    const lines = src
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("orgId") || l.includes("tenant"));
    expect(lines).toEqual([
      // Where the session comes from, which is the first line of the rule rather than a detail: a
      // `tenant` built out of anything but `@/lib/v2/tenant` is the finding this list exists for.
      'import { sessionTenant } from "@/lib/v2/tenant";',
      "const tenant = await resolveSession();",
      "if (tenant === null) return seeTheNotice(requestId);",
      "file = await packDocumentBytes(tenant.userId, tenant.orgId, documentId);",
      "await recordDownload({ requestId, packDocumentId: documentId, orgId: tenant.orgId });",
      // HEAD resolves the same session and reads with it, and logs nothing.
      "const tenant = await resolveSession();",
      "if (tenant === null) return seeTheNotice(requestId);",
      "file = await packDocumentBytes(tenant.userId, tenant.orgId, documentId);",
    ]);
  });

  /**
   * The read is performed as the session and the row names that same session's organisation, which
   * is what makes "the organisation recorded had a part in this tender" true by sequence rather than
   * by a second query.
   *
   * `packDocumentBytes` succeeds only when `pack_documents_owner_or_invited` admits the row — the
   * same two terms `relatedToRequest` used to ask — and `recordDownload`'s composite foreign key
   * then ties the row to the tender named in the url. So dropping either the session argument from
   * the read or `tenant.orgId` from the log breaks the chain, and this is the test that says so.
   */
  it("reads as the session and records that same organisation", () => {
    const src = code(ROUTE);
    expect(
      src.match(/packDocumentBytes\(tenant\.userId, tenant\.orgId, documentId\)/g) ?? [],
    ).toHaveLength(2);
    expect(src).toContain(
      "await recordDownload({ requestId, packDocumentId: documentId, orgId: tenant.orgId });",
    );
    // And the relation is not re-stated as a term of its own: the two predicates live in the
    // database, where the pack policy already asks them.
    for (const restated of [
      /request_invitations/,
      /owns_request/,
      /invited_to_request/,
      /relatedToRequest/,
    ]) {
      expect([String(restated), restated.test(src)]).toEqual([String(restated), false]);
    }
  });

  /**
   * A caller with no session is sent to the notice, and the two halves of that are both decisions.
   *
   * A 404 WOULD BE A LIE. The tender exists and `/tender/<request>` answers 200 for it to anybody, so
   * a child route claiming the thing does not exist would contradict its own parent and send a
   * supplier hunting for a broken link instead of a registration button. And a sign-in redirect from
   * `proxy.ts` would be worse still: it assumes the reader has an account and drops the tender they
   * were looking at, which is why `/tender/(.*)` stays in the public matcher although nothing here is
   * served without a session.
   *
   * THE LOCATION IS ENCODED AND NOT UUID-TESTED. The request segment is whatever was in the url, and
   * a `Location` built from it by concatenation is a header-injection surface — a CR or an LF either
   * splits the header or, under Node, raises and turns a redirect into a 500.
   */
  it("redirects a caller with no session to the tender's public notice", () => {
    const src = code(ROUTE);
    expect(src).toContain("function seeTheNotice(requestId: string): Response");
    expect(src).toMatch(/status: 303,/);
    expect(src).toContain("location: `/tender/${encodeURIComponent(requestId)}`");
    // Both handlers, before any read: a HEAD with no session must answer the same thing as a GET.
    expect(
      src.match(/if \(tenant === null\) return seeTheNotice\(requestId\);/g) ?? [],
    ).toHaveLength(2);
    // And it is never a 404 and never a sign-in redirect.
    expect(src).not.toMatch(/sign-in/);
    expect(src).not.toMatch(/notFound\(/);
    // The response must not be cached: this url answers a redirect to one caller and bytes to
    // another. `DOCUMENT_RESPONSE_HEADERS` carries `no-store`; `vary` says it again.
    expect(src).toMatch(/vary: "cookie"/);
  });

  it("degrades to no session when the session cannot be resolved", () => {
    /*
     * This is the only surface outside `/app` that calls Clerk `auth()` — through `sessionTenant` —
     * and `proxy.ts`'s keyless branch promises that a clone with no Clerk keys still serves
     * everything that needs no account. `auth()` raises when it cannot tell that `clerkMiddleware`
     * ran, so an unwrapped call would render the public notice and 500 on every download.
     *
     * Held as structure because there is no way to exercise it here: the keyless path needs the dev
     * server restarted without keys. What the test can hold is that the call is inside a `try` whose
     * `catch` returns `null` rather than rethrowing — which is the *no-session* branch, strictly the
     * less privileged of the two, and serves no bytes at all.
     */
    const src = code(ROUTE);
    const block = src.slice(src.indexOf("async function resolveSession()"));
    expect(block).toMatch(/try \{\s*return await sessionTenant\(\);\s*\} catch \(e\) \{/);
    expect(block).toContain("console.error(");
    expect(block).toMatch(/return null;/);
    expect(block.slice(block.indexOf("catch"))).not.toContain("throw");
  });

  it("never touches the incoming request object, in either handler", () => {
    /*
     * Held as "the request parameter is unused": each handler names it with a leading underscore and
     * that name occurs once, in the signature. Reading anything off it means renaming it, which
     * fails this test.
     *
     * Two handlers, because `HEAD` must not log and the alternative — one handler branching on
     * `request.method` — is the thing this test forbids. So the rule is stated over every `Request`
     * parameter in the file rather than over one name, and a third handler is covered the day it
     * lands.
     *
     * `cookies()` is gone from the reach list below as a *forbidden* call rather than a permitted
     * one: 0031 left no anonymous caller to mint a token for, so the route reads no request-scoped
     * value at all. The session arrives through `sessionTenant`, which resolves it out of Clerk
     * rather than out of anything this request said about itself.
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
      /\bcookies\(\)/,
      /\.json\(\)/,
      /formData\(\)/,
      /new URL\(/,
      /\.method/,
    ]) {
      expect([String(reach), reach.test(src)]).toEqual([String(reach), false]);
    }
  });
});

describe("the download route's load-bearing sequencing rules", () => {
  it("resolves the session, reads the document, logs the download, then serves the bytes", () => {
    /*
     * FOUR POSITIONS, ONE CHAIN — `session → read → log → bytes` — AND FOUR RULES HANGING OFF IT.
     * Every link is asserted here, by index, because the whole chain is one claim and a test that
     * held three of its four links would leave the fourth to be noticed by whoever reads the route
     * next.
     *
     *   1. ENTITLEMENT BEFORE ANY PERMANENT ROW. `recordDownload`'s INSERT policy has one term —
     *      the pack is published — while the read is admitted only by
     *      `pack_documents_owner_or_invited`. So a log-first route writes a permanent, unremovable
     *      row saying somebody took a document it then refused.
     *
     *   2. REFUSAL INDISTINGUISHABILITY. The log *refuses* an unpublished tender and *admits* a
     *      published one this organisation may not read, so a log-first route answers one status for
     *      a tender being prepared and another for a tender the caller is not a participant on —
     *      which is the distinction this whole surface exists to refuse.
     *
     *   3. THE (REQUEST, DOCUMENT) PAIRING. `packDocumentBytes` takes a document id alone, so
     *      `pack_downloads_document_same_request` on the log write is the only check that the
     *      document belongs to the tender named in the url. A route that served the bytes first
     *      would serve tender A's document under tender B's url and discover it afterwards.
     *
     *   4. THE PAIRING'S ANSWER QUALITY. That refusal has to land in `NOT_SERVABLE` to share the one
     *      404 — see the next test but one — and it can only be mapped at all if it happens before
     *      the response is built.
     *
     * `log < bytes` USED TO BE HELD ONLY BY ARITHMETIC, which is the review finding this line
     * closes. The next test slices between `await recordDownload(` and the byte response, so moving
     * the response above the log made that slice empty and its `toContain` assertions fail. It
     * worked, and nobody reading it would have recognised it as the tripwire for rules 3 and 4. It
     * is an index comparison now, like the other two.
     *
     * Asserted as an order rather than as adjacent lines, so a reformat or an extracted helper
     * between them does not break it.
     */
    const src = code(ROUTE);
    const session = src.indexOf("resolveSession()");
    const read = src.indexOf("packDocumentBytes(");
    const log = src.indexOf("recordDownload(");
    const bytes = src.indexOf("return new Response(new Uint8Array");
    expect([session, read, log, bytes].every((i) => i > -1)).toBe(true);
    expect(session).toBeLessThan(read);
    expect(read).toBeLessThan(log);
    expect(log).toBeLessThan(bytes);
  });

  it("refuses the bytes when the download could not be logged", () => {
    /*
     * THE REASON CHANGED SHAPE AND NOT SIDES. The log is no longer the addendum notification scope —
     * every downloader is a registered participant, reachable through its invitation row whether
     * this write lands or not. What decides it now is the asymmetry of the two failure modes rather
     * than their weight: refusing is reversible and visible (the notice still reads, a retry works,
     * an operator sees a 503), while serving-unlogged is irreversible and invisible, and a silent
     * permanent hole in an append-only evidentiary table is the worse failure in a system whose
     * claim is that decisions can be re-checked afterwards. So the `catch` must *return*, not fall
     * through to the response, and it must log the cause, because the arm fires only for reasons the
     * route does not model and an arm that discards the evidence of why it fired leaves an operator
     * with a 503 and nothing else.
     */
    const src = code(ROUTE);
    const from = src.indexOf("await recordDownload(");
    const block = src.slice(from, src.indexOf("return new Response(new Uint8Array"));
    expect(block).toContain("asRefusal(e, LOG_FAULT)");
    expect(block).toMatch(/if \(refusal\) return refusal;/);
    expect(block).toContain("throw e;");
    // And the fault arm says 503 and logs, in one place, for both this route's callers of it.
    expect(src).toMatch(/const LOG_FAULT: Arm = \{\s*sentence: NOT_RECORDED,\s*status: 503,/);
    expect(src).toContain("console.error(`pack download: ${arm.note}`, e);");
  });

  /**
   * ONE 404 FOR SIX REFUSALS, which is the disclosure rule of this route and the thing most likely
   * to be lost by a well-meaning edit.
   *
   * A document id that is not a uuid, a uuid matching nothing, a document this organisation may not
   * read, a document belonging to a *different* tender than the url names, a url naming a tender with
   * no published pack, and a request segment that is not a uuid must be one status with one sentence.
   * Four of the six come back from the read and two from the log, so the set lives in one place and
   * both arms consult it — and a reviewer can count it.
   *
   * THE CROSS-TENDER PAIRING IS IN THAT SET ON PURPOSE. The sessionless reader took both ids and
   * checked them in its own WHERE clause; `packDocumentBytes` takes a document id alone, so the pair
   * is checked by `pack_downloads_document_same_request` on the log write — which is why the log
   * happens before the bytes, and why its refusal is a 404 rather than a 503.
   */
  it("answers one sentence for every id it cannot serve", () => {
    const src = code(ROUTE);
    const set = src.slice(src.indexOf("const NOT_SERVABLE"), src.indexOf("type PackFileBytes"));
    for (const refusal of [
      "no such pack document",
      "no such pack document, or it is not yours to read",
      "no such pack document on that tender",
      "that tender has no published pack, so there is nothing to download",
      "that is not a request id",
      "that is not an organisation id",
    ]) {
      expect([refusal, set.includes(`"${refusal}"`)]).toEqual([refusal, true]);
    }
    // One sentence, one status, consulted in one place by both arms.
    expect(src.match(/NOT_SERVABLE\.has\(/g) ?? []).toHaveLength(1);
    expect(src.match(/refused\(404, NOT_FOUND\)/g) ?? []).toHaveLength(1);
    expect(src.match(/asRefusal\(/g) ?? []).toHaveLength(4);
  });

  /**
   * THE SIX SENTENCES ARE PRODUCED IN ANOTHER PACKAGE, SO THE COUPLING IS ASSERTED ACROSS THE
   * BOUNDARY AND NOT INSIDE THIS FILE.
   *
   * This is the review finding that closes a real hole rather than a hypothetical one. `NOT_SERVABLE`
   * matches `PackError` messages **by value**, because `PackError` carries no code — and the previous
   * version of the test above reads *the route's own source*, so it only ever checked that the route
   * agreed with itself. Reword `asDownloadError`'s `23503` arm in
   * `packages/db/src/packAccess.ts` and the cross-tender pairing stops being the shared 404 and
   * becomes a **503**, which makes "this document belongs to another tender" distinguishable from
   * every other unservable id — the one distinction this route's docstring says must not exist — with
   * both suites green.
   *
   * So the set is read out of the route and every member is required to be a sentence one of the two
   * modules the route calls actually throws. A reword on either side fails here. The producing side
   * is pinned too: `packages/db/test/packAccess.test.ts` asserts the cross-tender sentence on the
   * real throw, so a reword fails in `packages/db` first and here second.
   *
   * WHAT THIS CANNOT CATCH, said rather than left to be discovered: a *new* refusal added to
   * `packAccess.ts` or `packs.ts` that ought to join the set and does not. That is a judgement about
   * a sentence nobody has written yet, and no test over two files can make it.
   */
  it("matches six sentences the data layer actually throws, and no invented ones", () => {
    const produced = new Set<string>();
    for (const module of ["packs.ts", "packAccess.ts"]) {
      const src = readFileSync(join(process.cwd(), "../../packages/db/src", module), "utf8");
      for (const m of src.matchAll(/new PackError\(\s*"((?:[^"\\]|\\.)*)"/g)) {
        produced.add(m[1]);
      }
    }
    // Sanity: the extraction works at all. A regex that stopped matching would make every assertion
    // below vacuous, which is the failure mode of a test that greps another package.
    expect(produced.size).toBeGreaterThan(20);

    // The route's set, read out of the route rather than re-typed here — the whole point is to
    // compare *its* values against the producers.
    const src = code(ROUTE);
    const block = src.slice(src.indexOf("const NOT_SERVABLE"), src.indexOf("type PackFileBytes"));
    const set = [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);

    // Every member is a sentence that is really thrown. A reword on either side lands here, and so
    // does a literal invented in the route and produced by nobody.
    expect(set.filter((sentence) => !produced.has(sentence))).toEqual([]);

    /*
     * And exactly six, which is the other half of the review finding. Asserting presence alone is
     * additive-permissive: a seventh member would silently convert some other refusal into "no such
     * document". The two candidates are named below because they are the ones it would be tempting
     * to add, and both must stay 500s — a blob that is missing or does not match its hash is a fault
     * on this side, and answering "no such document" would hide it from the only person who could
     * notice. If a seventh ever belongs here, answer that question first and then change this number.
     */
    expect(set).toHaveLength(6);
    for (const fault of [
      "the stored file for that pack document could not be read",
      "the stored file did not match its content hash and was not returned",
    ]) {
      expect([fault, produced.has(fault), set.includes(fault)]).toEqual([fault, true, false]);
    }
  });

  it("logs the download in GET and not in HEAD", () => {
    /*
     * Next answers `HEAD` from `GET` when no `HEAD` is exported, so without the export a `HEAD`
     * probe would write a row asserting a download that transferred nothing — a false statement in
     * an evidentiary table with no UPDATE and no DELETE path through this role. 0031 changed who
     * sends that probe, from a crawler to a registered supplier's client, and not whether the row
     * would be false.
     */
    const src = code(ROUTE);
    expect(src).toMatch(/export async function GET\(/);
    expect(src).toMatch(/export async function HEAD\(/);
    const head = src.slice(src.indexOf("export async function HEAD("));
    expect(head).not.toContain("recordDownload");
    // Exactly one call site, and it is in GET.
    expect(src.match(/recordDownload\(/g) ?? []).toHaveLength(1);
  });

  it("builds its headers with the lib rather than by hand", () => {
    // M6 proved the wiring at one moment with a live transcript; nothing held it afterwards. Delete
    // the call and the header becomes whatever a later hand writes.
    const src = code(ROUTE);
    expect(src).toContain("contentDisposition(file.filename)");
    expect(src).toContain("servableMediaType(file.mediaType)");
    expect(src).toContain("DOCUMENT_RESPONSE_HEADERS");
  });
});

describe("the anonymous download token is retired, not loosened", () => {
  /**
   * The route mints no token, sets no cookie and reads none — because there is no caller left to
   * address with one. Every downloader is a registered organisation, so the row names the
   * organisation, and `pack_downloads_one_downloader` admits exactly one of the two.
   *
   * HELD AS AN ABSENCE IN THE ROUTE AND A PRESENCE IN THE LIBRARY, which is the shape of this task's
   * instruction rather than an accident. `mintAnonToken`, `reusableAnonToken` and `tokenCookiePath`
   * are correct, reviewed and now uncalled; deleting them is a separate decision from the behaviour
   * change and mixing the two would make both harder to review. So the library keeps them and this
   * test keeps the rule that the route does not use them — which is what would otherwise be noticed
   * only by whoever re-reads the route next.
   */
  it("is not minted, stored or read by the download route", () => {
    const src = code(ROUTE);
    for (const token of [
      /mintAnonToken/,
      /reusableAnonToken/,
      /tokenCookiePath/,
      /PACK_TOKEN_COOKIE/,
      /PACK_TOKEN_MAX_AGE/,
      /anonToken/,
      /tokenPresented/,
      /jar\.set/,
      /path: ?"\/tender"/,
    ]) {
      expect([String(token), token.test(src)]).toEqual([String(token), false]);
    }
  });

  /**
   * And the library it came from is still opaque, which is the rule to keep while the code is kept.
   *
   * Every way the next person would make the token "more useful". A token derived from an address
   * turns the buyer's notification list into a record of where each anonymous supplier sat, and
   * hashing does not fix it: the whole IPv4 space is enumerable in seconds, so a hash of an address
   * *is* the address. A user agent is a weak fingerprint alone and a strong one joined to anything
   * else. The rows already written under these tokens are real downloads by real suppliers, so the
   * rule outlives the caller.
   */
  it("is still minted from randomBytes and derived from nothing", () => {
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

describe("the page and the route agree on where a reader is sent", () => {
  /**
   * The page used to link each document at the route that serves it, and the route now redirects a
   * reader with no session back at the page. The agreement moved rather than lapsing: there is still
   * one url shape asserted in both files, and it is still asserted here because nothing in this suite
   * renders either one.
   *
   * `/tender/<request>` is the notice. If the page ever moves, this test fails and names the place
   * the route sends people — which would otherwise be a redirect loop or a 404 that only shows up to
   * a supplier with no account, the one reader nobody is testing by hand.
   */
  it("sends a reader with no session to the page that serves the notice", () => {
    expect(code(ROUTE)).toContain("location: `/tender/${encodeURIComponent(requestId)}`");
    // And the page it names is this one: a dynamic segment called `request` under `/tender`.
    expect(PAGE).toBe("app/tender/[request]/page.tsx");
    expect(code(PAGE)).toContain("params: Promise<{ request: string }>");
  });

  /**
   * And the one link the page does make is to the application, because that is where registering
   * happens. A notice that gates the documents and does not say where to go is a worse page than one
   * that served them.
   */
  it("points a supplier at the application to register", () => {
    expect(code(PAGE)).toMatch(/href="\/app"/);
  });
});

/**
 * The steps a supplier takes before a gated tender will take their bid.
 *
 * WHAT WENT WRONG, AND IT WAS NOT A BUG IN ANYTHING. Every contract behaved correctly, every test
 * passed, and the public notice of a Concordium-gated tender still told a supplier only that they
 * would be refused. The word `qualify` appeared nowhere on it. The sole mention of the gate was a
 * sentence the buyer had typed into their own scope text — "the contract refuses a commit from an
 * address holding no current qualification" — which states the outcome of a process the page never
 * described, to the one reader who needs to follow it. A demo script asking a presenter to "click
 * through to /qualify" from this page could not be performed, because there was nothing to click.
 *
 * SO WHAT THESE HOLD IS THE INSTRUCTIONS, NOT THE RESULT. A page may say what a contract refuses;
 * it may not say only that. The four steps, their order, and the link that makes the third of them
 * actionable are each asserted, because every one of them is a sentence that can be tightened away
 * in a copy edit without anything else on the site noticing.
 */
describe("a gated notice carries the steps, not only the refusal", () => {
  const GATE = "lib/v2/bidGate.ts";

  it("links to the page where a supplier actually qualifies", () => {
    // The whole defect in one assertion: this link did not exist, so the instruction could not be
    // followed from the page that imposed the requirement.
    expect(code(PAGE)).toMatch(/href="\/qualify"/);
  });

  it("names the refusal the contract raises, so the consequence is checkable", () => {
    expect(code(PAGE)).toContain("NotQualified");
  });

  it("carries all four steps", () => {
    const src = code(PAGE);
    // Collapsed, because this file is formatted to a column width and a wrap lands wherever the
    // sentence reaches it. What is asserted is the instruction, never the line break.
    const flat = src.replace(/\s+/g, " ");
    // 1 · the company, not the person, because the seat is recorded against the organisation.
    expect(flat).toMatch(/bidding company as your active organisation/i);
    // 2 · the wallet, registered before anything is proved from it.
    expect(flat).toMatch(/Register the wallet you will bid from/i);
    // 3 · the proof itself, and what it does not disclose.
    expect(flat).toMatch(/Prove on Concordium/i);
    expect(flat).toMatch(/not your name, not your date of birth/i);
    // 4 · the bid, and the clock that can still take the tender away afterwards.
    expect(flat).toMatch(/Commit your sealed bid/i);
    expect(flat).toMatch(/24\s*hours/i);
  });

  it("says the wallet is registered before the proof, which is the irreversible order", () => {
    /*
     * The one step whose order cannot be recovered from. A qualification binds to the address it
     * was proved with and nobody can move it, and the nullifier spends the company's only seat on
     * that tender — so a proof made from an unregistered or mistyped wallet is not a retry, it is
     * the end of that company's participation. A copy edit that reorders these for flow would
     * cost a supplier the tender, so the sequence is pinned rather than left to the numbering.
     */
    const flat = code(PAGE).replace(/\s+/g, " ");
    expect(flat).toMatch(/before the next step, not after/i);
    expect(flat.indexOf("Register the wallet you will bid from")).toBeLessThan(
      flat.indexOf("Prove on Concordium"),
    );
    expect(flat).toMatch(/one seat per company/i);
  });

  it("reads the gate off the registry and never off the buyer's prose", () => {
    /*
     * The scope text that mentioned Concordium is something a buyer typed, and a page keyed to it
     * would be wrong in both directions: a buyer who armed the gate without describing it would
     * get a notice promising open bidding, and one who described a gate they never armed would
     * turn suppliers away for nothing. The panel is only ever as true as the contract.
     */
    const gate = code(GATE);
    /*
     * The right flag, named. Both exist on this deployment: `requiresQualification` is V1's field
     * on the RFQ struct and is false on every live tender, and `requiresConcordium[rfqId]` is the
     * V2 mapping the qualifier enforces. The first version of this module read the struct field,
     * so the panel stayed hidden on a tender that was gated — and a wrong answer here renders as
     * nothing at all, which is indistinguishable from a correct one. Hence a test that names the
     * mapping rather than merely checking that something is read from a contract.
     */
    expect(gate).toContain("requiresConcordium");
    expect(gate).not.toContain("requiresQualification");
    // The same read the bid form makes, from the same ABI, so the notice and the form cannot
    // disagree about whether a bid will be accepted.
    expect(gate).toContain("CONCORDIUM_GATE_ABI");
    // And the page decides on that read, not on the description it also renders.
    const src = code(PAGE);
    expect(src).toMatch(/gate\?\.gated/);
    expect(src).not.toMatch(/description.*Concordium/);
  });

  it("shows nothing rather than claiming an open tender when the gate cannot be read", () => {
    /*
     * `null` is "we could not tell" and must not collapse into `false`. A tender not yet on chain,
     * one on another network, an RPC that would not answer: between understating and stating
     * something untrue this takes the first, which is also what the page did before the panel
     * existed. `gate?.gated` is that choice in the JSX — an optional chain, never a default.
     */
    expect(code(GATE)).toMatch(/Promise<BidGate \| null>/);
    expect(code(GATE)).toMatch(/return null/);
    expect(code(PAGE)).not.toMatch(/gate\?\.gated\s*\?\?/);
  });

  it("does not need the agent, so an agent that is down cannot hide the steps", () => {
    // The buyer's record reads getRFQ too and then calls the agent. Folding this into it would
    // have made a track record — an extra — a precondition for instructions a supplier needs in
    // order to bid at all.
    expect(code(GATE)).not.toContain("lib/agent");
    expect(code(GATE)).not.toContain("agent.");
  });

  it("sends a reader to the page that states the limits of the proof", () => {
    expect(code(PAGE)).toMatch(/href="\/docs\/proving-who-may-bid"/);
  });
});
