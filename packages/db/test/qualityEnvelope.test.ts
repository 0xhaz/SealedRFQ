import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool, withTenant } from "../src/index.js";
import {
  EnvelopeError,
  lockScoring,
  myProposal,
  openEnvelopes,
  openingsFor,
  proposalsAtOpening,
  registerProposal,
} from "../src/qualityEnvelope.js";

/**
 * The quality envelope: sealed by row-level security, opened by a named act.
 *
 * THE DEFECT THESE TESTS WERE WRITTEN FOR WAS LIVE, which makes the first describe block below the
 * load-bearing one. Sub-project 1 stored a bidder's proposal in `documents` and said in
 * `attachProposalAction`'s docstring that it "is sealed until sub-project 2's named unseal". It was
 * not: `documents_owner_or_buyer` admitted `app.owns_request(request_id)`, so the buyer could read
 * every proposal the moment it was uploaded — during the bidding window, before any reveal. 0002's
 * policy was correct for what it was written about, an RFI response reaching the person who asked
 * for it; a sealed bid's proposal inherited it by sharing a table.
 *
 * AGAINST A REAL POSTGRES, because the seal IS the policy. A mock passes with it deleted, and the
 * thing being protected is a bidder's commercially sensitive document.
 *
 * NON-VACUITY, the discipline `tenancy.test.ts` and `orgWallet.test.ts` keep. Every negative here is
 * paired with a privileged read showing the row IS there, and with the positive case after the
 * unseal — otherwise "the buyer cannot see it" passes just as well on an empty table.
 */

const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test";
const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping quality envelope tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-4111-8111-111111111111";
const EVALUATOR = "11111111-1111-4111-8111-111111111112";
const SUP_A_USER = "33333333-3333-4333-8333-333333333333";
const SUP_B_USER = "44444444-4444-4444-8444-444444444444";
const STRANGER = "22222222-2222-4222-8222-222222222222";

const ORG_BUYER = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_A = "aaaaaaaa-0000-4000-8000-000000000003";
const ORG_B = "aaaaaaaa-0000-4000-8000-000000000004";
const ORG_STRANGER = "aaaaaaaa-0000-4000-8000-000000000002";

/** Bidding closed yesterday: the tender the opening ceremony is held on. */
const CLOSED = "bbbbbbbb-0000-4000-8000-000000000001";
/** Bidding closes next week: the tender the time condition is about. */
const OPEN = "bbbbbbbb-0000-4000-8000-000000000002";

const DOC_A = "cccccccc-0000-4000-8000-00000000000a";
const DOC_B = "cccccccc-0000-4000-8000-00000000000b";
const DOC_OPEN = "cccccccc-0000-4000-8000-00000000000c";
/** An ordinary response attachment, which must keep reaching the buyer immediately. */
const DOC_RESPONSE = "cccccccc-0000-4000-8000-00000000000d";

const SHA = (c: string) => c.repeat(64).slice(0, 64);
const ROOT = `0x${"1".repeat(64)}`;
const RUBRIC = `0x${"7".repeat(64)}`;

const yesterday = new Date(Date.now() - 86_400_000).toISOString();
const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString();

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE opening_evaluators, envelope_unseals, envelope_openings, bid_proposals,
             pack_versions, pack_documents, addenda, request_responses, request_invitations,
             documents, requests, memberships, organizations, users
             RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${EVALUATOR}','u_evaluator'), ('${STRANGER}','u_stranger'),
      ('${SUP_A_USER}','u_sup_a'), ('${SUP_B_USER}','u_sup_b');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_STRANGER}','Eastwind','org_stranger'),
      ('${ORG_A}','Supplier A','org_a'), ('${ORG_B}','Supplier B','org_b');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_BUYER}','${EVALUATOR}'),
      ('${ORG_STRANGER}','${STRANGER}'),
      ('${ORG_A}','${SUP_A_USER}'), ('${ORG_B}','${SUP_B_USER}');
    INSERT INTO requests (id, org_id, type, status, title, description, invite_only) VALUES
      ('${CLOSED}','${ORG_BUYER}','RFP','open','Closed tender','Bidding on this one is over.', true),
      ('${OPEN}','${ORG_BUYER}','RFP','open','Open tender','Still taking bids.', true);
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${CLOSED}','${ORG_A}'), ('${CLOSED}','${ORG_B}'), ('${OPEN}','${ORG_A}');
    INSERT INTO pack_versions
      (request_id, org_id, ordinal, manifest_root, deadline_at, rubric_hash, addendum_id) VALUES
      ('${CLOSED}','${ORG_BUYER}',1,'${ROOT}','${yesterday}','${RUBRIC}', NULL),
      ('${OPEN}','${ORG_BUYER}',1,'${ROOT}','${nextWeek}','${RUBRIC}', NULL);
    -- The bidders' own proposal documents, and one ordinary response attachment.
    INSERT INTO documents (id, org_id, request_id, sha256, filename, storage_key) VALUES
      ('${DOC_A}','${ORG_A}','${CLOSED}','${SHA("a")}','proposal-a.pdf','k_a'),
      ('${DOC_B}','${ORG_B}','${CLOSED}','${SHA("b")}','proposal-b.pdf','k_b'),
      ('${DOC_OPEN}','${ORG_A}','${OPEN}','${SHA("c")}','proposal-open.pdf','k_c'),
      ('${DOC_RESPONSE}','${ORG_A}','${CLOSED}','${SHA("d")}','answer.pdf','k_d');
    -- Registered as envelopes: the three proposals, and deliberately NOT the response attachment.
    INSERT INTO bid_proposals (request_id, org_id, document_id, sha256) VALUES
      ('${CLOSED}','${ORG_A}','${DOC_A}','${SHA("a")}'),
      ('${CLOSED}','${ORG_B}','${DOC_B}','${SHA("b")}'),
      ('${OPEN}','${ORG_A}','${DOC_OPEN}','${SHA("c")}');
  `);
});

afterAll(async () => {
  await admin.end().catch(() => {});
  await pool.end().catch(() => {});
});

/** What the buyer's own session can read out of `documents`, by id. */
const buyerSees = (docId: string) =>
  withTenant(BUYER, ORG_BUYER, async (q) => {
    const { rows } = await q.query(
      "SELECT id, filename, storage_key FROM documents WHERE id = $1",
      [docId],
    );
    return rows.length;
  });

withDb("the seal", () => {
  /**
   * THE HEADLINE. Before 0042 this returned 1, and that was the leak: the buyer reading a rival's
   * proposal during the bidding window is precisely what the two-envelope design exists to prevent,
   * and the quality half is the only half that needed help — the price half is sealed by the
   * commitment hash, which is stronger than any policy.
   */
  it("hides a registered proposal from the buyer until an unseal names its bidder", async () => {
    expect(await buyerSees(DOC_A)).toBe(0);
    expect(await buyerSees(DOC_B)).toBe(0);

    // Non-vacuous twice over: the rows are there, and the bidder's own session reads its own.
    const { rows } = await admin.query("SELECT id FROM documents WHERE id = ANY($1)", [
      [DOC_A, DOC_B],
    ]);
    expect(rows).toHaveLength(2);
    const mine = await withTenant(SUP_A_USER, ORG_A, async (q) => {
      const r = await q.query("SELECT id FROM documents WHERE id = $1", [DOC_A]);
      return r.rows.length;
    });
    expect(mine).toBe(1);
  });

  it("opens exactly the envelopes the act named, and leaves the rest sealed", async () => {
    // SELECTIVE UNSEAL. The case it serves is a staged process: open the envelopes of suppliers who
    // passed a selection stage and leave the others shut. A policy that opened all of them on the
    // first unseal would make the selectivity decorative.
    await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A] });
    expect(await buyerSees(DOC_A)).toBe(1);
    expect(await buyerSees(DOC_B)).toBe(0);

    await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_B] });
    expect(await buyerSees(DOC_B)).toBe(1);
  });

  /**
   * THE RULE 0002 WAS WRITTEN FOR, STILL WORKING. `documents` also holds ordinary RFI and RFQ
   * response attachments, which should reach the buyer the moment they are uploaded — "a supplier's
   * attachment reaches the person who asked for it and nobody else". The seal applies only to a
   * REGISTERED bid proposal, so a document with no `bid_proposals` row is unaffected. Narrowing the
   * policy without this term would have broken the response flow silently.
   */
  it("leaves an ordinary response attachment reaching the buyer immediately", async () => {
    expect(await buyerSees(DOC_RESPONSE)).toBe(1);
  });

  it("does not let a rival bidder read an envelope at all, opened or not", async () => {
    await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A, ORG_B] });
    const seen = await withTenant(SUP_B_USER, ORG_B, async (q) => {
      const r = await q.query("SELECT id FROM documents WHERE id = $1", [DOC_A]);
      return r.rows.length;
    });
    // An unseal admits the BUYER. Nothing in it widens one bidder's view of another's proposal,
    // which is the one disclosure no stage of this process ever makes.
    expect(seen).toBe(0);
  });

  it("says what the seal is, and is honest that it is not cryptography", async () => {
    // The claim in 0042 is that row-level security stops the buyer's SESSION. The migration role
    // reads everything, which this asserts rather than hides: a test that pretended otherwise would
    // be the comment this schema refuses to write.
    const { rows } = await admin.query("SELECT storage_key FROM documents WHERE id = $1", [DOC_A]);
    expect(rows[0].storage_key).toBe("k_a");
  });
});

withDb("registering an envelope", () => {
  it("records a proposal for the bidding organisation and reads it back", async () => {
    await admin.query("DELETE FROM bid_proposals WHERE request_id = $1 AND org_id = $2", [
      CLOSED,
      ORG_A,
    ]);
    await registerProposal(SUP_A_USER, ORG_A, {
      requestId: CLOSED,
      documentId: DOC_A,
      sha256: SHA("a"),
    });
    const mine = await myProposal(SUP_A_USER, ORG_A, CLOSED);
    expect(mine?.sha256).toBe(SHA("a"));
    expect(mine?.documentId).toBe(DOC_A);
  });

  /**
   * A SECOND IS A REFUSAL AND NOT AN OVERWRITE, `recordBidBinding`'s rule. The proposal must be
   * final before the commit transaction because `revealBid` binds its hash — so a second one is a
   * different promise, and the one that arrives second arrives after the bidder has had longer to
   * look around.
   */
  it("refuses a second proposal rather than replacing the first", async () => {
    await expect(
      registerProposal(SUP_A_USER, ORG_A, {
        requestId: CLOSED,
        documentId: DOC_A,
        sha256: SHA("a"),
      }),
    ).rejects.toThrow(/already registered its proposal/);
  });

  /**
   * THE TWO TERMS 0044 ADDED, EACH ASSERTED ON ITS OWN, because either alone leaves a hole and a
   * single test over both would pass with the weaker one in place.
   *
   * 0042 shipped `org_id = app.active_org()` — 0038's shape for `bid_bindings`, whose missing
   * participation term the branch review had already parked as an observation. Here it admitted any
   * organisation holding a request's uuid to insert a row naming ANY document id, including a real
   * bidder's file. The buyer's list of envelopes is the roll an opening ceremony is held over, so a
   * stranger could put an entry on it and the minutes would record envelopes unsealed for an
   * organisation that never bid.
   */
  it("refuses an organisation that was never invited, even over its own document", async () => {
    // Its own file, attached to this tender, and still refused: standing is the first term.
    const doc = "cccccccc-0000-4000-8000-00000000000e";
    await admin.query(
      `INSERT INTO documents (id, org_id, request_id, sha256, filename, storage_key)
       VALUES ($1, $2, $3, $4, 'theirs.pdf', 'k_e')`,
      [doc, ORG_STRANGER, CLOSED, SHA("e")],
    );
    await expect(
      registerProposal(STRANGER, ORG_STRANGER, {
        requestId: CLOSED,
        documentId: doc,
        sha256: SHA("e"),
      }),
    ).rejects.toThrow(EnvelopeError);
  });

  it("refuses an invited bidder claiming a rival's document", async () => {
    // ORG_B is a real participant on this tender; DOC_A is ORG_A's proposal. Participation alone
    // would have admitted this, which is why the second term is about ownership of the file.
    await admin.query("DELETE FROM bid_proposals WHERE request_id = $1 AND org_id = $2", [
      CLOSED,
      ORG_B,
    ]);
    await expect(
      registerProposal(SUP_B_USER, ORG_B, {
        requestId: CLOSED,
        documentId: DOC_A,
        sha256: SHA("a"),
      }),
    ).rejects.toThrow(EnvelopeError);
  });

  it("refuses a document of its own attached to a different tender", async () => {
    // DOC_OPEN is ORG_A's, on the OPEN tender. Registering it against CLOSED would bind a bid to a
    // document the bidder never submitted for it.
    await admin.query("DELETE FROM bid_proposals WHERE request_id = $1 AND org_id = $2", [
      CLOSED,
      ORG_A,
    ]);
    await expect(
      registerProposal(SUP_A_USER, ORG_A, {
        requestId: CLOSED,
        documentId: DOC_OPEN,
        sha256: SHA("c"),
      }),
    ).rejects.toThrow(EnvelopeError);
  });

  it("stores one spelling of the digest, so the constraint sees what was validated", async () => {
    await admin.query("DELETE FROM bid_proposals WHERE request_id = $1 AND org_id = $2", [
      CLOSED,
      ORG_A,
    ]);
    await registerProposal(SUP_A_USER, ORG_A, {
      requestId: CLOSED,
      documentId: DOC_A,
      sha256: SHA("A").toUpperCase(),
    });
    expect((await myProposal(SUP_A_USER, ORG_A, CLOSED))?.sha256).toBe(SHA("a"));
  });
});

withDb("the buyer's list of envelopes", () => {
  it("is every registered proposal once bidding has closed", async () => {
    const seen = await proposalsAtOpening(BUYER, ORG_BUYER, CLOSED);
    expect(seen.map((p) => p.orgId).sort()).toEqual([ORG_A, ORG_B].sort());
  });

  /**
   * THE TIME CONDITION, AND WHAT IT PROTECTS. This read tells the buyer WHICH ORGANISATIONS have a
   * proposal and what each hash is — and that hash is bound into a commitment on chain against an
   * ADDRESS. Before bidding closes it would therefore hand the buyer an organisation-to-address join
   * over identified rivals, at the one moment they can still move the tender with an addendum.
   */
  it("is nothing while bidding is still open", async () => {
    expect(await proposalsAtOpening(BUYER, ORG_BUYER, OPEN)).toEqual([]);
    // Non-vacuous: the row is there and the bidder reads it.
    expect((await myProposal(SUP_A_USER, ORG_A, OPEN))?.documentId).toBe(DOC_OPEN);
  });

  it("is nothing on a tender this organisation does not own", async () => {
    expect(await proposalsAtOpening(STRANGER, ORG_STRANGER, CLOSED)).toEqual([]);
    expect(await proposalsAtOpening(SUP_A_USER, ORG_A, CLOSED)).toEqual([]);
    // Non-vacuous: the owner does get them.
    expect(await proposalsAtOpening(BUYER, ORG_BUYER, CLOSED)).toHaveLength(2);
  });

  it("hands over a document id without opening the document", async () => {
    // The id is what the unseal is performed against. Holding it is not holding the envelope.
    const seen = await proposalsAtOpening(BUYER, ORG_BUYER, CLOSED);
    expect(seen.map((p) => p.documentId)).toContain(DOC_A);
    expect(await buyerSees(DOC_A)).toBe(0);
  });
});

withDb("the opening record", () => {
  it("records the officer, the moment, the envelopes and who was let in", async () => {
    const o = await openEnvelopes(BUYER, ORG_BUYER, {
      requestId: CLOSED,
      unseal: [ORG_A, ORG_B],
      evaluators: [EVALUATOR],
      bidValidityDays: 120,
      note: "Opened in the presence of the procurement lead.",
    });
    expect(o.openedBy).toBe(BUYER);
    expect(o.unsealed.sort()).toEqual([ORG_A, ORG_B].sort());
    expect(o.evaluators).toEqual([EVALUATOR]);
    expect(o.bidValidityDays).toBe(120);
    expect(Number.isFinite(Date.parse(o.openedAt))).toBe(true);

    const back = await openingsFor(BUYER, ORG_BUYER, CLOSED);
    expect(back).toHaveLength(1);
    expect(back[0].note).toMatch(/procurement lead/);
  });

  it("refuses an opening that unseals nothing", async () => {
    // A ceremony with no envelopes in it is a record of nothing, and would still grant a timestamp
    // somebody could point at.
    await expect(
      openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [] }),
    ).rejects.toThrow(/unseals nothing/);
  });

  it("is not visible to a bidder, opened or not", async () => {
    // Which of its rivals' envelopes a buyer opened, and when, is bid intelligence about identified
    // competitors. Publishing the ceremony to participants is a decision 0042 does not make.
    await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A] });
    expect(await openingsFor(SUP_A_USER, ORG_A, CLOSED)).toEqual([]);
    expect(await openingsFor(BUYER, ORG_BUYER, CLOSED)).toHaveLength(1);
  });

  it("cannot have its minutes rewritten, by anyone", async () => {
    const o = await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A] });
    await expect(
      admin.query("UPDATE envelope_openings SET opened_by = $2 WHERE id = $1", [o.id, EVALUATOR]),
    ).rejects.toThrow(/minutes of an opening are not rewritten/);
    await expect(
      admin.query("DELETE FROM envelope_openings WHERE id = $1", [o.id]),
    ).rejects.toThrow(/record of an opening is not deleted/);
  });
});

withDb("the scoring lock", () => {
  /**
   * EVIDENCE, NOT A GATE, and the test says so because the claim is easy to overstate. Prices do not
   * all appear at `revealDeadline` — each bidder reveals when they choose — so no interval is
   * guaranteed price-free and nothing here prevents a score being written after a price was visible.
   * What it does is make the ordering checkable: the workspace timestamps the unseal and the lock,
   * the chain timestamps every reveal, and a third party compares them.
   */
  it("timestamps the lock after the unseal, which is the ordering a reader checks", async () => {
    const o = await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A] });
    expect(o.scoresLockedAt).toBe(null);
    const at = await lockScoring(BUYER, ORG_BUYER, o.id);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(Date.parse(o.openedAt));
    expect((await openingsFor(BUYER, ORG_BUYER, CLOSED))[0].scoresLockedAt).toBe(at);
  });

  it("is set once, and refuses to move", async () => {
    // A lock that could be moved is a timestamp whose only use — being compared against the chain's
    // — it no longer supports.
    const o = await openEnvelopes(BUYER, ORG_BUYER, { requestId: CLOSED, unseal: [ORG_A] });
    await lockScoring(BUYER, ORG_BUYER, o.id);
    await expect(lockScoring(BUYER, ORG_BUYER, o.id)).rejects.toThrow(/already locked/);
    await expect(
      admin.query("UPDATE envelope_openings SET scores_locked_at = now() WHERE id = $1", [o.id]),
    ).rejects.toThrow(/scoring lock is set once/);
  });
});

withDb("retention a bidder was told about", () => {
  /**
   * THE FLOOR, AND WHY IT IS A CONSTRAINT RATHER THAN ADVICE. A no-award decision that can be
   * challenged after the evidence for it has been destroyed is a challenge nobody can answer —
   * including a buyer who did nothing wrong. So the retention period must outlive the objection
   * window, which is sub-project 3's standstill on the same row.
   */
  it("cannot be shorter than the standstill the tender declared", async () => {
    await admin.query("UPDATE requests SET standstill_seconds = $2 WHERE id = $1", [
      CLOSED,
      10 * 86_400,
    ]);
    await expect(
      admin.query("UPDATE requests SET proposal_retention_days = 5 WHERE id = $1", [CLOSED]),
    ).rejects.toThrow(/requests_retention_covers_objection_window/);
    // And a period that covers it is accepted.
    await admin.query("UPDATE requests SET proposal_retention_days = 10 WHERE id = $1", [CLOSED]);
  });

  it("refuses a standstill longer than the retention already declared", async () => {
    // The constraint is symmetric, which matters: a buyer could otherwise satisfy it by shortening
    // the retention and then lengthening the standstill afterwards.
    await admin.query("UPDATE requests SET proposal_retention_days = 1 WHERE id = $1", [CLOSED]);
    await expect(
      admin.query("UPDATE requests SET standstill_seconds = $2 WHERE id = $1", [
        CLOSED,
        5 * 86_400,
      ]),
    ).rejects.toThrow(/requests_retention_covers_objection_window/);
  });
});
