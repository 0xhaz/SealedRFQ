import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTenant } from "../src/index.js";
import {
  ProfileError,
  companyProfile,
  invitableRequests,
  setListing,
  supplierDirectory,
} from "../src/workspace.js";

// Seeding and every assertion about stored state go through the privileged pool. Reading back
// through the application pool is subject to RLS, so "it was not written" would pass whether or
// not it had been. The application pool is used only for the actor under test.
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
    "\n  skipping directory/profile tests: no database at localhost:5433." +
      "\n  start it with:  pnpm --filter @sealedrfq/db db:up && pnpm --filter @sealedrfq/db db:migrate\n",
  );
}
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUP_ADMIN = "22222222-2222-2222-2222-222222222222";
const SUP_MEMBER = "33333333-3333-3333-3333-333333333333";
const ORG_BUYER = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_PUBLIC = "aaaaaaaa-0000-0000-0000-000000000002"; // listed, contact public
const ORG_PRIVATE = "aaaaaaaa-0000-0000-0000-000000000003"; // listed, contact organization-only
const ORG_HIDDEN = "aaaaaaaa-0000-0000-0000-000000000004"; // not listed, contact public
const ORG_BUYER_ONLY = "aaaaaaaa-0000-0000-0000-000000000005"; // listed but cannot supply

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users, membership_removals RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_b'), ('${SUP_ADMIN}','u_sa'), ('${SUP_MEMBER}','u_sm');
    INSERT INTO organizations (id, name, clerk_org_id, country, can_supply, discoverable, summary,
                               website, contact_email, contact_visibility, verification_status,
                               legal_name, jurisdiction, encrypted_company_number)
    VALUES
      ('${ORG_BUYER}','Northwind','o_b','MY', false, false, null, null, 'buy@northwind.example','organization','self_declared', null, null, null),
      ('${ORG_PUBLIC}','Open Co','o_pub','SG', true, true, 'We move cold goods', 'https://open.example', 'hello@open.example','public','issuer_verified', 'Open Co Pte Ltd', 'SG', 'CIPHER-PUB'),
      ('${ORG_PRIVATE}','Quiet Co','o_priv','MY', true, true, 'Quiet summary', null, 'secret@quiet.example','organization','self_declared', 'Quiet Sdn Bhd', 'MY', 'CIPHER-PRIV'),
      ('${ORG_HIDDEN}','Hidden Co','o_hid','MY', true, false, 'not listed', null, 'hid@hidden.example','public','self_declared', null, null, null),
      ('${ORG_BUYER_ONLY}','Buys Only','o_bo','MY', false, true, null, null, null,'organization','self_declared', null, null, null);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_BUYER}','${BUYER}','org:admin'),
      ('${ORG_PUBLIC}','${SUP_ADMIN}','org:admin'),
      ('${ORG_PUBLIC}','${SUP_MEMBER}','org:member');
    INSERT INTO organization_capabilities VALUES
      ('${ORG_PUBLIC}','cold-chain'), ('${ORG_PRIVATE}','logistics'), ('${ORG_HIDDEN}','cold-chain');
    INSERT INTO organization_regions VALUES
      ('${ORG_PUBLIC}','SG'), ('${ORG_PRIVATE}','MY'), ('${ORG_HIDDEN}','MY');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

const names = (rows: { name: string }[]) => rows.map((r) => r.name);

withDb("supplier directory consent", () => {
  it("lists only discoverable suppliers, never the caller's own or a buyer-only organization", async () => {
    expect(names(await supplierDirectory(BUYER, ORG_BUYER))).toEqual(["Open Co", "Quiet Co"]);
  });

  it("returns a contact address only for an organization that chose public", async () => {
    const rows = await supplierDirectory(BUYER, ORG_BUYER);
    expect(rows.find((r) => r.name === "Open Co")?.contact_email).toBe("hello@open.example");
    // The address exists in the row; consent is what keeps it out of the result.
    expect(rows.find((r) => r.name === "Quiet Co")?.contact_email).toBeNull();
    expect(JSON.stringify(rows)).not.toContain("secret@quiet.example");
  });

  it("does not return a withheld field under any key, for any organization", async () => {
    const dump = JSON.stringify(await supplierDirectory(BUYER, ORG_BUYER));
    for (const secret of [
      "CIPHER-PUB",
      "CIPHER-PRIV",
      "Open Co Pte Ltd",
      "Quiet Sdn Bhd",
      "secret@quiet",
      "hid@hidden",
    ]) {
      expect(dump).not.toContain(secret);
    }
    expect(Object.keys((await supplierDirectory(BUYER, ORG_BUYER))[0] ?? {}).sort()).toEqual(
      [
        "can_supply",
        "capabilities",
        "contact_email",
        "country",
        "id",
        "name",
        "regions",
        "summary",
        "verification_status",
        "website",
      ].sort(),
    );
  });

  it("refuses a direct read of the withheld columns as another organization", async () => {
    // The row is visible to the buyer (Open Co is discoverable); the column is not.
    for (const col of ["contact_email", "legal_name", "jurisdiction", "encrypted_company_number"]) {
      await expect(
        withTenant(BUYER, ORG_BUYER, (q) =>
          q.query(`SELECT ${col} FROM organizations WHERE id = $1`, [ORG_PUBLIC]),
        ),
        col,
      ).rejects.toMatchObject({ code: "42501" });
    }
    await expect(
      withTenant(BUYER, ORG_BUYER, (q) => q.query("SELECT * FROM organizations")),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("will not hand another organization a non-public address through the definer", async () => {
    const got = await withTenant(BUYER, ORG_BUYER, async (q) => ({
      quiet: (await q.query("SELECT app.organization_contact($1) AS c", [ORG_PRIVATE])).rows[0].c,
      // Public visibility but not listed: consent to the address was never extended.
      hidden: (await q.query("SELECT app.organization_contact($1) AS c", [ORG_HIDDEN])).rows[0].c,
    }));
    expect(got).toEqual({ quiet: null, hidden: null });
  });

  it("filters by capability, region and name", async () => {
    expect(names(await supplierDirectory(BUYER, ORG_BUYER, { capability: "cold-chain" }))).toEqual([
      "Open Co",
    ]);
    expect(names(await supplierDirectory(BUYER, ORG_BUYER, { region: "MY" }))).toEqual([
      "Quiet Co",
    ]);
    expect(names(await supplierDirectory(BUYER, ORG_BUYER, { text: "quiet" }))).toEqual([
      "Quiet Co",
    ]);
    // Percent is a literal here only if it is bound as a parameter; it must not match everything.
    expect(await supplierDirectory(BUYER, ORG_BUYER, { text: "nope" })).toEqual([]);
  });

  it("does not expose capability tags of an unlisted organization", async () => {
    const rows = await supplierDirectory(BUYER, ORG_BUYER, { capability: "cold-chain" });
    expect(names(rows)).not.toContain("Hidden Co");
    const tags = await withTenant(BUYER, ORG_BUYER, (q) =>
      q.query("SELECT organization_id FROM organization_capabilities WHERE organization_id = $1", [
        ORG_HIDDEN,
      ]),
    );
    expect(tags.rows).toEqual([]);
  });

  it("reports the stored status and does not manufacture a stronger one", async () => {
    const rows = await supplierDirectory(BUYER, ORG_BUYER);
    expect(Object.fromEntries(rows.map((r) => [r.name, r.verification_status]))).toEqual({
      "Open Co": "issuer_verified",
      "Quiet Co": "self_declared",
    });
  });
});

withDb("company profile", () => {
  it("gives an organization its own address whatever it chose, and never another's", async () => {
    const own = await companyProfile(SUP_ADMIN, ORG_PUBLIC);
    expect(own?.contact_email).toBe("hello@open.example");
    // The buyer asks for Quiet Co's profile while acting as the buyer: not its own, so no address.
    const other = await withTenant(BUYER, ORG_BUYER, (q) =>
      q.query("SELECT app.organization_contact($1) AS c", [ORG_PRIVATE]),
    );
    expect(other.rows[0].c).toBeNull();
  });

  /**
   * This test used to record the opposite: no UPDATE policy existed, so every edit silently
   * affected zero rows, and its comment said that whichever migration added the policy must also
   * stop `verification_status` being writable by the organization it describes. 0017 did both, so
   * the tripwire fired as intended and this is the behaviour it asked for.
   *
   * The two halves fail differently on purpose. `summary` is granted and policy-allowed, so it
   * writes. `verification_status` is outside the UPDATE grant, so it raises 42501 before any policy
   * is consulted — which is why asking for both in one statement writes neither.
   */
  it("is editable by an administrator, except for the columns the grant withholds", async () => {
    // ORG_PUBLIC is seeded issuer_verified, so the attempted value differs from the stored one:
    // otherwise a refusal and a successful no-op write would look identical.
    await expect(
      withTenant(SUP_ADMIN, ORG_PUBLIC, (q) =>
        q.query(
          "UPDATE organizations SET summary = 'changed', verification_status = 'revoked' WHERE id = $1",
          [ORG_PUBLIC],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const res = await withTenant(SUP_ADMIN, ORG_PUBLIC, (q) =>
      q.query("UPDATE organizations SET summary = 'changed' WHERE id = $1", [ORG_PUBLIC]),
    );
    expect(res.rowCount).toBe(1);
    const { rows } = await admin.query(
      "SELECT summary, verification_status FROM organizations WHERE id = $1",
      [ORG_PUBLIC],
    );
    expect(rows[0].summary).toBe("changed");
    expect(rows[0].verification_status).toBe("issuer_verified");
  });

  it("lets an administrator add and remove a tag and a region", async () => {
    await setListing(SUP_ADMIN, ORG_PUBLIC, "capability", "Customs-Brokerage", true);
    await setListing(SUP_ADMIN, ORG_PUBLIC, "region", "us-ca", true);
    let p = await companyProfile(SUP_ADMIN, ORG_PUBLIC);
    expect(p?.capabilities).toEqual(["cold-chain", "customs-brokerage"]);
    expect(p?.regions).toEqual(["SG", "US-CA"]);
    await setListing(SUP_ADMIN, ORG_PUBLIC, "capability", "cold-chain", false);
    p = await companyProfile(SUP_ADMIN, ORG_PUBLIC);
    expect(p?.capabilities).toEqual(["customs-brokerage"]);
  });

  it("refuses a member at the accessor and again at the database", async () => {
    await expect(setListing(SUP_MEMBER, ORG_PUBLIC, "capability", "welding", true)).rejects.toThrow(
      ProfileError,
    );
    /*
     * This second half used to assert that the raw INSERT succeeded, recording that the only gate
     * was the application check above. 0017 added `app.is_org_admin()` to the policy, so a member
     * who goes around the accessor is now refused too. Both layers are asserted because either one
     * alone is a single point of failure, and the app-level one is the easier to bypass.
     */
    await expect(
      withTenant(SUP_MEMBER, ORG_PUBLIC, (q) =>
        q.query("INSERT INTO organization_capabilities VALUES ($1, 'direct-write')", [ORG_PUBLIC]),
      ),
    ).rejects.toThrow(/row-level security/);
    const { rows } = await admin.query(
      "SELECT 1 FROM organization_capabilities WHERE tag = 'direct-write'",
    );
    expect(rows.length).toBe(0);
  });

  it("cannot tag another organization", async () => {
    await expect(
      withTenant(SUP_ADMIN, ORG_PUBLIC, (q) =>
        q.query("INSERT INTO organization_capabilities VALUES ($1, 'x')", [ORG_PRIVATE]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("rejects a malformed tag or region with a message", async () => {
    await expect(
      setListing(SUP_ADMIN, ORG_PUBLIC, "capability", "Cold chain!", true),
    ).rejects.toThrow(ProfileError);
    await expect(setListing(SUP_ADMIN, ORG_PUBLIC, "region", "Malaysia", true)).rejects.toThrow(
      ProfileError,
    );
  });
});

withDb("inviting from the directory", () => {
  it("offers only the caller's own draft or open requests", async () => {
    await admin.query(`
      INSERT INTO requests (id, org_id, type, status, title, description) VALUES
        ('bbbbbbbb-0000-0000-0000-000000000001','${ORG_BUYER}','RFQ','open','Mine open','Open, and mine.'),
        ('bbbbbbbb-0000-0000-0000-000000000002','${ORG_BUYER}','RFQ','closed','Mine closed','Closed, and mine.'),
        ('bbbbbbbb-0000-0000-0000-000000000003','${ORG_PUBLIC}','RFQ','open','Theirs','Open, and theirs.');`);
    expect((await invitableRequests(BUYER, ORG_BUYER)).map((r) => r.title)).toEqual(["Mine open"]);
  });
});
