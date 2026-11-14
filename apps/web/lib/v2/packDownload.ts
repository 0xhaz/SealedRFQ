import { randomBytes } from "node:crypto";

/**
 * The decisions the pack download route makes about *headers, cookies and tokens*, held here so
 * each one can be tested on its own.
 *
 * None of them is an entitlement decision. Entitlement for a pack document lives in
 * `pack_documents_owner_or_invited` (0021), and `packages/db/src/publicPack.ts` states at length why
 * it is not restated anywhere else — a second copy of the rule would make the test that proves the
 * rule pass with the rule deleted from the database. So nothing in this file asks whether a pack is
 * published, whether a tender is invite-only, whether an organisation is a participant, or whether
 * an answer was disclosed. It asks what is safe to put in a response once the policy has already
 * said yes.
 *
 * THREE OF THESE EXPORTS HAVE NO CALLER, AND ONE THING 0031 SAYS ABOUT THAT IS WRONG. Read both
 * halves before deleting anything on the strength of that migration's §4.
 *
 * TRUE: `tokenCookiePath`, `mintAnonToken`, `reusableAnonToken`, `PACK_TOKEN_COOKIE` and
 * `PACK_TOKEN_MAX_AGE` lost their only caller when 0031 put the documents behind registration. The
 * route serves no anonymous visitor, so there is no addressee to mint a token for and no cookie to
 * scope. They are kept deliberately: removing them is a separate decision from the behaviour change,
 * and the `pack_downloads` rows already written against tokens are real downloads by real suppliers.
 * `apps/web/test/publicTenderSurface.test.ts` holds that the route does not call them, so the
 * retirement is a tested fact rather than a comment.
 *
 * **FALSE: the `HEAD` handler in the download route did not lose its caller, and 0031 §4 says it
 * did.** Its exact words are "the `HEAD` handler that answers headers and logs nothing". That
 * handler exists because Next answers `HEAD` from `GET` when no `HEAD` is exported, and `GET` still
 * calls `recordDownload` — so deleting the export makes every `HEAD` probe write a permanent,
 * unwithdrawable row claiming a download that transferred nothing, in a table with no UPDATE and no
 * DELETE path through the application role. 0031 is append-only and cannot be corrected in place, so
 * the correction lives here and in the route's own docstring, and the route's test
 * "logs the download in GET and not in HEAD" is what fails if the list is worked anyway. What 0031
 * changed about `HEAD` is who sends the probe — a registered supplier's client rather than a crawler
 * — and not whether the row it would write is false.
 */

/**
 * The cookie the anonymous download token lives in.
 *
 * Named on the application's own prefix rather than `__Host-` so that a `pnpm dev` over plain HTTP
 * keeps working: `__Host-` requires `Secure`, and a `Secure` cookie is dropped by the browser on
 * `http://localhost` in some configurations. The token is not a credential — it authorises nothing
 * and reveals nothing if read — so the prefix buys very little here and would cost the local flow.
 */
export const PACK_TOKEN_COOKIE = "sealedrfq_pack_token";

/**
 * A year. The token's only job is to still be the same token when this visitor comes back for a
 * second document or after an addendum, so that the buyer's notification list holds one addressee
 * and not one per fetch. A session cookie would make every browser restart a new supplier.
 */
export const PACK_TOKEN_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * A uuid, so that a `Path` attribute is never assembled out of whatever was in the url.
 *
 * Duplicated from `publicPack.ts` for the reason that module gives for duplicating it from
 * `packs.ts`: the pattern is one line and the alternative is widening another package's surface for
 * a constant. It matters here for a different reason than there, though — there it stops a cast
 * error inside a transaction, here it stops a `;` or a newline from a url segment becoming a second
 * cookie attribute.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The cookie `Path` for one tender's download token, or null if the id is not one.
 *
 * **ONE TENDER, NOT THE WHOLE SURFACE**, and that is the point of the function rather than an
 * implementation detail. What `pack_downloads` needs is "one visitor is one addressee *per
 * tender*", because the list it feeds is one tender's addendum notification scope. A cookie at
 * `/tender` with a year's life would hand the *same* token to every buyer on the platform through
 * `downloadersFor`: a buyer running five tenders would see that one anonymous party took all five
 * packs, and two buyers comparing their lists could follow a single bidder between organisations.
 * That is a stronger linkage than deriving the token from an address, which `ANON_TOKEN` below
 * rejects at length for exactly this reason. Nothing in this system needs cross-tender identity, so
 * nothing is given it.
 *
 * Null rather than a fallback to `/tender`. A fallback would be the broader cookie arriving by
 * accident on the one path where the id was malformed, which is the failure this function exists to
 * prevent; and a caller that cannot name the tender has no addressee to keep, so minting a token it
 * cannot scope buys nothing. The download still serves and is still logged — only the *reuse* is
 * lost, and the visitor gets a fresh token next time.
 *
 * NO CALLER AS OF 0031, which put the documents behind registration: the download route serves no
 * anonymous visitor, so there is no token to scope and no cookie to set. This function, `mintAnonToken`
 * and `reusableAnonToken` are kept deliberately rather than deleted — removing them is a separate
 * decision from the behaviour change, and the rows already written against tokens are real downloads
 * by real suppliers. `apps/web/test/publicTenderSurface.test.ts` holds the rule that the route does
 * not call them, so the retirement is a tested fact rather than a comment.
 *
 * It had one caller, and reached it only after a sessionless read had accepted the id as a uuid, so
 * the null branch was unreachable from there. It is here because "the caller already checked" is not
 * a property of this function.
 */
export function tokenCookiePath(requestId: string): string | null {
  return UUID.test(requestId) ? `/tender/${requestId}` : null;
}

/**
 * `pack_downloads.anon_token`'s own CHECK, character for character, and `packAccess.ts` holds the
 * same pattern. Three copies of a format is not three copies of a rule: the column decides what may
 * be stored, and this one decides whether a cookie that arrived from the network may be *reused* —
 * a value we did not mint, which is the only reason to validate it at all.
 *
 * WHAT THIS TOKEN MUST NEVER BE, written here because the next person to touch the download route
 * is the one who will be tempted to make it "more useful":
 *
 *   not an IP address, not a user agent, not a session id, not an email, not a request id, and
 *   **not a hash of any of those**.
 *
 * The buyer reads this value — it is the addressee list `downloadersFor` returns. A token derived
 * from an address turns the download log into a record of where each anonymous supplier sat, and
 * hashing does not fix it: the whole IPv4 space is enumerable in seconds, so a hash of an address
 * *is* the address. The same goes for a user agent, which is a weak fingerprint on its own and a
 * strong one joined to anything else.
 *
 * It is a random value this process mints and hands back in a cookie, and the only property it
 * needs is that the same visitor presents the same one twice. `mintAnonToken` is the only way a
 * token is created in this codebase, and the pattern below cannot tell a random token from a hash —
 * which is why this paragraph exists rather than a check.
 */
const ANON_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * A fresh opaque token. 24 random bytes, base64url, so 32 characters of exactly the alphabet the
 * column admits and 192 bits of entropy — far past anything a collision argument needs, and chosen
 * for that rather than for a length.
 *
 * `randomBytes` and not `Math.random`: two visitors colliding would merge two suppliers into one
 * addressee in the buyer's notification list, and a predictable token would let anybody append
 * downloads to somebody else's addressee instead of their own.
 */
export function mintAnonToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * The token to reuse from a cookie, or null if there is nothing usable there.
 *
 * A cookie is attacker-controlled, so a value that does not match the column's pattern is discarded
 * and replaced rather than passed on: letting it through would turn a `23514` from the database into
 * the visitor's answer, and the refusal would arrive after the entitlement check and before the
 * bytes — a download the buyer never sees and a stranger cannot explain.
 *
 * It is *not* rejected for looking non-random, because it cannot be: see `ANON_TOKEN` above. A
 * visitor who hand-sets a well-formed cookie is choosing their own addressee name, which costs
 * nobody anything — they can already take the documents under a fresh one on every request.
 */
export function reusableAnonToken(value: string | undefined | null): string | null {
  return typeof value === "string" && ANON_TOKEN.test(value) ? value : null;
}

/**
 * A media type that is safe to put in a `Content-Type` header, or `application/octet-stream`.
 *
 * `addPackDocument` derives `media_type` from a twelve-entry allow-list keyed on the filename's
 * extension and never from what the uploader's browser claimed, so every value in the table today
 * is one of twelve literals. This guard is here because that is a property of one function and not
 * of the column: `pack_documents.media_type`'s only CHECK is `length BETWEEN 1 AND 128`, so a later
 * writer — a migration, a fixture, an import — could put a parameterised type, a newline or
 * anything else in there, and this route serves it to a browser verbatim.
 *
 * Deliberately no parameters: a bare `type/subtype` and nothing after it. `charset=` on a buyer's
 * file is a claim nobody checked, and the characters a parameter needs (`;`, `"`, space) are the
 * characters that make a header mean something else.
 */
const MEDIA_TYPE = /^[A-Za-z0-9][\w!#$&^.+-]{0,62}\/[A-Za-z0-9][\w!#$&^.+-]{0,62}$/;

export function servableMediaType(stored: string): string {
  return MEDIA_TYPE.test(stored) ? stored : "application/octet-stream";
}

/**
 * The `Content-Disposition` for one pack document: **always an attachment**, and a filename that
 * cannot escape the header.
 *
 * ALWAYS AN ATTACHMENT, which is the security decision in this file. A pack document is a file one
 * organisation uploaded and a stranger downloads, served from the same origin as the signed-in
 * application. `inline` asks the browser to *render* it there. Today nothing in `MEDIA_TYPES` is
 * `text/html` or `image/svg+xml`, so there is no stored type a browser would run as a document —
 * but that is again one function's allow-list standing in for a guarantee, and `attachment` makes
 * the question moot for every type, present and future. The cost is that a PDF downloads instead of
 * opening in the tab, which is a worse afternoon for a bidder and the right trade for a file nobody
 * on this side has read.
 *
 * THE FILENAME IS UNTRUSTED. `pack_documents_filename_plain` refuses a path separator and the two
 * dot names, and `assertPlainFilename` says the same thing in TypeScript — and that is all either
 * of them refuses. A quotation mark, a semicolon, a CR or an LF are all legal in that column, and
 * `attachment; filename="<name>"` built by concatenation would let a crafted name close the quote
 * and add parameters, or close the *header* and add another one. Node refuses to send a header
 * value containing CR or LF, so the second form would be a 500 on a file a buyer really did
 * publish rather than a smuggled header — a denial of service instead of a response split, which is
 * better and still a bug.
 *
 * So the name travels twice, per RFC 6266:
 *
 *   `filename=` carries an ASCII-only rewrite with everything outside printable ASCII, and both
 *   quoting characters, replaced by `_`. This is the value old clients read, and it is lossy on
 *   purpose.
 *
 *   `filename*=UTF-8''…` carries the real name percent-encoded, which every current browser
 *   prefers. `encodeURIComponent` leaves `!'()*~` alone and four of those are not `attr-char` in
 *   RFC 8187, so they are encoded here as well.
 *
 * An empty or all-whitespace ASCII rewrite becomes `download`, because `filename=""` is a parameter
 * some clients honour by saving a file with no name at all.
 */
export function contentDisposition(filename: string): string {
  const ascii = filename
    // Printable ASCII only. This also removes CR and LF, which is what keeps the header a header.
    .replace(/[^\u0020-\u007e]/g, "_")
    // The two characters that end a quoted-string early.
    .replace(/["\\]/g, "_")
    .trim();
  const fallback = ascii === "" ? "download" : ascii;
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * The headers every served pack document carries besides its type, length and disposition.
 *
 * `nosniff` so a browser cannot decide for itself that an `application/octet-stream` is really
 * HTML; `sandbox` and a `default-src 'none'` policy so that a document which somehow is rendered
 * has no origin, no script and no network; `no-referrer` so the tender's url does not travel to
 * whatever a document links to; `same-origin` so another site cannot embed the bytes.
 *
 * `no-store` because this response is one visitor's: a shared cache holding it would serve the same
 * bytes to the next visitor *without this route running*, and a download that does not run this
 * route is a download the buyer never records and an addendum never reaches.
 *
 * `noindex, nofollow` because a fetch of this url **writes a row**, and that makes an automated
 * fetch a different thing here than almost anywhere else: `pack_downloads` has no UPDATE and no
 * DELETE path through the application role, so a crawler's download is a permanent, unwithdrawable
 * statement that an anonymous supplier took this pack — and crawlers keep no cookies, so it is a
 * *new* phantom supplier on every pass, in the table the buyer uses to decide who an addendum must
 * reach.
 *
 * Note what this header does and does not do, because the difference is the whole reason there are
 * three controls and not one. `X-Robots-Tag` is read *after* the fetch, so by the time a crawler
 * obeys it the row is already written. It keeps the url out of an index, which stops the *next*
 * crawler and every search result that would have sent more of them. What actually prevents the
 * first fetch is upstream: `rel="nofollow"` on the page's anchors plus the page's own
 * `noindex, nofollow`, so a compliant crawler never discovers the url, and `app/robots.ts`, which
 * disallows the path outright for a crawler that found it some other way. Three independent controls
 * because they fail in three different ways, and only the last one is a refusal.
 */
export const DOCUMENT_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "cache-control": "private, no-store",
  "x-robots-tag": "noindex, nofollow",
};
