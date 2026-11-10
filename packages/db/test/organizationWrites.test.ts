import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTenant } from "../src/index.js";
import { type ProfileEdit, ProfileError, updateCompanyProfile } from "../src/workspace.js";

/**
 * What an organization may write about itself.
 *
 * Two mechanisms are under test and they fail differently, which is the point of separating them.
 * A column outside the UPDATE grant raises `permission denied` (SQLSTATE 42501) and no policy can
 * re-open it. A row outside the policy raises nothing at all and reports zero rows affected. Both
 * are refusals; only one is visible to a caller that ignores the row count, so each is asserted in
 * the shape it actually takes rather than through a generic "it did not work".
 *
 * Seeding and every assertion about stored state go through the privileged pool. Reading back
 * through the application pool is subject to RLS, so "it was not written" would pass whether or not
 * it had been.
 */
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
    "\n  skipping organization write tests: no database at localhost:5433." +
      "\n  start it with:  pnpm --filter @sealedrfq/db db:up && pnpm --filter @sealedrfq/db db:migrate\n",
  );
}
const withDb = reachable ? describe : describe.skip;

const OWNER_ADMIN = "11111111-1111-1111-1111-111111111111";
const OWNER_MEMBER = "22222222-2222-2222-2222-222222222222";
const OUTSIDER_ADMIN = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const OTHER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";

/** The stored value of one column, read with privilege so RLS cannot make an absence look like one. */
async function stored(column: string, org = ORG): Promise<unknown> {
  const { rows } = await admin.query(`SELECT ${column} AS v FROM organizations WHERE id = $1`, [
    org,
  ]);
  return rows[0].v;
}

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE organization_capabilities, organization_regions, memberships, organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${OWNER_ADMIN}','u_oa'), ('${OWNER_MEMBER}','u_om'), ('${OUTSIDER_ADMIN}','u_xa');
    INSERT INTO organizations (id, name, clerk_org_id, country, summary, verification_status)
    VALUES ('${ORG}','Northwind','o_nw','MY','Original summary','self_declared'),
           ('${OTHER_ORG}','Someone Else','o_se','SG',null,'self_declared');
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG}','${OWNER_ADMIN}','org:admin'),
      ('${ORG}','${OWNER_MEMBER}','org:member'),
      ('${OTHER_ORG}','${OUTSIDER_ADMIN}','org:admin');
    INSERT INTO organization_regions VALUES ('${ORG}','MY');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("the profile columns an administrator may edit", () => {
  it("writes the directory-facing fields", async () => {
    await withTenant(OWNER_ADMIN, ORG, (q) =>
      q.query(
        `UPDATE organizations SET summary = $1, website = $2, contact_email = $3,
           contact_visibility = 'public', discoverable = true, country = 'SG',
           can_buy = false, can_supply = true WHERE id = $4`,
        ["We move cold goods", "https://northwind.example", "hello@northwind.example", ORG],
      ),
    );
    expect(await stored("summary")).toBe("We move cold goods");
    expect(await stored("website")).toBe("https://northwind.example");
    expect(await stored("contact_visibility")).toBe("public");
    expect(await stored("discoverable")).toBe(true);
    expect(await stored("country")).toBe("SG");
  });

  /**
   * The legal profile is writable and unreadable through the same role. An organization submits its
   * own KYB details and cannot read them back except through a definer reader that consults
   * `legal_profile_visibility`, so this asymmetry is the intended shape and not an oversight.
   */
  it("submits legal details it cannot then read back", async () => {
    await withTenant(OWNER_ADMIN, ORG, (q) =>
      q.query(
        `UPDATE organizations SET legal_name = $1, jurisdiction = 'MY',
           encrypted_company_number = $2 WHERE id = $3`,
        ["Northwind Sdn Bhd", "CIPHERTEXT", ORG],
      ),
    );
    expect(await stored("legal_name")).toBe("Northwind Sdn Bhd");
    await expect(
      withTenant(OWNER_ADMIN, ORG, (q) => q.query("SELECT legal_name FROM organizations")),
    ).rejects.toThrow(/permission denied/);
  });
});

/**
 * The columns withheld from the grant. `GRANT UPDATE (...)` is checked before any policy, so these
 * are refused for an administrator of the very organization being edited — there is no role inside
 * the application that can reach them.
 */
withDb("the columns no application session may write", () => {
  it("refuses to let an organization award itself a verification status", async () => {
    // The directory renders issuer_verified as "company verified", which a buyer uses to decide who
    // may bid. Self-assertion here would make that badge meaningless.
    await expect(
      withTenant(OWNER_ADMIN, ORG, (q) =>
        q.query("UPDATE organizations SET verification_status = 'issuer_verified' WHERE id = $1", [
          ORG,
        ]),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await stored("verification_status")).toBe("self_declared");
  });

  it("refuses to rename an organization, which Clerk owns", async () => {
    await expect(
      withTenant(OWNER_ADMIN, ORG, (q) =>
        q.query("UPDATE organizations SET name = 'Renamed' WHERE id = $1", [ORG]),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await stored("name")).toBe("Northwind");
  });

  it("refuses to repoint the Clerk join, which would hand the tenant to another organization", async () => {
    await expect(
      withTenant(OWNER_ADMIN, ORG, (q) =>
        q.query("UPDATE organizations SET clerk_org_id = 'o_se' WHERE id = $1", [ORG]),
      ),
    ).rejects.toThrow(/permission denied/);
    expect(await stored("clerk_org_id")).toBe("o_nw");
  });

  /**
   * A column added after this migration is unwritable until someone grants it deliberately, the
   * same fail-closed default 0008 established for reads. This asserts the property rather than a
   * list of names, so it keeps holding as columns are added.
   */
  it("grants UPDATE on named columns only, never table-wide", async () => {
    const { rows } = await admin.query(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE table_name = 'organizations' AND grantee = 'sealedrfq_app'
          AND privilege_type = 'UPDATE'`,
    );
    const granted = rows.map((r) => r.column_name);
    expect(granted).not.toContain("verification_status");
    expect(granted).not.toContain("name");
    expect(granted).not.toContain("clerk_org_id");
    expect(granted).not.toContain("id");
    expect(granted).not.toContain("created_at");
    expect(granted).toContain("summary");
  });
});

/**
 * The policy half. These refusals are silent: the statement succeeds and reports zero rows, because
 * a row the policy excludes is a row that does not exist as far as the caller is concerned.
 */
withDb("who the policy lets edit a profile", () => {
  it("reports zero rows when a member edits, rather than refusing loudly", async () => {
    const n = await withTenant(OWNER_MEMBER, ORG, (q) =>
      q
        .query("UPDATE organizations SET summary = 'Member wrote this' WHERE id = $1", [ORG])
        .then((r) => r.rowCount),
    );
    expect(n).toBe(0);
    expect(await stored("summary")).toBe("Original summary");
  });

  it("stops an administrator of one organization editing another", async () => {
    const n = await withTenant(OUTSIDER_ADMIN, OTHER_ORG, (q) =>
      q
        .query("UPDATE organizations SET summary = 'Outsider wrote this' WHERE id = $1", [ORG])
        .then((r) => r.rowCount),
    );
    expect(n).toBe(0);
    expect(await stored("summary")).toBe("Original summary");
  });

  it("stops an administrator editing an organization it names but does not act for", async () => {
    // Naming an organization in the session is a claim, not a grant: app.active_org() returns NULL
    // unless the projection confirms the membership, and NULL matches no row.
    const n = await withTenant(OWNER_ADMIN, OTHER_ORG, (q) =>
      q
        .query("UPDATE organizations SET summary = 'Wrong tenant' WHERE id = $1", [OTHER_ORG])
        .then((r) => r.rowCount),
    );
    expect(n).toBe(0);
    expect(await stored("summary", OTHER_ORG)).toBeNull();
  });
});

/**
 * Tags and regions describe what an organization claims it can supply, which is the same kind of
 * act as editing the rest of the profile. 0014 wrote their policies before app.is_org_admin()
 * existed, so until now the only gate was in the application and a member could write directly.
 */
withDb("capability tags and service regions", () => {
  it("lets an administrator add and remove them", async () => {
    await withTenant(OWNER_ADMIN, ORG, (q) =>
      q.query("INSERT INTO organization_capabilities VALUES ($1,'cold-chain')", [ORG]),
    );
    const n = await withTenant(OWNER_ADMIN, ORG, (q) =>
      q.query("DELETE FROM organization_regions WHERE region = 'MY'").then((r) => r.rowCount),
    );
    expect(n).toBe(1);
    const { rows } = await admin.query(
      "SELECT tag FROM organization_capabilities WHERE organization_id = $1",
      [ORG],
    );
    expect(rows.map((r) => r.tag)).toEqual(["cold-chain"]);
  });

  it("refuses a member writing a tag directly, not only through the accessor", async () => {
    await expect(
      withTenant(OWNER_MEMBER, ORG, (q) =>
        q.query("INSERT INTO organization_capabilities VALUES ($1,'cold-chain')", [ORG]),
      ),
    ).rejects.toThrow(/row-level security/);
    const { rowCount } = await admin.query(
      "SELECT 1 FROM organization_capabilities WHERE organization_id = $1",
      [ORG],
    );
    expect(rowCount).toBe(0);
  });

  it("refuses a member deleting a region", async () => {
    const n = await withTenant(OWNER_MEMBER, ORG, (q) =>
      q.query("DELETE FROM organization_regions WHERE region = 'MY'").then((r) => r.rowCount),
    );
    expect(n).toBe(0);
    const { rowCount } = await admin.query(
      "SELECT 1 FROM organization_regions WHERE organization_id = $1",
      [ORG],
    );
    expect(rowCount).toBe(1);
  });
});

const EDIT: ProfileEdit = {
  summary: "We move cold goods",
  website: "https://northwind.example",
  contact_email: "hello@northwind.example",
  contact_visibility: "public",
  discoverable: true,
  country: "SG",
  can_buy: false,
  can_supply: true,
};

withDb("updateCompanyProfile", () => {
  it("stores the edit an administrator makes", async () => {
    await updateCompanyProfile(OWNER_ADMIN, ORG, EDIT);
    expect(await stored("summary")).toBe("We move cold goods");
    expect(await stored("website")).toBe("https://northwind.example");
    expect(await stored("contact_email")).toBe("hello@northwind.example");
    expect(await stored("contact_visibility")).toBe("public");
    expect(await stored("discoverable")).toBe(true);
    expect(await stored("can_buy")).toBe(false);
  });

  it("stores an empty optional field as null, so one absence does not read two ways", async () => {
    await updateCompanyProfile(OWNER_ADMIN, ORG, {
      ...EDIT,
      summary: "   ",
      website: "",
      contact_email: "",
    });
    expect(await stored("summary")).toBeNull();
    expect(await stored("website")).toBeNull();
    expect(await stored("contact_email")).toBeNull();
  });

  it("refuses a member with a message rather than a silent no-op", async () => {
    // The policy would report zero rows and the caller would show a success. The accessor's own
    // check is what turns that into something a person can read.
    await expect(updateCompanyProfile(OWNER_MEMBER, ORG, EDIT)).rejects.toThrow(ProfileError);
    expect(await stored("summary")).toBe("Original summary");
  });

  it("rejects a website that is not https, which the directory would render as a link", async () => {
    for (const website of ["http://insecure.example", "javascript:alert(1)", "https://a b"]) {
      await expect(updateCompanyProfile(OWNER_ADMIN, ORG, { ...EDIT, website })).rejects.toThrow(
        ProfileError,
      );
    }
    expect(await stored("website")).toBeNull();
  });

  it("rejects a malformed contact address and an over-long summary", async () => {
    await expect(
      updateCompanyProfile(OWNER_ADMIN, ORG, { ...EDIT, contact_email: "not-an-address" }),
    ).rejects.toThrow(ProfileError);
    await expect(
      updateCompanyProfile(OWNER_ADMIN, ORG, { ...EDIT, summary: "x".repeat(2001) }),
    ).rejects.toThrow(ProfileError);
    expect(await stored("summary")).toBe("Original summary");
  });

  it("rejects a country that is not a two-letter code", async () => {
    await expect(
      updateCompanyProfile(OWNER_ADMIN, ORG, { ...EDIT, country: "Malaysia" }),
    ).rejects.toThrow(ProfileError);
    expect(await stored("country")).toBe("MY");
  });

  it("cannot edit an organization the caller does not act for", async () => {
    await expect(updateCompanyProfile(OUTSIDER_ADMIN, ORG, EDIT)).rejects.toThrow(ProfileError);
    expect(await stored("summary")).toBe("Original summary");
  });
});
