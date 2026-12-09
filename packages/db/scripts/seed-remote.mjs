/**
 * Run the demo seed against a database that is not the local container.
 *
 * WHY THIS IS A SEPARATE ENTRY POINT AND NOT A FLAG. `@sealedrfq/db` builds its pool at module
 * scope: `new pg.Pool({ connectionString: process.env.APP_DATABASE_URL ?? DEFAULT_URL })` runs the
 * moment the module is imported. ESM hoists every `import` above the module body, so a loader
 * living inside `seed-demo.mjs` would set `APP_DATABASE_URL` after the pool had already been
 * built against localhost — silently seeding the wrong database while printing the right host.
 * The only way to set the environment first is to be a different module that reads the file and
 * then imports the seed dynamically, which is all this file is.
 *
 * THE FILE IS PARSED, NEVER SOURCED, for the reason `migrate.sh` states at length: a password
 * containing `$`, a backtick or `;` is expanded or executed by `source`, so `p@ss$word` quietly
 * becomes `p@ss`, and the symptom surfaces much later as a deployment that cannot authenticate.
 * Reading `KEY=VALUE` and assigning it keeps every byte. Nothing in the file is executed, so a
 * dotfile cannot run commands as the person seeding.
 *
 * AN EXPORTED VARIABLE ALWAYS WINS, so `APP_DATABASE_URL=... node scripts/seed-remote.mjs` still
 * means what it says, and the file is a convenience rather than an override.
 *
 * ONLY FOUR KEYS ARE TAKEN, and the list is deliberately short:
 *
 *   APP_DATABASE_URL        where the rows go
 *   DATABASE_CA_CERT        the root the TLS certificate must chain to; see `tlsFor`
 *   DOCUMENT_ENCRYPTION_KEY the AES-256-GCM key the pack documents are sealed with
 *   BLOB_STORE              `postgres` on a host with no durable filesystem
 *
 * DOCUMENT_ENCRYPTION_KEY IS THE ONE THAT BITES. Seeding with a different key than the deployment
 * reads leaves pack documents that exist, hash correctly and cannot be decrypted by the running
 * application — a failure that appears only when somebody downloads one. The value here and the
 * value in the deployment's environment must be the same string.
 *
 *     ENV_FILE=../../../.env.seed STAGE=db node scripts/seed-remote.mjs
 *
 * Every STAGE the seed understands works here; this only chooses the database first.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The only keys taken from the file. Anything else in it is ignored rather than trusted. */
const WANTED = new Set([
  "APP_DATABASE_URL",
  "DATABASE_CA_CERT",
  "DOCUMENT_ENCRYPTION_KEY",
  "BLOB_STORE",
]);

// Relative to this file, which lives at packages/db/scripts — so three levels up is the root.
const envFile = process.env.ENV_FILE ?? "../../../.env.seed";
const path = resolve(HERE, envFile);

if (!existsSync(path)) {
  console.error(`refusing: no env file at ${path}.`);
  console.error("Set ENV_FILE to one holding APP_DATABASE_URL for the database you mean to seed,");
  console.error("or run scripts/seed-demo.mjs directly to use the local container.");
  process.exit(1);
}

for (const line of readFileSync(path, "utf8").split("\n")) {
  const trimmed = line.replace(/\r$/, "").replace(/^export /, "");
  const eq = trimmed.indexOf("=");
  if (eq < 1 || trimmed.startsWith("#")) continue;
  const key = trimmed.slice(0, eq);
  if (!WANTED.has(key)) continue;
  let value = trimmed.slice(eq + 1);
  // One layer of surrounding quotes: a value with a space or a `#` needs them in the file and
  // must not keep them once it is a variable.
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  // A PEM certificate cannot survive as one line, so it is written with escaped newlines and put
  // back here. `pg` wants the real thing.
  if (key === "DATABASE_CA_CERT") value = value.replace(/\\n/g, "\n");
  if (process.env[key]) continue;
  process.env[key] = value;
  // The name only. Three of these four are credentials.
  console.log(`  read    ${key} from ${envFile}`);
}

if (!process.env.APP_DATABASE_URL) {
  console.error(`refusing: ${envFile} set no APP_DATABASE_URL, so this would seed localhost`);
  console.error("while claiming to seed a remote database. That is the one mistake worth");
  console.error("refusing outright.");
  process.exit(1);
}

// Host and database only; the credentials are not echoed.
console.log(`  target  ${process.env.APP_DATABASE_URL.replace(/^.*@/, "")}\n`);

await import("./seed-demo.mjs");
