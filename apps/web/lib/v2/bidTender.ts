import { CHAIN_ID, contracts } from "@/lib/chain";
import { PHASES, type Phase, publicClient } from "@/lib/rfq";
import { generateTerms } from "@/lib/terms";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { termsHashOf } from "@/lib/v2/bidCommit";
import { CONCORDIUM_GATE_ABI } from "@/lib/v2/publishParams";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { AgenticCommerceAbi, RFQRegistryAbi } from "@sealedrfq/shared";
import { type Hex, formatUnits } from "viem";

/**
 * The tender a bid is placed into, read from the chain, plus the terms that bid is placed under.
 *
 * ONE FUNCTION, CALLED TWICE, AND THAT IS THE REASON IT IS A FUNCTION. The bid page renders the
 * terms and hashes them so the bidder can accept them; the server action that records what the bid
 * answered has to know what those terms were, because a terms hash a browser supplies is a terms
 * hash a browser could invent. Generating them in one place is what makes the action able to check
 * rather than believe.
 *
 * THE FACTS COME FROM THE CHAIN AND NOT FROM THE WORKSPACE. The budget, the deposit, the windows
 * and the retention are fixed in `RFQParams` when the tender is created and cannot be moved
 * afterwards, so the clauses `generateTerms` writes about them describe what the escrow will
 * actually do. Reading them out of the workspace's own tables instead would let the prose and the
 * contract drift, which is the exact failure `lib/terms.ts` exists to prevent.
 *
 * THE REGISTRY ADDRESS COMES FROM THE RECORDED LINK, not from `lib/chain.ts`'s V1 deployment. A
 * tender published by this workspace lives on whichever registry `chain_tenders` recorded — in
 * practice the qualification-gated V2 one — and reading `getRFQ` from a different address would
 * answer about a different tender or about nothing at all.
 *
 * EVERY REFUSAL IS ITS OWN SENTENCE, because they send a bidder to three different places: there is
 * no tender yet (ask the buyer), the tender is on another network (change this build), or the chain
 * would not answer (try again).
 */

export const NO_CHAIN_TENDER_SAY =
  "This request has not been published as an on-chain tender, or the workspace holds no record of which one it became, so there is nothing here to bid into yet.";
export const OTHER_CHAIN_SAY =
  "The tender recorded for this request is on a different network from the one this build talks to, so its bidding cannot be offered here.";
export const TENDER_UNREADABLE_SAY =
  "The tender's own state could not be read from the chain just now, so no bid is offered. Those figures decide what the contract will accept and are not guessed at. Try again in a moment.";
export const QUALIFICATION_UNREADABLE_SAY =
  "Whether your wallet is qualified for this tender could not be read from the chain just now, so no bid is offered. That is a statement about this check and not about your qualification.";

export type BidTender = {
  rfqId: bigint;
  registry: Hex;
  chainId: number;
  phase: Phase;
  bidMode: "open" | "sealed";
  requiresProposal: boolean;
  /** The deposit each bid posts, in USDC's own six-decimal units. */
  depositAmount: bigint;
  /** The longest delivery a bid may offer; `RFQRegistry` reverts past it. */
  deliveryWindow: number;
  /** The manifest root this tender committed to on chain, for display beside the pack's. */
  metadataHash: Hex;
  /** Whether this tender gates bidding on a Concordium qualification. */
  requiresConcordium: boolean;
  /** The terms this bid is placed under, and the hash `bid_bindings.terms_hash` records. */
  terms: string;
  termsHash: Hex;
};

export type BidTenderRead = { ok: true; tender: BidTender } | { ok: false; say: string };

/**
 * The link to read, when a request has more than one.
 *
 * `chain_tenders` admits a second row for the same request on a *different* registry, which
 * `recordChainTender` documents as how a mistaken row is superseded. The newest recording is
 * therefore the live one, and `chainTendersForRequest` returns them oldest first.
 */
export function liveLink<T>(links: ReadonlyArray<T>): T | undefined {
  return links[links.length - 1];
}

export async function readBidTender(
  userId: string,
  orgId: string,
  requestId: string,
  request: { type: string },
): Promise<BidTenderRead> {
  const link = liveLink(await chainTendersForRequest(userId, orgId, requestId));
  if (!link) return { ok: false, say: NO_CHAIN_TENDER_SAY };
  if (link.chainNamespace !== "eip155" || link.chainId !== CHAIN_ID) {
    return { ok: false, say: OTHER_CHAIN_SAY };
  }
  const registry = link.registry as Hex;

  try {
    const [rfq, phase, milestones, platformFeeBps] = await Promise.all([
      publicClient.readContract({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "getRFQ",
        args: [link.rfqId],
      }),
      publicClient.readContract({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "phase",
        args: [link.rfqId],
      }),
      publicClient.readContract({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "milestoneBps",
        args: [link.rfqId],
      }),
      // READ HERE AND NOT THROUGH `getPlatformFeeBps`, which answers 0 on a failed read. That is
      // the right answer for a board that only displays the figure, and the wrong one here: this
      // task made the platform fee part of the terms the bidder ACCEPTS and part of
      // `bid_bindings.terms_hash`, so a fee that could not be read is a tender whose terms are not
      // known. Inside this try, a failed read is `TENDER_UNREADABLE_SAY` — a refusal, not a zero.
      publicClient.readContract({
        address: contracts.AgenticCommerce,
        abi: AgenticCommerceAbi,
        functionName: "platformFeeBP",
      }),
    ]);

    // A V1 registry has no `requiresConcordium` at all, and a call to a function it does not have
    // reverts. That is "not gated", which is the truth about a V1 tender, so it is not a refusal.
    let requiresConcordium = false;
    try {
      requiresConcordium = await publicClient.readContract({
        address: registry,
        abi: CONCORDIUM_GATE_ABI,
        functionName: "requiresConcordium",
        args: [link.rfqId],
      });
    } catch {
      requiresConcordium = false;
    }

    const terms = generateTerms({
      mode: request.type === "RFP" ? "RFP" : "RFQ",
      budget: formatUnits(rfq.budget, 6),
      deposit: formatUnits(rfq.depositAmount, 6),
      // The stake as a percentage of the budget, which is what the clause states. The contract
      // stores the amount and the bps were not kept, so it is derived from the two amounts.
      stakePct:
        rfq.budget === 0n ? "0" : ((Number(rfq.buyerStake) / Number(rfq.budget)) * 100).toFixed(2),
      retentionPct: (Number(rfq.retentionBps) / 100).toString(),
      milestones: [...milestones].map((bps) => (Number(bps) / 100).toString()).join(","),
      deliverySec: Number(rfq.deliveryWindow),
      acceptSec: Number(rfq.acceptanceWindow),
      platformFeeBps: Number(platformFeeBps),
      // Line items live in the document pack and not in the tender, so the clause omits the count
      // rather than claiming one. `generateTerms` drops the phrase entirely at zero.
      lineItemCount: 0,
    });

    return {
      ok: true,
      tender: {
        rfqId: link.rfqId,
        registry,
        chainId: link.chainId,
        phase: PHASES[Number(phase)] ?? "None",
        bidMode: Number(rfq.bidMode) === 1 ? "open" : "sealed",
        requiresProposal: rfq.requiresProposal,
        depositAmount: rfq.depositAmount,
        deliveryWindow: Number(rfq.deliveryWindow),
        metadataHash: rfq.metadataHash,
        requiresConcordium,
        terms,
        termsHash: termsHashOf(terms),
      },
    };
  } catch (e) {
    console.error("the tender a bid would go into could not be read", e);
    return { ok: false, say: TENDER_UNREADABLE_SAY };
  }
}

/**
 * Whether this wallet may bid on this tender, by the qualifier the tender actually gates on.
 *
 * Three answers, because a failed read is not a statement about the supplier: an ungated tender
 * qualifies everyone, a gated one asks `ConcordiumQualifier.isQualified`, and a read that did not
 * answer is reported as unreadable so the page can say so rather than telling a qualified supplier
 * to go and prove themselves again.
 *
 * The tender's own RFQ id is the qualification's scope, which is what `requireConcordium` sets and
 * what `purposeFor` binds a proof to.
 */
export async function bidderQualified(
  tender: BidTender,
  bidder: Hex | null,
): Promise<{ qualified: boolean } | { unreadable: true }> {
  if (!tender.requiresConcordium) return { qualified: true };
  if (!bidder) return { qualified: false };
  const qualifier = v2Contracts?.ConcordiumQualifier;
  // A gated tender with no qualifier address in this build cannot be checked, and the contract
  // itself fails closed on the same condition.
  if (!qualifier) return { unreadable: true };
  try {
    const ok = await publicClient.readContract({
      address: qualifier,
      abi: QUALIFIER_ABI,
      functionName: "isQualified",
      args: [bidder, tender.rfqId],
    });
    return { qualified: ok };
  } catch (e) {
    console.error("the bidder's qualification could not be read", e);
    return { unreadable: true };
  }
}

/** `ConcordiumQualifier.isQualified`, the view the registry's own screening calls. */
const QUALIFIER_ABI = [
  {
    type: "function",
    name: "isQualified",
    inputs: [
      { name: "bidder", type: "address" },
      { name: "tenderId", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
    stateMutability: "view",
  },
] as const;
