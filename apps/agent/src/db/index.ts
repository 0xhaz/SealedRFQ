import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

const file = (process.env.DATABASE_URL ?? "file:./data/sealedrfq.db").replace(/^file:/, "");
mkdirSync(dirname(file), { recursive: true });

const sqlite = new Database(file);
sqlite.pragma("journal_mode = WAL");

/** Tables are created inline: one service, one file, no migration story worth the ceremony yet. */
sqlite.exec(`
CREATE TABLE IF NOT EXISTS rfqs (
  id INTEGER PRIMARY KEY, buyer TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  budget TEXT NOT NULL, deposit_amount TEXT NOT NULL, buyer_stake TEXT NOT NULL,
  rubric_hash TEXT NOT NULL, metadata_uri TEXT NOT NULL DEFAULT '', requires_proposal INTEGER DEFAULT 0,
  bid_deadline INTEGER NOT NULL, reveal_deadline INTEGER NOT NULL, award_deadline INTEGER NOT NULL,
  winner TEXT, award_price TEXT, evaluation_hash TEXT,
  created_tx TEXT NOT NULL, created_block INTEGER NOT NULL, created_at INTEGER);
CREATE TABLE IF NOT EXISTS bids (
  rfq_id INTEGER NOT NULL, bidder TEXT NOT NULL, commit_hash TEXT NOT NULL,
  price TEXT, delivery_seconds INTEGER, proposal_hash TEXT, revealed INTEGER NOT NULL DEFAULT 0,
  committed_tx TEXT NOT NULL, committed_block INTEGER, committed_at INTEGER,
  revealed_tx TEXT, revealed_block INTEGER, revealed_at INTEGER, PRIMARY KEY (rfq_id, bidder));
CREATE INDEX IF NOT EXISTS bids_rfq ON bids (rfq_id);
CREATE TABLE IF NOT EXISTS attestations (
  subject_id TEXT NOT NULL, payload_hash TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
  model TEXT NOT NULL, rfq_id INTEGER, winner TEXT, memo TEXT, tx TEXT NOT NULL, ts INTEGER NOT NULL,
  block INTEGER, PRIMARY KEY (subject_id, payload_hash));
CREATE INDEX IF NOT EXISTS attest_rfq ON attestations (rfq_id);
CREATE TABLE IF NOT EXISTS engagements (
  rfq_id INTEGER PRIMARY KEY, supplier TEXT NOT NULL, price TEXT NOT NULL,
  milestone_count INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'Active', started_tx TEXT NOT NULL,
  started_block INTEGER, started_at INTEGER, ended_at INTEGER, ended_tx TEXT,
  settled_to_supplier TEXT, settled_to_buyer TEXT,
  dispute_raised_at INTEGER, dispute_tx TEXT, dispute_reason TEXT);
CREATE TABLE IF NOT EXISTS milestones (
  rfq_id INTEGER NOT NULL, idx INTEGER NOT NULL, job_id TEXT NOT NULL, job_budget TEXT NOT NULL,
  retention TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'Funded', deliverable TEXT, reason TEXT,
  automatic INTEGER DEFAULT 0,
  funded_tx TEXT, funded_block INTEGER, funded_at INTEGER,
  submitted_tx TEXT, submitted_block INTEGER, submitted_at INTEGER,
  settled_tx TEXT, settled_block INTEGER, settled_at INTEGER,
  receipt_confirmed_at INTEGER, receipt_tx TEXT, extended_to INTEGER,
  PRIMARY KEY (rfq_id, idx));
CREATE TABLE IF NOT EXISTS delivery_extensions (
  tx TEXT PRIMARY KEY, rfq_id INTEGER NOT NULL, idx INTEGER NOT NULL,
  new_deadline INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ext_rfq ON delivery_extensions (rfq_id);
CREATE INDEX IF NOT EXISTS ms_rfq ON milestones (rfq_id);
CREATE TABLE IF NOT EXISTS clarifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, rfq_id INTEGER NOT NULL, parent_id INTEGER,
  author TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL,
  anonymous INTEGER NOT NULL DEFAULT 0, signature TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS clar_rfq ON clarifications (rfq_id);
CREATE TABLE IF NOT EXISTS profiles (
  address TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL DEFAULT '',
  categories TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '', about TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY, last_block INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
`);

/*
 * COLUMNS ADDED AFTER A DATABASE ALREADY EXISTS, because `CREATE TABLE IF NOT EXISTS` does nothing
 * for one. Each is nullable or defaulted, so an older file keeps every row it had and simply has
 * nothing to say about the new facts — which is the honest outcome, since the facts were never
 * read from the chain. An operator who wants them filled deletes the file and lets the indexer
 * replay; that is supported deliberately, and `test/indexer-replay.test.ts` is what proves it.
 *
 * `PRAGMA table_info` rather than a version counter: the schema is declared once above, so the
 * question "does this column exist" has a cheap true answer and a migration ledger would be a
 * second source for it.
 */
const columns = (table: string): Set<string> =>
  new Set(
    (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
  );

for (const [table, added] of Object.entries({
  rfqs: { created_at: "INTEGER" },
  bids: {
    committed_block: "INTEGER",
    committed_at: "INTEGER",
    revealed_block: "INTEGER",
    revealed_at: "INTEGER",
  },
  attestations: { block: "INTEGER" },
  engagements: {
    started_block: "INTEGER",
    started_at: "INTEGER",
    ended_at: "INTEGER",
    ended_tx: "TEXT",
    settled_to_supplier: "TEXT",
    settled_to_buyer: "TEXT",
    dispute_raised_at: "INTEGER",
    dispute_tx: "TEXT",
    dispute_reason: "TEXT",
  },
  milestones: {
    funded_block: "INTEGER",
    funded_at: "INTEGER",
    submitted_block: "INTEGER",
    submitted_at: "INTEGER",
    settled_block: "INTEGER",
    settled_at: "INTEGER",
    receipt_confirmed_at: "INTEGER",
    receipt_tx: "TEXT",
    extended_to: "INTEGER",
  },
})) {
  const have = columns(table);
  for (const [name, type] of Object.entries(added)) {
    if (!have.has(name)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

export const db = drizzle(sqlite, { schema });
export { schema };
