import { CHAIN_ID } from "@/lib/chain";
import { type TrackRecord, agent } from "@/lib/agent";
import { publicClient } from "@/lib/rfq";
import { liveLink } from "@/lib/v2/bidTender";
import { publicChainTenders } from "@sealedrfq/db/publicPack";
import { RFQRegistryAbi } from "@sealedrfq/shared";
import type { Hex } from "viem";

/**
 * The buying organisation's own settlement record, for the public notice of their tender.
 *
 * WHY IT GOES ON A PAGE STRANGERS READ. This is the half of a track record no incumbent registry
 * has, and the reason is structural: a registry that is not in the payment path cannot observe
 * payment behaviour. This system holds the money, so it can — and the moment that signal is worth
 * anything is while a supplier is deciding whether to spend a deposit, which is exactly when they
 * are reading the notice.
 *
 * WITHHOLDING IT WOULD WITHHOLD NOTHING, which is the decisive argument rather than a convenience.
 * Every figure is derived from a public chain: `RFQCreated` carries the buyer's address, the adapter
 * emits every acceptance and every auto-release, and anyone can index them. Leaving the record off
 * the page would not protect the buyer; it would only make the platform look as though it were
 * shielding them.
 *
 * THE TWO ACCEPTANCE PATHS ARE NEVER SUMMED, and that constraint is why this module exists rather
 * than the page calling `agent.record` directly — it is the one place to say so once. `autoRelease`
 * is permissionless and the clock pays the supplier on the buyer's silence, so "the supplier got
 * paid" is not evidence the buyer did anything. A single latency figure would rank a buyer who never
 * reads their mail alongside one who inspects and accepts the same day.
 *
 * NULL FOR EVERY FAILURE, because a public notice must not break over a record. No published
 * tender, a tender on another chain, a registry that would not answer, an agent that is down: the
 * notice is about the tender and the record is an extra, so its absence shows nothing rather than
 * showing an error. An absent record is NOT reported as a clean one — a buyer with no history and a
 * buyer whose history could not be read must not look alike, which is what `n` on every figure is
 * for.
 */
export type BuyerRecord = {
  /** The address that created the tender and escrowed the budget. The record's own key. */
  buyer: Hex;
  record: TrackRecord;
  /** Tenders this buyer has posted. The denominator every count below is read against. */
  posted: number;
};

export async function readBuyerRecord(requestId: string): Promise<BuyerRecord | null> {
  const link = liveLink(await publicChainTenders(requestId));
  if (!link) return null;
  if (link.chainNamespace !== "eip155" || link.chainId !== CHAIN_ID) return null;

  try {
    const rfq = await publicClient.readContract({
      address: link.registry as Hex,
      abi: RFQRegistryAbi,
      functionName: "getRFQ",
      args: [link.rfqId],
    });
    const record = await agent.record(rfq.buyer);
    return { buyer: rfq.buyer, record, posted: record.asBuyer.rfqsPosted };
  } catch (e) {
    console.error("the buyer's settlement record could not be read", e);
    return null;
  }
}

/**
 * Whether this record says anything at all yet.
 *
 * THE SAMPLE IS TINY AND SELF-SELECTED AND THE SURFACE HAS TO ADMIT IT. A settlement record exists
 * only for an awarded tender that reached a milestone, and at the time of writing no tender in this
 * system has completed end to end — so every payment figure is legitimately zero. A reader shown
 * "milestones accepted: 0" should be told that the denominator is 0 too, rather than left to read it
 * as a buyer who refuses to pay.
 */
export function hasSettlementHistory(r: TrackRecord): boolean {
  const b = r.asBuyer;
  return (
    b.milestonesAcceptedOnTime + b.milestonesLeftToAutoRelease + b.receiptsConfirmed > 0 ||
    b.rejectionsDisputed + b.rejectionsUnchallenged > 0
  );
}
