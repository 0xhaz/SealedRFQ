import { describe, expect, it } from "vitest";
import { hashRubric } from "../src/rubric.js";
import { STANDARD_RUBRIC, hashScoringRubric } from "../src/scoringRubric.js";
import {
  MEASURABLE,
  STANDARD_AS_V2,
  TenderRubricError,
  checkPublishable,
  rubricFromWeights,
} from "../src/tenderRubric.js";

/**
 * A tender's own scoring rubric: what a buyer may commit to, and what they may not.
 *
 * THE RULE THESE TESTS EXIST FOR. A tender's `rubricHash` is a COMMITMENT fixed in contract storage
 * when the tender is created, and `ProcurementPolicy.checkAward` compares an award against it. So
 * the question "may this rubric be published" is not a validation nicety — it decides whether the
 * tender can ever be awarded. A rubric naming a criterion nothing can measure produces a tender
 * whose award path either scores it against something else or refuses after the bids are in.
 *
 * The evaluator measures a revealed bid and this deployment's own completed engagements. That is
 * the whole measurable set, and these tests are what keeps it from quietly widening.
 */

describe("a buyer's weights become a rubric", () => {
  it("builds one that totals exactly 100%", () => {
    const r = rubricFromWeights({ price: 6000, delivery: 3000, quality: 1000 });
    expect(r.schema).toBe("sealedrfq.rubric.v2");
    expect(r.criteria.map((c) => [c.id, c.weightBps])).toEqual([
      ["price", 6000],
      ["delivery", 3000],
      ["quality", 1000],
    ]);
  });

  it("refuses weights that do not add up, in the buyer's own units", () => {
    // The sentence quotes percentages because that is what the form collects; the arithmetic is in
    // basis points because a hashed document cannot afford a rounding step.
    expect(() => rubricFromWeights({ price: 5000, delivery: 3000, quality: 1000 })).toThrow(
      /total 90.00% and must total exactly 100%/,
    );
  });

  /**
   * A ZERO WEIGHT IS KEPT, NOT DROPPED. The published rubric then says "this tender considered
   * delivery and gave it no weight", which a bidder can read. Dropping it would leave them to guess
   * whether delivery was weighted zero or never considered — different facts about the tender.
   */
  it("keeps a criterion weighted at zero, so the rubric says it was considered", () => {
    const r = rubricFromWeights({ price: 10_000 });
    expect(r.criteria).toHaveLength(MEASURABLE.length);
    expect(r.criteria.find((c) => c.id === "delivery")?.weightBps).toBe(0);
  });

  it("sets each direction from the measurement and not from the caller", () => {
    const r = rubricFromWeights({ price: 5000, delivery: 2500, quality: 2500 });
    expect(r.criteria.find((c) => c.id === "price")?.direction).toBe("lower_is_better");
    expect(r.criteria.find((c) => c.id === "quality")?.direction).toBe("higher_is_better");
  });
});

describe("what may be committed to", () => {
  it("accepts the measurable criteria", () => {
    expect(() => checkPublishable(STANDARD_AS_V2())).not.toThrow();
  });

  /**
   * THE HEADLINE REFUSAL. `rubric.v2` permits arbitrary criteria and the evaluator can measure
   * three, so the schema alone would let a buyer commit a tender to something no evaluation can
   * apply — and they would find out after the bids were in.
   */
  it("refuses a criterion nothing in this deployment can measure", () => {
    const invented = {
      schema: "sealedrfq.rubric.v2",
      version: 1,
      criteria: [
        { id: "price", label: "Price", weightBps: 5000, direction: "lower_is_better" },
        {
          id: "cultural_fit",
          label: "Cultural fit",
          weightBps: 5000,
          direction: "higher_is_better",
        },
      ],
    };
    expect(() => checkPublishable(invented)).toThrow(TenderRubricError);
    expect(() => checkPublishable(invented)).toThrow(/not a criterion this deployment can score/);
    // And it says what the commitment costs, because the refusal is about the award path and not
    // about typing.
    expect(() => checkPublishable(invented)).toThrow(/commitment/);
  });

  it("refuses a direction that contradicts the measurement", () => {
    // Direction is a fact about how the number is read, not a preference. A price scored
    // higher-is-better would rank the most expensive bid first and hash as a legitimate rubric.
    const upsideDown = {
      schema: "sealedrfq.rubric.v2",
      version: 1,
      criteria: [{ id: "price", label: "Price", weightBps: 10_000, direction: "higher_is_better" }],
    };
    expect(() => checkPublishable(upsideDown)).toThrow(/direction is a fact about the measurement/);
  });

  it("refuses a rubric whose weights do not add up, through parseRubric", () => {
    const short = {
      schema: "sealedrfq.rubric.v2",
      version: 1,
      criteria: [{ id: "price", label: "Price", weightBps: 9999, direction: "lower_is_better" }],
    };
    expect(() => checkPublishable(short)).toThrow(/different denominator/);
  });

  it("refuses something that is not a rubric at all, without throwing a parser error", () => {
    expect(() => checkPublishable(null)).toThrow(TenderRubricError);
    expect(() => checkPublishable({ schema: "sealedrfq.rubric.v1" })).toThrow(TenderRubricError);
  });
});

describe("the two schemas stay apart", () => {
  /**
   * BOTH MUST REMAIN RESOLVABLE, which sub-project 2's spec requires: "Packs already published
   * committed a v1 hash and keep it." A tender with no rubric commits `hashScoringRubric` over the
   * three standard weights; one with a rubric commits `hashRubric` over its own document. The two
   * must never collide, or a v1 tender could be awarded against a v2 rubric and the hash check —
   * the only thing standing between a published promise and an arbitrary one — would pass.
   */
  it("hashes the standard weights differently under v1 and v2", () => {
    const v1 = hashScoringRubric(STANDARD_RUBRIC);
    const v2 = hashRubric(STANDARD_AS_V2());
    expect(v1).not.toBe(v2);
  });

  it("gives the same v2 rubric the same hash every time, whatever order it was written in", () => {
    // `hashCanonical` sorts keys, so two callers that disagree about field order still agree about
    // the tender. This is what lets the evaluator rebuild the hash from a published document.
    const a = rubricFromWeights({ price: 5000, delivery: 3000, quality: 2000 });
    const b = rubricFromWeights({ quality: 2000, price: 5000, delivery: 3000 });
    expect(hashRubric(a)).toBe(hashRubric(b));
  });

  it("changes the hash when any weight moves, which is the point of committing to it", () => {
    const a = rubricFromWeights({ price: 5000, delivery: 3000, quality: 2000 });
    const b = rubricFromWeights({ price: 5100, delivery: 2900, quality: 2000 });
    expect(hashRubric(a)).not.toBe(hashRubric(b));
  });
});
