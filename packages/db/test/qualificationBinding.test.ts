import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * One credential backs one organisation's seat.
 *
 * The organisation is the subject of the qualification nullifier, so a company gets one bidding
 * seat per tender however many wallets its people hold. `qualification_subjects` (0034) closes the
 * mirror-image hole: one credential walking into two organisations and taking a seat in each, which
 * is one person bidding twice under two company names.
 *
 * WHAT IS BEING TESTED IS THE DATABASE AND NOT THIS REPOSITORY'S CODE, as in `tenancy.test.ts`.
 * The rule is a primary key plus two policies; a mock would pass with all three deleted.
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
 *   conflict   another organisation already holds this credential. Not an error: `{ conflict: true }`,
 *              and it says nothing about who holds it.
 *   42501      the row names an organisation that is not the acting one. A forgery, reachable only
 *              with raw SQL, because the accessor takes one organisation and uses it for both.
 *   23514      the digest is not 64 lowercase hex characters. The column's domain, visible only to
 *              the privileged pool for the reason that test states.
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

/** Every binding, read with privilege, so an invisible row can be shown to exist and be whose. */
const bindings = async () => {
  const { rows } = await admin.query(
    "SELECT credential_digest, organization_id FROM qualification_subjects ORDER BY credential_digest",
  );
  return rows as { credential_digest: string; organization_id: string }[];
};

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

withDb("binding a credential", () => {
  it("binds a credential to one organisation and refuses a second", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST)).toBe("bound");
    // The row Bob is about to collide with, and whose it is. Without this read the refusal below
    // would also pass against an empty table.
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_A }]);

    expect(await bindCredentialToOrg(BOB, ORG_B, DIGEST)).toEqual({ conflict: true });
    // Still Alpha's, and still one row: a conflict writes nothing and overwrites nothing.
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_A }]);
  });

  /**
   * A second proof from the same organisation is not an error.
   *
   * The same company qualifying a second wallet, or the same person clicking twice on a slow
   * connection, must not be told its credential belongs to somebody else — which is what the
   * conflict answer would say. The two answers are distinguished by whether the existing row is
   * visible, so this is the test that proves the read policy is doing something other than hiding
   * everything.
   */
  it("is idempotent for the same organisation presenting the same credential", async () => {
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST)).toBe("bound");
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST)).toBe("already-bound-here");
    // A different member of the same organisation, because the binding is the company's and not
    // the person's — the whole point of the change this table serves.
    expect(await bindCredentialToOrg(ALICE_2, ORG_A, DIGEST)).toBe("already-bound-here");
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_A }]);
  });

  it("lets one organisation hold two credentials, and two organisations hold one each", async () => {
    // Nothing here is one-per-organisation: a company may link several wallets, and the seat per
    // tender is enforced on chain by the nullifier rather than by this table.
    expect(await bindCredentialToOrg(ALICE, ORG_A, DIGEST)).toBe("bound");
    expect(await bindCredentialToOrg(ALICE, ORG_A, OTHER_DIGEST)).toBe("bound");
    expect(await bindCredentialToOrg(BOB, ORG_B, "c".repeat(64))).toBe("bound");
    expect(await bindings()).toHaveLength(3);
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
    await bindCredentialToOrg(ALICE, ORG_A, DIGEST);
    // The row exists. Asserted with privilege first, so the empty reads below mean "hidden" and
    // cannot mean "absent" — which is the only way this test can fail honestly.
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_A }]);

    const seen = await withTenant(BOB, ORG_B, async (q) => ({
      // By primary key, because the attack is a caller who already holds the digest — it computed
      // the same one from the same credential — rather than somebody listing the table.
      byKey: (
        await q.query(
          "SELECT organization_id FROM qualification_subjects WHERE credential_digest = $1",
          [DIGEST],
        )
      ).rows,
      all: (await q.query("SELECT credential_digest FROM qualification_subjects")).rows,
    }));
    expect(seen).toEqual({ byKey: [], all: [] });

    // And the organisation that does hold it still sees it, so the policy is not simply off.
    const mine = await withTenant(
      ALICE,
      ORG_A,
      async (q) =>
        (
          await q.query(
            "SELECT organization_id FROM qualification_subjects WHERE credential_digest = $1",
            [DIGEST],
          )
        ).rows,
    );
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
        "INSERT INTO qualification_subjects (credential_digest, organization_id) VALUES ($1, $2)",
        [DIGEST, ORG_B],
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
  it("refuses that forgery too when the digest is already bound elsewhere", async () => {
    await bindCredentialToOrg(BOB, ORG_B, DIGEST);
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query(
          `INSERT INTO qualification_subjects (credential_digest, organization_id)
           VALUES ($1, $2) ON CONFLICT (credential_digest) DO NOTHING`,
          [DIGEST, ORG_B],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_B }]);
  });

  /** A user acting for an organisation it is not in has no active organisation, so no seat to take. */
  it("refuses a user who is not a member of the organisation it names", async () => {
    await expect(bindCredentialToOrg(BOB, ORG_A, DIGEST)).rejects.toThrow(
      QualificationBindingError,
    );
    expect(await bindings()).toEqual([]);
  });

  it("refuses a digest that is not 64 hex characters", async () => {
    for (const bad of [
      "",
      "a".repeat(63),
      "a".repeat(65),
      `${"a".repeat(63)}g`,
      "A".repeat(64), // Uppercase is refused and not folded: see the column's comment in 0034.
      ` ${"a".repeat(63)}`,
      `0x${"a".repeat(62)}`,
    ]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, bad)).rejects.toThrow(
        QualificationBindingError,
      );
    }
    // Reachable from untyped JavaScript, where a regex test on a non-string coerces rather than
    // refuses — the same `typeof` guard `participation.ts` carries and for the same reason.
    for (const bad of [undefined, null, 42, {}]) {
      await expect(bindCredentialToOrg(ALICE, ORG_A, bad as unknown as string)).rejects.toThrow(
        QualificationBindingError,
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
  it("has a CHECK on the digest, and not only a guard in the accessor", async () => {
    await expect(
      admin.query(
        "INSERT INTO qualification_subjects (credential_digest, organization_id) VALUES ($1, $2)",
        ["not-a-digest", ORG_A],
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
    await bindCredentialToOrg(ALICE, ORG_A, DIGEST);
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query("UPDATE qualification_subjects SET organization_id = $1", [ORG_A]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(ALICE, ORG_A, (q) => q.query("DELETE FROM qualification_subjects")),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([{ credential_digest: DIGEST, organization_id: ORG_A }]);
  });

  /**
   * `bound_at` is the database's clock and not an input, so "who was first" cannot be backdated.
   * The grant is the whole of that rule: no INSERT privilege on the column.
   */
  it("gives the application no way to choose when a binding happened", async () => {
    await expect(
      withTenant(ALICE, ORG_A, (q) =>
        q.query(
          `INSERT INTO qualification_subjects (credential_digest, organization_id, bound_at)
           VALUES ($1, $2, now() - interval '1 year')`,
          [DIGEST, ORG_A],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await bindings()).toEqual([]);
  });
});
