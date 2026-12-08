import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Where document bytes live, behind one interface so the backend can change without touching the
 * code that encrypts or authorises.
 *
 * The store sees ciphertext only and never a key. Encryption belongs to `documents.ts`; keeping it
 * out of here is what lets a later backend (an object store, say) be swapped in without re-deriving
 * any security property.
 */
export type BlobStore = {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
};

/** Thrown for an unknown key, so a missing file is never mistaken for an empty one. */
export class BlobMissing extends Error {
  constructor(key: string) {
    super(`blob not found: ${key}`);
    this.name = "BlobMissing";
  }
}

export function localBlobStore(root: string): BlobStore {
  // Two levels of fan-out, so a directory listing never becomes the index of everything stored.
  // This is the layout already on disk: changing it would orphan every file stored so far.
  const pathFor = (key: string) => join(root, key.slice(0, 2), key.slice(2, 4), key);

  return {
    async put(key, bytes) {
      const path = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      // Owner-only: these files are ciphertext, but nothing else on the host has a reason to read them.
      await writeFile(path, bytes, { mode: 0o600 });
    },
    async get(key) {
      try {
        return await readFile(pathFor(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new BlobMissing(key);
        throw e;
      }
    },
    async delete(key) {
      // Idempotent: callers delete to clean up, and "already gone" is the outcome they wanted.
      await unlink(pathFor(key)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    },
  };
}

/**
 * The same bytes, in Postgres, for a host whose filesystem does not survive the request.
 *
 * `localBlobStore` is right on a server with a disk and silently wrong on a serverless one: the
 * filesystem there is per-invocation and discarded, so a document uploaded by one request is gone
 * before the request that downloads it runs. Nothing errors at upload — the row in `documents` is
 * written and the bytes are simply not there afterwards, surfacing later as `BlobMissing` on a file
 * the application says it has.
 *
 * THE POOL IS IMPORTED LAZILY, INSIDE EACH METHOD, and that is not a style choice. `index.ts`
 * re-exports this module, so importing the pool at the top of this file closes a cycle: the module
 * that creates the pool would be mid-initialisation when this one asked for it, and whether that
 * resolves depends on which file the process happens to load first. Inside a method the question
 * does not arise — by the time anybody stores a blob, `index.ts` finished loading long ago.
 */
export function postgresBlobStore(): BlobStore {
  const q = async <R extends Record<string, unknown>>(text: string, values: unknown[]) => {
    const { pool } = await import("./index.js");
    return pool.query<R>(text, values);
  };

  return {
    async put(key, bytes) {
      /*
       * ON CONFLICT DO NOTHING, not an overwrite. A storage key is 32 random bytes chosen per
       * document, so a collision is not a retry of the same write — and silently replacing the
       * bytes under an existing key would let a file change while the hash recorded for it did not.
       * The row that already exists is the one that stays.
       */
      await q(
        "INSERT INTO document_blobs (storage_key, bytes) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [key, bytes],
      );
    },
    async get(key) {
      const { rows } = await q<{ bytes: Buffer }>(
        "SELECT bytes FROM document_blobs WHERE storage_key = $1",
        [key],
      );
      // `BlobMissing` and not an empty buffer, the contract the filesystem store keeps: "a missing
      // file is never mistaken for an empty one".
      if (!rows[0]) throw new BlobMissing(key);
      return rows[0].bytes;
    },
    async delete(key) {
      // Idempotent, as above: callers delete to clean up and "already gone" is what they wanted.
      await q("DELETE FROM document_blobs WHERE storage_key = $1", [key]);
    },
  };
}

let cached: BlobStore | undefined;

/**
 * The configured store. Memoised because the backend is process configuration, not per-call input.
 *
 * POSTGRES BY DEFAULT ON A SERVERLESS HOST, filesystem everywhere else. `VERCEL` is set by the
 * platform itself, so a deployment there gets a store that works without anybody remembering a
 * variable — and remembering is exactly what would be forgotten, because forgetting produces no
 * error at all, only documents that vanish between two requests. `BLOB_STORE` overrides both ways
 * for a host this does not recognise, or to run the Postgres backend locally.
 */
export function blobStore(): BlobStore {
  if (cached) return cached;
  const choice = process.env.BLOB_STORE ?? (process.env.VERCEL ? "postgres" : "local");
  cached =
    choice === "postgres"
      ? postgresBlobStore()
      : localBlobStore(resolve(process.env.DOCUMENT_DIR ?? "./data/documents"));
  return cached;
}

/** Test seam: the memoised backend would otherwise leak between cases. */
export function resetBlobStore(): void {
  cached = undefined;
}
