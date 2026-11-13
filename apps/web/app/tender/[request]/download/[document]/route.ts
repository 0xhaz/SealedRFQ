import {
  DOCUMENT_RESPONSE_HEADERS,
  PACK_TOKEN_COOKIE,
  PACK_TOKEN_MAX_AGE,
  contentDisposition,
  mintAnonToken,
  reusableAnonToken,
  servableMediaType,
} from "@/lib/v2/packDownload";
import { sessionTenant } from "@/lib/v2/tenant";
import { recordDownload } from "@sealedrfq/db/packAccess";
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
 */

export const dynamic = "force-dynamic";

/** One sentence, one status, for every way this can fail to find a document. See the docstring. */
const NOT_FOUND = "There is no such document on any openly advertised tender.";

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
   */
  let file: { filename: string; mediaType: string; bytes: Buffer };
  try {
    file = await publicPackDocumentBytes(requestId, documentId);
  } catch (e) {
    if (e instanceof PackError && e.message === NO_SUCH_DOCUMENT) return notFound();
    // A blob that is missing or does not match its hash. Not a permission answer: the row exists
    // and this tender is public, so the honest answer is that this side is broken.
    if (e instanceof PackError) return fault(e.message);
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
   */
  const tenant = await sessionTenant();
  const orgId = tenant?.orgId ?? null;

  /*
   * Exactly one downloader, which is also `pack_downloads_one_downloader`'s CHECK: a signed-in
   * caller is logged as its organisation and nothing else, and a caller with no session as an
   * opaque token. A session therefore does not get a token minted for it — "identifying yourself is
   * optional and buys direct notice of addenda", and an organisation has already identified itself.
   */
  const jar = await cookies();
  let downloader: { orgId: string } | { anonToken: string };
  // Set only when a token was minted on this request, so an existing cookie is not re-sent.
  let minted: string | null = null;
  if (orgId !== null) {
    downloader = { orgId };
  } else {
    const reused = reusableAnonToken(jar.get(PACK_TOKEN_COOKIE)?.value);
    if (reused === null) {
      minted = mintAnonToken();
      downloader = { anonToken: minted };
    } else {
      downloader = { anonToken: reused };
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
     * route does not model.
     */
    const why = e instanceof PackError ? e.message : "the download could not be recorded";
    return new Response(`${why}. Nothing was served; try again.\n`, {
      status: 503,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "private, no-store",
      },
    });
  }

  if (minted !== null) {
    /*
     * Minted, so hand it back. `httpOnly` because no script has a reason to read it and a script
     * that could read it could copy it onto another visitor; `sameSite: "lax"` so a link from a
     * notice or an email still carries it; `secure` only off localhost, so `pnpm dev` over plain
     * HTTP keeps one token across a visit.
     */
    jar.set(PACK_TOKEN_COOKIE, minted, {
      path: "/tender",
      maxAge: PACK_TOKEN_MAX_AGE,
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });
  }

  return new Response(new Uint8Array(file.bytes), {
    status: 200,
    headers: {
      ...DOCUMENT_RESPONSE_HEADERS,
      "content-type": servableMediaType(file.mediaType),
      "content-length": String(file.bytes.byteLength),
      "content-disposition": contentDisposition(file.filename),
    },
  });
}

function notFound() {
  return new Response(`${NOT_FOUND}\n`, {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" },
  });
}

function fault(why: string) {
  return new Response(`${why}.\n`, {
    status: 500,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" },
  });
}
