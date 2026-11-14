"use server";

import { type Tenant, sessionTenant } from "@/lib/v2/tenant";
import { convertToTender, createRequest, invite, respond, setStatus } from "@sealedrfq/db/requests";
import { revalidatePath } from "next/cache";

/**
 * Server actions for an organization's requests.
 *
 * Each one reads the session itself rather than taking a user id from the caller. A user id passed
 * in from a form is a user id an attacker can change, and the whole tenant model rests on that
 * value being the server's own belief about who is asking.
 */
async function requireTenant(): Promise<Tenant> {
  // The organization is the verified Clerk session's, never the membership projection's and never
  // the form's, so the database's membership check remains an independent second gate.
  const tenant = await sessionTenant();
  if (!tenant) throw new Error("you are not signed in to an organization");
  return tenant;
}

export type ActionResult = { ok: true; id?: string } | { ok: false; error: string };

const fail = (e: unknown): ActionResult => ({
  ok: false,
  // The database's own refusals are written for a person and safe to show; anything else is not.
  error: e instanceof Error ? e.message : "something went wrong",
});

export async function createRequestAction(form: FormData): Promise<ActionResult> {
  try {
    const { userId, orgId, orgSegment } = await requireTenant();
    // Trimmed here only to tell an all-whitespace input from an absent field, exactly as the scope
    // is below: `requireTitle` holds the 1–200 rule and 0033 holds the constraint. The length was
    // unbounded at all three layers until 0033 — on the field that is the public notice's `<h1>`,
    // its `<title>` and its metadata, with no UPDATE path to correct a mistake.
    const title = String(form.get("title") ?? "").trim();
    if (!title) return { ok: false, error: "a request needs a title" };

    /*
     * Refused rather than coerced. This read `=== "RFQ" ? "RFQ" : "RFI"`, which silently turned
     * everything else into an RFI — including "RFP", a type the rest of the system supports and
     * the form had simply never offered. Someone choosing RFP would have got an RFI with no error,
     * and the difference is not cosmetic: `requiresProposal` is set from this field, so the tender
     * would reach the chain not asking for the proposal document it exists to collect.
     */
    const type = form.get("type");
    if (type !== "RFI" && type !== "RFQ" && type !== "RFP") {
      return { ok: false, error: "choose RFI, RFQ or RFP" };
    }

    /*
     * Parsed against the allowed pair for the same reason as `type`, and this field has the worse
     * history of the two. `createRequest` took `inviteOnly?: boolean` and defaulted it to `true`;
     * no caller ever passed it, so every request in this database is invite-only and the public
     * tender page shows nothing. A `=== "public" ? false : true` here would reproduce that exactly
     * — a form that failed to render the radios, or a request that dropped the field in transit,
     * would quietly produce a closed tender and tell the buyer it was created.
     *
     * Refused rather than defaulted, in both directions. There is no safe fallback to pick:
     * defaulting to invited silently narrows a tender the buyer may have meant to advertise, and
     * defaulting to open publishes a requirement they may not have meant to publish — and 0027
     * freezes that choice once the pack is published, so it is not one an unwitting default gets
     * to make. The spec settles it: "A buyer chooses open or invited for every request, as a
     * required field. No default."
     */
    const visibility = form.get("visibility");
    if (visibility !== "public" && visibility !== "invited") {
      return { ok: false, error: "choose whether this request is open or invited" };
    }

    // Trimmed here only to tell an all-whitespace textarea from an absent field; `createRequest`
    // holds the length rule and 0028 holds the constraint.
    const description = String(form.get("description") ?? "").trim();
    if (!description) {
      return {
        ok: false,
        error:
          type === "RFP"
            ? "a request needs a problem statement"
            : "a request needs a scope; say what you are asking for",
      };
    }

    const row = await createRequest(userId, {
      // Not the form's orgId: the organization acted as is the session's, so a request cannot be
      // created somewhere the user then cannot see or act on.
      orgId,
      type,
      title,
      description,
      inviteOnly: visibility === "invited",
    });
    revalidatePath(`/app/${orgSegment}/inbox`);
    return { ok: true, id: row.id };
  } catch (e) {
    return fail(e);
  }
}

export async function setStatusAction(requestId: string, next: string): Promise<ActionResult> {
  try {
    const { userId, orgId, orgSegment } = await requireTenant();
    // The database holds the state machine; this does not second-guess which moves are legal.
    await setStatus(userId, orgId, requestId, next as never);
    revalidatePath(`/app/${orgSegment}/requests/${requestId}`);
    revalidatePath(`/app/${orgSegment}/inbox`);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function inviteAction(requestId: string, inviteeOrgId: string): Promise<ActionResult> {
  try {
    const tenant = await requireTenant();
    await invite(tenant.userId, tenant.orgId, requestId, inviteeOrgId);
    revalidatePath(`/app/${tenant.orgSegment}/requests/${requestId}`);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function respondAction(
  requestId: string,
  _formOrgId: string,
  body: string,
): Promise<ActionResult> {
  try {
    // Responds as the session's organization; the argument is kept only so callers need not change.
    const { userId, orgId, orgSegment } = await requireTenant();
    const id = await respond(userId, { requestId, orgId, body });
    revalidatePath(`/app/${orgSegment}/requests/${requestId}`);
    return { ok: true, id };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Turn an RFI into a tender. Produces a new request rather than editing this one, because
 * suppliers answered the RFI knowing it bound them to nothing.
 *
 * The scope is asked for rather than carried over. The RFI's scope is the question; the tender's is
 * what suppliers will price, and the RFI's answers are what makes the second one writable. It also
 * could not be corrected afterwards if it were wrong: nothing in the product can update a
 * request's `description`.
 *
 * Both fields are refused when absent. The title read `title.trim() || "Untitled tender"`, which
 * is the same defect as the RFP-to-RFI ternary this file already carries a comment about: a value
 * nobody chose, written with no error, on a field there is no way to change afterwards. On a public
 * notice it is worse than a wrong value, because "Untitled tender" is what a supplier scanning a
 * board reads first and it tells them nothing — and `requests.title` has no `UPDATE` path either,
 * so it would stay that way through publication and onto the chain.
 *
 * That argument covers the *unbounded* title as well as the blank one and was applied only to the
 * blank one. 0033 closes the other half: `requireTitle` bounds it at 1–200 in `requests.ts` and
 * `requests_title_states_something` bounds it in the database, so a 60,000-character heading is now
 * refused with a sentence rather than published permanently.
 */
export async function convertAction(
  rfiId: string,
  title: string,
  description: string,
): Promise<ActionResult> {
  try {
    const { userId, orgId, orgSegment } = await requireTenant();
    // Refused, not defaulted, in the same order and the same words `createRequestAction` uses.
    // There is no text that would be honest for either, and no later screen on which a buyer could
    // notice a guess and correct it.
    const heading = title.trim();
    if (!heading) return { ok: false, error: "a tender needs a title" };
    const scope = description.trim();
    if (!scope)
      return { ok: false, error: "a tender needs a scope; say what suppliers will price" };
    const { tender } = await convertToTender(userId, orgId, {
      rfiId,
      type: "RFQ",
      title: heading,
      description: scope,
    });
    revalidatePath(`/app/${orgSegment}/inbox`);
    return { ok: true, id: tender.id };
  } catch (e) {
    return fail(e);
  }
}
