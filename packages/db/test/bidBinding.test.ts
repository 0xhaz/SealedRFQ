import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { BidBindingError, bindingsForOpening, recordBidBinding } from "../src/bidBinding.js";
import { assertNotPrivileged, pool, withTenant } from "../src/index.js";

/**
 * What a bid answered, and who may read it back when.
 *
 * AGAINST A REAL POSTGRES, because every rule this file tests lives in the database: two policies
 * on `bid_bindings`, three CHECKs, a primary key, a set of column grants, and a `SECURITY DEFINER`
 * function holding a time condition. A mock passes with all of them deleted — which is exactly how
 * the defect `orgWallet.test.ts` was written for stayed invisible.
 *
 * THE PIVOTAL RULE IS THE TIME CONDITION, so it is worth saying plainly what it protects. The buyer
 * gets every binding on their own tender, but only once the latest pack deadline has passed. Before
 * then, "three of my five bidders are still priced against version 1" is live bid intelligence
 * about identified rivals, held by the one party who can still issue an addendum. The obvious way
 * to express that is an RLS policy joining `pack_versions.deadline_at`, and that is the shape that
 * has produced this schema's visibility defects; 0038 puts it in one function instead, and no
 * policy on the table mentions the buyer at all. `the buyer, while bidding is still open` below is
 * the test that goes red when the condition is removed.
 *
 * NON-VACUITY, THE DISCIPLINE `tenancy.test.ts` AND `orgWallet.test.ts` BOTH KEEP. Most refusals
 * here are an empty list, and an empty list is also what an empty table gives. So every negative is
 * paired with a privileged read showing the rows ARE there, `afterEach` asserts the seed is still
 * what each test reasoned about, and the first test asserts the connection cannot bypass row-level
 * security — without which every assertion below passes for the wrong reason.
 */

const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test";
const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping bid binding tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

/** The buying organisation that owns the tenders below. */
const BUYER = "11111111-1111-4111-8111-111111111111";
/** A buyer at another company. Owns nothing here, and must read nothing here. */
const STRANGER = "22222222-2222-4222-8222-222222222222";
const SUP_A_USER = "33333333-3333-4333-8333-333333333333";
const SUP_B_USER = "44444444-4444-4444-8444-444444444444";

const ORG_BUYER = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_STRANGER = "aaaaaaaa-0000-4000-8000-000000000002";
const ORG_A = "aaaaaaaa-0000-4000-8000-000000000003";
const ORG_B = "aaaaaaaa-0000-4000-8000-000000000004";

/** Bidding closed yesterday. Two versions, so `max(deadline_at)` has something to choose. */
const CLOSED = "bbbbbbbb-0000-4000-8000-000000000001";
/** Bidding closes next week. The tender the time condition is about. */
const OPEN = "bbbbbbbb-0000-4000-8000-000000000002";
/** Published to nobody: no `pack_versions` row at all, so there is no deadline to have passed. */
const UNPUBLISHED = "bbbbbbbb-0000-4000-8000-000000000003";
/**
 * THE TENDER THAT STRADDLES `now()`: version 1 closed two days ago, version 2 closes next week.
 *
 * This is the only fixture that tells `max(deadline_at)` from `min(deadline_at)`, and it is the
 * case 0038's header reasons about — an extension by addendum, which is the ordinary procurement
 * act that produces exactly this shape. Without it the aggregate could be swapped for `min` and
 * every test stayed green, which is the one surviving mutant review found.
 */
const EXTENDED = "bbbbbbbb-0000-4000-8000-000000000004";
/** The instruments that minted the second versions; 0023 requires one above ordinal 1. */
const AMENDMENT = "dddddddd-0000-4000-8000-000000000001";
const EXTENSION = "dddddddd-0000-4000-8000-000000000002";

/** Obviously fake hashes; nothing here is a key. Lower-case, as 0038's CHECKs require. */
const H = (label: string) => `0x${label.repeat(64).slice(0, 64)}` as `0x${string}`;
const V1_ROOT = H("1");
const V2_ROOT = H("2");
const OPEN_ROOT = H("3");
const TERMS = H("7");
/**
 * A root with hex LETTERS in it, for every assertion about spelling.
 *
 * `0x1111…` upper-cases to itself, so a case test written with one of the roots above would assert
 * nothing while looking like it did — and spelling is the whole difference `describeBinding` sees,
 * because it compares strings.
 */
const MIXED_ROOT = `0x${"ab12".repeat(16)}` as `0x${string}`;

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE bid_bindings, pack_versions, pack_documents, addenda, request_responses,
             request_invitations, documents, requests, memberships, organizations, users
             RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${STRANGER}','u_stranger'),
      ('${SUP_A_USER}','u_sup_a'), ('${SUP_B_USER}','u_sup_b');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_STRANGER}','Eastwind','org_stranger'),
      ('${ORG_A}','Supplier A','org_a'), ('${ORG_B}','Supplier B','org_b');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_STRANGER}','${STRANGER}'),
      ('${ORG_A}','${SUP_A_USER}'), ('${ORG_B}','${SUP_B_USER}');
    INSERT INTO requests (id, org_id, type, status, title, description, invite_only) VALUES
      ('${CLOSED}','${ORG_BUYER}','RFQ','open','Closed tender','Bidding on this one is over.', false),
      ('${OPEN}','${ORG_BUYER}','RFQ','open','Open tender','Bidding on this one is still open.', false),
      ('${UNPUBLISHED}','${ORG_BUYER}','RFQ','draft','Unpublished tender','No pack published yet.', true),
      ('${EXTENDED}','${ORG_BUYER}','RFQ','open','Extended tender','Version 1 has closed; version 2 has not.', false);
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${CLOSED}','${ORG_A}'), ('${CLOSED}','${ORG_B}'),
      ('${OPEN}','${ORG_A}'), ('${OPEN}','${ORG_B}'),
      ('${EXTENDED}','${ORG_A}');
    -- Two versions on the closed tender, the later one closing later: the pack's deadlines are
    -- strictly increasing, which is what checkDeadlineMove enforces and what makes
    -- max(deadline_at) and "the newest version's deadline" the same value today. The addendum is
    -- here because 0023 requires one for any ordinal above 1 — a version above the first exists
    -- only because an instrument minted it — not because this file has anything to say about it.
    INSERT INTO addenda (id, request_id, org_id, number, summary, issued_by) VALUES
      ('${AMENDMENT}','${CLOSED}','${ORG_BUYER}',1,'Deadline extended by two days.','${BUYER}'),
      ('${EXTENSION}','${EXTENDED}','${ORG_BUYER}',1,'Deadline extended past today.','${BUYER}');
    INSERT INTO pack_versions (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${CLOSED}','${ORG_BUYER}',1,'${V1_ROOT}', now() - interval '3 days', '${H("a")}', NULL),
      ('${CLOSED}','${ORG_BUYER}',2,'${V2_ROOT}', now() - interval '1 day',  '${H("a")}', '${AMENDMENT}'),
      ('${OPEN}','${ORG_BUYER}',1,'${OPEN_ROOT}', now() + interval '7 days', '${H("b")}', NULL),
      -- STRADDLING now(): one deadline behind it, one ahead. See EXTENDED.
      ('${EXTENDED}','${ORG_BUYER}',1,'${V1_ROOT}', now() - interval '2 days', '${H("c")}', NULL),
      ('${EXTENDED}','${ORG_BUYER}',2,'${V2_ROOT}', now() + interval '5 days', '${H("c")}', '${EXTENSION}');
    -- Seeded privileged, because writing another organisation's binding is exactly what the
    -- application role is not allowed to do. Supplier A priced the superseded version of the closed
    -- pack and Supplier B the current one, so the buyer's read has something to tell apart.
    INSERT INTO bid_bindings (request_id, org_id, manifest_root, terms_hash, commit_tx, committed_at) VALUES
      ('${CLOSED}','${ORG_A}','${V1_ROOT}','${TERMS}','0xtx-a-closed', now() - interval '2 days'),
      ('${CLOSED}','${ORG_B}','${V2_ROOT}','${TERMS}','0xtx-b-closed', now() - interval '36 hours'),
      ('${OPEN}','${ORG_A}','${OPEN_ROOT}','${TERMS}','0xtx-a-open', now() - interval '1 hour'),
      ('${OPEN}','${ORG_B}','${OPEN_ROOT}','${TERMS}','0xtx-b-open', now() - interval '30 minutes'),
      ('${UNPUBLISHED}','${ORG_A}','${V1_ROOT}','${TERMS}','0xtx-a-unpub', now()),
      ('${EXTENDED}','${ORG_A}','${V1_ROOT}','${TERMS}','0xtx-a-extended', now() - interval '3 hours');
  `);
});

/**
 * The seed is still there, and still on the side of `now()` each test reasoned about.
 *
 * This is what stops the file passing vacuously. "The buyer sees nothing" is true of an empty
 * table, of a seed that stopped running, and of a sibling suite's TRUNCATE landing mid-file; only
 * this read tells those from the time condition actually holding. The deadlines are asserted
 * relative to `now()` rather than as instants, because a suite that took a long time to run must
 * not change which side of the line a fixture is on.
 */
afterEach(async () => {
  if (!reachable) return;
  const { rows } = await admin.query<{ request_id: string; org_id: string; manifest_root: string }>(
    `SELECT request_id, org_id, manifest_root FROM bid_bindings
      WHERE commit_tx LIKE '0xtx-%' ORDER BY request_id, org_id`,
  );
  expect(rows).toEqual([
    { request_id: CLOSED, org_id: ORG_A, manifest_root: V1_ROOT },
    { request_id: CLOSED, org_id: ORG_B, manifest_root: V2_ROOT },
    { request_id: OPEN, org_id: ORG_A, manifest_root: OPEN_ROOT },
    { request_id: OPEN, org_id: ORG_B, manifest_root: OPEN_ROOT },
    { request_id: UNPUBLISHED, org_id: ORG_A, manifest_root: V1_ROOT },
    { request_id: EXTENDED, org_id: ORG_A, manifest_root: V1_ROOT },
  ]);
  // BOTH ENDS of each pack, not only the latest: `EXTENDED` is a fixture only while its earliest
  // deadline is behind `now()` and its latest ahead of it, and a fixture that drifted to one side
  // would silently stop telling `max` from `min`.
  const deadlines = await admin.query<{
    request_id: string;
    earliest_passed: boolean | null;
    latest_passed: boolean | null;
  }>(
    `SELECT r.id AS request_id,
            (min(v.deadline_at) < now()) AS earliest_passed,
            (max(v.deadline_at) < now()) AS latest_passed
       FROM requests r LEFT JOIN pack_versions v ON v.request_id = r.id
      GROUP BY r.id ORDER BY r.id`,
  );
  expect(deadlines.rows).toEqual([
    { request_id: CLOSED, earliest_passed: true, latest_passed: true },
    { request_id: OPEN, earliest_passed: false, latest_passed: false },
    { request_id: UNPUBLISHED, earliest_passed: null, latest_passed: null },
    { request_id: EXTENDED, earliest_passed: true, latest_passed: false },
  ]);
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

withDb("the connection itself", () => {
  it("cannot bypass row-level security", async () => {
    // If this fails, every test below passes for the wrong reason.
    await expect(assertNotPrivileged()).resolves.toBeUndefined();
  });
});

withDb("a bidding company", () => {
  /** Whatever this session can see of the table, by its own policy and not through 0038's function. */
  const ownRows = (userId: string, orgId: string) =>
    withTenant(
      userId,
      orgId,
      async (q) =>
        (
          await q.query<{ request_id: string; org_id: string; manifest_root: string }>(
            "SELECT request_id, org_id, manifest_root FROM bid_bindings ORDER BY request_id, org_id",
          )
        ).rows,
    );

  it("reads its own binding and not another bidder's", async () => {
    expect(await ownRows(SUP_A_USER, ORG_A)).toEqual([
      { request_id: CLOSED, org_id: ORG_A, manifest_root: V1_ROOT },
      { request_id: OPEN, org_id: ORG_A, manifest_root: OPEN_ROOT },
      { request_id: UNPUBLISHED, org_id: ORG_A, manifest_root: V1_ROOT },
      { request_id: EXTENDED, org_id: ORG_A, manifest_root: V1_ROOT },
    ]);
    // Supplier B's rows exist — `afterEach` proves it — and Supplier A sees none of them, not even
    // that they are there. On a sealed tender the count of bindings is the count of bids.
    expect(await ownRows(SUP_B_USER, ORG_B)).toEqual([
      { request_id: CLOSED, org_id: ORG_B, manifest_root: V2_ROOT },
      { request_id: OPEN, org_id: ORG_B, manifest_root: OPEN_ROOT },
    ]);
  });

  it("cannot reach a rival's binding by naming it", async () => {
    // URL guessing, modelled the way `tenancy.test.ts` models it: ask for the row by key rather
    // than listing, so a policy that filters a list but not a lookup would show up.
    const rows = await withTenant(
      SUP_A_USER,
      ORG_A,
      async (q) =>
        (
          await q.query(
            "SELECT manifest_root FROM bid_bindings WHERE request_id = $1 AND org_id = $2",
            [CLOSED, ORG_B],
          )
        ).rows,
    );
    expect(rows).toEqual([]);
  });

  it("records what its bid answered, and what it recorded is what comes back", async () => {
    await recordBidBinding(SUP_B_USER, ORG_B, {
      requestId: UNPUBLISHED,
      manifestRoot: V2_ROOT as `0x${string}`,
      termsHash: TERMS as `0x${string}`,
      commitTx: "0xcommitted",
    });
    const { rows } = await admin.query(
      "SELECT manifest_root, terms_hash, commit_tx FROM bid_bindings WHERE request_id = $1 AND org_id = $2",
      [UNPUBLISHED, ORG_B],
    );
    expect(rows).toEqual([{ manifest_root: V2_ROOT, terms_hash: TERMS, commit_tx: "0xcommitted" }]);
  });

  it("has its hashes stored in one spelling, so a comparison is a comparison", async () => {
    // Checksum or upper-case spelling is a transport detail and the same hash; 0038 stores one
    // spelling so `describeBinding` compares values instead of normalising at every reader.
    await recordBidBinding(SUP_B_USER, ORG_B, {
      requestId: UNPUBLISHED,
      manifestRoot: MIXED_ROOT.toUpperCase().replace("0X", "0x") as `0x${string}`,
      termsHash: TERMS,
      commitTx: "0xcommitted",
    });
    const { rows } = await admin.query(
      "SELECT manifest_root FROM bid_bindings WHERE request_id = $1 AND org_id = $2",
      [UNPUBLISHED, ORG_B],
    );
    expect(rows).toEqual([{ manifest_root: MIXED_ROOT }]);
  });

  it("cannot record a binding in another company's name", async () => {
    await expect(
      withTenant(SUP_A_USER, ORG_A, (q) =>
        q.query(
          `INSERT INTO bid_bindings (request_id, org_id, manifest_root, terms_hash, commit_tx)
           VALUES ($1, $2, $3, $4, $5)`,
          [UNPUBLISHED, ORG_B, V2_ROOT, TERMS, "0xforged"],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  /**
   * The module's own sentence for that refusal, which until this test was the one sentence in
   * `bidBinding.ts` nothing asserted — in a module whose docstring states the rule that every
   * sentence is asserted as a literal string. Asserted as the literal, not as the imported
   * constant: an imported constant only proves the module agrees with itself.
   *
   * REACHED BY NAMING AN ORGANISATION THE SESSION IS NOT IN, which is the only way to reach it,
   * because the accessor writes the session's own `orgId` and never a caller's: `app.active_org()`
   * is then NULL, the INSERT policy refuses, and Postgres's 42501 carries no "permission denied",
   * so the mapping separates it from a missing grant.
   */
  it("says so in its own words when the organisation named is not one this session acts for", async () => {
    await expect(
      recordBidBinding(SUP_A_USER, ORG_B, {
        requestId: UNPUBLISHED,
        manifestRoot: V2_ROOT,
        termsHash: TERMS,
        commitTx: "0xforged",
      }),
    ).rejects.toThrow(
      "a bid binding is recorded in your own organisation's name, and that one is not it",
    );
    // Non-vacuous: nothing was written, and the same call for the organisation the session IS in
    // succeeds — so the refusal is about the naming and not about the row.
    expect(
      (
        await admin.query("SELECT 1 FROM bid_bindings WHERE request_id = $1 AND org_id = $2", [
          UNPUBLISHED,
          ORG_B,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      recordBidBinding(SUP_B_USER, ORG_B, {
        requestId: UNPUBLISHED,
        manifestRoot: V2_ROOT,
        termsHash: TERMS,
        commitTx: "0xmine",
      }),
    ).resolves.toBeUndefined();
  });

  it("has its commit transaction stored as it is validated, with no surrounding space", async () => {
    // The CHECK bounds `btrim(commit_tx)`, so an untrimmed value would be validated on one string
    // and stored as another — the inconsistency the two hashes beside it do not have, since they
    // are normalised before the write.
    await recordBidBinding(SUP_B_USER, ORG_B, {
      requestId: UNPUBLISHED,
      manifestRoot: V2_ROOT,
      termsHash: TERMS,
      commitTx: "  0xpadded\n",
    });
    const { rows } = await admin.query(
      "SELECT commit_tx FROM bid_bindings WHERE request_id = $1 AND org_id = $2",
      [UNPUBLISHED, ORG_B],
    );
    expect(rows).toEqual([{ commit_tx: "0xpadded" }]);
  });

  it("cannot rewrite what it already recorded, because that is a fact and not a draft", async () => {
    // The fraud this refuses: record version 1, watch an addendum land, then claim version 2.
    await expect(
      recordBidBinding(SUP_A_USER, ORG_A, {
        requestId: CLOSED,
        manifestRoot: V2_ROOT as `0x${string}`,
        termsHash: TERMS as `0x${string}`,
        commitTx: "0xsecond-thoughts",
      }),
    ).rejects.toThrow(
      "this organisation has already recorded what its bid on this tender answered, and that record is not rewritten",
    );
    // And no UPDATE path either, which is the half of the claim the sentence above does not make.
    await expect(
      withTenant(SUP_A_USER, ORG_A, (q) =>
        q.query("UPDATE bid_bindings SET manifest_root = $1 WHERE request_id = $2", [
          V2_ROOT,
          CLOSED,
        ]),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withTenant(SUP_A_USER, ORG_A, (q) =>
        q.query("DELETE FROM bid_bindings WHERE request_id = $1", [CLOSED]),
      ),
    ).rejects.toThrow(/permission denied/i);
  });
});

withDb("the buyer, while bidding is still open", () => {
  /**
   * THE RULE THIS FILE IS FOR. Which version a rival priced is a signal the buyer must not hold
   * while they can still issue an addendum, so the read is empty until the deadline passes — and
   * the rows are there the whole time, which is what the privileged read below establishes.
   */
  it("is refused every binding on its own tender", async () => {
    expect(await bindingsForOpening(BUYER, ORG_BUYER, OPEN)).toEqual([]);

    // Non-vacuous three times over: the bindings exist, the tender is this buyer's, and the only
    // thing standing between them is the deadline.
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM bid_bindings WHERE request_id = $1",
      [OPEN],
    );
    expect(rows[0].n).toBe("2");
    const owner = await admin.query("SELECT org_id FROM requests WHERE id = $1", [OPEN]);
    expect(owner.rows).toEqual([{ org_id: ORG_BUYER }]);
    const closes = await admin.query<{ future: boolean }>(
      "SELECT max(deadline_at) > now() AS future FROM pack_versions WHERE request_id = $1",
      [OPEN],
    );
    expect(closes.rows).toEqual([{ future: true }]);
  });

  it("is refused them on a tender with no published pack, which has no deadline to have passed", async () => {
    // NULL must fail closed rather than fall through a NULL comparison: an unpublished tender's
    // bindings are rows about a tender no supplier has been shown.
    expect(await bindingsForOpening(BUYER, ORG_BUYER, UNPUBLISHED)).toEqual([]);
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM bid_bindings WHERE request_id = $1",
      [UNPUBLISHED],
    );
    expect(rows[0].n).toBe("1");
  });

  /**
   * THE AGGREGATE IS `max` AND NOT `min`, which is the judgement 0038's header argues hardest for
   * and the one nothing else in this file pins.
   *
   * An extension by addendum produces exactly this pack: version 1's deadline is behind us and
   * version 2's is not, so a read keyed on the earliest deadline would open at the moment the pack
   * was superseded rather than at the moment bidding ends — handing the buyer every rival's priced
   * version while the tender they extended is still taking bids. Every other fixture has all its
   * deadlines on one side of `now()`, so `min` would answer identically for all of them.
   */
  it("is refused them on a tender whose earliest deadline has passed but whose latest has not", async () => {
    expect(await bindingsForOpening(BUYER, ORG_BUYER, EXTENDED)).toEqual([]);

    // Non-vacuous: the binding is there, and the pack really does straddle `now()` — one deadline
    // behind it, one ahead. Without this read a dropped fixture would look like the rule holding.
    const { rows } = await admin.query<{
      n: string;
      earliest_passed: boolean;
      latest_passed: boolean;
    }>(
      `SELECT (SELECT count(*)::text FROM bid_bindings WHERE request_id = $1) AS n,
              (min(v.deadline_at) < now()) AS earliest_passed,
              (max(v.deadline_at) < now()) AS latest_passed
         FROM pack_versions v WHERE v.request_id = $1`,
      [EXTENDED],
    );
    expect(rows).toEqual([{ n: "1", earliest_passed: true, latest_passed: false }]);
  });
});

withDb("the instant the deadline falls on", () => {
  /**
   * `deadline_at = now()` READS AS CLOSED, and that is deliberate rather than incidental.
   *
   * 0038 compares `v_closes > pg_catalog.now()`, so equality is not "still open". That agrees with
   * the chain, which is the only authority on when bidding ends:
   * `contracts/src/rfq/RFQBase.sol:50` is `if (block.timestamp < r.bidDeadline) return
   * Phase.Bidding;` — at the instant the timestamp equals the deadline the tender is no longer in
   * `Phase.Bidding`, so `commitBid` is already refused and there is no bid left to protect.
   * `>=` here would withhold the bindings for one second longer than the contract accepts a bid,
   * which is a disagreement between the record and the thing the record is about.
   *
   * IT IS TESTED INSIDE ONE TRANSACTION because that is the only way to hit the instant: `now()`
   * is the transaction's start time and is therefore the same value in the UPDATE below and inside
   * the function. The transaction is rolled back, so the fixture the rest of the file reasons about
   * is untouched — `afterEach` checks that.
   */
  it("is the closed side of the line, which is the side the contract puts it on", async () => {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.current_user_id', $1, true)", [BUYER]);
      await c.query("SELECT set_config('app.current_org_id', $1, true)", [ORG_BUYER]);
      // The open tender's one deadline moved to exactly this transaction's `now()`.
      await c.query("UPDATE pack_versions SET deadline_at = now() WHERE request_id = $1", [OPEN]);
      const atTheInstant = await c.query<{ equal: boolean }>(
        "SELECT max(deadline_at) = now() AS equal FROM pack_versions WHERE request_id = $1",
        [OPEN],
      );
      // The premise of the test, asserted and not assumed: the deadline IS the current instant.
      expect(atTheInstant.rows).toEqual([{ equal: true }]);

      const seen = await c.query("SELECT org_id FROM app.bid_bindings_at_opening($1)", [OPEN]);
      expect(seen.rows).toEqual([{ org_id: ORG_A }, { org_id: ORG_B }]);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});

withDb("the function called directly, as a grantee that is not this module", () => {
  /**
   * A LITERAL NULL, through the privileged pool, because `bindingsForOpening` cannot send one: its
   * uuid guard refuses `null` before any query. `EXECUTE` is granted to a ROLE and not to this
   * file, so the SQL boundary has to fail closed on its own — the next caller may be a route, a
   * psql session, or a view.
   *
   * WHAT THIS TEST DOES AND DOES NOT PIN, said plainly because the distinction cost a review
   * finding. It pins the ANSWER: a NULL request discloses nothing. It does NOT pin the
   * `p_request IS NULL OR` term, and no behavioural test can — `app.owns_request(NULL)` is
   * `EXISTS (… WHERE r.id = NULL)`, which is `false` and never NULL, so the ownership branch
   * already refuses a NULL on its own, and `max(deadline_at)` over no rows is NULL, so the deadline
   * branch refuses it a second time. The term is defence at the boundary that does not depend on
   * either of those internals staying true, and the catalogue assertion below ("holds the buyer's
   * read in a pinned SECURITY DEFINER function") is what holds it in place.
   */
  it("discloses nothing for a NULL request", async () => {
    const c = await admin.connect();
    try {
      // In a transaction, as `withTenant` does it: `set_config(…, true)` is transaction-local, and
      // outside one every statement is its own transaction, so the session would be unset again by
      // the time the function ran. A session-level setting would instead ride the pooled connection
      // into whatever borrowed it next.
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.current_user_id', $1, true)", [BUYER]);
      await c.query("SELECT set_config('app.current_org_id', $1, true)", [ORG_BUYER]);
      const nothing = await c.query("SELECT org_id FROM app.bid_bindings_at_opening(NULL)");
      expect(nothing.rows).toEqual([]);
      // Non-vacuous on the same connection, with the same session: a real closed tender answers.
      const something = await c.query("SELECT org_id FROM app.bid_bindings_at_opening($1)", [
        CLOSED,
      ]);
      expect(something.rows).toEqual([{ org_id: ORG_A }, { org_id: ORG_B }]);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});

withDb("the buyer, once bidding has closed", () => {
  it("gets every binding on its tender", async () => {
    const seen = await bindingsForOpening(BUYER, ORG_BUYER, CLOSED);
    expect(seen.map((b) => [b.orgId, b.manifestRoot])).toEqual([
      [ORG_A, V1_ROOT],
      [ORG_B, V2_ROOT],
    ]);
    // The terms each bidder accepted come back too, and the instant is a parseable one — this is
    // the row `describeBinding` is handed, so its fields have to arrive.
    expect(seen.every((b) => b.termsHash === TERMS)).toBe(true);
    expect(seen.every((b) => Number.isFinite(Date.parse(b.committedAt)))).toBe(true);
    /*
     * AND THE TRANSACTION EACH COMMITMENT TRAVELLED IN (0039), which is the one field whose absence
     * was invisible: 0038 stored `commit_tx` and granted SELECT on it, and then left it out of the
     * buyer's function — so the column existed, was readable in principle, and could not be reached
     * by the only caller it was recorded for. The opening view joins a binding to a bid through it,
     * by asking the chain who sent the transaction, which is what keeps this schema free of a
     * reverse address-to-company index.
     */
    expect(seen.map((b) => b.commitTx)).toEqual(["0xtx-a-closed", "0xtx-b-closed"]);
  });

  it("gets nothing on a tender it does not own, however long ago it closed", async () => {
    // The definer function's own authorisation, and the half that is NOT about time: it runs with
    // every policy inert, so without `app.owns_request` anybody who can reach the pool could read
    // every bid binding on any closed tender in the database.
    expect(await bindingsForOpening(STRANGER, ORG_STRANGER, CLOSED)).toEqual([]);
    // Nor can a bidder use the buyer's route to read its rivals'.
    expect(await bindingsForOpening(SUP_A_USER, ORG_A, CLOSED)).toEqual([]);
    // Non-vacuous: those bindings are there, and the tender's owner does get them.
    expect((await bindingsForOpening(BUYER, ORG_BUYER, CLOSED)).length).toBe(2);
  });

  it("gets nothing for a tender that does not exist, and says no more than that", async () => {
    // Same answer as "not yours", by design: a caller holding a uuid must not be able to tell a
    // tender that exists from one that does not.
    expect(
      await bindingsForOpening(BUYER, ORG_BUYER, "cccccccc-0000-4000-8000-00000000ffff"),
    ).toEqual([]);
  });

  it("is refused an id that is not a tender id at all", async () => {
    await expect(bindingsForOpening(BUYER, ORG_BUYER, "not-a-uuid")).rejects.toThrow(
      "that is not a tender a bid binding can be recorded against",
    );
  });
});

withDb("what the database will not store", () => {
  /**
   * The CHECK itself, reached around the module on purpose.
   *
   * `recordBidBinding` lower-cases the hashes and otherwise lets the database decide the shape, so
   * these inserts are written as SQL: a test that went through the module would pass against a
   * dropped CHECK if the module had a regex of its own, which is the shape that makes a test of a
   * rule survive the rule's deletion.
   */
  // Supplier B on the unpublished tender, which is the one pair the seed leaves free: a conflict on
  // the primary key would refuse the insert before any CHECK was reached, and the test would then
  // be green for the wrong rule.
  const insertAs = (root: string, terms: string, tx: string) =>
    withTenant(SUP_B_USER, ORG_B, (q) =>
      q.query(
        `INSERT INTO bid_bindings (request_id, org_id, manifest_root, terms_hash, commit_tx)
         VALUES ($1, $2, $3, $4, $5)`,
        [UNPUBLISHED, ORG_B, root, terms, tx],
      ),
    );

  it("refuses a manifest root that is not 32 lowercase hex bytes", async () => {
    // Four ways to be wrong, each of which `describeBinding` would read as "unknown" against an
    // unchanged pack — an accusation that a bidder priced documents they never saw.
    for (const bad of [
      // `MIXED_ROOT` and not `V1_ROOT`: see that constant for why a root of digits would make this
      // case assert nothing.
      MIXED_ROOT.toUpperCase().replace("0X", "0x"), // checksum casing: same hash, wrong spelling
      V1_ROOT.slice(0, -2), // 63 digits
      V1_ROOT.slice(2), // no 0x, which is `content_sha256`'s convention and not this one
      "",
    ]) {
      await expect(insertAs(bad, TERMS, "0xtx")).rejects.toThrow(
        /bid_bindings_manifest_root_prefixed/,
      );
    }
    // Non-vacuous: the well-formed one is accepted on the same statement for the same organisation.
    await expect(insertAs(V2_ROOT, TERMS, "0xtx")).resolves.toBeTruthy();
  });

  it("refuses a terms hash of the wrong shape, and a commit transaction that is blank", async () => {
    await expect(insertAs(V2_ROOT, "0xnope", "0xtx")).rejects.toThrow(
      /bid_bindings_terms_hash_prefixed/,
    );
    await expect(insertAs(V2_ROOT, TERMS, "   ")).rejects.toThrow(/bid_bindings_commit_tx_present/);
  });

  it("refuses a commit transaction longer than the bound, which is the other end of the same CHECK", async () => {
    // BOTH ends of `BETWEEN 1 AND 128`, because the blank case above would pass with the upper
    // bound deleted. 129 characters: one past, so the assertion is about the bound and not about
    // some much larger number.
    await expect(insertAs(V2_ROOT, TERMS, "0".repeat(129))).rejects.toThrow(
      /bid_bindings_commit_tx_present/,
    );
    // Non-vacuous: 128 is accepted, so the refusal above is the bound and not the column refusing
    // long strings generally.
    await expect(insertAs(V2_ROOT, TERMS, "0".repeat(128))).resolves.toBeTruthy();
  });

  it("names each refused shape in its own sentence through the module", async () => {
    const ok = { requestId: UNPUBLISHED, termsHash: TERMS as `0x${string}`, commitTx: "0xtx" };
    await expect(
      recordBidBinding(SUP_B_USER, ORG_B, { ...ok, manifestRoot: "0xshort" as `0x${string}` }),
    ).rejects.toThrow(
      "that is not a pack version to price against (a manifest root is 0x and 64 hex digits)",
    );
    await expect(
      recordBidBinding(SUP_B_USER, ORG_B, {
        ...ok,
        manifestRoot: V2_ROOT as `0x${string}`,
        termsHash: "0xshort" as `0x${string}`,
      }),
    ).rejects.toThrow(
      "that is not a hash of the terms accepted (it is 0x and 64 hex digits, as the terms are hashed)",
    );
    await expect(
      recordBidBinding(SUP_B_USER, ORG_B, {
        ...ok,
        manifestRoot: V2_ROOT as `0x${string}`,
        commitTx: " ",
      }),
    ).rejects.toThrow("that is not the transaction that carried the bid commitment");
    await expect(
      recordBidBinding(SUP_B_USER, ORG_B, {
        ...ok,
        requestId: "cccccccc-0000-4000-8000-00000000ffff",
        manifestRoot: V2_ROOT as `0x${string}`,
      }),
    ).rejects.toThrow(BidBindingError);
  });
});

withDb("the schema this depends on", () => {
  /**
   * The grants, which are half of "what a bid answered is a fact": no UPDATE on any column and no
   * DELETE on the table. Asserted here as well as behaviourally above, because the behavioural
   * tests would also pass if the whole table were unreachable.
   *
   * ASKED AS A PRIVILEGE QUESTION AND NOT AS A GRANTEE QUESTION, the correction `publicPack.test.ts`
   * records: `information_schema.column_privileges WHERE grantee = 'sealedrfq_app'` answers "was
   * this granted to that name?", and a `GRANT … TO PUBLIC` resolves for `sealedrfq_app` while
   * appearing under the grantee PUBLIC. Driving `has_column_privilege` from
   * `information_schema.columns` considers every column that exists, so a column added later —
   * which column-level grants do not reach — is still in the answer.
   */
  const reachableColumns = async (privilege: string) => {
    const { rows } = await admin.query<{ column_name: string }>(
      `SELECT c.column_name
         FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.table_name = 'bid_bindings'
          AND has_column_privilege('sealedrfq_app', 'public.bid_bindings'::regclass,
                                   c.column_name, $1)
        ORDER BY c.column_name`,
      [privilege],
    );
    return rows.map((r) => r.column_name);
  };

  it("has no UPDATE or DELETE grant, so what a bid answered cannot be rewritten", async () => {
    expect(await reachableColumns("UPDATE")).toEqual([]);
    const { rows } = await admin.query<{ del: boolean }>(
      "SELECT has_table_privilege('sealedrfq_app', 'public.bid_bindings', 'DELETE') AS del",
    );
    expect(rows[0].del).toBe(false);

    // Non-vacuous: the table IS reachable, with exactly the columns 0038 grants. `committed_at` is
    // readable and not insertable — when a binding was recorded is the database's statement.
    expect(await reachableColumns("SELECT")).toEqual([
      "commit_tx",
      "committed_at",
      "manifest_root",
      "org_id",
      "request_id",
      "terms_hash",
    ]);
    expect(await reachableColumns("INSERT")).toEqual([
      "commit_tx",
      "manifest_root",
      "org_id",
      "request_id",
      "terms_hash",
    ]);
  });

  /**
   * No policy on this table mentions the buyer, which is the structural half of the design: the
   * time condition is in one function precisely so that these two stay one line each. A permissive
   * policy cannot narrow another — they OR — so a buyer term added here could only widen past the
   * deadline, and this is the tripwire for somebody adding one.
   */
  it("keeps the bidder's policies simple, and gives the buyer none", async () => {
    const { rows } = await admin.query<{ policyname: string; cmd: string; expr: string | null }>(
      `SELECT policyname, cmd, coalesce(qual, with_check) AS expr
         FROM pg_policies WHERE tablename = 'bid_bindings' ORDER BY policyname`,
    );
    expect(rows).toEqual([
      { policyname: "bid_bindings_own", cmd: "SELECT", expr: "(org_id = app.active_org())" },
      {
        policyname: "bid_bindings_records_own",
        cmd: "INSERT",
        expr: "(org_id = app.active_org())",
      },
    ]);
  });

  /**
   * BOTH CASCADES, which 0038's header argues at length and nothing tested.
   *
   * The claim being pinned is narrow and worth restating, because the grants above make the
   * opposite-sounding one: a binding cannot be *rewritten*, and it is deliberately not claimed that
   * it cannot *disappear*. It goes with the tender and it goes with the company, which is the right
   * answer for a tenant that no longer exists and for a draft thrown away — and `RESTRICT` would
   * instead make this table the thing that refuses to let a company be removed.
   *
   * Each runs in a rolled-back transaction, so the fixture the rest of the file reasons about is
   * untouched and `afterEach` can still assert it. Through the privileged pool, because neither
   * delete is reachable from the application role: `organizations` has no DELETE policy at all, and
   * the published-pack protection (0022) is what stands between a buyer and the other one.
   */
  const cascade = async (sql: string, params: string[], remaining: string) => {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      // The premise first: there is something here to lose.
      const before = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM bid_bindings");
      expect(before.rows[0].n).toBe("6");
      await c.query(sql, params);
      const after = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM bid_bindings");
      expect(after.rows[0].n).toBe(remaining);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  };

  it("lets a binding go with the tender it is about", async () => {
    // The unpublished tender, because `pack_versions.request_id` is ON DELETE RESTRICT: a published
    // tender cannot be deleted at all, which is 0022's protection and not this table's.
    await cascade("DELETE FROM requests WHERE id = $1", [UNPUBLISHED], "5");
  });

  it("lets a binding go with the company that recorded it", async () => {
    // Supplier A holds four of the six: one on each tender.
    await cascade("DELETE FROM organizations WHERE id = $1", [ORG_A], "2");
  });

  it("keys a binding on the tender and the bidding company together", async () => {
    const { rows } = await admin.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = 'bid_bindings'::regclass AND contype = 'p'`,
    );
    expect(rows).toEqual([
      { conname: "bid_bindings_pkey", def: "PRIMARY KEY (request_id, org_id)" },
    ]);
  });

  /**
   * The function's own shape, read out of the catalogue. `searchPathPinning.test.ts` asserts the
   * pinning across every definer function in `app`; this asserts the two properties specific to
   * this one, so that a later `CREATE OR REPLACE` that drops them fails here by name.
   */
  it("holds the buyer's read in a pinned SECURITY DEFINER function", async () => {
    const { rows } = await admin.query<{ secdef: boolean; config: string[] | null; src: string }>(
      `SELECT p.prosecdef AS secdef, p.proconfig AS config, p.prosrc AS src
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND p.proname = 'bid_bindings_at_opening'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].secdef).toBe(true);
    expect(rows[0].config).toEqual(["search_path=pg_catalog, pg_temp"]);
    // Both conditions are in the body, and every table reference is qualified: an unqualified
    // `pack_versions` under a pinned path would resolve through `pg_temp` first, which is the forged
    // temp table 0019 was written for.
    expect(rows[0].src).toMatch(/app\.owns_request\(p_request\)/);
    // The NULL term, pinned HERE because no behavioural test can pin it: both branches already
    // refuse a NULL on their own, so it is defence at the SQL boundary that survives either of
    // them changing. See "discloses nothing for a NULL request" for the argument in full.
    expect(rows[0].src).toMatch(/p_request IS NULL OR NOT app\.owns_request\(p_request\)/);
    // The aggregate, pinned here as well as behaviourally by the straddling fixture: `min` would
    // open the read at the moment a pack was superseded instead of at the moment bidding ends.
    expect(rows[0].src).toMatch(/pg_catalog\.max\(v\.deadline_at\)/);
    expect(rows[0].src).not.toMatch(/pg_catalog\.min\(/);
    // `>` and not `>=`: the instant the deadline falls on is the closed side, as the contract has
    // it (`contracts/src/rfq/RFQBase.sol:50`). Asserted so the tightening reads as a change.
    expect(rows[0].src).toMatch(/v_closes > pg_catalog\.now\(\)/);
    expect(rows[0].src).toMatch(/public\.pack_versions/);
    expect(rows[0].src).toMatch(/public\.bid_bindings/);
    // Named tables rather than a generic "any unqualified FROM", because the body's own prose
    // contains the word "from" and a clever regex would be matching English.
    expect(rows[0].src).not.toMatch(/\bFROM\s+(?:pack_versions|bid_bindings|requests)\b/i);
  });

  /**
   * 0002's blanket `GRANT EXECUTE ON ALL FUNCTIONS` was point-in-time, so 0038 grants its own and
   * the grant looks redundant to anybody who remembers 0002. This proves it is load-bearing, and
   * that its absence does NOT come out as "nothing recorded" — which is the sentence an empty list
   * would otherwise tell a buyer whose bidders all recorded one.
   *
   * Restored in `finally`, so a failing assertion cannot leave the test database without the grant
   * and every later file red for the wrong reason.
   */
  it("needs its own EXECUTE grant, and says so when it is missing", async () => {
    await admin.query(
      "REVOKE EXECUTE ON FUNCTION app.bid_bindings_at_opening(uuid) FROM sealedrfq_app",
    );
    try {
      await expect(bindingsForOpening(BUYER, ORG_BUYER, CLOSED)).rejects.toThrow(
        "the bid binding read for opening is not available in this database, which is a migration or grant that has not been applied",
      );
    } finally {
      await admin.query(
        "GRANT EXECUTE ON FUNCTION app.bid_bindings_at_opening(uuid) TO sealedrfq_app",
      );
    }
    // Restored, and asserted rather than assumed.
    expect((await bindingsForOpening(BUYER, ORG_BUYER, CLOSED)).length).toBe(2);
  });

  it("is not callable by PUBLIC, so a role added later does not inherit it", async () => {
    // Read out of `proacl` and not with `has_function_privilege('public', …)`: PUBLIC is not a role
    // in `pg_roles`, so that predicate raises rather than answering. Grantee 0 is PUBLIC.
    const { rows } = await admin.query<{ pub: boolean }>(
      `SELECT EXISTS (
                SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = 'app.bid_bindings_at_opening(uuid)'::regprocedure
                   AND a.grantee = 0
              ) AS pub`,
    );
    expect(rows[0].pub).toBe(false);
  });
});
