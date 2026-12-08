import {
  STANDARD_RUBRIC,
  checkPublishable,
  hashRubric,
  hashScoringRubric,
} from "@sealedrfq/shared";
import { tenderRubric } from "@sealedrfq/db";
import type { Hex } from "viem";

/**
 * The scoring rubric hash a tender commits to, resolved in ONE place.
 *
 * WHY ONE PLACE, STATED BY THE BUG IT PREVENTS. `publishPack` hashes the rubric into the pack's
 * `manifestRoot`, which is what bidders price against; the create parameters put `rubricHash` into
 * contract storage, which is what the evaluator verifies against. Those were two separate
 * computations that agreed only because both hardcoded `hashScoringRubric(STANDARD_RUBRIC)` — the
 * same shape of defect the publish flow already fixed once for the closing date, where "a tender
 * could advertise one closing date and refuse bids at another, with escrowed money behind it".
 *
 * With a per-tender rubric the two would have diverged the first time anybody used one: the pack
 * would commit the buyer's criteria and the chain would commit the standard weights, and the
 * evaluator — which hashes what it scored with and compares against the CHAIN's value — would
 * report "the criteria could not be confirmed" on a tender whose criteria were published perfectly.
 * So this function is the only thing either path calls, and the publish plan now carries the pack's
 * own value through rather than recomputing it at all.
 *
 * NULL IS THE STANDARD WEIGHTS AND NOT AN ABSENCE. Every tender published before `requests` could
 * carry a rubric committed exactly this value, and a request with no rubric still does — byte for
 * byte, so nothing about an existing tender changes. `rubricHash` is immutable in contract storage
 * from the moment a tender is created and `ProcurementPolicy.checkAward` compares against it, so a
 * change in what null meant would make an already-published tender's award unsendable.
 *
 * IT VALIDATES BEFORE IT HASHES, because the alternative is committing to something unscoreable.
 * `checkPublishable` refuses criteria this deployment cannot measure, and a rubric that fails it
 * must not reach the chain — a hash is a promise, and a tender is awarded against it or not at all.
 * A stored rubric that cannot be published is treated as a fault rather than quietly downgraded to
 * the standard weights: silently publishing different criteria from the ones the buyer set is the
 * one outcome worse than refusing.
 */
export class RubricCommitmentError extends Error {}

export async function tenderRubricHash(
  userId: string,
  orgId: string,
  requestId: string,
  /**
   * Whether this tender will publish a public notice. An invite-only one does not, and that decides
   * whether a rubric of its own can be committed at all — see below.
   */
  tender: { inviteOnly: boolean },
): Promise<Hex> {
  const stored = await tenderRubric(userId, orgId, requestId);

  /*
   * A CUSTOM RUBRIC ON AN INVITE-ONLY TENDER IS UNAWARDABLE, AND THAT IS WHY THIS REFUSES.
   *
   * The chain of consequences is short and entirely silent. `publicPackUri` returns no address for
   * an invite-only request — deliberately, because the public notice 404s for one and "an on-chain
   * url that resolves to one would be the chain saying 'no such tender' about a tender that is
   * real, published and funded". So `metadataURI` goes on chain empty. The evaluator then has
   * nowhere to fetch criteria from, falls back to the standard weights, hashes those, and compares
   * against a `rubricHash` that was taken over the buyer's own — which cannot match. `verified` is
   * false, no winner is recommended, `RFQRegistry.award` reverts on the missing attestation, and
   * the tender's only exit is `closeNoAward`.
   *
   * Every step of that is correct behaviour. The combination is the fault, and it is reachable by a
   * buyer doing something entirely reasonable: an invited tender with weights of their own. So it is
   * refused here, before the hash is committed, rather than discovered after the bids are in — the
   * same argument this module already makes about criteria nothing can score.
   *
   * THE TWO WAYS OUT ARE BOTH THE BUYER'S, and the sentence names them: advertise the tender
   * publicly so its criteria can be published, or use the standard weights, which need no
   * publication because they are the ones every tender falls back to.
   */
  if (stored != null && tender.inviteOnly) {
    throw new RubricCommitmentError(
      "This tender has scoring weights of its own and is invite-only, so nothing was committed. " +
        "An invite-only tender publishes no public notice, which means there is nowhere to publish " +
        "its criteria — and an award is only verifiable if the evaluator can fetch the criteria and " +
        "re-hash them against what the tender committed. Published nowhere, they would never match, " +
        "the evaluation would recommend nobody, and the tender could only be closed with no award. " +
        "Either advertise this tender publicly, or use the standard weights, which need no " +
        "publication because they are what every tender falls back to.",
    );
  }

  // `== null` catches undefined too: an absent row and a null column both mean the same thing
  // here — this tender carries no rubric of its own — and only one of them is a column value.
  if (stored == null) return hashScoringRubric(STANDARD_RUBRIC);

  try {
    return hashRubric(checkPublishable(stored));
  } catch (e) {
    throw new RubricCommitmentError(
      `This tender's scoring rubric cannot be published as it stands, so nothing was committed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

/**
 * The rubric document a tender publishes, for the evaluator to read back and re-hash.
 *
 * THE HASH IS THE COMMITMENT AND THIS IS THE THING IT COMMITS TO. The evaluator finds this document,
 * hashes it, and compares against the `rubricHash` in contract storage; a document that does not
 * match is reported unverified and no winner is recommended. So serving it is not a trust decision —
 * nothing here has to be believed, only checked.
 *
 * A TENDER WITH NO RUBRIC OF ITS OWN STILL PUBLISHES ONE. It returns the standard weights in the v1
 * shape, which is exactly what its hash commits to, so a bidder reading the published criteria sees
 * the real ones rather than nothing. "This tender uses the standard weights" is a fact worth
 * serving; an empty response would make it indistinguishable from a tender whose rubric failed to
 * publish.
 */
export async function tenderRubricDocument(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<{ rubric: unknown; schema: string }> {
  const stored = await tenderRubric(userId, orgId, requestId);
  if (stored == null) {
    return { rubric: STANDARD_RUBRIC, schema: "sealedrfq.rubric.v1" };
  }
  return { rubric: checkPublishable(stored), schema: "sealedrfq.rubric.v2" };
}
