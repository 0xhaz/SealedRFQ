import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    /*
     * One database, so one file at a time.
     *
     * These suites each reset the tables they use, which is the only way to make a test independent
     * of what ran before it. Run in parallel against a single Postgres, that reset wipes a sibling
     * file's fixtures mid-run, and the failures land in whichever file lost the race rather than in
     * the one that caused it. A few hundred milliseconds of serialisation is worth not debugging
     * that.
     */
    fileParallelism: false,

    /*
     * And that database is not the one anybody develops against.
     *
     * Every suite here truncates `users`, `organizations` and `memberships` — exactly the tables
     * the Clerk webhook fills in. Pointed at the development database, a single `pnpm test` deletes
     * the membership row that says who you are, and the workspace then tells you your membership
     * "has not arrived yet" as though the webhook were at fault. That happened, and the cause was
     * not obvious from the symptom.
     *
     * Three names, because three exist: the suites read `ADMIN_DATABASE_URL` for the privileged
     * pool, `src/index.ts` reads `APP_DATABASE_URL` for the application pool, and two tests open
     * `DATABASE_URL` directly. Missing `APP_DATABASE_URL` is not a connection error — the app pool
     * quietly falls back to the development database, so seeding and reading land in different
     * places and every row-level-security assertion sees an empty result.
     *
     * Set here rather than in each test file because all fourteen of them default to the
     * development URL individually, and one missed file reintroduces the whole problem. An explicit
     * value in the environment still wins, so CI can point somewhere else.
     *
     * Create it with:  DB=sealedrfq_test pnpm --filter @sealedrfq/db db:migrate
     */
    env: {
      ADMIN_DATABASE_URL:
        process.env.ADMIN_DATABASE_URL ??
        "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
      APP_DATABASE_URL:
        process.env.APP_DATABASE_URL ??
        "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq_test",
      DATABASE_URL:
        process.env.DATABASE_URL ??
        "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq_test",
    },
  },
});
