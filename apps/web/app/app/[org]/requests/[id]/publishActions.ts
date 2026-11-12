"use server";

import { CHAIN_ID } from "@/lib/chain";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { ChainTenderError, recordChainTender } from "@sealedrfq/db/chainTenders";
import { revalidatePath } from "next/cache";

export type RecordResult = { ok: true } | { ok: false; error: string };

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
};

const DIGITS = /^(0|[1-9]\d{0,77})$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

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
    return { ok: true };
  } catch (e) {
    // A ChainTenderError is a sentence about this request — already recorded, or not yours to
    // record — and worth showing. Anything else is ours and is not described to the caller.
    return {
      ok: false,
      error: e instanceof ChainTenderError ? e.message : "we could not record the link",
    };
  }
}
