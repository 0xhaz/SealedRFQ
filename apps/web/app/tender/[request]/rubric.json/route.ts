import { STANDARD_RUBRIC, checkPublishable } from "@sealedrfq/shared";
import { publicTender, publicTenderRubric } from "@sealedrfq/db/publicPack";

export const dynamic = "force-dynamic";

/**
 * The scoring criteria a tender committed to, served where a machine can read them.
 *
 * WHO READS THIS AND WHY IT EXISTS. The evaluator verifies a rubric by hashing what it scored with
 * and comparing against the `rubricHash` in contract storage. Until now there was nothing to read:
 * `metadataURI` is the human notice page, an HTML document that `loadMetadata` correctly reports as
 * nothing, so the evaluator fell through to the standard weights — which matched, because every
 * tender committed to those. The moment a tender carries its own criteria, that fallback would hash
 * to something else and the evaluation would report "the criteria could not be confirmed" on a
 * tender whose criteria were published correctly.
 *
 * A SIBLING PATH RATHER THAN A SECOND ON-CHAIN POINTER. `metadataURI` is fixed in contract storage
 * when a tender is created, so repointing it at JSON would split tenders published before the
 * change from those after, on a value neither can ever be updated to match. The evaluator derives
 * this URL from the one already committed, and the HASH is what makes that sound: a document served
 * here that does not hash to the tender's committed value is reported unverified, so this route is
 * not trusted, only checked. `metadata.ts` states the same property about its cache.
 *
 * PUBLIC, WITH THE SAME GATE AS THE NOTICE ITSELF. `publicTender` answers null for a tender that is
 * invite-only, unpublished or non-existent — the same answer for all three, which is 0026's rule:
 * a caller holding a uuid must not be able to tell a tender that exists from one that does not. The
 * criteria a public tender is scored against are the least secret thing about it; a bidder is
 * entitled to read them before deciding whether to pay a deposit, and anybody auditing the award
 * afterwards needs them to recompute the result.
 *
 * NO SESSION, AND THEREFORE NOT THE TENANT ACCESSOR. `tenderRubric` reads `requests` under
 * row-level security and a stranger has no active organisation, so it would answer null for every
 * tender — a rubric would never be served and the bug would look exactly like a tender that has no
 * rubric. 0046's `app.public_tender_rubric` is the sessionless route in, gated on the same
 * `app.pack_is_public` predicate as the notice itself.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ request: string }> },
) {
  const { request: requestId } = await params;

  // The gate, and the only one: not advertised publicly means not served here either.
  const tender = await publicTender(requestId);
  if (!tender) {
    return Response.json({ error: "no such tender" }, { status: 404 });
  }

  let stored: unknown = null;
  try {
    stored = await publicTenderRubric(requestId);
  } catch {
    // A read that failed is not a rubric of its own; the standard weights below are what a tender
    // with no rubric committed to, and the evaluator's hash check decides whether that is right.
    stored = null;
  }

  /*
   * A TENDER WITH NO RUBRIC OF ITS OWN STILL PUBLISHES ONE, and it is the real one: the standard
   * weights, in the v1 shape, which is exactly what its `rubricHash` commits to. Serving nothing
   * would make "this tender uses the standard weights" indistinguishable from "this tender's rubric
   * failed to publish", and the first is a fact a bidder is entitled to read.
   */
  if (stored === null) {
    return Response.json(
      { schema: "sealedrfq.rubric.v1", rubric: STANDARD_RUBRIC },
      { headers: { "cache-control": "public, max-age=60" } },
    );
  }

  try {
    return Response.json(
      { schema: "sealedrfq.rubric.v2", rubric: checkPublishable(stored) },
      { headers: { "cache-control": "public, max-age=60" } },
    );
  } catch (e) {
    /*
     * Stored but unpublishable, which the publish path refuses and so should never reach a served
     * tender. Reported as a fault rather than silently downgraded to the standard weights: a reader
     * who was handed different criteria from the ones the buyer set would have no way to know, and
     * the hash would not match either value in a way anyone could interpret.
     */
    return Response.json(
      {
        error: "this tender's stored rubric is not one this deployment can publish",
        detail: e instanceof Error ? e.message : String(e),
      },
      { status: 500 },
    );
  }
}
