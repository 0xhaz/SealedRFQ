import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * A supplier puts its own company on an open tender.
 *
 * This is the hinge of the supplier half. `request_invitations` has always meant "this organisation
 * is a participant on this tender" and `app.invited_to_request` has always been a test for a row in
 * it, so every gate built on that function — the clarification register, acknowledgements, the
 * addendum notification scope — works for anyone holding a row. One policy stood in the way:
 * `invitations_buyer_write` (0004) admits a row only when `app.owns_request(request_id)`, so the
 * buyer was the only party that could ever create one. 0029 adds the supplier's own policy beside
 * it.
 *
 * THREE FIXTURES, AND THE DIFFERENCE BETWEEN THEM IS THE RULE, the shape `test/publicPack.test.ts`
 * uses for the same gate read from the other side:
 *
 *   OPEN   `invite_only = false` with a published version — the only tender anything here may join.
 *   SHUT   `invite_only = true`  with a published version — the buyer chooses; nobody turns up.
 *   DRAFT  `invite_only = false` with no version at all   — a buyer's working draft.
 *
 * Seeding and every negative assertion about a row go through the privileged pool, for the reason
 * `packs.test.ts`, `packAccess.test.ts` and `publicPack.test.ts` all give: asserting "it was not
 * written" through the application pool passes whether or not the row exists, because row-level
 * security hides it either way — a test that cannot fail. So every refusal here asserts the
 * rejection *and* that the table is still empty, read with privilege.
 *
 * Every organisation is non-discoverable, as in `test/counterparty.test.ts`, so no case passes on a
 * fixture that was never visible to begin with.
 *
 * TWO TESTS GO ROUND THE ACCESSOR AND WRITE RAW SQL UNDER `withTenant`, and that is deliberate
 * rather than lazy. `registerInterest(userId, orgId, requestId)` takes one organisation and uses it
 * both as the acting tenant and as the row's `org_id`, so no caller of it can ever name a different
 * organisation or a different `source`. The policy terms that refuse those two forgeries are
 * therefore unreachable through the accessor, and a term no test can reach is a term that can be
 * deleted without anything going red. The raw statements reach them.
 */

const { registerInterest, ParticipationError } = await import("../src/participation.js");
const { askClarification } = await import("../src/packClarifications.js");
const { invite } = await import("../src/requests.js");
const { pool, withTenant } = await import("../src/index.js");

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping participation tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
/** A second supplier, so "another organisation's name" is a name that really exists. */
const OTHER = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const OTHER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";
const OPEN = "bbbbbbbb-0000-0000-0000-000000000001";
const SHUT = "bbbbbbbb-0000-0000-0000-000000000002";
const DRAFT = "bbbbbbbb-0000-0000-0000-000000000003";

const ROOT = `0x${"11".repeat(32)}`;
const RUBRIC = `0x${"22".repeat(32)}`;

/** Every participation row, read with privilege, so a refusal can be shown to have written nothing. */
const participants = async (requestId?: string) => {
  const { rows } = await admin.query(
    `SELECT request_id, org_id, source FROM request_invitations
      ${requestId ? "WHERE request_id = $1" : ""}
      ORDER BY org_id`,
    requestId ? [requestId] : [],
  );
  return rows as { request_id: string; org_id: string; source: string }[];
};

const sourceOf = async (requestId: string, orgId: string) => {
  const { rows } = await admin.query(
    "SELECT source FROM request_invitations WHERE request_id = $1 AND org_id = $2",
    [requestId, orgId],
  );
  return rows[0]?.source as string | undefined;
};

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE clarifications, pack_acknowledgements, pack_downloads, pack_versions, addenda,
             pack_documents, request_responses, request_invitations, requests, memberships,
             organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${SUPPLIER}','u_supplier'), ('${OTHER}','u_other');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${ORG}','Northwind','o_buyer', false),
      ('${SUPPLIER_ORG}','Quiet Supplier','o_supplier', false),
      ('${OTHER_ORG}','Rival Haulage','o_other', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG}','${BUYER}','org:admin'),
      ('${SUPPLIER_ORG}','${SUPPLIER}','org:admin'),
      ('${OTHER_ORG}','${OTHER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title, description, invite_only) VALUES
      ('${OPEN}','${ORG}','RFQ','open','Cold chain haulage',
       'Refrigerated haulage, Rotterdam to Lyon, weekly.', false),
      ('${SHUT}','${ORG}','RFQ','open','Warehouse racking',
       'Racking for a 6,000 pallet bay. By invitation.', true),
      ('${DRAFT}','${ORG}','RFQ','draft','Forklift fleet',
       'Twelve electric counterbalance trucks, not yet out to market.', false);
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash) VALUES
      ('${OPEN}','${ORG}',1,'${ROOT}', now() + interval '30 days','${RUBRIC}'),
      ('${SHUT}','${ORG}',1,'${ROOT}', now() + interval '30 days','${RUBRIC}');
  `);
});

/**
 * The fixtures really are what the file claims, asserted after every test rather than assumed.
 *
 * The three refusals below are all the same shape — "the policy said no" — and every one of them
 * would also pass if the fixture were wrong in the direction that makes the gate shut: a tender
 * with no `pack_versions` row refuses for the DRAFT test's reason even when it is the OPEN tender,
 * and then the first test is the only thing standing between a dead gate and a green suite.
 */
afterEach(async () => {
  if (!reachable) return;
  const { rows } = await admin.query<{ id: string; public: boolean }>(
    "SELECT id, app.pack_is_public(id) AS public FROM requests ORDER BY id",
  );
  expect(rows).toEqual([
    { id: OPEN, public: true },
    { id: SHUT, public: false },
    { id: DRAFT, public: false },
  ]);
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("registering on an open tender", () => {
  it("registers a supplier on an open published tender", async () => {
    expect(await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN)).toEqual({ registered: true });
    expect(await participants()).toEqual([
      { request_id: OPEN, org_id: SUPPLIER_ORG, source: "self" },
    ]);
  });

  /**
   * A second click is not an error.
   *
   * The refusal a caller has to interpret is the one that gets shown to a supplier as a red box
   * after a double-tap on a slow connection, for a tender they are in fact registered on. So the
   * second call reports what is true — nothing changed — and the row it would have written is the
   * row that is already there.
   */
  it("is idempotent, because a second click is not an error", async () => {
    await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
    expect(await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN)).toEqual({ registered: false });
    expect(await participants()).toHaveLength(1);
  });

  it("registers a second supplier on the same tender", async () => {
    await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
    expect(await registerInterest(OTHER, OTHER_ORG, OPEN)).toEqual({ registered: true });
    expect(await participants()).toEqual([
      { request_id: OPEN, org_id: SUPPLIER_ORG, source: "self" },
      { request_id: OPEN, org_id: OTHER_ORG, source: "self" },
    ]);
  });
});

withDb("what registration refuses", () => {
  it("refuses an invite-only tender", async () => {
    await expect(registerInterest(SUPPLIER, SUPPLIER_ORG, SHUT)).rejects.toThrow(
      ParticipationError,
    );
    expect(await participants()).toEqual([]);
  });

  it("refuses a tender whose pack is not published", async () => {
    await expect(registerInterest(SUPPLIER, SUPPLIER_ORG, DRAFT)).rejects.toThrow(
      ParticipationError,
    );
    expect(await participants()).toEqual([]);
  });

  /**
   * The buying organisation is not a participant on its own tender.
   *
   * This refusal is the application's, and 0029 says so in as many words: `invitations_buyer_write`
   * admits *any* row on a request the session owns, permissive policies OR together, and that
   * policy is explicitly out of this task's scope. So the `NOT app.owns_request(request_id)` term
   * in `invitations_supplier_registers` keeps the new policy from admitting the buyer on its own
   * account, and the guard in `registerInterest` is what actually refuses. Both are mutated in the
   * report; neither alone makes this test fail.
   */
  it("refuses the buying organisation on its own tender", async () => {
    await expect(registerInterest(BUYER, ORG, OPEN)).rejects.toThrow(ParticipationError);
    expect(await participants()).toEqual([]);
  });

  /**
   * `org_id = app.active_org()`, reached with raw SQL because the accessor cannot express it.
   *
   * Without this term a member of any registered organisation could put a competitor's name on a
   * tender it never chose to bid for — and the competitor would then be in the buyer's notification
   * scope, holding an acknowledgement obligation it never took on.
   */
  it("refuses a row filed under another organisation's name", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          "INSERT INTO request_invitations (request_id, org_id, source) VALUES ($1, $2, 'self')",
          [OPEN, OTHER_ORG],
        ),
      ),
    ).rejects.toThrow();
    expect(await participants()).toEqual([]);
  });

  /**
   * `source = 'self'`, also raw, and for the same reason.
   *
   * The column is the buyer's record of the difference between "I chose you" and "you turned up".
   * A supplier that could write `'buyer'` into its own row could claim to have been invited to a
   * tender it walked in on, which is a claim about the buyer's conduct and not about the supplier's.
   */
  it("refuses a supplier that claims the buyer chose it", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          "INSERT INTO request_invitations (request_id, org_id, source) VALUES ($1, $2, 'buyer')",
          [OPEN, SUPPLIER_ORG],
        ),
      ),
    ).rejects.toThrow();
    expect(await participants()).toEqual([]);
  });

  /**
   * The column's domain, which needs the privileged pool to be visible at all.
   *
   * `source = 'self'` in the policy already refuses every value but one, so a third value is
   * refused through the application role whether or not 0029's CHECK exists — which would make a
   * test of it through `withTenant` pass with the constraint deleted. The privileged pool is the
   * only session that can show the CHECK doing anything, and what it shows is worth having: a typo
   * in some future writer's `source` would otherwise be a self-registration that silently cannot be
   * written, instead of a constraint violation that names the column.
   */
  it("refuses a source that is neither of the two", async () => {
    await expect(
      admin.query(
        "INSERT INTO request_invitations (request_id, org_id, source) VALUES ($1, $2, 'slef')",
        [OPEN, SUPPLIER_ORG],
      ),
    ).rejects.toThrow(/request_invitations_source_known/);
    expect(await participants()).toEqual([]);
  });

  /** The same forgery by omission: the column's default is `'buyer'`, so a silent INSERT fails closed. */
  it("refuses an insert that does not say where it came from", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query("INSERT INTO request_invitations (request_id, org_id) VALUES ($1, $2)", [
          OPEN,
          SUPPLIER_ORG,
        ]),
      ),
    ).rejects.toThrow();
    expect(await participants()).toEqual([]);
  });

  it("refuses an id that is not a request id", async () => {
    await expect(registerInterest(SUPPLIER, SUPPLIER_ORG, "not-a-uuid")).rejects.toThrow(
      ParticipationError,
    );
    expect(await participants()).toEqual([]);
  });

  it("refuses a well-formed id no tender has", async () => {
    await expect(
      registerInterest(SUPPLIER, SUPPLIER_ORG, "bbbbbbbb-0000-0000-0000-00000000dead"),
    ).rejects.toThrow(ParticipationError);
    expect(await participants()).toEqual([]);
  });
});

withDb("what registration unlocks", () => {
  /**
   * The point of the whole task, asserted on both sides of the one call.
   *
   * `clarificationsFor` is not the probe for this, although the brief suggested it: 0026's
   * `clarifications_public_pack` already admits a *disclosed* entry on a public pack to a session
   * with no invitation at all, so a register that reads as non-empty before registration proves
   * nothing about registration. `askClarification` is a genuine gate —
   * `clarifications_asker_write` is `asked_by_org = app.active_org() AND
   * app.invited_to_request(request_id)` — so it is refused before and admitted after, and nothing
   * in 0029 touches that policy.
   */
  it("makes the supplier invited, which is what unlocks everything else", async () => {
    const ask = () =>
      askClarification(SUPPLIER, SUPPLIER_ORG, {
        requestId: OPEN,
        question: "Is the 4am collection window negotiable?",
      });
    await expect(ask()).rejects.toThrow();

    await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);

    expect(await invitedToRequest(OPEN)).toBe(true);
    const { id } = await ask();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("records that the supplier arrived rather than being chosen", async () => {
    await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
    expect(await sourceOf(OPEN, SUPPLIER_ORG)).toBe("self");
  });

  /** The other half of the record, so the column means something by contrast. */
  it("records that the buyer chose the ones it invited", async () => {
    await invite(BUYER, ORG, SHUT, OTHER_ORG);
    expect(await sourceOf(SHUT, OTHER_ORG)).toBe("buyer");
  });

  /**
   * A buyer's invitation is not rewritten by the supplier turning up as well.
   *
   * `ON CONFLICT DO NOTHING` keeps the earlier provenance, which is the right way round: the buyer
   * did choose them, and a later self-registration is a duplicate rather than a correction.
   */
  it("leaves a buyer's invitation alone when the supplier registers too", async () => {
    await invite(BUYER, ORG, OPEN, SUPPLIER_ORG);
    expect(await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN)).toEqual({ registered: false });
    expect(await sourceOf(OPEN, SUPPLIER_ORG)).toBe("buyer");
  });
});

/** `app.invited_to_request` as the supplier's own session sees it: the function every gate calls. */
async function invitedToRequest(requestId: string): Promise<boolean> {
  return withTenant(SUPPLIER, SUPPLIER_ORG, async (q) => {
    const { rows } = await q.query<{ invited: boolean }>(
      "SELECT app.invited_to_request($1) AS invited",
      [requestId],
    );
    return rows[0]?.invited === true;
  });
}
