"use server";

import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { EnvelopeError, lockScoring, openEnvelopes } from "@sealedrfq/db";
import { getRequest } from "@sealedrfq/db/workspace";
import { revalidatePath } from "next/cache";

/**
 * Opening the quality envelopes, and locking the scoring afterwards.
 *
 * TWO ACTS, AND THE FIRST IS IRREVERSIBLE. An unseal grants the buyer's own session sight of a
 * bidder's proposal document, and nothing takes that back: the minutes are append-only, the row
 * cannot be deleted, and a buyer who has read a proposal has read it. So this is administrator-
 * checked, like asking the evaluator to score — it is the act with a consequence that cannot be
 * undone, not merely one with a cost.
 *
 * WHAT THE UNSEAL IS NOT. It does not reveal a price: the chain publishes those, to everyone, in the
 * reveal window. It does not widen one bidder's view of another's proposal, at any stage. And it is
 * not cryptography — the seal it lifts is row-level security, which stops the buyer's session
 * through this application and not database access, which 0042 says in as many words.
 */

export type EnvelopeResult = { ok: true } | { ok: false; error: string };

const NOT_ADMIN =
  "Only an administrator of the buying organisation can open the envelopes. It is recorded against your organisation permanently and cannot be undone.";
const NO_SESSION = "That session is not acting for an organisation.";
const NOT_YOURS =
  "That is not a tender this organisation called, so its envelopes are not yours to open.";

/**
 * Who is acting, or why they may not.
 *
 * NOT A UNION WITH `EnvelopeResult`, which was the first shape and does not narrow: that type's
 * success arm is `{ ok: true }` with no payload, so `ok` stopped discriminating the moment the two
 * were mixed and every field read as absent. A discriminant the compiler cannot use is a
 * discriminant that is no longer checked.
 */
type Acting =
  | { ok: true; userId: string; orgId: string; orgSegment: string }
  | { ok: false; error: string };

async function asBuyer(requestId: string): Promise<Acting> {
  const { has } = await auth();
  if (!has({ role: "org:admin" })) return { ok: false, error: NOT_ADMIN };
  const tenant = await sessionTenant();
  if (!tenant) return { ok: false, error: NO_SESSION };
  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request || request.org_id !== tenant.orgId) return { ok: false, error: NOT_YOURS };
  return { ok: true, userId: tenant.userId, orgId: tenant.orgId, orgSegment: tenant.orgSegment };
}

function said(e: unknown): EnvelopeResult {
  if (e instanceof EnvelopeError) return { ok: false, error: e.message };
  console.error("an envelope act failed", e);
  return {
    ok: false,
    error: "That could not be recorded. Nothing was opened; try again in a moment.",
  };
}

/**
 * Open the named bidders' envelopes, recording who did it and who was let in.
 *
 * SELECTIVE BY DESIGN. Naming a subset serves a staged process — open the envelopes of suppliers who
 * passed a selection stage, leave the rest sealed — and it is a property of the quality envelope
 * only, since price is published to everyone by the chain.
 */
export async function openEnvelopesAction(
  requestId: string,
  input: { unseal: string[]; evaluators?: string[]; bidValidityDays?: number; note?: string },
): Promise<EnvelopeResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return who;
  try {
    await openEnvelopes(who.userId, who.orgId, { requestId, ...input });
    revalidatePath(`/app/${who.orgSegment}/requests/${requestId}/opening`);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/**
 * Lock the scoring: a timestamp, and evidence rather than a gate.
 *
 * IT PREVENTS NOTHING AND THE SURFACE SAYS SO. Prices do not all appear at `revealDeadline` — each
 * bidder reveals when they choose — so no interval is guaranteed price-free and nothing here could
 * stop a score being written after a price was visible. What it does is make the ordering checkable:
 * this workspace timestamps the unseal and the lock, the chain timestamps every reveal, and a third
 * party compares them and sees which came first. Weaker than prevention, and the honest claim.
 */
export async function lockScoringAction(
  requestId: string,
  openingId: string,
): Promise<EnvelopeResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return who;
  try {
    await lockScoring(who.userId, who.orgId, openingId);
    revalidatePath(`/app/${who.orgSegment}/requests/${requestId}/opening`);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}
