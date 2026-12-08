"use server";

import type { BidSigner } from "@/lib/v2/bidAuthority";
import {
  BAD_REQUEST_ID_SAY,
  BINDING_BAD_REQUEST_ID_SAY,
  BINDING_NOT_STORED_SAY,
  BINDING_NO_ORGANISATION_SAY,
  BINDING_NO_PACK_SAY,
  BINDING_NO_TENDER_SAY,
  BINDING_SESSION_UNREADABLE_SAY,
  BINDING_SIGNED_OUT_SAY,
  BidderFactsRead,
  BindingRecorded,
  maxProposalBytes,
  EMPTY_FILE_SAY,
  FACTS_BAD_ADDRESS_SAY,
  FACTS_BAD_REQUEST_ID_SAY,
  FACTS_NO_ORGANISATION_SAY,
  FACTS_NO_TENDER_SAY,
  FACTS_SESSION_UNREADABLE_SAY,
  FACTS_SIGNED_OUT_SAY,
  NOT_SEALED_SAY,
  NOT_STORED_SAY,
  NO_FILE_SAY,
  NO_ORGANISATION_SAY,
  ProposalResult,
  SESSION_UNREADABLE_SAY,
  SIGNED_OUT_SAY,
  tooLargeSay,
} from "./says";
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
