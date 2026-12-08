import { type Criterion, RUBRIC_SCHEMA, type Rubric, parseRubric } from "./rubric.js";
import { STANDARD_RUBRIC } from "./scoringRubric.js";

/**
 * Which criteria a tender may actually be scored against, and how a buyer's weights become a rubric.
 *
 * THE CONSTRAINT THAT SHAPES ALL OF THIS: the evaluator can only score what it can measure. It sees
 * a revealed bid — a price and a delivery time — and this deployment's own record of a supplier's
 * completed engagements. It does not read proposals, and it has no opinion about anything that is
 * not a number it can obtain the same way twice.
 *
 * `rubric.v2` is deliberately more general than that: arbitrary criteria, each with an id, a weight
 * and a direction. The generality is right for the schema and wrong for what a buyer may publish
 * today, because a tender's `rubricHash` is a COMMITMENT. A buyer who named "cultural fit" would
 * commit the tender to criteria no evaluation can apply, and the award path would then either score
 * it against something else or refuse — the first silently wrong, the second after the bids are in.
 *
 * So the buyer chooses weights over the measurable set. That is a smaller promise than "any criteria
 * you like" and it is one the system can keep, which is the trade this whole codebase keeps making.
 * The publish form says so in those terms rather than offering a free-text criterion and failing
 * later.
 *
 * WHAT WOULD LIFT THE RESTRICTION, named so it is a deferral and not a limit of the design: scoring
 * a qualitative criterion needs evidence extracted from the quality envelope, which sub-project 2
 * seals and unseals but does not read. `rubric.v2` already carries an `Evidence` type for exactly
 * that, and `scoreAll` already threads it through. The schema is ready; the measurement is not.
 */

/** A criterion the evaluator can obtain a number for, without reading a document or forming a view. */
export type MeasurableId = "price" | "delivery" | "quality";

export const MEASURABLE: ReadonlyArray<{
  id: MeasurableId;
  label: string;
  direction: Criterion["direction"];
  /** What the evaluator actually reads, in the buyer's words. Shown beside the weight. */
  measuredBy: string;
}> = [
  {
    id: "price",
    label: "Price",
    direction: "lower_is_better",
    measuredBy: "the revealed price, scored against the lowest revealed on this tender",
  },
  {
    id: "delivery",
    label: "Delivery time",
    direction: "lower_is_better",
    measuredBy: "the delivery window the bid offered, scored against the shortest revealed",
  },
  {
    id: "quality",
    label: "Track record",
    direction: "higher_is_better",
    measuredBy:
      "engagements this supplier has completed on this deployment — a count of events on a public chain, not an opinion",
  },
];

export class TenderRubricError extends Error {}

/**
 * Turn a buyer's weights into a rubric, or refuse with a sentence they can act on.
 *
 * BASIS POINTS AND NOT PERCENTAGES, because `rubric.v2` scores in integers throughout and a rubric
 * is hashed: a percentage that arrived as 33.33 would have to be rounded somewhere, and two callers
 * rounding differently produce two hashes for one intention. The form collects whole percentages and
 * multiplies by 100, so every weight a buyer can express is exact.
 *
 * A ZERO WEIGHT IS KEPT AND NOT DROPPED. A criterion weighted zero still appears in the rubric, so
 * the published document says "this tender considered delivery and gave it no weight" rather than
 * being silent about it — which a bidder reading the rubric would otherwise have to guess at.
 */
export function rubricFromWeights(weightsBps: Partial<Record<MeasurableId, number>>): Rubric {
  const criteria: Criterion[] = MEASURABLE.map((m) => ({
    id: m.id,
    label: m.label,
    weightBps: weightsBps[m.id] ?? 0,
    direction: m.direction,
  }));

  const total = criteria.reduce((n, c) => n + c.weightBps, 0);
  if (total !== 10_000) {
    throw new TenderRubricError(
      `the weights total ${(total / 100).toFixed(2)}% and must total exactly 100%. A rubric that does not add up scores every bid against a different denominator.`,
    );
  }
  for (const c of criteria) {
    if (!Number.isInteger(c.weightBps) || c.weightBps < 0) {
      throw new TenderRubricError(`"${c.label}" has a weight that is not a whole percentage`);
    }
  }

  // `parseRubric` is still the authority: it re-checks the total, refuses duplicate ids, and is what
  // `hashRubric` runs before hashing. Calling it here means a rubric that would fail at publication
  // fails at the form instead.
  return parseRubric({ schema: RUBRIC_SCHEMA, version: 1, criteria });
}

/** The standard weights as a v2 rubric, for a buyer who wants the default made explicit. */
export const STANDARD_AS_V2 = (): Rubric =>
  rubricFromWeights({
    price: STANDARD_RUBRIC.price * 100,
    delivery: STANDARD_RUBRIC.delivery * 100,
    quality: STANDARD_RUBRIC.quality * 100,
  });

/**
 * Whether a stored value is a rubric this application will publish, with the reason when it is not.
 *
 * SHAPE AND MEASURABILITY ARE TWO DIFFERENT CHECKS and both are made here. `parseRubric` answers the
 * first; the second is this module's own, and it is the one that stops a tender committing to
 * criteria nothing can score. A rubric that arrived from outside this application — restored from a
 * backup, written by a script — gets both.
 */
export function checkPublishable(value: unknown): Rubric {
  let rubric: Rubric;
  try {
    rubric = parseRubric(value);
  } catch (e) {
    throw new TenderRubricError(
      e instanceof Error ? e.message : "that is not a scoring rubric this application can publish",
    );
  }
  const measurable = new Set<string>(MEASURABLE.map((m) => m.id));
  for (const c of rubric.criteria) {
    if (!measurable.has(c.id)) {
      throw new TenderRubricError(
        `"${c.id}" is not a criterion this deployment can score. The evaluator reads a revealed bid and this deployment's own completed engagements, so it can measure ${MEASURABLE.map((m) => m.id).join(", ")} and nothing else. A tender's rubric hash is a commitment, and committing to a criterion nothing can apply is a promise the award path cannot keep.`,
      );
    }
    const expected = MEASURABLE.find((m) => m.id === c.id);
    if (expected && c.direction !== expected.direction) {
      throw new TenderRubricError(
        `"${c.id}" is scored ${expected.direction.replace(/_/g, " ")} and the rubric says ${c.direction.replace(/_/g, " ")}. The direction is a fact about the measurement, not a preference.`,
      );
    }
  }
  return rubric;
}
