import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type BlobStore, localBlobStore } from "../src/blobStore.js";

describe("localBlobStore", () => {
  let root: string;
  let store: BlobStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "blobs-"));
    store = localBlobStore(root);
  });

  it("round-trips bytes under a key", async () => {
    await store.put("abcdef0123", Buffer.from("hello"));
    expect((await store.get("abcdef0123")).toString()).toBe("hello");
  });

  it("shards by key prefix so one directory does not hold every file", async () => {
    await store.put("abcdef0123", Buffer.from("x"));
    expect(existsSync(join(root, "ab", "cd", "abcdef0123"))).toBe(true);
  });

  it("throws a BlobMissing for an unknown key rather than returning empty", async () => {
    await expect(store.get("deadbeef")).rejects.toThrow(/not found/i);
  });

  it("writes with mode 0600", async () => {
    await store.put("abcdef0123", Buffer.from("x"));
    expect(statSync(join(root, "ab", "cd", "abcdef0123")).mode & 0o777).toBe(0o600);
  });

  it("deletes, and deleting an absent key is not an error", async () => {
    await store.put("abcdef0123", Buffer.from("x"));
    await store.delete("abcdef0123");
    expect(existsSync(join(root, "ab", "cd", "abcdef0123"))).toBe(false);
    await expect(store.delete("abcdef0123")).resolves.toBeUndefined();
  });
});
