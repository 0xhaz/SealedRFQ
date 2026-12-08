import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  AwardStagingError,
  abandon,
  addScenario,
  anchor,
  awardBlockedBecause,
  awardStaging,
  decisionDetail,
  raiseObjection,
  recordAward,
  respondToObjection,
  sendSummary,
  setStandstill,
  signOff,
} from "../src/awardStaging.js";
import { pool } from "../src/index.js";

/**
 * The award, staged: scenarios, the anchored recommendation, the standstill, and the act.
 *
 * AGAINST A REAL POSTGRES, because every rule this file tests lives in the database: a partial
 * unique index, two triggers, four CHECK constraints, and seven policies across four tables. A mock
 * passes with all of them deleted.
 *
 * WHAT IS ACTUALLY BEING DEFENDED. `RFQRegistry.award()` decides, binds and pays in one
 * transaction, so there is no moment on chain between "we have chosen" and "the money has moved".
 * The chain already distinguishes the two — `award()` refuses without an anchored
 * AWARD_RECOMMENDATION for exactly this winner — and nothing used the first half. These tests are
 * the workspace half: that a decision cannot travel backwards, that an announced one cannot be
 * rewritten, that the summaries go out before the notice, and that the award is refused while the
 * standstill runs or an objection is unanswered.
 *
 * AND THE LIMIT, ASSERTED NOWHERE BECAUSE IT CANNOT BE. The chain authorises `award()` on
 * `msg.sender == r.buyer || hasRole(AWARDER)` and knows nothing about any of this. A buyer holding
 * the private key can award on day one. Every refusal below is an application-level control over
 * the application's own path, and the sentences say so.
 */

const ADMIN =
  process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test";
const admin = new pg.Pool({ connectionString: ADMIN });
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping award staging tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-4111-8111-111111111111";
const COLLEAGUE = "11111111-1111-4111-8111-111111111112";
const SUP_A_USER = "33333333-3333-4333-8333-333333333333";
const SUP_B_USER = "44444444-4444-4444-8444-444444444444";
const STRANGER = "22222222-2222-4222-8222-222222222222";

const ORG_BUYER = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_A = "aaaaaaaa-0000-4000-8000-000000000003";
const ORG_B = "aaaaaaaa-0000-4000-8000-000000000004";
const ORG_STRANGER = "aaaaaaaa-0000-4000-8000-000000000002";

const TENDER = "bbbbbbbb-0000-4000-8000-000000000001";

const H = (c: string) => `0x${c.repeat(64).slice(0, 64)}`;
const EVAL = H("e");
const RUBRIC = H("7");
const REC_TX = H("a");
const AWARD_TX = H("b");
const WINNER = `0x${"c6".repeat(20)}`;
const RUNNER_UP = `0x${"d4".repeat(20)}`;

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE award_sign_offs, objections, assessment_summaries, award_decisions,
             pack_versions, pack_documents, addenda, request_responses, request_invitations,
             documents, requests, memberships, organizations, users
             RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_buyer'), ('${COLLEAGUE}','u_colleague'), ('${STRANGER}','u_stranger'),
      ('${SUP_A_USER}','u_sup_a'), ('${SUP_B_USER}','u_sup_b');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','org_buyer'), ('${ORG_STRANGER}','Eastwind','org_stranger'),
      ('${ORG_A}','Supplier A','org_a'), ('${ORG_B}','Supplier B','org_b');
    INSERT INTO memberships (org_id, user_id) VALUES
      ('${ORG_BUYER}','${BUYER}'), ('${ORG_BUYER}','${COLLEAGUE}'),
      ('${ORG_STRANGER}','${STRANGER}'),
      ('${ORG_A}','${SUP_A_USER}'), ('${ORG_B}','${SUP_B_USER}');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${TENDER}','${ORG_BUYER}','RFQ','open','Cold chain haulage','Weekly, Rotterdam to Lyon.');
    INSERT INTO request_invitations (request_id, org_id) VALUES
      ('${TENDER}','${ORG_A}'), ('${TENDER}','${ORG_B}');
  `);
});

afterAll(async () => {
  await admin.end().catch(() => {});
  await pool.end().catch(() => {});
});

/** A draft scenario, which is the starting point of almost every test below. */
const scenario = (name = "lowest compliant", winner = WINNER, price = "425000") =>
  addScenario(BUYER, ORG_BUYER, {
    requestId: TENDER,
    name,
    winner,
    price,
    evaluationHash: EVAL,
    rubricHash: RUBRIC,
  });

/** Both invited organisations summarised, which `anchor` requires before the notice. */
async function summariseEveryone(decisionId: string) {
  await sendSummary(BUYER, ORG_BUYER, {
    decisionId,
    toOrgId: ORG_A,
    body: "Scored 72/100. Compliance findings: none. Priced against version 2.",
  });
  await sendSummary(BUYER, ORG_BUYER, {
    decisionId,
    toOrgId: ORG_B,
    body: "Scored 61/100. Two returnables missing. Priced against version 1.",
  });
}

withDb("scenarios in draft", () => {
  /**
   * SEVERAL AT ONCE IS THE POINT OF THEM. Jaggaer models named, comparable award scenarios and the
   * research calls that "a deliberate refusal to let the internal decision masquerade as the legal
   * act". The chain agrees: `awardSubject(rfqId, winner)` is per winner, so several recommendations
   * can coexist with at most one awardable.
   */
  it("lets a buyer compare more than one candidate award", async () => {
    await scenario("lowest compliant", WINNER, "425000");
    await scenario("best quality", RUNNER_UP, "450000");
    const { decisions } = await awardStaging(BUYER, ORG_BUYER, TENDER);
    expect(decisions.map((d) => [d.name, d.state, d.winner])).toEqual([
      ["lowest compliant", "draft", WINNER],
      ["best quality", "draft", RUNNER_UP],
    ]);
  });

  it("keeps the price as a string, so a uint128 is not rounded on the way to a summary", async () => {
    // `numeric` through pg is a string and stays one. A price past 2^53 parsed as a double is a
    // different number, and this is the figure a summary quotes back to the bidder who lost.
    const big = "340282366920938463463374607431768211455";
    const d = await scenario("absurd", WINNER, big);
    expect(d.price).toBe(big);
  });

  it("refuses a scenario with no name, because an unnamed one cannot be compared", async () => {
    await expect(scenario("  ")).rejects.toThrow(/named, so that several can be compared/);
  });

  it("refuses an address that is not one, rather than storing it for `award` to revert on", async () => {
    await expect(scenario("bad", "0xnope", "1")).rejects.toThrow(/0x and 40 hex digits/);
  });

  it("stores a checksummed address in one spelling, so the constraint sees what was validated", async () => {
    const d = await scenario("mixed", WINNER.toUpperCase().replace("0X", "0x"), "1");
    expect(d.winner).toBe(WINNER.toLowerCase());
  });

  it("is not reachable by another organisation", async () => {
    await scenario();
    expect((await awardStaging(STRANGER, ORG_STRANGER, TENDER)).decisions).toEqual([]);
    // Non-vacuous: the row is there, and its owner reads it.
    expect((await awardStaging(BUYER, ORG_BUYER, TENDER)).decisions).toHaveLength(1);
  });
});

withDb("the summaries go out before the notice", () => {
  /**
   * THE UK ORDERING CONSTRAINT, AND THE ORDER IS THE SUBSTANCE. The assessment summary reaches each
   * bidder before the award notice, and the standstill runs from the notice — so a summary that
   * arrives after the clock has started is a summary nobody can act on. `anchor` is where that is
   * enforceable, because afterwards it cannot be met retroactively.
   */
  it("refuses to anchor until every invited participant has one", async () => {
    const d = await scenario();
    await expect(
      anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX }),
    ).rejects.toThrow(/before the award notice goes out/);

    // One of the two is not enough, which is the case a loop over the wrong list would pass.
    await sendSummary(BUYER, ORG_BUYER, { decisionId: d.id, toOrgId: ORG_A, body: "Scored 72." });
    await expect(
      anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX }),
    ).rejects.toThrow(/before the award notice goes out/);

    await sendSummary(BUYER, ORG_BUYER, { decisionId: d.id, toOrgId: ORG_B, body: "Scored 61." });
    const anchored = await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(anchored.state).toBe("pending");
    expect(anchored.recommendationTx).toBe(REC_TX);
    expect(anchored.noticeSentAt).not.toBeNull();
  });

  it("sends one summary per organisation and refuses a second", async () => {
    const d = await scenario();
    await sendSummary(BUYER, ORG_BUYER, { decisionId: d.id, toOrgId: ORG_A, body: "first" });
    await expect(
      sendSummary(BUYER, ORG_BUYER, { decisionId: d.id, toOrgId: ORG_A, body: "second" }),
    ).rejects.toThrow(/already been sent an assessment summary/);
  });

  it("shows a bidder its own summary and never a rival's", async () => {
    // The quality half is what this system seals; a summary naming another bidder's findings would
    // be the one half of a rival's debrief that is not already public on chain.
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });

    const asA = await decisionDetail(SUP_A_USER, ORG_A, d.id);
    expect(asA?.summaries.map((s) => s.orgId)).toEqual([ORG_A]);
    const asBuyer = await decisionDetail(BUYER, ORG_BUYER, d.id);
    expect(asBuyer?.summaries).toHaveLength(2);
  });
});

withDb("the decision only moves forward", () => {
  it("refuses a second announced decision on one tender", async () => {
    const first = await scenario("one");
    const second = await scenario("two", RUNNER_UP);
    await summariseEveryone(first.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: first.id, recommendationTx: REC_TX });

    // The partial unique index. Several drafts are fine; a second pending is not.
    await sendSummary(BUYER, ORG_BUYER, { decisionId: second.id, toOrgId: ORG_A, body: "x" });
    await sendSummary(BUYER, ORG_BUYER, { decisionId: second.id, toOrgId: ORG_B, body: "y" });
    await expect(
      anchor(BUYER, ORG_BUYER, { decisionId: second.id, recommendationTx: REC_TX }),
    ).rejects.toThrow(/already has an award decision that has been announced/);
  });

  it("refuses to anchor a decision that has already been announced", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await expect(
      anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: AWARD_TX }),
    ).rejects.toThrow(/does not move backwards/);
  });

  /**
   * THE TRIGGER, NOT THE MODULE, and this is the test that proves it. A CHECK constraint sees one
   * row and cannot see where it came from, so the forward-only rule has to be a trigger — and a
   * rule enforced only in TypeScript is a rule a psql session walks straight through.
   */
  it("refuses a backwards transition written straight to the table", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await expect(
      admin.query("UPDATE award_decisions SET state = 'draft' WHERE id = $1", [d.id]),
    ).rejects.toThrow(/does not move from pending to draft/);
  });

  it("freezes what an announced decision says, even for the migration role", async () => {
    // A pending decision whose winner could be edited is a recommendation that no longer matches
    // the hash it was anchored under — which `award()` would refuse anyway, so freezing it turns a
    // confusing on-chain revert into a refusal with a sentence.
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await expect(
      admin.query("UPDATE award_decisions SET winner = $2 WHERE id = $1", [d.id, RUNNER_UP]),
    ).rejects.toThrow(/announced award decision is not rewritten/);
  });

  it("is never deleted, by anyone", async () => {
    const d = await scenario();
    await expect(admin.query("DELETE FROM award_decisions WHERE id = $1", [d.id])).rejects.toThrow(
      /is a record and is not deleted/,
    );
  });

  it("records the award once and refuses to record it twice", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    const final = await recordAward(BUYER, ORG_BUYER, { decisionId: d.id, awardTx: AWARD_TX });
    expect(final.state).toBe("final");
    expect(final.awardTx).toBe(AWARD_TX);
    // The transaction is on chain either way, so this refuses to write the record twice rather
    // than refusing the award — and the caller must not read it as "send it again".
    await expect(
      recordAward(BUYER, ORG_BUYER, { decisionId: d.id, awardTx: AWARD_TX }),
    ).rejects.toThrow(/does not move backwards/);
  });
});

withDb("the standstill, and what the application refuses over it", () => {
  it("is zero by default, and the staging still exists at zero", async () => {
    // `private` is the regime with no statutory minimum, so a non-zero default would invent one.
    expect((await awardStaging(BUYER, ORG_BUYER, TENDER)).standstillSeconds).toBe(0);
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toBe(null);
  });

  it("refuses the award while the declared period is running, and says the chain would not", async () => {
    await setStandstill(BUYER, ORG_BUYER, TENDER, 3 * 86_400);
    const d = await scenario();
    await summariseEveryone(d.id);
    const anchored = await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(anchored.standstillEndsAt).not.toBeNull();

    const blocked = await awardBlockedBecause(BUYER, ORG_BUYER, d.id);
    expect(blocked).toMatch(/standstill this tender declared has not ended/);
    // THE HONESTY THE WHOLE SYSTEM KEEPS. `award()` authorises on msg.sender and knows nothing
    // about a standstill, so this refusal is the application's own and the sentence says so.
    expect(blocked).toMatch(/chain cannot enforce this/);
  });

  it("runs the period the tender declared, not one chosen when the button was pressed", async () => {
    await setStandstill(BUYER, ORG_BUYER, TENDER, 2 * 86_400);
    const d = await scenario();
    await summariseEveryone(d.id);
    const a = await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    const ran =
      (Date.parse(a.standstillEndsAt as string) - Date.parse(a.noticeSentAt as string)) / 1000;
    expect(ran).toBeCloseTo(2 * 86_400, 0);
  });

  it("refuses a standstill longer than the declared cap", async () => {
    await expect(setStandstill(BUYER, ORG_BUYER, TENDER, 31 * 86_400)).rejects.toThrow(
      /between zero and thirty days/,
    );
  });
});

withDb("objections", () => {
  /**
   * THE BUYER MUST RESPOND AND THE CLOCK DOES NOT PAUSE. Pausing was rejected for a mechanical
   * reason: `awardDeadline` is fixed at publication and cannot move, so an objection timed near it
   * would push the award past the wall — at which point `closeNoAward()` lets a stranger release
   * the escrow and nobody gets the contract, the objector included. A pause would hand any bidder a
   * button that destroys the tender.
   */
  it("blocks the award until the buyer has answered", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toBe(null);

    const o = await raiseObjection(SUP_B_USER, ORG_B, {
      decisionId: d.id,
      body: "Our returnables were submitted on time; the finding is wrong.",
    });
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toMatch(/no response recorded/);

    await respondToObjection(BUYER, ORG_BUYER, {
      objectionId: o.id,
      response: "Checked: the file was received after the deadline. The finding stands.",
    });
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toBe(null);
  });

  it("cannot be raised against a decision nobody was told about", async () => {
    // Before the notice there is nothing to object to, and the policy on `award_decisions` would
    // not have shown it anyway.
    const d = await scenario();
    await expect(
      raiseObjection(SUP_B_USER, ORG_B, { decisionId: d.id, body: "too early" }),
    ).rejects.toThrow(AwardStagingError);
  });

  it("is visible to the objector and the buyer, and not to another bidder", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await raiseObjection(SUP_B_USER, ORG_B, { decisionId: d.id, body: "we object" });

    expect((await decisionDetail(BUYER, ORG_BUYER, d.id))?.objections).toHaveLength(1);
    expect((await decisionDetail(SUP_B_USER, ORG_B, d.id))?.objections).toHaveLength(1);
    // Whether a rival objected, and on what grounds, is not published by this migration.
    expect((await decisionDetail(SUP_A_USER, ORG_A, d.id))?.objections).toEqual([]);
  });

  it("cannot have its own body rewritten once raised", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    const o = await raiseObjection(SUP_B_USER, ORG_B, { decisionId: d.id, body: "we object" });
    // Only `response` and `responded_at` are granted UPDATE. An objection that can be edited by the
    // party it is aimed at is not a remedy.
    const { rows } = await admin.query(
      `SELECT has_column_privilege('sealedrfq_app', 'objections', 'body', 'UPDATE') AS can`,
    );
    expect(rows[0].can).toBe(false);
    expect(o.response).toBe(null);
  });
});

withDb("sign-off", () => {
  /**
   * THE FIRST CONSUMER OF A TABLE THAT HAS BEEN WAITING SINCE 0011. `organization_signers` has
   * carried `approval_scope IN ('award','payment')` all along, and 0016 closed its amount band
   * noting that 0011 "left these open until the first consumer". WHO may sign was expressible; HOW
   * MANY was not, so the threshold is the one new value.
   */
  it("needs one officer when no threshold is declared", async () => {
    const d = await scenario("under", WINNER, "425000");
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toBe(null);
  });

  it("needs two above the declared amount, and one below it", async () => {
    await admin.query("UPDATE organizations SET award_sign_off_threshold = 400000 WHERE id = $1", [
      ORG_BUYER,
    ]);
    const d = await scenario("over the band", WINNER, "425000");
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });

    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toMatch(
      /only one officer has signed/,
    );
    await signOff(BUYER, ORG_BUYER, d.id);
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toMatch(
      /only one officer has signed/,
    );
    await signOff(COLLEAGUE, ORG_BUYER, d.id);
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toBe(null);
  });

  it("counts two people and not one person twice", async () => {
    await admin.query("UPDATE organizations SET award_sign_off_threshold = 1 WHERE id = $1", [
      ORG_BUYER,
    ]);
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await signOff(BUYER, ORG_BUYER, d.id);
    await expect(signOff(BUYER, ORG_BUYER, d.id)).rejects.toThrow(/already signed this decision/);
    expect(await awardBlockedBecause(BUYER, ORG_BUYER, d.id)).toMatch(
      /only one officer has signed/,
    );
  });
});

withDb("abandoning a tender", () => {
  /**
   * THE CHAIN CAN ONLY RECORD AN ABSENCE. `cancelRFQ()` needs `commitCount == 0`, so after the
   * first bid the buyer cannot cancel — the only exit is to let `awardDeadline` pass and let
   * anyone call `closeNoAward()`. A deliberate decision not to award therefore has no on-chain act:
   * reached by a clock, triggered by a stranger. This row is the record of the decision itself.
   */
  it("records the reason, because the chain cannot", async () => {
    const d = await scenario();
    const done = await abandon(BUYER, ORG_BUYER, {
      decisionId: d.id,
      reason: "The requirement changed before the award deadline and no bid matches it.",
    });
    expect(done.state).toBe("abandoned");
    expect(done.abandonedReason).toMatch(/requirement changed/);
  });

  it("refuses to abandon without one", async () => {
    const d = await scenario();
    await expect(abandon(BUYER, ORG_BUYER, { decisionId: d.id, reason: " " })).rejects.toThrow(
      /records why/,
    );
  });

  it("can abandon an announced decision, and then nothing further", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    await abandon(BUYER, ORG_BUYER, { decisionId: d.id, reason: "The winner withdrew." });
    await expect(
      recordAward(BUYER, ORG_BUYER, { decisionId: d.id, awardTx: AWARD_TX }),
    ).rejects.toThrow(/does not move backwards/);
  });
});

withDb("what a participant may see of a decision", () => {
  it("sees nothing while it is a draft, and the decision once the notice has gone out", async () => {
    const d = await scenario();
    // A draft is the buyer thinking. Admitting it would publish a decision before it was made.
    expect(await decisionDetail(SUP_A_USER, ORG_A, d.id)).toBe(null);
    expect((await awardStaging(SUP_A_USER, ORG_A, TENDER)).decisions).toEqual([]);

    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });

    const seen = await decisionDetail(SUP_A_USER, ORG_A, d.id);
    expect(seen?.decision.state).toBe("pending");
    expect(seen?.decision.winner).toBe(WINNER);
  });

  it("is not visible to an organisation that was never invited", async () => {
    const d = await scenario();
    await summariseEveryone(d.id);
    await anchor(BUYER, ORG_BUYER, { decisionId: d.id, recommendationTx: REC_TX });
    expect(await decisionDetail(STRANGER, ORG_STRANGER, d.id)).toBe(null);
    // Non-vacuous: an invited participant does see it.
    expect(await decisionDetail(SUP_A_USER, ORG_A, d.id)).not.toBe(null);
  });
});
