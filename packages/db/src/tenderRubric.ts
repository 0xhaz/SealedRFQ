import { withTenant } from "./index.js";

/**
 * The scoring rubric a tender commits to, stored where the tender is.
 *
 * NULL IS THE STANDARD WEIGHTS AND NOT A GAP. Every tender published before 0045 committed
 * `hashScoringRubric(STANDARD_RUBRIC)` under `sealedrfq.rubric.v1`, and a request with no rubric
 * still does — the same hash, over the same criteria, scored the same way. That matters more here
 * than it would elsewhere: `rubricHash` is fixed in contract storage when the tender is created and
 * `ProcurementPolicy.checkAward` compares an award against it, so a change in what null MEANS would
 * make an already-published tender's award unsendable.
 *
 * SET BEFORE PUBLICATION, OR NOT AT ALL. `publishPack` fixes the documents, the deadline and the
 * rubric as one hash, and bidders price against that root. 0045's trigger refuses a change once any
 * `pack_versions` row exists, and this module does NOT re-check that first: a guard in front of the
 * real rule is the shape `bidBinding.ts` argues against at length — it is the thing that makes a
 * test of the rule keep passing after the rule is deleted. The database's sentence is passed through
 * as its own, because it already says which fact refused.
 *
 * THE SHAPE IS CHECKED BY `@sealedrfq/shared`, NOT HERE. `checkPublishable` answers both questions
 * that matter — is it a well-formed `rubric.v2`, and are its criteria ones this deployment can
 * actually measure — and the caller runs it before writing. 0045's CHECK is a backstop over the
 * shape alone, so a row written by a script is still a rubric and not an arbitrary document.
 */

export class TenderRubricStoreError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_A_TENDER = "that is not a tender a scoring rubric can be set on";

/**
 * Set or clear this tender's rubric. Clearing it restores the standard weights.
 *
 * `unknown` RATHER THAN `Rubric`, deliberately: this package does not depend on the shared schema
 * for a value it only stores, and typing it as a validated rubric here would imply a validation
 * this function does not perform. The caller validates; 0045 backstops the shape.
 */
export async function setTenderRubric(
  userId: string,
  orgId: string,
  requestId: string,
  rubric: unknown | null,
): Promise<void> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new TenderRubricStoreError(NOT_A_TENDER);
  }
  try {
    await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query("UPDATE requests SET rubric = $2 WHERE id = $1", [
        requestId,
        rubric === null ? null : JSON.stringify(rubric),
      ]);
      // No row is "not yours" or "no such tender", which are the same answer for the reason 0026
      // gives: a caller holding a uuid must not be able to tell them apart.
      if (rowCount === 0) throw new TenderRubricStoreError(NOT_A_TENDER);
    });
  } catch (e) {
    throw asStoreError(e);
  }
}

/** The rubric this tender carries, or null for the standard weights. */
export async function tenderRubric(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<unknown | null> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) return null;
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{ rubric: unknown | null }>(
        "SELECT rubric FROM requests WHERE id = $1",
        [requestId],
      );
      return rows[0]?.rubric ?? null;
    });
  } catch (e) {
    throw asStoreError(e);
  }
}

function asStoreError(e: unknown): Error {
  if (e instanceof TenderRubricStoreError) return e;
  const { code, constraint, message } = e as {
    code?: string;
    constraint?: string;
    message?: string;
  };
  if (code === "23514") {
    // The trigger's own sentence names the published pack and the on-chain hash; nothing this layer
    // could write over it would say more.
    if (constraint === "requests_published_rubric_is_fixed") {
      return new TenderRubricStoreError(message ?? "this tender's scoring rubric is fixed");
    }
    if (constraint === "requests_rubric_is_v2") {
      return new TenderRubricStoreError(
        "that is not a sealedrfq.rubric.v2 document, which is the only shape this column stores",
      );
    }
    return e as Error;
  }
  if (code === "42501") {
    return new TenderRubricStoreError(
      /permission denied/i.test(message ?? "")
        ? "the tender rubric column is not available in this database, which is a migration or grant that has not been applied"
        : NOT_A_TENDER,
    );
  }
  if (code === "42703" || code === "42P01") {
    return new TenderRubricStoreError(
      "the tender rubric column is not available in this database, which is a migration that has not been applied",
    );
  }
  return e as Error;
}
