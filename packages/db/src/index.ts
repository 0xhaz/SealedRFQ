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

/**
 * TLS for a managed Postgres whose certificate chains to a private CA.
 *
 * WHY THIS IS NEEDED AT ALL. A hosted provider often signs its database certificates with its own
 * root rather than a public one — Supabase's pooler presents `CN=*.pooler.supabase.com` issued by
 * "Supabase Root 2021 CA", which is in no system trust store. Node then rejects the connection
 * with "self-signed certificate in certificate chain", and the application cannot reach its
 * database at all.
 *
 * WHY NOT JUST TURN VERIFICATION OFF. `sslmode=no-verify` makes that error disappear in one
 * character and is the usual advice, but it accepts ANY certificate: the connection is still
 * encrypted and no longer authenticated, so whatever terminates the TCP session reads every query
 * and every row. This connection carries sealed bids before their opening time and the decrypted
 * contents of private tender documents, which is the one thing this whole system exists to keep
 * from being read early. Encryption without authentication is the wrong trade here.
 *
 * SO THE CA IS PINNED INSTEAD. `DATABASE_CA_CERT` holds the provider's root certificate as PEM —
 * public data, not a secret, obtained out of band from the provider rather than from the
 * connection being authenticated. With it, verification is fully on and this deployment trusts
 * exactly one more CA than the system does.
 *
 * It is an inline PEM rather than a file path deliberately: on a serverless host a file only
 * exists if it was traced into the bundle, and a missing one would reappear as the same TLS error
 * in the one environment hardest to debug. An environment variable is always there or clearly not.
 *
 * Unset, nothing changes: the connection string decides, which is what local development and CI
 * want, since a Postgres on localhost uses no TLS at all.
 */
const caCert = process.env.DATABASE_CA_CERT?.trim();

/** Hosts where there is no network to eavesdrop on, so plaintext is the honest default. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", ""]);

/**
 * Decide TLS from where the connection is going and what CA was supplied.
 *
 * THE RULE IS "OFF THIS MACHINE MEANS VERIFIED", and it is a rule rather than a default because
 * the failure it prevents is silent. A pooler will happily accept an unencrypted connection —
 * Supabase's does, which was found by connecting without TLS configured and being let straight in
 * — so a missing `DATABASE_CA_CERT` would not announce itself. Nothing errors, nothing logs, and
 * sealed bids and decrypted document contents cross the public internet in the clear. Returning a
 * verifying config for every non-loopback host turns that into a connection error naming the
 * certificate, which is noticed immediately.
 *
 * `undefined` for loopback, and that distinction matters to `pg`: an `ssl` key present but falsy
 * is not the same as no `ssl` key, and only the absent one leaves the connection string's own
 * `sslmode` in charge — which is what the local container and CI want, neither having TLS at all.
 */
export function tlsFor(url: string, ca: string | undefined): pg.PoolConfig["ssl"] | undefined {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    // An unparseable URL is `pg`'s to complain about, with a better message than this would give.
    return ca ? { ca, rejectUnauthorized: true } : undefined;
  }
  if (ca) return { ca, rejectUnauthorized: true };
  if (LOOPBACK.has(host)) return undefined;
  /*
   * Remote, with no CA named. Verification stays ON against the system trust store: a provider
   * using a public certificate simply works, and one using a private CA — Supabase's "Supabase
   * Root 2021 CA" is in no trust store — fails saying exactly that, which is the operator's cue to
   * set DATABASE_CA_CERT. Refusing loudly beats connecting in the clear.
   */
  return { rejectUnauthorized: true };
}

const CONNECTION_URL = process.env.APP_DATABASE_URL ?? DEFAULT_URL;
const ssl = tlsFor(CONNECTION_URL, caCert);

export const pool = new pg.Pool({
  connectionString: CONNECTION_URL,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  ...(ssl ? { ssl } : {}),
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
