import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { db, schema } from "../../db/index.js";

/**
 * A counterparty's record, counted from what the chain already holds.
 *
 * Deliberately not a score. A single number would be the one thing on this site nobody could
 * recompute — every other claim here can be checked against the chain, and a reputation figure
 * derived by a formula only we know would be exactly the unaccountable judgement the project argues
 * against. These are events that happened, each traceable to a transaction, and a reader is left to
 * weigh them.
 *
 * Both sides are counted. Procurement writes about supplier risk and rarely about buyer risk, yet a
 * supplier choosing whether to spend a deposit is taking one: `acceptedOnTime` against
 * `leftToAutoRelease` says whether this buyer answers at all, which no credit check would tell them.
 */
/**
 * How long something took, with the denominator it was measured over.
 *
 * NEVER A RATE WITHOUT ITS `n`, which is the same discipline as refusing a score, applied to the
 * reader instead of the formula. A settlement record exists only for an awarded tender that reached
 * a milestone, and the sample here is tiny and self-selected — a supplier shown "median 4 hours"
 * must be able to see that it was measured over one milestone.
 */
export type Latency = { n: number; medianHours: number | null };

export type TrackRecord = {
  address: string;
  asSupplier: {
    bidsPlaced: number;
    bidsRevealed: number;
    /** Sealed and never revealed: the deposit was forfeited. */
    bidsAbandoned: number;
    awards: number;
    engagementsCompleted: number;
    milestonesDelivered: number;
    milestonesRejected: number;
    /** Rejections this supplier took to the arbiter rather than accepting. */
    rejectionsDisputed: number;
    /** Abandoned engagements: a delivery window closed with nothing submitted. */
    engagementsAbandoned: number;
  };
  asBuyer: {
    rfqsPosted: number;
    rfqsAwarded: number;
    /**
     * Bids were committed and the buyer walked away.
     *
     * THE FILTER USED TO SAY SOMETHING WEAKER THAN THE NAME. It counted any tender past its award
     * deadline with no winner — including one nobody bid on, where no supplier's effort was spent
     * at all, which is the opposite of what this figure is read for. The metric that matters to a
     * supplier deciding whether to pay a deposit is that other people did bid and nothing came of
     * it, so the bid count is now part of the test and the no-interest case has its own column.
     */
    rfqsClosedWithoutAward: number;
    /** Posted, deadline passed, and nobody bid. Nobody's effort was spent; not a mark against them. */
    rfqsNobodyBidOn: number;
    milestonesAcceptedOnTime: number;
    /** The buyer stayed silent and the clock paid the supplier instead. */
    milestonesLeftToAutoRelease: number;
    /**
     * Arrivals this buyer acknowledged, against ones they never did.
     *
     * The adapter lets a buyer who says nothing have the inspection clock started for them from the
     * transit allowance, so silence is a distinct act with its own payment consequence — and until
     * `ReceiptConfirmed` was indexed, this record could not see it at all.
     */
    receiptsConfirmed: number;
    receiptsNeverConfirmed: number;
    /** Times this buyer gave a supplier more time instead of letting the window close on them. */
    deliveryExtensionsGranted: number;
    /** Rejections the supplier challenged, against ones that stood. Different facts about a buyer. */
    rejectionsDisputed: number;
    rejectionsUnchallenged: number;
    /**
     * How long payment took, and NEVER SUMMED ACROSS THE TWO PATHS. `autoRelease` is permissionless
     * and the clock pays the supplier on the buyer's silence, so "the supplier got paid" is not
     * evidence the buyer did anything. A single latency figure would rank a buyer who never reads
     * their mail alongside one who inspects and accepts the same day.
     */
    acceptedLatency: Latency;
    autoReleasedLatency: Latency;
  };
};

/** The middle value, or null with nothing to take a middle of. Hours, from block timestamps. */
function median(samples: number[]): Latency {
  if (samples.length === 0) return { n: 0, medianHours: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const seconds = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { n: sorted.length, medianHours: Math.round((seconds / 3600) * 10) / 10 };
}

const lower = (a: string) => a.toLowerCase();

@Injectable()
export class ReputationService {
  record(address: string): TrackRecord {
    const who = lower(address);

    const bids = db
      .select()
      .from(schema.bids)
      .where(sql`lower(${schema.bids.bidder}) = ${who}`)
      .all();

    const engagements = db
      .select()
      .from(schema.engagements)
      .where(sql`lower(${schema.engagements.supplier}) = ${who}`)
      .all();

    const rfqsAsBuyer = db
      .select()
      .from(schema.rfqs)
      .where(sql`lower(${schema.rfqs.buyer}) = ${who}`)
      .all();

    const suppliedRfqIds = new Set(engagements.map((e) => e.rfqId));
    const boughtRfqIds = new Set(rfqsAsBuyer.map((r) => r.id));
    const milestones = db.select().from(schema.milestones).all();

    /*
     * "Released" WAS A STATE NOTHING EVER WROTE. The indexer only ever sets "Accepted", for both
     * paths — `MilestoneAccepted` is emitted whether the buyer decided or the clock did, and
     * `automatic` is what separates them. So the branch tested a value that could not occur and
     * read as though auto-release were a different state, which is exactly the confusion `automatic`
     * exists to prevent. Dropped rather than implemented, because the distinction is already carried
     * by a column.
     */
    const settled = milestones.filter((m) => m.state === "Accepted");
    const mine = (m: { rfqId: number }) => boughtRfqIds.has(m.rfqId);
    const myMilestones = milestones.filter(mine);
    const bidsPerRfq = db
      .select({ rfqId: schema.bids.rfqId })
      .from(schema.bids)
      .all()
      .reduce((m, b) => m.set(b.rfqId, (m.get(b.rfqId) ?? 0) + 1), new Map<number, number>());
    const now = Math.floor(Date.now() / 1000);
    const over = (r: { awardDeadline: number; winner: string | null }) =>
      !r.winner && r.awardDeadline < now;

    /*
     * Payment latency, as a subtraction, which is the whole point of indexing block timestamps.
     * Measured from the SUBMISSION rather than from the funding, because the question a supplier
     * asks is "once I delivered, how long until I was paid" — the funding happens before they do
     * anything. Rows indexed before those columns existed have no times and drop out of the sample
     * rather than being counted as zero; the `n` beside the figure is what makes that visible.
     */
    const latency = (rows: typeof settled) =>
      median(
        rows
          .filter((m) => m.submittedAt != null && m.settledAt != null)
          .map((m) => (m.settledAt as number) - (m.submittedAt as number))
          .filter((d) => d >= 0),
      );
    /*
     * Which engagements were contested, as one set rather than a query per milestone. A rejection
     * the supplier challenged and one nobody challenged are different facts about a buyer, and
     * before `DisputeRaised` was indexed both appeared only as `state: "Rejected"`.
     */
    const disputed = new Set(
      db
        .select()
        .from(schema.engagements)
        .all()
        .filter((e) => e.disputeRaisedAt != null)
        .map((e) => e.rfqId),
    );
    const acceptedByMe = settled.filter((m) => mine(m) && !m.automatic);
    const autoReleasedByMe = settled.filter((m) => mine(m) && m.automatic);

    return {
      address,
      asSupplier: {
        bidsPlaced: bids.length,
        bidsRevealed: bids.filter((b) => b.revealed).length,
        bidsAbandoned: bids.filter((b) => !b.revealed).length,
        awards: rfqsAsBuyerAwardsFor(who),
        engagementsCompleted: engagements.filter((e) => e.status === "Completed").length,
        milestonesDelivered: milestones.filter((m) => suppliedRfqIds.has(m.rfqId) && m.submittedTx)
          .length,
        milestonesRejected: milestones.filter(
          (m) => suppliedRfqIds.has(m.rfqId) && m.state === "Rejected",
        ).length,
        rejectionsDisputed: engagements.filter((e) => e.disputeRaisedAt != null).length,
        engagementsAbandoned: engagements.filter((e) => e.status === "Abandoned").length,
      },
      asBuyer: {
        rfqsPosted: rfqsAsBuyer.length,
        rfqsAwarded: rfqsAsBuyer.filter((r) => r.winner).length,
        // Bids were committed and nothing came of it. A tender nobody bid on is the column below.
        rfqsClosedWithoutAward: rfqsAsBuyer.filter(
          (r) => over(r) && (bidsPerRfq.get(r.id) ?? 0) > 0,
        ).length,
        rfqsNobodyBidOn: rfqsAsBuyer.filter((r) => over(r) && (bidsPerRfq.get(r.id) ?? 0) === 0)
          .length,
        milestonesAcceptedOnTime: acceptedByMe.length,
        milestonesLeftToAutoRelease: autoReleasedByMe.length,
        receiptsConfirmed: myMilestones.filter((m) => m.receiptConfirmedAt != null).length,
        // Delivered, and the buyer never said it arrived. Only counted where something WAS
        // delivered: a milestone nobody submitted has no arrival to acknowledge.
        receiptsNeverConfirmed: myMilestones.filter(
          (m) => m.submittedTx != null && m.receiptConfirmedAt == null,
        ).length,
        deliveryExtensionsGranted: db
          .select()
          .from(schema.deliveryExtensions)
          .all()
          .filter((e) => boughtRfqIds.has(e.rfqId)).length,
        rejectionsDisputed: myMilestones.filter(
          (m) => m.state === "Rejected" && disputed.has(m.rfqId),
        ).length,
        rejectionsUnchallenged: myMilestones.filter(
          (m) => m.state === "Rejected" && !disputed.has(m.rfqId),
        ).length,
        acceptedLatency: latency(acceptedByMe),
        autoReleasedLatency: latency(autoReleasedByMe),
      },
    };
  }

  /**
   * Suppliers this buyer has already completed work with.
   *
   * The point of keeping a record: a buyer running a second tender should be able to invite the
   * people who delivered the first without going to find their addresses. Completed only — an
   * award that never finished is not a recommendation.
   */
  partners(buyer: string): { supplier: string; completed: number; lastRfqId: number }[] {
    const mine = db
      .select()
      .from(schema.rfqs)
      .where(sql`lower(${schema.rfqs.buyer}) = ${lower(buyer)}`)
      .all();
    const ids = new Set(mine.map((r) => r.id));

    const bySupplier = new Map<string, { completed: number; lastRfqId: number }>();
    for (const e of db.select().from(schema.engagements).all()) {
      if (!ids.has(e.rfqId) || e.status !== "Completed") continue;
      const prev = bySupplier.get(e.supplier) ?? { completed: 0, lastRfqId: 0 };
      bySupplier.set(e.supplier, {
        completed: prev.completed + 1,
        lastRfqId: Math.max(prev.lastRfqId, e.rfqId),
      });
    }

    return [...bySupplier.entries()]
      .map(([supplier, v]) => ({ supplier, ...v }))
      .sort((a, b) => b.completed - a.completed || b.lastRfqId - a.lastRfqId);
  }
}

/** Awards are recorded on the RFQ, not the bid, so they are counted from the winner column. */
function rfqsAsBuyerAwardsFor(who: string): number {
  return db.select().from(schema.rfqs).where(sql`lower(${schema.rfqs.winner}) = ${who}`).all()
    .length;
}
