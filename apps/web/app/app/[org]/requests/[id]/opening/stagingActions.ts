"use server";

import { type Tenant, sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import {
  AwardStagingError,
  abandon,
  addScenario,
  anchor,
  raiseObjection,
  recordAward,
  respondToObjection,
  sendSummary,
  setStandstill,
  signOff,
} from "@sealedrfq/db";
import { getRequest } from "@sealedrfq/db/workspace";
import { revalidatePath } from "next/cache";

/**
 * The award, staged: every act between "we have chosen" and "the money has moved".
 *
 * WHY THESE ARE SERVER ACTIONS AND NOT ONE. Each is a different authority over a different record,
 * and the one thing they must not share is a single "staging" entry point that takes a verb. A
 * buyer sends summaries and announces decisions; a BIDDER raises objections, from their own
 * organisation, against a decision they were told about. Folding those into one action would mean
 * one authorisation check standing in for two opposite ones.
 *
 * THE REFUSALS COME FROM THE DATABASE AND ARE PASSED THROUGH AS THEMSELVES. `awardStaging.ts` names
 * every sentence it can raise and no two alike — the forward-only trigger, the partial unique index,
 * the summaries-before-the-notice rule — and those sentences are better than anything this layer
 * could write over them. What this layer adds is the session: who is acting, for which organisation,
 * and whether they own the tender.
 *
 * WHAT NONE OF THEM CAN ENFORCE. `RFQRegistry.award()` authorises on `msg.sender == r.buyer ||
 * hasRole(AWARDER)` and knows nothing about a standstill, a sign-off or an unanswered objection. A
 * buyer holding the private key can award on day one. Every control here is over the application's
 * own path, and the surfaces that show them say so rather than implying a guarantee.
 */

export type StagingResult = { ok: true } | { ok: false; error: string };

const NOT_ADMIN =
  "Only an administrator of the buying organisation can take this step. It is recorded against your organisation and cannot be withdrawn.";
const NO_SESSION = "That session is not acting for an organisation.";
const NOT_YOURS =
  "That is not a tender this organisation called, so its award is not yours to stage.";

/** Say what went wrong in the database's own words, or report an unexpected failure as one. */
function said(e: unknown): StagingResult {
  if (e instanceof AwardStagingError) return { ok: false, error: e.message };
  console.error("an award staging step failed", e);
  return {
    ok: false,
    error: "That step could not be recorded. Nothing was changed; try again in a moment.",
  };
}

/**
 * Who is acting, or why they may not.
 *
 * DISCRIMINATED ON `ok` AND DECLARED EXPLICITLY, rather than inferred from a union of object
 * literals. An inferred `{error} | {tenant}` does not narrow reliably through `"error" in who` —
 * every call site below read `who.error` as `string | undefined` — and a discriminant that the
 * compiler cannot use is a discriminant that stops being checked.
 */
type Acting = { ok: true; tenant: Tenant } | { ok: false; error: string };

/** The buyer's own session, with the tender confirmed as theirs. Administrator-checked. */
async function asBuyer(requestId: string): Promise<Acting> {
  const { has } = await auth();
  if (!has({ role: "org:admin" })) return { ok: false, error: NOT_ADMIN };
  const tenant = await sessionTenant();
  if (!tenant) return { ok: false, error: NO_SESSION };
  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request || request.org_id !== tenant.orgId) return { ok: false, error: NOT_YOURS };
  return { ok: true, tenant };
}

/**
 * A participant's own session, with no ownership claim and NO ADMINISTRATOR REQUIREMENT.
 *
 * Objecting is a remedy, and a remedy gated on a role the objector's own organisation controls is a
 * remedy the buyer never has to answer. `getRequest` returning a row is the whole check: it is
 * non-null only for an organisation that owns the request or was invited to it, under row-level
 * security, and the INSERT policy on `objections` independently requires the decision's notice to
 * have gone out.
 */
async function asParticipant(requestId: string): Promise<Acting> {
  const tenant = await sessionTenant();
  if (!tenant) return { ok: false, error: NO_SESSION };
  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request) {
    return { ok: false, error: "That is not a tender you are taking part in." };
  }
  return { ok: true, tenant };
}

/*
 * `orgSegment` is optional on a session, so it is guarded rather than interpolated. A session with
 * none would otherwise revalidate the literal path `/app/undefined/...`, which invalidates nothing
 * and reads in a log as though it had. The page is `force-dynamic`, so skipping the hint costs a
 * re-render on the next navigation and never a stale answer.
 */
const refresh = (orgSegment: string | undefined, requestId: string) => {
  if (orgSegment) revalidatePath(`/app/${orgSegment}/requests/${requestId}/opening`);
};

/**
 * Declare the standstill between announcing a decision and the award binding.
 *
 * IT MUST FIT INSIDE THE AWARD WINDOW AND THIS ACTION CANNOT CHECK THAT, which is worth stating
 * where somebody will read it. `awardDeadline` is fixed on chain at publication and cannot move, and
 * past it `closeNoAward()` is permissionless — so a standstill that overruns does not delay the
 * award, it ends the tender at a stranger's convenience. The surface shows the award deadline beside
 * this field; the arithmetic is the buyer's, because only they know what margin they want for the
 * transaction itself.
 */
export async function declareStandstill(
  requestId: string,
  seconds: number,
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await setStandstill(who.tenant.userId, who.tenant.orgId, requestId, seconds);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/** Record a candidate award. Several may exist; nothing is announced or anchored by this. */
export async function createScenario(
  requestId: string,
  input: {
    name: string;
    winner: string;
    price: string;
    evaluationHash: string;
    rubricHash: string;
  },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await addScenario(who.tenant.userId, who.tenant.orgId, { requestId, ...input });
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/** One participant's assessment summary. Sent before the notice, which `announce` enforces. */
export async function sendAssessmentSummary(
  requestId: string,
  input: { decisionId: string; toOrgId: string; body: string },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await sendSummary(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/** This officer's sign-off on a scenario. */
export async function signDecision(requestId: string, decisionId: string): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await signOff(who.tenant.userId, who.tenant.orgId, decisionId);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/**
 * draft → pending: announce the decision and start the standstill.
 *
 * THE COMMITMENT MOMENT, AND THE ONE WITH THE HARD REFUSALS. This is where the decision stops being
 * revisable in private — `award()` afterwards is execution. The recommendation transaction is the
 * one the EVALUATOR already anchored; the buyer is choosing which anchored recommendation to stand
 * behind, not creating one. The database refuses this until every invited participant has their
 * summary, because that ordering cannot be satisfied retroactively.
 */
export async function announceDecision(
  requestId: string,
  input: { decisionId: string; recommendationTx: string },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await anchor(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/**
 * pending → final: record that the award transaction landed.
 *
 * AFTER THE CHAIN AND NEVER BEFORE IT. The transaction is signed in the buyer's wallet and this
 * records its hash; a refusal here is a refusal to write the record twice, not a refusal of the
 * award, and the caller must not read it as "send it again".
 */
export async function recordAwardSent(
  requestId: string,
  input: { decisionId: string; awardTx: string },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await recordAward(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/**
 * Record a decision not to award, with its reason.
 *
 * THE CHAIN CAN ONLY RECORD AN ABSENCE. `cancelRFQ()` needs no bids, so after the first one the
 * only exit is to let `awardDeadline` pass and let anyone call `closeNoAward()` — a decision
 * reached by a clock and triggered by a stranger. This is the record of the decision itself, and
 * the bidders are owed the same reasoning as if an award had been made.
 */
export async function abandonDecision(
  requestId: string,
  input: { decisionId: string; reason: string },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await abandon(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/** An unsuccessful bidder's objection, during the standstill. Not administrator-gated: see above. */
export async function objectToDecision(
  requestId: string,
  input: { decisionId: string; body: string },
): Promise<StagingResult> {
  const who = await asParticipant(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await raiseObjection(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}

/** The buyer's answer. Required before the award is sent; the clock does not pause for it. */
export async function answerObjection(
  requestId: string,
  input: { objectionId: string; response: string },
): Promise<StagingResult> {
  const who = await asBuyer(requestId);
  if (!who.ok) return { ok: false, error: who.error };
  try {
    await respondToObjection(who.tenant.userId, who.tenant.orgId, input);
    refresh(who.tenant.orgSegment, requestId);
    return { ok: true };
  } catch (e) {
    return said(e);
  }
}
