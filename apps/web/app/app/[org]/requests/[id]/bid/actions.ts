"use server";

import { optionalTenant } from "@/lib/v2/tenant";
import { putDocument } from "@sealedrfq/db/documents";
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
