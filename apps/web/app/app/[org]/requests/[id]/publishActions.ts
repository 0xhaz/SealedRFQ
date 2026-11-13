"use server";

import { CHAIN_ID } from "@/lib/chain";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { currentPackVersion } from "@/lib/v2/publishParams";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { ChainTenderError, recordChainTender } from "@sealedrfq/db/chainTenders";
import { packVersions } from "@sealedrfq/db/packs";
import { revalidatePath } from "next/cache";

/**
 * `staleCommitment` is set when the tender committed to a pack version that is no longer the
 * current one — a true success with a fact the buyer has to be told. It is not an error: the
 * transaction landed, the escrow is taken and the link is recorded, and reporting that as a failure
 * would send a buyer looking for something to retry.
 */
export type RecordResult = { ok: true; staleCommitment?: string } | { ok: false; error: string };

/**
 * Ids arrive as decimal strings, not numbers.
 *
 * A uint256 crossing the client → server boundary as a JSON number is rounded to a double, and two
 * distinct RFQ ids past 2^53 land on the same value. The string is parsed to a bigint here and
 * stays one into `recordChainTender`, which writes it to a `numeric` column as a decimal string for
 * the same reason.
 */
export type RecordInput = {
  requestId: string;
  rfqId: string;
  tenderId: string | null;
  txHash: string;
  /**
   * The manifest root the transaction actually committed, so this action can check afterwards
   * whether it is still the current one. See `checkCommitment`.
   */
  manifestRoot: string;
};

const DIGITS = /^(0|[1-9]\d{0,77})$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const MANIFEST_ROOT = /^0x[0-9a-fA-F]{64}$/;

/**
 * What the buyer is told when the committed version could not be checked at all.
 *
 * One sentence for two states — no readable version, and a read that failed — because they are the
 * same thing from where the buyer stands: the tender is published and recorded, and nobody can say
 * whether the version it committed to is still the current one. It does not claim a mismatch,
 * because none was established.
 */
const UNCHECKED =
  "This tender is published and recorded, and its pack versions could not be read back here, so nothing has checked whether it committed to the version that is current now. Keep the transaction hash and the root: nothing here records which version a tender committed to.";

/**
 * Did the tender commit to the version that is current *now*?
 *
 * The buyer's pack is read when the publish page renders and then sits in a form for as long as
 * the tab stays open. `issueAddendum` mints a new version in the same transaction as an amendment,
 * so a second administrator — or the same buyer in another tab — can escrow money against ordinal
 * 1's root while ordinal 2 is the pack suppliers are being shown. Every later bid prices against
 * ordinal 2 and cites its root, and the chain says something else, permanently.
 *
 * THIS DOES NOT CLOSE THE RACE, and nothing on this side of the transaction could: by the time
 * this runs the write has landed and the escrow is taken. What it does is make the mismatch
 * *known*. Nothing else in the product would ever surface it — `describeBinding` compares a bid's
 * presented root against `pack_versions` and never against the on-chain `metadataHash`, and
 * `chain_tenders` has no column for the committed root — so without this check a tender's claim
 * about what suppliers were asked to price could be the superseded one for ever, silently.
 *
 * Persisting the committed root (a `chain_tenders` column) and re-reading the current ordinal
 * immediately before signing are both better than this and both belong to the final review: one is
 * a migration and the other is a new round trip in the signing path. This is the half that fits
 * here, and it converts a permanent silent wrong statement into a reportable fact.
 *
 * IT CANNOT THROW, AND THAT IS LOAD-BEARING RATHER THAN TIDY. It runs after `recordChainTender` has
 * succeeded, inside the same `try`, so a read that failed here used to be caught by the outer
 * handler and returned as `{ ok: false, "we could not record the link" }` — about a link that *was*
 * recorded. The buyer was then shown "Published, but not recorded" and a "Record it now" button
 * whose retry would hit the unique constraint and refuse. A check that exists to prevent a false
 * statement cannot be allowed to produce one, so the read is caught here and reported as what it
 * is: the comparison did not happen.
 */
async function checkCommitment(
  userId: string,
  orgId: string,
  requestId: string,
  committed: string,
): Promise<string | undefined> {
  let versions: Awaited<ReturnType<typeof packVersions>>;
  try {
    versions = await packVersions(userId, orgId, requestId);
  } catch {
    // Deliberately not described to the buyer: the failure is ours, and what they need is the
    // consequence — the check did not happen — plus the two values nothing else records.
    return UNCHECKED;
  }
  const current = currentPackVersion(versions);
  if (current === null) return UNCHECKED;
  // Case-insensitively, because a `bytes32` encodes identically either way and the question is
  // whether the two name the same version, not how they were typed.
  if (current.manifestRoot.toLowerCase() === committed.toLowerCase()) return undefined;
  return `This tender committed to the pack root ${committed}, and version ${current.ordinal} (${current.manifestRoot}) is now the current one — an addendum was issued while the tender was being signed. The tender is published and the escrow is taken; what is wrong is only the chain's claim about which version suppliers were asked to price, and it cannot be amended. Bids will be priced against version ${current.ordinal}. Keep this message: nothing here records which version a tender committed to.`;
}

/**
 * Record which on-chain RFQ a request became.
 *
 * Administrator checked here against the Clerk session, the same shape as `profileAction`, and
 * again by the table's own policy against the membership row — the two can disagree while a webhook
 * is in flight and the database is the one that decides. The page that offers the control is
 * `requireOrgAdmin`-gated as well, and that is a courtesy to the reader rather than the control:
 * this check is what refuses a crafted call, which is the distinction `test/tenant.test.ts` exists
 * to keep.
 *
 * The chain and the registry are *not* taken from the caller. They are the deployment this build
 * targets, so a crafted call cannot record a link pointing at an arbitrary address and have the
 * audit surface render it as this organisation's tender.
 */
export async function recordPublishedRfqAction(input: RecordInput): Promise<RecordResult> {
  try {
    const tenant = await sessionTenant();
    if (!tenant) return { ok: false, error: "you are not signed in to an organization" };
    const { has } = await auth();
    if (!has({ role: "org:admin" })) {
      return { ok: false, error: "only an organisation administrator can publish a tender" };
    }
    if (!v2Contracts) {
      return {
        ok: false,
        error: `no V2 registry is deployed on chain ${CHAIN_ID}, so there is no tender to record`,
      };
    }
    if (!DIGITS.test(input.rfqId)) return { ok: false, error: "that is not an RFQ id" };
    if (input.tenderId !== null && !DIGITS.test(input.tenderId)) {
      return { ok: false, error: "that is not a qualification period" };
    }
    if (!TX_HASH.test(input.txHash)) return { ok: false, error: "that is not a transaction hash" };
    if (!MANIFEST_ROOT.test(input.manifestRoot)) {
      return { ok: false, error: "that is not a pack manifest root" };
    }

    await recordChainTender(tenant.userId, tenant.orgId, {
      requestId: input.requestId,
      chainNamespace: "eip155",
      chainId: CHAIN_ID,
      registry: v2Contracts.QualifiedRFQRegistryV2,
      rfqId: BigInt(input.rfqId),
      tenderId: input.tenderId === null ? null : BigInt(input.tenderId),
      txHash: input.txHash,
    });

    const base = `/app/${tenant.orgSegment}`;
    revalidatePath(`${base}/requests/${input.requestId}`);
    // The audit surface's claim about this request changes the moment a link exists.
    revalidatePath(`${base}/audit`);
    revalidatePath(`${base}/audit/${input.requestId}`);

    // After the recording, not before: the link is the fact worth keeping. `checkCommitment` is
    // total — it catches its own read — so a database that fails here cannot turn a recorded link
    // into "we could not record the link", which is what this comment used to claim it prevented
    // while the code did the opposite.
    return {
      ok: true,
      staleCommitment: await checkCommitment(
        tenant.userId,
        tenant.orgId,
        input.requestId,
        input.manifestRoot,
      ),
    };
  } catch (e) {
    // A ChainTenderError is a sentence about this request — already recorded, or not yours to
    // record — and worth showing. Anything else is ours and is not described to the caller.
    return {
      ok: false,
      error: e instanceof ChainTenderError ? e.message : "we could not record the link",
    };
  }
}
