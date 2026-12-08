"use server";

import type { BidSigner } from "@/lib/v2/bidAuthority";
import {
  type BidderFacts,
  authorityBeforePrice,
  bidSignersFrom,
  bidderFactsFrom,
  bindingRecordable,
} from "@/lib/v2/bidCommit";
import { QUALIFICATION_UNREADABLE_SAY, bidderQualified, readBidTender } from "@/lib/v2/bidTender";
import { bidderAccountType } from "@/lib/v2/bidderWallet";
import { optionalTenant } from "@/lib/v2/tenant";
import { BidBindingError, EnvelopeError, recordBidBinding, registerProposal } from "@sealedrfq/db";
import { putDocument } from "@sealedrfq/db/documents";
import { packVersions } from "@sealedrfq/db/packs";
import { listSigners } from "@sealedrfq/db/signers";
import { getRequest } from "@sealedrfq/db/workspace";
import type { Hex } from "viem";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ProposalResult = { ok: true; proposalHash: Hex } | { ok: false; say: string };

/**
 * Each refusal is its own constant with its own sentence, and the tests write the sentences out
 * literally. None of them equals a database error, so a caller can tell which layer said no.
 */
export const SIGNED_OUT_SAY = "sign in before attaching a proposal to a bid";
export const NO_ORGANISATION_SAY =
  "choose the organisation you are bidding for before attaching a proposal";
export const SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so the proposal was not attached; try again shortly";
export const BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so the proposal was not attached; this is a fault in the page, not in your file";
export const NO_FILE_SAY = "choose the proposal file to attach to this bid";
export const NOT_SEALED_SAY =
  "the proposal was stored but could not be sealed, so it was not attached: an unsealed proposal would be readable by the buyer before bidding closes, which is the one thing attaching it must not do";
export const EMPTY_FILE_SAY =
  "that proposal file is empty, and a bid cannot commit to a document with nothing in it";
export const NOT_STORED_SAY =
  "the proposal could not be stored, so nothing was attached; try again";

/** Policy, not architecture: set BID_PROPOSAL_MAX_BYTES to change it. The default is conservative. */
export const DEFAULT_MAX_PROPOSAL_BYTES = 900_000;

export function maxProposalBytes(): number {
  const n = Number(process.env.BID_PROPOSAL_MAX_BYTES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_PROPOSAL_BYTES;
}

export const tooLargeSay = (limit: number) =>
  `that proposal is larger than the ${limit} byte limit; reduce its size or split attachments out, then choose it again`;

/**
 * Take a bid's proposal document and return the hash the commitment will bind.
 *
 * The document must be final before the commit transaction: `revealBid` binds its hash so a
 * proposal cannot be rewritten after seeing the competition, any more than the price can.
 *
 * It goes into the PRIVATE `documents` store, not the content-addressed pack store. The pack store
 * holds files meant to be read by anyone admitted to a tender; a bidder's proposal is the opposite
 * kind of object. It is sealed until the named unseal, and that seal is row-level security, which
 * stops the buyer's session through the application and not database access.
 *
 * THE SEAL IS REAL AS OF 0042 AND WAS NOT BEFORE IT, which this comment used to assert in the
 * future tense while the policy said otherwise. `documents_owner_or_buyer` admitted
 * `app.owns_request(request_id)`, so the buyer could read every proposal from the moment it was
 * uploaded — during the bidding window, before any reveal. That policy was right about what 0002
 * wrote it for, an RFI response reaching the person who asked for it; a sealed bid's proposal
 * inherited it by sharing a table. 0042 narrows the buyer's term with `app.document_unsealed`, and
 * the registration below is what tells that function this document is an envelope.
 *
 * REGISTERING IS PART OF STORING AND NOT PART OF COMMITTING. The proposal must be final before the
 * commit transaction because `revealBid` binds its hash, so a registration deferred to commit time
 * would be registering a document the bidder could still have swapped. It is also what makes the
 * seal apply: an unregistered document is not an envelope, which is exactly how ordinary response
 * attachments keep reaching the buyer immediately.
 *
 * The hash is sha256 of the uploaded bytes, the algorithm `pack_documents.content_sha256` and
 * `documents.sha256` already use. Those columns hold bare hex; this value crosses into viem as a
 * `Hex` for the chain, so it carries the `0x` prefix, as the manifest root and rubric hash do.
 *
 * The hash is the one `putDocument` returns, so the store that holds the document is the single
 * source of it. `requestId` is the route's, bound by the page with `.bind(null, requestId)`; it is
 * never read from the form, because it decides where the record lands and a caller controls a form.
 *
 * Every refusal that costs nothing happens before the file's bytes are read.
 */
export async function attachProposalAction(
  requestId: string,
  form: FormData,
): Promise<ProposalResult> {
  const session = await optionalTenant();
  if (!session.readable) return { ok: false, say: SESSION_UNREADABLE_SAY };
  if (!session.signedIn) return { ok: false, say: SIGNED_OUT_SAY };
  if (!session.tenant) return { ok: false, say: NO_ORGANISATION_SAY };
  const { tenant } = session;
  if (!UUID.test(requestId)) return { ok: false, say: BAD_REQUEST_ID_SAY };

  const file = form.get("proposal");
  if (!(file instanceof File)) return { ok: false, say: NO_FILE_SAY };
  if (file.size === 0) return { ok: false, say: EMPTY_FILE_SAY };
  const limit = maxProposalBytes();
  if (file.size > limit) return { ok: false, say: tooLargeSay(limit) };

  let stored: Awaited<ReturnType<typeof putDocument>>;
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    stored = await putDocument(tenant.userId, {
      orgId: tenant.orgId,
      requestId,
      filename: file.name,
      bytes,
    });
  } catch (e) {
    console.error("a bid proposal could not be stored", e);
    return { ok: false, say: NOT_STORED_SAY };
  }
  /*
   * REGISTER IT AS THE QUALITY ENVELOPE, and treat a failure here as a failure of the whole
   * attachment. The alternative — returning the hash with no registration — would hand the bidder a
   * hash they could commit to while leaving the document UNSEALED, readable by the buyer during the
   * bidding window. That is the precise leak 0042 exists to close, so the refusal is better than
   * the success: nothing is lost but an upload, and the bidder can attach again.
   *
   * A SECOND ATTACHMENT IS A REFUSAL, by 0042's primary key, and the sentence says which. The
   * proposal is final before the commitment binds its hash, so a second one is a different promise.
   */
  try {
    await registerProposal(tenant.userId, tenant.orgId, {
      requestId,
      documentId: stored.id,
      sha256: stored.sha256,
    });
  } catch (e) {
    if (e instanceof EnvelopeError) return { ok: false, say: e.message };
    console.error("a bid proposal could not be registered as a sealed envelope", e);
    return { ok: false, say: NOT_SEALED_SAY };
  }

  return { ok: true, proposalHash: `0x${stored.sha256}` };
}

/**
 * Record what a bid answered: the pack version it was priced against, and the terms it accepted.
 *
 * AFTER THE TRANSACTION, DELIBERATELY, AND NOT BEFORE IT. This is the last step of a commit and it
 * runs once the chain has confirmed. If it fails, the bid exists with no record of what it
 * answered, which is `describeBinding`'s `absent` — a state sub-project 1 already built an honest
 * sentence for, asking the bidder to confirm which version they priced. Recording first would
 * instead leave bindings for bids that were never placed, and `bid_bindings` has no UPDATE and no
 * DELETE path through this role to withdraw one. A retry is safe: the primary key makes a second
 * attempt a refusal rather than a second row, which is why the surface offers one.
 *
 * `requestId` IS THE ROUTE'S, bound by the page, for the reason `attachProposalAction` gives at
 * length: a caller controls what it posts, and this value decides which tender a record lands
 * against.
 *
 * THE ROOT IS CHECKED AND NOT RECOMPUTED. The browser presents the root its transaction actually
 * priced, the same way `PublishToArc` presents the root its transaction committed: an addendum may
 * have landed while the form was open, and a stale root is a true fact about the bid that
 * re-reading the current one would quietly overwrite. `bindingRecordable` therefore asks whether
 * this tender ever published that root, and whether the terms accepted are the terms this tender
 * states.
 */
export type BindingRecorded = { ok: true } | { ok: false; say: string };

export const BINDING_SIGNED_OUT_SAY =
  "sign in before recording what your bid answered; the bid itself is on chain and unaffected";
export const BINDING_NO_ORGANISATION_SAY =
  "choose the organisation you bid for before recording what your bid answered; the bid itself is on chain and unaffected";
export const BINDING_SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so what your bid answered was not recorded; the bid itself is on chain and unaffected, and this can be retried";
export const BINDING_BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so what your bid answered was not recorded; this is a fault in the page, not in your bid";
export const BINDING_NO_TENDER_SAY =
  "that tender is not one you can record a bid against, so what your bid answered was not recorded";
export const BINDING_NO_PACK_SAY =
  "this tender has published no document pack, so there is no version for a bid to have been priced against";
export const BINDING_NOT_STORED_SAY =
  "what your bid answered could not be written down, so only the commitment on chain says the bid exists; this can be retried";

export async function recordBidBindingAction(
  requestId: string,
  input: { manifestRoot: Hex; termsHash: Hex; commitTx: string },
): Promise<BindingRecorded> {
  const session = await optionalTenant();
  if (!session.readable) return { ok: false, say: BINDING_SESSION_UNREADABLE_SAY };
  if (!session.signedIn) return { ok: false, say: BINDING_SIGNED_OUT_SAY };
  if (!session.tenant) return { ok: false, say: BINDING_NO_ORGANISATION_SAY };
  const { tenant } = session;
  if (!UUID.test(requestId)) return { ok: false, say: BINDING_BAD_REQUEST_ID_SAY };

  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request) return { ok: false, say: BINDING_NO_TENDER_SAY };

  const [versions, tender] = await Promise.all([
    packVersions(tenant.userId, tenant.orgId, requestId),
    readBidTender(tenant.userId, tenant.orgId, requestId, request),
  ]);
  if (versions.length === 0) return { ok: false, say: BINDING_NO_PACK_SAY };
  if (!tender.ok) return { ok: false, say: tender.say };

  const allowed = bindingRecordable({
    presentedRoot: input.manifestRoot,
    publishedRoots: versions.map((v) => v.manifestRoot),
    presentedTermsHash: input.termsHash,
    expectedTermsHash: tender.tender.termsHash,
  });
  if (!allowed.ok) return { ok: false, say: allowed.say };

  try {
    await recordBidBinding(tenant.userId, tenant.orgId, {
      requestId,
      manifestRoot: input.manifestRoot,
      termsHash: input.termsHash,
      commitTx: input.commitTx,
    });
  } catch (e) {
    // `recordBidBinding`'s own sentences are better than anything this layer could write: they name
    // the already-recorded case, the refused case and the deployment fault separately. But ONLY
    // those sentences: `asBidBindingError` deliberately rethrows what it does not recognise — a
    // dropped connection, a statement timeout — so passing `e.message` through put raw driver text
    // on a bidder's screen and made the sentence below unreachable.
    console.error("a bid binding could not be recorded", e);
    return { ok: false, say: e instanceof BidBindingError ? e.message : BINDING_NOT_STORED_SAY };
  }
  return { ok: true };
}

/**
 * What the server can honestly say about the wallet the bidder has connected.
 *
 * THE ADDRESS IS THE CALLER'S AND THE ANSWER IS THE SERVER'S, which is the whole shape of this
 * action. The address that commits is the one the browser connected — not any row belonging to
 * whoever is signed in — so it has to arrive from the caller. Everything said about it is read here,
 * under this session's own organisation: `orgLiveWalletKind` through `bidderAccountType` (0036's
 * scalar, which answers about one NAMED address and so never enumerates a colleague's wallets), the
 * qualifier the tender actually gates on, and the company's own nomination rows.
 *
 * AN ADDRESS IS NOT A CAPABILITY HERE. The three answers are a wallet kind, a boolean from a public
 * view function, and a verdict over rows this session's policy already admits — so asking about an
 * address nobody at this company has linked returns `"unlinked"`, which is what a stranger would
 * learn by connecting that wallet themselves. Nothing is written and nothing is authorised: the
 * chain authorises by address, and `recordBidBinding` checks its own inputs independently.
 *
 * `nominated` AND `nowMs` COME BACK WITH THE VERDICT because the band and the currency cannot be
 * decided yet — there is no price until one is typed. The rows are `listSigners`'s own, filtered by
 * nothing here: which of them count is `bidAuthority`'s decision, and a caller that pre-filters the
 * lapsed ones turns "nominated but nothing in force" into "nobody ever opted in". They are already
 * row-level-security filtered, so this hands the browser what its own session may read.
 */
export type BidderFactsRead =
  | { ok: true; facts: BidderFacts; nominated: BidSigner[]; nowMs: number }
  | { ok: false; say: string };

export const FACTS_SIGNED_OUT_SAY =
  "sign in before bidding; which company a bid is placed for is read from your session rather than from anything this page sends";
export const FACTS_NO_ORGANISATION_SAY =
  "choose the organisation you are bidding for before connecting a wallet to bid with";
export const FACTS_SESSION_UNREADABLE_SAY =
  "your session could not be read just now, so your wallet was not checked and no bid is offered; try again shortly";
export const FACTS_BAD_REQUEST_ID_SAY =
  "this page passed a tender id that is not a valid id, so your wallet was not checked; this is a fault in the page, not in your wallet";
export const FACTS_BAD_ADDRESS_SAY =
  "that is not an address a bid can be placed from (an EVM address is 0x followed by 40 hex characters)";
export const FACTS_NO_TENDER_SAY =
  "that tender is not one you can bid on, so your wallet was not checked against it";

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export async function bidderFactsAction(
  requestId: string,
  address: string,
): Promise<BidderFactsRead> {
  const session = await optionalTenant();
  if (!session.readable) return { ok: false, say: FACTS_SESSION_UNREADABLE_SAY };
  if (!session.signedIn) return { ok: false, say: FACTS_SIGNED_OUT_SAY };
  if (!session.tenant) return { ok: false, say: FACTS_NO_ORGANISATION_SAY };
  const { tenant } = session;
  if (!UUID.test(requestId)) return { ok: false, say: FACTS_BAD_REQUEST_ID_SAY };
  if (typeof address !== "string" || !EVM_ADDRESS.test(address)) {
    return { ok: false, say: FACTS_BAD_ADDRESS_SAY };
  }
  const bidder = address as Hex;

  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request) return { ok: false, say: FACTS_NO_TENDER_SAY };

  const [tender, signers, kind] = await Promise.all([
    readBidTender(tenant.userId, tenant.orgId, requestId, request),
    listSigners(tenant.userId, tenant.orgId),
    bidderAccountType(tenant, bidder),
  ]);
  if (!tender.ok) return { ok: false, say: tender.say };

  const qualification = await bidderQualified(tender.tender, bidder);
  if ("unreadable" in qualification) return { ok: false, say: QUALIFICATION_UNREADABLE_SAY };

  // `bidSignersFrom` and not a mapping written here: the two folds it does — a revoked wallet link
  // ending a nomination that was never itself revoked, and a nomination on another chain's link
  // never having been in force for a bid on this one — are the only things stopping a dead
  // nomination counting as live, and they belong where a test can hold them.
  const nominated: BidSigner[] = bidSignersFrom(signers);
  const now = new Date();

  return {
    ok: true,
    facts: bidderFactsFrom({
      kind,
      qualified: qualification.qualified,
      authority: authorityBeforePrice({ nominated, bidder, currency: "USDC", now }),
    }),
    nominated,
    // The server's clock, so the band check in the browser is not anchored on a device's.
    nowMs: now.getTime(),
  };
}
