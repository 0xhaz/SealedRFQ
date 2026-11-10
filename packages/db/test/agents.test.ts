import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  AgentError,
  type VerificationRecord,
  delegationState,
  grantDelegation,
  listAgents,
  recordVerification,
  registerAgent,
  revokeAllDelegations,
  revokeDelegation,
  updateAgent,
} from "../src/agents.js";
import { pool } from "../src/index.js";

// Seeding AND every assertion on stored state go through the privileged pool, as in
// tenancy.test.ts: reading back through the application pool is subject to RLS, so "it was not
// stored" would pass whether or not the refusal worked.
const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping agents tests: no database at localhost:5433.\n");
const withDb = reachable ? describe : describe.skip;

const U_ADMIN = "11111111-1111-1111-1111-111111111111";
const U_MEMBER = "44444444-4444-4444-4444-444444444444";
const U_B = "22222222-2222-2222-2222-222222222222";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000002";
const TENDER = "bbbbbbbb-0000-0000-0000-000000000001";

const VERIFIED: VerificationRecord = {
  status: "verified",
  cardDigest: "a".repeat(64),
  detail: { checks: [{ id: "status", ok: true, label: "Active" }] },
};
const OUTAGE: VerificationRecord = {
  status: "unreachable",
  cardDigest: null,
  detail: { reason: "ECONNREFUSED", checks: [] },
};
const AGENT = { name: "Quoter", endpoint: "https://agent.example/a2a", concordiumAgentId: "7" };
const GRANT = {
  allowedActions: ["draft_response" as const],
  tenderScope: [TENDER],
  currency: "USDC",
  maxAmount: "100",
  dailyLimit: "500",
  expiresInDays: 30,
};

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users, membership_removals RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES ('${U_ADMIN}','u_a'), ('${U_B}','u_b'), ('${U_MEMBER}','u_m');
    INSERT INTO organizations (id, name, clerk_org_id, contact_email) VALUES
      ('${ORG_A}','Org A','org_a','a@example.com'), ('${ORG_B}','Org B','org_b','b@example.com');
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_A}','${U_ADMIN}','org:admin'), ('${ORG_B}','${U_B}','org:admin'),
      ('${ORG_A}','${U_MEMBER}','org:member');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

const stored = async () =>
  (await admin.query("SELECT * FROM agent_profiles ORDER BY created_at")).rows;

withDb("registering an agent", () => {
  it("stores the verification that was recorded, with its time and its checks", async () => {
    await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    const [row] = await stored();
    expect(row.status).toBe("verified");
    expect(row.card_digest).toBe("a".repeat(64));
    expect(row.verification_checked_at).toBeInstanceOf(Date);
    expect(row.key_binding.checks[0].id).toBe("status");
    expect(row.concordium_agent_id).toBe("7");
  });

  it("stores an outage as an outage, never as a failure or a pass", async () => {
    await registerAgent(U_ADMIN, ORG_A, AGENT, OUTAGE);
    const [row] = await stored();
    expect(row.status).toBe("unreachable");
    expect(row.card_digest).toBeNull();
  });

  it("is refused for a plain member, and nothing is stored", async () => {
    await expect(registerAgent(U_MEMBER, ORG_A, AGENT, VERIFIED)).rejects.toThrow(
      "only an organisation administrator",
    );
    expect(await stored()).toHaveLength(0);
  });

  it("refuses the same badge id twice in one organization, in words", async () => {
    await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await expect(
      registerAgent(U_ADMIN, ORG_A, { ...AGENT, name: "Again" }, VERIFIED),
    ).rejects.toThrow(AgentError);
    expect(await stored()).toHaveLength(1);
  });

  it("lets another organization register the same badge id", async () => {
    await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await registerAgent(U_B, ORG_B, AGENT, VERIFIED);
    expect(await stored()).toHaveLength(2);
  });
});

withDb("verification records", () => {
  it("a later outage replaces an earlier pass rather than leaving it standing", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await recordVerification(U_ADMIN, ORG_A, a.id, OUTAGE);
    expect((await stored())[0].status).toBe("unreachable");
  });

  it("cannot record against another organization's agent", async () => {
    const b = await registerAgent(U_B, ORG_B, AGENT, VERIFIED);
    await expect(recordVerification(U_ADMIN, ORG_A, b.id, OUTAGE)).rejects.toThrow("no such agent");
    expect((await stored())[0].status).toBe("verified");
  });

  it("rotating the badge id discards the old verification", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    const after = await updateAgent(U_ADMIN, ORG_A, a.id, { ...AGENT, concordiumAgentId: "8" });
    expect(after.status).toBe("unverified");
    expect(after.verification_checked_at).toBeNull();
    const [row] = await stored();
    expect(row.card_digest).toBeNull();
    expect(row.key_binding).toBeNull();
  });

  it("refuses a member's attempt to repoint an agent", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await expect(
      updateAgent(U_MEMBER, ORG_A, a.id, { ...AGENT, concordiumAgentId: "8" }),
    ).rejects.toThrow("administrator");
    expect((await stored())[0].concordium_agent_id).toBe("7");
  });
});

withDb("delegations", () => {
  it("lists an agent with its bounds, and a member can read them", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await grantDelegation(U_ADMIN, ORG_A, a.id, GRANT);
    const [seen] = await listAgents(U_MEMBER, ORG_A);
    expect(seen.delegations).toHaveLength(1);
    expect(seen.delegations[0]).toMatchObject({
      allowed_actions: ["draft_response"],
      tender_scope: [TENDER],
      max_amount: "100.000000",
      daily_limit: "500.000000",
      revoked_at: null,
    });
  });

  it("does not list another organization's agents", async () => {
    await registerAgent(U_B, ORG_B, AGENT, VERIFIED);
    expect(await listAgents(U_ADMIN, ORG_A)).toEqual([]);
  });

  it("refuses a member's grant", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await expect(grantDelegation(U_MEMBER, ORG_A, a.id, GRANT)).rejects.toThrow("administrator");
    expect((await admin.query("SELECT 1 FROM agent_delegations")).rowCount).toBe(0);
  });

  it("refuses an unbounded grant in the database, whatever the form allowed", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await expect(
      grantDelegation(U_ADMIN, ORG_A, a.id, { ...GRANT, dailyLimit: "50" }),
    ).rejects.toThrow();
    await expect(
      grantDelegation(U_ADMIN, ORG_A, a.id, { ...GRANT, tenderScope: [] }),
    ).rejects.toThrow();
  });

  it("a member's revoke changes nothing; an administrator's does, and it is one-way", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    const d = await grantDelegation(U_ADMIN, ORG_A, a.id, GRANT);

    expect(await revokeDelegation(U_MEMBER, ORG_A, d.id)).toBe(0);
    expect(
      (await admin.query("SELECT revoked_at FROM agent_delegations")).rows[0].revoked_at,
    ).toBeNull();

    expect(await revokeDelegation(U_ADMIN, ORG_A, d.id)).toBe(1);
    const at = (await admin.query("SELECT revoked_at FROM agent_delegations")).rows[0].revoked_at;
    expect(at).toBeInstanceOf(Date);
    // Already revoked: nothing to do, and the original time stands.
    expect(await revokeDelegation(U_ADMIN, ORG_A, d.id)).toBe(0);
    await expect(
      admin.query("UPDATE agent_delegations SET revoked_at = NULL"),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("revokes every live delegation of an agent and leaves its record", async () => {
    const a = await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    await grantDelegation(U_ADMIN, ORG_A, a.id, GRANT);
    await grantDelegation(U_ADMIN, ORG_A, a.id, GRANT);
    expect(await revokeAllDelegations(U_ADMIN, ORG_A, a.id)).toBe(2);
    expect((await admin.query("SELECT 1 FROM agent_delegations")).rowCount).toBe(2);
  });

  it("a verified badge confers no authority: no delegation, nothing active", async () => {
    await registerAgent(U_ADMIN, ORG_A, AGENT, VERIFIED);
    const [seen] = await listAgents(U_ADMIN, ORG_A);
    expect(seen.status).toBe("verified");
    expect(seen.delegations.filter((d) => delegationState(d) === "active")).toEqual([]);
  });
});

describe("delegationState", () => {
  const now = new Date("2026-01-10T00:00:00Z");
  it("names revoked and expired separately", () => {
    expect(delegationState({ revoked_at: null, expires_at: "2026-02-01T00:00:00Z" }, now)).toBe(
      "active",
    );
    expect(delegationState({ revoked_at: null, expires_at: "2026-01-01T00:00:00Z" }, now)).toBe(
      "expired",
    );
    expect(
      delegationState(
        { revoked_at: "2026-01-05T00:00:00Z", expires_at: "2026-02-01T00:00:00Z" },
        now,
      ),
    ).toBe("revoked");
  });
});
