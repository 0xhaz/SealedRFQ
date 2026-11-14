import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The sessionless read: what a person with no account at all may see of a tender, and what they
 * may not.
 *
 * Three fixtures carry the whole file, and the difference between them is the whole rule. One
 * tender is **openly advertised and published** — `invite_only = false`, with versions — and it is
 * the only one anything here may read. One is **invite-only and published**, which is every tender
 * in this database today, because `invite_only` defaults to true. One is **openly advertised and
 * unpublished**, a buyer's private working draft. The negative tests are the point of the file: a
 * public read of the second or the third must return *zero rows* from every table, and a public
 * read of the first must return zero rows for an answer the buyer has not disclosed.
 *
 * Seeding and every negative assertion about a *row* go through the privileged pool, for the reason
 * `packs.test.ts` and `packAccess.test.ts` both give: asserting "it was not written" through the
 * application pool passes whether or not the row exists, because row-level security hides it either
 * way — a test that cannot fail. Here the shape is inverted and the same discipline applies:
 * `seeded()` asserts the fixtures really are there, read with privilege, so that "the public reader
 * returned nothing" cannot pass because nothing was seeded.
 *
 * Every organisation is non-discoverable, as in `test/counterparty.test.ts`, so no stranger case
 * passes on a fixture that was never visible to begin with.
 */

// Set before the module loads: blobStore() memoises its directory as process configuration.
process.env.DOCUMENT_DIR = mkdtempSync(join(tmpdir(), "public-pack-"));

const {
  publicAddenda,
  publicClarifications,
  publicPackDocumentBytes,
  publicPackDocuments,
  publicPackVersions,
  publicTender,
} = await import("../src/publicPack.js");
const { PackError, addendaFor, effectivePackDocuments, packVersions } = await import(
  "../src/packs.js"
);
const { clarificationsFor } = await import("../src/packClarifications.js");
const { visibleRequests } = await import("../src/workspace.js");
const { blobStore } = await import("../src/blobStore.js");
const { pool, withTenant } = await import("../src/index.js");

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping public pack tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const STRANGER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";

/** Openly advertised and published: the one tender a stranger may read. */
const OPEN = "bbbbbbbb-0000-0000-0000-000000000001";
/** Invite-only and published — which is every tender in this database today. */
const SHUT = "bbbbbbbb-0000-0000-0000-000000000002";
/** Openly advertised and never published: a draft nobody has relied on. */
const DRAFT = "bbbbbbbb-0000-0000-0000-000000000003";
/**
 * A *second* openly advertised, published tender of the same buyer's.
 *
 * It exists for one assertion and that assertion needed it: "a document of another tender is
 * refused" is shielded by the policy itself when the other tender is the invite-only or the
 * unpublished one, because neither of their documents is visible to a reader with no account in any
 * case. Removing the `request_id` term from the download query passes such a test unchanged. The
 * pairing is the only thing standing between these two tenders, so this is the fixture that makes
 * the term's absence observable.
 */
const OPEN_TWO = "bbbbbbbb-0000-0000-0000-000000000004";
/**
 * Openly advertised, published, and `cancelled` — a tender whose pack is still served.
 *
 * `0026`'s gate ignores `requests.status` on purpose, and this fixture is that decision written
 * down. See the test at the bottom of this file for the argument; the short form is that `status`
 * is buyer-writable, so a status term would be a one-UPDATE retraction of a published public
 * record.
 */
const CANCELLED = "bbbbbbbb-0000-0000-0000-000000000005";

const DOC_SPEC = "cccccccc-0000-0000-0000-00000000000a";
const DOC_OLD = "cccccccc-0000-0000-0000-00000000000b";
const DOC_NEW = "cccccccc-0000-0000-0000-00000000000c";
const DOC_SHUT = "cccccccc-0000-0000-0000-00000000000d";
const DOC_DRAFT = "cccccccc-0000-0000-0000-00000000000e";
const DOC_TWO = "cccccccc-0000-0000-0000-00000000000f";
const DOC_CANCELLED = "cccccccc-0000-0000-0000-000000000010";

const ADDENDUM_OPEN = "dddddddd-0000-0000-0000-000000000001";
const ADDENDUM_SHUT = "dddddddd-0000-0000-0000-000000000002";

const C_DISCLOSED = "eeeeeeee-0000-0000-0000-000000000001";
const C_UNDISCLOSED = "eeeeeeee-0000-0000-0000-000000000002";
const C_ASKED = "eeeeeeee-0000-0000-0000-000000000003";
const C_SHUT = "eeeeeeee-0000-0000-0000-000000000004";
const C_DRAFT = "eeeeeeee-0000-0000-0000-000000000005";

/**
 * The two answers the register has to tell apart, as text rather than as flags.
 *
 * Distinctive strings, because the assertion that matters is not "one row came back" but "this
 * sentence did not": an undisclosed answer leaking through a field nobody thought to check is still
 * a leak, so the tests search the whole reply for it.
 */
const DISCLOSED_ANSWER = "Collection is from the north gate, between 06:00 and 10:00.";
const UNDISCLOSED_ANSWER =
  "We have not settled the penalty regime and may drop clause 14 entirely.";
const SHUT_ANSWER = "The disclosed answer of the invite-only tender.";
const DRAFT_ANSWER = "The disclosed answer of the unpublished tender.";

const SPEC_BYTES = Buffer.from("the specification, as published");
/** The other tender's file, with real stored bytes, so serving it wrongly is observable as bytes. */
const TWO_BYTES = Buffer.from("the pallet schedule, as published");
/**
 * The superseded file's bytes, stored, so the spec's own testing requirement is proved and not
 * approximated.
 *
 * "A superseded document stays served after being replaced — the property the whole binding rests
 * on." For the org-scoped reader `packs.test.ts` asserts the actual bytes. Here it used to assert
 * only that the refusal was the *storage* one rather than a permission one, because this fixture
 * never stored these bytes — which proves that the row was found and leaves the serving untested on
 * the one audience where it is newest. The bytes are distinctive so the assertion is "this file came
 * back" and not "something did".
 */
const OLD_BYTES = Buffer.from("the conditions of contract, version 1 — superseded");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const SPEC_SHA = sha(SPEC_BYTES);
const TWO_SHA = sha(TWO_BYTES);
const OLD_SHA = sha(OLD_BYTES);

const DEADLINE = new Date("2026-12-01T12:00:00.000Z");
const LATER = new Date("2026-12-20T12:00:00.000Z");
const ROOT_1 = `0x${"11".repeat(32)}`;
const ROOT_2 = `0x${"22".repeat(32)}`;
const RUBRIC = `0x${"ab".repeat(32)}`;

const doc = (id: string, request: string, filename: string, hash: string, supersedes?: string) =>
  `('${id}','${request}','${ORG}','reference','${filename}','${hash}',${SPEC_BYTES.length},'application/pdf',${
    supersedes ? `'${supersedes}'` : "NULL"
  })`;

beforeEach(async () => {
  if (!reachable) return;
  await blobStore().put(SPEC_SHA, SPEC_BYTES);
  await blobStore().put(TWO_SHA, TWO_BYTES);
  await blobStore().put(OLD_SHA, OLD_BYTES);
  await admin.query(`
    TRUNCATE pack_downloads, pack_acknowledgements, clarifications, pack_versions, addenda,
             pack_documents, request_responses, request_invitations, requests, memberships,
             organizations, users RESTART IDENTITY CASCADE;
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
    INSERT INTO requests (id, org_id, type, status, title, description, invite_only) VALUES
      ('${OPEN}','${ORG}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.', false),
      ('${SHUT}','${ORG}','RFQ','open','Warehouse racking','Racking for a 6,000 pallet bay.', true),
      ('${DRAFT}','${ORG}','RFQ','draft','Forklift maintenance','Planned maintenance for 12 forklifts.', false),
      ('${OPEN_TWO}','${ORG}','RFQ','open','Pallet supply','Euro pallets, 2,000 a month.', false),
      ('${CANCELLED}','${ORG}','RFQ','cancelled','Chilled storage','Chilled storage, 400 pallet spaces.', false);
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${OPEN}','${SUPPLIER_ORG}'), ('${SHUT}','${SUPPLIER_ORG}');
    INSERT INTO pack_documents
      (id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type, supersedes)
      VALUES
      ${doc(DOC_SPEC, OPEN, "spec.pdf", SPEC_SHA)},
      ${doc(DOC_OLD, OPEN, "terms-v1.pdf", OLD_SHA)},
      ${doc(DOC_NEW, OPEN, "terms-v2.pdf", "c".repeat(64), DOC_OLD)},
      ${doc(DOC_SHUT, SHUT, "racking.pdf", "d".repeat(64))},
      ${doc(DOC_DRAFT, DRAFT, "forklift.pdf", "e".repeat(64))},
      ${doc(DOC_TWO, OPEN_TWO, "pallets.pdf", TWO_SHA)},
      ${doc(DOC_CANCELLED, CANCELLED, "chilled.pdf", "a1".repeat(32))};
    INSERT INTO addenda (id, request_id, org_id, number, summary, issued_by) VALUES
      ('${ADDENDUM_OPEN}','${OPEN}','${ORG}',1,'The collection window moved to 06:00.','${BUYER}'),
      ('${ADDENDUM_SHUT}','${SHUT}','${ORG}',1,'The racking depth changed.','${BUYER}');
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${OPEN}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL),
      ('${OPEN}','${ORG}',2,'${ROOT_2}','${LATER.toISOString()}','${RUBRIC}','${ADDENDUM_OPEN}'),
      ('${SHUT}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL),
      ('${SHUT}','${ORG}',2,'${ROOT_2}','${LATER.toISOString()}','${RUBRIC}','${ADDENDUM_SHUT}'),
      ('${OPEN_TWO}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL),
      ('${CANCELLED}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL);
    INSERT INTO clarifications
      (id, request_id, asked_by_org, question, answer, answered_at, published_at) VALUES
      ('${C_DISCLOSED}','${OPEN}','${SUPPLIER_ORG}','Where is collection?',
       '${DISCLOSED_ANSWER}', now(), now()),
      ('${C_UNDISCLOSED}','${OPEN}','${SUPPLIER_ORG}','Is clause 14 firm?',
       '${UNDISCLOSED_ANSWER}', now(), NULL),
      ('${C_ASKED}','${OPEN}','${SUPPLIER_ORG}','Who signs the contract?', NULL, NULL, NULL),
      ('${C_SHUT}','${SHUT}','${SUPPLIER_ORG}','How deep?', '${SHUT_ANSWER}', now(), now()),
      ('${C_DRAFT}','${DRAFT}','${SUPPLIER_ORG}','Which forklifts?', '${DRAFT_ANSWER}', now(), now());
  `);
});

afterAll(async () => {
  await admin.end();
  await pool.end();
});

/**
 * The fixtures as the privileged pool sees them.
 *
 * Every "the public reader returned nothing" assertion below is only worth something if the rows it
 * returned nothing about exist. This is the counterpart of the "no fixture is discoverable" check in
 * `counterparty.test.ts`: it makes the negative tests unable to pass vacuously.
 */
const seeded = async (request: string) => {
  const { rows } = await admin.query(
    `SELECT (SELECT count(*) FROM requests WHERE id = $1)             AS requests,
            (SELECT count(*) FROM pack_documents WHERE request_id = $1) AS documents,
            (SELECT count(*) FROM pack_versions  WHERE request_id = $1) AS versions,
            (SELECT count(*) FROM addenda        WHERE request_id = $1) AS addenda,
            (SELECT count(*) FROM clarifications WHERE request_id = $1
               AND published_at IS NOT NULL)                            AS disclosed`,
    [request],
  );
  const r = rows[0];
  return {
    requests: Number(r.requests),
    documents: Number(r.documents),
    versions: Number(r.versions),
    addenda: Number(r.addenda),
    disclosed: Number(r.disclosed),
  };
};

/**
 * The five sessionless reads of one tender, as one value per table.
 *
 * Each table gets its own `it` below rather than five assertions in one, and that is the fix for a
 * review finding: five `expect`s in a row stop at the first failure, so a transcript of the
 * invite-only case could only ever report `publicTender` and said nothing about `publicAddenda` or
 * `publicClarifications`. Named per table so a regression names the table that regressed.
 */
const PUBLIC_READS: Array<[string, (request: string) => Promise<unknown>]> = [
  ["requests", async (r) => await publicTender(r)],
  ["pack_documents", async (r) => await publicPackDocuments(r)],
  ["pack_versions", async (r) => await publicPackVersions(r)],
  ["addenda", async (r) => await publicAddenda(r)],
  ["clarifications", async (r) => await publicClarifications(r)],
];

/** What each of those reads returns when the tender is not one a stranger may read. */
const NOTHING: Record<string, unknown> = {
  requests: null,
  pack_documents: [],
  pack_versions: [],
  addenda: [],
  clarifications: [],
};

withDb("what a reader with no account sees of an openly advertised, published tender", () => {
  it("serves the tender's public facts", async () => {
    expect(await publicTender(OPEN)).toEqual({
      id: OPEN,
      title: "Cold chain haulage",
      type: "RFQ",
      status: "open",
    });
  });

  /**
   * The effective set, and the *same* effective set the buyer is shown. Both readers run
   * `effectiveDocumentsOf`, because publication hashes this set: two statements that could drift
   * would leave the manifest root committing to a set that is not the one the public page shows.
   * `terms-v1.pdf` is absent from both because `terms-v2.pdf` supersedes it.
   */
  it("serves the effective documents, and the same ones the buyer sees", async () => {
    const mine = await publicPackDocuments(OPEN);
    expect(mine.map((d) => d.filename)).toEqual(["spec.pdf", "terms-v2.pdf"]);
    expect(mine).toEqual(await effectivePackDocuments(BUYER, ORG, OPEN));
  });

  it("serves the version history with its roots and deadlines", async () => {
    const versions = await publicPackVersions(OPEN);
    expect(versions.map((v) => v.ordinal)).toEqual([1, 2]);
    expect(versions[1]).toMatchObject({ manifestRoot: ROOT_2, deadlineAt: LATER });
    expect(versions).toEqual(await packVersions(BUYER, ORG, OPEN));
  });

  /**
   * The addendum history, which nothing could display before this task: `packVersions` returns
   * ordinals and roots and not the summary, and the summary is the only part of the instrument that
   * says what moved. Publication to the pack page is the spec's primary notification, so this is
   * the page's half of discharging it.
   */
  it("serves the addendum history with its numbers and summaries", async () => {
    expect(await publicAddenda(OPEN)).toEqual([
      { number: 1, summary: "The collection window moved to 06:00.", issuedAt: expect.any(Date) },
    ]);
    expect(await publicAddenda(OPEN)).toEqual(await addendaFor(BUYER, ORG, OPEN));
  });

  it("serves the bytes of a document, under the media type that was published", async () => {
    const file = await publicPackDocumentBytes(OPEN, DOC_SPEC);
    expect(file.filename).toBe("spec.pdf");
    expect(file.mediaType).toBe("application/pdf");
    expect(file.bytes.equals(SPEC_BYTES)).toBe(true);
  });
});

withDb("the disclosed register, and the answer that is not disclosed", () => {
  /**
   * The one test in this file that would be worth writing even if nothing else were: an undisclosed
   * answer is the buyer's private reply to one bidder, and the three-state register exists to stop
   * it reaching anybody before it reaches everybody.
   */
  it("serves the disclosed answer and not the undisclosed one", async () => {
    const register = await publicClarifications(OPEN);
    // The answers as *text*, asserted first and deliberately: the thing to prove is not that one
    // row came back but that a particular sentence did not, and a failure of this assertion prints
    // the undisclosed answer it served. The id comparison below would fail first and print ids.
    expect(register.map((e) => e.answer)).toEqual([DISCLOSED_ANSWER]);
    // And absent from the whole reply, so an undisclosed answer arriving through some other field
    // is a failure too.
    expect(JSON.stringify(register)).not.toContain(UNDISCLOSED_ANSWER);
    expect(register.map((e) => e.id)).toEqual([C_DISCLOSED]);
    // And the rows are there, read with privilege, so the absences above are the policy's doing.
    const all = await admin.query(
      "SELECT count(*) AS n FROM clarifications WHERE request_id = $1",
      [OPEN],
    );
    expect(Number(all.rows[0].n)).toBe(3);
  });

  /**
   * The question with no answer yet is withheld too, and that is the same term doing it: a question
   * nobody has answered is undisclosed by definition. Worth its own assertion because a reader of
   * the policy could reasonably expect "the questions are public and the answers are not".
   */
  it("withholds a question that has not been answered at all", async () => {
    const ids = (await publicClarifications(OPEN)).map((e) => e.id);
    expect(ids).not.toContain(C_ASKED);
    expect(ids).not.toContain(C_UNDISCLOSED);
  });

  /** The buyer still sees all three, including its own working answer. */
  it("leaves the buyer's own view of the register untouched", async () => {
    const buyers = await clarificationsFor(BUYER, ORG, OPEN);
    expect(buyers.map((e) => e.answer)).toEqual([DISCLOSED_ANSWER, UNDISCLOSED_ANSWER, null]);
  });
});

withDb("an invite-only tender is invisible to a reader with no account", () => {
  /**
   * The headline negative, and the reason `app.pack_is_public` has two terms. `invite_only`
   * defaults to true, so this fixture is every tender in this database: a gate on publication alone
   * would make all of them world-readable the moment they were published.
   */
  it("has rows in all five tables to be invisible about", async () => {
    expect(await seeded(SHUT)).toEqual({
      requests: 1,
      documents: 1,
      versions: 2,
      addenda: 1,
      disclosed: 1,
    });
  });

  for (const [table, read] of PUBLIC_READS) {
    it(`returns nothing from ${table}`, async () => {
      expect(await read(SHUT)).toEqual(NOTHING[table]);
    });
  }

  it("refuses the bytes of its documents", async () => {
    await expect(publicPackDocumentBytes(SHUT, DOC_SHUT)).rejects.toThrow(PackError);
  });

  /** Its invited supplier reads it exactly as before. The public term adds an audience, not a rule. */
  it("is still readable by the supplier it invited", async () => {
    expect(
      (await effectivePackDocuments(SUPPLIER, SUPPLIER_ORG, SHUT)).map((d) => d.filename),
    ).toEqual(["racking.pdf"]);
    expect(await packVersions(SUPPLIER, SUPPLIER_ORG, SHUT)).toHaveLength(2);
  });
});

withDb("an unpublished tender is invisible to a reader with no account", () => {
  /**
   * Openly advertised and not published, so only the second term refuses it. A draft pack is the
   * buyer's working set: there is no root, nobody has relied on anything, and 0022 draws deletion
   * around the same line. The answer is the same null as a tender that does not exist, because a
   * stranger must not learn that a tender is being prepared.
   */
  it("has rows to be invisible about, and no version", async () => {
    expect(await seeded(DRAFT)).toEqual({
      requests: 1,
      documents: 1,
      versions: 0,
      addenda: 0,
      disclosed: 1,
    });
  });

  for (const [table, read] of PUBLIC_READS) {
    it(`returns nothing from ${table}`, async () => {
      expect(await read(DRAFT)).toEqual(NOTHING[table]);
    });
  }

  it("refuses the bytes of its documents", async () => {
    await expect(publicPackDocumentBytes(DRAFT, DOC_DRAFT)).rejects.toThrow(PackError);
  });

  /**
   * Its disclosed clarification is withheld as well, which is the part a reader of the register's
   * own policy would not predict: 0024's term is about the *answer's* state, and this is the pack's.
   * A register disclosed before publication is a conversation about a tender nobody has been shown.
   */
  it("withholds even an answer it has disclosed", async () => {
    expect(JSON.stringify(await publicClarifications(DRAFT))).not.toContain(DRAFT_ANSWER);
  });
});

withDb("the download of one document of one tender", () => {
  /**
   * Both ids in the WHERE clause, and this is what they are for. The public route serves
   * `/tender/<request>/download/<document>` and then logs the download against `<request>`: a
   * document of another tender served under this url would be logged against the wrong buyer's
   * tender — permanently, because `pack_downloads` has no DELETE policy — or refused by the
   * composite foreign key *after* the bytes had been served, leaving a download outside the
   * notification scope an addendum has to reach.
   */
  it("refuses a document that belongs to another openly advertised tender", async () => {
    /*
     * `OPEN_TWO` and not `SHUT`, and the difference is the whole value of this test. A document of
     * the invite-only or the unpublished tender is hidden by `app.pack_is_public` whatever the
     * query says, so an assertion against one of those passes with the `request_id` term deleted —
     * which it did, until this fixture existed. Both tenders here are openly advertised and
     * published, so the pairing against `pack_documents_id_request` is the only thing left.
     */
    /*
     * The outcome is captured rather than asserted with `rejects`, for the reason the issuer test
     * gives: a run with the term deleted then prints the file it served — name and bytes — instead
     * of printing that a promise resolved. Both documents have real stored bytes, so there is no
     * storage fault standing in front of the rule either.
     */
    const served = (request: string, document: string) =>
      publicPackDocumentBytes(request, document).then(
        (f) => ({ filename: f.filename, bytes: f.bytes.toString() }),
        (e: Error) => ({ refused: e.message }),
      );
    expect(await served(OPEN, DOC_TWO)).toEqual({ refused: "no such pack document" });
    expect(await served(OPEN_TWO, DOC_SPEC)).toEqual({ refused: "no such pack document" });
    // Each under its own tender, to a reader with no account, bytes and all.
    expect(await served(OPEN_TWO, DOC_TWO)).toEqual({
      filename: "pallets.pdf",
      bytes: TWO_BYTES.toString(),
    });
    // And the pair really is wrong rather than the document missing: each is served under its own
    // tender, to a reader with no account.
    expect((await publicPackDocuments(OPEN_TWO)).map((d) => d.id)).toEqual([DOC_TWO]);
    expect((await publicPackDocuments(OPEN)).map((d) => d.id)).toContain(DOC_SPEC);
    // The hidden tenders are refused too, and for a different reason: the policy, not the pairing.
    await expect(publicPackDocumentBytes(OPEN, DOC_SHUT)).rejects.toThrow("no such pack document");
    await expect(publicPackDocumentBytes(OPEN, DOC_DRAFT)).rejects.toThrow("no such pack document");
  });

  /**
   * A superseded document stays downloadable: the property the whole binding rests on, and the
   * spec's own fourth testing bullet.
   *
   * ASSERTED AS BYTES, which is the difference from what this test used to do. It previously
   * asserted that the refusal was the *storage* one rather than a permission one — true, and it
   * only ever proved that the row was found. The property is that the file is still *served*, and
   * `terms-v1.pdf` is not in the effective set, carries no version's root, and appears on no page:
   * the only way to it is its own link. So the bytes are stored by the fixture now and the
   * assertion is that they come back, to a reader with no account, byte for byte.
   *
   * The first line is half the assertion and not a preamble: the document has to be absent from the
   * list and present at its link. A run where it is served *and* listed would mean supersession had
   * stopped working, and would pass a bytes-only test.
   */
  it("serves a superseded document to a reader with no account", async () => {
    expect((await publicPackDocuments(OPEN)).map((d) => d.id)).not.toContain(DOC_OLD);
    const served = await publicPackDocumentBytes(OPEN, DOC_OLD);
    expect({ filename: served.filename, bytes: served.bytes.toString() }).toEqual({
      filename: "terms-v1.pdf",
      bytes: OLD_BYTES.toString(),
    });
  });

  it("says one thing for every id it cannot serve", async () => {
    // Thunks and not promises: five promises created at once are five rejections in flight, and
    // node reports the ones awaited last as unhandled before the loop reaches them.
    const refusals = [
      () => publicPackDocumentBytes(OPEN, "not-a-uuid"),
      () => publicPackDocumentBytes("not-a-uuid", DOC_SPEC),
      () => publicPackDocumentBytes(OPEN, "cccccccc-0000-0000-0000-00000000ffff"),
      () => publicPackDocumentBytes(SHUT, DOC_SHUT),
      () => publicPackDocumentBytes(DRAFT, DOC_DRAFT),
    ];
    for (const refusal of refusals) {
      await expect(refusal()).rejects.toThrow("no such pack document");
    }
  });

  it("returns nothing for a request id that is not an id", async () => {
    expect(await publicTender("not-a-uuid")).toBeNull();
    expect(await publicPackDocuments("not-a-uuid")).toEqual([]);
    expect(await publicPackVersions("not-a-uuid")).toEqual([]);
    expect(await publicAddenda("not-a-uuid")).toEqual([]);
    expect(await publicClarifications("not-a-uuid")).toEqual([]);
  });
});

/**
 * The gate ignores `requests.status`, and that is a decision rather than an omission.
 *
 * A tender that is openly advertised, published and `cancelled` still serves its pack to a reader
 * with no account. The pack is the record of what bidders were asked to price and what their bids
 * answer, and a cancellation does not unmake that; withdrawing it would remove the basis on which
 * every bid was priced, which is the durability 0022 protects on the deletion side.
 *
 * AND THERE IS A STRONGER REASON THAN DURABILITY, which is why this suite exists rather than a
 * sentence in the migration: `status` IS BUYER-WRITABLE. `requests_owner_write` is `FOR ALL`,
 * `sealedrfq_app` holds `UPDATE` on every column of `requests`, and no trigger constrains the
 * transition at the database level. A `status` term in `app.pack_is_public` would therefore hand
 * the buying organisation a ONE-UPDATE SOFT-DELETE of a published public record — precisely the
 * move 0022 refuses for `DELETE`, re-admitted through a column nobody would think to guard. A gate
 * term is not the place to express a lifecycle that the writer of the row controls.
 *
 * So: no status term, and these tests are what somebody has to argue with before adding one. A
 * deliberate decision with no test is indistinguishable from an oversight six months from now.
 *
 * (The symmetric hole — `invite_only` is buyer-writable too, so a published public pack is
 * retractable by one UPDATE with no record — is real, is not this task's to close, and has been
 * sent to the whole-branch review. Nothing here guards it, deliberately.)
 */
withDb("a cancelled tender's published pack is still served", () => {
  it("serves the tender, and says it is cancelled rather than hiding it", async () => {
    expect(await publicTender(CANCELLED)).toEqual({
      id: CANCELLED,
      title: "Chilled storage",
      type: "RFQ",
      status: "cancelled",
    });
  });

  it("serves its documents and its version", async () => {
    expect((await publicPackDocuments(CANCELLED)).map((d) => d.filename)).toEqual(["chilled.pdf"]);
    expect((await publicPackVersions(CANCELLED)).map((v) => v.ordinal)).toEqual([1]);
  });

  /**
   * And the same holds for a `draft` status with a published pack, which is the other direction of
   * the same point: the pack's publication is what `app.pack_is_public` reads, and the request's
   * lifecycle column is not a second gate. `DRAFT` here is unpublished *and* `status = 'draft'`,
   * so this asserts which of the two is doing the refusing — the version, not the status.
   */
  it("refuses an unpublished tender for want of a version, not for its status", async () => {
    expect(await publicTender(DRAFT)).toBeNull();
    const { rows } = await admin.query("SELECT status FROM requests WHERE id = $1", [DRAFT]);
    expect(rows[0].status).toBe("draft");
    // The cancelled one has a version and is served; the draft one has none and is not. Same
    // status column in play, opposite outcomes, so the version is the discriminator.
    const versions = await admin.query(
      "SELECT request_id FROM pack_versions WHERE request_id = ANY($1) GROUP BY request_id",
      [[CANCELLED, DRAFT]],
    );
    expect(versions.rows.map((r) => r.request_id)).toEqual([CANCELLED]);
  });
});

/**
 * The rules 0026 states that no accessor can observe.
 *
 * Each is a claim about a policy term or a privilege rather than about a function, so these go
 * through `withTenant` with raw SQL — the closest thing to the statement somebody writes next year
 * without reading the migration.
 */
withDb("the policies and the grants, not the accessors", () => {
  /**
   * WHICH ROWS the public term admits, as a statement with no accessor's column list in front of it.
   *
   * ROWS AND NOT COLUMNS, and the distinction is a review finding rather than a nicety. This used
   * `SELECT *` and claimed in its docstring to fail "if a future column is granted on a table the
   * public term admits". It did the exact opposite, and it was proved on the live database: a
   * column added **and granted** leaves `SELECT *` working and the row counts unchanged, so the
   * test passed on the one change that widens the disclosure surface; a column added and **not**
   * granted makes `SELECT *` a `42501`, so it failed on the change that is safe. `SELECT *`
   * expands to every column and therefore needs the privilege on all of them — the same fact this
   * test already relied on for `clarifications`.
   *
   * So it names its columns, which makes it stable under both of those changes and leaves it
   * asserting one thing: the policy decides rows. The column surface is the next test, which is
   * written against the catalog because that is where a grant lives.
   */
  it("admits every pack table's rows for the open tender and none for the invite-only one", async () => {
    const counts = async (request: string) =>
      withTenant(null, null, async (q) => {
        const n = async (sql: string) => Number((await q.query(sql, [request])).rowCount);
        return {
          documents: await n(
            `SELECT id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type,
                    supersedes, created_at FROM pack_documents WHERE request_id = $1`,
          ),
          versions: await n(
            `SELECT id, request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash,
                    published_at, addendum_id FROM pack_versions WHERE request_id = $1`,
          ),
          addenda: await n(
            "SELECT id, request_id, org_id, number, summary, issued_at FROM addenda WHERE request_id = $1",
          ),
          clarifications: await n(
            `SELECT id, request_id, question, asked_at, answer, answered_at, published_at,
                    addendum_id FROM clarifications WHERE request_id = $1`,
          ),
        };
      });
    expect(await counts(OPEN)).toEqual({
      documents: 3,
      versions: 2,
      addenda: 1,
      clarifications: 1,
    });
    expect(await counts(SHUT)).toEqual({
      documents: 0,
      versions: 0,
      addenda: 0,
      clarifications: 0,
    });
    expect(await counts(DRAFT)).toEqual({
      documents: 0,
      versions: 0,
      addenda: 0,
      clarifications: 0,
    });
  });

  /**
   * THE TRIPWIRE ON THE DISCLOSURE SURFACE ITSELF, and the one to read before any other test here.
   *
   * A policy admits a row and a row admits every column the role holds, so what a stranger can
   * reach is not what the accessors select — it is the `SELECT` grants on the four tables the public
   * terms admit. That is a fact about the catalog, so it is asserted against the catalog: the lists
   * below are the whole stranger-reachable column surface of this system, and the day somebody adds
   * a column to one of these tables **and grants it**, this test fails and names the table.
   *
   * Written this way round because the previous attempt was inverted. A `SELECT *` probe alarms
   * when a new column is *not* granted — the safe case — and passes when it is, which is the leak.
   * This one does the reverse, and the report's §F1 mutates it both ways to show it.
   *
   * ASKED AS A PRIVILEGE QUESTION AND NOT AS A GRANTEE QUESTION, which is the second thing this
   * test got wrong. It read `information_schema.column_privileges WHERE grantee = 'sealedrfq_app'`,
   * so it answered "was this column granted to that name?" when the question it exists to ask is
   * "can the application role read this column?". Those differ: a `GRANT SELECT (col) … TO PUBLIC`
   * is readable by `sealedrfq_app` — privilege checks resolve through `PUBLIC` — and appears under
   * the grantee `PUBLIC`, so the old form would have passed while a stranger-reachable column had
   * been added. `has_column_privilege` is the predicate that cannot miss it: it resolves `PUBLIC`,
   * role membership, table-level grants and ownership, which is every path by which that role could
   * come to read a column. The report's §F8 adds the column `TO PUBLIC` and shows the difference.
   *
   * `requests` is deliberately absent from the four lists: no public term admits a row of it (see
   * the next test), so its table-wide grant from 0002 is not part of this surface, and that is the
   * whole reason `app.public_tender` exists. It appears at the bottom instead, as the one table for
   * which the table-wide predicate is *true* — which keeps that assertion from being vacuous.
   *
   * Two absences are asserted by name rather than left to the list comparison, because they are the
   * two columns whose withholding is an argument somebody might undo on purpose:
   * `clarifications.asked_by_org` (0024, the asker's anonymity) and `addenda.issued_by` (0026, the
   * person who signed the instrument).
   */
  it("reaches exactly these columns, on exactly these tables, and no others", async () => {
    /*
     * Every column of the table that `sealedrfq_app` can SELECT, by any route. Driven from
     * `information_schema.columns` so a column the role cannot reach is still *considered* — the
     * predicate is evaluated per column that exists, not per row of a grant table, so there is no
     * grantee, no privilege_type and no `PUBLIC` for it to miss.
     */
    const reachable = async (table: string) => {
      const { rows } = await admin.query<{ column_name: string }>(
        `SELECT c.column_name
           FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.table_name = $1
            AND has_column_privilege('sealedrfq_app', ('public.' || $1)::regclass,
                                     c.column_name, 'SELECT')
          ORDER BY c.column_name`,
        [table],
      );
      return rows.map((r) => r.column_name);
    };

    expect(await reachable("pack_documents")).toEqual([
      "byte_size",
      "content_sha256",
      "created_at",
      "filename",
      "id",
      "kind",
      "media_type",
      "org_id",
      "request_id",
      "supersedes",
    ]);
    expect(await reachable("pack_versions")).toEqual([
      "addendum_id",
      "deadline_at",
      "id",
      "manifest_root",
      "ordinal",
      "org_id",
      "published_at",
      "request_id",
      "rubric_hash",
    ]);
    expect(await reachable("addenda")).toEqual([
      "id",
      "issued_at",
      "number",
      "org_id",
      "request_id",
      "summary",
    ]);
    expect(await reachable("clarifications")).toEqual([
      "addendum_id",
      "answer",
      "answered_at",
      "asked_at",
      "id",
      "published_at",
      "question",
      "request_id",
    ]);

    expect(await reachable("addenda")).not.toContain("issued_by");
    expect(await reachable("clarifications")).not.toContain("asked_by_org");

    /*
     * And none of the four may be SELECT-able as a whole table, which is the rule 0008, 0017, 0021,
     * 0023, 0024 and 0025 establish. A table-level `SELECT` would satisfy every list above today —
     * it expands to exactly the current columns — and would then enrol every future column
     * automatically, which is the failure this test exists to catch one step earlier.
     *
     * `has_table_privilege` again rather than a grantee filter, and for the same reason plus one
     * more: it is false for a table carrying only column-level grants (checked — `addenda` returns
     * false today), so it distinguishes the two kinds of grant, which is the distinction the rule is
     * about.
     */
    const tableWide = async (table: string) => {
      const { rows } = await admin.query<{ whole: boolean }>(
        "SELECT has_table_privilege('sealedrfq_app', ('public.' || $1)::regclass, 'SELECT') AS whole",
        [table],
      );
      return rows[0].whole;
    };
    for (const table of ["pack_documents", "pack_versions", "addenda", "clarifications"]) {
      expect({ table, grantedWholeTable: await tableWide(table) }).toEqual({
        table,
        grantedWholeTable: false,
      });
    }

    /*
     * And `requests` is the control: 0002's blanket grant is still on it, so the predicate above
     * returns *true* for exactly one table in this schema's pack area. Without this assertion the
     * four above could pass because `has_table_privilege` had been misspelled into something that
     * is false for everything.
     */
    expect(await tableWide("requests")).toBe(true);
  });

  /**
   * A TRIPWIRE, and the one a reviewer should read twice.
   *
   * 0026 deliberately gives `requests` **no** public policy, and reaches the tender's public facts
   * through `app.public_tender` instead. Two reasons, either sufficient: that table's SELECT is
   * still granted table-wide by 0002, so a policy admitting a row would publish every column it has
   * and every column a later migration adds; and `visibleRequests` reads it with no WHERE clause at
   * all, so a permissive policy there would put every openly-advertised tender into every signed-in
   * organisation's inbox.
   *
   * If somebody adds that policy, this test fails and the paragraph above is what they should read.
   * That is the intended way for it to die.
   */
  it("shows a reader with no account no row of `requests`, not even the open tender's", async () => {
    const direct = await withTenant(null, null, (q) =>
      q.query("SELECT id FROM requests WHERE id = $1", [OPEN]),
    );
    expect(direct.rowCount).toBe(0);
    // And the facts still arrive, through the function that can name four columns.
    const viaFunction = await withTenant(null, null, (q) =>
      q.query("SELECT title FROM app.public_tender($1)", [OPEN]),
    );
    expect(viaFunction.rows).toEqual([{ title: "Cold chain haulage" }]);
  });

  /**
   * THE OTHER HALF OF THE `requests` ARGUMENT: `app.public_tender`'s column list.
   *
   * The safety of reaching `requests` through a definer function instead of a policy rests entirely
   * on that function naming four columns. Nothing asserted the list: the accessor selects
   * `id, title, type, status` by name and the test above selects only `title`, so widening the
   * function to `r.*`, or adding `org_id`, `created_at` or `parent_rfi_id` to its `RETURNS TABLE`,
   * would publish those columns with no test failing. A `DROP FUNCTION` being needed for a
   * signature change is friction, not a guard.
   *
   * Asserted twice, because the two assertions fail at different times. The served row's keys fail
   * for a function that returns a wider row *and has a row to return*; the catalog's declared
   * result fails for the widened declaration whether or not any tender satisfies the gate, which is
   * the state this database was in for most of its life.
   *
   * If a fifth column is ever to be served, the question to answer first is the one in 0026's
   * column list: may a stranger see it? `org_id` is the interesting case and it is answered there.
   */
  it("serves exactly four columns of a tender, and declares exactly those four", async () => {
    // The declaration first, because it is the assertion that holds in a database where no tender
    // satisfies the gate — which is the state this one was in for most of its life, and the state
    // any fresh database starts in.
    const { rows } = await admin.query<{ result: string }>(
      `SELECT pg_get_function_result(p.oid) AS result
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND p.proname = 'public_tender'`,
    );
    expect(rows.map((r) => r.result)).toEqual([
      "TABLE(id uuid, title text, type request_type, status request_status)",
    ]);

    // And the row as a stranger receives it, which is what the declaration is a claim about.
    const served = await withTenant(null, null, (q) =>
      q.query("SELECT * FROM app.public_tender($1)", [OPEN]),
    );
    expect(served.rows).toHaveLength(1);
    expect(Object.keys(served.rows[0]).sort()).toEqual(["id", "status", "title", "type"]);
  });

  /** The other half of that tripwire, as the feature it protects rather than as a policy. */
  it("keeps an openly advertised tender out of an unrelated organisation's inbox", async () => {
    const theirs = await visibleRequests(STRANGER, STRANGER_ORG);
    expect(theirs.map((r) => r.id)).toEqual([]);
    const buyers = await visibleRequests(BUYER, ORG);
    expect(buyers.map((r) => r.id).sort()).toEqual([OPEN, SHUT, DRAFT, OPEN_TWO, CANCELLED].sort());
  });

  /**
   * `addenda.issued_by` is the id of the person who signed the instrument, and 0026 withdraws SELECT
   * on it from the application role — because the public term admits rows of this table and a policy
   * cannot admit a row column by column. The privilege is checked before row-level security, so this
   * refuses for the buyer too, which is the cost 0026 accepts and states.
   */
  it("refuses the application role any read of an addendum's issuer", async () => {
    /*
     * The outcome is captured rather than asserted with `rejects`, so that a run with the grant
     * restored prints the rows it served — the issuer's user id — instead of printing the shape of
     * a resolved promise. A proof that a forbidden read is refused has to be able to show the read
     * succeeding when the rule is removed.
     */
    const read = (userId: string | null, orgId: string | null) =>
      withTenant(userId, orgId, (q) => q.query("SELECT issued_by FROM addenda")).then(
        (r) => r.rows,
        (e: { code?: string }) => ({ refused: e.code }),
      );
    expect(await read(null, null)).toEqual({ refused: "42501" });
    expect(await read(BUYER, ORG)).toEqual({ refused: "42501" });
    // The record itself is intact, read with privilege.
    const { rows } = await admin.query("SELECT issued_by FROM addenda WHERE id = $1", [
      ADDENDUM_OPEN,
    ]);
    expect(rows[0].issued_by).toBe(BUYER);
  });

  /**
   * The brief's standing rule, re-asserted here because this migration is the one that could have
   * broken it: 0024 withholds `clarifications.asked_by_org` from the role entirely, and a public
   * term that admits a disclosed row must not become the reason somebody grants it.
   */
  it("still refuses the application role any read of who asked a question", async () => {
    await expect(
      withTenant(null, null, (q) => q.query("SELECT asked_by_org FROM clarifications")),
    ).rejects.toMatchObject({ code: "42501" });
  });

  /**
   * The public terms are `FOR SELECT`. A reader with no account reads and writes nothing — the one
   * sessionless write in this schema is `recordDownload`, which 0025 gates on publication alone and
   * argues for at length, and nothing 0026 adds widens that.
   */
  it("gives a reader with no account no way to write to any pack table", async () => {
    const refused: Array<[string, unknown[]]> = [
      // No UPDATE or DELETE privilege on either table at all: 0021 granted SELECT and INSERT
      // columns and nothing else, and a privilege is checked before a policy.
      ["UPDATE pack_documents SET filename = 'forged.pdf' WHERE id = $1", [DOC_SPEC]],
      ["DELETE FROM pack_versions WHERE request_id = $1", [OPEN]],
      // Privilege granted, policy refuses: `addenda_owner_write` and `clarifications_asker_write`
      // both name `app.active_org()`, which is NULL here, so the row violates the policy.
      [
        "INSERT INTO addenda (request_id, org_id, number, summary, issued_by) VALUES ($1, $2, 9, 'forged', $3)",
        [OPEN, ORG, BUYER],
      ],
      [
        "INSERT INTO clarifications (id, request_id, asked_by_org, question) VALUES (gen_random_uuid(), $1, $2, 'forged')",
        [OPEN, ORG],
      ],
    ];
    for (const [sql, params] of refused) {
      await expect(withTenant(null, null, (q) => q.query(sql, params))).rejects.toMatchObject({
        code: expect.stringMatching(/^42501$/),
      });
    }

    /*
     * And the one that is not an error, which is the finding rather than an inconvenience.
     * `clarifications` grants UPDATE on three columns and `clarifications_owner_answers` filters
     * which rows an UPDATE may see, so an anonymous UPDATE is not refused — it matches no row and
     * reports `UPDATE 0`. A test that expected a rejection here would have been a test that passed
     * because `expect(...).rejects` was pointed at the wrong statement; the rule is "nothing
     * changed", so that is what is asserted.
     */
    const update = await withTenant(null, null, (q) =>
      q.query("UPDATE clarifications SET answer = 'forged' WHERE id = $1", [C_DISCLOSED]),
    );
    expect(update.rowCount).toBe(0);
    const { rows: answer } = await admin.query("SELECT answer FROM clarifications WHERE id = $1", [
      C_DISCLOSED,
    ]);
    expect(answer[0].answer).toBe(DISCLOSED_ANSWER);
    // Nothing moved, read with privilege.
    const { rows } = await admin.query("SELECT filename FROM pack_documents WHERE id = $1", [
      DOC_SPEC,
    ]);
    expect(rows[0].filename).toBe("spec.pdf");
    expect(await seeded(OPEN)).toEqual({
      requests: 1,
      documents: 3,
      versions: 2,
      addenda: 1,
      disclosed: 1,
    });
  });
});

/**
 * A published public record cannot be withdrawn by one UPDATE — migration 0027's trigger.
 *
 * WHAT THIS DEFENDS. `app.pack_is_public`'s first term is `invite_only = false`, and
 * `requests.invite_only` is buyer-writable: `requests_owner_write` is FOR ALL and `sealedrfq_app`
 * holds a table-wide UPDATE. So before 0027 one statement by any member of the owning organisation
 * made this tender's pack page answer 404 — and a 404 there is this system's deliberate answer for
 * *no such tender*, which is why the publish flow refuses to write `metadataURI` for a tender this
 * gate would not admit. After Task 12 that url is in contract storage, attached to escrowed money
 * and not editable, so the retraction makes the chain say "no such tender" about a tender that is
 * real, published and funded.
 *
 * It is the same argument 0026 makes for leaving `requests.status` out of the gate, applied to the
 * column the gate is actually built on.
 *
 * Asserted as a statement through the application role rather than through an accessor, because
 * nothing in `packages/db` writes this column at all: the rule is about what the *next* writer can
 * do, which is the shape the other migration-level proofs in this file take.
 */
withDb("a published open tender cannot be closed back up", () => {
  const retract = (request: string) =>
    withTenant(BUYER, ORG, (q) =>
      q.query("UPDATE requests SET invite_only = true WHERE id = $1", [request]),
    );
  const inviteOnly = async (request: string) => {
    const { rows } = await admin.query("SELECT invite_only FROM requests WHERE id = $1", [request]);
    return rows[0].invite_only as boolean;
  };

  it("refuses the retraction, and the pack stays served", async () => {
    // `restrict_violation`, the code 0022 and 0024 already use for a refusal by evidence rather
    // than by privilege: the owning organisation holds every privilege this statement needs.
    await expect(retract(OPEN)).rejects.toMatchObject({ code: "23001" });
    expect(await inviteOnly(OPEN)).toBe(false);
    // The point of the rule rather than the rule itself: the page a stranger reads is still there.
    expect(await publicTender(OPEN)).toMatchObject({ id: OPEN });
    expect((await publicPackDocuments(OPEN)).length).toBeGreaterThan(0);
  });

  /**
   * A draft is still the buyer's own. Nobody has been shown a root, 0022 still lets the whole
   * request be deleted, and the pack page already serves nobody — so closing it up withdraws
   * nothing. "Has a version" *is* "is published", the discriminator 0022, 0025 and 0026 all use.
   */
  it("allows it while the pack is unpublished", async () => {
    await retract(DRAFT);
    expect(await inviteOnly(DRAFT)).toBe(true);
  });

  /** Only one direction is frozen. Opening a tender up widens an audience and falsifies nothing. */
  it("allows a published invite-only tender to be opened up", async () => {
    await withTenant(BUYER, ORG, (q) =>
      q.query("UPDATE requests SET invite_only = false WHERE id = $1", [SHUT]),
    );
    expect(await inviteOnly(SHUT)).toBe(false);
    expect(await publicTender(SHUT)).toMatchObject({ id: SHUT });
  });

  /**
   * THE REASON THIS IS A TRIGGER AND NOT A POLICY TERM, asserted rather than argued.
   *
   * A policy cannot see what changed: USING is evaluated against the old row and WITH CHECK against
   * the new one, and neither expression can name the other. The closest a policy gets is a WITH
   * CHECK over the new row alone — `NOT (invite_only AND app.pack_is_published(id))` — and these two
   * statements are what it would have cost. `invite_only` defaults to true and nothing in the
   * application sets it false, so *every* published tender in this database is invite-only and
   * published: such a term would refuse every UPDATE to every one of them, and closing a tender
   * would fail. A trigger sees `OLD` and `NEW`, and a transition is the only form this rule has.
   */
  it("leaves every other update to a published tender alone, invite-only ones included", async () => {
    await withTenant(BUYER, ORG, (q) =>
      q.query("UPDATE requests SET status = 'closed' WHERE id = $1", [OPEN]),
    );
    await withTenant(BUYER, ORG, (q) =>
      q.query("UPDATE requests SET status = 'closed' WHERE id = $1", [SHUT]),
    );
    const { rows } = await admin.query(
      "SELECT id, status, invite_only FROM requests WHERE id = ANY($1) ORDER BY id",
      [[OPEN, SHUT]],
    );
    expect(rows).toEqual([
      { id: OPEN, status: "closed", invite_only: false },
      { id: SHUT, status: "closed", invite_only: true },
    ]);
    // And a closed tender's pack is still served, which 0026 decided on purpose.
    expect(await publicTender(OPEN)).toMatchObject({ id: OPEN, status: "closed" });
  });
});

/**
 * The accessors cannot be made to act as a session.
 *
 * Two claims, and they are different. The first is behavioural: these functions take no user and no
 * organisation, so arguments that look like one are inert — nothing changes when a real buyer's
 * user id and organisation id are passed to them, and in particular an invite-only tender does not
 * become readable when the id of the organisation that owns it is handed over. The chosen answer is
 * **inert, and proved inert**, rather than a refusal: an `arguments.length` guard would refuse the
 * fourth caller who passed an options object and would say nothing about the real risk, which is
 * not an extra argument but a session.
 *
 * The second is structural, and it is the one that actually holds: every transaction this module
 * opens is `withTenant(null, null)`, written with two literal nulls, so there is no path through
 * any of these functions that sets `app.current_user_id` or `app.current_org_id` to anything.
 */
withDb("the sessionless accessors are sessionless", () => {
  it("ignores a user id and an organisation id handed to it anyway", async () => {
    type Loose = (...args: unknown[]) => Promise<unknown>;
    const smuggle = async (fn: unknown, request: string) =>
      (fn as Loose)(request, BUYER, ORG, { userId: BUYER, orgId: ORG });

    expect(await smuggle(publicTender, OPEN)).toEqual(await publicTender(OPEN));
    expect(await smuggle(publicPackVersions, OPEN)).toEqual(await publicPackVersions(OPEN));
    expect(await smuggle(publicAddenda, OPEN)).toEqual(await publicAddenda(OPEN));
    expect(await smuggle(publicClarifications, OPEN)).toEqual(await publicClarifications(OPEN));

    // The invite-only tender is owned by `ORG` and `BUYER` is its administrator, so this is the
    // strong form: the credentials that *would* read it are handed over and it stays invisible.
    expect(await smuggle(publicTender, SHUT)).toBeNull();
    expect(await smuggle(publicPackDocuments, SHUT)).toEqual([]);
    expect(await smuggle(publicPackVersions, SHUT)).toEqual([]);
    expect(await smuggle(publicAddenda, SHUT)).toEqual([]);
    expect(await smuggle(publicClarifications, SHUT)).toEqual([]);
    // And the second argument of the one function that has one is a document id, not a session.
    await expect(
      (publicPackDocumentBytes as unknown as Loose)(SHUT, DOC_SHUT, BUYER, ORG),
    ).rejects.toThrow(PackError);
  });

  /**
   * The structural claim, asserted against the source because no behaviour can show it. A sixth
   * accessor added with `withTenant(userId, orgId, …)` would be an org-scoped read living in the
   * file whose whole premise is that every read in it is anonymous, and nothing else in this suite
   * would notice.
   */
  it("opens every one of its transactions with no user and no organisation", async () => {
    // Comments stripped first, because this file's own docstring names the pattern in prose and a
    // count that included prose would be a count of how often the right thing was *said*.
    const source = readFileSync(join(process.cwd(), "src", "publicPack.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    const opened = source.match(/withTenant\(/g) ?? [];
    const anonymous = source.match(/withTenant\(null, null,/g) ?? [];
    expect(opened.length).toBeGreaterThanOrEqual(6);
    expect(anonymous.length).toBe(opened.length);
  });
});
