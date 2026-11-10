import type pg from "pg";
import { withTenant } from "./index.js";

/**
 * The organization's agents and what each is allowed to do.
 *
 * Two different things live here and the types keep them apart. A verification is a RECORD of what
 * `verifyAgentBadge` said at one moment; it is provenance, it expires, and nothing in the database
 * enforces it (see the comment on `agent_profiles.status`). A delegation is AUTHORITY: bounded,
 * revocable, and the only thing that says an agent may spend. Nothing here derives the second from
 * the first, and no function takes a verdict as a reason to grant.
 *
 * As in workspace.ts, nothing filters by organization in SQL. Row-level security decides whose rows
 * these are, and who may write them is decided by `app.is_org_admin()` in the policies, not here.
 */

export type VerificationStatus = "unverified" | "verified" | "failed" | "absent" | "unreachable";

export const DELEGATION_ACTIONS = [
  "read_tender",
  "draft_response",
  "ask_clarification",
  "submit_response",
] as const;
export type DelegationAction = (typeof DELEGATION_ACTIONS)[number];

export type AgentRow = {
  id: string;
  name: string;
  a2a_endpoint: string | null;
  /** A u64, so a string: node-postgres returns numeric(20,0) as one, and BigInt() wants it. */
  concordium_agent_id: string | null;
  status: VerificationStatus;
  card_digest: string | null;
  /** What the verifier found, as the application recorded it. See `VerificationRecord`. */
  key_binding: Record<string, unknown> | null;
  verification_checked_at: string | null;
  created_at: string;
};

export type DelegationRow = {
  id: string;
  agent_id: string;
  granted_by: string;
  allowed_actions: DelegationAction[];
  tender_scope: string[];
  currency: string;
  /** Strings: numeric(20,6), and a float would round a cap. */
  max_amount: string;
  daily_limit: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
};

export type AgentWithDelegations = AgentRow & { delegations: DelegationRow[] };

/** What the application reports a verification run found, in the columns the schema offers. */
export type VerificationRecord = {
  status: Exclude<VerificationStatus, "unverified">;
  /** SHA-256 of the card bytes actually served, hex. Null when no card was fetched. */
  cardDigest: string | null;
  /** The whole finding, including the individual checks; the column is jsonb, not only a key. */
  detail: Record<string, unknown>;
};

/** Raised for refusals the person at the keyboard can act on; the message is safe to show. */
export class AgentError extends Error {}

const AGENT_COLUMNS = `id, name, a2a_endpoint, concordium_agent_id::text AS concordium_agent_id,
  status, card_digest, key_binding, verification_checked_at, created_at`;

/** Postgres's own wording says "row-level security", which tells an administrator nothing. */
function explain(e: unknown): never {
  const err = e as { code?: string; message?: string; constraint?: string };
  if (err.code === "42501") {
    throw new AgentError("only an organisation administrator can do that");
  }
  if (err.code === "23505") {
    throw new AgentError("this organisation already has an agent registered with that badge id");
  }
  if (err.code === "23514" || err.code === "23503") {
    throw new AgentError(err.message ?? "the database refused that value");
  }
  throw e;
}

async function writeVerification(
  q: pg.PoolClient,
  agentId: string,
  v: VerificationRecord,
): Promise<string> {
  const { rows } = await q.query<{ at: string | null }>(
    "SELECT app.record_agent_verification($1, $2, $3, $4::jsonb) AS at",
    [agentId, v.status, v.cardDigest, JSON.stringify(v.detail)],
  );
  // Null means the function matched no row: not this organization's agent, or no such agent.
  if (!rows[0]?.at) throw new AgentError("no such agent in this organisation");
  return rows[0].at;
}

export async function listAgents(userId: string, orgId: string): Promise<AgentWithDelegations[]> {
  return withTenant(userId, orgId, async (q) => {
    const agents = await q.query<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agent_profiles ORDER BY created_at, id`,
    );
    const delegations = await q.query<DelegationRow>(
      `SELECT id, agent_id, granted_by, allowed_actions, tender_scope::text[] AS tender_scope,
              currency, max_amount::text AS max_amount, daily_limit::text AS daily_limit,
              created_at, expires_at, revoked_at
         FROM agent_delegations ORDER BY created_at DESC, id`,
    );
    return agents.rows.map((a) => ({
      ...a,
      delegations: delegations.rows.filter((d) => d.agent_id === a.id),
    }));
  });
}

/**
 * Register an agent and, in the same transaction, record the verification that justified it.
 *
 * One transaction, so there is no moment where a row exists with a badge id and no recorded
 * outcome, which the UI would have to render as "unverified" while the person believed they had
 * just verified it. The caller runs the (slow) verification first and passes what it found.
 */
export async function registerAgent(
  userId: string,
  orgId: string,
  input: { name: string; endpoint: string | null; concordiumAgentId: string },
  verification: VerificationRecord,
): Promise<AgentRow> {
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO agent_profiles (organization_id, name, a2a_endpoint, concordium_agent_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [orgId, input.name, input.endpoint, input.concordiumAgentId],
      );
      const id = rows[0]?.id;
      if (!id) throw new AgentError("could not register the agent");
      await writeVerification(q, id, verification);
      const out = await q.query<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM agent_profiles WHERE id = $1`,
        [id],
      );
      return out.rows[0] as AgentRow;
    });
  } catch (e) {
    return explain(e);
  }
}

/** Store a fresh verification result. Not an admin operation: it stamps evidence, grants nothing. */
export async function recordVerification(
  userId: string,
  orgId: string,
  agentId: string,
  v: VerificationRecord,
): Promise<string> {
  return withTenant(userId, orgId, (q) => writeVerification(q, agentId, v));
}

export async function getAgent(
  userId: string,
  orgId: string,
  agentId: string,
): Promise<AgentRow | null> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agent_profiles WHERE id = $1`,
      [agentId],
    );
    return rows[0] ?? null;
  });
}

/**
 * Change an agent's name, endpoint or badge id.
 *
 * Changing the endpoint or badge id makes the database discard the recorded verification
 * (`reset_agent_verification`), so a rotated agent reads as unverified until it is checked again,
 * rather than keeping the previous badge's result. This returns what was stored afterwards so the
 * caller can see that happened instead of assuming it.
 */
export async function updateAgent(
  userId: string,
  orgId: string,
  agentId: string,
  input: { name: string; endpoint: string | null; concordiumAgentId: string },
): Promise<AgentRow> {
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query(
        `UPDATE agent_profiles SET name = $2, a2a_endpoint = $3, concordium_agent_id = $4
          WHERE id = $1`,
        [agentId, input.name, input.endpoint, input.concordiumAgentId],
      );
      // Zero rows is RLS hiding the row from a non-administrator, or an unknown id; both read the same.
      if (!rowCount) throw new AgentError("only an organisation administrator can change an agent");
      const out = await q.query<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM agent_profiles WHERE id = $1`,
        [agentId],
      );
      return out.rows[0] as AgentRow;
    });
  } catch (e) {
    if (e instanceof AgentError) throw e;
    return explain(e);
  }
}

export type DelegationInput = {
  allowedActions: DelegationAction[];
  tenderScope: string[];
  currency: string;
  maxAmount: string;
  dailyLimit: string;
  /** Whole days from now. The schema caps a delegation at a year; this is what makes it lapse. */
  expiresInDays: number;
};

export async function grantDelegation(
  userId: string,
  orgId: string,
  agentId: string,
  d: DelegationInput,
): Promise<DelegationRow> {
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<DelegationRow>(
        `INSERT INTO agent_delegations (agent_id, organization_id, granted_by, allowed_actions,
                                        tender_scope, currency, max_amount, daily_limit, expires_at)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, now() + make_interval(days => $9))
         RETURNING id, agent_id, granted_by, allowed_actions, tender_scope::text[] AS tender_scope,
                   currency, max_amount::text AS max_amount, daily_limit::text AS daily_limit,
                   created_at, expires_at, revoked_at`,
        [
          agentId,
          orgId,
          userId,
          d.allowedActions,
          d.tenderScope,
          d.currency,
          d.maxAmount,
          d.dailyLimit,
          d.expiresInDays,
        ],
      );
      return rows[0] as DelegationRow;
    });
  } catch (e) {
    return explain(e);
  }
}

/**
 * Revoke one delegation. One-way: a trigger refuses to clear the timestamp again.
 *
 * Returns how many rows changed. Zero is ambiguous on purpose, because it is: the delegation may
 * already be revoked, or row-level security may be hiding it from a non-administrator, and
 * distinguishing them would tell a member something about rows they cannot update.
 */
export async function revokeDelegation(
  userId: string,
  orgId: string,
  delegationId: string,
): Promise<number> {
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query(
        "UPDATE agent_delegations SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
        [delegationId],
      );
      return rowCount ?? 0;
    });
  } catch (e) {
    return explain(e);
  }
}

/** Every live delegation of one agent, in one statement. The way to stop an agent outright. */
export async function revokeAllDelegations(
  userId: string,
  orgId: string,
  agentId: string,
): Promise<number> {
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query(
        "UPDATE agent_delegations SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL",
        [agentId],
      );
      return rowCount ?? 0;
    });
  } catch (e) {
    return explain(e);
  }
}

/** Whether a delegation confers anything now. Revoked and expired are different, so both are named. */
export function delegationState(
  d: Pick<DelegationRow, "revoked_at" | "expires_at">,
  now: Date = new Date(),
): "active" | "revoked" | "expired" {
  if (d.revoked_at) return "revoked";
  return new Date(d.expires_at) <= now ? "expired" : "active";
}
