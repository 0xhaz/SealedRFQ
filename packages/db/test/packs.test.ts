import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * A tender's document pack, and the one property everything downstream rests on: a replaced
 * document keeps being served.
 *
 * A supplier prices a bid against one version of a pack. Proving afterwards which version it
 * answered needs the superseded bytes to still be reachable, so immutability here is the feature
 * and not a constraint — overwriting in place destroys the only evidence that matters.
 *
 * Seeding and the negative assertions go through the privileged pool. Asserting "it was not
 * written" through the application pool passes whether or not the row exists, because RLS hides it
 * either way, which is a test that cannot fail.
 *
 * Every organization here is non-discoverable, as in `test/counterparty.test.ts`: a discoverable
 * fixture organization makes the uninvited-stranger cases prove nothing.
 */

// Set before the module loads: blobStore() memoises its directory as process configuration.
process.env.DOCUMENT_DIR = mkdtempSync(join(tmpdir(), "pack-"));

const { PackError, addPackDocument, effectivePackDocuments, packDocumentBytes } = await import(
  "../src/packs.js"
);
const { pool, withTenant } = await import("../src/index.js");

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping pack tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const STRANGER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";
const REQUEST = "bbbbbbbb-0000-0000-0000-000000000001";
/** A second tender of the same buyer's, so "this pack" can be shown to mean this one. */
const OTHER_REQUEST = "bbbbbbbb-0000-0000-0000-000000000002";

const spec = {
  requestId: REQUEST,
  kind: "reference" as const,
  filename: "spec.pdf",
  bytes: Buffer.from("the specification, version 1"),
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE pack_versions, pack_documents, request_responses, request_invitations, requests,
             memberships, organizations, users RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${SUPPLIER}','u_supplier'), ('${STRANGER}','u_stranger');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${ORG}','Northwind','o_buyer', false),
      ('${SUPPLIER_ORG}','Quiet Supplier','o_supplier', false),
      ('${STRANGER_ORG}','Unrelated Co','o_stranger', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG}','${BUYER}','org:admin'),
      ('${SUPPLIER_ORG}','${SUPPLIER}','org:admin'),
      ('${STRANGER_ORG}','${STRANGER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title) VALUES
      ('${REQUEST}','${ORG}','RFQ','open','Cold chain haulage'),
      ('${OTHER_REQUEST}','${ORG}','RFQ','open','Warehouse racking');
    INSERT INTO request_invitations (request_id, org_id) VALUES ('${REQUEST}','${SUPPLIER_ORG}');
  `);
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("the fixtures", () => {
  it("asserts no fixture organisation is discoverable, or the tenancy tests prove nothing", async () => {
    const { rows } = await admin.query(
      "SELECT count(*) AS n FROM organizations WHERE discoverable",
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});

withDb("adding a pack document", () => {
  it("stores a document and returns its content hash", async () => {
    const added = await addPackDocument(BUYER, ORG, spec);
    // Bare lowercase hex, no 0x: the form createHash().digest("hex") emits, which is what the
    // manifest hashes. A prefixed or upper-cased variant would yield a different root.
    expect(added.contentSha256).toBe(sha(spec.bytes));
    expect(added.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(packDocumentBytes(BUYER, ORG, added.id)).resolves.toEqual({
      filename: "spec.pdf",
      bytes: spec.bytes,
    });
  });

  it("keeps serving a superseded document after it is replaced", async () => {
    // The binding rests on this: proving which version a bid answered needs the old bytes.
    const v1 = await addPackDocument(BUYER, ORG, { ...spec, filename: "spec.pdf" });
    await addPackDocument(BUYER, ORG, {
      ...spec,
      filename: "spec.pdf",
      bytes: Buffer.from("the specification, version 2"),
      supersedes: v1.id,
    });
    await expect(packDocumentBytes(BUYER, ORG, v1.id)).resolves.toMatchObject({
      filename: "spec.pdf",
    });
    // And the bytes themselves, not merely the row: a 404 here makes a stale bid unprovable.
    const served = await packDocumentBytes(BUYER, ORG, v1.id);
    expect(served.bytes.toString()).toBe("the specification, version 1");
  });

  it("omits a superseded document from the effective set", async () => {
    const v1 = await addPackDocument(BUYER, ORG, spec);
    const v2 = await addPackDocument(BUYER, ORG, {
      ...spec,
      bytes: Buffer.from("the specification, version 2"),
      supersedes: v1.id,
    });
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(effective.map((f) => f.id)).toEqual([v2.id]);
    expect(effective[0]).toEqual({
      id: v2.id,
      filename: "spec.pdf",
      contentSha256: v2.contentSha256,
      kind: "reference",
    });
  });

  it("keeps both entries when two documents share bytes", async () => {
    // Content-addressing stores the bytes once; the pack still published two documents, and a
    // pack that lists one filename has lost one.
    const a = await addPackDocument(BUYER, ORG, { ...spec, filename: "spec.pdf" });
    const b = await addPackDocument(BUYER, ORG, { ...spec, filename: "annex.pdf" });
    expect(b.contentSha256).toBe(a.contentSha256);
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(effective.map((f) => f.filename).sort()).toEqual(["annex.pdf", "spec.pdf"]);
  });

  it("refuses to supersede a document belonging to another tender", async () => {
    // A supersedes chain that crosses tenders would drop a document out of one pack by writing to
    // the other, and nothing on the first tender would record that it happened.
    const elsewhere = await addPackDocument(BUYER, ORG, { ...spec, requestId: OTHER_REQUEST });
    await expect(
      addPackDocument(BUYER, ORG, { ...spec, supersedes: elsewhere.id }),
    ).rejects.toThrow(PackError);
    expect(await effectivePackDocuments(BUYER, ORG, OTHER_REQUEST)).toHaveLength(1);
  });

  it("refuses to replace the same document twice", async () => {
    // Two live successors to one document leave nothing to say which is current.
    const v1 = await addPackDocument(BUYER, ORG, spec);
    await addPackDocument(BUYER, ORG, {
      ...spec,
      bytes: Buffer.from("version 2"),
      supersedes: v1.id,
    });
    await expect(
      addPackDocument(BUYER, ORG, { ...spec, bytes: Buffer.from("rival"), supersedes: v1.id }),
    ).rejects.toThrow(PackError);
  });

  it("refuses a filename that could become a path in a download header", async () => {
    await expect(
      addPackDocument(BUYER, ORG, { ...spec, filename: "../../etc/passwd" }),
    ).rejects.toThrow(PackError);
    const { rows } = await admin.query("SELECT count(*) AS n FROM pack_documents");
    expect(Number(rows[0].n)).toBe(0);
  });
});

withDb("who may read and write a pack", () => {
  it("shows an invited supplier the pack", async () => {
    const added = await addPackDocument(BUYER, ORG, spec);
    const effective = await effectivePackDocuments(SUPPLIER, SUPPLIER_ORG, REQUEST);
    expect(effective.map((f) => f.id)).toEqual([added.id]);
    // Listing without the bytes would be a pack nobody can bid against.
    await expect(packDocumentBytes(SUPPLIER, SUPPLIER_ORG, added.id)).resolves.toMatchObject({
      filename: "spec.pdf",
    });
  });

  it("shows an uninvited organisation nothing", async () => {
    const added = await addPackDocument(BUYER, ORG, spec);
    expect(await effectivePackDocuments(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
    await expect(packDocumentBytes(STRANGER, STRANGER_ORG, added.id)).rejects.toThrow(PackError);
  });

  it("refuses a document for a request the caller does not own", async () => {
    await expect(
      addPackDocument(STRANGER, STRANGER_ORG, { ...spec, requestId: REQUEST }),
    ).rejects.toThrow(PackError);
    // Being invited is permission to read the pack, never to write to it.
    await expect(addPackDocument(SUPPLIER, SUPPLIER_ORG, spec)).rejects.toThrow(PackError);
    // Asserted through the privileged pool: under RLS an unwritten row and a hidden row look the
    // same, so the application pool would pass this either way.
    const { rows } = await admin.query("SELECT count(*) AS n FROM pack_documents");
    expect(Number(rows[0].n)).toBe(0);
  });

  it("writes no bytes for a request the caller does not own", async () => {
    // Authorisation has to come before the blob store, not after it. The insert's policy refuses
    // the row either way, but bytes already on disk cannot be cleaned up safely — the key is a
    // content address another pack may legitimately share — so an unauthorised caller would
    // otherwise persist arbitrary, unbounded bytes for a tender it has nothing to do with.
    const bytes = Buffer.from("bytes a stranger should never be able to persist");
    const key = sha(bytes);
    await expect(
      addPackDocument(STRANGER, STRANGER_ORG, { ...spec, requestId: REQUEST, bytes }),
    ).rejects.toThrow(PackError);
    const root = process.env.DOCUMENT_DIR as string;
    expect(existsSync(join(root, key.slice(0, 2), key.slice(2, 4), key))).toBe(false);
  });

  it("gives even the owner no way to edit or delete a pack document in place", async () => {
    // In place is the claim, and the only one. Deleting the whole request cascades these rows away,
    // which is deleting the tender rather than revising what a bid answered.
    const added = await addPackDocument(BUYER, ORG, spec);
    await withTenant(BUYER, ORG, async (q) => {
      // No UPDATE or DELETE policy and no such grant, so either the statement is refused or it
      // matches nothing. Both are the same outcome; what matters is the row afterwards.
      await q
        .query("UPDATE pack_documents SET filename = 'rewritten' WHERE id = $1", [added.id])
        .catch(() => undefined);
    });
    await withTenant(BUYER, ORG, async (q) => {
      await q.query("DELETE FROM pack_documents WHERE id = $1", [added.id]).catch(() => undefined);
    });
    const { rows } = await admin.query("SELECT filename FROM pack_documents WHERE id = $1", [
      added.id,
    ]);
    expect(rows.map((r) => r.filename)).toEqual(["spec.pdf"]);
  });
});

withDb("the hash the manifest will be built from", () => {
  it("refuses to store a hash that is not bare lowercase hex", async () => {
    // Nothing validated this before, and this is the first code to populate the field from
    // storage: a 0x-prefixed or upper-cased value silently produces a different manifest root.
    const bare = sha(spec.bytes);
    for (const bad of [`0x${bare}`, bare.toUpperCase()]) {
      await expect(
        admin.query(
          `INSERT INTO pack_documents (request_id, org_id, kind, filename, content_sha256,
                                       byte_size, media_type)
           VALUES ($1, $2, 'reference', 'spec.pdf', $3, 1, 'application/pdf')`,
          [REQUEST, ORG, bad],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("refuses to hand back a stored hash that is not bare lowercase hex", async () => {
    // The column CHECK is the authority, so it is lifted for the length of this test to prove the
    // accessor does not depend on it. A later migration that loosens the column must not make
    // every manifest root quietly wrong.
    await admin.query("ALTER TABLE pack_documents DROP CONSTRAINT pack_documents_sha256_bare");
    try {
      await admin.query(
        `INSERT INTO pack_documents (request_id, org_id, kind, filename, content_sha256,
                                     byte_size, media_type)
         VALUES ($1, $2, 'reference', 'spec.pdf', $3, 1, 'application/pdf')`,
        [REQUEST, ORG, `0x${sha(spec.bytes).toUpperCase()}`],
      );
      await expect(effectivePackDocuments(BUYER, ORG, REQUEST)).rejects.toThrow(PackError);
    } finally {
      await admin.query("DELETE FROM pack_documents");
      await admin.query(
        `ALTER TABLE pack_documents ADD CONSTRAINT pack_documents_sha256_bare
           CHECK (content_sha256 ~ '^[0-9a-f]{64}$')`,
      );
    }
  });

  it("refuses bytes that do not match the content address they were stored under", async () => {
    const added = await addPackDocument(BUYER, ORG, spec);
    const { localBlobStore } = await import("../src/blobStore.js");
    const store = localBlobStore(process.env.DOCUMENT_DIR as string);
    await store.put(added.contentSha256, Buffer.from("not the specification"));
    await expect(packDocumentBytes(BUYER, ORG, added.id)).rejects.toThrow(PackError);
  });
});
