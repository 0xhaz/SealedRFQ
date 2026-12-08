import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BlobMissing, postgresBlobStore } from "../src/blobStore.js";
import { pool } from "../src/index.js";

/**
 * Document bytes in Postgres, for a host whose filesystem does not survive the request.
 *
 * WHAT THIS BACKEND IS FOR. `localBlobStore` is right on a server with a disk and silently wrong on
 * a serverless one: the filesystem there is per-invocation and discarded, so a document uploaded by
 * one request is gone before the request that downloads it runs. Nothing errors at upload — the row
 * in `documents` is written and the bytes simply are not there afterwards, surfacing later as a
 * missing file the application insists it has. The document pack is this product's premise, so that
 * is a broken deployment rather than a degraded one.
 *
 * THE CONTRACT IS THE FILESYSTEM STORE'S, and these cases are written against the properties that
 * one documents for itself rather than against the SQL: a missing key raises rather than returning
 * empty, a delete is idempotent, and bytes come back exactly as they went in. A second backend is
 * only useful if it is indistinguishable from the first.
 */

const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test";
const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping Postgres blob store tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

/** A storage key as `putDocument` makes one: 32 random bytes, hex. */
const key = () => randomBytes(32).toString("hex");

beforeEach(async () => {
  if (!reachable) return;
  await admin.query("TRUNCATE document_blobs");
});

afterAll(async () => {
  await admin.end().catch(() => {});
  await pool.end().catch(() => {});
});

withDb("the Postgres blob store", () => {
  const store = postgresBlobStore();

  it("returns exactly the bytes it was given", async () => {
    // Ciphertext is arbitrary binary, so this has to survive a round trip through `bytea` without
    // any encoding in the middle: a store that mangled one byte would produce an AEAD failure at
    // decryption, which reads as a tampered document rather than as a storage fault.
    const k = key();
    const bytes = randomBytes(4096);
    await store.put(k, bytes);
    const back = await store.get(k);
    expect(Buffer.compare(back, bytes)).toBe(0);
  });

  it("handles a zero-length blob without turning it into a missing one", async () => {
    // "A missing file is never mistaken for an empty one" is the filesystem store's own rule, and
    // it has to hold in both directions.
    const k = key();
    await store.put(k, Buffer.alloc(0));
    expect((await store.get(k)).length).toBe(0);
  });

  it("raises BlobMissing for a key nothing was written under", async () => {
    await expect(store.get(key())).rejects.toThrow(BlobMissing);
  });

  it("deletes, and deleting twice is not an error", async () => {
    // Callers delete to clean up, and "already gone" is the outcome they wanted — `putDocument`
    // removes an orphan after a failed insert, and the sweeper removes expired documents.
    const k = key();
    await store.put(k, randomBytes(16));
    await store.delete(k);
    await expect(store.get(k)).rejects.toThrow(BlobMissing);
    await expect(store.delete(k)).resolves.toBeUndefined();
  });

  /**
   * A KEY IS WRITTEN ONCE AND NOT OVERWRITTEN. A storage key is 32 random bytes chosen per
   * document, so a second write under one is never a legitimate replacement — and silently
   * replacing the bytes would let a file change while the hash recorded for it did not, which is
   * the one property the whole document pack rests on.
   */
  it("keeps the first bytes written under a key", async () => {
    const k = key();
    const first = randomBytes(32);
    await store.put(k, first);
    await store.put(k, randomBytes(32));
    expect(Buffer.compare(await store.get(k), first)).toBe(0);
  });

  it("refuses a key that is not one this application generates", async () => {
    // 0047 constrains the shape, so a row written by anything other than `putDocument` is refused
    // rather than stored under a key nothing can look up.
    await expect(store.put("not-a-key", randomBytes(8))).rejects.toThrow();
  });
});
