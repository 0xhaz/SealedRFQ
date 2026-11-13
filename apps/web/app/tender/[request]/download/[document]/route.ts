import {
  DOCUMENT_RESPONSE_HEADERS,
  PACK_TOKEN_COOKIE,
  PACK_TOKEN_MAX_AGE,
  contentDisposition,
  mintAnonToken,
  reusableAnonToken,
  servableMediaType,
  tokenCookiePath,
} from "@/lib/v2/packDownload";
import { sessionTenant } from "@/lib/v2/tenant";
import { recordDownload, relatedToRequest } from "@sealedrfq/db/packAccess";
import { PackError } from "@sealedrfq/db/packs";
import { publicPackDocumentBytes } from "@sealedrfq/db/publicPack";
import { cookies } from "next/headers";

/**
 * One document of one published, openly-advertised tender's pack, served to anybody — and recorded
 * before it is served.
 *
 * This is the only route in the application that hands bytes to a caller with no account, and the
 * spec is why it exists: "a regime that forbids a registration wall widens it to anyone — which is
 * why the store does not assume an account exists … Anonymous download therefore only arises for a
 * tender whose audience is wider than its invitee list."
 *
 * ENTITLEMENT IS NOT DECIDED HERE, and that is load-bearing rather than lazy. `pack_is_public`
 * (migration 0026) and the policies that call it are the only place that asks whether a pack is
 * published and whether the tender is invite-only, and `packages/db/src/publicPack.ts` sets out why:
 * a second copy of the rule in this file would make the test that proves the rule pass with the rule
 * **deleted from the database**. `packages/db/test/publicPack.test.ts` drops `published_at IS NOT
 * NULL` from a policy and watches an undisclosed answer come back; that run is only honest while the
 * policy is the one layer. So there is no `invite_only` check, no publication check and no
 * `published_at` filter below, here or on the page — adding one would quietly turn that proof into a
 * proof of its own second layer.
 *
 * WHAT A STRANGER CAN TELL APART, which is nothing: a request id that is not a uuid, a document id
 * that is not a uuid, a well-formed uuid that matches nothing, a document belonging to a *different*
 * tender than the one in the url, a document of a pack that has not been published, and a document
 * of a tender that is invite-only are **one** 404 with one sentence. `publicPackDocumentBytes` holds
 * five of those six behind a single refusal and this route turns the sixth — a storage fault — into
 * a different status on purpose, because by then the policy has already admitted the row and there
 * is nothing left to leak.
 *
 * TWO METHODS, AND ONLY ONE OF THEM WRITES. `GET` serves the bytes and logs the download. `HEAD`
 * answers the same headers and logs **nothing**, because a `HEAD` transfers no bytes and a
 * `pack_downloads` row asserting a download that did not happen is a false statement in the table
 * the buyer relies on to reach every supplier that took the pack — a table with no UPDATE and no
 * DELETE path through this role, so the statement is permanent and nobody can withdraw it. Next
 * answers `HEAD` from `GET` when no `HEAD` is exported, so the export below is not a nicety: without
 * it, every `HEAD` probe pads the buyer's notification scope.
 *
 * Note the shape that fix takes. The obvious version is one handler branching on `request.method`,
 * and `test/publicTenderSurface.test.ts` forbids this route from touching the request object at all
 * — a rule worth more than the convenience, because it is what makes "the organisation cannot come
 * from the request" checkable. So the two methods are two exports over one shared resolver, and
 * neither reads the request.
 */

export const dynamic = "force-dynamic";

/** One sentence, one status, for every way this can fail to find a document. See the docstring. */
const NOT_FOUND = "There is no such document on any openly advertised tender.";

/**
 * The two sentences the failure arms serve, fixed rather than relayed.
 *
 * Neither repeats what the data layer said. A stranger gets the status, which is the part they can
 * act on; the detail goes to `console.error`, because "the stored file did not match its content
 * hash" names an internal mechanism to somebody who cannot do anything about it, and the operator
 * who can is not reading the visitor's browser.
 */
const FAULT = "That document could not be served. This is a fault on our side.";
const NOT_RECORDED = "That download could not be recorded, so nothing was served. Try again.";

/**
 * `publicPackDocumentBytes`'s single refusal, matched by value.
 *
 * Compared against the string rather than a code because `PackError` carries no code, and written
 * once here so the two `PackError` messages that are *not* this one — a blob that could not be read
 * and a blob that did not match its hash — cannot be swallowed into a 404. A tampered or missing
 * blob is a fault on this side; answering "no such document" would hide it from the only person who
 * could notice, and the row's own policy has already said this tender is public, so saying so costs
 * nothing.
 */
const NO_SUCH_DOCUMENT = "no such pack document";

type PackFileBytes = { filename: string; mediaType: string; bytes: Buffer };

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ request: string; document: string }> },
) {
  const { request: requestId, document: documentId } = await params;

  /*
   * The entitlement read first, and the log second. The order matters and it is not the order the
   * brief's phrase "recordDownload is called before serving" might suggest on its own.
   *
   * `recordDownload`'s INSERT policy has one term — the pack is published — while this read is
   * admitted only by `pack_is_public`, which is published *and* not invite-only. So for a published
   * invite-only tender the log write would succeed and the read would not. Calling the log first
   * would therefore write a downloader row against a tender whose pack this route may not serve:
   * a permanent, unremovable row (there is no UPDATE or DELETE path on `pack_downloads` for this
   * role) stating that somebody took a document they were refused. The read is the entitlement
   * check, so it goes first; the log still precedes the bytes, which is what the rule is for.
   *
   * There is a second consequence of reversing these two, and it is the one that is observable
   * without looking in the database: `recordDownload` *refuses* an unpublished tender and *admits* a
   * published invite-only one, so a log-first route answers 503 for the first and 404 for the
   * second — and a stranger can then tell a tender being prepared from a tender it was not invited
   * to, which is exactly the distinction this whole surface exists to refuse. The report's fix-round
   * mutation shows that divergence live. `test/publicTenderSurface.test.ts` holds the order.
   */
  let file: PackFileBytes;
  try {
    file = await publicPackDocumentBytes(requestId, documentId);
  } catch (e) {
    const refusal = asRefusal(e);
    if (refusal) return refusal;
    throw e;
  }

  /*
   * THE ORGANISATION COMES FROM THE SESSION AND FROM NOWHERE ELSE — not from a body field, not from
   * a query parameter, not from a header. This is the only place that rule can be enforced, because
   * `recordDownload`'s signature cannot: it takes `orgId` as a plain argument, deliberately, since
   * it runs on `withTenant(null, null)` where there is no `app.active_org()` to compare against, so
   * 0025's INSERT policy cannot authenticate the author of the row it admits.
   *
   * What that means if this route ever reads an organisation id off the request: anybody who can
   * reach this url could pad a tender's downloader list with any organisation's id. That list is the
   * addendum notification scope and the buyer's own view of who is pricing the work, and there is no
   * UPDATE or DELETE path on `pack_downloads` through this role — so a forged row makes a rival
   * appear, permanently, and to the buyer, to hold documents it never took, and **nobody can remove
   * it**, including the buyer whose tender it is.
   *
   * `sessionTenant()` returns the Postgres organisation uuid for the Clerk session's active
   * organisation, or null when there is no session at all. The uuid is the one `upsertOrganization`
   * resolved from the verified Clerk organisation id — never a value that travelled in this request.
   *
   * AND IT IS WRAPPED, BECAUSE THIS IS A PUBLIC ROUTE THAT CALLS AN AUTHENTICATION PROVIDER.
   * `proxy.ts`'s keyless branch serves every public route with `NextResponse.next()` and never runs
   * `clerkMiddleware`, on the stated promise that "a clone with no Clerk keys still serves everything
   * that does not need an account". Clerk's `auth()` raises when it cannot tell that
   * `clerkMiddleware` ran, so without this `catch` a keyless clone would render the public pack page
   * and 500 on every download — and this is the only non-`/app` surface in the application that
   * calls `auth()` at all.
   *
   * Degrading to `null` is not a shortcut around the rule above: a caller whose session cannot be
   * resolved **is** an anonymous caller, which is the branch this route already has, and the
   * anonymous branch is strictly the less privileged of the two — it attributes the download to an
   * opaque token instead of to an organisation. Nothing is admitted that would otherwise be refused:
   * entitlement is the policy's, and the log write still has to succeed on its own.
   */
  let orgId: string | null = null;
  try {
    const tenant = await sessionTenant();
    /*
     * AND THE ORGANISATION IS ONLY RECORDED IF IT HAS A PART IN THIS TENDER, which is the second
     * half of the rule and the one the page's own notice depends on.
     *
     * `sessionTenant()` answers for *any* signed-in session: it has no relation to the tender, and
     * it did not have one here either. So a rival with an account who merely opened an openly
     * advertised pack and clicked `download` had its organisation written permanently into the
     * buyer's downloader list — the addendum notification scope, and the buyer's own view of who is
     * pricing the work — with no notice, no choice and no removal path for anybody through this
     * role, while this page told them in bold that an opaque token was all that was kept. The spec
     * is specific: "Identifying yourself is optional and buys direct notice of addenda." For that
     * organisation it was neither.
     *
     * `relatedToRequest` is the buyer or an invited bidder, asked as the two terms the pack
     * policies already use (`app.owns_request`, `app.invited_to_request`). Both of those are
     * already in the notification scope by invitation, and both have already identified themselves
     * to this tender, so recording them as themselves discloses nothing new. Everybody else is
     * recorded as a token, which is what the notice now says and what the spec describes.
     *
     * THIS IS NOT AN ENTITLEMENT TEST, and the distinction is the reason the call is here rather
     * than before the read. It cannot refuse a download and it cannot admit one: the bytes have
     * already been served by the policy's leave, and both branches below log. It decides what the
     * *row* says. `packages/db/src/packAccess.ts` states the same thing at the function.
     */
    if (tenant !== null && (await relatedToRequest(tenant.userId, tenant.orgId, requestId))) {
      orgId = tenant.orgId;
    }
  } catch (e) {
    console.error("pack download: no session or relation resolved, logging anonymously", e);
  }

  /*
   * Exactly one downloader, which is also `pack_downloads_one_downloader`'s CHECK: a signed-in
   * caller is logged as its organisation and nothing else, and a caller with no session as an
   * opaque token. A session therefore does not get a token minted for it — "identifying yourself is
   * optional and buys direct notice of addenda", and an organisation has already identified itself.
   */
  const jar = await cookies();
  let downloader: { orgId: string } | { anonToken: string; tokenPresented: boolean };
  // Set only when a token was minted on this request, so an existing cookie is not re-sent.
  let minted: string | null = null;
  if (orgId !== null) {
    downloader = { orgId };
  } else {
    const reused = reusableAnonToken(jar.get(PACK_TOKEN_COOKIE)?.value);
    if (reused === null) {
      minted = mintAnonToken();
      /*
       * EVERY DOWNLOAD IS LOGGED, AND THE ROW SAYS WHICH KIND IT WAS. `tokenPresented: false` is
       * the fact this request has and nothing else does: no cookie came back, so this token begins
       * a new addressee.
       *
       * The declined alternative was to write *nothing* here, so a crawler — which keeps no
       * cookies, so every pass mints again — stopped padding the buyer's list. It would also have
       * dropped a supplier behind a privacy extension, a cookie-stripping proxy or `curl`, who
       * would then take the documents and never receive the addendum that amended them. One
       * boolean keeps every row and still lets the buyer tell a visitor that came back from one
       * that fetched once; `downloadersFor` reads it per addressee, and 0027 carries the argument.
       *
       * It is not a crawler flag. A genuine supplier's first download is `false` too, which is why
       * nobody may be dropped on the strength of it.
       */
      downloader = { anonToken: minted, tokenPresented: false };
    } else {
      // The cookie this process set on an earlier response came back, so this is the same visitor
      // as before — the one thing a token is for.
      downloader = { anonToken: reused, tokenPresented: true };
    }
  }

  try {
    await recordDownload({ requestId, packDocumentId: documentId, ...downloader });
  } catch (e) {
    /*
     * The bytes are not served if the log write failed, and that is a decision rather than a
     * fall-through. A download outside the log is a supplier outside the addendum notification
     * scope — the one thing `pack_downloads` exists for, and the failure every regime surveyed
     * treats as fatal to the procurement. The page is still readable, so the pack is not lost; this
     * one fetch is refused and a retry is the right thing to do, which is why it is a 503.
     *
     * Every refusal `recordDownload` has was already excluded by the read above — the pack is
     * published because `pack_is_public` said so, and the document belongs to this tender because
     * the read matched on the pair — so reaching here means the database refused for a reason this
     * route does not model. Which is exactly why the cause is logged rather than discarded: this is
     * the one arm whose own comment says it cannot explain itself, and throwing away the only
     * evidence of why it fired would leave an operator with a 503 and nothing else.
     */
    console.error("pack download: the download could not be recorded, nothing served", e);
    return refused(503, NOT_RECORDED);
  }

  if (minted !== null) {
    /*
     * Minted, so hand it back.
     *
     * `path` IS THIS TENDER AND NOT `/tender`, which is the difference between an addressee and an
     * identity. `pack_downloads` needs "one visitor is one addressee **per tender**", because the
     * list it feeds is one tender's addendum notification scope. A cookie at `/tender` with a
     * year's life would be one token for every tender on the platform, and `downloadersFor` hands
     * that token to each tender's *buyer* — so a buyer running five tenders would see that the same
     * anonymous party took all five packs, and two buyers comparing lists could follow one bidder
     * across organisations. That is a stronger linkage than deriving the token from an address,
     * which the essay in `lib/v2/packDownload.ts` rejects for precisely this reason. Nothing needs
     * cross-tender identity, so nothing gets it.
     *
     * `tokenCookiePath` is what builds it, and it refuses to build a path out of anything that is
     * not a uuid — a `Path` assembled from a url segment is a cookie-attribute injection surface,
     * and it returns null rather than falling back to `/tender`, because a fallback would quietly
     * restore the cross-tender cookie this paragraph exists to remove.
     *
     * `httpOnly` because no script has a reason to read it and a script that could read it could
     * copy it onto another visitor; `sameSite: "lax"` so a link from a notice or an email still
     * carries it; `secure` only off localhost, so `pnpm dev` over plain HTTP keeps one token
     * across a visit.
     */
    const path = tokenCookiePath(requestId);
    if (path !== null) {
      jar.set(PACK_TOKEN_COOKIE, minted, {
        path,
        maxAge: PACK_TOKEN_MAX_AGE,
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
      });
    }
  }

  return new Response(new Uint8Array(file.bytes), { status: 200, headers: served(file) });
}

/**
 * The same answer as `GET` without the body — and **without the log**, which is the whole reason
 * this export exists. See the file docstring: Next answers `HEAD` from `GET` when no `HEAD` is
 * exported, so every `HEAD` probe would otherwise write a permanent row claiming a download that
 * transferred nothing.
 *
 * It still performs the entitlement read, because a `HEAD` must give the same status and the same
 * `Content-Length` as the `GET` it precedes, and both come from the row and its bytes. It mints no
 * token and sets no cookie: there is nothing to address, because nothing was taken.
 *
 * The body is `null` rather than the bytes. A `HEAD` response must carry no body, and the runtime
 * strips one anyway — passing it would read and copy the file for nothing.
 */
export async function HEAD(
  _headRequest: Request,
  { params }: { params: Promise<{ request: string; document: string }> },
) {
  const { request: requestId, document: documentId } = await params;
  let file: PackFileBytes;
  try {
    file = await publicPackDocumentBytes(requestId, documentId);
  } catch (e) {
    const refusal = asRefusal(e);
    if (refusal) return refusal;
    throw e;
  }
  return new Response(null, { status: 200, headers: served(file) });
}

/** One header set for both methods, so a `HEAD` cannot drift from the `GET` it describes. */
function served(file: PackFileBytes): Record<string, string> {
  return {
    ...DOCUMENT_RESPONSE_HEADERS,
    "content-type": servableMediaType(file.mediaType),
    "content-length": String(file.bytes.byteLength),
    "content-disposition": contentDisposition(file.filename),
  };
}

/**
 * The read's two outcomes that are answers rather than crashes, mapped once so `GET` and `HEAD`
 * cannot come to different conclusions about the same tender. Returns null for anything else, which
 * the caller rethrows.
 */
function asRefusal(e: unknown): Response | null {
  if (!(e instanceof PackError)) return null;
  if (e.message === NO_SUCH_DOCUMENT) return refused(404, NOT_FOUND);
  // A blob that is missing or does not match its hash. Not a permission answer: the row exists and
  // this tender is public, so the honest answer is that this side is broken — said as a status, with
  // the mechanism going to the operator rather than to the visitor.
  console.error("pack download: a pack document's stored bytes could not be served", e);
  return refused(500, FAULT);
}

/**
 * Every non-200 this route serves, with the same hardening headers as the bytes.
 *
 * The headers are not decoration on a fixed `text/plain` body: `DOCUMENT_RESPONSE_HEADERS` carries
 * `x-robots-tag: noindex, nofollow`, and a crawler that is told not to follow this url is a crawler
 * that does not write a row into the buyer's notification scope. A refusal is as worth saying that
 * on as a success.
 */
function refused(status: number, sentence: string): Response {
  return new Response(`${sentence}\n`, {
    status,
    headers: { ...DOCUMENT_RESPONSE_HEADERS, "content-type": "text/plain; charset=utf-8" },
  });
}
