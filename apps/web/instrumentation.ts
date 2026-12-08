/**
 * What this deployment checks about itself before it serves anybody.
 *
 * ONE CHECK, AND IT IS THE ONE WHOSE FAILURE IS SILENT. `assertNotPrivileged` refuses to continue
 * when the application's database connection could bypass row-level security — a superuser, a role
 * with BYPASSRLS, or one that owns the tables and is therefore exempt from their policies. Its own
 * docstring says why it is worth a round trip at boot: "every policy still exists, every query
 * still works, and every tenant sees every other tenant's data."
 *
 * IT EXISTED AND WAS NEVER CALLED. Until this file, the only callers were two test files. The
 * protection was real, tested, and dormant in production — which is the worst of the three states,
 * because the reassurance is in the repository and the enforcement is not.
 *
 * WHAT MADE IT URGENT: a managed Postgres. The default connection string for a hosted database is
 * usually its superuser — `postgres` on Supabase, for one — and pasting that into
 * `APP_DATABASE_URL` disables every tenant policy in this schema without a single error anywhere.
 * The application keeps working. Every buyer sees every other buyer's tenders, bids and documents.
 * Nothing in a page, a log or a test would say so.
 *
 * SO IT THROWS, which stops the instance starting. That is the right trade for this failure: a
 * deployment that refuses to boot is an incident someone notices in a minute, and a deployment that
 * boots with inert tenancy is one nobody notices until it matters. `instrumentation.ts` runs once
 * per server start — once per cold start on a serverless host — so a misconfigured connection fails
 * loudly and repeatedly rather than once at a moment nobody was watching.
 */
export async function register() {
  /*
   * The Node runtime only. `instrumentation.ts` also runs on the edge runtime, where `pg` has no
   * TCP sockets to open and the import itself would fail — so the check would become a crash about
   * the wrong thing, on a runtime that never talks to the database anyway.
   */
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { assertNotPrivileged } = await import("@sealedrfq/db");

  try {
    await assertNotPrivileged();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);

    /*
     * A PRIVILEGE ANSWER IS FATAL; AN UNREACHABLE DATABASE IS NOT, and the two have to be told
     * apart here rather than treated alike.
     *
     * `assertNotPrivileged` throws its own sentence for the privilege cases and names the role. A
     * connection error throws something else entirely — a DNS failure, a refused socket, a pooler
     * still waking up — and killing the process for that would turn a transient blip at cold start
     * into a deployment that will not come up, on a host that cold-starts constantly.
     *
     * The asymmetry is deliberate and so is its cost: an unreachable database at boot means the
     * check did not run, so a privileged role could slip past this one time. It is logged at error
     * level saying exactly that, and the next cold start checks again. Every page that touches the
     * database is about to fail anyway, loudly, which is the difference between the two cases.
     */
    const privileged = /bypasses row-level security|owns tables in public/.test(message);
    if (privileged) {
      console.error(`REFUSING TO START: ${message}`);
      throw e;
    }
    console.error(
      "could not verify that the database connection respects row-level security, so it was NOT " +
        `checked this time: ${message}. If this persists, the application is not reaching its ` +
        "database at all. The check runs again on the next start.",
    );
  }
}
