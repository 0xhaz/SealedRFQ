"use server";

import { bindingRecordable } from "@/lib/v2/bidCommit";
import { readBidTender } from "@/lib/v2/bidTender";
import { optionalTenant } from "@/lib/v2/tenant";
import { recordBidBinding } from "@sealedrfq/db";
import { putDocument } from "@sealedrfq/db/documents";
import { packVersions } from "@sealedrfq/db/packs";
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
 * kind of object. It is sealed until sub-project 2's named unseal, and that seal is row-level
 * security, which stops the buyer's session through the application and not database access.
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
    // the already-recorded case, the refused case and the deployment fault separately.
    console.error("a bid binding could not be recorded", e);
    return { ok: false, say: e instanceof Error ? e.message : BINDING_NOT_STORED_SAY };
  }
  return { ok: true };
}
