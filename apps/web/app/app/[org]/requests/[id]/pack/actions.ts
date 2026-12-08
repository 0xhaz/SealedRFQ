"use server";

import { PackFormError, packDeadlineFromForm, packDocumentFromForm } from "@/lib/v2/packForm";
import { RubricCommitmentError, tenderRubricHash } from "@/lib/v2/rubricCommitment";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { TenderRubricStoreError, setTenderRubric } from "@sealedrfq/db";
import { answerClarification, publishClarifications } from "@sealedrfq/db/packClarifications";
import { PackError, addPackDocument, issueAddendum, publishPack } from "@sealedrfq/db/packs";
import { getRequest } from "@sealedrfq/db/workspace";
import { type ChangeTier, STANDARD_RUBRIC, hashScoringRubric } from "@sealedrfq/shared";
import { TenderRubricError, checkPublishable, rubricFromWeights } from "@sealedrfq/shared";
import { revalidatePath } from "next/cache";

export type PackResult = { ok: true } | { ok: false; error: string };

/** What issuing an addendum produces, so the control can say what it minted. */
export type AddendumResult =
  | { ok: true; issued: Awaited<ReturnType<typeof issueAddendum>> }
  | { ok: false; error: string };

/** What a disclosure produces: the count, because disclosing nothing is not a failure. */
export type DisclosureResult = { ok: true; published: number } | { ok: false; error: string };

/**
 * Assembling a tender's document pack, publishing it, amending it and running its register.
 *
 * Every action in this file is administrator-checked here against the Clerk session. The database
 * checks *ownership* again — `addPackDocument`, `publishPack`, `issueAddendum`,
 * `answerClarification` and `publishClarifications` each evaluate `app.owns_request` on the same
 * connection and transaction that writes, and the tables' own policies refuse an organisation that
 * does not own the tender. The page these are called from is `requireOrgAdmin`-gated as well, and
 * that gate is a courtesy to the reader rather than the control — an action is a POST endpoint
 * reachable by anyone who can send it, which is the distinction `test/tenant.test.ts` exists to
 * keep.
 *
 * **What the database does not check, stated because it is easy to assume otherwise.** None of the
 * pack write policies carries an administrator term. Verified against the live catalog:
 * `pack_documents_owner_write`, `pack_versions_owner_write` and `addenda_owner_write` are all
 * `org_id = app.active_org() AND app.owns_request(request_id)`, and
 * `clarifications_owner_answers` is `published_at IS NULL AND app.owns_request(request_id)`. So an
 * ordinary member of the buying organisation satisfies every policy on every write below. The
 * `administrator()` gate is not defence in depth for these; for administrator rights it is the only
 * depth there is, which is why it is the first awaited statement of every action and why no action
 * reaches a write without passing through it.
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
    if (e instanceof PackFormError || e instanceof PackError || e instanceof RubricCommitmentError)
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
    // Whether this tender advertises publicly, which `tenderRubricHash` needs. Defaulting to
    // invite-only on an unreadable request is the safe direction: it refuses a custom rubric rather
    // than committing one that could not be published.
    const publishing = await getRequest(tenant.userId, tenant.orgId, requestId);

    /*
     * PUBLICATION IS WHERE THE RUBRIC IS FIXED, so this is where its hash is taken. `publishPack`
     * hashes it into the manifest root alongside the documents and the closing date, bidders price
     * against that root, and 0045's trigger refuses any change to the rubric afterwards.
     *
     * Resolved through `tenderRubricHash` rather than computed here, because the create parameters
     * need the identical value and two computations that agree only by coincidence is the defect
     * that function exists to prevent. A tender with no rubric of its own still commits the standard
     * weights, byte for byte as before.
     */
    await publishPack(tenant.userId, tenant.orgId, {
      requestId,
      deadlineAt,
      rubricHash: await tenderRubricHash(tenant.userId, tenant.orgId, requestId, {
        // Read here rather than assumed: it decides whether the tender will have a public notice
        // to publish its criteria at, and a custom rubric with nowhere to publish is unawardable.
        inviteOnly: Boolean(publishing?.invite_only ?? true),
      }),
    });
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    if (e instanceof PackFormError || e instanceof PackError || e instanceof RubricCommitmentError)
      return { ok: false, error: e.message };
    return { ok: false, error: "we could not publish that pack" };
  }
}

/**
 * Issue a numbered addendum, which is the only instrument that changes a published pack.
 *
 * Administrator-checked above, and the check matters more here than on the two actions above,
 * because the database will not make it for us. `addenda_owner_write` is
 * `org_id = app.active_org() AND app.owns_request(request_id)` and carries **no administrator
 * term** — verified against the live catalog — so an ordinary member of the buying organisation
 * satisfies every policy on the write path. `issueAddendum` likewise asks `app.owns_request` and
 * not `app.is_org_admin`. The gate in this file is therefore the only thing standing between a
 * member and a numbered instrument that moves a tender's closing date for every bidder. It is the
 * first awaited statement, and there is no path through this function that reaches a write without
 * it.
 *
 * Three things are taken from the caller and three deliberately are not.
 *
 * Taken: the tender, the summary and the tier. The tier especially — the system cannot judge
 * whether a change would have drawn a different field of bidders, so the buyer declares it, and
 * declaring `fundamental` or `clarification` must *refuse* rather than quietly issue the addendum
 * anyway. That list is `issueAddendum`'s and is checked there against an array rather than switched
 * on with a fallback, so an unrecognised value from a crafted POST is refused by name. It is passed
 * through for the same reason `supersedes` is above: a second copy of the list here is a second
 * place for it to drift, and the RFP bug `packForm.ts` records is exactly what a local default
 * would reproduce.
 *
 * Not taken: the organisation (the session's), the rubric hash (absent, so `issueAddendum` carries
 * the previous version's forward — a caller-supplied rubric would be a new scoring basis smuggled
 * in under a documents-only amendment), and the deadline when the field is empty (absent rather
 * than null, so the previous deadline is carried rather than replaced by whatever an empty string
 * parses to).
 */
export async function issueAddendumAction(form: FormData): Promise<AddendumResult> {
  const gate = await administrator();
  if (!gate.ok) return gate;
  const { tenant } = gate;
  const requestId = String(form.get("requestId") ?? "");

  try {
    const summary = String(form.get("summary") ?? "");
    /*
     * Cast and passed through, not narrowed here. `issueAddendum` owns the list of tiers and
     * refuses anything outside it with the sentence that names all three, refuses `fundamental`
     * with the instruction to cancel and reissue, and refuses `clarification` with the reason it
     * mints no version. Narrowing here would either duplicate that list or — worse, and this is
     * the bug `packForm.ts` was written against — pick a default for a value the caller did not
     * supply, so every unrecognised tier would become a material change to a live tender.
     */
    const tier = String(form.get("tier") ?? "") as ChangeTier;

    /*
     * The deadline is read only when one was posted. `packDeadlineFromForm` refuses a past instant,
     * which is a refusal worth having, but it also refuses *absence* — and absence is the ordinary
     * case for an addendum that only adds a document. Passing `undefined` is what makes
     * `issueAddendum` carry the previous version's deadline into the new version's root.
     */
    const posted = form.get("deadlineAt");
    const deadlineAt =
      typeof posted === "string" && posted !== "" ? packDeadlineFromForm(form) : undefined;

    /*
     * The document is optional in the same way, and the emptiness test is on the `File` rather than
     * on the field: an untouched file input posts a `File` with an empty name and zero bytes, so
     * "no document" arrives as a present-but-empty file and not as a missing field.
     */
    const file = form.get("file");
    const documents =
      file instanceof File && file.size > 0 ? [await packDocumentFromForm(form)] : [];

    const issued = await issueAddendum(tenant.userId, tenant.orgId, {
      requestId,
      summary,
      tier,
      deadlineAt,
      documents,
    });
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true, issued };
  } catch (e) {
    if (e instanceof PackFormError || e instanceof PackError || e instanceof RubricCommitmentError)
      return { ok: false, error: e.message };
    return { ok: false, error: "we could not issue that addendum" };
  }
}

/**
 * Write the answer to one question. Nobody is told yet, and that is the design rather than a delay.
 *
 * Administrator-checked here because no policy checks it: `clarifications_owner_answers` is
 * `published_at IS NULL AND app.owns_request(request_id)`, with no administrator term, so a member
 * of the buying organisation satisfies the database on this write. An answer is the buyer's
 * official position on what the tender means and every bidder will be held to it, so it is an
 * administrator's to write.
 *
 * The clarification is named by its own id and not by the tender, because that is the shape
 * `answerClarification` takes; it resolves the tender from the row and refuses a row it does not
 * own with one sentence for "no such clarification" and "not yours", so a guessed id on somebody
 * else's tender cannot be told apart from one that does not exist.
 */
export async function answerClarificationAction(form: FormData): Promise<PackResult> {
  const gate = await administrator();
  if (!gate.ok) return gate;
  const { tenant } = gate;
  // Only for the revalidation path. The write is keyed by the clarification id, and the tender it
  // belongs to is read from the row rather than believed from this field.
  const requestId = String(form.get("requestId") ?? "");

  try {
    await answerClarification(tenant.userId, tenant.orgId, {
      id: String(form.get("id") ?? ""),
      answer: String(form.get("answer") ?? ""),
    });
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    if (e instanceof PackError) return { ok: false, error: e.message };
    return { ok: false, error: "we could not record that answer" };
  }
}

/**
 * Disclose the register: every answered question goes out to everybody at the same instant.
 *
 * This is the irreversible one on this surface, and the one the administrator check is most
 * load-bearing for. `publishClarifications` is a single UPDATE, so every row it discloses carries
 * one `published_at` and "at once" is a fact in the data; `clarifications_owner_answers` has no
 * administrator term, so without the gate above an ordinary member could publish the buyer's
 * answers to every bidder, and nothing in this schema withdraws a disclosed answer — the delete
 * trigger in 0024 refuses to remove one and there is no UPDATE path that unsets `published_at`.
 *
 * Disclosing nothing is a success with a count of zero, not an error. A register whose questions
 * are all unanswered, or already disclosed, is the ordinary state of a quiet tender, and
 * `publishClarifications` skips unanswered rows rather than refusing the batch so that a buyer is
 * never forced to answer everything before it may disclose anything.
 */
export async function publishClarificationsAction(form: FormData): Promise<DisclosureResult> {
  const gate = await administrator();
  if (!gate.ok) return gate;
  const { tenant } = gate;
  const requestId = String(form.get("requestId") ?? "");

  try {
    if (form.get("acknowledge") !== "on") {
      return {
        ok: false,
        error:
          "confirm that you understand disclosure reaches every bidder at once and cannot be withdrawn",
      };
    }
    const { published } = await publishClarifications(tenant.userId, tenant.orgId, requestId);
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true, published };
  } catch (e) {
    if (e instanceof PackError) return { ok: false, error: e.message };
    return { ok: false, error: "we could not disclose that register" };
  }
}

export type RubricResult = { ok: true } | { ok: false; error: string };

/**
 * Set the weights this tender's bids will be scored against, before the pack is published.
 *
 * WEIGHTS AND NOT CRITERIA, which is the honest shape of the offer. The evaluator reads a revealed
 * bid and this deployment's own completed engagements; it cannot read a proposal or form a view. A
 * form that accepted free-text criteria would let a buyer commit the tender to something no
 * evaluation can apply — and a rubric hash is a commitment, so the discovery would come after the
 * bids were in. `rubricFromWeights` builds the document and `checkPublishable` refuses anything
 * else; this action only carries the numbers.
 *
 * WHOLE PERCENTAGES, MULTIPLIED TO BASIS POINTS HERE. `rubric.v2` scores in integers end to end
 * because the document is hashed, and 33.33% would have to be rounded somewhere — two callers
 * rounding differently produce two hashes for one intention. So the form collects integers and this
 * is where they become the units the schema uses.
 *
 * CLEARING IT IS A REAL CHOICE AND NOT A RESET. Null restores the standard weights, which is what
 * every tender published so far committed to and what a tender with no rubric still commits to.
 *
 * REFUSED AFTER PUBLICATION BY THE DATABASE, not by a check here. 0045's trigger holds it, because
 * the pack's root commits the rubric and the tender's `rubricHash` is in contract storage where
 * nothing can change it. A guard in this layer would be a second rule in front of the real one.
 */
export async function setRubricAction(
  requestId: string,
  weights: { price: number; delivery: number; quality: number } | null,
): Promise<RubricResult> {
  const { has } = await auth();
  if (!has({ role: "org:admin" })) {
    return { ok: false, error: "only an administrator of this organisation can set the rubric" };
  }
  const tenant = await sessionTenant();
  if (!tenant) return { ok: false, error: "that session is not acting for an organisation" };

  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request || request.org_id !== tenant.orgId) {
    return { ok: false, error: "that is not a tender this organisation called" };
  }

  try {
    if (weights === null) {
      await setTenderRubric(tenant.userId, tenant.orgId, requestId, null);
    } else {
      for (const [name, value] of Object.entries(weights)) {
        if (!Number.isInteger(value) || value < 0 || value > 100) {
          return { ok: false, error: `"${name}" must be a whole percentage between 0 and 100` };
        }
      }
      // Built and validated before it is stored, so a rubric that could not be published cannot be
      // saved either — the publish path refuses one, and discovering that at publication would be
      // discovering it with the closing date already chosen.
      const rubric = checkPublishable(
        rubricFromWeights({
          price: weights.price * 100,
          delivery: weights.delivery * 100,
          quality: weights.quality * 100,
        }),
      );
      await setTenderRubric(tenant.userId, tenant.orgId, requestId, rubric);
    }
    revalidatePack(tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    // The database's and the schema's own sentences, passed through: they name the rule that
    // refused — a published pack, a total that is not 100%, a criterion nothing can score — and
    // anything written over them would say less.
    if (e instanceof TenderRubricStoreError || e instanceof TenderRubricError) {
      return { ok: false, error: e.message };
    }
    console.error("a tender rubric could not be set", e);
    return { ok: false, error: "we could not set that rubric" };
  }
}
