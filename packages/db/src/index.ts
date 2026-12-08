import pg from "pg";

/**
 * The application's connection to Postgres, and the only sanctioned way to query as a user.
 *
 * Tenant isolation is enforced by row-level security in the database, not by WHERE clauses here.
 * That choice only holds if two things stay true, so both are made hard to get wrong:
 *
 * - The pool connects as `sealedrfq_app`, which owns no tables and has no BYPASSRLS. A connection
 *   as the migration role would disable every policy without any error, so `assertNotPrivileged`
 *   checks it at startup and the test suite checks it again.
 * - The acting user and organization are set transaction-locally, so it cannot outlive the query
 *   and cannot leak onto the next borrower of a pooled connection.
 */
const DEFAULT_URL = "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq";

export const pool = new pg.Pool({
  connectionString: process.env.APP_DATABASE_URL ?? DEFAULT_URL,
  max: Number(process.env.PG_POOL_MAX ?? 10),
});

/** A uuid, or the queries below would interpolate whatever they were handed into a SET. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run a query as a given user acting for one organization, inside one transaction.
 *
 * Everything the callback does sees exactly the rows that user is entitled to *as that
 * organization*. The organization is required rather than defaulted: a default would be a way to
 * ask for "whichever", and the database would have to guess. Naming an organization the user is
 * not in is not an error; the policies simply match nothing, the same as no user at all.
 *
 * There is no "as nobody" shortcut: a caller with no user id gets a transaction where every policy
 * evaluates to false, which is the correct answer for an unauthenticated request rather than an
 * error to handle somewhere else.
 */
export async function withTenant<T>(
  userId: string | null,
  orgId: string | null,
  fn: (q: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (userId !== null && !UUID.test(userId)) throw new Error("withTenant: userId is not a uuid");
  if (orgId !== null && !UUID.test(orgId)) throw new Error("withTenant: orgId is not a uuid");
  return inTransaction(userId, orgId, fn);
}

/**
 * Run a query as a user with no active organization.
 *
 * For the reads that are about the user rather than any one organization, chiefly listing which
 * organizations they belong to so a switcher can be drawn. Procurement tables are empty here,
 * because nothing names an organization to act as.
 */
export async function withUser<T>(
  userId: string | null,
  fn: (q: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (userId !== null && !UUID.test(userId)) throw new Error("withUser: userId is not a uuid");
  return inTransaction(userId, null, fn);
}

async function inTransaction<T>(
  userId: string | null,
  orgId: string | null,
  fn: (q: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Transaction-local, so it is discarded at COMMIT and cannot bleed into the next use of this
    // connection. The parameterised form keeps the value out of the statement text.
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId ?? ""]);
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [orgId ?? ""]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Refuse to start if the connection could bypass row-level security.
 *
 * The failure this prevents is silent: every policy still exists, every query still works, and
 * every tenant sees every other tenant's data. It is worth one round trip at boot.
 */
export async function assertNotPrivileged(): Promise<void> {
  const { rows } = await pool.query<{ usename: string; superuser: boolean; bypassrls: boolean }>(
    `SELECT current_user AS usename,
            rolsuper AS superuser,
            rolbypassrls AS bypassrls
       FROM pg_roles WHERE rolname = current_user`,
  );
  const me = rows[0];
  if (!me) throw new Error("assertNotPrivileged: could not read the current role");
  if (me.superuser || me.bypassrls) {
    throw new Error(
      `the application is connected as "${me.usename}", which bypasses row-level security (superuser or BYPASSRLS). Every tenant policy would be inert. Connect as sealedrfq_app.`,
    );
  }
  const owns = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user LIMIT 1",
  );
  if (owns.rowCount) {
    throw new Error(
      `the application is connected as "${me.usename}", which owns tables in public and therefore bypasses their policies. Connect as a role that owns nothing.`,
    );
  }
}
export * from "./workspace.js";
export * from "./presentationChallenges.js";
// The credential-to-organisation binding, from the package root rather than a subpath: its one
// caller is the Concordium verify route, which already imports `pool` from here for the challenge
// store, and the cycle below is the same one `workspace.ts` has always had — this module imports
// `withTenant` from this file and is re-exported by it.
export * from "./qualificationBinding.js";
// The organisation-scoped wallet lookup, from the root for the same reason and with the same
// cycle: its callers are the two Concordium routes, which already import from here, and it is the
// question they must ask before a seat is claimed for an address.
export * from "./orgWallet.js";
// What a bid answered — the pack version priced and the terms accepted — from the root for the same
// reason and with the same cycle. Its readers are the bid surface and the buyer's opening view,
// which is where `describeBinding` finally gets something to compare.
export * from "./bidBinding.js";
export * from "./awardStaging.js";
export * from "./qualityEnvelope.js";
export * from "./tenderRubric.js";
