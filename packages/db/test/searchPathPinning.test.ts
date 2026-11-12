import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Every SECURITY DEFINER function must pin its search_path.
 *
 * A definer function runs with its owner's privileges and, unpinned, resolves unqualified names
 * through the *caller's* search_path — which searches `pg_temp` first. `sealedrfq_app` holds TEMP
 * on the database, because PostgreSQL grants it to PUBLIC by default, so a caller can create a temp
 * table with the same name as the real one and the definer function will use it instead.
 *
 * 0012 found this in `app.consume_challenge` and fixed that one function. 0006's presentation
 * challenge family had the same shape and was missed; until 0019, `peek_presentation_challenge`
 * would validate a challenge the server never issued, and `consume_presentation_challenge` would
 * mark a row in the fake table while the real challenge stayed unspent — replay protection, which
 * is gate G2, defeated from inside the application role.
 *
 * The first test is written against the catalog rather than against a list of names, so it fails
 * for the *next* unpinned definer function somebody adds rather than only for the four already
 * known. That is the whole point: this class of bug has now been introduced twice.
 */
const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq";
const APP =
  process.env.DATABASE_URL ?? "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq";

const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping search_path tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

afterAll(async () => {
  await admin.end();
});

withDb("search_path pinning", () => {
  it("pins every SECURITY DEFINER function in the app schema", async () => {
    const { rows } = await admin.query<{ proname: string }>(
      `SELECT p.proname
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app'
          AND p.prosecdef
          AND (p.proconfig IS NULL
               OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
        ORDER BY p.proname`,
    );
    expect(rows.map((r) => r.proname)).toEqual([]);
  });

  /**
   * The guard above only means something while the privilege it defends against exists. If TEMP is
   * ever revoked from the application role this test fails, and whoever sees it should decide
   * deliberately whether the pinning requirement can be relaxed — rather than discovering years
   * later that it was load-bearing for a reason nobody recorded.
   */
  it("still matters, because the application role can create temp tables", async () => {
    const { rows } = await admin.query<{ temp: boolean }>(
      "SELECT has_database_privilege('sealedrfq_app', current_database(), 'TEMP') AS temp",
    );
    expect(rows[0].temp).toBe(true);
  });
});

/**
 * The attack itself, run as the application role against the real functions.
 *
 * A dedicated client, not the shared pool: a temp table lives for the session that made it, and
 * handing a poisoned session back to a pool would leak this into whatever ran next.
 */
withDb("a forged temp table does not shadow the real challenge store", () => {
  async function asPoisonedApp<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: APP });
    await client.connect();
    try {
      await client.query(`CREATE TEMP TABLE presentation_challenges (
        challenge text, purpose text, issued_at timestamptz,
        expires_at timestamptz, consumed_at timestamptz)`);
      await client.query(
        `INSERT INTO presentation_challenges
         VALUES ('forged-challenge','tender:42:bid', now(), now() + interval '1 hour', NULL)`,
      );
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  it("does not let peek validate a challenge the server never issued", async () => {
    const rows = await asPoisonedApp(async (c) =>
      c.query("SELECT * FROM app.peek_presentation_challenge('forged-challenge')"),
    );
    expect(rows.rowCount).toBe(0);
  });

  it("does not let consume spend a forged challenge", async () => {
    const rows = await asPoisonedApp(async (c) =>
      c.query("SELECT * FROM app.consume_presentation_challenge('forged-challenge')"),
    );
    expect(rows.rowCount).toBe(0);
  });

  it("writes an issued challenge to the real table, not the shadow", async () => {
    const challenge = `pin-test-${Date.now()}`;
    await asPoisonedApp(async (c) => {
      await c.query("SELECT app.issue_presentation_challenge($1, 'tender:1:bid', '5 minutes')", [
        challenge,
      ]);
      // The shadow stays empty apart from the row seeded above, so the insert went elsewhere.
      const shadow = await c.query(
        "SELECT * FROM pg_temp.presentation_challenges WHERE challenge = $1",
        [challenge],
      );
      expect(shadow.rowCount).toBe(0);
    });
    // And "elsewhere" is the real table, read with privilege.
    const real = await admin.query(
      "SELECT 1 FROM public.presentation_challenges WHERE challenge = $1",
      [challenge],
    );
    expect(real.rowCount).toBe(1);
    await admin.query("DELETE FROM public.presentation_challenges WHERE challenge = $1", [
      challenge,
    ]);
  });
});
