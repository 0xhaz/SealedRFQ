/**
 * The line gate G8 draws, enforced where it cannot be forgotten.
 *
 * G8 is "AI cannot award, release escrow or change criteria", and it is a stop/go gate. The
 * evaluator holds the same line by refusing at startup if `LLM_PROVIDER` names anything other than
 * its deterministic scorer, rather than letting a model's opinion be anchored under a label that
 * says "arithmetic". This is the copilot's version of that refusal.
 *
 * Three gates, none of which is a comment:
 *
 *  1. Configuration, here, at module load. A deployment that asks the copilot to score, rank or
 *     award does not start.
 *  2. Shape, in `copilot.analysis.ts`. The schema has nowhere to put a supplier, a number against a
 *     supplier, or a preferred anything, and a model that invents such a field is refused rather
 *     than having it stripped. See `FORBIDDEN_KEYS`.
 *  3. Vocabulary, in `copilot.service.ts`. The model is never told who wrote which response — it
 *     sees `S1`, `S2`, … — so it cannot name a preferred supplier even in prose. A statement that
 *     mentions an alias is dropped, because a claim about one respondent is not a market finding.
 *
 * Ranking bids is the evaluator's job, against a rubric the buyer published and hashed before
 * bidding opened. Nothing in this directory imports it, and nothing here produces a number a
 * supplier could be sorted by.
 */

/**
 * The one thing this service may be configured to be, checked at import.
 *
 * `COPILOT_ROLE` exists because the obvious way to misuse a module that already reads every
 * response and already holds an API key is to point it at the decision: set it to `evaluator` and
 * save running a second service. It would appear to work. The output would carry no hash, nothing
 * could recompute it, and a losing supplier would be told a model had read their bid — which is the
 * failure G8 exists to prevent.
 *
 * So the process does not start. `ACCEPTED` can be widened by a future author who has read the gate
 * and decided something belongs here; it cannot be widened by a deployment. This mirrors
 * `EvaluatorService`'s refusal on `LLM_PROVIDER`, for the same reason and in the same place.
 */
const ACCEPTED_ROLES = new Set(["", "advisory"]);
const CONFIGURED_ROLE = (process.env.COPILOT_ROLE ?? "").trim().toLowerCase();

if (!ACCEPTED_ROLES.has(CONFIGURED_ROLE)) {
  throw new Error(
    [
      `COPILOT_ROLE="${CONFIGURED_ROLE}" asks the buyer copilot to be something it is not.`,
      "It reads RFI responses and produces an analysis and a draft RFQ, both of which a buyer",
      "edits and approves; it produces no score, no ranking and no award. Scoring belongs to the",
      "deterministic evaluator, whose output can be recomputed from the same bids, because gate G8",
      'requires that no model can award, release escrow or change criteria. Unset it, or use "advisory".',
    ].join(" "),
  );
}

/** What the copilot is, for anything that wants to record it next to an output. */
export const COPILOT_ROLE = "advisory" as const;

/** Thrown when the copilot is asked for something it will not produce, or cannot produce honestly. */
export class CopilotRefusal extends Error {}

/**
 * Keys that may not appear anywhere in the model's output, at any depth.
 *
 * This is the structural half of the no-scoring boundary, and it is a refusal rather than a filter.
 * Stripping a `score` field would leave an analysis that looked like the model had been asked a
 * question it was told not to answer, and the buyer would have no way to know. Refusing the whole
 * document says what happened.
 *
 * `supplier`, `bidder` and `vendor` are in the list because their presence is the giveaway: a
 * finding about the market needs no per-respondent field, and a draft RFQ names no supplier at all.
 * Comparison is left to the evaluator, which can show its arithmetic.
 *
 * `weightBps` is deliberately *not* here. A draft RFQ has to propose criteria in the frozen rubric
 * format for a buyer to edit, and weights are how that format expresses them. What makes that safe
 * is that nothing in this module hashes or publishes them — see `approveDraftCriteria`.
 */
export const FORBIDDEN_KEYS = new Set([
  "score",
  "scores",
  "scoring",
  "scored",
  "rank",
  "ranks",
  "ranking",
  "ranked",
  "rating",
  "ratings",
  "points",
  "totalbps",
  "winner",
  "winners",
  "award",
  "awards",
  "awarded",
  "recommend",
  "recommends",
  "recommended",
  "recommendation",
  "recommendations",
  "shortlist",
  "shortlisted",
  "preferred",
  "best",
  "bestvalue",
  "topchoice",
  "verdict",
  "decision",
  "selection",
  "selected",
  "evaluation",
  "comparison",
  "supplier",
  "suppliers",
  "bidder",
  "bidders",
  "vendor",
  "vendors",
  "respondentranking",
]);

/** Normalised so `total_bps`, `totalBps` and `TotalBPS` are one key rather than three holes. */
export const normaliseKey = (key: string) => key.replace(/[^a-z0-9]/gi, "").toLowerCase();

/**
 * Walk the parsed JSON and refuse if it carries a key this module will not produce.
 *
 * Runs before the shape check, so the diagnosis is "the model tried to rank" rather than a
 * confusing complaint about an unexpected property. Arrays are walked too: a `scores` array nested
 * under an allowed key is the same problem.
 */
export function assertNoRanking(value: unknown, path = "output"): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoRanking(item, `${path}[${i}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(normaliseKey(key))) {
      throw new CopilotRefusal(
        [
          `the model returned "${key}" at ${path}.${key}, which would score, rank or single out`,
          "a respondent. The copilot produces an analysis and a draft for a buyer to approve;",
          "ranking bids is the deterministic evaluator's job. The whole response is refused",
          "rather than having that field removed, so nobody reads a filtered answer as a clean one.",
        ].join(" "),
      );
    }
    assertNoRanking(child, `${path}.${key}`);
  }
}
