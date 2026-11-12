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

let cached: BlobStore | undefined;

/** The configured store. Memoised because the directory is process configuration, not per-call input. */
export function blobStore(): BlobStore {
  cached ??= localBlobStore(resolve(process.env.DOCUMENT_DIR ?? "./data/documents"));
  return cached;
}
