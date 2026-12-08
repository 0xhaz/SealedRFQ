/**
 * The engagement an award becomes: milestones, deliveries, acceptance, and where the money is.
 *
 * WHY THIS EXISTS. The award is not the end of a tender, it is the start of the half where the money
 * actually moves — and that half had no surface at all. `SealedRFQAdapter` holds the price and both
 * stakes, opens one ERC-8183 job per milestone, and exposes nine transactions between the two
 * parties and anybody passing. None of them was reachable from this application: `getEngagement`
 * and `getJob` had no caller anywhere, so an awarded tender simply stopped being visible, and a
 * supplier who had delivered could not be paid except through a block explorer.
 *
 * THREE CONTRACTS, AND EACH IS ASKED RATHER THAN ASSUMED. The adapter's address comes from the
 * REGISTRY the workspace recorded for this tender (`adapter()`), not from the deployment file: the
 * file records an intention and the chain records what the registry actually points at, and a
 * tender awarded through one adapter is not settled through another. The ACP instance comes from
 * the adapter (`acp()`) the same way. Reading them in that order costs two round-trips and makes a
 * stale deployment file a visible mismatch rather than a page about the wrong escrow.
 *
 * THE JOB IS READ SEPARATELY AND MAY BE MISSING, which is not an error. `currentJobId` is zero
 * before any milestone is funded and on an engagement that never started, and a job can be read
 * while the engagement cannot be acted on at all. `job: null` travels as itself so the plan can
 * decline to say whether the job has expired instead of guessing that it has not.
 *
 * `releasesAt` IS COMPUTED HERE AND IS A REPLICATION OF THE CONTRACT'S OWN RULE, which is worth
 * saying plainly because a replication can drift. `_releasesAt` runs the inspection clock from
 * `receivedAt` when the buyer has acknowledged arrival and from `submittedAt + transitWindow` when
 * they have not, and adds `acceptanceWindow`. That figure decides who can send `autoRelease` and
 * when, so it is not a decoration on this page: it is the deadline the whole delivery surface is
 * measured against.
 */
import { CHAIN_ID } from "@/lib/chain";
import { publicClient } from "@/lib/rfq";
import { liveLink } from "@/lib/v2/bidTender";
import {
  ENGAGEMENT_STATUSES,
  type EngagementStatus,
  JOB_STATUSES,
  type JobStatus,
} from "@/lib/v2/deliveryPlan";
import { type ChainTender, chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { AgenticCommerceAbi, RFQRegistryAbi, SealedRFQAdapterAbi } from "@sealedrfq/shared";
import type { Hex } from "viem";

export const NO_TENDER_SAY =
  "This request has not been published as an on-chain tender, or the workspace holds no record of which one it became, so there is no engagement to show.";
export const OTHER_CHAIN_SAY =
  "The tender recorded for this request is on a different network from the one this build talks to, so its engagement cannot be shown here.";
export const NO_ADAPTER_SAY =
  "The registry this tender was published to names no settlement adapter, so an award on it would have nowhere to escrow and this page has nothing to read. That is a statement about the deployment, not about the tender.";
export const UNREADABLE_SAY =
  "The engagement's own state could not be read from the chain just now. Every figure here decides what a transaction will do, so none of them is guessed at. Try again in a moment.";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type DeliveryJob = {
  id: bigint;
  status: JobStatus;
  /** The escrowed budget for this milestone, net of retention. Six-decimal USDC. */
  budget: bigint;
  expiredAt: number;
  /** The ACP job's provider, which is the supplier. Read so a mismatch is visible, not assumed. */
  provider: Hex;
  /** The description the adapter wrote: `SealedRFQ #<id> milestone <n>`. */
  description: string;
};

export type Delivery = {
  rfqId: bigint;
  registry: Hex;
  adapter: Hex;
  acp: Hex;
  chainId: number;
  link: ChainTender;

  /** Both parties as the ADAPTER holds them, which is what every control here is checked against. */
  buyer: Hex;
  supplier: Hex;

  status: EngagementStatus;
  milestoneCount: number;
  /** Zero-based, as the contract stores it. */
  currentMilestone: number;
  /** Each milestone's share of the price, in basis points, in order. */
  milestoneBps: ReadonlyArray<number>;
  retentionBps: number;
  deliveryWindow: number;
  acceptanceWindow: number;
  transitWindow: number;

  price: bigint;
  /** Gross amount of milestones opened so far. */
  allocated: bigint;
  buyerStake: bigint;
  performanceStake: bigint;
  retentionHeld: bigint;
  currentJobBudget: bigint;
  currentRetention: bigint;
  /**
   * What re-procuring would have cost above this award, from the next cheapest opened bid. The CAP
   * on what an abandonment can take from the supplier's stake, and zero means "uncapped" rather
   * than "nothing" — `_abandon` reads zero as no measure available and applies the whole amount.
   */
  excessCost: bigint;

  currentJobId: bigint;
  deliveryDeadline: number;
  submittedAt: number;
  receivedAt: number;
  disputeDeadline: number;
  deliverable: Hex;
  /** `_releasesAt`, replicated. Zero while nothing has been submitted, where it would mean nothing. */
  releasesAt: number;

  job: DeliveryJob | null;
  /** What the adapter is holding for each party, withdrawable by them and nobody else. */
  buyerCredit: bigint;
  supplierCredit: bigint;

  /** The chain's own clock, not this server's. */
  chainNow: number;
};

export type DeliveryRead = { ok: true; delivery: Delivery } | { ok: false; say: string };

export async function readDelivery(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<DeliveryRead> {
  const link = liveLink(await chainTendersForRequest(userId, orgId, requestId));
  if (!link) return { ok: false, say: NO_TENDER_SAY };
  if (link.chainNamespace !== "eip155" || link.chainId !== CHAIN_ID) {
    return { ok: false, say: OTHER_CHAIN_SAY };
  }
  const registry = link.registry as Hex;
  const rfqId = link.rfqId;

  try {
    const adapter = await publicClient.readContract({
      address: registry,
      abi: RFQRegistryAbi,
      functionName: "adapter",
    });
    if (adapter.toLowerCase() === ZERO_ADDRESS) return { ok: false, say: NO_ADAPTER_SAY };

    const [engagement, milestoneBps, acp, block] = await Promise.all([
      publicClient.readContract({
        address: adapter,
        abi: SealedRFQAdapterAbi,
        functionName: "getEngagement",
        args: [rfqId],
      }),
      publicClient.readContract({
        address: adapter,
        abi: SealedRFQAdapterAbi,
        functionName: "milestoneBps",
        args: [rfqId],
      }),
      publicClient.readContract({
        address: adapter,
        abi: SealedRFQAdapterAbi,
        functionName: "acp",
      }),
      publicClient.getBlock({ blockTag: "latest" }),
    ]);

    const status = ENGAGEMENT_STATUSES[Number(engagement.status)] ?? "None";
    const submittedAt = Number(engagement.submittedAt);
    const receivedAt = Number(engagement.receivedAt);
    const acceptanceWindow = Number(engagement.acceptanceWindow);
    const transitWindow = Number(engagement.transitWindow);

    /*
     * `_releasesAt`, and ZERO WHILE NOTHING IS SUBMITTED rather than the contract's arithmetic on a
     * zero. The contract never calls it in that state — `autoRelease` checks `submittedAt == 0`
     * first and reverts — so evaluating it there would produce a real-looking instant (the transit
     * and acceptance windows measured from the epoch) that no transaction will ever be tested
     * against. Zero reads as "not yet a deadline", which is what it is.
     */
    const releasesAt =
      submittedAt === 0
        ? 0
        : (receivedAt === 0 ? submittedAt + transitWindow : receivedAt) + acceptanceWindow;

    // The two credits, and the job if one has been opened. Both parties' credits are read because
    // the adapter answers about an address the caller already names, and this page knows both from
    // the engagement — there is no enumeration here, and a supplier seeing the buyer's credit is
    // seeing money the buyer's own stake decided.
    const [buyerCredit, supplierCredit, job] = await Promise.all([
      engagement.buyer.toLowerCase() === ZERO_ADDRESS
        ? Promise.resolve(0n)
        : publicClient.readContract({
            address: adapter,
            abi: SealedRFQAdapterAbi,
            functionName: "withdrawable",
            args: [engagement.buyer],
          }),
      engagement.supplier.toLowerCase() === ZERO_ADDRESS
        ? Promise.resolve(0n)
        : publicClient.readContract({
            address: adapter,
            abi: SealedRFQAdapterAbi,
            functionName: "withdrawable",
            args: [engagement.supplier],
          }),
      readJob(acp, engagement.currentJobId),
    ]);

    return {
      ok: true,
      delivery: {
        rfqId,
        registry,
        adapter,
        acp,
        chainId: link.chainId,
        link,
        buyer: engagement.buyer,
        supplier: engagement.supplier,
        status,
        milestoneCount: Number(engagement.milestoneCount),
        currentMilestone: Number(engagement.currentMilestone),
        milestoneBps: [...milestoneBps].map(Number),
        retentionBps: Number(engagement.retentionBps),
        deliveryWindow: Number(engagement.deliveryWindow),
        acceptanceWindow,
        transitWindow,
        price: engagement.price,
        allocated: engagement.allocated,
        buyerStake: engagement.buyerStake,
        performanceStake: engagement.performanceStake,
        retentionHeld: engagement.retentionHeld,
        currentJobBudget: engagement.currentJobBudget,
        currentRetention: engagement.currentRetention,
        excessCost: engagement.excessCost,
        currentJobId: engagement.currentJobId,
        deliveryDeadline: Number(engagement.deliveryDeadline),
        submittedAt,
        receivedAt,
        disputeDeadline: Number(engagement.disputeDeadline),
        deliverable: engagement.deliverable,
        releasesAt,
        job,
        buyerCredit,
        supplierCredit,
        chainNow: Number(block.timestamp),
      },
    };
  } catch (e) {
    console.error("the tender's engagement could not be read", e);
    return { ok: false, say: UNREADABLE_SAY };
  }
}

/**
 * The ERC-8183 job behind the open milestone, or null.
 *
 * NULL RATHER THAN A THROW, AND NULL RATHER THAN A ZERO JOB. Job id zero is "no milestone has been
 * funded", which is every engagement that has not started; and `getJob` on an id the ACP instance
 * does not have reverts `InvalidJob`. Neither is a failure of this page, and neither is a statement
 * that the job has expired — which is exactly what a zeroed struct would imply, since its
 * `expiredAt` is zero and the clock is always past that.
 */
async function readJob(acp: Hex, jobId: bigint): Promise<DeliveryJob | null> {
  if (jobId === 0n) return null;
  try {
    const job = await publicClient.readContract({
      address: acp,
      abi: AgenticCommerceAbi,
      functionName: "getJob",
      args: [jobId],
    });
    return {
      id: job.id,
      status: JOB_STATUSES[Number(job.status)] ?? "Open",
      budget: job.budget,
      expiredAt: Number(job.expiredAt),
      provider: job.provider,
      description: job.description,
    };
  } catch (e) {
    console.error("the escrow job behind the open milestone could not be read", jobId, e);
    return null;
  }
}

/**
 * What one milestone is worth, gross, by the contract's own arithmetic.
 *
 * THE LAST ONE TAKES THE REMAINDER, which is not a rounding nicety: `_fundCurrent` computes
 * `price - allocated` for the final milestone precisely so that integer division across the
 * schedule cannot leave dust escrowed forever or overspend the price by a unit. A page that
 * rendered `price * bps / 10000` for every row would disagree with the chain on the last one, which
 * is the row a supplier checks hardest.
 */
export function milestoneGross(price: bigint, bps: ReadonlyArray<number>, index: number): bigint {
  if (bps.length === 0) return 0n;
  if (index === bps.length - 1) {
    let allocated = 0n;
    for (let i = 0; i < bps.length - 1; i++) {
      allocated += (price * BigInt(bps[i])) / 10_000n;
    }
    return price - allocated;
  }
  return (price * BigInt(bps[index])) / 10_000n;
}
