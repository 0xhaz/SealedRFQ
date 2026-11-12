import { hashCanonical } from "./memo.js";

/**
 * The weights the evaluator actually scores with, and the hash a tender commits to.
 *
 * This exists because three rubric notions had grown apart and nothing joined them. `rubric.ts`
 * holds a richer `sealedrfq.rubric.v2` model that only the copilot and its own test use; the
 * evaluator scores with a private `{ price, delivery, quality }` under `sealedrfq.rubric.v1`; and
 * the publish flow committed a hash of a placeholder string that neither could reproduce. The
 * consequence was not cosmetic — the evaluator compares the on-chain `rubricHash` against the hash
 * of what it scored with, a placeholder never matched, so `verified` was false, no winner was ever
 * recommended, and `RFQRegistry.award` reverted on the missing attestation. A tender published by
 * the application could be bid on and revealed, and then had no exit but `closeNoAward`.
 *
 * So the scoring rubric is defined once, here, and both sides import it. Publishing the same
 * constant the evaluator falls back to is what makes `verified` true; a second copy of these three
 * numbers anywhere would quietly reintroduce the bug the moment one of them changed.
 *
 * **This is not the end state.** A buyer should set criteria per tender, and the tender should
 * commit to those — that is what `rubric.v2` is shaped for and what the RFC asks for. Until
 * `requests` can carry a rubric, every published tender commits to the standard weights below,
 * which is a real and checkable commitment rather than a placeholder, and the publish page says so.
 */
export const SCORING_RUBRIC_SCHEMA = "sealedrfq.rubric.v1" as const;

/** The weighted criteria the deterministic scorer applies. They must total 100. */
export type ScoringRubric = { price: number; delivery: number; quality: number };

export const STANDARD_RUBRIC: ScoringRubric = { price: 50, delivery: 30, quality: 20 };

/**
 * The `rubricHash` a tender carries, over the canonical form of its criteria.
 *
 * `hashCanonical` sorts keys, so the hash does not depend on the order they were written in — two
 * callers that disagree about field order must still agree about the tender.
 */
export const hashScoringRubric = (criteria: ScoringRubric = STANDARD_RUBRIC) =>
  hashCanonical({ schema: SCORING_RUBRIC_SCHEMA, criteria });
