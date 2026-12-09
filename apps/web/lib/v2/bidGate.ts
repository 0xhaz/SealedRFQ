import { CHAIN_ID } from "@/lib/chain";
import { publicClient } from "@/lib/rfq";
import { liveLink } from "@/lib/v2/bidTender";
import { CONCORDIUM_GATE_ABI } from "@/lib/v2/publishParams";
import { publicChainTenders } from "@sealedrfq/db/publicPack";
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
 * a mapping on the registry, and those can disagree. A buyer who armed the gate and forgot to
 * mention it would otherwise get a notice that promises open bidding, and a buyer who described a
 * gate they never armed would get one that turns suppliers away for nothing. The sentence on the
 * page is only allowed to be as true as the contract.
 *
 * AND IT IS `requiresConcordium`, NOT THE `requiresQualification` FIELD ON THE STRUCT. Both exist
 * on this deployment and they are not the same flag. The struct's is V1's, carried forward and
 * false on every live tender; the V2 gate the qualifier actually enforces is a separate mapping
 * `requiresConcordium[rfqId]`, set by the buyer's own `requireConcordium` call after publication.
 * The first version of this file read the struct field, and the panel stayed hidden on a tender
 * that is gated — a wrong answer that looked exactly like a correct one, since "not gated" renders
 * as nothing at all. `lib/v2/bidTender.ts` reads the same mapping for the bid page, so the notice
 * and the form now agree by construction rather than by coincidence.
 *
 * A REVERT IS "NOT GATED", AND ONLY HERE. A V1 registry has no such function and a call to one it
 * does not have reverts; that is the truth about a V1 tender rather than a failure, and it is the
 * one case below that is allowed to answer false instead of null.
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
    const gated = await publicClient.readContract({
      address: link.registry as Hex,
      abi: CONCORDIUM_GATE_ABI,
      functionName: "requiresConcordium",
      args: [link.rfqId],
    });
    return { rfqId: link.rfqId, gated: Boolean(gated) };
  } catch (e) {
    /*
     * Two causes, one answer. A V1 registry has no `requiresConcordium` and reverts, which means
     * ungated; an RPC that would not answer means unknown. Neither can be told from the other here
     * without parsing an error string, and both lead to the same rendering — no panel — so this
     * returns null rather than inventing a distinction it cannot support.
     */
    console.error("whether this tender is gated could not be read from the registry", e);
    return null;
  }
}
