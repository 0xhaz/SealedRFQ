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

const DOC_SPEC = "cccccccc-0000-0000-0000-00000000000a";
const DOC_OLD = "cccccccc-0000-0000-0000-00000000000b";
const DOC_NEW = "cccccccc-0000-0000-0000-00000000000c";
const DOC_SHUT = "cccccccc-0000-0000-0000-00000000000d";
const DOC_DRAFT = "cccccccc-0000-0000-0000-00000000000e";
const DOC_TWO = "cccccccc-0000-0000-0000-00000000000f";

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
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const SPEC_SHA = sha(SPEC_BYTES);
const TWO_SHA = sha(TWO_BYTES);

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
    INSERT INTO requests (id, org_id, type, status, title, invite_only) VALUES
      ('${OPEN}','${ORG}','RFQ','open','Cold chain haulage', false),
      ('${SHUT}','${ORG}','RFQ','open','Warehouse racking', true),
      ('${DRAFT}','${ORG}','RFQ','draft','Forklift maintenance', false),
      ('${OPEN_TWO}','${ORG}','RFQ','open','Pallet supply', false);
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${OPEN}','${SUPPLIER_ORG}'), ('${SHUT}','${SUPPLIER_ORG}');
    INSERT INTO pack_documents
      (id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type, supersedes)
      VALUES
      ${doc(DOC_SPEC, OPEN, "spec.pdf", SPEC_SHA)},
      ${doc(DOC_OLD, OPEN, "terms-v1.pdf", "b".repeat(64))},
      ${doc(DOC_NEW, OPEN, "terms-v2.pdf", "c".repeat(64), DOC_OLD)},
      ${doc(DOC_SHUT, SHUT, "racking.pdf", "d".repeat(64))},
      ${doc(DOC_DRAFT, DRAFT, "forklift.pdf", "e".repeat(64))},
      ${doc(DOC_TWO, OPEN_TWO, "pallets.pdf", TWO_SHA)};
    INSERT INTO addenda (id, request_id, org_id, number, summary, issued_by) VALUES
      ('${ADDENDUM_OPEN}','${OPEN}','${ORG}',1,'The collection window moved to 06:00.','${BUYER}'),
      ('${ADDENDUM_SHUT}','${SHUT}','${ORG}',1,'The racking depth changed.','${BUYER}');
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${OPEN}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL),
      ('${OPEN}','${ORG}',2,'${ROOT_2}','${LATER.toISOString()}','${RUBRIC}','${ADDENDUM_OPEN}'),
      ('${SHUT}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL),
      ('${SHUT}','${ORG}',2,'${ROOT_2}','${LATER.toISOString()}','${RUBRIC}','${ADDENDUM_SHUT}'),
      ('${OPEN_TWO}','${ORG}',1,'${ROOT_1}','${DEADLINE.toISOString()}','${RUBRIC}', NULL);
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
  it("returns nothing from any of the five tables", async () => {
    expect(await seeded(SHUT)).toEqual({
      requests: 1,
      documents: 1,
      versions: 2,
      addenda: 1,
      disclosed: 1,
    });
    expect(await publicTender(SHUT)).toBeNull();
    expect(await publicPackDocuments(SHUT)).toEqual([]);
    expect(await publicPackVersions(SHUT)).toEqual([]);
    expect(await publicAddenda(SHUT)).toEqual([]);
    expect(await publicClarifications(SHUT)).toEqual([]);
  });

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
  it("returns nothing from any of the five tables", async () => {
    expect(await seeded(DRAFT)).toEqual({
      requests: 1,
      documents: 1,
      versions: 0,
      addenda: 0,
      disclosed: 1,
    });
    expect(await publicTender(DRAFT)).toBeNull();
    expect(await publicPackDocuments(DRAFT)).toEqual([]);
    expect(await publicPackVersions(DRAFT)).toEqual([]);
    expect(await publicAddenda(DRAFT)).toEqual([]);
    expect(await publicClarifications(DRAFT)).toEqual([]);
  });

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

  /** A superseded document stays downloadable: the property the whole binding rests on. */
  it("serves a superseded document to a reader with no account", async () => {
    expect((await publicPackDocuments(OPEN)).map((d) => d.id)).not.toContain(DOC_OLD);
    // `terms-v1.pdf`'s bytes were never stored by this fixture, so the refusal here must be the
    // storage one and not a permission one — which is itself the assertion: the row was found.
    await expect(publicPackDocumentBytes(OPEN, DOC_OLD)).rejects.toThrow(
      /stored file for that pack document could not be read/,
    );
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
 * The rules 0026 states that no accessor can observe.
 *
 * Each is a claim about a policy term or a privilege rather than about a function, so these go
 * through `withTenant` with raw SQL — the closest thing to the statement somebody writes next year
 * without reading the migration.
 */
withDb("the policies and the grants, not the accessors", () => {
  /**
   * The public term as a statement, with no accessor's column list in front of it. `SELECT *` here
   * is deliberate: it asks for every column the role holds, so it fails if a future column is
   * granted table-wide on a table the public term admits.
   */
  it("admits every pack table's rows for the open tender and none for the invite-only one", async () => {
    const counts = async (request: string) =>
      withTenant(null, null, async (q) => {
        const n = async (sql: string) => Number((await q.query(sql, [request])).rowCount);
        return {
          documents: await n("SELECT * FROM pack_documents WHERE request_id = $1"),
          versions: await n("SELECT * FROM pack_versions WHERE request_id = $1"),
          addenda: await n(
            "SELECT id, request_id, org_id, number, summary, issued_at FROM addenda WHERE request_id = $1",
          ),
          // Every column this role holds on `clarifications`, which is not `*`: `asked_by_org` is
          // granted to nobody (0024), so `SELECT *` here is a `42501` rather than a row count —
          // which is its own small proof, asserted properly two tests below.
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

  /** The other half of that tripwire, as the feature it protects rather than as a policy. */
  it("keeps an openly advertised tender out of an unrelated organisation's inbox", async () => {
    const theirs = await visibleRequests(STRANGER, STRANGER_ORG);
    expect(theirs.map((r) => r.id)).toEqual([]);
    const buyers = await visibleRequests(BUYER, ORG);
    expect(buyers.map((r) => r.id).sort()).toEqual([OPEN, SHUT, DRAFT, OPEN_TWO].sort());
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
