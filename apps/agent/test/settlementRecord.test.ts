import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), "settle-")), "test.db")}`;

/**
 * The settlement record: the five events it could not see, the clock it did not have, and the
 * guarantee that it is a cache rather than a source.
 *
 * WHY THESE TESTS EXIST AT THE EVENT LAYER. The record's whole trustworthiness is that every line
 * names an event a reader can check. So the tests drive the indexer's own event handlers with
 * decoded logs, which is the one seam where "this event produces that row" is assertable without a
 * chain. Reaching any of these states on Arc means an award, a funded milestone, a submission, a
 * rejection and then waiting out an acceptance window — and `ReceiptConfirmed` specifically can
 * only be reached by a buyer choosing to act, which no fixture can do on their behalf.
 *
 * THE REPLAY TEST IS THE LOAD-BEARING ONE. The spec's requirement is that the index be rebuildable
 * from genesis and tested that way: "an index that can only be caught up is a source pretending to
 * be an index." The cursor advances AFTER a chunk is applied, so a process that dies in between
 * re-applies it on restart, and every handler has to survive seeing the same log twice.
 */

const BUYER = "0x3a9a536533fb2e33E0a6F6254B88065F6351C88E";
const SUPPLIER = "0xC6FD9B17137945b0399a0e923F45056fE107851D";

// biome-ignore lint/suspicious/noExplicitAny: imported after env setup
let db: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let schema: any;
// biome-ignore lint/suspicious/noExplicitAny: the handlers under test are private
let indexer: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let rep: any;

beforeAll(async () => {
  ({ db, schema } = await import("../src/db/index.js"));
  const { IndexerService } = await import("../src/modules/indexer/indexer.service.js");
  const { ReputationService } = await import("../src/modules/reputation/reputation.service.js");
  // The constructor only stores the chain service; nothing here reaches an RPC, because every test
  // supplies the decoded log and the block timestamp that `readRange` would have fetched.
  indexer = new IndexerService({} as never);
  rep = new ReputationService();
});

const TABLES = ["deliveryExtensions", "milestones", "engagements", "bids", "rfqs", "attestations"];
beforeEach(() => {
  for (const t of TABLES) db.delete(schema[t]).run();
});

const T0 = 1_700_000_000;
const hour = 3600;

/** A decoded log, in the shape `parseEventLogs` hands the handlers. */
const log = (
  eventName: string,
  args: Record<string, unknown>,
  block = 100,
  tx = `0x${eventName}`,
) => ({ eventName, args, blockNumber: BigInt(block), transactionHash: tx }) as never;

/** The adapter handler, with the block timestamp `readRange` resolves before writing anything. */
const adapter = (eventName: string, args: Record<string, unknown>, at: number, tx?: string) =>
  indexer.applyAdapter(log(eventName, args, 100, tx ?? `0x${eventName}`), at);

const registry = (eventName: string, args: Record<string, unknown>, at: number) =>
  indexer.applyRegistry(log(eventName, args), at);

function awardedTender(id = 1) {
  registry(
    "RFQCreated",
    {
      rfqId: BigInt(id),
      buyer: BUYER,
      budget: 1_000_000n,
      depositAmount: 50_000n,
      buyerStake: 50_000n,
      rubricHash: "0xrubric",
      bidDeadline: BigInt(T0),
      revealDeadline: BigInt(T0),
      awardDeadline: BigInt(T0),
    },
    T0,
  );
  adapter(
    "EngagementStarted",
    { rfqId: BigInt(id), buyer: BUYER, supplier: SUPPLIER, price: 900_000n, milestones: 1 },
    T0,
  );
  adapter(
    "MilestoneFunded",
    {
      rfqId: BigInt(id),
      index: 0,
      jobId: 7n,
      jobBudget: 855_000n,
      retention: 45_000n,
      deliveryDeadline: BigInt(T0 + 10 * hour),
    },
    T0,
  );
}

const milestone = (rfqId = 1, idx = 0) =>
  db
    .select()
    .from(schema.milestones)
    .all()
    .find((m: { rfqId: number; idx: number }) => m.rfqId === rfqId && m.idx === idx);
const engagement = (rfqId = 1) =>
  db
    .select()
    .from(schema.engagements)
    .all()
    .find((e: { rfqId: number }) => e.rfqId === rfqId);

describe("the clock it did not have", () => {
  /**
   * `engagements` and `milestones` stored four transaction hashes and no time at all, so every
   * duration the architecture spec names — "how long payment took" above all — had to be fetched
   * from the chain one receipt at a time, which is to say it was not in the record.
   */
  it("records the block timestamp beside the block number on every row it writes", () => {
    awardedTender();
    adapter(
      "MilestoneSubmitted",
      { rfqId: 1n, index: 0, jobId: 7n, deliverable: "0xd" },
      T0 + hour,
    );

    expect(engagement().startedAt).toBe(T0);
    expect(engagement().startedBlock).toBe(100);
    expect(milestone().fundedAt).toBe(T0);
    expect(milestone().submittedAt).toBe(T0 + hour);
    expect(milestone().submittedBlock).toBe(100);
    const rfq = db.select().from(schema.rfqs).all()[0];
    expect(rfq.createdAt).toBe(T0);
    expect(rfq.createdBlock).toBe(100);
  });

  /**
   * `attestations.ts` was filled with `Number(l.blockNumber)` — a block HEIGHT under a name every
   * consumer reads as a time. That is worse than storing neither, because the failure is silent: a
   * reader multiplies by 1000 and gets a date in 1970 rather than an error.
   */
  it("puts the timestamp in the column named for a timestamp, and the height in its own", () => {
    indexer.applyAttestation(
      log(
        "Attested",
        { subjectId: 1n, payloadHash: "0xp", kind: "0x", actor: BUYER, model: "0x" },
        4_242,
      ),
      T0 + 5 * hour,
    );
    const a = db.select().from(schema.attestations).all()[0];
    expect(a.ts).toBe(T0 + 5 * hour);
    expect(a.block).toBe(4_242);
    // Non-vacuous: the two really are different numbers, which is the whole bug.
    expect(a.ts).not.toBe(a.block);
  });

  it("makes payment latency a subtraction, reported per path with its denominator", () => {
    awardedTender();
    adapter("MilestoneSubmitted", { rfqId: 1n, index: 0, jobId: 7n, deliverable: "0xd" }, T0);
    adapter(
      "MilestoneAccepted",
      { rfqId: 1n, index: 0, jobId: 7n, reason: "0xok", by: BUYER, automatic: false },
      T0 + 3 * hour,
    );

    const b = rep.record(BUYER).asBuyer;
    expect(b.acceptedLatency).toEqual({ n: 1, medianHours: 3 });
    // THE TWO PATHS ARE NEVER SUMMED. `autoRelease` is permissionless and the clock pays on the
    // buyer's silence, so one figure over both would rank a buyer who never reads their mail
    // alongside one who inspects and accepts the same day.
    expect(b.autoReleasedLatency).toEqual({ n: 0, medianHours: null });
  });

  it("reports no latency rather than a zero when the rows predate the timestamps", () => {
    // A row written by the old indexer has the transaction hashes and no times. It drops out of the
    // sample, and the `n` beside the figure is what makes that visible to a reader.
    db.insert(schema.rfqs)
      .values({
        id: 1,
        buyer: BUYER,
        budget: "1",
        depositAmount: "1",
        buyerStake: "1",
        rubricHash: "0xr",
        bidDeadline: T0,
        revealDeadline: T0,
        awardDeadline: T0,
        createdTx: "0x",
        createdBlock: 1,
      })
      .run();
    db.insert(schema.milestones)
      .values({
        rfqId: 1,
        idx: 0,
        jobId: "7",
        jobBudget: "1",
        retention: "0",
        state: "Accepted",
        automatic: false,
        settledTx: "0xs",
      })
      .run();
    expect(rep.record(BUYER).asBuyer.acceptedLatency).toEqual({ n: 0, medianHours: null });
  });
});

describe("the five events it could not see", () => {
  it("records that the buyer acknowledged arrival, and that they did not", () => {
    awardedTender();
    adapter("MilestoneSubmitted", { rfqId: 1n, index: 0, jobId: 7n, deliverable: "0xd" }, T0);
    expect(milestone().receiptConfirmedAt).toBe(null);
    expect(rep.record(BUYER).asBuyer.receiptsNeverConfirmed).toBe(1);

    adapter("ReceiptConfirmed", { rfqId: 1n, milestone: 0, at: BigInt(T0 + hour) }, T0 + hour);
    expect(milestone().receiptConfirmedAt).toBe(T0 + hour);
    const b = rep.record(BUYER).asBuyer;
    expect(b.receiptsConfirmed).toBe(1);
    expect(b.receiptsNeverConfirmed).toBe(0);
  });

  it("does not count an unacknowledged arrival on a milestone nobody delivered", () => {
    // There is no arrival to acknowledge before a submission, so silence there is not a behaviour.
    awardedTender();
    expect(rep.record(BUYER).asBuyer.receiptsNeverConfirmed).toBe(0);
  });

  it("records each extension the buyer granted, and where the deadline ended up", () => {
    awardedTender();
    adapter(
      "DeliveryExtended",
      { rfqId: 1n, milestone: 0, newDeadline: BigInt(T0 + 20 * hour) },
      T0,
      "0xe1",
    );
    adapter(
      "DeliveryExtended",
      { rfqId: 1n, milestone: 0, newDeadline: BigInt(T0 + 30 * hour) },
      T0 + hour,
      "0xe2",
    );
    expect(rep.record(BUYER).asBuyer.deliveryExtensionsGranted).toBe(2);
    expect(milestone().extendedTo).toBe(T0 + 30 * hour);
  });

  it("tells a challenged rejection from one that stood", () => {
    awardedTender();
    adapter("MilestoneSubmitted", { rfqId: 1n, index: 0, jobId: 7n, deliverable: "0xd" }, T0);
    adapter(
      "MilestoneRejected",
      { rfqId: 1n, index: 0, jobId: 7n, reason: "0xshort", by: BUYER },
      T0 + hour,
    );
    let b = rep.record(BUYER).asBuyer;
    expect(b.rejectionsUnchallenged).toBe(1);
    expect(b.rejectionsDisputed).toBe(0);

    adapter("DisputeRaised", { rfqId: 1n, by: SUPPLIER }, T0 + 2 * hour);
    expect(engagement().status).toBe("Disputed");
    expect(engagement().disputeRaisedAt).toBe(T0 + 2 * hour);
    b = rep.record(BUYER).asBuyer;
    expect(b.rejectionsDisputed).toBe(1);
    expect(b.rejectionsUnchallenged).toBe(0);
    // And the supplier's own record shows they contested it rather than walking away.
    expect(rep.record(SUPPLIER).asSupplier.rejectionsDisputed).toBe(1);
  });

  it("records what an arbiter split, and the reason they recorded for it", () => {
    awardedTender();
    adapter(
      "DisputeResolved",
      { rfqId: 1n, toSupplier: 400_000n, toBuyer: 600_000n, reason: "0xpartly" },
      T0 + 9 * hour,
    );
    const e = engagement();
    expect(e.status).toBe("Resolved");
    expect(e.settledToSupplier).toBe("400000");
    expect(e.settledToBuyer).toBe("600000");
    expect(e.disputeReason).toBe("0xpartly");
    expect(e.endedAt).toBe(T0 + 9 * hour);
  });

  it("records an unchallenged rejection being finalised in the buyer's favour", () => {
    awardedTender();
    adapter("RejectionFinalized", { rfqId: 1n, toBuyer: 1_000_000n }, T0 + 9 * hour);
    expect(engagement().status).toBe("Resolved");
    expect(engagement().settledToBuyer).toBe("1000000");
  });
});

describe("whether the retention came back", () => {
  /**
   * `milestones.retention` recorded what was held back, and nothing recorded that it was returned.
   * `retentionHeld` is released to the supplier at the final acceptance, so a buyer who paid every
   * milestone and then sat on the retention had a clean record. The terminal event's own amounts
   * are now stored, and `toSupplier` is the retention plus the performance stake — so the claim is
   * checkable against the sum of what was withheld rather than assumed.
   */
  it("stores what the final acceptance actually paid each side", () => {
    awardedTender();
    adapter(
      "EngagementCompleted",
      { rfqId: 1n, toSupplier: 95_000n, toBuyer: 50_000n },
      T0 + 40 * hour,
    );
    const e = engagement();
    expect(e.status).toBe("Completed");
    // 45,000 retention withheld on the one milestone + a 50,000 performance stake.
    expect(e.settledToSupplier).toBe("95000");
    expect(Number(e.settledToSupplier)).toBeGreaterThanOrEqual(Number(milestone().retention));
    expect(e.settledToBuyer).toBe("50000");
    expect(e.endedAt).toBe(T0 + 40 * hour);
  });

  it("stores the split of an abandonment, which is not a forfeit", () => {
    awardedTender();
    adapter(
      "EngagementAbandoned",
      { rfqId: 1n, toBuyer: 975_000n, toSupplier: 25_000n },
      T0 + 40 * hour,
    );
    const e = engagement();
    expect(e.status).toBe("Abandoned");
    // The surplus over the buyer's measured loss returns to the supplier; a record showing only
    // the buyer's half would read as a penalty, which is what `_abandon` was changed not to be.
    expect(e.settledToSupplier).toBe("25000");
    expect(rep.record(SUPPLIER).asSupplier.engagementsAbandoned).toBe(1);
  });
});

describe("the index is a cache, not a source", () => {
  /** The whole event sequence of a tender that completed, in the order a chain would emit it. */
  const replay = () => {
    awardedTender();
    adapter(
      "MilestoneSubmitted",
      { rfqId: 1n, index: 0, jobId: 7n, deliverable: "0xd" },
      T0 + hour,
    );
    adapter(
      "ReceiptConfirmed",
      { rfqId: 1n, milestone: 0, at: BigInt(T0 + 2 * hour) },
      T0 + 2 * hour,
    );
    adapter(
      "DeliveryExtended",
      { rfqId: 1n, milestone: 0, newDeadline: BigInt(T0 + 20 * hour) },
      T0,
      "0xe1",
    );
    adapter(
      "MilestoneAccepted",
      { rfqId: 1n, index: 0, jobId: 7n, reason: "0xok", by: BUYER, automatic: false },
      T0 + 3 * hour,
    );
    adapter(
      "EngagementCompleted",
      { rfqId: 1n, toSupplier: 95_000n, toBuyer: 50_000n },
      T0 + 4 * hour,
    );
  };

  const snapshot = () => JSON.stringify(TABLES.map((t) => db.select().from(schema[t]).all()));

  /**
   * REBUILDABLE FROM GENESIS, which is the spec's requirement and the reason this record needs no
   * row-level security: anyone can rebuild it and nobody has to believe this service about it. An
   * index that can only be caught up is a source pretending to be an index.
   */
  it("produces the same rows when the same events are replayed into an empty database", () => {
    replay();
    const first = snapshot();
    for (const t of TABLES) db.delete(schema[t]).run();
    replay();
    expect(snapshot()).toEqual(first);
  });

  /**
   * THE CURSOR ADVANCES AFTER A CHUNK IS APPLIED, so a process that dies in between re-reads that
   * chunk on restart and every handler sees its logs twice. This is the test that caught a real
   * defect: `extensions` was an `extensions + 1` increment, which would have claimed a buyer
   * granted two extensions because the indexer restarted once. It is a table keyed by transaction
   * now, and the deadline beside it is a set.
   */
  it("is unchanged by a chunk applied twice, which a crashed indexer will do", () => {
    replay();
    const once = snapshot();
    replay();
    expect(snapshot()).toEqual(once);
    expect(rep.record(BUYER).asBuyer.deliveryExtensionsGranted).toBe(1);
  });
});
