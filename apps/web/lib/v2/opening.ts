import { agent } from "@/lib/agent";
import { CHAIN_ID } from "@/lib/chain";
/**
 * The opening of a sealed tender, as the buyer who called it is entitled to see it.
 *
 * WHY THIS IS A READ AND NOT A PAGE. Every figure here decides what a transaction will do: the
 * stored status decides whether a deposit can be settled, the reveal count decides whether an
 * award can be made at all, and the evaluation hash is the only value the registry will accept an
 * award against. A page that guessed any of them would offer a buyer a transaction that reverts, so
 * they are read, and a read that fails is reported as a failure rather than defaulted to a zero.
 *
 * THE BIDDERS COME FROM EVENTS, BECAUSE THE CONTRACT KEEPS NO ARRAY TO LOOP OVER — an unbounded
 * loop over bidders is how an escrow contract gets bricked, so `RFQBase` stores bids in a mapping
 * and `IRFQRegistry` says so. `lib/rfq.ts`'s `getBidders` walks BACKWARDS from the chain head for
 * up to forty chunks, which is right for a board that has no idea when a tender opened. This
 * surface does know: `chain_tenders` recorded the transaction that created the tender, so the scan
 * starts at that transaction's own block and walks FORWARDS. Nothing before the tender existed can
 * hold a bid on it, so every chunk that scan reads is a chunk that might contain one.
 *
 * BOTH BID EVENTS ARE READ, not just `BidCommitted`. An open tender publishes each bid as it
 * arrives through `BidPlaced` and never emits a commitment, so a scan for commitments alone finds
 * nothing on exactly the tenders whose bids are already public. `bidMode` is on the RFQ and this
 * does not consult it: asking for both events costs one extra filtered query per chunk and cannot
 * be wrong about a mode, which is a better trade than a branch nobody will test.
 *
 * A BID IS JOINED TO A COMPANY THROUGH ITS TRANSACTION, AND NOT THROUGH THIS DATABASE. A bid is an
 * address; a binding is an organisation. A reverse lookup from address to company is the obvious
 * bridge and `orgWallet.ts` documents at length why this schema refuses to hold one —
 * `app.org_live_wallet_kind` answers only about an address the caller already named, precisely so
 * that nobody can enumerate a rival's wallets. So the bridge is the chain instead: 0039 returns
 * `bid_bindings.commit_tx`, that transaction has one sender, and the sender is the address the
 * registry recorded the bid under. The buyer learns which opened price priced which pack version,
 * and no wallet becomes discoverable through a tender its owner did not bid on.
 *
 * THE JOIN IS A CLAIM AND IS PRESENTED AS ONE. Nobody checks, at the time a binding is written, that
 * the transaction it names exists, succeeded, or went anywhere near this tender. So all three are
 * checked HERE and travel as separate facts — the sender, whether the transaction reached this
 * registry, and whether it succeeded — because a binding pointing at a reverted transaction or at
 * some other contract is a different thing from one that cannot be read at all, and a page that
 * collapsed them would tell a buyer a bidder's record was missing when it was wrong. A bidder who
 * names somebody else's transaction attributes their own pack version and accepted terms to another
 * address, which is a statement against their own interest; the hash is public either way.
 */
import { PHASES, type Phase, publicClient } from "@/lib/rfq";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { liveLink } from "@/lib/v2/bidTender";
import { type Binding, type BindingVersion, describeBinding } from "@/lib/v2/packBinding";
import { type BidBinding, bindingsForOpening } from "@sealedrfq/db";
import { type ChainTender, chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { packVersions } from "@sealedrfq/db/packs";
import { ProcurementPolicyAbi, RFQRegistryAbi } from "@sealedrfq/shared";
import type { Hex } from "viem";

export const NO_TENDER_SAY =
  "This request has not been published as an on-chain tender, or the workspace holds no record of which one it became, so there is no opening to show.";
export const OTHER_CHAIN_SAY =
  "The tender recorded for this request is on a different network from the one this build talks to, so its opening cannot be shown here.";
export const UNREADABLE_SAY =
  "The tender's own state could not be read from the chain just now. Every figure on this page decides what a transaction will do, so none of them is guessed at. Try again in a moment.";

/** The deposit states `IRFQRegistry.DepositState` defines, in its own order. */
export const DEPOSIT_STATES = ["None", "Held", "Refunded", "RolledOver", "Forfeited"] as const;
export type DepositState = (typeof DEPOSIT_STATES)[number];

export type OpenedBid = {
  bidder: Hex;
  /** True once the bidder has opened their bid; a sealed bid's price reads zero and means nothing. */
  revealed: boolean;
  commitHash: Hex;
  /** Six-decimal USDC, as the registry holds it. Meaningless unless `revealed`. */
  price: bigint;
  deliverySeconds: number;
  proposalHash: Hex;
  deposit: DepositState;
  /** How this bid arrived: an open tender publishes it, a sealed one commits it. */
  arrived: "committed" | "placed";
  /**
   * The binding this bid's own commitment transaction was named by, or null when no company claimed
   * it. Null is not a finding about the bidder: a bid sent straight to the contract records nothing,
   * and the register does not open until the pack's closing date has passed.
   */
  binding: OpeningBinding | null;
};

/**
 * One company's record of what its bid answered, with the address its own transaction came from.
 *
 * FOUR SEPARATE FACTS ABOUT THE CLAIM, because they fail independently and send a reader to
 * different places. `bidder` is null when the named transaction could not be read at all — a
 * malformed hash, a transaction on another chain, an RPC that would not answer. `sentToRegistry`
 * false means it was read and went somewhere other than this tender's registry. `succeeded` false
 * means it reverted, so whatever it was it committed nothing. Only all three together make the
 * binding's own statement about which bid it belongs to worth acting on.
 */
export type OpeningBinding = BidBinding & {
  verdict: Binding;
  bidder: Hex | null;
  sentToRegistry: boolean;
  succeeded: boolean;
};

export type Opening = {
  rfqId: bigint;
  registry: Hex;
  chainId: number;
  link: ChainTender;

  /**
   * The address that created the tender and escrowed the budget. `award` accepts it or an AWARDER;
   * `cancelRFQ` accepts only it. A page that did not know it could not tell a buyer signed in with
   * the wrong wallet why the registry refused them.
   */
  buyer: Hex;

  phase: Phase;
  /** The STORED status is Open. What `settleDeposit` and `closeNoAward` actually read. */
  statusOpen: boolean;

  bidDeadline: number;
  revealDeadline: number;
  awardDeadline: number;
  /** The chain's own clock, not this server's. Every window on this page is measured against it. */
  chainNow: number;

  budget: bigint;
  buyerStake: bigint;
  depositAmount: bigint;
  bidMode: "open" | "sealed";
  requiresProposal: boolean;
  deliveryWindow: number;
  /** The rubric the award must be made against; `award` takes it and the policy compares it. */
  rubricHash: Hex;
  metadataHash: Hex;

  commitCount: number;
  revealCount: number;
  lowestRevealed: bigint;
  secondLowestRevealed: bigint;

  winner: Hex;
  awardPrice: bigint;
  evaluationHash: Hex;

  bids: ReadonlyArray<OpenedBid>;
  /**
   * Whether the scan found as many bids as the contract counts. False means the list below this
   * page is INCOMPLETE and says so — a truncated list presented as the full field of bidders is
   * the one failure mode of an event scan that a buyer cannot detect for themselves.
   */
  bidsComplete: boolean;

  /** `ProcurementPolicy.minRevealedBids`, or null when the policy could not be read. */
  minRevealedBids: number | null;

  bindings: ReadonlyArray<OpeningBinding>;
  versions: ReadonlyArray<BindingVersion>;

  evaluation: Awaited<ReturnType<typeof agent.evaluation>>;
  /** Whether the agent answered at all. An unreachable agent reports nothing evaluated. */
  agentReachable: boolean;
};

export type OpeningRead = { ok: true; opening: Opening } | { ok: false; say: string };

/** Arc's RPC rejects `eth_getLogs` spans wider than ~5k blocks (measured 2026-09-20). */
const LOG_CHUNK = 5_000n;
/**
 * The scan's budget, in chunks. 48 × 5k is 240k blocks — at Arc's measured ~1.8 blocks a second
 * that is about a day and a half of chain either side of the publication, which covers any tender
 * whose bidding window a buyer would be opening by hand. Past it the page says the list is short
 * rather than scanning forever: `bidsComplete` is the honest answer and the agent's indexer, which
 * keeps the whole history, is the answer that scales.
 */
const MAX_CHUNKS = 48;

async function biddersOf(
  registry: Hex,
  rfqId: bigint,
  /** The block that created the tender, or null when the creating transaction could not be read. */
  createdAt: bigint | null,
  expected: number,
): Promise<{ bidders: Map<Hex, "committed" | "placed">; complete: boolean }> {
  const bidders = new Map<Hex, "committed" | "placed">();
  if (expected <= 0) return { bidders, complete: true };

  const latest = await publicClient.getBlockNumber();

  /** One window, both bid events. Returns nothing; it fills `bidders`. */
  const window = async (from: bigint, to: bigint) => {
    const [committed, placed] = await Promise.all([
      publicClient.getContractEvents({
        address: registry,
        abi: RFQRegistryAbi,
        eventName: "BidCommitted",
        args: { rfqId },
        fromBlock: from,
        toBlock: to,
      }),
      publicClient.getContractEvents({
        address: registry,
        abi: RFQRegistryAbi,
        eventName: "BidPlaced",
        args: { rfqId },
        fromBlock: from,
        toBlock: to,
      }),
    ]);
    for (const log of committed) if (log.args.bidder) bidders.set(log.args.bidder, "committed");
    for (const log of placed) if (log.args.bidder) bidders.set(log.args.bidder, "placed");
  };

  // The contract's own counter is the authority on how many bids there are, so either scan stops
  // the moment it agrees with it rather than reading the rest of the chain for nothing.
  const found = () => bidders.size >= expected;

  if (createdAt !== null) {
    // FORWARDS FROM THE CREATING BLOCK. Nothing before the tender existed can hold a bid on it, so
    // every window this reads is a window that might contain one, and the first is where a bid on a
    // short tender almost always is.
    let from = createdAt;
    for (let i = 0; i < MAX_CHUNKS && from <= latest; i++) {
      const end = from + LOG_CHUNK - 1n;
      const to = end > latest ? latest : end;
      await window(from, to);
      if (found()) return { bidders, complete: true };
      if (to === latest) break;
      from = to + 1n;
    }
    return { bidders, complete: found() };
  }

  /*
   * BACKWARDS FROM THE HEAD, and this branch is not a stylistic alternative — it is the only
   * direction that is safe when the starting block is unknown.
   *
   * An earlier version fell back to block 0 and kept scanning forwards, which sounds conservative
   * and is useless: 48 windows from genesis is the first 240k blocks of the chain, and at Arc's
   * ~1.8 blocks a second the bids on any live tender are millions of blocks past them. Measured
   * against the seeded fixture it spent 32 seconds and 48 round-trips to find none of a tender's
   * one bid. `lib/rfq.ts`'s `getBidders` carries the same lesson in its own comment, having once
   * estimated the starting block from an assumed block rate that was wrong by six times and
   * therefore begun the scan BEHIND the commits it was looking for.
   *
   * The head always exists and recent blocks are where a tender being opened by hand lives, so a
   * backwards scan degrades to "the oldest bids may be missing", which `bidsComplete` reports,
   * rather than to "no bids exist", which it would have asserted.
   */
  let hi = latest;
  for (let i = 0; i < MAX_CHUNKS; i++) {
    const lo = hi >= LOG_CHUNK ? hi - LOG_CHUNK + 1n : 0n;
    await window(lo, hi);
    if (found()) return { bidders, complete: true };
    if (lo === 0n) break;
    hi = lo - 1n;
  }
  return { bidders, complete: found() };
}

/**
 * Who sent the transaction a binding names, and whether that transaction is what it claims to be.
 *
 * THE RECEIPT AND NOT THE TRANSACTION, because the receipt answers the third question too. A
 * binding naming a transaction that reverted points at something that committed nothing, and
 * `getTransaction` would hand back a sender for it without a word — which is how a page comes to
 * attribute a pack version to a bid that was never placed.
 *
 * EVERY FAILURE IS THE SAME ANSWER HERE AND IS TOLD APART BY THE CALLER'S OWN FIELDS. `commit_tx`
 * is free text as far as 0038's CHECK is concerned — non-blank and nothing more — so a value that
 * is not a transaction hash at all reaches viem and throws before any network call. That is not an
 * error in this read and must not fail the page: it is the binding being wrong about itself.
 */
async function commitClaim(
  tx: string,
  registry: Hex,
): Promise<{ bidder: Hex | null; sentToRegistry: boolean; succeeded: boolean }> {
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash: tx as Hex });
    return {
      bidder: receipt.from,
      sentToRegistry: (receipt.to ?? "0x").toLowerCase() === registry.toLowerCase(),
      succeeded: receipt.status === "success",
    };
  } catch (e) {
    console.error("the transaction a bid binding names could not be read", tx, e);
    return { bidder: null, sentToRegistry: false, succeeded: false };
  }
}

export async function readOpening(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<OpeningRead> {
  const link = liveLink(await chainTendersForRequest(userId, orgId, requestId));
  if (!link) return { ok: false, say: NO_TENDER_SAY };
  if (link.chainNamespace !== "eip155" || link.chainId !== CHAIN_ID) {
    return { ok: false, say: OTHER_CHAIN_SAY };
  }
  const registry = link.registry as Hex;
  const rfqId = link.rfqId;

  // The two reads that need no chain, started first so they overlap the chain round-trips. Neither
  // can fail the page: a request with no published pack has no versions, and a tender still open
  // for bidding has no bindings by `app.bid_bindings_at_opening`'s own time condition.
  const sideReads = Promise.all([
    packVersions(userId, orgId, requestId),
    bindingsForOpening(userId, orgId, requestId).catch(() => [] as ReadonlyArray<BidBinding>),
  ]);

  try {
    const [rfq, phaseIndex, block] = await Promise.all([
      publicClient.readContract({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "getRFQ",
        args: [rfqId],
      }),
      publicClient.readContract({
        address: registry,
        abi: RFQRegistryAbi,
        functionName: "phase",
        args: [rfqId],
      }),
      // THE CHAIN'S CLOCK AND NOT THIS SERVER'S. `_phase` is derived from `block.timestamp`, so a
      // countdown measured against the host's clock disagrees with the contract by whatever the
      // host's drift is — and the one moment it matters is the minute either side of a deadline.
      publicClient.getBlock({ blockTag: "latest" }),
    ]);

    // `IRFQRegistry.Status`: None, Open, Awarded, NoAward, Cancelled. Open is 1.
    const statusOpen = Number(rfq.status) === 1;

    /*
     * The policy's floor on opened bids, read rather than assumed, and NULL rather than zero when
     * it cannot be read. Zero would mean "every tender is awardable", which is the reassuring
     * answer and the wrong one: `checkAward` would still refuse. `openingPlan` treats null as "not
     * confirmed" and says so.
     */
    let minRevealedBids: number | null = null;
    const policyAddress = v2Contracts?.reused.ProcurementPolicy;
    if (policyAddress) {
      try {
        const policy = await publicClient.readContract({
          address: policyAddress,
          abi: ProcurementPolicyAbi,
          functionName: "policy",
        });
        minRevealedBids = Number(policy.minRevealedBids);
      } catch (e) {
        console.error("the procurement policy's minimum opened bids could not be read", e);
      }
    }

    // Where the scan starts: the block that carried the creating transaction. NULL, and not zero,
    // when that receipt cannot be read — `biddersOf` then scans backwards from the head, which is
    // the only direction that cannot begin somewhere no bid can be.
    let createdAt: bigint | null = null;
    try {
      const receipt = await publicClient.getTransactionReceipt({ hash: link.txHash as Hex });
      createdAt = receipt.blockNumber;
    } catch (e) {
      console.error("the tender's creating transaction could not be located", e);
    }

    const { bidders, complete } = await biddersOf(
      registry,
      rfqId,
      createdAt,
      Number(rfq.commitCount),
    );

    const bids: Omit<OpenedBid, "binding">[] = await Promise.all(
      [...bidders].map(async ([bidder, arrived]) => {
        const bid = await publicClient.readContract({
          address: registry,
          abi: RFQRegistryAbi,
          functionName: "getBid",
          args: [rfqId, bidder],
        });
        return {
          bidder,
          arrived,
          revealed: bid.revealed,
          commitHash: bid.commitHash,
          price: bid.price,
          deliverySeconds: Number(bid.deliverySeconds),
          proposalHash: bid.proposalHash,
          deposit: DEPOSIT_STATES[Number(bid.deposit)] ?? "None",
        };
      }),
    );
    // Cheapest first, and the unopened ones last whatever their stored price says: a sealed bid's
    // `price` field is zero until it is revealed, so sorting on it alone would put every bid that
    // nobody has opened at the top of the list as though they were the best offers on the table.
    bids.sort((a, b) => {
      if (a.revealed !== b.revealed) return a.revealed ? -1 : 1;
      if (!a.revealed) return a.bidder.localeCompare(b.bidder);
      return a.price < b.price ? -1 : a.price > b.price ? 1 : 0;
    });

    const [versions, rawBindings] = await sideReads;
    const bindingVersions: BindingVersion[] = versions.map((v) => ({
      ordinal: v.ordinal,
      manifestRoot: v.manifestRoot,
    }));

    /*
     * THE JOIN. One receipt per binding, all in flight at once, and there are as many bindings as
     * there are bidding companies on one tender — the same order of magnitude as the `getBid` reads
     * above, not a scan.
     *
     * A BINDING IS MATCHED TO A BID ONLY WHEN ALL THREE OF ITS CLAIMS HOLD. A transaction that
     * could not be read names nobody; one sent to another contract says nothing about this tender;
     * one that reverted committed nothing. Any of those leaves the bid unjoined and the binding
     * listed on its own with the reason, which is what the page shows — the alternative is a page
     * that prints a company beside a price on the strength of a string a bidder typed.
     */
    const bindings: OpeningBinding[] = await Promise.all(
      rawBindings.map(async (b) => ({
        ...b,
        verdict: describeBinding(b.manifestRoot, bindingVersions),
        ...(await commitClaim(b.commitTx, registry)),
      })),
    );
    const byBidder = new Map<string, OpeningBinding>();
    for (const b of bindings) {
      if (b.bidder && b.sentToRegistry && b.succeeded) byBidder.set(b.bidder.toLowerCase(), b);
    }
    const joined: OpenedBid[] = bids.map((b) => ({
      ...b,
      binding: byBidder.get(b.bidder.toLowerCase()) ?? null,
    }));

    // The agent is asked in the same breath as its health, so "nothing evaluated" and "nobody
    // answered" can be told apart. They send a buyer to two different places.
    const [evaluation, health] = await Promise.all([
      agent.evaluation(Number(rfqId)),
      agent.health(),
    ]);

    return {
      ok: true,
      opening: {
        rfqId,
        registry,
        chainId: link.chainId,
        link,
        buyer: rfq.buyer,
        phase: PHASES[Number(phaseIndex)] ?? "None",
        statusOpen,
        bidDeadline: Number(rfq.bidDeadline),
        revealDeadline: Number(rfq.revealDeadline),
        awardDeadline: Number(rfq.awardDeadline),
        chainNow: Number(block.timestamp),
        budget: rfq.budget,
        buyerStake: rfq.buyerStake,
        depositAmount: rfq.depositAmount,
        bidMode: Number(rfq.bidMode) === 1 ? "open" : "sealed",
        requiresProposal: rfq.requiresProposal,
        deliveryWindow: Number(rfq.deliveryWindow),
        rubricHash: rfq.rubricHash,
        metadataHash: rfq.metadataHash,
        commitCount: Number(rfq.commitCount),
        revealCount: Number(rfq.revealCount),
        lowestRevealed: rfq.lowestRevealed,
        secondLowestRevealed: rfq.secondLowestRevealed,
        winner: rfq.winner,
        awardPrice: rfq.awardPrice,
        evaluationHash: rfq.evaluationHash,
        bids: joined,
        bidsComplete: complete,
        minRevealedBids,
        bindings,
        versions: bindingVersions,
        evaluation,
        agentReachable: health.ok,
      },
    };
  } catch (e) {
    console.error("the tender's opening could not be read", e);
    return { ok: false, say: UNREADABLE_SAY };
  }
}

/** How many bids still have a deposit the registry is holding. `openingPlan`'s input. */
export function depositsHeld(bids: ReadonlyArray<OpenedBid>): number {
  return bids.filter((b) => b.deposit === "Held").length;
}

/**
 * What the agent said, in the three states `openingPlan` distinguishes.
 *
 * REACHABILITY IS NOT FOLDED IN HERE, deliberately. `lib/agent.ts` swallows a failed read and
 * answers `evaluated: false`, so an unreachable agent and a tender nobody has evaluated arrive
 * identically — and they send a buyer to two different places. This function reports the weakest
 * claim either state supports, which is "no recommendation to award against", because that is what
 * decides whether `award` can be offered: the registry refuses an award with no anchored
 * recommendation whatever the reason there is none. `agentReachable` travels separately so the page
 * can say which of the two it is instead of telling a buyer to redo work that may already be done.
 */
export function recommendationOf(o: {
  evaluation: { evaluated: boolean; winner?: Hex | null; payloadHash?: Hex };
}): "none" | "no-winner" | "winner" {
  if (!o.evaluation.evaluated) return "none";
  // THE HASH IS PART OF HAVING A WINNER, not a detail of rendering one. `award` takes the
  // evaluation hash as an argument and the registry refuses the transaction unless an
  // AWARD_RECOMMENDATION is anchored under exactly it, so a recommendation naming a winner with no
  // anchor to award against cannot be awarded — and reporting it as "winner" would put a button on
  // the page whose transaction reverts `EvaluationNotAttested` every time it is pressed.
  if (!o.evaluation.winner || !o.evaluation.payloadHash) return "no-winner";
  return "winner";
}

/**
 * The live phase of a request's tender, and nothing more.
 *
 * SEPARATE FROM `readOpening` BECAUSE THE COST IS DIFFERENT BY AN ORDER OF MAGNITUDE. Opening a
 * tender means scanning the event log for bidders, which is up to forty-eight filtered `getLogs`
 * round-trips; knowing what phase a tender is in is three reads with no scan at all. The request
 * page wants the second and would be unusable with the first, and before this existed the phase
 * appeared NOWHERE in the product outside the supplier's own bid page — six phases on chain, two of
 * them visible, and a buyer who could not tell an awarded tender from one still taking bids.
 *
 * NULL FOR EVERY STATE THAT IS NOT A PHASE, and the caller shows nothing rather than guessing: no
 * recorded tender, a tender on another chain, a chain that would not answer. A badge reading
 * "None" because an RPC timed out is worse than no badge, because it is a claim.
 */
export type TenderState = {
  rfqId: bigint;
  phase: Phase;
  statusOpen: boolean;
  bidDeadline: number;
  revealDeadline: number;
  awardDeadline: number;
  chainNow: number;
};

export async function readTenderPhase(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<TenderState | null> {
  const link = liveLink(await chainTendersForRequest(userId, orgId, requestId));
  if (!link) return null;
  if (link.chainNamespace !== "eip155" || link.chainId !== CHAIN_ID) return null;

  try {
    const [rfq, phaseIndex, block] = await Promise.all([
      publicClient.readContract({
        address: link.registry as Hex,
        abi: RFQRegistryAbi,
        functionName: "getRFQ",
        args: [link.rfqId],
      }),
      publicClient.readContract({
        address: link.registry as Hex,
        abi: RFQRegistryAbi,
        functionName: "phase",
        args: [link.rfqId],
      }),
      publicClient.getBlock({ blockTag: "latest" }),
    ]);
    return {
      rfqId: link.rfqId,
      phase: PHASES[Number(phaseIndex)] ?? "None",
      statusOpen: Number(rfq.status) === 1,
      bidDeadline: Number(rfq.bidDeadline),
      revealDeadline: Number(rfq.revealDeadline),
      awardDeadline: Number(rfq.awardDeadline),
      chainNow: Number(block.timestamp),
    };
  } catch (e) {
    console.error("the tender's phase could not be read", e);
    return null;
  }
}

/**
 * One sentence on what a phase means for whoever is reading, and what moves it on.
 *
 * TWO AUDIENCES, NOT ONE, and the difference is not decoration: a buyer in the Reveal window is
 * waiting, and a supplier in it has something to lose. The `owner` flag picks which sentence, so
 * neither surface has to compose one from a phase name and hope.
 */
export function phaseSays(state: TenderState, owner: boolean): string {
  switch (state.phase) {
    case "Bidding":
      return owner
        ? "Bids are being sealed. Nobody — including you and including whoever operates this workspace — can read a sealed bid before the reveal window."
        : "Bidding is open. Your price is sealed in your own browser until you reveal it, and a bid you never reveal forfeits its deposit.";
    case "Reveal":
      return owner
        ? "Bidding has closed and bidders are opening their bids. No further bid can be placed."
        : "Bidding has closed. Open your bid before the reveal window ends or its deposit is forfeit to the buyer.";
    case "Award":
      return owner
        ? "Every bid that is going to be opened has been. The decision is yours, and the registry will not accept it without an anchored evaluation."
        : "The bids are open and the buyer is deciding. Nothing more is asked of you.";
    case "Awarded":
      return owner
        ? "Awarded, and the escrow has started. Deposits settle per bidder and nobody is paid until somebody sends them."
        : "This tender has been awarded. If you opened your bid and did not win, your deposit is refundable.";
    case "NoAward":
      return state.statusOpen
        ? "No award is possible any longer, but the tender's stored status is still Open — so the escrow and every deposit are still held, and closing it is what releases them. Anyone may close it."
        : "Closed with no award. The budget went back to the buyer and each deposit settles on its own.";
    case "Cancelled":
      return "Withdrawn by the buyer before any bid was sealed, and the escrow went back in the same transaction.";
    case "None":
      return "The registry holds no tender at the number this workspace recorded, which is a statement about the registry and not about this request.";
  }
}
