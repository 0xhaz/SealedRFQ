"use server";

import { PackFormError, packDeadlineFromForm, packDocumentFromForm } from "@/lib/v2/packForm";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { PackError, addPackDocument, publishPack } from "@sealedrfq/db/packs";
import { STANDARD_RUBRIC, hashScoringRubric } from "@sealedrfq/shared";
import { revalidatePath } from "next/cache";

export type PackResult = { ok: true } | { ok: false; error: string };

/**
 * Assembling and publishing a tender's document pack.
 *
 * Both actions are administrator-checked here against the Clerk session and again by the database:
 * `addPackDocument` and `publishPack` each evaluate `app.owns_request` on the same connection and
 * transaction that writes, and the tables' own policies refuse an organisation that does not own
 * the tender. The page these are called from is `requireOrgAdmin`-gated as well, and that gate is a
 * courtesy to the reader rather than the control — an action is a POST endpoint reachable by
 * anyone who can send it, which is the distinction `test/tenant.test.ts` exists to keep. Neither
 * check is removable on the grounds that the other exists.
 *
 * The request id comes from the form because only the caller knows which tender is meant. Nothing
 * else about the tender does: the organisation is the session's and the rubric is this build's.
 */
async function administrator(): Promise<
  | { ok: true; tenant: NonNullable<Awaited<ReturnType<typeof sessionTenant>>> }
  | { ok: false; error: string }
> {
  const tenant = await sessionTenant();
  if (!tenant) return { ok: false, error: "you are not signed in to an organization" };
  const { has } = await auth();
  if (!has({ role: "org:admin" })) {
    return { ok: false, error: "only an organisation administrator can change a tender's pack" };
  }
  return { ok: true, tenant };
}

/** The pack page and the request it hangs off both state the pack's condition. */
function revalidatePack(orgSegment: string, requestId: string): void {
  revalidatePath(`/app/${orgSegment}/requests/${requestId}/pack`);
  revalidatePath(`/app/${orgSegment}/requests/${requestId}`);
}

/**
 * Add one document, or one replacement of one document, to an unpublished pack.
 *
 * There is no counterpart that removes one, and that is the data layer's shape rather than an
 * omission here: a pack document is evidence of what was asked for, `supersedes` requires a
 * replacement, and `addPackDocument` is the only write path before publication. After publication
 * it refuses outright, so this action's answer on a published pack is that function's own sentence
 * — the sole-instrument rule — and not a failure of this page.
 */
export async function addPackDocumentAction(form: FormData): Promise<PackResult> {
  const gate = await administrator();
  if (!gate.ok) return gate;
  const { tenant } = gate;
  const requestId = String(form.get("requestId") ?? "");

  try {
    const document = await packDocumentFromForm(form);
    /*
     * Passed through rather than validated here. `addPackDocument` refuses anything that is not a
     * uuid, and the composite foreign key refuses a document belonging to another tender — a
     * second copy of either rule here is a second place for it to drift. The empty string is the
     * "replaces nothing" option the select posts, and it must arrive as absent rather than as a
     * malformed id.
     */
    const replaces = form.get("supersedes");
    const supersedes = typeof replaces === "string" && replaces !== "" ? replaces : undefined;

    await addPackDocument(tenant.userId, tenant.orgId, { requestId, ...document, supersedes });
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    // A PackFormError is what the buyer typed or chose, and a PackError is a sentence about this
    // tender — published already, not yours, that document has been replaced. Both are worth
    // showing verbatim. Anything else is ours and is not described to the caller.
    if (e instanceof PackFormError || e instanceof PackError)
      return { ok: false, error: e.message };
    return { ok: false, error: "we could not add that document to the pack" };
  }
}

/**
 * Publish the pack as version 1, which is the irreversible step on this page.
 *
 * What becomes fixed: `publishPack` hashes the effective documents, the deadline and the rubric
 * into one manifest root and records it, after which `addPackDocument` refuses this pack, migration
 * 0022 refuses to let the tender be deleted while a version exists, and a bid cites that root to
 * prove which pack it answered. Nothing in this application unpublishes a pack, and nothing should:
 * suppliers are invited against the root and bids are priced against it.
 *
 * The acknowledgement is a required field and is honestly not a security control — a crafted POST
 * can set it. It is here so that publication cannot happen from this page without the sentence
 * beside the button having been in front of somebody, and so that the requirement lives next to
 * the write rather than in a disabled attribute the browser owns.
 *
 * The rubric hash is this build's, from the one place the weights are defined, and never the
 * caller's. `scoringRubric.ts` records what a caller-supplied rubric hash cost the last time: the
 * evaluator hashes what it scored with and compares, so a hash it cannot reproduce makes
 * `verified` false, recommends no winner, and leaves the tender with no exit but `closeNoAward`.
 */
export async function publishPackAction(form: FormData): Promise<PackResult> {
  const gate = await administrator();
  if (!gate.ok) return gate;
  const { tenant } = gate;
  const requestId = String(form.get("requestId") ?? "");

  try {
    if (form.get("acknowledge") !== "on") {
      return {
        ok: false,
        error:
          "confirm that you understand publication is final before publishing: after it, a change to this pack is a numbered addendum",
      };
    }
    const deadlineAt = packDeadlineFromForm(form);

    await publishPack(tenant.userId, tenant.orgId, {
      requestId,
      deadlineAt,
      rubricHash: hashScoringRubric(STANDARD_RUBRIC),
    });
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    if (e instanceof PackFormError || e instanceof PackError)
      return { ok: false, error: e.message };
    return { ok: false, error: "we could not publish that pack" };
  }
}
