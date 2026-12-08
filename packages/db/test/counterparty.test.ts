import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/index.js";
import { responsesFor, visibleRequests } from "../src/workspace.js";

/**
 * A buyer and a supplier with a tender between them and nothing else.
 *
 * This is the ordinary shape of procurement and it was broken. `organizations` was readable only
 * through `orgs_member_read` and `orgs_discoverable_read`, and `discoverable` defaults to false, so
 * a counterparty's row was invisible by default. Both list queries reached the name with an inner
 * join, and an inner join against an invisible row deletes the row that referenced it:
 *
 *   * `visibleRequests` returned nothing for an invited supplier — an empty inbox, no sign a tender
 *     had ever been sent;
 *   * `responsesFor` omitted the bid from the buyer's list entirely.
 *
 * Neither errored. Both sides would have concluded the other never acted. No existing test caught
 * it because the fixtures elsewhere make organizations discoverable or put both parties in one
 * organization, which is exactly the case that does not exercise the policy.
 *
 * Every organization here is non-discoverable on purpose. If a later fixture makes them findable
 * these tests stop testing anything, so that flag is asserted rather than assumed.
 */
const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping counterparty tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER_USER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER_USER = "22222222-2222-2222-2222-222222222222";
const STRANGER_USER = "33333333-3333-3333-3333-333333333333";
const BUYER_ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const STRANGER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";
const REQUEST = "bbbbbbbb-0000-0000-0000-000000000001";

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, requests, memberships, organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER_USER}','u_b'), ('${SUPPLIER_USER}','u_s'), ('${STRANGER_USER}','u_x');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${BUYER_ORG}','Northwind','o_b', false),
      ('${SUPPLIER_ORG}','Quiet Supplier','o_s', false),
      ('${STRANGER_ORG}','Unrelated Co','o_x', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${BUYER_ORG}','${BUYER_USER}','org:admin'),
      ('${SUPPLIER_ORG}','${SUPPLIER_USER}','org:admin'),
      ('${STRANGER_ORG}','${STRANGER_USER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${REQUEST}','${BUYER_ORG}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.');
    INSERT INTO request_invitations (request_id, org_id) VALUES ('${REQUEST}','${SUPPLIER_ORG}');
    INSERT INTO request_responses (request_id, org_id, body) VALUES
      ('${REQUEST}','${SUPPLIER_ORG}','Our quotation');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("a tender between two organizations that share nothing else", () => {
  it("has no discoverable organization in it, or it proves nothing", async () => {
    const { rows } = await admin.query(
      "SELECT count(*) AS n FROM organizations WHERE discoverable",
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it("reaches the invited supplier's inbox, named", async () => {
    const requests = await visibleRequests(SUPPLIER_USER, SUPPLIER_ORG);
    expect(requests).toHaveLength(1);
    expect(requests[0].id).toBe(REQUEST);
    // The name matters as much as the row: a tender from nobody is barely a tender.
    expect(requests[0].org_name).toBe("Northwind");
  });

  it("shows the buyer the bid, named", async () => {
    const responses = await responsesFor(BUYER_USER, BUYER_ORG, REQUEST);
    expect(responses).toHaveLength(1);
    expect(responses[0].body).toBe("Our quotation");
    expect(responses[0].org_name).toBe("Quiet Supplier");
  });

  it("tells neither party about an organization they have no tender with", async () => {
    // The widening is to a counterparty only. `discoverable` keeps meaning what it meant.
    const { rows } = await admin.query(
      "SELECT app.shares_a_request_with_active_org($1) AS shares",
      [STRANGER_ORG],
    );
    expect(rows[0].shares).toBe(false);
  });

  it("shows an unrelated organization neither the tender nor the bid", async () => {
    expect(await visibleRequests(STRANGER_USER, STRANGER_ORG)).toEqual([]);
    expect(await responsesFor(STRANGER_USER, STRANGER_ORG, REQUEST)).toEqual([]);
  });
});

/**
 * The second half of the fix, which matters if the policy is ever narrowed again.
 *
 * The queries are outer joins now, so an unreadable organization costs a name and not a row. This
 * is asserted by revoking the counterparty policy for the duration of one test rather than by
 * trusting the SQL to read correctly — the inner-join version passed review twice.
 */
withDb("an unreadable organization costs a name, not a row", () => {
  it("still lists the tender and the bid when the policy is taken away", async () => {
    await admin.query("DROP POLICY orgs_counterparty_read ON organizations");
    try {
      const requests = await visibleRequests(SUPPLIER_USER, SUPPLIER_ORG);
      expect(requests).toHaveLength(1);
      expect(requests[0].org_name).toBeNull();

      const responses = await responsesFor(BUYER_USER, BUYER_ORG, REQUEST);
      expect(responses).toHaveLength(1);
      expect(responses[0].body).toBe("Our quotation");
      expect(responses[0].org_name).toBeNull();
    } finally {
      await admin.query(`CREATE POLICY orgs_counterparty_read ON organizations FOR SELECT
        USING (app.shares_a_request_with_active_org(id))`);
    }
  });
});
