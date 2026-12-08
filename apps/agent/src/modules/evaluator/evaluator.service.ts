import { Injectable, Logger } from "@nestjs/common";
import {
  AttestationKinds,
  type Candidate,
  type DecisionMemo,
  MEMO_SCHEMA,
  type Rubric as RubricV2,
  STANDARD_RUBRIC,
  type ScoringRubric,
  checkRequirements,
  describeWindow,
  hashCanonical,
  hashRubric,
  hashScoringRubric,
  parseRubric,
  scoreAll,
} from "@sealedrfq/shared";
import { eq, sql } from "drizzle-orm";
import { type Hex, stringToHex } from "viem";
import { db, schema } from "../../db/index.js";
import { ChainService } from "../chain/chain.service.js";
import { loadMetadata } from "./metadata.js";

/** Re-exported so existing importers keep working; the definition now lives in @sealedrfq/shared. */
export type Rubric = ScoringRubric;

/*
 * The same constant the publish flow commits a hash of. It has to be the same object, not the same
 * three numbers written twice: `verified` is literally the comparison of this hash against the
 * tender's, so a second copy that drifted would make every tender unawardable again.
 */
const DEFAULT_RUBRIC: Rubric = STANDARD_RUBRIC;

/**
 * Which rubric a tender committed to, and therefore which arithmetic scores it.
 *
 * A DISCRIMINATED UNION RATHER THAN AN OPTIONAL FIELD, because the two are not variants of one
 * shape: v1 is three weights summed as percentages, v2 is a document of criteria scored in basis
 * points with a published tie-break. They hash differently, score differently, and the only thing
 * they share is that a tender committed to exactly one of them before bidding opened.
 */
type Scoring = { kind: "v1"; rubric: ScoringRubric } | { kind: "v2"; rubric: RubricV2 };

/**
 * A `sealedrfq.rubric.v2` document, or null.
 *
 * `parseRubric` is the authority and it THROWS — it refuses weights that do not total 10000, and
 * duplicate ids, because "a rubric that does not add up scores every bid against a different
 * denominator". Here a malformed document is not an error to raise: it is one of several places
 * this evaluator looks, and the next place may hold the real one. So the throw is converted to a
 * null and the search continues.
 */
function asRubricV2(value: unknown): RubricV2 | null {
  if (!value || typeof value !== "object") return null;
  if ((value as { schema?: unknown }).schema !== "sealedrfq.rubric.v2") return null;
  try {
    return parseRubric(value);
  } catch {
    return null;
  }
}

/** The three standard weights, in the shape v1 hashes. Shape only; the hash decides whether to trust it. */
function asRubricV1(value: unknown): ScoringRubric | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!ok(v.price) || !ok(v.delivery) || !ok(v.quality)) return null;
  return { price: v.price as number, delivery: v.delivery as number, quality: v.quality as number };
}
/**
 * What the memo records as the thing that made the decision.
 *
 * Named for what it is rather than for what it is not. The default scorer is weighted rubric
 * arithmetic over the published criteria, reproducible by anyone holding the same bids — and for a
 * decision that moves money and is anchored on-chain, that reproducibility is the feature, not a
 * gap waiting for a model. It was called `mock-rubric-v1`, which read as "unfinished" to everyone
 * who saw it on a tender and undersold the one property the audit endpoint depends on.
 *
 * `mock` is still accepted as a value so existing deployments keep working; `rubric` says the same
 * thing better. Anything else names a real provider and is recorded verbatim.
 *
 * Must fit in 31 bytes: the AttestationLog stores it as a `bytes32`.
 */
const DETERMINISTIC = "deterministic-rubric-v1";

/**
 * What scored the bids, recorded in the attestation and therefore permanent.
 *
 * It used to accept any string and write it verbatim, so `LLM_PROVIDER=claude-opus-5` would anchor
 * "claude-opus-5" against a decision made by arithmetic — a model that was never called, named
 * on-chain, for ever, by the one system whose argument is that claims should be checkable. No
 * provider is implemented: there is no SDK in `package.json`, no API key is read and no request is
 * made anywhere.
 *
 * So anything other than the deterministic scorer is refused at startup rather than mislabelled at
 * attestation time. When a provider is genuinely wired in, this is the line that admits it.
 */
const ACCEPTED = new Set(["", "mock", "rubric", DETERMINISTIC]);
const RAW = process.env.LLM_PROVIDER ?? "";
if (!ACCEPTED.has(RAW)) {
  throw new Error(
    `LLM_PROVIDER="${RAW}" names a provider that is not implemented. The evaluator scores deterministically and calls no model, so recording that name in an attestation would be false. Unset it, or use "rubric".`,
  );
}
const MODEL = DETERMINISTIC;

/**
 * Scores revealed bids against the rubric the buyer published *before* bidding opened.
 *
 * The rubric's weights live in the RFQ metadata, not on-chain — only their hash is. So the scorer
 * reconstructs the rubric from the metadata and checks it against `rubricHash`; if it does not
 * match, it refuses to score rather than invent criteria after seeing the prices.
 *
 * The default scorer is deterministic rubric arithmetic and needs no API key. That is a deliberate
 * choice rather than a stand-in: the memo is hash-anchored and `/audit/:id` re-hashes it, so a
 * scorer that answers differently on a re-run would weaken the claim from "anyone can recompute
 * this decision" to "this is what a model said once". A model-backed scorer plugs in behind the
 * same interface, and where one earns its place — reading an unstructured proposal — it should
 * extract facts for this scorer to weigh rather than emit a score of its own.
 */
@Injectable()
export class EvaluatorService {
  private readonly log = new Logger(EvaluatorService.name);

  /** What the memo will record as the decider, so callers can read it without provoking one. */
  static modelId(): string {
    return MODEL;
  }

  constructor(private readonly chain: ChainService) {}

  /**
   * Find the rubric this tender committed to, under whichever schema it used, and verify it.
   *
   * TWO SCHEMAS, BOTH RESOLVABLE, WHICH IS A REQUIREMENT AND NOT A CONVENIENCE. Every tender
   * published before `requests` could carry a rubric committed `hashScoringRubric` over the three
   * standard weights under `sealedrfq.rubric.v1`, and that hash is immutable in contract storage.
   * A tender with its own rubric commits `hashRubric` over a `sealedrfq.rubric.v2` document. Each
   * is hashed by its own function — they are not two spellings of one thing, and hashing a v2
   * document with the v1 function produces a value that matches nothing.
   *
   * THE HASH IS THE COMMITMENT AND THE URL IS ONLY A CONVENIENCE, which is what makes looking in
   * more than one place safe. `metadata.ts` says the same thing about its cache: "safe because the
   * caller only trusts what matches `rubricHash`". So this tries the places a rubric can be, and
   * every one of them ends at the same comparison — a document that does not hash to the tender's
   * committed value is reported unverified no matter where it came from.
   *
   * WHERE IT LOOKS, IN ORDER. The sibling `rubric.json` beside the notice, which is where this
   * application publishes a per-tender rubric; then the metadata document itself, which covers an
   * inline JSON `metadataURI` and anything published by another tool; then the standard weights,
   * which is what a tender with no rubric of its own committed to and is the answer for almost
   * every tender in existence.
   *
   * A FETCH THAT FAILS IS UNVERIFIED AND NOT AN EXCEPTION. An unreachable document is
   * indistinguishable from a wrong one as far as scoring goes, and the honest answer either way is
   * that the criteria could not be confirmed.
   */
  async rubricFor(
    metadataURI: string,
    rubricHash: string,
  ): Promise<{ scoring: Scoring; verified: boolean; published: unknown }> {
    const wanted = rubricHash.toLowerCase();
    let published: unknown = null;

    // The metadata document is loaded first regardless, because `evaluate` reads the buyer's stated
    // requirements out of it even when the rubric comes from somewhere else.
    try {
      published = await loadMetadata(metadataURI);
    } catch (e) {
      this.log.warn(`could not load metadata for scoring: ${e instanceof Error ? e.message : e}`);
    }

    for (const candidate of [await this.publishedRubric(metadataURI), published]) {
      const found = (candidate as { rubric?: unknown } | null)?.rubric ?? candidate;
      const v2 = asRubricV2(found);
      if (v2) {
        return {
          scoring: { kind: "v2", rubric: v2 },
          verified: hashRubric(v2).toLowerCase() === wanted,
          published,
        };
      }
      const v1 = asRubricV1(found);
      if (v1) {
        return {
          scoring: { kind: "v1", rubric: v1 },
          verified: hashScoringRubric(v1).toLowerCase() === wanted,
          published,
        };
      }
    }

    return {
      scoring: { kind: "v1", rubric: DEFAULT_RUBRIC },
      verified: hashScoringRubric(DEFAULT_RUBRIC).toLowerCase() === wanted,
      published,
    };
  }

  /**
   * The per-tender rubric this application publishes beside the notice, or null.
   *
   * A CONVENTION RATHER THAN A SECOND ON-CHAIN POINTER, and the hash is what makes that sound.
   * `metadataURI` is fixed in contract storage when the tender is created and for every tender so
   * far it is the human-readable notice page — an HTML document, which `loadMetadata` cannot parse
   * and correctly reports as nothing. Repointing it at JSON would split old tenders from new ones
   * on a value neither can change afterwards, so the machine-readable rubric lives at a known
   * sibling path instead and the committed hash decides whether to believe it.
   *
   * Null on anything unexpected: no URI, a URI that is inline JSON rather than a location, or a
   * fetch that did not answer. None of those is an error here — the caller has two more places to
   * look and a default that is right for almost every tender.
   */
  private async publishedRubric(metadataURI: string): Promise<unknown | null> {
    const uri = (metadataURI ?? "").trim();
    if (!uri || uri.startsWith("{")) return null;
    try {
      return await loadMetadata(`${uri.replace(/\/$/, "")}/rubric.json`);
    } catch (e) {
      this.log.debug?.(`no published rubric beside ${uri}: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * Build the decision memo. Deterministic and explainable: price and delivery are scored relative
   * to the best revealed bid, and "quality" uses the supplier's own completed history on this
   * deployment rather than an opinion the contract cannot check.
   */
  async evaluate(rfqId: number): Promise<{ memo: DecisionMemo; rubricVerified: boolean }> {
    const rfq = db.select().from(schema.rfqs).where(eq(schema.rfqs.id, rfqId)).get();
    if (!rfq) throw new Error(`RFQ ${rfqId} is not indexed yet`);
    // Ordered explicitly. Without it SQLite is free to return rows however it likes, which makes
    // the input to the scoring pass — and anything that reads it before the sort — unstable.
    const revealed = db
      .select()
      .from(schema.bids)
      .where(sql`${schema.bids.rfqId} = ${rfqId} and ${schema.bids.revealed} = 1`)
      .orderBy(schema.bids.bidder)
      .all();
    if (revealed.length === 0) throw new Error(`RFQ ${rfqId} has no revealed bids`);

    const { scoring, verified, published } = await this.rubricFor(rfq.metadataURI, rfq.rubricHash);
    // The memo records what made the decision, and under v2 that is the whole document rather than
    // three numbers. `inputsHash` hashes it either way, so a reader rebuilding the hash needs the
    // same value this scored with.
    const rubric = scoring.rubric;
    const weightTotal =
      scoring.kind === "v1"
        ? scoring.rubric.price + scoring.rubric.delivery + scoring.rubric.quality || 1
        : 1;
    const budget = BigInt(rfq.budget);

    // Read from the chain rather than the index: `RFQCreated` does not carry the delivery window,
    // and an evaluation is rare enough that one extra call costs nothing.
    //
    // Zero means "do not measure delivery against anything", which covers both an RFQ that set no
    // window and a read that did not come back. Failing the whole evaluation because one advisory
    // field was unreadable would be the wrong trade: the deliverability check is this evaluator's
    // own policy, not a rule the contract enforces, so losing it degrades the memo rather than
    // invalidating it. It is logged so that absence is visible rather than assumed.
    let deliveryWindow = 0;
    try {
      const onChain = await this.chain.publicClient.readContract({
        ...this.chain.registry,
        functionName: "getRFQ",
        args: [BigInt(rfqId)],
      });
      deliveryWindow = Number(onChain.deliveryWindow ?? 0);
    } catch (e) {
      this.log.warn(
        `RFQ ${rfqId}: could not read the delivery window, so bids are not screened against it (${e instanceof Error ? e.message : e})`,
      );
    }
    const bestPrice = revealed.reduce(
      (m, b) => (BigInt(b.price ?? "0") < m ? BigInt(b.price ?? "0") : m),
      BigInt(revealed[0].price ?? "0"),
    );
    // A bid with no recorded delivery scores as the worst possible rather than the best, so a
    // missing value can never win on speed.
    const NO_DELIVERY = 9999 * 86_400;
    const bestSeconds = Math.min(...revealed.map((b) => b.deliverySeconds ?? NO_DELIVERY));

    /*
     * THE MEASUREMENTS, TAKEN ONCE AND SHARED BY BOTH RUBRIC SCHEMAS.
     *
     * What the evaluator can observe is the same whichever rubric a tender committed to: the price
     * and delivery on a revealed bid, and this deployment's own count of that supplier's completed
     * engagements. Only the arithmetic over those three numbers differs. Measuring separately per
     * schema is how the two would come to disagree about what a bid offered, which is the one
     * disagreement neither hash would catch.
     */
    const scores = revealed.map((b) => {
      const price = BigInt(b.price ?? "0");
      const secs = b.deliverySeconds ?? NO_DELIVERY;
      const priceScore = price > 0n ? Number((bestPrice * 10_000n) / price) / 100 : 0;
      const deliveryScore = secs > 0 ? (bestSeconds / secs) * 100 : 0;
      const completed = db
        .select()
        .from(schema.engagements)
        .where(
          sql`${schema.engagements.supplier} = ${b.bidder} and ${schema.engagements.status} = 'Completed'`,
        )
        .all().length;
      const qualityScore = Math.min(100, 50 + completed * 10);

      const redFlags: string[] = [];
      if (price > budget) redFlags.push(`bid ${price} exceeds the published budget ${budget}`);
      // A bid that cannot be delivered inside the tender's own window is non-compliant in the same
      // way an over-budget bid is. It is worth catching here because the consequence lands on the
      // supplier: award them and the first milestone's deadline is already impossible, so they
      // forfeit the escrow and their performance stake for missing a date they never agreed to.
      if (deliveryWindow > 0 && secs > deliveryWindow) {
        redFlags.push(
          `bid promises ${describeWindow(secs)} but this tender allows ${describeWindow(deliveryWindow)}`,
        );
      }
      if (rfq.requiresProposal && !b.proposalHash) {
        redFlags.push("no proposal document bound to this bid");
      }
      if (price * 2n < bestPrice * 2n && price * 100n < budget * 40n) {
        redFlags.push("bid is under 40% of budget: check scope understanding");
      }
      if (completed === 0) redFlags.push("no completed engagements on this deployment");

      // Buyer requirements, screened at reveal. They live in the metadata document whose hash was
      // fixed before bidding, so the bar cannot have moved since. Checkable ones become red flags;
      // stated-but-unprovable ones are reported as needing a person rather than quietly passed.
      const { failed, unverified } = checkRequirements(
        { deliverySeconds: secs, completed },
        (published as { requirements?: unknown } | null)?.requirements,
      );
      redFlags.push(...failed);

      const totalBps =
        scoring.kind === "v1"
          ? Math.round(
              ((priceScore * scoring.rubric.price +
                deliveryScore * scoring.rubric.delivery +
                qualityScore * scoring.rubric.quality) /
                weightTotal) *
                100,
            )
          : 0; // filled in below by the rubric's own arithmetic
      return {
        bidder: b.bidder,
        price: String(price),
        deliverySeconds: secs,
        criteria: {
          price: Math.round(priceScore * 100) / 100,
          delivery: Math.round(deliveryScore * 100) / 100,
          quality: qualityScore,
        },
        totalBps: Math.max(0, Math.min(10_000, totalBps)),
        redFlags,
        // The raw measurements, kept for the v2 pass below and stripped before the memo is built.
        measured: { price, secs, completed },
        ...(unverified.length ? { unverified } : {}),
      };
    });

    /*
     * UNDER v2 THE RUBRIC'S OWN ARITHMETIC DECIDES, and it is not the same arithmetic.
     *
     * `scoreAll` works in integers from end to end — "0.1 + 0.2 differs from 0.3, summation order
     * changes results, and a reader recomputing a score in another language would get a number
     * close to ours and not equal to it. 'Close' fails a hash comparison exactly as badly as
     * 'wrong'." It also publishes its own tie-break and scores each criterion relative to the best
     * value in the field, which is what makes a per-tender weighting mean anything.
     *
     * The memo's `criteria` are 0-100 by its schema while `scoreAll` works in basis points, so they
     * are divided on the way out. `totalBps` is already the unit the memo wants.
     *
     * ONLY THE SCORES ARE TAKEN, NOT THE ORDER. `scoreAll` sorts by its own published cascade, and
     * this service already has one — total, then cheaper, then quicker, then the lower address —
     * which is declared in the sort below and readable from the memo itself. Keeping one tie-break
     * for both schemas means a losing bidder recomputes the same way whichever rubric the tender
     * used; taking the rubric's order under v2 would make the tie-break depend on which schema the
     * buyer happened to publish, which is a worse thing to have to explain than either rule.
     */
    if (scoring.kind === "v2") {
      const candidates: Candidate[] = scores.map((s) => ({
        bidder: s.bidder,
        values: {
          price: s.measured.price,
          delivery: BigInt(s.measured.secs),
          quality: BigInt(s.measured.completed),
        },
      }));
      const byBidder = new Map(scoreAll(scoring.rubric, candidates).map((r) => [r.bidder, r]));
      for (const s of scores) {
        const scored = byBidder.get(s.bidder);
        if (!scored) continue;
        s.totalBps = scored.totalBps;
        s.criteria = Object.fromEntries(
          Object.entries(scored.criteria).map(([id, bps]) => [id, Math.round(bps) / 100]),
        ) as typeof s.criteria;
      }
    }

    /**
     * A total order, declared rather than inherited.
     *
     * Sorting on score alone left ties to `Array.sort`'s stability, which meant they were settled
     * by whatever order SQLite returned rows in — no `ORDER BY`, no guarantee, and nothing a
     * losing supplier could reproduce. For a memo that claims the same inputs always give the same
     * answer, that is the one place the claim was not true.
     *
     * The cascade below is every tiebreak in turn, and each step is readable from the memo itself:
     * cheaper wins, then quicker, then the lower address. The last is arbitrary — someone has to
     * win — but it is arbitrary *and fixed*, which is the property that matters. It is not worth
     * gaming either: reaching it requires matching a rival's price and delivery exactly, and in a
     * sealed tender you cannot see them, while in an open one undercutting wins outright.
     */
    scores.sort(
      (a, b) =>
        b.totalBps - a.totalBps ||
        (BigInt(a.price) < BigInt(b.price) ? -1 : BigInt(a.price) > BigInt(b.price) ? 1 : 0) ||
        a.deliverySeconds - b.deliverySeconds ||
        a.bidder.toLowerCase().localeCompare(b.bidder.toLowerCase()),
    );
    const best = scores[0];
    /**
     * Two kinds of non-compliance, kept apart because they are not the same kind of fact.
     *
     * Over budget is a rule the *contract* enforces: award it and the transaction reverts, so
     * recommending it would be recommending something impossible. Over the delivery window is a
     * rule the contract does not enforce — it would let the award through, and then the first
     * milestone's deadline would already be unreachable and the supplier would forfeit their stake
     * for it. Excluding that is this evaluator's judgement, not the chain's, and the memo says so
     * in those terms rather than claiming the contract would refuse.
     */
    const overBudget = (s: { price: string }) => BigInt(s.price) > budget;
    const overWindow = (s: { deliverySeconds: number }) =>
      deliveryWindow > 0 && s.deliverySeconds > deliveryWindow;
    const winner = scores.filter((s) => !overBudget(s) && !overWindow(s))[0];

    const inputsHash = hashCanonical({
      budget: String(budget),
      deliveryWindow,
      rubric,
      bids: revealed.map((b) => ({
        bidder: b.bidder,
        price: b.price,
        delivery: b.deliverySeconds === null ? null : describeWindow(b.deliverySeconds),
        proposalHash: b.proposalHash,
      })),
    });

    const runnerUp =
      best.bidder !== winner?.bidder
        ? overBudget(best)
          ? ` ${best.bidder} scored higher overall but bids above the published budget, which the contract would reject.`
          : ` ${best.bidder} scored higher overall but promises ${describeWindow(best.deliverySeconds)} against a ${describeWindow(deliveryWindow)} delivery window, so its first milestone would expire before it could be delivered.`
        : "";
    const rationale = !verified
      ? "The rubric published with this RFQ does not match the hash fixed on-chain, so the bids cannot be scored against the agreed criteria."
      : winner
        ? `${winner.bidder} scores highest within budget (${winner.totalBps / 100}/100) on price ${winner.criteria.price}, delivery ${winner.criteria.delivery}, quality ${winner.criteria.quality}.${runnerUp}`
        : scores.every(overBudget)
          ? "Every revealed bid is above the published budget; no award can be recommended."
          : `No revealed bid is both within the published budget and deliverable inside the ${describeWindow(deliveryWindow)} delivery window; no award can be recommended.`;

    const memo: DecisionMemo = {
      schema: MEMO_SCHEMA,
      rfqId: String(rfqId),
      kind: "AWARD_RECOMMENDATION",
      actor: (this.chain.address("EVALUATOR") ??
        "0x0000000000000000000000000000000000000000") as Hex,
      model: MODEL,
      ts: Math.floor(Date.now() / 1000),
      inputsHash,
      rubricHash: rfq.rubricHash as Hex,
      /*
       * THE RAW MEASUREMENTS ARE STRIPPED HERE, AND IT MATTERS MORE THAN TIDINESS. `hashMemo` and
       * `inputsHash` run over whatever this object holds, so a working field left on a score would
       * become part of the anchored hash — and the memo published for verification would have to
       * carry it forever, or re-hashing it would fail. `measured` exists only to carry the shared
       * measurements from the measuring pass to the v2 arithmetic.
       */
      scores: scores.map(({ measured: _measured, ...score }) => score),
      rationale,
      decision:
        verified && winner
          ? { outcome: "RECOMMEND", bidder: winner.bidder as Hex, amount: winner.price }
          : { outcome: "NO_AWARD" },
    };
    return { memo, rubricVerified: verified };
  }

  /** Anchor the memo on-chain and store it, so anyone can re-hash it against the anchor. */
  async evaluateAndAttest(rfqId: number) {
    /*
     * Refuse to anchor a recommendation before bidding has finished revealing.
     *
     * Scoring itself is harmless early — a revealed bid is already public. Anchoring is not. An
     * attestation is what makes an award possible, it is bound to `(rfqId, winner)`, and once one
     * exists the scheduler skips the RFQ as already scored. So without this check a buyer could
     * wait until their preferred supplier and one weak bid had revealed, pay for an evaluation,
     * and award on a memo that never saw the rest of the field — with `minRevealedBids` at 2, the
     * contract would allow it. The sealed round would be decided by who revealed first.
     *
     * The paid endpoint is the only route to an early memo, which is why the guard lives here
     * rather than in the scheduler: the scheduler already waits for this deadline.
     */
    const row = db.select().from(schema.rfqs).where(eq(schema.rfqs.id, rfqId)).get();
    if (!row) throw new Error(`RFQ ${rfqId} is not indexed yet`);
    const now = Math.floor(Date.now() / 1000);
    if (row.revealDeadline > now) {
      throw new Error(
        `RFQ ${rfqId} is still revealing: bids can be revealed for another ${row.revealDeadline - now}s. A recommendation anchored now would not have seen every bid, so it is refused.`,
      );
    }

    const { memo, rubricVerified } = await this.evaluate(rfqId);
    const payloadHash = hashCanonical(memo);
    const winner = memo.decision.bidder;

    const subject = winner
      ? await this.chain.publicClient.readContract({
          ...this.chain.registry,
          functionName: "awardSubject",
          args: [BigInt(rfqId), winner as Hex],
        })
      : BigInt(rfqId);

    const kind = winner ? AttestationKinds.AWARD_RECOMMENDATION : AttestationKinds.AWARD_REJECTION;
    const existing = db
      .select()
      .from(schema.attestations)
      .where(sql`${schema.attestations.payloadHash} = ${payloadHash}`)
      .get();

    let tx = existing?.tx ?? null;
    if (!existing) {
      tx = await this.chain.send("EVALUATOR", {
        ...this.chain.attestationLog,
        functionName: "attest",
        args: [kind, subject, payloadHash, stringToHex(MODEL.slice(0, 31), { size: 32 })],
      });
      this.log.log(`attested ${winner ? "recommendation" : "no-award"} for RFQ ${rfqId}: ${tx}`);
    }

    db.insert(schema.attestations)
      .values({
        subjectId: String(subject),
        payloadHash,
        kind: winner ? "AWARD_RECOMMENDATION" : "AWARD_REJECTION",
        actor: memo.actor,
        model: MODEL,
        rfqId,
        winner: winner ?? null,
        memo: JSON.stringify(memo),
        tx: tx ?? "",
        ts: memo.ts,
      })
      .onConflictDoUpdate({
        target: [schema.attestations.subjectId, schema.attestations.payloadHash],
        set: { memo: JSON.stringify(memo), rfqId, winner: winner ?? null },
      })
      .run();

    return { memo, payloadHash, tx, rubricVerified, subject: String(subject) };
  }
}
