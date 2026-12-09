import { CHAIN_ID } from "@/lib/chain";
import { publicClient } from "@/lib/rfq";
import { liveLink } from "@/lib/v2/bidTender";
import { publicChainTenders } from "@sealedrfq/db/publicPack";
import { RFQRegistryAbi } from "@sealedrfq/shared";
import type { Hex } from "viem";

/**
 * Whether a publicly-advertised tender requires a Concordium qualification before it takes a bid.
 *
 * WHY THIS IS READ ON A PAGE WITH NO ACCOUNT. The notice told a supplier the outcome and never the
 * steps. The buyer's scope prose on the gated demo tender says the contract "refuses a commit from
 * an address holding no current qualification" — true, and useless on its own, because nothing on
 * the page said how to stop being that address. A supplier who reads only this page learns they
 * will be refused and not what to do about it, which is the same failure as a form that validates
 * on submit and never labels its fields.
 *
 * READ FROM THE CHAIN, NEVER FROM THE PROSE. The scope text is something a buyer typed; the gate is
 * `requiresQualification` on the registry, and those can disagree. A buyer who armed the gate and
 * forgot to mention it would otherwise get a notice that promises open bidding, and a buyer who
 * described a gate they never armed would get one that turns suppliers away for nothing. The
 * sentence on the page is only allowed to be as true as the contract.
 *
 * SEPARATE FROM `readBuyerRecord`, WHICH ALSO READS `getRFQ`. One more round trip, on purpose: that
 * one needs the agent, and the agent being down must not be able to hide the steps. A track record
 * is an extra, and instructions a supplier needs in order to bid at all are not.
 *
 * NULL IS "WE COULD NOT TELL", AND IT IS NOT `false`. A tender not yet on chain, one on another
 * network, a registry that would not answer: the caller shows nothing rather than asserting an open
 * tender. Claiming a gate that is not there turns suppliers away; claiming none where there is one
 * sends them to a revert. Between an understatement and a false statement this takes the first,
 * which is also the page's behaviour before this existed.
 */
export type BidGate = {
  /** The tender's id on the registry, so the notice can name what a reader would check. */
  rfqId: bigint;
  /** True when the registry will refuse a commit from an address with no current qualification. */
  gated: boolean;
};

export async function readBidGate(requestId: string): Promise<BidGate | null> {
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
    return { rfqId: link.rfqId, gated: Boolean(rfq.requiresQualification) };
  } catch (e) {
    console.error("whether this tender is gated could not be read from the registry", e);
    return null;
  }
}
