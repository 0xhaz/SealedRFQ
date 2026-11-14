import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * The two records that make an addendum reachable: what each bidder has acknowledged, and who took
 * the documents.
 *
 * `pack_acknowledgements` is per *version*, which is the whole point — "I have seen this tender" is
 * not a thing a bidder can be held to, because the tender changed. "I have seen ordinal 2" is.
 * `pack_downloads` is the notification scope when an addendum issues: reach everyone who took the
 * documents, not everyone who was invited, because under an open tender those are different sets
 * and the second one does not contain the first.
 *
 * Seeding and every negative assertion go through the privileged pool. Asserting "it was not
 * written" through the application pool passes whether or not the row exists, because row-level
 * security hides it either way — a test that cannot fail.
 *
 * Every organisation here is non-discoverable, as in `test/counterparty.test.ts`, so the
 * uninvited-stranger cases are not passing on a fixture that was never visible to begin with.
 */

const { acknowledgePack, acknowledgedOrdinal, recordDownload, downloadersFor, relatedToRequest } =
  await import("../src/packAccess.js");
const { PackError } = await import("../src/packs.js");
const { pool, withTenant } = await import("../src/index.js");

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
});

/**
 * A second pool opened as the login role itself, for the claims that are about a *privilege* rather
 * than about a function. An accessor cannot demonstrate the absence of a grant.
 */
const app = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? "postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq_test",
});

const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping pack access tests: no database at localhost:5433\n");
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
const RIVAL = "22222222-2222-2222-2222-222222222223";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const ORG = "aaaaaaaa-0000-0000-0000-000000000001";
const SUPPLIER_ORG = "aaaaaaaa-0000-0000-0000-000000000002";
const STRANGER_ORG = "aaaaaaaa-0000-0000-0000-000000000003";
const RIVAL_ORG = "aaaaaaaa-0000-0000-0000-000000000004";

/** Published, two versions: ordinal 1 is publication and ordinal 2 was minted by an addendum. */
const REQUEST = "bbbbbbbb-0000-0000-0000-000000000001";
/** Another published tender of the same buyer's, so "that document is not this tender's" is real. */
const OTHER_REQUEST = "bbbbbbbb-0000-0000-0000-000000000002";
/** Never published, so a download against it is a download of a pack nobody was shown. */
const DRAFT_REQUEST = "bbbbbbbb-0000-0000-0000-000000000003";

const DOC_A = "cccccccc-0000-0000-0000-00000000000a";
const DOC_B = "cccccccc-0000-0000-0000-00000000000b";
const DOC_C = "cccccccc-0000-0000-0000-00000000000c";
const DOC_OTHER = "cccccccc-0000-0000-0000-00000000000d";
const DOC_DRAFT = "cccccccc-0000-0000-0000-00000000000e";

const ADDENDUM = "dddddddd-0000-0000-0000-000000000001";

/** Opaque, and deliberately not derived from anything that identifies the person holding it. */
const TOKEN = "Zm9vYmFyLXRva2VuLTAwMQ";
const OTHER_TOKEN = "Zm9vYmFyLXRva2VuLTAwMg";

const acks = async () => {
  const { rows } = await admin.query(
    "SELECT request_id, org_id, ordinal FROM pack_acknowledgements ORDER BY org_id, ordinal",
  );
  return rows as Array<{ request_id: string; org_id: string; ordinal: number }>;
};

const downloads = async () => {
  const { rows } = await admin.query(
    "SELECT request_id, pack_document_id, org_id, anon_token, token_presented FROM pack_downloads ORDER BY at, pack_document_id",
  );
  return rows as Array<{
    request_id: string;
    pack_document_id: string;
    org_id: string | null;
    anon_token: string | null;
    token_presented: boolean | null;
  }>;
};

const doc = (id: string, request: string, filename: string, hash: string) =>
  `('${id}','${request}','${ORG}','reference','${filename}','${hash.repeat(64).slice(0, 64)}',10,'application/pdf')`;

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE pack_downloads, pack_acknowledgements, clarifications, pack_versions, addenda,
             pack_documents, request_responses, request_invitations, requests, memberships,
             organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${SUPPLIER}','u_supplier'), ('${RIVAL}','u_rival'),
      ('${STRANGER}','u_stranger');
    INSERT INTO organizations (id, name, clerk_org_id, discoverable) VALUES
      ('${ORG}','Northwind','o_buyer', false),
      ('${SUPPLIER_ORG}','Quiet Supplier','o_supplier', false),
      ('${STRANGER_ORG}','Unrelated Co','o_stranger', false),
      ('${RIVAL_ORG}','Rival Haulage','o_rival', false);
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG}','${BUYER}','org:admin'),
      ('${SUPPLIER_ORG}','${SUPPLIER}','org:admin'),
      ('${RIVAL_ORG}','${RIVAL}','org:admin'),
      ('${STRANGER_ORG}','${STRANGER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${REQUEST}','${ORG}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.'),
      ('${OTHER_REQUEST}','${ORG}','RFQ','open','Warehouse racking','Racking for a 6,000 pallet bay.'),
      ('${DRAFT_REQUEST}','${ORG}','RFQ','draft','Forklift maintenance','Planned maintenance for 12 forklifts.');
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${REQUEST}','${SUPPLIER_ORG}'), ('${REQUEST}','${RIVAL_ORG}');
    INSERT INTO pack_documents
      (id, request_id, org_id, kind, filename, content_sha256, byte_size, media_type) VALUES
      ${doc(DOC_A, REQUEST, "spec.pdf", "a")},
      ${doc(DOC_B, REQUEST, "pricing.pdf", "b")},
      ${doc(DOC_C, REQUEST, "terms.pdf", "c")},
      ${doc(DOC_OTHER, OTHER_REQUEST, "racking.pdf", "d")},
      ${doc(DOC_DRAFT, DRAFT_REQUEST, "forklift.pdf", "e")};
    INSERT INTO addenda (id, request_id, org_id, number, summary, issued_by) VALUES
      ('${ADDENDUM}','${REQUEST}','${ORG}',1,'The collection window moved.','${BUYER}');
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${REQUEST}','${ORG}',1,'0x${"1".repeat(64)}', now() + interval '10 days',
       '0x${"2".repeat(64)}', NULL),
      ('${REQUEST}','${ORG}',2,'0x${"3".repeat(64)}', now() + interval '20 days',
       '0x${"2".repeat(64)}', '${ADDENDUM}'),
      ('${OTHER_REQUEST}','${ORG}',1,'0x${"4".repeat(64)}', now() + interval '10 days',
       '0x${"5".repeat(64)}', NULL);
  `);
});

afterAll(async () => {
  await admin.end();
  await app.end();
  await pool.end();
});

withDb("acknowledging a pack version", () => {
  /**
   * The brief's first assertion, and the reason the table is keyed the way it is. A bidder that
   * acknowledged ordinal 1 has not acknowledged ordinal 2, and the record has to be able to say so
   * — otherwise "has this bidder seen the change?" is unanswerable, which is the one question an
   * addendum exists to make answerable.
   */
  it("records an acknowledgement per version, not per request", async () => {
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 2 });
    expect(await acks()).toEqual([
      { request_id: REQUEST, org_id: SUPPLIER_ORG, ordinal: 1 },
      { request_id: REQUEST, org_id: SUPPLIER_ORG, ordinal: 2 },
    ]);
  });

  it("returns the highest acknowledged ordinal", async () => {
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBeNull();
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBe(1);
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 2 });
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBe(2);
  });

  /** Highest, not latest: acknowledging an older version does not undo the newer one. */
  it("keeps the highest when an older version is acknowledged afterwards", async () => {
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 2 });
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBe(2);
  });

  /**
   * The refusal is a constraint and not an application check, which is why the ordinal is the
   * acknowledged thing: `(request_id, ordinal)` is the natural key of `pack_versions`, so a
   * composite foreign key refuses this without anything having to remember to look.
   */
  it("refuses an acknowledgement for a version that does not exist", async () => {
    await expect(
      acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 3 }),
    ).rejects.toThrow(PackError);
    expect(await acks()).toEqual([]);
  });

  /** Clicking twice is not two acknowledgements, and must not be an error either. */
  it("records one acknowledgement however many times it is sent", async () => {
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    expect(await acks()).toEqual([{ request_id: REQUEST, org_id: SUPPLIER_ORG, ordinal: 1 }]);
  });

  it("refuses an acknowledgement from an organisation that was not invited", async () => {
    await expect(
      acknowledgePack(STRANGER, STRANGER_ORG, { requestId: REQUEST, ordinal: 1 }),
    ).rejects.toThrow(PackError);
    expect(await acks()).toEqual([]);
  });

  /**
   * And not from the buyer either. Acknowledgement is a bidder's statement about what it has seen;
   * a buyer acknowledging its own pack is a row that says nothing and would sit in the same table
   * the bid gate reads.
   */
  it("refuses an acknowledgement from the buying organisation", async () => {
    await expect(acknowledgePack(BUYER, ORG, { requestId: REQUEST, ordinal: 1 })).rejects.toThrow(
      PackError,
    );
    expect(await acks()).toEqual([]);
  });

  it("shows a bidder its own acknowledgement and not a rival's", async () => {
    await acknowledgePack(RIVAL, RIVAL_ORG, { requestId: REQUEST, ordinal: 2 });
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBe(1);
    expect(await acknowledgedOrdinal(RIVAL, RIVAL_ORG, REQUEST)).toBe(2);
    expect(await acknowledgedOrdinal(STRANGER, STRANGER_ORG, REQUEST)).toBeNull();
  });

  /**
   * From untyped JavaScript, which is where this package is called from. `ordinal` is a number, so
   * the ways it arrives wrong are not the ways a string does: `NaN` compares false against every
   * bound, a float passes a `> 0` test and then truncates in an `integer` column, and `undefined`
   * reaches the driver as a null. Each must be a refusal from the refusal path rather than a
   * `TypeError` or a bare SQLSTATE thrown from outside the transaction.
   */
  it("refuses an ordinal that is not a whole number of at least one", async () => {
    for (const ordinal of [Number.NaN, 1.5, 0, -1, Number.POSITIVE_INFINITY, 2 ** 31]) {
      await expect(
        acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal }),
      ).rejects.toThrow(PackError);
    }
    for (const ordinal of ["1", null, undefined, {}]) {
      const bad = { requestId: REQUEST, ordinal } as unknown as {
        requestId: string;
        ordinal: number;
      };
      await expect(acknowledgePack(SUPPLIER, SUPPLIER_ORG, bad)).rejects.toThrow(PackError);
    }
    expect(await acks()).toEqual([]);
  });

  it("refuses a request id that is not an id", async () => {
    const bad = { ordinal: 1 } as unknown as { requestId: string; ordinal: number };
    await expect(acknowledgePack(SUPPLIER, SUPPLIER_ORG, bad)).rejects.toThrow(PackError);
    expect(await acknowledgedOrdinal(SUPPLIER, SUPPLIER_ORG, "not-a-uuid")).toBeNull();
  });
});

withDb("the download log", () => {
  it("records a signed-in organisation's download", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: SUPPLIER_ORG });
    // `tokenReturned` is null and not false: there is no token, so "did it come back?" has no
    // answer — and an organisation has identified itself, which is stronger than any token.
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toEqual([
      { orgId: SUPPLIER_ORG, anonToken: null, tokenReturned: null },
    ]);
  });

  /**
   * The case the whole nullable-`org_id` column exists for. An open tender has no invitee list to
   * notify, so a downloader who never signed in is the only trace of a supplier that is pricing the
   * work — and the regimes that require "reasonable efforts to reach every supplier that
   * downloaded" mean that supplier too.
   */
  it("lists an anonymous downloader by token so an addendum can still reach them", async () => {
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_A,
      anonToken: TOKEN,
      tokenPresented: false,
    });
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toEqual([
      { orgId: null, anonToken: TOKEN, tokenReturned: false },
    ]);
  });

  it("deduplicates a downloader who fetched three files", async () => {
    // This is a notification list, not a hit counter.
    for (const d of [DOC_A, DOC_B, DOC_C]) {
      await recordDownload({ requestId: REQUEST, packDocumentId: d, orgId: SUPPLIER_ORG });
      // The first fetch mints the token and the next two present the cookie it was handed back in,
      // which is what a visitor taking three files actually looks like.
      await recordDownload({
        requestId: REQUEST,
        packDocumentId: d,
        anonToken: TOKEN,
        tokenPresented: d !== DOC_A,
      });
    }
    const list = await downloadersFor(BUYER, ORG, REQUEST);
    // One addressee each, and the token's `bool_or` is true because it came back — which is the
    // whole of what the buyer may conclude from it.
    expect(list).toEqual([
      { orgId: SUPPLIER_ORG, anonToken: null, tokenReturned: null },
      { orgId: null, anonToken: TOKEN, tokenReturned: true },
    ]);
    // Deduplicated in the reading and not in the writing: the log keeps every fetch, because "when
    // did they take it?" is a different question from "who must this addendum reach?".
    expect(await downloads()).toHaveLength(6);
  });

  it("lists each distinct downloader once", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: SUPPLIER_ORG });
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: RIVAL_ORG });
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_B,
      anonToken: TOKEN,
      tokenPresented: false,
    });
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_B,
      anonToken: OTHER_TOKEN,
      tokenPresented: false,
    });
    const list = await downloadersFor(BUYER, ORG, REQUEST);
    expect(list).toHaveLength(4);
    expect(
      list
        .filter((d) => d.orgId !== null)
        .map((d) => d.orgId)
        .sort(),
    ).toEqual([RIVAL_ORG, SUPPLIER_ORG].sort());
    expect(
      list
        .filter((d) => d.anonToken !== null)
        .map((d) => d.anonToken)
        .sort(),
    ).toEqual([OTHER_TOKEN, TOKEN].sort());
  });

  it("shows the download log to the buyer and to nobody else", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: SUPPLIER_ORG });
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_A,
      anonToken: TOKEN,
      tokenPresented: false,
    });
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toHaveLength(2);
    // Not to a bidder, not even to the bidder whose own download it is: the list is the buyer's
    // notification scope, and a bidder reading it learns which rivals are pricing the work.
    expect(await downloadersFor(SUPPLIER, SUPPLIER_ORG, REQUEST)).toEqual([]);
    expect(await downloadersFor(RIVAL, RIVAL_ORG, REQUEST)).toEqual([]);
    expect(await downloadersFor(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
    // And the rows are there, read with privilege, so the three empty lists above are the policy
    // hiding them rather than nothing having been written.
    expect(await downloads()).toHaveLength(2);
  });

  it("keeps one tender's downloads out of another's list", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: SUPPLIER_ORG });
    await recordDownload({
      requestId: OTHER_REQUEST,
      packDocumentId: DOC_OTHER,
      anonToken: TOKEN,
      tokenPresented: true,
    });
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toEqual([
      { orgId: SUPPLIER_ORG, anonToken: null, tokenReturned: null },
    ]);
    expect(await downloadersFor(BUYER, ORG, OTHER_REQUEST)).toEqual([
      { orgId: null, anonToken: TOKEN, tokenReturned: true },
    ]);
  });

  /**
   * A document of another tender, logged against this one, would put a downloader in the wrong
   * notification scope and tell the buyer somebody took a file it never published. The composite
   * foreign key is what refuses it, as `pack_documents.supersedes` and `pack_versions.addendum_id`
   * are composite for the same reason. Both tenders here are published, so the published-pack term
   * is satisfied and the foreign key is the only rule left standing in front of the statement.
   *
   * THE SENTENCE IS ASSERTED AND NOT ONLY THE CLASS, AND SINCE 0031 THAT MATTERS OUTSIDE THIS
   * PACKAGE. This refusal is now the *only* check that a pack document belongs to the tender a
   * download names: the sessionless reader that used to check the pair in its own WHERE clause is
   * gone, and `packDocumentBytes` takes a document id alone, so the download route reads, then logs,
   * then serves — and relies on this very refusal to turn a cross-tender url into the same 404 it
   * gives every other unservable id. The route matches that by *value*, because `PackError` carries
   * no code, so rewording this message there makes the pairing answer a 503 instead and become
   * distinguishable from every other refusal — the one distinction that surface exists to refuse.
   * `rejects.toThrow(PackError)` alone said nothing about the string. It does now, and
   * `apps/web/test/publicTenderSurface.test.ts` holds the other end of the same coupling.
   */
  it("refuses a download of a document that belongs to another tender", async () => {
    await expect(
      recordDownload({
        requestId: REQUEST,
        packDocumentId: DOC_OTHER,
        anonToken: TOKEN,
        tokenPresented: false,
      }),
    ).rejects.toThrow(new PackError("no such pack document on that tender"));
    expect(await downloads()).toEqual([]);
  });

  /**
   * A draft pack has been shown to nobody, so a download of it is either a bug or a fabrication —
   * and the fabrication is the reason this is a rule rather than a convention: `recordDownload`
   * takes no user, so without this term an unauthenticated caller could write rows into the private
   * download log of a tender it cannot see.
   *
   * The sentence is asserted for the reason the cross-tender test above gives: the download route
   * maps this message onto its single 404 by value, so a reword there makes an unpublished tender
   * answer a 503 and become distinguishable from a tender the caller is simply not a participant on.
   * The next test shares the message deliberately, and that is asserted too.
   */
  const NOT_PUBLISHED = "that tender has no published pack, so there is nothing to download";

  it("refuses a download against a pack that has not been published", async () => {
    await expect(
      recordDownload({
        requestId: DRAFT_REQUEST,
        packDocumentId: DOC_DRAFT,
        anonToken: TOKEN,
        tokenPresented: false,
      }),
    ).rejects.toThrow(new PackError(NOT_PUBLISHED));
    expect(await downloads()).toEqual([]);
  });

  it("refuses a download against a tender that does not exist", async () => {
    // The same sentence as the unpublished one, which `asDownloadError` argues for: the caller may
    // be a stranger and must not learn from an error whether a request id it holds is a tender whose
    // pack is unpublished or no tender at all.
    await expect(
      recordDownload({
        requestId: "bbbbbbbb-0000-0000-0000-0000000000ff",
        packDocumentId: DOC_A,
        anonToken: TOKEN,
        tokenPresented: false,
      }),
    ).rejects.toThrow(new PackError(NOT_PUBLISHED));
    expect(await downloads()).toEqual([]);
  });

  /** A row that names nobody is not a notification target; one that names both is two claims. */
  it("refuses a download that names neither a downloader nor a token", async () => {
    await expect(recordDownload({ requestId: REQUEST, packDocumentId: DOC_A })).rejects.toThrow(
      PackError,
    );
    expect(await downloads()).toEqual([]);
  });

  it("refuses a download that names both an organisation and a token", async () => {
    await expect(
      recordDownload({
        requestId: REQUEST,
        packDocumentId: DOC_A,
        orgId: SUPPLIER_ORG,
        anonToken: TOKEN,
      }),
    ).rejects.toThrow(PackError);
    expect(await downloads()).toEqual([]);
  });

  /**
   * The token is opaque by construction, and the shape bound is the only part of that a database
   * can hold. An IP address is too short to pass, and a user agent string carries characters the
   * pattern does not admit — neither is a defence against a *hash* of either, which is why the
   * rule that it must not be derived from anything identifying is written where the route's author
   * will read it.
   */
  it("refuses a token that is not an opaque identifier", async () => {
    for (const anonToken of ["", "192.168.1.1", "Mozilla/5.0 (Macintosh)", "a".repeat(200)]) {
      await expect(
        recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, anonToken }),
      ).rejects.toThrow(PackError);
    }
    expect(await downloads()).toEqual([]);
  });

  it("refuses ids that are not ids", async () => {
    const bad = [
      { requestId: "nope", packDocumentId: DOC_A, anonToken: TOKEN },
      { requestId: REQUEST, packDocumentId: "nope", anonToken: TOKEN },
      { requestId: REQUEST, packDocumentId: DOC_A, orgId: "nope" },
      {},
    ];
    for (const input of bad) {
      await expect(
        recordDownload(input as unknown as { requestId: string; packDocumentId: string }),
      ).rejects.toThrow(PackError);
    }
    expect(await downloads()).toEqual([]);
  });

  it("returns nothing for a request id that is not an id", async () => {
    expect(await downloadersFor(BUYER, ORG, "not-a-uuid")).toEqual([]);
  });

  /**
   * A tripwire, not an endorsement.
   *
   * `recordDownload` takes no user id, so there is no session for the database to check `org_id`
   * against: `app.active_org()` is NULL for this caller by construction, and a policy term naming
   * it would make the signed-in case impossible rather than safe. The organisation on the row is
   * therefore the application's claim, and this test records exactly that so the hole is visible in
   * the suite rather than only in a comment.
   *
   * If somebody later makes the attribution checkable — by passing the acting user and adding
   * `org_id = app.active_org()` to the INSERT policy — this test fails, and the comment they will
   * then read is the one above. That is the intended way for it to die.
   */
  it("records the organisation on the application's word, because there is no session to check", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: STRANGER_ORG });
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toEqual([
      { orgId: STRANGER_ORG, anonToken: null, tokenReturned: null },
    ]);
  });

  /**
   * The provenance flag belongs to the token and to nothing else, both ways round.
   *
   * This is the application guard, which is why the two refusals are `PackError`s rather than
   * SQLSTATEs; the column's own half of the rule is observed as a raw statement below, because a
   * call through this function can never reach it.
   *
   * The second case is the one worth having. A caller that passes `tokenPresented` beside an
   * organisation is a caller that has confused the two kinds of downloader, and the value it would
   * write is a claim about a cookie that was never involved — in a column the buyer reads.
   */
  it("refuses a token with no provenance, and a provenance with no token", async () => {
    await expect(
      recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, anonToken: TOKEN }),
    ).rejects.toThrow(/presented or minted/);
    await expect(
      recordDownload({
        requestId: REQUEST,
        packDocumentId: DOC_A,
        orgId: SUPPLIER_ORG,
        tokenPresented: true,
      }),
    ).rejects.toThrow(/no token/);
    expect(await downloads()).toEqual([]);
  });

  /**
   * Every download is logged, and the one that minted its token is still in the list.
   *
   * THE POINT OF THE COLUMN, and the reason it exists instead of the gate it replaced. The declined
   * proposal was that a tokenless `GET` write nothing — which would drop the first row below
   * entirely, and with it every cookieless supplier, out of the scope an addendum has to reach.
   * Both rows are here; what the buyer gains is that they are distinguishable.
   */
  it("logs a minted-token download as well as a presented one, and labels which", async () => {
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_A,
      anonToken: TOKEN,
      tokenPresented: false,
    });
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_B,
      anonToken: OTHER_TOKEN,
      tokenPresented: false,
    });
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_B,
      anonToken: TOKEN,
      tokenPresented: true,
    });
    expect(await downloadersFor(BUYER, ORG, REQUEST)).toEqual([
      // Came back for a second file: a visitor that kept the cookie it was handed.
      { orgId: null, anonToken: TOKEN, tokenReturned: true },
      // One fetch and nothing since, which is what a crawler pass looks like — and also what a
      // genuine supplier's first download looks like, which is why nobody is dropped for it.
      { orgId: null, anonToken: OTHER_TOKEN, tokenReturned: false },
    ]);
    expect(await downloads()).toHaveLength(3);
  });
});

/**
 * Which organisations have a part in a tender, which is what decides how a download is attributed
 * and nothing else.
 *
 * The route that calls this serves the bytes either way: `app.pack_is_public` and the policies that
 * call it are the only entitlement, and this answers a question about the *record* — whether the
 * row names the visitor's organisation or an opaque token. A false here is the less privileged
 * answer, which is why a malformed id and an unreadable tender both produce it.
 */
withDb("who has a part in a tender", () => {
  it("names the buyer and every invited bidder, and nobody else", async () => {
    expect(await relatedToRequest(BUYER, ORG, REQUEST)).toBe(true);
    // Both bidders, because both were invited: a rival of the first supplier is still a supplier on
    // this tender, and the two terms are about a part in the tender rather than about who the buyer
    // would rather notify.
    expect(await relatedToRequest(SUPPLIER, SUPPLIER_ORG, REQUEST)).toBe(true);
    expect(await relatedToRequest(RIVAL, RIVAL_ORG, REQUEST)).toBe(true);
    // The organisation this function exists for: it exists, it holds an account, and it was neither
    // invited to this tender nor the buyer of it. Before this, the download route wrote exactly this
    // organisation permanently into the buyer's notification scope for having looked at an openly
    // advertised pack — on a page that told it an opaque token was all that was kept.
    expect(await relatedToRequest(STRANGER, STRANGER_ORG, REQUEST)).toBe(false);
  });

  /** The invitation is per tender, so a bidder on one is a stranger to the next. */
  it("is answered per tender and not per organisation", async () => {
    expect(await relatedToRequest(SUPPLIER, SUPPLIER_ORG, OTHER_REQUEST)).toBe(false);
    expect(await relatedToRequest(BUYER, ORG, OTHER_REQUEST)).toBe(true);
  });

  it("answers false for a tender that does not exist and for an id that is not one", async () => {
    expect(await relatedToRequest(BUYER, ORG, "bbbbbbbb-0000-0000-0000-0000000000ff")).toBe(false);
    expect(await relatedToRequest(BUYER, ORG, "not-a-uuid")).toBe(false);
  });
});

/**
 * The rules 0025 states in prose that no accessor can observe.
 *
 * Each is a claim about a privilege or a policy term rather than about a function, so a call through
 * an accessor cannot fail for the right reason — the accessor would have to be trying to break the
 * rule. These go through `withTenant` with raw SQL, which is the closest thing to the statement
 * somebody writes next year without reading the migration.
 */
withDb("the rules the grants and the write policies make, not the accessors", () => {
  /**
   * An acknowledgement filed under a rival's name is a false statement about what that rival has
   * seen, and it is the statement a bid gate will later read. Both organisations here are invited,
   * so the invitation term is satisfied and `org_id = app.active_org()` is the only rule left
   * standing in front of the statement.
   */
  it("refuses an acknowledgement filed under another organisation's name", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          "INSERT INTO pack_acknowledgements (request_id, org_id, ordinal) VALUES ($1, $2, 1)",
          [REQUEST, RIVAL_ORG],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await acks()).toEqual([]);
  });

  /**
   * An acknowledgement is not withdrawn and not redated. Two layers hold it — there is no UPDATE
   * or DELETE policy, and no UPDATE or DELETE grant — and the privilege is checked first, so this
   * observes the grant. Removing either alone still refuses; the report's mutation run removes both.
   */
  it("refuses the application role any update or delete of an acknowledgement", async () => {
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query("UPDATE pack_acknowledgements SET ordinal = 2 WHERE request_id = $1", [REQUEST]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query("DELETE FROM pack_acknowledgements WHERE request_id = $1", [REQUEST]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await acks()).toEqual([{ request_id: REQUEST, org_id: SUPPLIER_ORG, ordinal: 1 }]);
  });

  /**
   * Nor is the download log pruned. A buyer that can delete a downloader can shrink the set an
   * addendum has to reach and then say it reached everyone.
   */
  it("refuses the application role any delete of a download", async () => {
    await recordDownload({
      requestId: REQUEST,
      packDocumentId: DOC_A,
      anonToken: TOKEN,
      tokenPresented: false,
    });
    await expect(
      withTenant(BUYER, ORG, (q) =>
        q.query("DELETE FROM pack_downloads WHERE request_id = $1", [REQUEST]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withTenant(BUYER, ORG, (q) =>
        // A well-formed token, not an obviously bad one: `pack_downloads_token_opaque` would
        // refuse a short string whatever the privileges were, and this assertion would then pass
        // for the wrong reason — a constraint standing in front of the rule under test.
        q.query("UPDATE pack_downloads SET anon_token = $2 WHERE request_id = $1", [
          REQUEST,
          OTHER_TOKEN,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await downloads()).toHaveLength(1);
  });

  /**
   * The acknowledgement SELECT policy, which no accessor can observe: `acknowledgedOrdinal` asks
   * only about the acting organisation, so it returns null for a rival whether the policy hides the
   * row or not. A rival's acknowledgement says which bidders are still engaged after a change,
   * which is bid intelligence; the buyer sees every one, because the bid gate is its question.
   */
  it("shows a bidder no other bidder's acknowledgement, and the buyer every one", async () => {
    await acknowledgePack(SUPPLIER, SUPPLIER_ORG, { requestId: REQUEST, ordinal: 1 });
    await acknowledgePack(RIVAL, RIVAL_ORG, { requestId: REQUEST, ordinal: 2 });
    const mine = await withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
      q.query("SELECT org_id, ordinal FROM pack_acknowledgements"),
    );
    expect(mine.rows).toEqual([{ org_id: SUPPLIER_ORG, ordinal: 1 }]);
    const theirs = await withTenant(BUYER, ORG, (q) =>
      q.query("SELECT org_id FROM pack_acknowledgements ORDER BY org_id"),
    );
    expect(theirs.rows).toEqual([{ org_id: SUPPLIER_ORG }, { org_id: RIVAL_ORG }]);
  });

  /** The policy, observed as a statement rather than through the accessor's own filtering. */
  it("shows a bidder no row of the download log, whatever it selects", async () => {
    await recordDownload({ requestId: REQUEST, packDocumentId: DOC_A, orgId: SUPPLIER_ORG });
    const mine = await withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
      q.query("SELECT * FROM pack_downloads"),
    );
    expect(mine.rowCount).toBe(0);
    const theirs = await withTenant(BUYER, ORG, (q) => q.query("SELECT * FROM pack_downloads"));
    expect(theirs.rowCount).toBe(1);
  });

  /**
   * The INSERT policy as the anonymous caller meets it: no active organisation, and the only term
   * it has to satisfy is that the pack was published. A published pack admits the row; a draft
   * refuses it. This is the statement the route runs, written without the accessor's pre-check, so
   * it fails if the policy term is the thing that goes missing.
   */
  it("admits an anonymous insert against a published pack and refuses one against a draft", async () => {
    await withTenant(null, null, (q) =>
      q.query(
        "INSERT INTO pack_downloads (request_id, pack_document_id, anon_token, token_presented) VALUES ($1, $2, $3, false)",
        [REQUEST, DOC_A, TOKEN],
      ),
    );
    expect(await downloads()).toHaveLength(1);
    await expect(
      withTenant(null, null, (q) =>
        q.query(
          "INSERT INTO pack_downloads (request_id, pack_document_id, anon_token, token_presented) VALUES ($1, $2, $3, false)",
          [DRAFT_REQUEST, DOC_DRAFT, TOKEN],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await downloads()).toHaveLength(1);
  });

  /**
   * The token's shape as the COLUMN holds it, not as `ANON_TOKEN` holds it.
   *
   * "refuses a token that is not an opaque identifier" above proves the application guard and
   * nothing else: all four of its tokens are refused before a statement is ever sent, so that test
   * passes unchanged with `pack_downloads_token_opaque` dropped. This is the same shielding shape
   * that was found in the download log's own append-only test, and it matters more here, because the
   * guard protects only callers who come through `recordDownload` while the column protects the
   * table. An IP address is the value chosen deliberately: it is the one a route author reaches for,
   * and the buyer reads this column.
   */
  it("refuses a token the application guard would never send", async () => {
    await expect(
      withTenant(null, null, (q) =>
        q.query(
          "INSERT INTO pack_downloads (request_id, pack_document_id, anon_token, token_presented) VALUES ($1, $2, $3, false)",
          [REQUEST, DOC_A, "192.168.1.1"],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await downloads()).toEqual([]);
  });

  /**
   * And the ordinal's floor as the column holds it, with the same reasoning: "refuses an ordinal that
   * is not a whole number of at least one" drives `assertOrdinal` and would pass with
   * `pack_acknowledgements_ordinal_check` dropped.
   *
   * The SQLSTATE is the whole assertion, and not incidental. `pack_acknowledgements_version_exists`
   * stands behind this CHECK for every value below 1 — `pack_versions` carries its own `ordinal >= 1`
   * from 0021, so no version can exist at 0 to be referenced — and a CHECK is evaluated as the row is
   * formed while a foreign key fires in an AFTER trigger. So `23514` says the column refused this and
   * `23503` would say the foreign key did; asserting the code is what makes this test about the
   * constraint it names rather than about the one standing behind it.
   */
  it("refuses an ordinal below one, as the column and not as the guard", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          "INSERT INTO pack_acknowledgements (request_id, org_id, ordinal) VALUES ($1, $2, 0)",
          [REQUEST, SUPPLIER_ORG],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await acks()).toEqual([]);
  });

  /**
   * The provenance rule as the COLUMN holds it, which no call through `recordDownload` can observe:
   * the guard refuses both halves before a statement is sent, so that test passes unchanged with
   * `pack_downloads_token_provenance` dropped.
   *
   * The constraint is NOT VALID, which exempts the rows written before 0027 and nothing else — a
   * NOT VALID CHECK is still evaluated for every INSERT and UPDATE. These two statements are what
   * says so.
   */
  it("refuses a token row with no provenance, as the column and not as the guard", async () => {
    await expect(
      withTenant(null, null, (q) =>
        q.query(
          "INSERT INTO pack_downloads (request_id, pack_document_id, anon_token) VALUES ($1, $2, $3)",
          [REQUEST, DOC_A, TOKEN],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      withTenant(null, null, (q) =>
        q.query(
          `INSERT INTO pack_downloads (request_id, pack_document_id, org_id, token_presented)
           VALUES ($1, $2, $3, true)`,
          [REQUEST, DOC_A, SUPPLIER_ORG],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await downloads()).toEqual([]);
  });

  /** `at` is the database's clock, not a value a caller supplies: there is no grant to set it. */
  it("refuses the application role any write of the download instant", async () => {
    await expect(
      withTenant(null, null, (q) =>
        q.query(
          `INSERT INTO pack_downloads (request_id, pack_document_id, anon_token, at)
           VALUES ($1, $2, $3, now() - interval '1 year')`,
          [REQUEST, DOC_A, TOKEN],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await downloads()).toEqual([]);
  });

  /** And `acknowledged_at` likewise, for the same reason: it is evidence of when, not an input. */
  it("refuses the application role any write of the acknowledgement instant", async () => {
    await expect(
      withTenant(SUPPLIER, SUPPLIER_ORG, (q) =>
        q.query(
          `INSERT INTO pack_acknowledgements (request_id, org_id, ordinal, acknowledged_at)
           VALUES ($1, $2, 1, now() - interval '1 year')`,
          [REQUEST, SUPPLIER_ORG],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await acks()).toEqual([]);
  });
});
