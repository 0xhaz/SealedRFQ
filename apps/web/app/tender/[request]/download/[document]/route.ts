import {
  DOCUMENT_RESPONSE_HEADERS,
  contentDisposition,
  servableMediaType,
} from "@/lib/v2/packDownload";
import { sessionTenant } from "@/lib/v2/tenant";
import { recordDownload } from "@sealedrfq/db/packAccess";
import { PackError, packDocumentBytes } from "@sealedrfq/db/packs";

/**
 * One document of one tender's pack, served to a company participating in that tender — and
 * recorded before it is served.
 *
 * THIS ROUTE STOPPED BEING ANONYMOUS IN 0031, which is the one thing to know before reading the rest.
 * It was the only route in the application that handed bytes to a caller with no account, under a
 * spec paragraph that has since been superseded: the supplier participation design decides that "the
 * documents themselves, and the clarification register, require a registered company", and that "the
 * anonymous-download model that is currently built" is what that supersedes. So the pack moved behind
 * registration, 0031 dropped `pack_documents_public_pack`, and this route reads through the
 * organisation-scoped `packDocumentBytes` like every other reader of that table.
 *
 * NO SESSION IS A REDIRECT TO THE NOTICE AND NOT A 404, and that is a deliberate difference from
 * every other refusal here. A 404 would be a lie: the tender exists, its notice is still served at
 * `/tender/<request>` to anybody, and the reader is simply not a participant yet. It would also make
 * this route disagree with the page it belongs to — the page answers 200 for the same tender — and a
 * surface where the parent is public and the child says "no such thing" sends a supplier looking for
 * a broken link instead of a registration button. So a caller with no session is sent to the one
 * page that can tell them what to do.
 *
 * ENTITLEMENT IS NOT DECIDED HERE, and that is load-bearing rather than lazy. `pack_documents_owner_or_invited`
 * (0021) is the only place that asks whether this organisation may read this document — it is
 * `org_id = app.active_org() OR app.invited_to_request(request_id)`, and `registerInterest` is what
 * writes the row the second term tests. `packages/db/src/publicPack.ts` sets out why a second copy of
 * such a rule is worse than none: it would make the test that proves the rule pass with the rule
 * **deleted from the database**. `packages/db/test/publicPack.test.ts` re-creates the dropped public
 * policy and watches documents reach a sessionless reader; that run is only honest while the policy
 * is the one layer. So there is no `invite_only` check, no publication check and no participation
 * check below — the session is resolved, and the policy decides what it may read.
 *
 * WHAT A CALLER CAN TELL APART, which is nothing it should not: a document id that is not a uuid, a
 * well-formed uuid that matches nothing, a document of a tender this organisation is not a
 * participant on, and a document belonging to a *different* tender than the one in the url are **one**
 * 404 with one sentence. The first three are `packDocumentBytes`'s two refusals and the fourth is the
 * download log's composite foreign key — see the sequencing note in `GET`. A storage fault is a
 * different status on purpose, because by then the policy has already admitted the row and there is
 * nothing left to leak.
 *
 * TWO METHODS, AND ONLY ONE OF THEM WRITES — unchanged by 0031 and still necessary. `GET` serves the
 * bytes and logs the download. `HEAD` answers the same headers for the same row and logs
 * **nothing**, which is also why it is the one method that cannot enforce the (request, document)
 * pairing: that rule lives on the log write. The `HEAD` docstring sets out what follows and why the
 * claim about parity was corrected rather than the behaviour. `HEAD` logs nothing because a `HEAD`
 * transfers no bytes and a `pack_downloads` row asserting a download that did not happen is a false
 * statement in an evidentiary table with no UPDATE and no DELETE path through this role, so the
 * statement is permanent and nobody can withdraw it. Next answers `HEAD` from `GET` when no `HEAD` is
 * exported, so the export below is not a nicety: without it, every `HEAD` probe pads the record of
 * what each bidder was shown. The probe is now a registered supplier's client rather than a crawler,
 * which changes who writes the false row and not whether it is false.
 *
 * **DO NOT DELETE THE `HEAD` EXPORT, AND MIGRATION 0031 IS WRONG ABOUT IT.** Its §4 lists "the
 * `HEAD` handler that answers headers and logs nothing" among the code that lost its caller when the
 * documents moved behind registration. That sentence is false, and the file it is in is append-only
 * so it cannot be corrected there. The handler lost nothing: `GET` still calls `recordDownload`, so
 * a `HEAD` answered from `GET` still writes a row for a transfer that did not happen. 0031 §4 is
 * written as a to-do list for a future cleanup, which is exactly how a true sentence about
 * `tokenCookiePath` and a false one about this export come to be worked through together — so the
 * refusal lives here, where the code is, and `test/publicTenderSurface.test.ts`'s "logs the download
 * in GET and not in HEAD" is what fails if somebody works that list anyway.
 *
 * Note the shape that fix takes. The obvious version is one handler branching on `request.method`,
 * and `test/publicTenderSurface.test.ts` forbids this route from touching the request object at all
 * — a rule worth more than the convenience, because it is what makes "the organisation cannot come
 * from the request" checkable. So the two methods are two exports over one shared resolver, and
 * neither reads the request.
 */

export const dynamic = "force-dynamic";

/** One sentence, one status, for every way this can fail to find a servable document. */
const NOT_FOUND = "There is no such document on that tender, or it is not yours to read.";

/**
 * The two sentences the failure arms serve, fixed rather than relayed.
 *
 * Neither repeats what the data layer said. A caller gets the status, which is the part they can act
 * on; the detail goes to `console.error`, because "the stored file did not match its content hash"
 * names an internal mechanism to somebody who cannot do anything about it, and the operator who can
 * is not reading the visitor's browser.
 */
const FAULT = "That document could not be served. This is a fault on our side.";
const NOT_RECORDED = "That download could not be recorded, so nothing was served. Try again.";

/**
 * Every refusal from the data layer that means "this url does not name a document you can be served",
 * matched by value and collected in one place so no arm of this route can answer one of them
 * differently from another.
 *
 * Compared against strings rather than codes because `PackError` carries no code. Six sentences from
 * two functions, and the grouping is the whole disclosure argument of this file: they come back for
 * six different reasons and a caller must not be able to tell which.
 *
 * From `packDocumentBytes`:
 *   "no such pack document"                             — the document id is not a uuid.
 *   "no such pack document, or it is not yours to read" — no such row, or the policy refused it.
 *
 * From `recordDownload`, which is reached only after the read succeeded:
 *   "no such pack document on that tender"              — the composite foreign key. The document is
 *     real and readable and belongs to a *different* tender than the url names. This is where the
 *     (request, document) pairing is enforced now that the read takes a document id alone; see the
 *     sequencing note in `GET`. It is therefore reachable from `GET` only — `HEAD` writes no row, so
 *     it never evaluates this refusal, which the `HEAD` docstring states as the one place the two
 *     methods' statuses differ.
 *   "that tender has no published pack, so there is nothing to download" — the log's own policy. The
 *     url names a tender with no published pack, or none at all, while the document belongs to a
 *     tender this organisation can read.
 *   "that is not a request id"                          — the url's request segment is not a uuid.
 *   "that is not an organisation id"                    — unreachable: the id comes from
 *     `sessionTenant`, which resolves it out of `upsertOrganization`. Listed because an unreachable
 *     arm costs a line and a 503 about an organisation id would be the wrong answer if it ever became
 *     reachable.
 *
 * Everything else `PackError` can carry is a fault on this side — a blob that is missing or does not
 * match its hash from the read, and from the log a refusal this route does not model — and those get
 * their own statuses below rather than being swallowed into a 404.
 *
 * AND THE COUPLING IS TESTED ACROSS THE PACKAGE BOUNDARY, which it was not when this set was
 * written. Matching by value across two packages is only safe if something fails when one side
 * rewords, and nothing did: the test that mentioned these sentences read *this file*, so it checked
 * that the route agreed with itself. A reword of `asDownloadError`'s `23503` arm would have turned
 * the cross-tender pairing into a 503 — making "this document belongs to another tender"
 * distinguishable from every other unservable id, which is the one thing the paragraph above says
 * must not happen — with both suites green. Now:
 *
 *   `apps/web/test/publicTenderSurface.test.ts` reads this set out of this file and requires every
 *   member to be a sentence `packages/db/src/packs.ts` or `packAccess.ts` really throws, and
 *   requires there to be exactly six, so an invented seventh fails too.
 *
 *   `packages/db/test/packs.test.ts` and `test/packAccess.test.ts` assert all four reachable
 *   sentences on the real throws, so a reword fails on the producing side first.
 *
 * If a sentence here ever needs changing, both ends move in the same commit. That is the cost of
 * matching by value, and it is cheaper than giving `PackError` a code vocabulary this surface is the
 * only consumer of.
 */
const NOT_SERVABLE: ReadonlySet<string> = new Set([
  "no such pack document",
  "no such pack document, or it is not yours to read",
  "no such pack document on that tender",
  "that tender has no published pack, so there is nothing to download",
  "that is not a request id",
  "that is not an organisation id",
]);

type PackFileBytes = { filename: string; mediaType: string; bytes: Buffer };

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ request: string; document: string }> },
) {
  const { request: requestId, document: documentId } = await params;

  /*
   * THE ORGANISATION COMES FROM THE SESSION AND FROM NOWHERE ELSE — not from a body field, not from
   * a query parameter, not from a header. It is now both the thing that authorises the read and the
   * thing the row names, which is a simplification 0031 bought: before it, this route served anybody
   * and had to decide separately what the log row should *say*, which it did by asking
   * `relatedToRequest`. That call is gone, and its rule is not: `packDocumentBytes` succeeds only
   * when the policy admits the row, which is the same two terms `relatedToRequest` asked
   * (`app.owns_request`, `app.invited_to_request`), and the log's foreign key then ties the row to
   * the tender in the url. So the organisation recorded below is, necessarily, one with a part in
   * the tender it is recorded against — proved by the sequence rather than by a second query.
   *
   * What it would mean if this route ever read an organisation id off the request: anybody who can
   * reach this url could pad a tender's downloader list with any organisation's id. That list is the
   * buyer's own view of who is pricing the work, and there is no UPDATE or DELETE path on
   * `pack_downloads` through this role — so a forged row makes a rival appear, permanently, and to
   * the buyer, to hold documents it never took, and **nobody can remove it**, including the buyer
   * whose tender it is.
   *
   * AND IT IS WRAPPED, BECAUSE THIS IS A ROUTE OUTSIDE `/app` THAT CALLS AN AUTHENTICATION PROVIDER.
   * `proxy.ts`'s keyless branch serves every public route with `NextResponse.next()` and never runs
   * `clerkMiddleware`, on the stated promise that "a clone with no Clerk keys still serves everything
   * that does not need an account". Clerk's `auth()` raises when it cannot tell that
   * `clerkMiddleware` ran, so without this `catch` a keyless clone would render the public notice and
   * 500 on every download. Degrading to the no-session branch is not a shortcut around anything: a
   * caller whose session cannot be resolved **is** a caller with no session, and the no-session
   * branch serves no bytes at all.
   */
  const tenant = await resolveSession();
  if (tenant === null) return seeTheNotice(requestId);

  /*
   * THE READ FIRST, THE LOG SECOND, THE BYTES THIRD — and all three orderings in that sentence are
   * load-bearing.
   *
   * READ BEFORE LOG, because the read is the entitlement check and the log is not.
   * `recordDownload`'s INSERT policy has one term — the pack is published — so it would admit a row
   * for a tender whose documents this organisation may not read at all. Logging first would write a
   * permanent, unremovable row stating that somebody took a document they were then refused.
   *
   * READ BEFORE LOG, SECONDLY, because reversing them lets a caller tell two refusals apart that
   * must look the same: `recordDownload` refuses an unpublished tender and admits a published one
   * whose pack is not this organisation's to read, so a log-first route answers one status for a
   * tender being prepared and another for a tender it is not a participant on.
   *
   * LOG BEFORE BYTES, because a download outside the log is a download missing from the record of
   * what each bidder was shown, and because — since the read takes a document id alone — the log's
   * composite foreign key is now the only thing checking that the document belongs to the tender
   * named in the url. A route that served the bytes first would serve tender A's document under
   * tender B's url and then discover it. Both failures are mapped onto the same 404 below, so the
   * pairing is a refusal and not a reconciliation problem.
   *
   * `test/publicTenderSurface.test.ts` holds the order, and
   * `packages/db/test/packAccess.test.ts` proves the foreign key refuses the cross-tender row.
   */
  let file: PackFileBytes;
  try {
    file = await packDocumentBytes(tenant.userId, tenant.orgId, documentId);
  } catch (e) {
    const refusal = asRefusal(e, READ_FAULT);
    if (refusal) return refusal;
    throw e;
  }

  /*
   * One downloader, which is also `pack_downloads_one_downloader`'s CHECK. It is always the
   * organisation now: there is no anonymous caller left to mint a token for, so no token is minted,
   * no cookie is set and no cookie is read. `mintAnonToken`, `reusableAnonToken`, `tokenCookiePath`,
   * `PACK_TOKEN_COOKIE` and `PACK_TOKEN_MAX_AGE` are correct, tested and no longer called from
   * anywhere; removing them is a separate decision from this behaviour change and is not taken here.
   *
   * WHAT THIS MEANS FOR THE TABLE, said out loud because it changes what `pack_downloads` is for.
   * Every new row names an organisation that is already a participant — and therefore already in the
   * addendum notification scope `request_invitations` defines, already holding a `contact_email`. So
   * the log stops being the notification scope (the design says so: "there is no unreachable
   * participant to design around") and becomes evidence of *which file* a bidder took and *when*,
   * which is a narrower and still useful job. The phantom-row problem it was hardened against is
   * removed rather than mitigated: no anonymous `GET` means nothing can forge an addressee.
   */
  try {
    await recordDownload({ requestId, packDocumentId: documentId, orgId: tenant.orgId });
  } catch (e) {
    /*
     * The bytes are not served if the log write failed, and that stays a decision rather than a
     * fall-through — but the reason changed shape when the documents moved behind registration, and
     * a reviewer should get the one the code supports rather than the one it used to have.
     *
     * WHAT NO LONGER HOLDS. It used to be that a download outside the log was a supplier outside the
     * addendum notification scope. Under registration the supplier is in that scope through its
     * `request_invitations` row whether this write lands or not, so the refusal no longer protects
     * the supplier from missing an amendment.
     *
     * WHAT DECIDES IT NOW IS THE ASYMMETRY OF THE TWO FAILURE MODES AND NOT THEIR WEIGHT. Refusing
     * is reversible and visible: the notice is still readable, the pack is not lost, a retry works,
     * and an operator sees a 503. Serving-unlogged is irreversible and invisible: the row is gone
     * for good and nobody learns that the record has a hole. In a system whose whole claim is that a
     * decision can be re-checked afterwards, a silent permanent gap in an append-only evidentiary
     * table is the worse outcome — and if `pack_downloads` has become unwritable during a live
     * bidding window, a loud failure is what you want rather than a quiet degradation of the
     * evidence base. So this one fetch is refused and a retry is the right thing to do, which is why
     * it is a 503.
     *
     * AND THE LOG HAS A READER, WHICH THIS COMMENT PREVIOUSLY DENIED. It said: "`downloadersFor` has
     * no production caller and nothing in `apps/web` reads `pack_downloads` at all." That is false.
     * `app/app/[org]/requests/[id]/pack/page.tsx` imports `downloadersFor` at line 3, calls it at
     * line 72 and feeds the result into the addendum control as a user-visible number. The false
     * premise was not harmless: it was used to re-justify this 503 as protecting "an append-only
     * record with no reader yet", and because a log with no reader can say nothing stale, nobody
     * checked what its reader was saying — which is how the buyer's addendum control came to compute
     * its notification scope from this table and tell a buyer no notice was owed while registered
     * participants were owed it.
     *
     * The honest claim is narrower than "a disputed bid is argued from it" and wider than "nobody
     * reads it": this log is the record of what each bidder was shown and when, it is read by the
     * buyer's own pack page, and a silent permanent hole in it is the thing this arm refuses to
     * create.
     *
     * Two follow-ups recorded rather than taken here: this arm is a `console.error` and ought to be
     * something an operator is paged on; and if a durable queue ever exists, "serve and enqueue the
     * row" dominates both of today's options. Either is a commit of its own.
     *
     * The two refusals this arm *does* model — the cross-tender pairing and a request segment that
     * names no published tender — are 404s, because they are statements about the url and not about
     * this side. Anything else reaching here is a refusal this route does not model, which is why
     * the cause is logged rather than discarded: an arm whose own comment says it cannot explain
     * itself must not also throw away the only evidence of why it fired.
     */
    const refusal = asRefusal(e, LOG_FAULT);
    if (refusal) return refusal;
    throw e;
  }

  return new Response(new Uint8Array(file.bytes), { status: 200, headers: served(file) });
}

/**
 * The same answer as `GET` without the body — and **without the log**, which is the whole reason this
 * export exists. See the file docstring: Next answers `HEAD` from `GET` when no `HEAD` is exported,
 * so every `HEAD` probe would otherwise write a permanent row claiming a download that transferred
 * nothing.
 *
 * It still resolves the session and still performs the entitlement read, so every refusal the
 * *read* decides is identical to `GET`'s: no session is the same redirect, and a document id that is
 * not a uuid, that matches nothing, or that this organisation may not read is the same single 404
 * with the same sentence. The `Content-Length` and the filename come from the row and its bytes, so
 * they match too.
 *
 * **ONE REFUSAL `HEAD` DOES NOT REACH, AND THE PARITY CLAIM IS CORRECTED RATHER THAN RESTORED.**
 * This docstring said "a `HEAD` must give the same status and the same `Content-Length` as the `GET`
 * it precedes", flatly, and that has been false since the (request, document) pairing moved onto the
 * log write. `packDocumentBytes` takes a document id alone; the pairing is enforced by
 * `pack_downloads_document_same_request`, a composite foreign key on `recordDownload`'s insert; and
 * `HEAD` must not write a row. So:
 *
 *   `GET  /tender/<B>/download/<docA>` → 404.
 *   `HEAD /tender/<B>/download/<docA>` → 200, with the real `content-length` and filename of
 *   document A, for any participant of A, under any request segment at all.
 *
 * WHY THE CLAIM MOVED AND NOT THE CODE. Restoring the pairing means a second check — either a
 * `HEAD`-only one, which is precisely the divergence the single shared `resolveSession` exists to
 * prevent and would leave the two methods asking different questions, or a `requestId` argument on
 * `packDocumentBytes`, which puts a copy of a rule in front of the database that already holds it
 * and is the pattern `packages/db/src/publicPack.ts` argues against at length. Against that, the
 * disclosure is nil: the caller is already entitled to the document, it learns nothing whatever
 * about tender B, and the body it is refused on a `GET` is a body a `HEAD` never carries. What was
 * actually wrong was a route whose whole docstring is an argument about making refusals
 * indistinguishable asserting a parity it did not have, so the assertion is what changed.
 *
 * WHAT A CLIENT SHOULD EXPECT, said plainly because a pre-flight is the realistic caller: a `HEAD`
 * that answers 200 means "this document exists and is yours to read", not "the `GET` after it will
 * succeed". On a mismatched request segment the `GET` returns 404 and nothing is served or logged.
 * Changing that is a change to `packDocumentBytes`'s signature and to the pinned call-shape
 * assertions in `apps/web/test/publicTenderSurface.test.ts`, and it should be taken as its own
 * decision rather than folded into a copy fix.
 *
 * The body is `null` rather than the bytes. A `HEAD` response must carry no body, and the runtime
 * strips one anyway — passing it would read and copy the file for nothing.
 */
export async function HEAD(
  _headRequest: Request,
  { params }: { params: Promise<{ request: string; document: string }> },
) {
  const { request: requestId, document: documentId } = await params;
  const tenant = await resolveSession();
  if (tenant === null) return seeTheNotice(requestId);
  let file: PackFileBytes;
  try {
    file = await packDocumentBytes(tenant.userId, tenant.orgId, documentId);
  } catch (e) {
    const refusal = asRefusal(e, READ_FAULT);
    if (refusal) return refusal;
    throw e;
  }
  return new Response(null, { status: 200, headers: served(file) });
}

/**
 * The session, or null — one resolver for both methods so they cannot come to different conclusions
 * about the same caller. See the note in `GET` for why the `catch` degrades instead of raising.
 */
async function resolveSession() {
  try {
    return await sessionTenant();
  } catch (e) {
    console.error("pack download: no session could be resolved, serving the notice instead", e);
    return null;
  }
}

/**
 * A caller with no session is sent to the tender's own notice, which is public.
 *
 * `303 See Other` rather than `302` or `307`: the honest meaning is "what you asked for is not here,
 * and the thing to look at instead is over there, fetched with GET", which is what 303 says and what
 * a browser does with it. A 307 would promise that the method and body survive, which is not what is
 * happening, and a 404 would deny the existence of a tender whose notice this process serves at 200.
 *
 * `encodeURIComponent` AND NOT A UUID TEST, which is the one judgement in this function. The request
 * segment is whatever was in the url — the one input in this system nobody has checked first — and a
 * `Location` assembled from it by concatenation is a header-injection surface: a CR or an LF would
 * either split the header or, under Node, raise and turn a redirect into a 500. Encoding neutralises
 * every one of those and keeps the behaviour honest for an id that is not a uuid, which lands on the
 * notice's own 404 — the same answer that address gives a visitor who types it. A uuid test here
 * would have to decide what to do with the other case, and every answer to that is a worse version
 * of "show them the notice".
 *
 * The hardening headers come along, and `no-store` is the one that matters: this url answers a
 * redirect to one caller and bytes to another, so a shared cache holding either would serve the
 * wrong one to the next person. `vary: cookie` says the same thing to a cache that stores anyway.
 */
function seeTheNotice(requestId: string): Response {
  return new Response(
    "That tender's documents are served to the companies registered on it. Its notice is public.\n",
    {
      status: 303,
      headers: {
        ...DOCUMENT_RESPONSE_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        location: `/tender/${encodeURIComponent(requestId)}`,
        vary: "cookie",
      },
    },
  );
}

/**
 * One header set for both methods, so a `HEAD`'s headers cannot drift from the `GET`'s.
 *
 * Headers, and not statuses. The two methods reach this function from the same read and therefore
 * describe the same row identically; what they do not share is the cross-tender pairing, which only
 * `recordDownload` can see and which `HEAD` deliberately never performs. See the `HEAD` docstring.
 */
function served(file: PackFileBytes): Record<string, string> {
  return {
    ...DOCUMENT_RESPONSE_HEADERS,
    "content-type": servableMediaType(file.mediaType),
    "content-length": String(file.bytes.byteLength),
    "content-disposition": contentDisposition(file.filename),
  };
}

/**
 * A `PackError` turned into the one answer it deserves, mapped once so no two arms of this route can
 * come to different conclusions about the same sentence.
 *
 * `NOT_SERVABLE` is the single 404, whichever of the two calls raised it. Anything else is this
 * side's fault in the caller's eyes and gets the status and sentence the arm passed in — a storage
 * fault from the read, an unmodelled refusal from the log — with the mechanism going to the operator
 * rather than to the visitor. Returns null for anything that is not a `PackError`, which the caller
 * rethrows.
 */
function asRefusal(e: unknown, arm: Arm): Response | null {
  if (!(e instanceof PackError)) return null;
  if (NOT_SERVABLE.has(e.message)) return refused(404, NOT_FOUND);
  console.error(`pack download: ${arm.note}`, e);
  return refused(arm.status, arm.sentence);
}

/**
 * What each call site does with a `PackError` that is not one of `NOT_SERVABLE`'s, declared next to
 * the mapper so the two arms can be read side by side rather than found at their call sites.
 *
 * `READ_FAULT` is a blob that is missing or does not match its content hash. Not a permission answer:
 * the row exists and the policy admitted it, so the honest answer is that this side is broken —
 * answering "no such document" would hide it from the only person who could notice.
 *
 * `LOG_FAULT` is the arm whose own comment says it cannot explain itself. Every refusal
 * `recordDownload` has that this route can reason about is in `NOT_SERVABLE`, so reaching here means
 * the database refused for a reason this route does not model, and the cause goes to the operator.
 */
type Arm = { sentence: string; status: number; note: string };

const READ_FAULT: Arm = {
  sentence: FAULT,
  status: 500,
  note: "a pack document's stored bytes could not be served",
};

const LOG_FAULT: Arm = {
  sentence: NOT_RECORDED,
  status: 503,
  note: "the download could not be recorded, nothing served",
};

/**
 * Every non-200 this route serves, with the same hardening headers as the bytes.
 *
 * The headers are not decoration on a fixed `text/plain` body: `DOCUMENT_RESPONSE_HEADERS` carries
 * `x-robots-tag: noindex, nofollow` and `cache-control: private, no-store`, and a response whose
 * status depends on who is asking must not be cached for the next person. A refusal is as worth
 * saying that on as a success.
 */
function refused(status: number, sentence: string): Response {
  return new Response(`${sentence}\n`, {
    status,
    headers: { ...DOCUMENT_RESPONSE_HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}
