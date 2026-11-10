import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTenant, withUser } from "../src/index.js";

// Seeding AND assertions on state go through the privileged pool. Reading a row back through the
// application pool is subject to RLS, so "I cannot see it" would pass whether or not it was
// written; the app pool is used only for the thing under test, the actor being constrained.
const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn(
    "\n  skipping workspace schema tests: no database at localhost:5433." +
      "\n  start it with:  pnpm --filter @sealedrfq/db db:up && pnpm --filter @sealedrfq/db db:migrate\n",
  );
}
const withDb = reachable ? describe : describe.skip;

const U_A = "11111111-1111-1111-1111-111111111111";
const U_B = "22222222-2222-2222-2222-222222222222";
// A plain member of ORG_A: sees what an admin sees, may not create or revoke.
const U_M = "44444444-4444-4444-4444-444444444444";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000002";
const ORG_PUBLIC = "aaaaaaaa-0000-0000-0000-000000000003";
const AGENT_A = "cccccccc-0000-0000-0000-000000000001";
const AGENT_B = "cccccccc-0000-0000-0000-000000000002";
const DELEG_A = "dddddddd-0000-0000-0000-000000000001";
const TENDER = "bbbbbbbb-0000-0000-0000-000000000001";

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users, membership_removals RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES ('${U_A}','user_a'), ('${U_B}','user_b'), ('${U_M}','user_m');
    INSERT INTO organizations (id, name, clerk_org_id, contact_email) VALUES
      ('${ORG_A}','Org A','org_a','a@example.com'), ('${ORG_B}','Org B','org_b','b@example.com');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable, contact_email, contact_visibility)
      VALUES ('${ORG_PUBLIC}','Open Co','org_pub', true, 'hello@open.example', 'public');
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_A}','${U_A}','org:admin'), ('${ORG_B}','${U_B}','org:admin'), ('${ORG_A}','${U_M}','org:member');
    INSERT INTO agent_profiles (id, organization_id, name) VALUES
      ('${AGENT_A}','${ORG_A}','A agent'), ('${AGENT_B}','${ORG_B}','B agent');
    INSERT INTO agent_delegations (id, agent_id, organization_id, granted_by, allowed_actions,
                                   tender_scope, max_amount, daily_limit, expires_at)
      VALUES ('${DELEG_A}','${AGENT_A}','${ORG_A}','${U_A}', ARRAY['read_tender'],
              ARRAY['${TENDER}']::uuid[], 100, 500, now() + interval '30 days');
    INSERT INTO organization_capabilities VALUES ('${ORG_A}','logistics'), ('${ORG_PUBLIC}','cold-chain');
    INSERT INTO organization_regions VALUES ('${ORG_A}','MY'), ('${ORG_PUBLIC}','SG');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

const delegationInsert = (over: Record<string, string> = {}) => {
  const v = {
    actions: "ARRAY['read_tender']",
    scope: `ARRAY['${TENDER}']::uuid[]`,
    max: "100",
    daily: "500",
    expires: "now() + interval '30 days'",
    ...over,
  };
  return `INSERT INTO agent_delegations (agent_id, organization_id, granted_by, allowed_actions,
            tender_scope, max_amount, daily_limit, expires_at)
          VALUES ('${AGENT_A}','${ORG_A}','${U_A}', ${v.actions}, ${v.scope}, ${v.max}, ${v.daily}, ${v.expires})`;
};

withDb("agent tenancy", () => {
  it("shows a member only their own organization's agents and delegations", async () => {
    const a = await withTenant(U_A, ORG_A, async (q) => ({
      agents: (await q.query("SELECT id FROM agent_profiles")).rows.map((r) => r.id),
      deleg: (await q.query("SELECT id FROM agent_delegations")).rows.map((r) => r.id),
    }));
    expect(a).toEqual({ agents: [AGENT_A], deleg: [DELEG_A] });
    const b = await withTenant(U_B, ORG_B, async (q) => ({
      agents: (await q.query("SELECT id FROM agent_profiles")).rows.map((r) => r.id),
      deleg: (await q.query("SELECT id FROM agent_delegations")).rowCount,
    }));
    expect(b).toEqual({ agents: [AGENT_B], deleg: 0 });
  });

  it("sees nothing when acting as an organization the user does not belong to", async () => {
    const rows = await withTenant(
      U_A,
      ORG_B,
      async (q) => (await q.query("SELECT id FROM agent_profiles")).rowCount,
    );
    expect(rows).toBe(0);
  });

  it("refuses to write an agent for another organization", async () => {
    await expect(
      withTenant(U_A, ORG_A, (q) =>
        q.query("INSERT INTO agent_profiles (organization_id, name) VALUES ($1,'x')", [ORG_B]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await admin.query("SELECT 1 FROM agent_profiles WHERE name = 'x'");
    expect(rows).toHaveLength(0);
  });

  it("does not let an update reach another organization's agent", async () => {
    await withTenant(U_A, ORG_A, (q) =>
      q.query("UPDATE agent_profiles SET name = 'hijacked' WHERE id = $1", [AGENT_B]),
    );
    const { rows } = await admin.query("SELECT name FROM agent_profiles WHERE id = $1", [AGENT_B]);
    expect(rows[0].name).toBe("B agent");
  });

  it("cannot delegate another organization's agent, even as its own organization", async () => {
    await expect(
      admin.query(
        `INSERT INTO agent_delegations (agent_id, organization_id, granted_by, allowed_actions,
           tender_scope, max_amount, daily_limit, expires_at)
         VALUES ('${AGENT_B}','${ORG_A}','${U_A}', ARRAY['read_tender'], ARRAY['${TENDER}']::uuid[],
                 1, 1, now() + interval '1 day')`,
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("refuses a grant recorded as somebody else", async () => {
    await expect(
      withTenant(U_A, ORG_A, (q) =>
        q.query(
          `INSERT INTO agent_delegations (agent_id, organization_id, granted_by, allowed_actions,
             tender_scope, max_amount, daily_limit, expires_at)
           VALUES ($1,$2,$3, ARRAY['read_tender'], ARRAY[$4]::uuid[], 1, 1, now() + interval '1 day')`,
          [AGENT_A, ORG_A, U_B, TENDER],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

withDb("the admin gate", () => {
  const newAgent = (q: pg.PoolClient) =>
    q.query("INSERT INTO agent_profiles (organization_id, name) VALUES ($1,'new')", [ORG_A]);
  const newDelegation = (q: pg.PoolClient, by: string) =>
    q.query(
      `INSERT INTO agent_delegations (agent_id, organization_id, granted_by, allowed_actions,
         tender_scope, max_amount, daily_limit, expires_at)
       VALUES ($1,$2,$3, ARRAY['read_tender'], ARRAY[$4]::uuid[], 1, 1, now() + interval '1 day')`,
      [AGENT_A, ORG_A, by, TENDER],
    );

  it("refuses a plain member creating an agent, as a row-level-security violation", async () => {
    // 42501 alone is also what a missing column grant raises; the message tells the policy apart.
    await expect(withTenant(U_M, ORG_A, newAgent)).rejects.toMatchObject({
      code: "42501",
      message: expect.stringMatching(/row-level security/),
    });
    expect((await admin.query("SELECT 1 FROM agent_profiles WHERE name='new'")).rows).toHaveLength(
      0,
    );
  });

  it("refuses a plain member creating a delegation, as a row-level-security violation", async () => {
    await expect(withTenant(U_M, ORG_A, (q) => newDelegation(q, U_M))).rejects.toMatchObject({
      code: "42501",
      message: expect.stringMatching(/row-level security/),
    });
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM agent_delegations");
    expect(rows[0].n).toBe(1);
  });

  it("lets an admin create both", async () => {
    await withTenant(U_A, ORG_A, newAgent);
    await withTenant(U_A, ORG_A, (q) => newDelegation(q, U_A));
    expect((await admin.query("SELECT 1 FROM agent_profiles WHERE name='new'")).rows).toHaveLength(
      1,
    );
    expect((await admin.query("SELECT count(*)::int AS n FROM agent_delegations")).rows[0].n).toBe(
      2,
    );
  });

  it("does not let a member revoke or edit; the row is simply not updatable to them", async () => {
    const r = await withTenant(U_M, ORG_A, (q) =>
      q.query("UPDATE agent_delegations SET revoked_at = now() WHERE id = $1", [DELEG_A]),
    );
    expect(r.rowCount).toBe(0);
    const e = await withTenant(U_M, ORG_A, (q) =>
      q.query("UPDATE agent_profiles SET name = 'renamed' WHERE id = $1", [AGENT_A]),
    );
    expect(e.rowCount).toBe(0);
    expect(
      (await admin.query("SELECT revoked_at FROM agent_delegations WHERE id=$1", [DELEG_A])).rows[0]
        .revoked_at,
    ).toBeNull();
    expect(
      (await admin.query("SELECT name FROM agent_profiles WHERE id=$1", [AGENT_A])).rows[0].name,
    ).toBe("A agent");
  });

  it("keeps reads open to a plain member", async () => {
    const seen = await withTenant(U_M, ORG_A, async (q) => ({
      agents: (await q.query("SELECT id FROM agent_profiles")).rows.map((r) => r.id),
      deleg: (await q.query("SELECT id FROM agent_delegations")).rows.map((r) => r.id),
    }));
    expect(seen).toEqual({ agents: [AGENT_A], deleg: [DELEG_A] });
  });

  it("treats a stale or forged role as no role", async () => {
    // An admin of ORG_B acting as ORG_A is not a member there, so active_org() is NULL.
    await expect(withTenant(U_B, ORG_A, newAgent)).rejects.toMatchObject({ code: "42501" });
  });
});

withDb("what the application role may write", () => {
  it("cannot set verification state by editing the row", async () => {
    for (const col of [
      "status = 'verified'",
      "verification_checked_at = now()",
      "card_digest = 'x'",
    ]) {
      await expect(
        withTenant(U_A, ORG_A, (q) =>
          q.query(`UPDATE agent_profiles SET ${col} WHERE id = $1`, [AGENT_A]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
    await expect(
      withTenant(U_A, ORG_A, (q) =>
        q.query(
          "INSERT INTO agent_profiles (organization_id, name, status) VALUES ($1,'y','verified')",
          [ORG_A],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const { rows } = await admin.query("SELECT status FROM agent_profiles WHERE id = $1", [
      AGENT_A,
    ]);
    expect(rows[0].status).toBe("unverified");
  });

  it("records a verification only through the definer function, on its own agent", async () => {
    await withTenant(U_A, ORG_A, (q) =>
      q.query("UPDATE agent_profiles SET concordium_agent_id = 7 WHERE id = $1", [AGENT_A]),
    );
    const digest = "ab".repeat(32);
    const stamped = await withTenant(
      U_A,
      ORG_A,
      async (q) =>
        (
          await q.query(
            "SELECT app.record_agent_verification($1,'verified',$2,'{\"namespace\":\"n\"}')",
            [AGENT_A, digest],
          )
        ).rows[0],
    );
    expect(stamped.record_agent_verification).toBeInstanceOf(Date);
    const { rows } = await admin.query(
      "SELECT status, card_digest, verification_checked_at FROM agent_profiles WHERE id = $1",
      [AGENT_A],
    );
    expect(rows[0]).toMatchObject({ status: "verified", card_digest: digest });
    expect(rows[0].verification_checked_at).toBeInstanceOf(Date);

    // Another organization's agent: the function updates nothing and returns NULL.
    const other = await withTenant(
      U_A,
      ORG_A,
      async (q) =>
        (
          await q.query("SELECT app.record_agent_verification($1,'verified',NULL,NULL) AS t", [
            AGENT_B,
          ])
        ).rows[0].t,
    );
    expect(other).toBeNull();
    const b = await admin.query("SELECT status FROM agent_profiles WHERE id = $1", [AGENT_B]);
    expect(b.rows[0].status).toBe("unverified");
  });

  it("discards a verification when the thing verified changes", async () => {
    await admin.query(
      "UPDATE agent_profiles SET concordium_agent_id = 7, status='verified', verification_checked_at = now() WHERE id = $1",
      [AGENT_A],
    );
    await withTenant(U_A, ORG_A, (q) =>
      q.query("UPDATE agent_profiles SET concordium_agent_id = 8 WHERE id = $1", [AGENT_A]),
    );
    const { rows } = await admin.query(
      "SELECT status, verification_checked_at FROM agent_profiles WHERE id = $1",
      [AGENT_A],
    );
    expect(rows[0]).toMatchObject({ status: "unverified", verification_checked_at: null });
  });

  it("can grant and revoke, but not edit, widen or delete a delegation", async () => {
    await withTenant(U_A, ORG_A, (q) =>
      q.query("UPDATE agent_delegations SET revoked_at = now() WHERE id = $1", [DELEG_A]),
    );
    const r = await admin.query("SELECT revoked_at FROM agent_delegations WHERE id = $1", [
      DELEG_A,
    ]);
    expect(r.rows[0].revoked_at).toBeInstanceOf(Date);
    for (const sql of [
      "UPDATE agent_delegations SET max_amount = 999999",
      "UPDATE agent_delegations SET expires_at = now() + interval '300 days'",
      "UPDATE agent_delegations SET allowed_actions = ARRAY['submit_response']",
      "DELETE FROM agent_delegations",
    ]) {
      await expect(withTenant(U_A, ORG_A, (q) => q.query(sql))).rejects.toMatchObject({
        code: "42501",
      });
    }
  });

  it("cannot un-revoke, even with the privilege to write the column", async () => {
    await admin.query("UPDATE agent_delegations SET revoked_at = now() WHERE id = $1", [DELEG_A]);
    await expect(
      withTenant(U_A, ORG_A, (q) =>
        q.query("UPDATE agent_delegations SET revoked_at = NULL WHERE id = $1", [DELEG_A]),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const { rows } = await admin.query("SELECT revoked_at FROM agent_delegations WHERE id = $1", [
      DELEG_A,
    ]);
    expect(rows[0].revoked_at).not.toBeNull();
  });

  it("has no DELETE on agents", async () => {
    await expect(
      withTenant(U_A, ORG_A, (q) => q.query("DELETE FROM agent_profiles WHERE id = $1", [AGENT_A])),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

withDb("an unbounded delegation is hard to express", () => {
  it("accepts a well-formed delegation", async () => {
    await admin.query(delegationInsert());
  });

  it.each([
    ["no actions", { actions: "ARRAY[]::text[]" }],
    ["an unknown action", { actions: "ARRAY['*']" }],
    ["an on-chain action", { actions: "ARRAY['commit_bid']" }],
    ["no tender scope", { scope: "ARRAY[]::uuid[]" }],
    ["a zero amount", { max: "0" }],
    ["a negative daily limit", { daily: "-1" }],
    ["a daily limit below the per-action cap", { max: "100", daily: "50" }],
    ["an expiry in the past", { expires: "now() - interval '1 day'" }],
    ["an expiry beyond a year", { expires: "now() + interval '400 days'" }],
  ])("rejects %s with check_violation", async (_n, over) => {
    await expect(admin.query(delegationInsert(over))).rejects.toMatchObject({ code: "23514" });
  });

  it.each([
    ["no expiry", { expires: "NULL" }],
    ["no amount", { max: "NULL" }],
    ["no daily limit", { daily: "NULL" }],
    ["no scope", { scope: "NULL" }],
    ["no actions", { actions: "NULL" }],
  ])("rejects %s with not_null_violation", async (_n, over) => {
    await expect(admin.query(delegationInsert(over))).rejects.toMatchObject({ code: "23502" });
  });
});

withDb("agent profile checks", () => {
  it.each([
    ["a non-https endpoint", "UPDATE agent_profiles SET a2a_endpoint = 'http://x.example'"],
    ["a javascript: endpoint", "UPDATE agent_profiles SET a2a_endpoint = 'javascript:alert(1)'"],
    ["a malformed digest", "UPDATE agent_profiles SET card_digest = 'xyz'"],
    ["a negative agent id", "UPDATE agent_profiles SET concordium_agent_id = -1"],
    [
      "an unknown status",
      "UPDATE agent_profiles SET status = 'trusted', verification_checked_at = now()",
    ],
    ["a status with no time", "UPDATE agent_profiles SET status = 'failed'"],
    ["a time with no status", "UPDATE agent_profiles SET verification_checked_at = now()"],
    [
      "verified with no agent id",
      "UPDATE agent_profiles SET status = 'verified', verification_checked_at = now()",
    ],
    ["a non-object key binding", "UPDATE agent_profiles SET key_binding = '[1]'"],
  ])("rejects %s", async (_n, sql) => {
    await expect(admin.query(`${sql} WHERE id = '${AGENT_A}'`)).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("holds a u64 agent id", async () => {
    await admin.query(
      "UPDATE agent_profiles SET concordium_agent_id = 18446744073709551615 WHERE id = $1",
      [AGENT_A],
    );
    const { rows } = await admin.query(
      "SELECT concordium_agent_id AS i FROM agent_profiles WHERE id = $1",
      [AGENT_A],
    );
    expect(BigInt(rows[0].i)).toBe(18446744073709551615n);
  });
});

withDb("company profile", () => {
  it("lets the app role read the new organizations columns", async () => {
    await admin.query(
      "UPDATE organizations SET summary='s', website='https://a.example' WHERE id = $1",
      [ORG_A],
    );
    const { rows } = await withUser(U_A, (q) =>
      q.query("SELECT summary, website, contact_visibility FROM organizations WHERE id = $1", [
        ORG_A,
      ]),
    );
    expect(rows[0]).toEqual({
      summary: "s",
      website: "https://a.example",
      contact_visibility: "organization",
    });
  });

  it("records the grants in information_schema, and withholds contact_email", async () => {
    const { rows } = await admin.query(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE table_name = 'organizations' AND grantee = 'sealedrfq_app' AND privilege_type = 'SELECT'`,
    );
    const granted = rows.map((r) => r.column_name);
    for (const c of ["summary", "website", "contact_visibility"]) expect(granted).toContain(c);
    expect(granted).not.toContain("contact_email");
  });

  it("refuses contact_email directly, and serves it through the reader by visibility", async () => {
    await expect(
      withUser(U_A, (q) => q.query("SELECT contact_email FROM organizations")),
    ).rejects.toMatchObject({ code: "42501" });
    const read = (org: string, asOrg: string) =>
      withTenant(
        U_A,
        asOrg,
        async (q) => (await q.query("SELECT app.organization_contact($1) AS c", [org])).rows[0].c,
      );
    expect(await read(ORG_A, ORG_A)).toBe("a@example.com");
    expect(await read(ORG_PUBLIC, ORG_A)).toBe("hello@open.example");
    // Not discoverable, not ours: no address however it is asked for.
    expect(await read(ORG_B, ORG_A)).toBeNull();
    await admin.query("UPDATE organizations SET contact_visibility='organization' WHERE id = $1", [
      ORG_PUBLIC,
    ]);
    expect(await read(ORG_PUBLIC, ORG_A)).toBeNull();
  });

  it.each([
    ["a non-https website", "UPDATE organizations SET website = 'javascript:alert(1)'"],
    ["a malformed email", "UPDATE organizations SET contact_email = 'nope'"],
    ["an unknown contact visibility", "UPDATE organizations SET contact_visibility = 'everyone'"],
    ["an overlong summary", "UPDATE organizations SET summary = repeat('x', 2001)"],
  ])("rejects %s", async (_n, sql) => {
    await expect(admin.query(`${sql} WHERE id = '${ORG_A}'`)).rejects.toMatchObject({
      code: "23514",
    });
  });

  it.each([
    ["an uppercase tag", "INSERT INTO organization_capabilities VALUES ('%ORG%','Logistics')"],
    ["a tag with a space", "INSERT INTO organization_capabilities VALUES ('%ORG%','cold chain')"],
    ["a lowercase region", "INSERT INTO organization_regions VALUES ('%ORG%','my')"],
    ["a bloc as region", "INSERT INTO organization_regions VALUES ('%ORG%','EUR')"],
  ])("rejects %s", async (_n, sql) => {
    await expect(admin.query(sql.replace("%ORG%", ORG_A))).rejects.toMatchObject({ code: "23514" });
  });

  it("shows tags and regions of listed organizations to everyone, others' to nobody", async () => {
    const seen = await withTenant(U_B, ORG_B, async (q) => ({
      tags: (await q.query("SELECT organization_id, tag FROM organization_capabilities")).rows,
      regions: (await q.query("SELECT region FROM organization_regions")).rows.map((r) => r.region),
    }));
    // Org B sees the discoverable org's rows, not Org A's (which is unlisted).
    expect(seen.tags).toEqual([{ organization_id: ORG_PUBLIC, tag: "cold-chain" }]);
    expect(seen.regions).toEqual(["SG"]);
  });

  it("lets only the owner write its tags and regions", async () => {
    await withTenant(U_A, ORG_A, (q) =>
      q.query("INSERT INTO organization_capabilities VALUES ($1,'steel')", [ORG_A]),
    );
    await expect(
      withTenant(U_A, ORG_A, (q) =>
        q.query("INSERT INTO organization_capabilities VALUES ($1,'steel')", [ORG_PUBLIC]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // Deleting a listed organization's tag is silently a no-op, not an error: RLS hides the row.
    await withTenant(U_A, ORG_A, (q) =>
      q.query("DELETE FROM organization_capabilities WHERE organization_id = $1", [ORG_PUBLIC]),
    );
    const { rows } = await admin.query(
      "SELECT 1 FROM organization_capabilities WHERE organization_id = $1",
      [ORG_PUBLIC],
    );
    expect(rows).toHaveLength(1);
  });
});

withDb("grants and functions", () => {
  it("pins search_path and withholds EXECUTE from PUBLIC on every function added here", async () => {
    const { rows } = await admin.query(`
      SELECT p.proname, p.proconfig, p.proacl::text AS acl
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.proname IN
         ('org_is_discoverable','organization_contact','record_agent_verification',
          'reset_agent_verification','freeze_delegation_revocation','is_org_admin')`);
    expect(rows).toHaveLength(6);
    for (const r of rows) {
      expect(r.proconfig).toContain("search_path=pg_catalog, pg_temp");
      // A NULL or `=X/...` entry would mean PUBLIC holds EXECUTE.
      expect(r.acl).not.toMatch(/(^\{|,)=X/);
    }
  });
});
