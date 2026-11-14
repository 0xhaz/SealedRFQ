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
  ON_CHAIN_DEADLINE_FIXED,
  PackError,
  addPackDocument,
  effectivePackDocuments,
  issueAddendum,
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

/**
 * The root as an outsider would recompute it from the stored parts.
 *
 * `ordinal` is a parameter rather than a constant because an addendum's root is over the same
 * shape at the next ordinal: a version that hashed a stale ordinal would collide with its own
 * predecessor whenever an addendum changed only the documents.
 */
const rootOver = (
  files: Array<{ filename: string; contentSha256: string; kind: string }>,
  deadlineAt: Date = DEADLINE,
  rubricHash: string = RUBRIC,
  ordinal = 1,
) =>
  manifestRoot(
    buildManifest({
      requestId: REQUEST,
      ordinal,
      deadlineAt: deadlineAt.toISOString(),
      rubricHash,
      files: asFiles(files),
    }),
  );

const versionCount = async () => {
  const { rows } = await admin.query("SELECT count(*) AS n FROM pack_versions");
  return Number(rows[0].n);
};

const addendumCount = async () => {
  const { rows } = await admin.query("SELECT count(*) AS n FROM addenda");
  return Number(rows[0].n);
};

/**
 * Publish this tender to a chain, as `recordChainTender` would.
 *
 * Seeded with privilege rather than through that accessor, for the reason the rest of this file
 * seeds with privilege: the fixture has to exist whether or not the policy admitted it, so a
 * refusal under test cannot pass because nothing was written. The registry address and the hash are
 * arbitrary and well-formed; the column CHECKs are what makes "well-formed" meaningful here.
 */
const publishToChain = (request = REQUEST) =>
  admin.query(
    `INSERT INTO chain_tenders
       (request_id, org_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash)
     VALUES ($1, $2, 'eip155', 5042002, $3, 7, NULL, $4)`,
    [request, ORG, `0x${"1a".repeat(20)}`, `0x${"2b".repeat(32)}`],
  );

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE chain_tenders, pack_versions, addenda, pack_documents, request_responses,
             request_invitations, requests, memberships, organizations, users
      RESTART IDENTITY CASCADE;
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
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${REQUEST}','${ORG}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.'),
      ('${OTHER_REQUEST}','${ORG}','RFQ','open','Warehouse racking','Racking for a 6,000 pallet bay.');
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
    // `toEqual` and not `toMatchObject`, so the whole returned shape is asserted: `mediaType` is
    // served to a browser verbatim by the download route, and the route must send the type that was
    // *published* rather than sniffing one. 0031 made the signed-in reader the only reader of these
    // bytes, so this is where that field is now held.
    await expect(packDocumentBytes(BUYER, ORG, added.id)).resolves.toEqual({
      filename: "spec.pdf",
      mediaType: "application/pdf",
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

  /**
   * THE SENTENCES ARE ASSERTED AND NOT ONLY THE CLASS, AND SINCE 0031 THEY ARE READ OUTSIDE THIS
   * PACKAGE. The download route is this accessor's only caller, it matches both refusals by *value*
   * because `PackError` carries no code, and it folds them into one 404 together with four messages
   * from `packAccess.ts` — so a caller cannot tell "no such document" from "not yours to read". A
   * reword here silently drops one of them out of that set and gives it a 500 instead, which both
   * distinguishes it from the others and reports a permission answer as a fault on this side.
   * `apps/web/test/publicTenderSurface.test.ts` holds the other end of the coupling by requiring
   * every member of the route's set to be a sentence these modules really throw.
   *
   * Two sentences and not one, deliberately: a malformed id is refused before the transaction opens
   * and an invisible row after it, and the route needs both in the set for the two to be one answer.
   */
  it("shows an uninvited organisation nothing", async () => {
    const added = await addPackDocument(BUYER, ORG, spec);
    expect(await effectivePackDocuments(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
    await expect(packDocumentBytes(STRANGER, STRANGER_ORG, added.id)).rejects.toThrow(
      new PackError("no such pack document, or it is not yours to read"),
    );
    // And the pre-transaction guard's own sentence, which the route folds into the same answer.
    await expect(packDocumentBytes(STRANGER, STRANGER_ORG, "not-a-uuid")).rejects.toThrow(
      new PackError("no such pack document"),
    );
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

/**
 * The rule the whole design turns on: once a pack is published, an addendum is the only thing that
 * may change it.
 *
 * Every regime surveyed agrees on this one mechanic — a change travels as a single numbered,
 * approved instrument that reaches every participant at once, and a bidder records which
 * instruments it has seen. So the interesting assertions here are not that `issueAddendum` works,
 * but that nothing else does: a bare document add to a published pack is refused, and every
 * effective document stays covered by the newest root.
 */
withDb("issuing an addendum", () => {
  /** A week later. Only later is lawful, under every policy. */
  const LATER = new Date(DEADLINE.getTime() + 7 * 24 * 60 * 60 * 1000);
  const EARLIER = new Date(DEADLINE.getTime() - 24 * 60 * 60 * 1000);
  const OTHER_RUBRIC = `0x${"cd".repeat(32)}` as const;

  const annex = {
    kind: "reference" as const,
    filename: "annex-a.pdf",
    bytes: Buffer.from("annex A, issued with addendum 1"),
  };

  /** A published pack of one document, which is the precondition for every test below. */
  const publishOne = async () => {
    await addPackDocument(BUYER, ORG, spec);
    return publishPack(BUYER, ORG, publication);
  };

  const material = {
    requestId: REQUEST,
    summary: "Annex A added; the specification is unchanged.",
    tier: "material" as const,
  };

  it("mints the next ordinal and numbers the addendum from 1", async () => {
    const first = await publishOne();

    const one = await issueAddendum(BUYER, ORG, { ...material, documents: [annex] });
    expect(one).toMatchObject({ number: 1, ordinal: 2 });
    expect(one.manifestRoot).not.toBe(first.manifestRoot);

    const two = await issueAddendum(BUYER, ORG, {
      requestId: REQUEST,
      summary: "The deadline moves out by a week.",
      tier: "material",
      deadlineAt: LATER,
    });
    expect(two).toMatchObject({ number: 2, ordinal: 3 });

    const versions = await packVersions(BUYER, ORG, REQUEST);
    expect(versions.map((v) => v.ordinal)).toEqual([1, 2, 3]);
    // Recomputed from the stored parts, the way a dispute would be settled years later: the root
    // is over the effective set at this ordinal, under this deadline and this rubric.
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(two.manifestRoot).toBe(rootOver(effective, LATER, RUBRIC, 3));
    expect(versions[2]?.manifestRoot).toBe(two.manifestRoot);

    // The numbering is the bidder's handle on "which instruments have you seen", so it is stored
    // and sequential rather than derived from the ordinal.
    const { rows } = await admin.query(
      "SELECT number, summary, issued_by FROM addenda WHERE request_id = $1 ORDER BY number",
      [REQUEST],
    );
    expect(rows.map((r) => Number(r.number))).toEqual([1, 2]);
    expect(rows[0].issued_by).toBe(BUYER);
  });

  it("refuses to move the deadline earlier", async () => {
    await publishOne();
    await expect(issueAddendum(BUYER, ORG, { ...material, deadlineAt: EARLIER })).rejects.toThrow(
      /earlier/i,
    );
    // Same instant too: an addendum exists to record a change, and a no-op would mint a version
    // differing from its predecessor in nothing but the ordinal.
    await expect(issueAddendum(BUYER, ORG, { ...material, deadlineAt: DEADLINE })).rejects.toThrow(
      PackError,
    );
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  /**
   * The deadline a tender has already committed to on chain cannot be extended by an addendum, and
   * this is the uncomfortable refusal on this branch.
   *
   * `pack_versions.deadline_at` is hashed into the manifest root and is what a supplier reads as
   * "Bidding closes". `RfqCreateParams.bidDeadline` is what ends `Phase.Bidding`, and the registry
   * takes it once, at creation. So an addendum extending the pack's deadline on a tender that is
   * already published would publish a closing date the contract will not honour — the same false
   * statement the pack/chain split produced before `bidDeadline` was derived from the pack, arriving
   * later and with the pack's own authority behind it.
   *
   * The counts are the assertion that makes it a refusal rather than a warning: no version, no
   * addendum. A number consumed by a refused instrument would be an addendum nobody was ever sent.
   */
  it("refuses to move the deadline of a tender already published on chain", async () => {
    await publishOne();
    await publishToChain();
    // The exported sentence rather than a pattern of it, so the test and the refusal cannot drift.
    await expect(issueAddendum(BUYER, ORG, { ...material, deadlineAt: LATER })).rejects.toThrow(
      ON_CHAIN_DEADLINE_FIXED,
    );

    /*
     * AND WHAT THE SENTENCE MUST AND MUST NOT SAY, which is a rule about wording and so gets
     * assertions rather than a comment.
     *
     * It used to end "cancel this tender and reissue it", naming an instrument that does not
     * exist: `cancelRFQ` has no caller in `apps/web`, the contract reverts with `CannotCancel()`
     * once `commitCount != 0`, and "reissue" means a whole new request because
     * `publishedOnRegistry` withholds the publish control permanently and `chain_tenders` has no
     * DELETE grant. A refusal that implies a button is worse than one that admits there is none,
     * so the three facts a buyer has to act on are held here: the date is final, the work is
     * outside this product, and after the first bid even that is shut.
     */
    expect(ON_CHAIN_DEADLINE_FIXED).toMatch(/closing date is therefore final/);
    expect(ON_CHAIN_DEADLINE_FIXED).toMatch(/outside this product/);
    expect(ON_CHAIN_DEADLINE_FIXED).toMatch(/no control here for either step/);
    expect(ON_CHAIN_DEADLINE_FIXED).toMatch(/once any bid has been committed/);
    // No imperative that reads as a control on a page. The registry cancel is described as the
    // buyer's own transaction or not at all.
    expect(ON_CHAIN_DEADLINE_FIXED).not.toMatch(/cancel this tender and reissue/);
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  /**
   * And the refusal is about the deadline alone, which is the half that keeps the instrument usable.
   *
   * A tender on chain still has to be amendable: a corrected drawing, a replaced schedule and a
   * changed rubric are all material changes the chain has no opinion about — `metadataHash` is the
   * root the tender was created with and stays so by design, because that is what its bidders were
   * shown. Only the one value the contract enforces is frozen.
   */
  it("still carries documents and the rubric for a tender on chain", async () => {
    await publishOne();
    await publishToChain();
    const issued = await issueAddendum(BUYER, ORG, { ...material, documents: [annex] });
    expect(issued.ordinal).toBe(2);
    const versions = await packVersions(BUYER, ORG, REQUEST);
    expect(versions[1]).toMatchObject({ ordinal: 2, deadlineAt: DEADLINE });
  });

  /**
   * A pack published here and not on chain can still be extended, because nothing is committed yet.
   *
   * This is the boundary of the refusal above and it is worth asserting rather than reasoning
   * about: the publish flow reads the *current* version when the buyer finally signs, so an
   * extension issued before that is simply the deadline that reaches the chain.
   */
  it("still moves the deadline while the tender is published here and nowhere else", async () => {
    await publishOne();
    const issued = await issueAddendum(BUYER, ORG, { ...material, deadlineAt: LATER });
    expect(issued.ordinal).toBe(2);
    const versions = await packVersions(BUYER, ORG, REQUEST);
    expect(versions[1]).toMatchObject({ ordinal: 2, deadlineAt: LATER });
  });

  /**
   * One tender's publication says nothing about another's, which is what the `request_id` term in
   * the EXISTS is for. Without it the first tender to reach a chain would freeze every other
   * tender's deadline in the workspace.
   */
  it("freezes only the tender that is on chain", async () => {
    await publishOne();
    await publishToChain(OTHER_REQUEST);
    const issued = await issueAddendum(BUYER, ORG, { ...material, deadlineAt: LATER });
    expect(issued.ordinal).toBe(2);
  });

  it("carries the previous deadline and rubric when the addendum does not change them", async () => {
    await publishOne();
    const one = await issueAddendum(BUYER, ORG, { ...material, documents: [annex] });

    const versions = await packVersions(BUYER, ORG, REQUEST);
    expect(versions[1]).toMatchObject({ ordinal: 2, deadlineAt: DEADLINE, rubricHash: RUBRIC });
    // Carried rather than dropped: a version whose deadline came back null, or whose rubric was
    // the caller's absent one, would be a published commitment to terms nobody set.
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(one.manifestRoot).toBe(rootOver(effective, DEADLINE, RUBRIC, 2));
  });

  it("changes only the rubric when that is all the addendum moves", async () => {
    await publishOne();
    const one = await issueAddendum(BUYER, ORG, {
      requestId: REQUEST,
      summary: "The weighting between price and quality is corrected.",
      tier: "material",
      rubricHash: OTHER_RUBRIC,
    });
    const versions = await packVersions(BUYER, ORG, REQUEST);
    expect(versions[1]).toMatchObject({
      ordinal: 2,
      deadlineAt: DEADLINE,
      rubricHash: OTHER_RUBRIC,
    });
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(one.manifestRoot).toBe(rootOver(effective, DEADLINE, OTHER_RUBRIC, 2));
  });

  it("refuses an addendum before the pack is published", async () => {
    // There is nothing to amend: no root has been published, so no supplier has relied on
    // anything, and the buyer edits its draft and publishes once.
    await addPackDocument(BUYER, ORG, spec);
    await expect(issueAddendum(BUYER, ORG, { ...material, documents: [annex] })).rejects.toThrow(
      /not published/i,
    );
    expect(await versionCount()).toBe(0);
    expect(await addendumCount()).toBe(0);
    // And the documents the refused addendum carried were not written either.
    expect(await effectivePackDocuments(BUYER, ORG, REQUEST)).toHaveLength(1);
  });

  it("refuses to change a published pack by any other route", async () => {
    // The sole-instrument rule, enforced rather than documented. A bare add to a published pack
    // would put a document in the effective set that appears in no manifest root — so the pack a
    // supplier reads would differ from the pack it commits to, with nothing recording the change.
    await publishOne();

    // Bytes unique to this test: the blob store is one directory for the whole file, so a payload
    // another test has legitimately stored would make the disk assertion below pass for free.
    const late = {
      kind: "reference" as const,
      filename: "annex-a.pdf",
      bytes: Buffer.from("annex A, which only an addendum may carry"),
    };
    await expect(addPackDocument(BUYER, ORG, { ...spec, ...late })).rejects.toThrow(PackError);
    // Through the privileged pool: under RLS an unwritten row and a hidden row look alike.
    const { rows } = await admin.query(
      "SELECT filename FROM pack_documents WHERE request_id = $1",
      [REQUEST],
    );
    expect(rows.map((r) => r.filename)).toEqual(["spec.pdf"]);
    expect(await packVersions(BUYER, ORG, REQUEST)).toHaveLength(1);
    // Refused before the blob store, as for an unauthorised caller: bytes on disk cannot be
    // cleaned up safely, because the key is a content address another pack may legitimately share.
    const root = process.env.DOCUMENT_DIR as string;
    const key = sha(late.bytes);
    expect(existsSync(join(root, key.slice(0, 2), key.slice(2, 4), key))).toBe(false);

    // The same document through the one instrument that may carry it: accepted, and the version
    // moves with it.
    const one = await issueAddendum(BUYER, ORG, { ...material, documents: [late] });
    expect(one.ordinal).toBe(2);
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(effective.map((f) => f.filename).sort()).toEqual(["annex-a.pdf", "spec.pdf"]);
    // The invariant the refusal exists for: every effective document is covered by the newest root.
    expect(rootOver(effective, DEADLINE, RUBRIC, 2)).toBe(one.manifestRoot);
  });

  it("carries a replacement for a published document, which a bare supersede cannot", async () => {
    // Revising a published document is the commonest real addendum, and it is the case a bare
    // `supersedes` write would silently remove a priced document from the effective set.
    const first = await addPackDocument(BUYER, ORG, spec);
    await publishPack(BUYER, ORG, publication);
    const replacement = Buffer.from("the specification, version 2");
    await expect(
      addPackDocument(BUYER, ORG, { ...spec, bytes: replacement, supersedes: first.id }),
    ).rejects.toThrow(PackError);

    const one = await issueAddendum(BUYER, ORG, {
      requestId: REQUEST,
      summary: "The specification is reissued at revision B.",
      tier: "material",
      documents: [
        { kind: spec.kind, filename: spec.filename, bytes: replacement, supersedes: first.id },
      ],
    });
    expect(one.ordinal).toBe(2);
    // The superseded version keeps being served: that is what makes a bid priced against ordinal 1
    // still provable after the addendum.
    const served = await packDocumentBytes(BUYER, ORG, first.id);
    expect(served.bytes.toString()).toBe("the specification, version 1");
    const effective = await effectivePackDocuments(BUYER, ORG, REQUEST);
    expect(effective.map((f) => f.contentSha256)).toEqual([sha(replacement)]);
    expect(one.manifestRoot).toBe(rootOver(effective, DEADLINE, RUBRIC, 2));
  });

  it("requires a summary, since the addendum is what tells a bidder what moved", async () => {
    await publishOne();
    for (const summary of ["", "   "]) {
      await expect(
        issueAddendum(BUYER, ORG, { ...material, summary, deadlineAt: LATER }),
      ).rejects.toThrow(/summary/i);
    }
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  it("refuses a fundamental change rather than minting a version for it", async () => {
    // A change that would have drawn different bidders cancels and reissues. The system cannot
    // judge that, so the buyer declares it — and declaring it must not quietly do the other thing.
    await publishOne();
    const r = issueAddendum(BUYER, ORG, {
      requestId: REQUEST,
      summary: "s",
      tier: "fundamental",
      deadlineAt: LATER,
    });
    await expect(r).rejects.toThrow(/cancel/i);
    expect(await packVersions(BUYER, ORG, REQUEST)).toHaveLength(1);
    expect(await addendumCount()).toBe(0);
  });

  it("refuses a clarification tier, which changes nothing and needs no version", async () => {
    // A clarification restates what the pack already meant, so bids priced against the current
    // root stay valid and minting a version would invalidate them for nothing.
    await publishOne();
    await expect(
      issueAddendum(BUYER, ORG, { ...material, tier: "clarification", documents: [annex] }),
    ).rejects.toThrow(/clarification/i);
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  it("refuses an addendum that moves nothing at all", async () => {
    // Every stored addendum is material by construction. One that changes no document, no deadline
    // and no rubric would still mint a version — a new root for an unchanged pack, which makes
    // every bid against the old root read as stale for no reason anyone could point at.
    await publishOne();
    await expect(issueAddendum(BUYER, ORG, material)).rejects.toThrow(/changes nothing/i);
    await expect(issueAddendum(BUYER, ORG, { ...material, rubricHash: RUBRIC })).rejects.toThrow(
      /changes nothing/i,
    );
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  it("refuses a caller who does not own the request", async () => {
    await publishOne();
    await expect(
      issueAddendum(STRANGER, STRANGER_ORG, { ...material, deadlineAt: LATER }),
    ).rejects.toThrow(PackError);
    // Being invited is permission to read the pack and bid against it, never to amend it.
    await expect(
      issueAddendum(SUPPLIER, SUPPLIER_ORG, { ...material, deadlineAt: LATER }),
    ).rejects.toThrow(PackError);
    expect(await versionCount()).toBe(1);
    expect(await addendumCount()).toBe(0);
  });

  it("shows an invited supplier the addendum and an uninvited organisation nothing", async () => {
    // An addendum nobody can read is not an instrument that reaches every participant at once,
    // which is the one thing every regime agrees it must be.
    await publishOne();
    await issueAddendum(BUYER, ORG, { ...material, deadlineAt: LATER });
    const read = (userId: string, orgId: string) =>
      withTenant(userId, orgId, async (q) => {
        const { rows } = await q.query(
          "SELECT number, summary FROM addenda WHERE request_id = $1",
          [REQUEST],
        );
        return rows;
      });
    expect(await read(SUPPLIER, SUPPLIER_ORG)).toHaveLength(1);
    expect(await read(STRANGER, STRANGER_ORG)).toHaveLength(0);
    expect(await read(BUYER, ORG)).toHaveLength(1);
  });

  it("gives even the owner no way to edit or delete an addendum in place", async () => {
    // The addendum is the record of what changed and when. Editing its summary after the fact
    // rewrites what bidders were told, which is the forgery the numbering exists to prevent.
    await publishOne();
    await issueAddendum(BUYER, ORG, { ...material, deadlineAt: LATER });
    await withTenant(BUYER, ORG, async (q) => {
      await q.query("UPDATE addenda SET summary = 'rewritten'").catch(() => undefined);
    });
    await withTenant(BUYER, ORG, async (q) => {
      await q.query("DELETE FROM addenda").catch(() => undefined);
    });
    const { rows } = await admin.query("SELECT summary FROM addenda");
    expect(rows.map((r) => r.summary)).toEqual([material.summary]);
  });
});

/**
 * And the schema's half of the same rule, which does not depend on the application being right.
 *
 * 0021 left `pack_versions.addendum_id` with a one-directional CHECK and no foreign key, because
 * `addenda` did not exist yet: an ordinal-3 version citing no addendum passed, and one citing an
 * addendum that did not exist passed too. 0023 closes both directions.
 */
withDb("what the schema will store as a pack version", () => {
  const ROOT = `0x${"11".repeat(32)}` as const;
  const insertVersion = (ordinal: number, addendumId: string | null) =>
    admin.query(
      `INSERT INTO pack_versions
         (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [REQUEST, ORG, ordinal, ROOT, DEADLINE.toISOString(), RUBRIC, addendumId],
    );

  const insertAddendum = async (requestId: string, number: number) => {
    const { rows } = await admin.query(
      `INSERT INTO addenda (request_id, org_id, number, summary, issued_by)
       VALUES ($1, $2, $3, 'what changed', $4) RETURNING id`,
      [requestId, ORG, number, BUYER],
    );
    return rows[0].id as string;
  };

  it("refuses a version past the first that names no addendum", async () => {
    // The tightening. Without it an amendment could mint a version with nothing recording why it
    // exists, and the pack would have changed with no instrument behind the change.
    await expect(insertVersion(2, null)).rejects.toMatchObject({ code: "23514" });
  });

  it("still refuses an addendum on the first version, which is publication itself", async () => {
    const addendumId = await insertAddendum(REQUEST, 1);
    await expect(insertVersion(1, addendumId)).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses an addendum id that names no addendum", async () => {
    await expect(insertVersion(2, "cccccccc-0000-0000-0000-000000000009")).rejects.toMatchObject({
      code: "23503",
    });
  });

  it("refuses an addendum belonging to another tender", async () => {
    // The composite reference, as `pack_documents.supersedes` uses: without the request_id in the
    // key, one tender's addendum could mint a version of another tender's pack.
    const elsewhere = await insertAddendum(OTHER_REQUEST, 1);
    await expect(insertVersion(2, elsewhere)).rejects.toMatchObject({ code: "23503" });
  });

  it("refuses two versions minted by one addendum", async () => {
    const addendumId = await insertAddendum(REQUEST, 1);
    await insertVersion(2, addendumId);
    await expect(insertVersion(3, addendumId)).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses two addenda with the same number on one tender", async () => {
    await insertAddendum(REQUEST, 1);
    await expect(insertAddendum(REQUEST, 1)).rejects.toMatchObject({ code: "23505" });
    // The same number on another tender is a different addendum 1, and is fine.
    await expect(insertAddendum(OTHER_REQUEST, 1)).resolves.toBeTruthy();
  });

  it("refuses an addendum with a blank summary", async () => {
    await expect(
      admin.query(
        `INSERT INTO addenda (request_id, org_id, number, summary, issued_by)
         VALUES ($1, $2, 1, '   ', $3)`,
        [REQUEST, ORG, BUYER],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
