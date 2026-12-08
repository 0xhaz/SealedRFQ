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
 * public read of the second or the third must return *zero rows* from every table.
 *
 * AND SINCE 0031, WHAT "EVERY TABLE" MEANS IS NARROWER THAN THIS FILE ONCE ASSUMED. The documents
 * and the clarification register moved behind registration, so 0026's four public terms are two:
 * `pack_versions_public_pack` and `addenda_public_pack` survive, `pack_documents_public_pack` and
 * `clarifications_public_pack` are gone, and the sessionless accessors over those two tables are
 * gone with them. The block at the bottom of this file — "the documents and the register move behind
 * registration" — is that rule and its mutation proof; everything above it is the notice, which did
 * not change.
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

const { publicAddenda, publicChainTenders, publicPackVersions, publicTender } = await import(
  "../src/publicPack.js",
);
const { PackError, addendaFor, effectivePackDocuments, packDocumentBytes, packVersions } =
  await import("../src/packs.js");
const { clarificationsFor } = await import("../src/packClarifications.js");
const { registerInterest } = await import("../src/participation.js");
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
    INSERT INTO chain_tenders
      (request_id, org_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash) VALUES
      ('${OPEN}','${ORG}','eip155',5042002,'0x${"ab".repeat(20)}',7,NULL,'0x${"cd".repeat(32)}'),
      ('${SHUT}','${ORG}','eip155',5042002,'0x${"ef".repeat(20)}',8,NULL,'0x${"12".repeat(32)}');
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
 * The sessionless reads of one tender, as one value per table.
 *
 * Each table gets its own `it` below rather than three assertions in one, and that is the fix for a
 * review finding: three `expect`s in a row stop at the first failure, so a transcript of the
 * invite-only case could only ever report `publicTender` and said nothing about `publicAddenda`.
 * Named per table so a regression names the table that regressed.
 */
const PUBLIC_READS: Array<[string, (request: string) => Promise<unknown>]> = [
  ["requests", async (r) => await publicTender(r)],
  ["pack_versions", async (r) => await publicPackVersions(r)],
  ["addenda", async (r) => await publicAddenda(r)],
  /*
   * ADDED BY 0040, AND ADDED HERE RATHER THAN IN A TEST OF ITS OWN so that every negative case this
   * file already states applies to it without anybody remembering to extend them: the invite-only
   * tender, the unpublished one, the malformed id and the id nothing matches are all asserted below
   * by iteration. A public read of `chain_tenders` is the first one that leads somewhere off this
   * platform — to a buyer's wallet address — so it is the last one that should rely on a reviewer
   * noticing a gap.
   */
  ["chain_tenders", async (r) => await publicChainTenders(r)],
];

/** What each of those reads returns when the tender is not one a stranger may read. */
const NOTHING: Record<string, unknown> = {
  requests: null,
  pack_versions: [],
  addenda: [],
  chain_tenders: [],
};

/**
 * The two tables a reader with no account may not reach at all, as raw statements.
 *
 * `PUBLIC_READS` above is a list of accessors and there are no accessors for these two any more, so
 * the gated tables are asserted as SQL under `withTenant(null, null)` instead — which is also the
 * stronger form, because it is the statement somebody writes next year without reading 0031. The
 * columns are named rather than `*` for the reason the grant tripwire below gives: `SELECT *` needs
 * the privilege on every column, so it fails on a column added *without* a grant — the safe change —
 * and passes on one added *with* one.
 */
const GATED_READS: Array<[string, string]> = [
  [
    "pack_documents",
    "SELECT id, request_id, filename, content_sha256 FROM pack_documents WHERE request_id = $1",
  ],
  [
    "clarifications",
    "SELECT id, question, answer, published_at FROM clarifications WHERE request_id = $1",
  ],
];

withDb("what a reader with no account sees of an openly advertised, published tender", () => {
  it("serves the tender's public facts", async () => {
    expect(await publicTender(OPEN)).toEqual({
      id: OPEN,
      title: "Cold chain haulage",
      description: "Refrigerated haulage, Rotterdam to Lyon, weekly.",
      type: "RFQ",
      status: "open",
    });
  });

  /**
   * THE ON-CHAIN TENDER BEHIND THE NOTICE (0040), AND THE COLUMN IT MUST NOT CARRY.
   *
   * Why a stranger may see this at all: the notice shows the buying organisation's own settlement
   * record — whether they accept milestones or let the clock pay — and that record is keyed by
   * address, because the chain is. The notice has no address without this. Publishing it withholds
   * nothing: `RFQCreated` carries the buyer's address on a public chain and any reader can index it
   * themselves, so leaving it off would not protect the buyer, only make the platform look as
   * though it were shielding them.
   *
   * `org_id` IS THE ASSERTION THAT MATTERS. `chain_tenders` is granted table-wide by 0018, so a
   * permissive SELECT policy would have published the buying organisation's internal identifier
   * alongside the link, and would publish whatever a later migration adds without anybody revisiting
   * the decision. 0040 is a definer function naming six columns for exactly that reason, and a
   * `toEqual` is what keeps the seventh from arriving quietly.
   */
  it("serves the on-chain tender, and not the buying organisation's id", async () => {
    const links = await publicChainTenders(OPEN);
    expect(links).toEqual([
      {
        requestId: OPEN,
        chainNamespace: "eip155",
        chainId: 5042002,
        registry: `0x${"ab".repeat(20)}`,
        rfqId: 7n,
        tenderId: null,
        txHash: `0x${"cd".repeat(32)}`,
      },
    ]);
    expect(Object.keys(links[0])).not.toContain("orgId");
  });

  /**
   * A uint256 THAT WOULD NOT SURVIVE A DOUBLE. `rfq_id` is `numeric` precisely so an id above 2^63
   * is stored rather than rounded, and `tender_id` is a `bigint`; both arrive from pg as strings, so
   * the reader has to build BigInts and not Numbers. An id past 2^53 parsed as a double lands on a
   * neighbouring tender, and the evidence page would then be about the wrong one.
   */
  it("carries a uint256 rfq id without rounding it onto its neighbour", async () => {
    const big = (1n << 200n) + 1n;
    await admin.query(
      `UPDATE chain_tenders SET rfq_id = $1 WHERE request_id = $2`,
      [big.toString(), OPEN],
    );
    expect((await publicChainTenders(OPEN))[0].rfqId).toBe(big);
    await admin.query(`UPDATE chain_tenders SET rfq_id = 7 WHERE request_id = $1`, [OPEN]);
  });

  /**
   * THE DESCRIPTION IS THE REASON THE NOTICE EXISTS, so it gets an assertion of its own rather than
   * living only inside the equality above.
   *
   * The access model puts "Request: type, title, **description**, category, region, deadline" in the
   * public column with its own justification — "A supplier must be able to tell whether a tender is
   * for them before spending anything" — and a title cannot do that: "Cold chain haulage" does not
   * say refrigerated, does not say Rotterdam to Lyon, and does not say weekly. 0028 created the
   * column and said publishing it "is a separate, deliberate act"; 0032 is that act, and this is the
   * test that act is for.
   *
   * Named separately from the equality because the two fail for different edits. The equality fails
   * if the shape changes at all, in either direction; this one fails only if the one field a stranger
   * decides on stops arriving — which is the regression a later migration narrowing the function's
   * column list would cause, and the one whose failure message should say what was lost.
   */
  it("carries the description a stranger needs to decide", async () => {
    expect((await publicTender(OPEN))?.description).toContain("Refrigerated haulage");
    expect((await publicTender(OPEN))?.description).toContain("Rotterdam to Lyon");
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

  /**
   * And the documents are NOT part of it, which is 0031. Asserted here, inside the block about what
   * an openly advertised published tender serves to a stranger, because this is the block a reader
   * goes to for that question — the mutation proof is at the bottom of the file.
   */
  it("serves no document and no answer, on the one tender it serves everything else of", async () => {
    for (const [table, sql] of GATED_READS) {
      const rows = await withTenant(null, null, (q) => q.query(sql, [OPEN]));
      expect({ table, rows: rows.rowCount }).toEqual({ table, rows: 0 });
    }
  });
});

/**
 * The register, which is now a conversation among participants.
 *
 * 0026 served the *disclosed* entries to a reader with no account and withheld the undisclosed ones,
 * and this block used to be the proof of the second half. 0031 withdraws the whole table from that
 * audience — "a public Q&A about documents nobody public can read is incoherent" — so what is left
 * to prove here is that *neither* kind reaches a stranger, and that the three-state rule still holds
 * exactly as it did for the readers who remain.
 *
 * The answers are matched as **text** rather than by row count, and that is deliberate: the thing to
 * prove is not that nothing came back but that a particular sentence did not, and a failure prints
 * the sentence it served.
 */
withDb("the register reaches participants and not the public", () => {
  it("serves neither the disclosed answer nor the undisclosed one to a reader with no account", async () => {
    const register = await withTenant(null, null, (q) => q.query(GATED_READS[1][1], [OPEN]));
    expect(register.rows).toEqual([]);
    expect(JSON.stringify(register.rows)).not.toContain(DISCLOSED_ANSWER);
    expect(JSON.stringify(register.rows)).not.toContain(UNDISCLOSED_ANSWER);
    // And the rows are there, read with privilege, so the absence is the gate's doing.
    const all = await admin.query(
      "SELECT count(*) AS n FROM clarifications WHERE request_id = $1",
      [OPEN],
    );
    expect(Number(all.rows[0].n)).toBe(3);
  });

  /**
   * The disclosure rule, still per answer and now for the audience that has one. A registered
   * supplier reads the disclosed answer and not the buyer's private working reply — which is 0024's
   * `published_at IS NOT NULL` in `clarifications_owner_or_disclosed`, the term that survived 0031
   * because it is the term that still has readers to protect from each other.
   */
  it("serves a registered supplier the disclosed answer and not the undisclosed one", async () => {
    await registerInterest(STRANGER, STRANGER_ORG, OPEN);
    const register = await clarificationsFor(STRANGER, STRANGER_ORG, OPEN);
    // One entry, not three: 0024 withholds an answered-but-undisclosed entry and an unanswered one
    // from every bidder, including the one that asked, because an answer in one bidder's hands
    // before the others is the unequal advantage the three-state register exists to prevent. The
    // buyer's own view, two tests down, is the one that shows all three.
    expect(register.map((e) => e.answer)).toEqual([DISCLOSED_ANSWER]);
    expect(JSON.stringify(register)).not.toContain(UNDISCLOSED_ANSWER);
    expect(register.map((e) => e.id)).toEqual([C_DISCLOSED]);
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

  for (const [table, sql] of GATED_READS) {
    it(`returns nothing from ${table} either, which is now two refusals and not one`, async () => {
      // Both terms refuse this: it is invite-only, so `app.pack_is_public` is false, and since 0031
      // there is no public term on this table for the function to be consulted by. Asserted anyway,
      // because "the public policy is gone" and "this tender would not satisfy it" are different
      // claims and a reader of either one alone could restore the policy believing it safe.
      const rows = await withTenant(null, null, (q) => q.query(sql, [SHUT]));
      expect({ table, rows: rows.rowCount }).toEqual({ table, rows: 0 });
    });
  }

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

  /**
   * Its documents and its disclosed clarification are withheld as well, and after 0031 that is a
   * weaker claim than it was — there is no public term on either table for an unpublished tender to
   * fail. It stays because the assertion is about what a stranger receives and not about which rule
   * produced it, and because `DRAFT_ANSWER` is distinctive text: a run where it appears is a leak
   * whatever opened the hole.
   */
  it("withholds its documents and even an answer it has disclosed", async () => {
    for (const [table, sql] of GATED_READS) {
      const rows = await withTenant(null, null, (q) => q.query(sql, [DRAFT]));
      expect({ table, rows: rows.rowCount }).toEqual({ table, rows: 0 });
      expect(JSON.stringify(rows.rows)).not.toContain(DRAFT_ANSWER);
    }
  });
});

withDb("an id that is not an id", () => {
  /**
   * What was here before 0031: the (request, document) pairing, the superseded download, and one
   * sentence for every unservable id — all three properties of `publicPackDocumentBytes`, which the
   * documents moving behind registration removed. None of the three was dropped; each moved to the
   * audience that now has it, and this note says where, because "that test disappeared" is the
   * thing a reviewer of this diff will want an answer to.
   *
   *   THE PAIRING is `pack_documents_id_request`, which the sessionless reader checked in its own
   *   WHERE clause so that tender A's document could not be served under tender B's url and logged
   *   against B. `packDocumentBytes` takes a document id alone, so the pair is now checked by
   *   `pack_downloads_document_same_request` — a composite foreign key on the *log write*, which
   *   the download route performs before it serves any bytes.
   *   `test/packAccess.test.ts` ("refuses a download of a document that belongs to another tender")
   *   is where that is proved, and `apps/web/test/publicTenderSurface.test.ts` holds the route's
   *   read-then-log-then-serve order that makes it reachable before the bytes.
   *
   *   THE SUPERSEDED DOWNLOAD is in the registration block at the bottom of this file, asserted as
   *   bytes for the registered reader, and in `test/packs.test.ts` for the buyer.
   *
   *   ONE SENTENCE FOR EVERY UNSERVABLE ID is now the download route's, not an accessor's:
   *   `packDocumentBytes` refuses a malformed id and an unknown-or-forbidden one with two
   *   sentences, and the route maps both — and the log's cross-tender refusal — onto one 404.
   */
  it("returns nothing for a request id that is not an id", async () => {
    expect(await publicTender("not-a-uuid")).toBeNull();
    expect(await publicPackVersions("not-a-uuid")).toEqual([]);
    expect(await publicAddenda("not-a-uuid")).toEqual([]);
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
 *
 * `description` IS THE THIRD COLUMN IN THAT PARAGRAPH, SINCE 0032. It has been buyer-writable since
 * 0028 created it — same policy, same table-wide grant from 0002, and the only trigger on this table
 * is `requests_published_pack_stays_public`, which is `BEFORE UPDATE OF invite_only` and sees nothing
 * else. What 0032 changed is not the reachability but the blast radius: until the description was on
 * the notice, rewriting it misled nobody without an account, and from 0032 one UPDATE silently
 * falsifies the public record of what bidders were asked to price — with no addendum minted and no
 * version to cite, which is the whole apparatus that exists to make that change visible.
 *
 * It goes to the same place as `invite_only` rather than being closed here, and the reason is the
 * instrument: all three columns want ONE freeze over what a published tender's notice may still
 * change, and closing one of them in this task would leave two mechanisms for one rule. Nothing here
 * guards it, deliberately, and that is a decision rather than an oversight.
 */
withDb("a cancelled tender's published pack is still served", () => {
  it("serves the tender, and says it is cancelled rather than hiding it", async () => {
    expect(await publicTender(CANCELLED)).toEqual({
      id: CANCELLED,
      title: "Chilled storage",
      description: "Chilled storage, 400 pallet spaces.",
      type: "RFQ",
      status: "cancelled",
    });
  });

  it("serves its version, and withholds its documents as every tender now does", async () => {
    expect((await publicPackVersions(CANCELLED)).map((v) => v.ordinal)).toEqual([1]);
    const docs = await withTenant(null, null, (q) => q.query(GATED_READS[0][1], [CANCELLED]));
    expect(docs.rowCount).toBe(0);
    // And the document is there to be withheld, read with privilege.
    expect(await seeded(CANCELLED)).toMatchObject({ documents: 1 });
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
  it("admits the notice tables' rows for the open tender and nothing else, for anybody", async () => {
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
    /*
     * `documents: 0` and `clarifications: 0` on the openly advertised published tender is 0031, and
     * it is the headline row of this test rather than a detail: before it they were 3 and 1. The
     * rows exist — `seeded(OPEN)` says so a few tests up — so these two zeroes are the dropped
     * policies and not an empty fixture.
     */
    expect(await counts(OPEN)).toEqual({
      documents: 0,
      versions: 2,
      addenda: 1,
      clarifications: 0,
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
   * reach is not what the accessors select — it is the `SELECT` grants on the tables the public
   * terms admit. That is a fact about the catalog, so it is asserted against the catalog: the day
   * somebody adds a column to one of these tables **and grants it**, this test fails and names the
   * table.
   *
   * SINCE 0031 ONLY TWO OF THE FOUR LISTS BELOW ARE A *STRANGER* SURFACE — `pack_versions` and
   * `addenda`, whose public terms survive. `pack_documents` and `clarifications` are gated, so their
   * lists now bound what a **participant** may read, which is 0021's and 0024's question rather than
   * 0026's. All four stay in one test because the rule they encode is the same rule — a column is
   * unreadable until somebody grants it deliberately — and because splitting them would invite
   * somebody to widen the gated two on the grounds that no stranger reads them, which is exactly the
   * reasoning that lost `clarifications.asked_by_org` its guarantee in the first place. The two
   * named absences below are the ones to keep hardest: `asked_by_org` (0024) and `issued_by` (0026),
   * the second of which is still a *public* concern because `addenda_public_pack` survives.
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
    // And the facts still arrive, through the function that can name five columns.
    const viaFunction = await withTenant(null, null, (q) =>
      q.query("SELECT title FROM app.public_tender($1)", [OPEN]),
    );
    expect(viaFunction.rows).toEqual([{ title: "Cold chain haulage" }]);
  });

  /**
   * THE OTHER HALF OF THE `requests` ARGUMENT: `app.public_tender`'s column list.
   *
   * The safety of reaching `requests` through a definer function instead of a policy rests entirely
   * on that function naming five columns. Nothing asserted the list: the accessor selects
   * `id, title, description, type, status` by name and the test above selects only `title`, so
   * widening the function to `r.*`, or adding `org_id`, `created_at` or `parent_rfi_id` to its
   * `RETURNS TABLE`, would publish those columns with no test failing. A `DROP FUNCTION` being
   * needed for a signature change is friction, not a guard.
   *
   * Asserted twice, because the two assertions fail at different times. The served row's keys fail
   * for a function that returns a wider row *and has a row to return*; the catalog's declared
   * result fails for the widened declaration whether or not any tender satisfies the gate, which is
   * the state this database was in for most of its life.
   *
   * FOUR BECAME FIVE IN 0032, and the number in this test's name is the point of it. The column
   * added is `description`, and the question 0026's column list asks was answered before it was
   * added: may a stranger see it? The access model table says yes, in its own row, with its own
   * reason — "A supplier must be able to tell whether a tender is for them before spending
   * anything." The four columns that remain *outside* the list are the four `PublicTender`'s own
   * docstring says are withheld: `org_id`, `parent_rfi_id`, `invite_only` and `created_at`. None of
   * them has an argument in the access model, and `org_id` is the interesting case 0026 answers.
   *
   * So a sixth column is not a number to bump. It is the same question again, and the answer has to
   * come from the access model rather than from whatever a page would find convenient.
   */
  it("serves exactly five columns of a tender, and declares exactly those five", async () => {
    // The declaration first, because it is the assertion that holds in a database where no tender
    // satisfies the gate — which is the state this one was in for most of its life, and the state
    // any fresh database starts in.
    const { rows } = await admin.query<{ result: string }>(
      `SELECT pg_get_function_result(p.oid) AS result
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND p.proname = 'public_tender'`,
    );
    expect(rows.map((r) => r.result)).toEqual([
      "TABLE(id uuid, title text, description text, type request_type, status request_status)",
    ]);

    // And the row as a stranger receives it, which is what the declaration is a claim about.
    const served = await withTenant(null, null, (q) =>
      q.query("SELECT * FROM app.public_tender($1)", [OPEN]),
    );
    expect(served.rows).toHaveLength(1);
    expect(Object.keys(served.rows[0]).sort()).toEqual([
      "description",
      "id",
      "status",
      "title",
      "type",
    ]);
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
    expect((await publicPackVersions(OPEN)).length).toBeGreaterThan(0);
    expect((await publicAddenda(OPEN)).length).toBeGreaterThan(0);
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

    // The invite-only tender is owned by `ORG` and `BUYER` is its administrator, so this is the
    // strong form: the credentials that *would* read it are handed over and it stays invisible.
    expect(await smuggle(publicTender, SHUT)).toBeNull();
    expect(await smuggle(publicPackVersions, SHUT)).toEqual([]);
    expect(await smuggle(publicAddenda, SHUT)).toEqual([]);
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
    // Three accessors since 0031, down from six. The floor is what matters and not the number: a
    // fourth added with `withTenant(userId, orgId, …)` would be an org-scoped read living in the
    // file whose whole premise is that every read in it is anonymous, and the equality below is what
    // catches it.
    expect(opened.length).toBeGreaterThanOrEqual(3);
    expect(anonymous.length).toBe(opened.length);
  });
});

/**
 * THE LINE THIS TASK DRAWS: the notice is public, the pack is not.
 *
 * The spec's access model table is the whole brief for this block. `requests` (type, title,
 * description, deadline), `pack_versions` (ordinal, manifest root, deadline, published-at) and
 * `addenda` (number, summary, issued-at) are public; `pack_documents` and their bytes, and the
 * clarification register, require a **registered** company. Migration 0031 is the two dropped
 * policies and nothing else.
 *
 * ASSERTED AS RAW SQL UNDER `withTenant(null, null)` AND NOT THROUGH AN ACCESSOR, which is the
 * only form that means anything here. The three sessionless accessors over those two tables are
 * *deleted* by this task, so a test calling them would fail to compile rather than observe a rule,
 * and a test that observes "the function is gone" observes a module and not a database. The rule is
 * that no statement a sessionless transaction can write returns one of these rows — including one
 * written next year by somebody who never read 0031 — and that is a statement about policies.
 *
 * WHY THE REGISTRATION HALF IS THE OTHER HALF OF THE PROOF. Dropping two policies with nothing
 * behind them would make the pack unreachable by anybody, which is a worse system than the one that
 * served it to everybody. So the positive case is in the same block: a supplier that nobody invited
 * registers itself, and the *existing* org-scoped accessors then serve it — because
 * `registerInterest` writes the `request_invitations` row that `app.invited_to_request` tests, which
 * every pack policy from 0021, 0024 and 0025 already asks. That is the mechanism this whole task
 * rests on, and it is why 0031 needed no new read policy for the registered path.
 */
withDb("the documents and the register move behind registration", () => {
  /** Whatever a sessionless transaction can count, which for these two tables must be nothing. */
  const sessionless = async (sql: string, params: unknown[]) =>
    withTenant(null, null, async (q) => Number((await q.query(sql, params)).rowCount));

  it("serves no document to a reader with no account", async () => {
    expect(await sessionless("SELECT id FROM pack_documents WHERE request_id = $1", [OPEN])).toBe(
      0,
    );
  });

  it("serves no clarification to a reader with no account", async () => {
    expect(
      await sessionless(
        "SELECT id, question, answer, published_at FROM clarifications WHERE request_id = $1",
        [OPEN],
      ),
    ).toBe(0);
  });

  /**
   * And the rows are there, read with privilege, so the two absences above are the policies' doing
   * and not an empty fixture. This is the discipline the whole file is written under and it matters
   * most here: "the stranger got nothing" is the cheapest assertion in the world to pass by
   * accident.
   */
  it("has the documents and the disclosed answer it is withholding", async () => {
    expect(await seeded(OPEN)).toMatchObject({ documents: 3, disclosed: 1 });
  });

  /**
   * The notice itself, unchanged. `pack_versions_public_pack` and `addenda_public_pack` STAY, and
   * the asymmetry is deliberate: a supplier reading the notice must be able to see that the
   * requirement **moved** even while the documents behind it are gated. Hide the addendum history
   * and a supplier assesses a stale description, registers, and only then discovers an addendum
   * changed what was being asked — which is the staleness the binding apparatus exists to detect.
   */
  it("still serves the notice, the versions and the addenda", async () => {
    expect(await publicTender(OPEN)).not.toBeNull();
    expect((await publicPackVersions(OPEN)).length).toBeGreaterThan(0);
    expect((await publicAddenda(OPEN)).length).toBeGreaterThan(0);
  });

  /**
   * The positive case, and `STRANGER_ORG` rather than `SUPPLIER_ORG` is the whole value of it.
   *
   * The fixture invites `SUPPLIER_ORG` to `OPEN` outright, so a registration test run as that
   * organisation would pass with `registerInterest` deleted, with 0029 dropped, and with the
   * self-registration policy never written — it reads the pack by the invitation it already had.
   * `STRANGER_ORG` is invited to nothing and owns nothing, so the only thing standing between it
   * and these three reads is the row `registerInterest` writes.
   */
  it("serves the documents, the bytes and the register to a supplier that registered itself", async () => {
    // Nothing first, so the three assertions below are about the registration and not about the
    // fixture. This is the same organisation `visibleRequests` is asserted to see nothing for.
    expect(await effectivePackDocuments(STRANGER, STRANGER_ORG, OPEN)).toEqual([]);
    expect(await clarificationsFor(STRANGER, STRANGER_ORG, OPEN)).toEqual([]);
    await expect(packDocumentBytes(STRANGER, STRANGER_ORG, DOC_SPEC)).rejects.toThrow(PackError);

    expect(await registerInterest(STRANGER, STRANGER_ORG, OPEN)).toEqual({ registered: true });

    expect(
      (await effectivePackDocuments(STRANGER, STRANGER_ORG, OPEN)).map((d) => d.filename),
    ).toEqual(["spec.pdf", "terms-v2.pdf"]);
    const file = await packDocumentBytes(STRANGER, STRANGER_ORG, DOC_SPEC);
    expect({ filename: file.filename, bytes: file.bytes.toString() }).toEqual({
      filename: "spec.pdf",
      bytes: SPEC_BYTES.toString(),
    });
    // The register, with 0024's disclosure term still doing its own job for a participant: the
    // disclosed answer, and not the buyer's private working one nor the question nobody has
    // answered. The block above this one is where that distinction is asserted as text.
    expect((await clarificationsFor(STRANGER, STRANGER_ORG, OPEN)).map((e) => e.answer)).toEqual([
      DISCLOSED_ANSWER,
    ]);
  });

  /**
   * A superseded document is still served to a registered supplier, which is where that property
   * moved rather than where it was lost. "Which version did this bid answer?" is answerable only
   * while the old bytes are there, and the audience for that question is a bidder.
   */
  it("still serves a superseded document, now to the registered audience", async () => {
    await registerInterest(STRANGER, STRANGER_ORG, OPEN);
    expect(
      (await effectivePackDocuments(STRANGER, STRANGER_ORG, OPEN)).map((d) => d.id),
    ).not.toContain(DOC_OLD);
    const served = await packDocumentBytes(STRANGER, STRANGER_ORG, DOC_OLD);
    expect({ filename: served.filename, bytes: served.bytes.toString() }).toEqual({
      filename: "terms-v1.pdf",
      bytes: OLD_BYTES.toString(),
    });
  });

  /**
   * Registering on one tender buys that tender's pack and no other, which is the property that
   * makes registration a participation record rather than an account tier. `OPEN_TWO` is the same
   * buyer's second openly advertised published tender.
   */
  it("buys the pack of the tender registered on and no other", async () => {
    await registerInterest(STRANGER, STRANGER_ORG, OPEN);
    expect(await effectivePackDocuments(STRANGER, STRANGER_ORG, OPEN_TWO)).toEqual([]);
    await expect(packDocumentBytes(STRANGER, STRANGER_ORG, DOC_TWO)).rejects.toThrow(PackError);
  });

  /**
   * The media type the route must serve, and the reason `packDocumentBytes` returns one at all.
   *
   * It returns the type that was *published* — `addPackDocument` records it at upload for exactly
   * this reason — because the download route must never sniff one. The sessionless reader used to
   * be the only caller that needed it; the registered reader is now the only caller there is.
   */
  it("serves the published media type to the registered reader", async () => {
    await registerInterest(STRANGER, STRANGER_ORG, OPEN);
    expect(await packDocumentBytes(STRANGER, STRANGER_ORG, DOC_SPEC)).toMatchObject({
      mediaType: "application/pdf",
    });
  });
});
