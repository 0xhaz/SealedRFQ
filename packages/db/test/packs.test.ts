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

const {
  PackError,
  addPackDocument,
  effectivePackDocuments,
  packDocumentBytes,
  packVersions,
  publishPack,
} = await import("../src/packs.js");
const { pool, withTenant } = await import("../src/index.js");
const { PRIVATE_POLICY, buildManifest, manifestRoot } = await import("@sealedrfq/shared");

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

/** Fixed, so a root asserted in one test means the same thing in the next. */
const DEADLINE = new Date("2026-12-01T12:00:00.000Z");
const RUBRIC = `0x${"ab".repeat(32)}` as const;
const publication = { requestId: REQUEST, deadlineAt: DEADLINE, rubricHash: RUBRIC };

/** `buildManifest` hashes every key it is given, so the row id must not travel with the file. */
const asFiles = (docs: Array<{ filename: string; contentSha256: string; kind: string }>) =>
  docs.map(({ filename, contentSha256, kind }) => ({
    filename,
    contentSha256,
    kind: kind as "reference" | "returnable" | "process",
  }));

const rootOver = (
  files: Array<{ filename: string; contentSha256: string; kind: string }>,
  deadlineAt: Date = DEADLINE,
  rubricHash: string = RUBRIC,
) =>
  manifestRoot(
    buildManifest({
      requestId: REQUEST,
      ordinal: 1,
      deadlineAt: deadlineAt.toISOString(),
      rubricHash,
      files: asFiles(files),
    }),
  );

const versionCount = async () => {
  const { rows } = await admin.query("SELECT count(*) AS n FROM pack_versions");
  return Number(rows[0].n);
};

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
    // In place is the claim, and the only one. While the pack is unpublished, deleting the whole
    // request cascades these rows away — that is deleting a draft rather than revising what a bid
    // answered. Once it is published, 0022 refuses even that; the two tests at the end of this
    // file are the pair.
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

/**
 * Publishing a pack: the moment the documents, the deadline and the rubric stop being three
 * editable things and become one committed thing with one identity.
 *
 * Every later comparison in this system is against that identity — "is this the version you
 * priced?", what an addendum changed, what an award was decided on — so these tests are about the
 * root being a function of exactly what was published, and about publication happening once.
 */
withDb("publishing a pack", () => {
  it("mints ordinal 1 with a root over the effective documents", async () => {
    const v1 = await addPackDocument(BUYER, ORG, spec);
    const v2 = await addPackDocument(BUYER, ORG, {
      ...spec,
      bytes: Buffer.from("the specification, version 2"),
      supersedes: v1.id,
    });
    await addPackDocument(BUYER, ORG, { ...spec, filename: "annex.pdf" });

    const published = await publishPack(BUYER, ORG, publication);
    expect(published.ordinal).toBe(1);

    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(published.manifestRoot).toBe(rootOver(effective));

    // And "effective" is load-bearing: a root that still covered the replaced version would make
    // every bid priced against the current pack look like it answered something else.
    const withSuperseded = rootOver([
      ...effective,
      { filename: "spec.pdf", contentSha256: v1.contentSha256, kind: "reference" },
    ]);
    expect(published.manifestRoot).not.toBe(withSuperseded);
    expect(effective.map((f) => f.id)).toContain(v2.id);

    await expect(packVersions(BUYER, ORG, REQUEST)).resolves.toEqual([
      {
        ordinal: 1,
        manifestRoot: published.manifestRoot,
        deadlineAt: DEADLINE,
        rubricHash: RUBRIC,
        publishedAt: expect.any(Date),
      },
    ]);
  });

  it("refuses to publish a pack with no documents", async () => {
    // The pack is the legal object; an empty one is a tender nobody can bid against, and its root
    // would commit to no documents at all — which a later addendum could quietly fill in.
    await expect(
      publishPack(BUYER, ORG, { ...publication, requestId: OTHER_REQUEST }),
    ).rejects.toThrow(PackError);
    expect(await versionCount()).toBe(0);
  });

  it("refuses to publish the same request twice", async () => {
    // Re-publishing is what an addendum is for; a second ordinal 1 would orphan the first root,
    // and a bid citing it would be unanswerable.
    await addPackDocument(BUYER, ORG, spec);
    await publishPack(BUYER, ORG, publication);
    await expect(publishPack(BUYER, ORG, publication)).rejects.toThrow(PackError);
    expect(await versionCount()).toBe(1);
  });

  it("includes the deadline and rubric in the root", async () => {
    // Two packs with identical files and different deadlines are different packs, and the same
    // files scored under a different rubric are a different thing to bid on.
    //
    // The version row is removed through the privileged pool between publications. That is the one
    // way to publish the same files twice: the application has no route to it, which is the
    // previous test, and this test is about the hash rather than about who may mint it.
    await addPackDocument(BUYER, ORG, spec);
    const first = await publishPack(BUYER, ORG, publication);

    const later = new Date(DEADLINE.getTime() + 24 * 60 * 60 * 1000);
    await admin.query("DELETE FROM pack_versions");
    const byDeadline = await publishPack(BUYER, ORG, { ...publication, deadlineAt: later });
    expect(byDeadline.manifestRoot).not.toBe(first.manifestRoot);

    const otherRubric = `0x${"cd".repeat(32)}` as const;
    await admin.query("DELETE FROM pack_versions");
    const byRubric = await publishPack(BUYER, ORG, { ...publication, rubricHash: otherRubric });
    expect(byRubric.manifestRoot).not.toBe(first.manifestRoot);

    // And it is the parts, not the occasion: the same files, deadline and rubric hash again.
    await admin.query("DELETE FROM pack_versions");
    const again = await publishPack(BUYER, ORG, publication);
    expect(again.manifestRoot).toBe(first.manifestRoot);
  });

  it("refuses a caller who does not own the request", async () => {
    await addPackDocument(BUYER, ORG, spec);
    await expect(publishPack(STRANGER, STRANGER_ORG, publication)).rejects.toThrow(PackError);
    // Being invited is permission to read the pack and to bid against it, never to publish it.
    await expect(publishPack(SUPPLIER, SUPPLIER_ORG, publication)).rejects.toThrow(PackError);
    // Through the privileged pool: under RLS an unwritten row and a hidden row look the same.
    expect(await versionCount()).toBe(0);
  });

  it("honours a policy minimum, and imposes none under the private policy", async () => {
    // `earliestLawfulDeadline` is null for `private`, so the floor is a no-op today and the hook a
    // regulated regime uses tomorrow. A function no caller consumes is a function that rots.
    await addPackDocument(BUYER, ORG, spec);
    const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const regulated = { ...PRIVATE_POLICY, id: "example", minTenderDays: 30 };
    await expect(
      publishPack(BUYER, ORG, { ...publication, deadlineAt: TOMORROW }, regulated),
    ).rejects.toThrow(PackError);
    expect(await versionCount()).toBe(0);
    await expect(
      publishPack(BUYER, ORG, { ...publication, deadlineAt: TOMORROW }),
    ).resolves.toBeTruthy();
  });

  it("refuses a deadline that is not a date, rather than treating it as lawful", async () => {
    // An Invalid Date compares false against every bound, so a deadline that reached the policy
    // check unvalidated would pass under every regime there will ever be. It is also the input
    // most likely to arrive from a form, which is why it is refused here and not thrown.
    await addPackDocument(BUYER, ORG, spec);
    const regulated = { ...PRIVATE_POLICY, id: "example", minTenderDays: 30 };
    await expect(
      publishPack(BUYER, ORG, { ...publication, deadlineAt: new Date("not a date") }, regulated),
    ).rejects.toThrow(PackError);
    expect(await versionCount()).toBe(0);
  });

  it("shows an invited supplier the published version and an uninvited organisation nothing", async () => {
    // The root is what a bid cites, so a supplier who cannot read it cannot prove what it priced.
    await addPackDocument(BUYER, ORG, spec);
    const published = await publishPack(BUYER, ORG, publication);
    const seen = await packVersions(SUPPLIER, SUPPLIER_ORG, REQUEST);
    expect(seen.map((v) => v.manifestRoot)).toEqual([published.manifestRoot]);
    expect(await packVersions(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
  });
});

/**
 * Publication is also the state that decides whether a tender may be deleted.
 *
 * 0021 left this open and said so: both pack tables cascade on `request_id`, `requests_owner_write`
 * is FOR ALL, and the application role holds DELETE on `requests`, so one statement by the owner
 * took the tender, every version of every document, and the roots bids were priced against. Before
 * publication that is housekeeping on the buyer's own draft. After it, the root is a representation
 * made to other organisations, and deleting it makes a bid unverifiable after the fact — which is
 * the dispute the pack exists to settle. 0022 draws the line at the version row.
 */
withDb("deleting a tender once its pack is published", () => {
  const deleteRequest = (requestId: string) =>
    withTenant(BUYER, ORG, (q) => q.query("DELETE FROM requests WHERE id = $1", [requestId]));

  it("refuses to delete a request whose pack has been published", async () => {
    await addPackDocument(BUYER, ORG, spec);
    await publishPack(BUYER, ORG, publication);
    // The policy permits the statement — the owner may delete its own request — and the foreign
    // key refuses it. Asserted as a rejection because the referential check aborts the whole
    // statement, so the cascade to pack_documents is rolled back with it.
    await expect(deleteRequest(REQUEST)).rejects.toThrow();
    const { rows } = await admin.query(
      `SELECT (SELECT count(*) FROM requests WHERE id = $1) AS requests,
              (SELECT count(*) FROM pack_versions WHERE request_id = $1) AS versions,
              (SELECT count(*) FROM pack_documents WHERE request_id = $1) AS documents`,
      [REQUEST],
    );
    expect(rows[0]).toEqual({ requests: "1", versions: "1", documents: "1" });
  });

  it("still lets an unpublished tender be deleted, taking its draft pack with it", async () => {
    // The other half of the decision, and the reason it is not simply "packs are permanent": a
    // draft nobody has been shown has to stay cheap to throw away.
    await addPackDocument(BUYER, ORG, { ...spec, requestId: OTHER_REQUEST });
    await deleteRequest(OTHER_REQUEST);
    const { rows } = await admin.query(
      `SELECT (SELECT count(*) FROM requests WHERE id = $1) AS requests,
              (SELECT count(*) FROM pack_documents WHERE request_id = $1) AS documents`,
      [OTHER_REQUEST],
    );
    expect(rows[0]).toEqual({ requests: "0", documents: "0" });
  });
});
