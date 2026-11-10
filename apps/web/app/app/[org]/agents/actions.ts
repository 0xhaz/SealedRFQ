"use server";

import { verifyBadgeNow } from "@/lib/v2/agentBadge";
import { evidenceToRecord, parseAgentForm, parseDelegationForm } from "@/lib/v2/agentRecord";
import { type Tenant, sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import {
  AgentError,
  getAgent,
  grantDelegation,
  recordVerification,
  registerAgent,
  revokeAllDelegations,
  revokeDelegation,
  updateAgent,
} from "@sealedrfq/db/agents";
import { revalidatePath } from "next/cache";

/**
 * Every action here needs an administrator, and says so itself.
 *
 * The page hides the buttons from a member, which is a convenience. The refusal that counts is
 * this one and, beneath it, the row-level policies from migration 0015 — so a member who calls the
 * action directly is stopped twice, and the second stop does not depend on this file being right.
 */
async function requireAdmin(): Promise<Tenant> {
  const tenant = await sessionTenant();
  if (!tenant) throw new AgentError("you are not signed in to an organization");
  const { has } = await auth();
  if (!has({ role: "org:admin" })) {
    throw new AgentError("only an organisation administrator can do that");
  }
  return tenant;
}

export type AgentResult =
  | { ok: true; note?: string }
  // `checks` accompanies a refused registration so the form can show why, not only that.
  | { ok: false; error: string; checks?: { ok: boolean; label: string; detail?: string }[] };

const fail = (e: unknown): AgentResult => ({
  ok: false,
  error: e instanceof AgentError ? e.message : "something went wrong",
});

const refresh = (seg: string) => revalidatePath(`/app/${seg}/agents`);

/**
 * Register an agent: verify the badge now, and store what was found.
 *
 * The verification runs before anything is written, and a badge that does not verify is refused
 * rather than stored. `failed` and `absent` are findings, and a registration row for an agent whose
 * badge is wrong would be one more place for the wrong thing to be read as right. `unreachable` is
 * not a finding, so it is stored as exactly that and shown as unverified, to be checked again.
 * Nothing here stores `verified` unless `verifyAgentBadge` returned it.
 */
export async function registerAgentAction(form: FormData): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const parsed = parseAgentForm(form);
    if (!parsed.ok) return { ok: false, error: parsed.error };

    const evidence = await verifyBadgeNow(parsed.value.concordiumAgentId);
    if (evidence.outcome === "failed") {
      return {
        ok: false,
        error:
          "The badge was checked and did not verify, so the agent was not registered. The checks that ran are below.",
        checks: evidence.checks,
      };
    }
    if (evidence.outcome === "absent") {
      return { ok: false, error: `Not registered: ${evidence.reason ?? "no such agent on chain"}.` };
    }

    await registerAgent(userId, orgId, parsed.value, evidenceToRecord(evidence));
    refresh(orgSegment);
    return {
      ok: true,
      note:
        evidence.outcome === "unreachable"
          ? "Registered, but the Concordium node could not be reached, so the badge is unverified. Verify it again when the node answers."
          : undefined,
    };
  } catch (e) {
    return fail(e);
  }
}

/** Run the checks again and record the result, whatever it is: a worse answer replaces a better one. */
export async function reverifyAgentAction(agentId: string): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const agent = await getAgent(userId, orgId, agentId);
    if (!agent?.concordium_agent_id) {
      return { ok: false, error: "this agent has no Concordium agent id to verify" };
    }
    const evidence = await verifyBadgeNow(agent.concordium_agent_id);
    await recordVerification(userId, orgId, agentId, evidenceToRecord(evidence));
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Point an agent at a different badge or endpoint, then verify it.
 *
 * Rotation is this rather than a flag because the badge is the identity: a new key means a new
 * registration with its own id. The database drops the old verification when either changes, and
 * the check that follows is what puts a new one there. If the check fails the agent keeps its new
 * id and its failure, in plain view, rather than quietly reverting to the old badge.
 */
export async function updateAgentAction(agentId: string, form: FormData): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const parsed = parseAgentForm(form);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    await updateAgent(userId, orgId, agentId, parsed.value);
    const evidence = await verifyBadgeNow(parsed.value.concordiumAgentId);
    await recordVerification(userId, orgId, agentId, evidenceToRecord(evidence));
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function grantDelegationAction(agentId: string, form: FormData): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const parsed = parseDelegationForm(form);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    await grantDelegation(userId, orgId, agentId, parsed.value);
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function revokeDelegationAction(delegationId: string): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const n = await revokeDelegation(userId, orgId, delegationId);
    if (n === 0) return { ok: false, error: "nothing was revoked: it is already revoked, or not yours to revoke" };
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function revokeAllAction(agentId: string): Promise<AgentResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    await revokeAllDelegations(userId, orgId, agentId);
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}
