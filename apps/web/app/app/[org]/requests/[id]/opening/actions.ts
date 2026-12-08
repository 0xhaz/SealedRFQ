"use server";

import { agent } from "@/lib/agent";
import { liveLink } from "@/lib/v2/bidTender";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { getRequest } from "@sealedrfq/db/workspace";
import { revalidatePath } from "next/cache";

export type EvaluateResult = { ok: true; tx?: string } | { ok: false; error: string };

/**
 * Ask the agent to score the opened bids and anchor its recommendation.
 *
 * WHY THIS IS A SERVER ACTION AND NOT A LINK TO THE AGENT. The agent's evaluate endpoint takes an
 * RFQ NUMBER, and an RFQ number says nothing about who may ask — it is a public identifier that
 * anybody reading the chain can see. Routing the request through here means the tender is named by
 * the workspace's own request id, which `getRequest` resolves under row-level security, and the
 * number the agent is finally given comes from `chain_tenders` rather than from the caller. A
 * client that sent its own number would be choosing which tender to have evaluated, on a service
 * whose evaluations are anchored on chain under the EVALUATOR role.
 *
 * WHAT IT DOES NOT DO IS AWARD ANYTHING. The evaluation produces a memo and an attestation, which
 * is the precondition `RFQRegistry.award` checks, and nothing more: the award is a transaction from
 * the buyer's own wallet. Gate G8 — the machine recommends, the buyer commits — is enforced by the
 * registry and not by this layer's restraint, but this layer does not pretend otherwise either.
 *
 * ADMINISTRATOR-CHECKED, because asking the evaluator to run spends the agent's gas and writes an
 * append-only attestation that cannot be withdrawn. Ownership is checked too, and separately: the
 * two are different claims and an administrator of one organisation is not an owner of another's
 * tender.
 */
export async function evaluateTender(requestId: string): Promise<EvaluateResult> {
  const { has } = await auth();
  if (!has({ role: "org:admin" })) {
    return {
      ok: false,
      error:
        "Only an administrator of the buying organisation can ask for an evaluation. It spends the agent's own gas and anchors a recommendation that cannot be withdrawn.",
    };
  }

  const tenant = await sessionTenant();
  if (!tenant) {
    return { ok: false, error: "That session is not acting for an organisation." };
  }

  // Ownership, read through the policies rather than asserted. A request this organisation cannot
  // see is `null`, which is the same answer as a request that does not exist — deliberately.
  const request = await getRequest(tenant.userId, tenant.orgId, requestId);
  if (!request || request.org_id !== tenant.orgId) {
    return {
      ok: false,
      error: "That is not a tender this organisation called, so its bids are not yours to open.",
    };
  }

  const link = liveLink(await chainTendersForRequest(tenant.userId, tenant.orgId, requestId));
  if (!link) {
    return {
      ok: false,
      error:
        "This workspace holds no record of an on-chain tender for this request, so there is no RFQ number to evaluate.",
    };
  }

  const result = await agent.evaluate(Number(link.rfqId));
  // `lib/agent.ts` reports a refusal or an unreachable service as `{ error }` rather than throwing,
  // and that is passed through as itself. The evaluator's own sentence about why it would not score
  // these bids is better than anything this layer could write over it, and an agent that could not
  // be reached must not read as an evaluation that produced no winner.
  if ("error" in result) {
    return {
      ok: false,
      error: `The evaluator did not score these bids: ${result.error}. Nothing was anchored, which is a statement about the agent service and not about the bids.`,
    };
  }

  revalidatePath(`/app/${tenant.orgSegment}/requests/${requestId}/opening`);
  return { ok: true, tx: result.tx };
}
