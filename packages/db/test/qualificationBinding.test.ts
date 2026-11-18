import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * One credential backs one organisation's seat on one tender.
 *
 * The organisation is the subject of the qualification nullifier, so a company gets one bidding
 * seat per tender however many wallets its people hold. `qualification_subjects` (0034, rescoped by
 * 0035) closes the mirror-image hole: one credential walking into two organisations and taking a
 * seat in each on the same tender, which is one person bidding twice under two company names.
 *
 * PER TENDER, AND BOTH HALVES OF THAT ARE TESTED, because the pair is the rule. The same credential
 * on the same tender under a second organisation collides; on a *different* tender it does not,
 * which is a person changing employer and is not fraud. A test file that only had the first half
 * would pass against the single-column key 0035 replaced.
 *
 * WHAT IS BEING TESTED IS THE DATABASE AND NOT THIS REPOSITORY'S CODE, as in `tenancy.test.ts`.
 * The rule is a composite primary key plus two policies; a mock would pass with all three deleted.
 *
 * SEEDING AND EVERY NEGATIVE ASSERTION ABOUT A ROW GO THROUGH THE PRIVILEGED POOL, for the reason
 * `participation.test.ts`, `packs.test.ts` and `publicPack.test.ts` all give: asserting "it was not
 * written" through the application pool passes whether or not the row exists, because row-level
 * security hides it either way — a test that cannot fail. So every refusal here asserts the
 * rejection *and* what the table actually holds, read with privilege.
 *
 * AND THE SAME TRAP SITS IN THE POSITIVE DIRECTION HERE, which is particular to this file. The
 * accessor's third answer, "this credential belongs to another organisation", is *produced by* a
 * row being invisible. So a test that only checks the answer would also pass if the row were
 * invisible because it did not exist, or because the fixture was never written, or because the
 * whole table were empty. Every such assertion is therefore paired with a privileged read showing
 * the row is there and whose it is — `bindings()` below — and `afterEach` asserts the fixtures are
 * what the file claims.
 *
 * THREE REFUSALS THAT MUST NOT BE CONFLATED, and keeping them apart is most of this file:
 *
 *   conflict   another organisation already holds this credential's seat on this tender. Not an
 *              error: `{ conflict: true }`, and it says nothing about who holds it.
 *   42501      the row names an organisation that is not the acting one. A forgery, reachable only
 *              with raw SQL, because the accessor takes one organisation and uses it for both.
 *   23514      the digest is not 64 lowercase hex characters, or the tender id is not a uint256.
 *              Two separate constraints, told apart by name — the digest's is visible only to the
 *              privileged pool, for the reason that test states, and the tender's is reachable
 *              through the accessor on purpose.
 */

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping qualification binding tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

const { bindCredentialToOrg, QualificationBindingError } = await import(
  "../src/qualificationBinding.js"
);
const { pool, withTenant } = await import("../src/index.js");

const ALICE = "11111111-1111-1111-1111-111111111111";
const BOB = "22222222-2222-2222-2222-222222222222";
/** A second member of Alice's organisation, so "the same organisation" is not "the same person". */
const ALICE_2 = "33333333-3333-3333-3333-333333333333";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000002";

/** A plausible digest: 64 lowercase hex characters, which is what HMAC-SHA256 is written as. */
const DIGEST = "a".repeat(64);
const OTHER_DIGEST = `${"b".repeat(63)}7`;

/** Two tenders, because the key's second half is only visible when there is more than one. */
const TENDER = 7n;
const LATER_TENDER = 8n;
/**
 * A tender id past 2^63, which is the value a `bigint` column would have silently mangled. Held as
 * a `bigint` on this side for the same reason `chainTenders.ts` does: a JavaScript `number` cannot
 * carry it either.
 */
const HUGE_TENDER = 2n ** 200n + 12345n;

/** Every binding, read with privilege, so an invisible row can be shown to exist and be whose. */
const bindings = async () => {
  const { rows } = await admin.query(
    `SELECT credential_digest, organization_id, tender_id::text AS tender_id
       FROM qualification_subjects ORDER BY credential_digest, tender_id`,
  );
  return rows as { credential_digest: string; organization_id: string; tender_id: string }[];
};

/** One binding as the privileged reader sees it, for the assertions that name a single row. */
const bound = (orgId: string, tenderId: bigint, digest = DIGEST) => ({
  credential_digest: digest,
  organization_id: orgId,
  tender_id: tenderId.toString(),
});

beforeEach(async () => {
  if (!reachable) return;
  // Through a privileged connection on purpose: setting up two tenants is exactly the thing the
  // application role is not allowed to do.
  await admin.query(`
    TRUNCATE qualification_subjects, request_responses, request_invitations, requests,
             memberships, organizations, users RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${ALICE}','u_alice'), ('${BOB}','u_bob'), ('${ALICE_2}','u_alice_2');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${ORG_A}','Alpha Haulage','o_a', false),
      ('${ORG_B}','Beta Logistics','o_b', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_A}','${ALICE}','org:admin'),
      ('${ORG_A}','${ALICE_2}','org:member'),
      ('${ORG_B}','${BOB}','org:admin');
  `);
});

/**
 * The fixtures really are two separate tenants, asserted rather than assumed.
 *
 * Every refusal in this file is also what you would see if Bob were simply not a member of
 * anything: `app.active_org()` would be NULL, no row would be visible, and "another organisation
 * holds this credential" would be the answer to every call. Then the first test is the only thing
 * standing between a dead policy and a green suite.
 */
afterEach(async () => {
  if (!reachable) return;
  const active = async (userId: string, orgId: string) =>
    withTenant(userId, orgId, async (q) => (await q.query("SELECT app.active_org() AS o")).rows[0]);
  expect(await active(ALICE, ORG_A)).toEqual({ o: ORG_A });
  expect(await active(ALICE_2, ORG_A)).toEqual({ o: ORG_A });
  expect(await active(BOB, ORG_B)).toEqual({ o: ORG_B });
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("the fixtures", () => {
  /**
   * The same discipline `counterparty.test.ts` and `packs.test.ts` write out, and the reason is
   * theirs: `discoverable` is the one column that makes an organisation visible to a stranger
   * without any tender between them, so a fixture with it set would make the cross-organisation
   * reads below pass on visibility this table never granted. Seeded false; asserted false.
   */
  it("asserts no fixture organisation is discoverable, or the tenancy assertions prove nothing", async () => {
    const { rows } = await admin.query(
      "SELECT count(*) AS n FROM organizations WHERE discoverable",
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});

withDb("binding a credential", () => {
  it("binds a credential to one organisation and refuses a second on the same tender", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("bound");
    // The row Bob is about to collide with, and whose it is. Without this read the refusal below
    // would also pass against an empty table.
    expect(await bindings()).toEqual([bound(ORG_A, TENDER)]);

    expect(await bindCredentialToOrg(BOB, ORG_B, DIGEST, TENDER)).toEqual({ conflict: true });
    // Still Alpha's, and still one row: a conflict writes nothing and overwrites nothing.
    expect(await bindings()).toEqual([bound(ORG_A, TENDER)]);
  });

  /**
   * THE TEST THAT PROVES 0035, and the reason the key has two columns.
   *
   * A person who changes employer is not committing fraud. Under 0034's single-column key this call
   * returned a conflict and the new company could never qualify at all, with no surface able to
   * release the old binding — so the one state the schema made unreachable was an ordinary career
   * move. The fraud worth refusing is two companies taking one seat on ONE competition, which is
   * the test above; this is the same credential on the *next* competition, under a new employer,
   * and it must succeed.
   *
   * It is also the test that fails if somebody "tidies" the key back to `(credential_digest)`.
   */
  it("lets the same credential back a different organisation on a different tender, because changing employer is not fraud", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("bound");
    expect(await bindCredentialToOrg(BOB, ORG_B, DIGEST, LATER_TENDER)).toBe("bound");
    expect(await bindings()).toEqual([bound(ORG_A, TENDER), bound(ORG_B, LATER_TENDER)]);
  });

  /** And the ordinary case of the same: the same company qualifying again on the next tender. */
  it("lets the same credential back the same organisation on a different tender", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("bound");
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, LATER_TENDER)).toBe("bound");
    expect(await bindings()).toEqual([bound(ORG_A, TENDER), bound(ORG_A, LATER_TENDER)]);
  });

  /**
   * A second proof from the same organisation on the same tender is not an error.
   *
   * The same company qualifying a second wallet, or the same person clicking twice on a slow
   * connection, must not be told its credential belongs to somebody else — which is what the
   * conflict answer would say. The two answers are distinguished by whether the existing row is
   * visible, so this is the test that proves the read policy is doing something other than hiding
   * everything.
   */
  it("is idempotent for the same organisation presenting the same credential", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("bound");
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("already-bound-here");
    // A different member of the same organisation, because the binding is the company's and not
    // the person's — the whole point of the change this table serves.
    expect(await bindCredentialToOrg(ALICE_2, ORG_A, DIGEST, TENDER)).toBe("already-bound-here");
    expect(await bindings()).toEqual([bound(ORG_A, TENDER)]);
  });

  it("lets one organisation hold two credentials, and two organisations hold one each", async () => {
    // Nothing here is one-per-organisation: a company may link several wallets, and the seat per
    // tender is enforced on chain by the nullifier rather than by this table.
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER)).toBe("bound");
    expect(await bindCredentialToOrg(ALICE, ORG_A, OTHER_DIGEST, TENDER)).toBe("bound");
    expect(await bindCredentialToOrg(BOB, ORG_B, "c".repeat(64), TENDER)).toBe("bound");
    expect(await bindings()).toHaveLength(3);
  });

  /**
   * A uint256 tender id, stored and read back exactly.
   *
   * `numeric` and not `bigint`, copying `chain_tenders.rfq_id` and its reason: "an id above 2^63
   * stored in a bigint either errors or points at a different tender". Pointing at a different
   * tender is the failure that matters here, because the tender is half of the key that decides
   * whether a seat is taken — a mangled id would check the wrong competition. Read back through the
   * privileged pool as text, so nothing on this side rounds it either.
   */
  it("carries a tender id above 2^63 without mangling it", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, HUGE_TENDER)).toBe("bound");
    expect(await bindings()).toEqual([bound(ORG_A, HUGE_TENDER)]);
    // And it is still the key: the same huge id collides, while one that differs by 1 does not.
    expect(await bindCredentialToOrg(BOB, ORG_B, DIGEST, HUGE_TENDER)).toEqual({ conflict: true });
    expect(await bindCredentialToOrg(BOB, ORG_B, DIGEST, HUGE_TENDER + 1n)).toBe("bound");
  });
});

withDb("what the binding refuses", () => {
  /**
   * The conflict tells the caller nothing about who holds the credential.
   *
   * Deliberate, and the reason the accessor reads through the policy rather than through a
   * SECURITY DEFINER function: "a rival has already qualified with this credential" is a fact about
   * another tenant's identity, and it is bid intelligence. The seat is unavailable; whose it is, is
   * not the asker's business.
   */
  it("does not let one organisation read another's binding", async () => {
    await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER);
    // The row exists. Asserted with privilege first, so the empty reads below mean "hidden" and
    // cannot mean "absent" — which is the only way this test can fail honestly.
    expect(await bindings()).toEqual([bound(ORG_A, TENDER)]);

    const byKey = (q: pg.PoolClient) =>
      q.query(
        "SELECT organization_id FROM qualification_subjects WHERE credential_digest = $1 AND tender_id = $2",
        [DIGEST, TENDER.toString()],
      );
    const seen = await withTenant(BOB, ORG_B, async (q) => ({
      // By primary key, because the attack is a caller who already holds the digest — it computed
      // the same one from the same credential — rather than somebody listing the table.
      byKey: (await byKey(q)).rows,
      all: (await q.query("SELECT credential_digest FROM qualification_subjects")).rows,
    }));
    expect(seen).toEqual({ byKey: [], all: [] });

    // And the organisation that does hold it still sees it, so the policy is not simply off.
    const mine = await withTenant(ALICE, ORG_A, async (q) => (await byKey(q)).rows);
    expect(mine).toEqual([{ organization_id: ORG_A }]);
  });

  /**
   * `organization_id = app.active_org()`, reached with raw SQL because the accessor cannot express
   * it — it takes one organisation and uses it both as the acting tenant and as the row's
   * `organization_id`, so this forgery is unreachable through the function and a policy term no
   * test can reach is a term that can be deleted without anything going red.
   *
   * THIS IS NOT THE CONFLICT ABOVE AND THE DIFFERENCE IS THE POINT. A binding written under a
   * rival's name spends that rival's one credential, and because this table has no UPDATE and no
   * DELETE path it spends it permanently. It is refused as a policy error, 42501, while a genuine
   * collision is refused as nothing at all — `ON CONFLICT DO NOTHING` suppresses only the
   * uniqueness error and leaves this check standing.
   */
  it("refuses a binding filed under another organisation's name", async () => {
    const refusal = await withTenant(ALICE, ORG_A, (q) =>
      q.query(
        `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id)
         VALUES ($1, $2, $3)`,
        [DIGEST, ORG_B, TENDER.toString()],
      ),
    ).then(
      () => null,
      (e: { message: string; code: string }) => e,
    );
    expect(refusal?.message).toMatch(/row-level security/i);
    expect(refusal?.code).toBe("42501");
    expect(await bindings()).toEqual([]);
  });

  /**
   * And with the digest already taken, so that `ON CONFLICT DO NOTHING` is in the path.
   *
   * The hazard this guards against is a plausible reading of the suppression: that a conflicting
   * row short-circuits the policy and the forgery quietly becomes a no-op success. It does not —
   * the WITH CHECK applies to the row being attempted, whatever the table already holds — but
   * "quietly succeeded" and "was refused" are the two outcomes a caller must not confuse, so the
   * behaviour is pinned here rather than inferred from the manual.
   */
  it("refuses that forgery too when the seat is already taken elsewhere", async () => {
    await bindCredentialToOrg(BOB, ORG_B, DIGEST, TENDER);
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query(
          `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id)
           VALUES ($1, $2, $3) ON CONFLICT (credential_digest, tender_id) DO NOTHING`,
          [DIGEST, ORG_B, TENDER.toString()],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([bound(ORG_B, TENDER)]);
  });

  /** A user acting for an organisation it is not in has no active organisation, so no seat to take. */
  it("refuses a user who is not a member of the organisation it names", async () => {
    await expect(bindCredentialToOrg(BOB, ORG_A, DIGEST, TENDER)).rejects.toThrow(
      QualificationBindingError,
    );
    expect(await bindings()).toEqual([]);
  });

  /**
   * ASSERTING THE SENTENCE AND NOT THE CLASS, which is the whole worth of this test.
   *
   * Seven of these eleven values are refused by 0034's CHECK just as readily as by the accessor's
   * regex, so a test that only asserted `QualificationBindingError` would pass with the regex
   * deleted — it would be a test of the constraint wearing the guard's name. The guard exists to
   * give a better message than a raw `23514`, so the message is the thing to assert. The strings
   * are written out here rather than imported from the module on purpose: imported, they would
   * assert only that the module agrees with itself.
   */
  it("refuses a digest that is not 64 hex characters, in the guard's own words", async () => {
    for (const bad of [
      "",
      "a".repeat(63),
      "a".repeat(65),
      `${"a".repeat(63)}g`,
      "A".repeat(64), // Uppercase is refused and not folded: see the column's comment in 0034.
      ` ${"a".repeat(63)}`,
      `0x${"a".repeat(62)}`,
    ]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, bad, TENDER)).rejects.toThrow(
        new QualificationBindingError(
          "that is not a credential digest (64 lowercase hex characters)",
        ),
      );
    }
    // Reachable from untyped JavaScript, where a regex test on a non-string coerces rather than
    // refuses — the same `typeof` guard `participation.ts` carries and for the same reason.
    for (const bad of [undefined, null, 42, {}]) {
      await expect(
        bindCredentialToOrg(ALICE, ORG_A, bad as unknown as string, TENDER),
      ).rejects.toThrow(
        new QualificationBindingError(
          "that is not a credential digest (64 lowercase hex characters)",
        ),
      );
    }
    expect(await bindings()).toEqual([]);
  });

  /**
   * The one rule this module holds that the database cannot, which is why it is tested here and
   * not through a constraint.
   *
   * A `number` past `Number.MAX_SAFE_INTEGER` has already lost precision before it arrives: it is
   * a whole, non-negative, in-range integer, so it satisfies 0035's CHECK and binds the credential
   * to a tender that was never asked about — the wrong competition's seat, with no error anywhere.
   * Only the type the caller used can reveal that, so `tenderParam` refuses it and points at
   * `bigint`. The ids below are each one more than `MAX_SAFE_INTEGER`, where `2^53 + 1 === 2^53` is
   * already true of the literal.
   */
  it("refuses a tender id that arrives as a number too large to be exact", async () => {
    for (const bad of [2 ** 53 + 1, 2 ** 70, Number.MAX_VALUE]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, DIGEST, bad)).rejects.toThrow(
        new QualificationBindingError(
          "that is not a tender id (pass a whole number, or a bigint above 2^53 so it stays exact)",
        ),
      );
    }
    // The same value as a bigint is accepted, because it is exact.
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST, 2n ** 70n)).toBe("bound");
    expect(await bindings()).toEqual([bound(ORG_A, 2n ** 70n)]);
  });

  /**
   * The guard's words again, and for the milder form of the same reason: `1.5` would also be
   * refused by 0035's CHECK (`tender_id = trunc(tender_id)`), so only the sentence distinguishes
   * "this module refused the type" from "the constraint refused the value".
   */
  it("refuses a tender id that is not an integer, or not a number at all, in the guard's own words", async () => {
    const BAD_TENDER = new QualificationBindingError(
      "that is not a tender id (pass a whole number, or a bigint above 2^53 so it stays exact)",
    );
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, DIGEST, bad)).rejects.toThrow(BAD_TENDER);
    }
    // Reachable from untyped JavaScript, as with the digest above.
    for (const bad of [undefined, null, "7", {}]) {
      await expect(
        bindCredentialToOrg(ALICE, ORG_A, DIGEST, bad as unknown as number),
      ).rejects.toThrow(BAD_TENDER);
    }
    expect(await bindings()).toEqual([]);
  });

  /**
   * And the column's own bounds, reached THROUGH the accessor on purpose.
   *
   * This is the opposite arrangement from the digest below, and the difference is deliberate: the
   * guard in `tenderParam` does not restate "non-negative, whole, within a uint256", so those stay
   * the constraint's rules and the refusal below is the constraint speaking. Delete 0035's CHECK and
   * this test goes red — which is what makes it a test of the CHECK rather than of a guard.
   */
  it("refuses a negative tender id, and one above a uint256, in the constraint's words", async () => {
    // A DIFFERENT SENTENCE from the two tests above, and that is the assertion: these values reach
    // the database, so this is 0035's CHECK speaking through `asBindingError` and not the guard.
    // A negative `number` passes `Number.isSafeInteger`, which is why the guard lets it through.
    for (const bad of [-1n, -(2n ** 64n), 2n ** 256n, -1, -(2 ** 40)]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, DIGEST, bad)).rejects.toThrow(
        new QualificationBindingError(
          "that tender id is out of range (a whole number from 0 to 2^256 - 1, and not NaN)",
        ),
      );
    }
    expect(await bindings()).toEqual([]);
  });

  /**
   * The column's domain, which needs the privileged pool to be visible at all.
   *
   * The accessor's own guard already refuses every one of the values above, so a test of the CHECK
   * through `bindCredentialToOrg` would pass with the constraint deleted — and then a future writer
   * on this table, or a caller reaching the pool another way, could bind a degenerate digest.
   * First-wins over a degenerate value binds every credential that produced it to whoever arrived
   * first, so the constraint is worth proving separately from the guard that usually hides it.
   */
  /**
   * `NaN` is a `numeric` value, and it satisfies both of the other terms of 0035's CHECK:
   * `'NaN'::numeric >= 0` is true and `trunc('NaN') = 'NaN'` is true. So the `<= 2^256 - 1` term is
   * the only thing between this table's key and a value that names no competition at all. The
   * accessor cannot produce it — a `bigint` has no NaN and `Number.isSafeInteger(NaN)` is false —
   * so the privileged pool is the only session that can show the term doing its work.
   */
  it("refuses a NaN tender id, which only the uint256 ceiling rejects", async () => {
    await expect(
      admin.query(
        `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id)
         VALUES ($1, $2, 'NaN')`,
        [DIGEST, ORG_A],
      ),
    ).rejects.toThrow(/qualification_subjects_tender_is_uint256/);
    expect(await bindings()).toEqual([]);
  });

  it("has a CHECK on the digest, and not only a guard in the accessor", async () => {
    await expect(
      admin.query(
        `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id)
         VALUES ($1, $2, $3)`,
        ["not-a-digest", ORG_A, TENDER.toString()],
      ),
    ).rejects.toThrow(/qualification_subjects_digest_is_sha256_hex/);
    expect(await bindings()).toEqual([]);
  });
});

withDb("what the table refuses to anybody", () => {
  /**
   * A binding is a fact. No UPDATE and no DELETE, by grant and by policy both, because re-binding a
   * credential to another organisation is the exact thing this table exists to refuse — an UPDATE
   * path would be that refusal with a hole in it, where the second organisation does not collide
   * but overwrites.
   *
   * Asserted through the application pool, which is the role the claim is about. Note that a
   * missing *policy* alone would make these no-ops rather than errors — zero rows match, no error
   * raised — so the grant is what makes them errors, and an error is what a caller can notice.
   */
  it("gives the application no way to move or remove a binding", async () => {
    await bindCredentialToOrg(ALICE, ORG_A, DIGEST, TENDER);
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query("UPDATE qualification_subjects SET organization_id = $1", [ORG_A]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(ALICE, ORG_A, (q) => q.query("DELETE FROM qualification_subjects")),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([bound(ORG_A, TENDER)]);
  });

  /**
   * `bound_at` is the database's clock and not an input, so "who was first" cannot be backdated.
   * The grant is the whole of that rule: no INSERT privilege on the column.
   */
  it("gives the application no way to choose when a binding happened", async () => {
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query(
          `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id, bound_at)
           VALUES ($1, $2, $3, now() - interval '1 year')`,
          [DIGEST, ORG_A, TENDER.toString()],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([]);
  });
});

/**
 * The schema the answers above are *derived from*, asserted over the catalog.
 *
 * WHY THIS BLOCK EXISTS, and what it does and does not prove, because a catalog assertion is easy
 * to mistake for a behavioural one.
 *
 * `bindCredentialToOrg` tells "already bound here" from "another organisation holds this" by
 * whether the row is VISIBLE. That makes the read policy's narrowness the load-bearing part of an
 * answer the caller acts on, and the failure mode is silent in the worst direction: widen that
 * policy and a credential held by a rival is reported as this organisation's own, so the second
 * company is handed the seat with no error anywhere. That was demonstrated by mutation —
 * `ALTER POLICY qualification_subjects_own_binding ON qualification_subjects USING (true)` makes
 * exactly two tests above go red — and the demonstration is in this task's report, because a test
 * cannot both perform that mutation and be trusted to restore it.
 *
 * What stands here instead is a tripwire over the catalog: it fails the day somebody widens the
 * policy, drops RLS, or narrows the key back to one column, and it names the reason in the failure.
 * It proves the *precondition* and not the behaviour; the behaviour is proved by the tests above,
 * which need both. The house has precedent for reading rules out of the catalog rather than
 * restating them — `searchPathPinning.test.ts` over `pg_proc`, `directoryProfile.test.ts` over
 * `information_schema` — and the reason is the same: a rule asserted where it is defined cannot
 * drift from the definition.
 */
withDb("the schema these answers depend on", () => {
  /**
   * `polpermissive` AND `polroles` ARE PINNED, not decoration, and this is the project's own RLS
   * hazard written as an assertion.
   *
   * Permissive policies OR together: a row is refused only when *every* policy refuses it, so a
   * future `AS PERMISSIVE ... FOR SELECT USING (true)` added beside these two would widen
   * visibility — and the oracle above would then report another organisation's binding as this
   * one's. `toEqual` over the whole list is what catches the third row; `polpermissive` is what
   * catches one of these two being flipped to RESTRICTIVE, which would change what the pair means
   * without changing either expression. `polroles` pins who they apply to: `{0}` is PUBLIC, and a
   * policy narrowed to some other role would stop applying to `sealedrfq_app` altogether — that
   * fails closed rather than open, but silently, and "no rows anywhere" is not a state to debug
   * from scratch.
   */
  it("keeps the read policy narrow and permissive-to-public, because the policy is the oracle", async () => {
    const { rows } = await admin.query(
      `SELECT polname, polcmd, polpermissive,
              CASE WHEN polroles = '{0}' THEN 'public'
                   ELSE array_to_string(polroles::regrole[], ',') END AS roles,
              pg_get_expr(polqual, polrelid) AS using_expr,
              pg_get_expr(polwithcheck, polrelid) AS check_expr
         FROM pg_policy WHERE polrelid = 'qualification_subjects'::regclass
        ORDER BY polname`,
    );
    expect(rows).toEqual([
      {
        polname: "qualification_subjects_binds_own",
        polcmd: "a",
        polpermissive: true,
        roles: "public",
        using_expr: null,
        check_expr: "(organization_id = app.active_org())",
      },
      {
        polname: "qualification_subjects_own_binding",
        polcmd: "r",
        polpermissive: true,
        roles: "public",
        using_expr: "(organization_id = app.active_org())",
        check_expr: null,
      },
    ]);
  });

  /**
   * A table carrying policies with row-level security switched off is the defect this repository
   * guards against hardest, and it raises no error anywhere: every policy still exists and every
   * tenant sees every other tenant's rows. `assertNotPrivileged` covers the connection; this covers
   * the table.
   */
  it("has row-level security enabled, not merely policies written", async () => {
    const { rows } = await admin.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'qualification_subjects'::regclass",
    );
    expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
  });

  /**
   * The key is BOTH columns, and the failure message should say why so that nobody re-tidies it.
   * A single-column key makes a job change unrepresentable for ever with no surface able to release
   * it, and adds no protection against the fraud — see 0035.
   */
  it("keys a binding on the credential and the tender together", async () => {
    const { rows } = await admin.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = 'qualification_subjects'::regclass AND contype = 'p'`,
    );
    expect(rows).toEqual([
      {
        conname: "qualification_subjects_pkey",
        def: "PRIMARY KEY (credential_digest, tender_id)",
      },
    ]);
  });

  /**
   * The grants, which are half of "a binding is a fact": no UPDATE and no DELETE for the
   * application role, and `bound_at` readable but not insertable. Asserted here as well as
   * behaviourally above, because the behavioural tests would also pass if the whole table were
   * unreachable, and because 0035 had to grant its new column explicitly — column-level grants do
   * not extend to a column added later, and forgetting that is a silent, confusing failure.
   */
  it("grants the application exactly the columns it may read and write", async () => {
    const { rows } = await admin.query(
      `SELECT privilege_type, string_agg(column_name, ', ' ORDER BY column_name) AS cols
         FROM information_schema.column_privileges
        WHERE table_name = 'qualification_subjects' AND grantee = 'sealedrfq_app'
        GROUP BY privilege_type ORDER BY privilege_type`,
    );
    expect(rows).toEqual([
      { privilege_type: "INSERT", cols: "credential_digest, organization_id, tender_id" },
      { privilege_type: "SELECT", cols: "bound_at, credential_digest, organization_id, tender_id" },
    ]);
  });
});
