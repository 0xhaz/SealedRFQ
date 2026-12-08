import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * The indexer's view of the chain. Amounts are 6-decimal USDC stored as text, because SQLite
 * integers top out at 2^63 and money should never round-trip through a float.
 *
 * EVERY ROW CARRIES THE BLOCK NUMBER *AND* THE BLOCK TIMESTAMP, AND THEY ARE NAMED SO THEY CANNOT
 * BE CONFUSED. `*Block` is a height; `*At` is Unix seconds. Before this, `engagements` and
 * `milestones` stored four transaction hashes and no time at all, so "how long did payment take" —
 * the one figure the architecture spec says this record exists to answer — had to be fetched from
 * the chain one receipt at a time, which is to say it was not in the record. Worse,
 * `attestations.ts` was filled with `Number(l.blockNumber)`: a block height under a name that reads
 * as a timestamp, which is more dangerous than storing neither, because a consumer divides it by
 * 1000 and gets a date in 1970. `ts` now holds the block timestamp it is named for, and `block`
 * holds the height.
 *
 * An index built before that correction has block heights in `attestations.ts`. The fix is a
 * rebuild, which this index is designed to survive: it is a cache of a public chain, and
 * `test/indexer-replay.test.ts` proves replaying the same events produces the same rows.
 */

export const rfqs = sqliteTable("rfqs", {
  id: integer("id").primaryKey(),
  buyer: text("buyer").notNull(),
  category: text("category").notNull().default(""),
  budget: text("budget").notNull(),
  depositAmount: text("deposit_amount").notNull(),
  buyerStake: text("buyer_stake").notNull(),
  rubricHash: text("rubric_hash").notNull(),
  metadataURI: text("metadata_uri").notNull().default(""),
  requiresProposal: integer("requires_proposal", { mode: "boolean" }).default(false),
  bidDeadline: integer("bid_deadline").notNull(),
  revealDeadline: integer("reveal_deadline").notNull(),
  awardDeadline: integer("award_deadline").notNull(),
  winner: text("winner"),
  awardPrice: text("award_price"),
  evaluationHash: text("evaluation_hash"),
  createdTx: text("created_tx").notNull(),
  createdBlock: integer("created_block").notNull(),
  /** Block timestamp, Unix seconds. Null only for a row indexed before this column existed. */
  createdAt: integer("created_at"),
});

export const bids = sqliteTable(
  "bids",
  {
    rfqId: integer("rfq_id").notNull(),
    bidder: text("bidder").notNull(),
    commitHash: text("commit_hash").notNull(),
    price: text("price"),
    deliverySeconds: integer("delivery_seconds"),
    /** sha256 of the proposal document (RFP mode); null for a price-only RFQ. */
    proposalHash: text("proposal_hash"),
    revealed: integer("revealed", { mode: "boolean" }).notNull().default(false),
    committedTx: text("committed_tx").notNull(),
    committedBlock: integer("committed_block"),
    committedAt: integer("committed_at"),
    revealedTx: text("revealed_tx"),
    revealedBlock: integer("revealed_block"),
    /**
     * When this bidder opened their bid. The reveal window's own asymmetry is measurable from
     * here: a bidder who reveals last has seen every earlier price, and the spec names that as a
     * fact the design does not pretend away.
     */
    revealedAt: integer("revealed_at"),
  },
  (t) => [index("bids_rfq").on(t.rfqId)],
);

/** Every anchored AI decision, with the memo we published for it (verification re-hashes this). */
export const attestations = sqliteTable(
  "attestations",
  {
    subjectId: text("subject_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    kind: text("kind").notNull(),
    actor: text("actor").notNull(),
    model: text("model").notNull(),
    rfqId: integer("rfq_id"),
    winner: text("winner"),
    memo: text("memo"),
    tx: text("tx").notNull(),
    /**
     * The BLOCK TIMESTAMP, Unix seconds — which is what this column has always been named and what
     * it now holds. It was filled with the block height; see the module docstring.
     */
    ts: integer("ts").notNull(),
    /** The block height, under a name that says height. */
    block: integer("block"),
  },
  (t) => [index("attest_rfq").on(t.rfqId)],
);

export const engagements = sqliteTable("engagements", {
  rfqId: integer("rfq_id").primaryKey(),
  supplier: text("supplier").notNull(),
  price: text("price").notNull(),
  milestoneCount: integer("milestone_count").notNull(),
  status: text("status").notNull().default("Active"),
  startedTx: text("started_tx").notNull(),
  startedBlock: integer("started_block"),
  startedAt: integer("started_at"),
  /**
   * When this engagement reached a terminal state, however it reached one: completed, abandoned,
   * resolved after a rejection, or split by an arbiter. Payment latency end to end is
   * `endedAt - startedAt` and needs no round-trip to the chain.
   */
  endedAt: integer("ended_at"),
  endedTx: text("ended_tx"),
  /**
   * WHAT THE TERMINAL EVENT ACTUALLY PAID, from the event's own arguments, because the record had
   * no way to say whether retention came back. `retentionHeld` is released to the supplier at the
   * final acceptance and nothing recorded that it was, so a buyer who paid every milestone and sat
   * on the retention had a clean record. These two amounts plus the sum of `milestones.retention`
   * make the claim checkable rather than assumed.
   */
  settledToSupplier: text("settled_to_supplier"),
  settledToBuyer: text("settled_to_buyer"),
  /** The supplier contested a rejection. A challenged refusal and an unchallenged one are not
   * the same fact about a buyer, and before this both appeared only as `state: "Rejected"`. */
  disputeRaisedAt: integer("dispute_raised_at"),
  disputeTx: text("dispute_tx"),
  /** The arbiter's recorded reason, as a bytes32. Resolvable only if a memo was published for it. */
  disputeReason: text("dispute_reason"),
});

export const milestones = sqliteTable(
  "milestones",
  {
    rfqId: integer("rfq_id").notNull(),
    idx: integer("idx").notNull(),
    jobId: text("job_id").notNull(),
    jobBudget: text("job_budget").notNull(),
    retention: text("retention").notNull(),
    state: text("state").notNull().default("Funded"),
    deliverable: text("deliverable"),
    reason: text("reason"),
    automatic: integer("automatic", { mode: "boolean" }).default(false),
    fundedTx: text("funded_tx"),
    fundedBlock: integer("funded_block"),
    fundedAt: integer("funded_at"),
    submittedTx: text("submitted_tx"),
    submittedBlock: integer("submitted_block"),
    submittedAt: integer("submitted_at"),
    settledTx: text("settled_tx"),
    settledBlock: integer("settled_block"),
    settledAt: integer("settled_at"),
    /**
     * THE COSTLY OMISSION, NOW RECORDED. The adapter is explicit that a buyer who confirms receipt
     * starts their own inspection clock, and one who says nothing "is not allowed to block payment
     * forever" — the clock starts anyway from the transit allowance. So silence is already a
     * distinct, observable behaviour with a different payment consequence, and the record could not
     * see it at all. Null means the buyer never acknowledged arrival.
     */
    receiptConfirmedAt: integer("receipt_confirmed_at"),
    receiptTx: text("receipt_tx"),
    /**
     * The deadline the buyer last moved this milestone to. A SET and not an increment, so that
     * re-applying the same log is a no-op — see `deliveryExtensions` for why that matters.
     */
    extendedTo: integer("extended_to"),
  },
  (t) => [index("ms_rfq").on(t.rfqId)],
);

/**
 * Every time a buyer gave a supplier more time, keyed by the transaction that did it.
 *
 * A TABLE RATHER THAN A COUNTER, AND THE REASON IS IDEMPOTENCE. The indexer advances its cursor
 * AFTER a chunk is applied, so a process that dies in between re-reads that chunk on restart. Every
 * other write here is an upsert or a set and survives that; `extensions = extensions + 1` would not,
 * and the record would claim a buyer granted four extensions because the indexer restarted twice.
 * Keyed by `tx`, a replayed log writes the row it already wrote.
 *
 * It also fits the rule the rest of this record keeps: every line names the event behind it, so a
 * reader checks the mapping instead of trusting the count.
 */
export const deliveryExtensions = sqliteTable(
  "delivery_extensions",
  {
    tx: text("tx").primaryKey(),
    rfqId: integer("rfq_id").notNull(),
    idx: integer("idx").notNull(),
    newDeadline: integer("new_deadline").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [index("ext_rfq").on(t.rfqId)],
);

/**
 * The clarification round: questions from suppliers, answers from the buyer.
 *
 * Every row is signed by its author, so the thread can be checked by anyone without this service
 * being believed about who said what. `anonymous` hides the asker from other readers, never from
 * the signature — a buyer must still be able to prove a question came from a real bidder.
 */
/**
 * What a supplier says about itself.
 *
 * Kept rigidly apart from the track record, which is counted from the chain. Nothing here is
 * verified by anyone: a wallet can call itself whatever it likes, and the only thing the signature
 * establishes is that this address published these words — not that they are true. The directory
 * presents the two in separate columns for that reason, and a buyer who needs a company to really
 * hold ISO 9001 still has to ask for the certificate.
 */
export const profiles = sqliteTable("profiles", {
  address: text("address").primaryKey(),
  name: text("name").notNull(),
  country: text("country").notNull().default(""),
  /** Comma-separated taxonomy keys, matching the RFQ categories. */
  categories: text("categories").notNull().default(""),
  website: text("website").notNull().default(""),
  contact: text("contact").notNull().default(""),
  about: text("about").notNull().default(""),
  signature: text("signature").notNull(),
  ts: integer("ts").notNull(),
});

export const clarifications = sqliteTable(
  "clarifications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    rfqId: integer("rfq_id").notNull(),
    /** The question this answers, or null for a question. */
    parentId: integer("parent_id"),
    author: text("author").notNull(),
    role: text("role").notNull(),
    body: text("body").notNull(),
    bodyHash: text("body_hash").notNull(),
    anonymous: integer("anonymous", { mode: "boolean" }).notNull().default(false),
    signature: text("signature").notNull(),
    ts: integer("ts").notNull(),
  },
  (t) => [index("clar_rfq").on(t.rfqId)],
);

/** One row: how far the indexer has read. */
export const cursor = sqliteTable("cursor", {
  id: integer("id").primaryKey().default(1),
  lastBlock: integer("last_block").notNull().default(0),
  updatedAt: integer("updated_at").default(sql`(unixepoch())`),
});
