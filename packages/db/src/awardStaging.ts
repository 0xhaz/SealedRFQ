import { withTenant } from "./index.js";

/**
 * The award, staged: scenarios in draft, a recommendation anchored, a standstill, then the act.
 *
 * WHY THIS MODULE EXISTS. `RFQRegistry.award()` decides, binds and pays in one transaction — it sets
 * `Status.Awarded`, rolls the winner's deposit into the performance stake, returns the unspent
 * budget and starts the engagement, all at once. The research names that conflation as the defect:
 * "a single 'Awarded' state conflates two different events and skips the UK's ordering constraint."
 * There is no moment on chain between "we have chosen" and "the money has moved", and this module is
 * the moment.
 *
 * THE CHAIN ALREADY HAS THE TWO-STEP AND NOTHING USED THE FIRST HALF. `award()` refuses unless an
 * AWARD_RECOMMENDATION is anchored for `awardSubject(rfqId, winner)` — per winner, not per tender —
 * so the chain already timestamps the recommendation separately and already lets several competing
 * recommendations coexist, at most one of which can be awarded. 0041 adds no Solidity. It stops the
 * workspace treating that attestation as a precondition to satisfy on the way to a button.
 *
 * THE COMMITMENT MOMENT IS draft → pending. Anchoring is when the decision stops being revisable in
 * private; `award()` afterwards is execution. So `anchor` is the function with the hard refusals and
 * `recordAward` is the one that checks a clock.
 *
 * WHAT THIS CAN AND CANNOT ENFORCE, repeated here because every caller inherits it. The chain
 * authorises `award()` on `msg.sender == r.buyer || hasRole(AWARDER)` and knows nothing about a
 * standstill, a sign-off or an unanswered objection. A buyer holding the private key can award on
 * day one whatever these rows say. Everything here is an application-level control over the
 * application's own path — the same limit `signers.ts` states for nominations — and every surface
 * that shows one says so.
 */

export class AwardStagingError extends Error {}

/** 0041's `award_state`. */
export type AwardState = "draft" | "pending" | "final" | "abandoned";

export type AwardDecision = {
  id: string;
  requestId: string;
  state: AwardState;
  name: string;
  winner: string | null;
  /** Six-decimal USDC units, as a decimal string. Never a number: a uint128 does not fit a double. */
  price: string | null;
  evaluationHash: string | null;
  rubricHash: string | null;
  decidedBy: string;
  decidedAt: string;
  noticeSentAt: string | null;
  standstillEndsAt: string | null;
  recommendationTx: string | null;
  awardTx: string | null;
  abandonedReason: string | null;
};

export type AssessmentSummary = {
  id: string;
  decisionId: string;
  orgId: string;
  body: string;
  sentAt: string;
};

export type Objection = {
  id: string;
  decisionId: string;
  orgId: string;
  body: string;
  raisedAt: string;
  response: string | null;
  respondedAt: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const HASH = TX;

/*
 * EVERY SENTENCE THIS MODULE CAN RAISE, NAMED, AND NO TWO THE SAME — the rule `bidBinding.ts` and
 * `qualificationBinding.ts` both state: a guard exists to give a better message than a raw SQLSTATE,
 * so the test that proves it asserts its own words, and that test is worthless if two different
 * faults answer with one sentence.
 */
const NOT_A_TENDER = "that is not a tender an award decision can be recorded against";
const NOT_A_DECISION = "that is not an award decision";
const NOT_AN_OBJECTION = "that is not an objection";
const NOT_A_WINNER = "that is not an address an award can name (it is 0x and 40 hex digits)";
const NOT_A_HASH = "that is not a 32-byte hash (it is 0x and 64 hex digits)";
const NOT_A_TX = "that is not a transaction hash (it is 0x and 64 hex digits)";
const NAME_REQUIRED = "an award scenario is named, so that several can be compared";
const REASON_REQUIRED =
  "abandoning a tender records why, because the chain can only record the absence of an award and not the decision behind it";
const BODY_REQUIRED = "there is nothing written here to send";
const NOT_YOURS = "that award decision belongs to another organisation";
const ALREADY_LIVE =
  "this tender already has an award decision that has been announced or made, and a second one cannot be";
const ALREADY_SUMMARISED =
  "this organisation has already been sent an assessment summary for this decision";
const NOT_FORWARD =
  "an award decision does not move backwards, and an announced one is not rewritten";
const SUMMARIES_FIRST =
  "every participant is sent their assessment summary before the award notice goes out, because a summary that arrives after the standstill has started is a summary nobody can act on";
const STANDSTILL_RUNNING =
  "the standstill this tender declared has not ended, so the award is not sent yet. The chain cannot enforce this and would accept the transaction; this application refuses it.";
const OBJECTION_UNANSWERED =
  "an objection to this decision has no response recorded. The buyer must answer before the award is sent — the clock does not pause for it, and an unanswered objection is not a remedy.";
const SIGN_OFF_SHORT =
  "this decision is above the amount your organisation declared for two-officer sign-off, and only one officer has signed";
const ALREADY_SIGNED = "you have already signed this decision off";
const UNAVAILABLE =
  "award staging is not available in this database, which is a migration or grant that has not been applied";

/** A tender's declared standstill, in seconds, and the scenarios recorded against it. */
export async function awardStaging(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<{ standstillSeconds: number; decisions: AwardDecision[] }> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new AwardStagingError(NOT_A_TENDER);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows: tender } = await q.query<{ standstill_seconds: number }>(
        "SELECT standstill_seconds FROM requests WHERE id = $1",
        [requestId],
      );
      const { rows } = await q.query<DecisionRow>(
        `${DECISION_COLUMNS} WHERE request_id = $1 ORDER BY created_at`,
        [requestId],
      );
      return {
        // Zero for a request this session cannot see, which is the same answer as a tender that
        // declared none. Nothing here distinguishes them, deliberately: the decision list is
        // already empty and a different number would be a signal about a tender's existence.
        standstillSeconds: Number(tender[0]?.standstill_seconds ?? 0),
        decisions: rows.map(decision),
      };
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** Declare the standstill this tender will run between its decision and its award. */
export async function setStandstill(
  userId: string,
  orgId: string,
  requestId: string,
  seconds: number,
): Promise<void> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new AwardStagingError(NOT_A_TENDER);
  }
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 2_592_000) {
    throw new AwardStagingError(
      "a standstill is a whole number of seconds between zero and thirty days",
    );
  }
  try {
    await withTenant(userId, orgId, async (q) => {
      await q.query("UPDATE requests SET standstill_seconds = $2 WHERE id = $1", [
        requestId,
        seconds,
      ]);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * Record a candidate award. Several may exist at once, which is the point of them.
 *
 * A SCENARIO IS NOT A DECISION. Nothing is anchored, nothing is announced, and nothing stops the
 * buyer deleting the idea by never advancing it. `anchor` below is the irreversible step.
 */
export async function addScenario(
  userId: string,
  orgId: string,
  input: {
    requestId: string;
    name: string;
    winner: string;
    /** Six-decimal USDC units, as a string. */
    price: string;
    evaluationHash: string;
    rubricHash: string;
  },
): Promise<AwardDecision> {
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new AwardStagingError(NOT_A_TENDER);
  }
  if (typeof input.name !== "string" || input.name.trim() === "") {
    throw new AwardStagingError(NAME_REQUIRED);
  }
  if (typeof input.winner !== "string" || !ADDRESS.test(input.winner)) {
    throw new AwardStagingError(NOT_A_WINNER);
  }
  if (typeof input.evaluationHash !== "string" || !HASH.test(input.evaluationHash)) {
    throw new AwardStagingError(NOT_A_HASH);
  }
  if (typeof input.rubricHash !== "string" || !HASH.test(input.rubricHash)) {
    throw new AwardStagingError(NOT_A_HASH);
  }
  if (!/^\d+$/.test(String(input.price))) {
    throw new AwardStagingError("that is not an amount in USDC's own six-decimal units");
  }

  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<DecisionRow>(
        `INSERT INTO award_decisions
           (request_id, org_id, name, winner, price, evaluation_hash, rubric_hash, decided_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${RETURNING}`,
        [
          input.requestId,
          orgId,
          input.name.trim(),
          // Lower-cased, the normalisation `bidBinding.ts` applies for its reason: EVM casing is a
          // transport detail and 0041's CHECK is written against one spelling, so a checksummed
          // address would be refused by the constraint rather than stored.
          input.winner.toLowerCase(),
          String(input.price),
          input.evaluationHash.toLowerCase(),
          input.rubricHash.toLowerCase(),
          userId,
        ],
      );
      const row = rows[0];
      if (!row) throw new AwardStagingError("could not record the scenario");
      return decision(row);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** One officer's sign-off on a scenario, against the nomination it relies on. */
export async function signOff(
  userId: string,
  orgId: string,
  decisionId: string,
  signerId: string | null = null,
): Promise<void> {
  if (typeof decisionId !== "string" || !UUID.test(decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  try {
    await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query(
        "INSERT INTO award_sign_offs (decision_id, signer, signer_id) VALUES ($1, $2, $3)",
        [decisionId, userId, signerId],
      );
      if (rowCount === 0) throw new AwardStagingError(NOT_YOURS);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * Send one participant their assessment summary.
 *
 * BEFORE THE NOTICE, WHICH `anchor` ENFORCES. The UK ordering constraint is that the summary reaches
 * each bidder first and the standstill runs from the notice; the order is the substance, because a
 * summary arriving after the clock has started is a summary nobody can act on.
 *
 * NO PRICE DISCLOSURE IS EXPECTED IN THE BODY, and that is a fact about this system rather than a
 * rule this function enforces: every revealed price is already on chain, so an unsuccessful bidder
 * can see they were not the cheapest without the buyer's help. What they cannot see is the quality
 * scoring and the compliance findings, which is what a summary here is for.
 */
export async function sendSummary(
  userId: string,
  orgId: string,
  input: { decisionId: string; toOrgId: string; body: string },
): Promise<AssessmentSummary> {
  if (typeof input?.decisionId !== "string" || !UUID.test(input.decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  if (typeof input.toOrgId !== "string" || !UUID.test(input.toOrgId)) {
    throw new AwardStagingError("that is not an organisation a summary can be addressed to");
  }
  if (typeof input.body !== "string" || input.body.trim() === "") {
    throw new AwardStagingError(BODY_REQUIRED);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<SummaryRow>(
        `INSERT INTO assessment_summaries (decision_id, org_id, body)
         VALUES ($1, $2, $3)
         RETURNING id, decision_id, org_id, body, sent_at`,
        [input.decisionId, input.toOrgId, input.body.trim()],
      );
      const row = rows[0];
      if (!row) throw new AwardStagingError(NOT_YOURS);
      return {
        id: row.id,
        decisionId: row.decision_id,
        orgId: row.org_id,
        body: row.body,
        sentAt: new Date(row.sent_at).toISOString(),
      };
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * Anchor the recommendation and start the standstill: draft → pending.
 *
 * THE IRREVERSIBLE STEP, AND THE ONE WITH THE REFUSALS. Two conditions are checked here and nowhere
 * else, because afterwards they cannot be met retroactively:
 *
 *  - every invited participant has an assessment summary (the ordering constraint above);
 *  - the decision carries the recommendation transaction that makes `award()` possible at all.
 *
 * The standstill is read from the request at this moment rather than passed in, so the period that
 * runs is the one the tender declared and disclosed on its notice — not one chosen afterwards by
 * whoever pressed the button.
 */
export async function anchor(
  userId: string,
  orgId: string,
  input: { decisionId: string; recommendationTx: string },
): Promise<AwardDecision> {
  if (typeof input?.decisionId !== "string" || !UUID.test(input.decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  if (typeof input.recommendationTx !== "string" || !TX.test(input.recommendationTx)) {
    throw new AwardStagingError(NOT_A_TX);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows: found } = await q.query<DecisionRow & { standstill_seconds: number }>(
        `SELECT d.*, r.standstill_seconds
           FROM award_decisions d JOIN requests r ON r.id = d.request_id
          WHERE d.id = $1`,
        [input.decisionId],
      );
      const row = found[0];
      if (!row) throw new AwardStagingError(NOT_A_DECISION);
      if (row.state !== "draft") throw new AwardStagingError(NOT_FORWARD);

      /*
       * EVERY PARTICIPANT, NOT EVERY BIDDER, and the difference is the identity gap this system
       * carries in three places. A recommendation names an ADDRESS; a summary is owed to an
       * ORGANISATION. `participation.ts` records that an open tender admits addresses the workspace
       * never saw, so there is no way to enumerate "everyone who bid" as organisations. The
       * invitation list is who this workspace can actually write to, and it is what the ordering
       * constraint can be enforced over.
       */
      const { rows: missing } = await q.query<{ org_id: string }>(
        `SELECT i.org_id
           FROM request_invitations i
          WHERE i.request_id = $1
            AND NOT EXISTS (
              SELECT 1 FROM assessment_summaries s
               WHERE s.decision_id = $2 AND s.org_id = i.org_id
            )`,
        [row.request_id, input.decisionId],
      );
      if (missing.length > 0) throw new AwardStagingError(SUMMARIES_FIRST);

      const { rows: advanced } = await q.query<DecisionRow>(
        `UPDATE award_decisions
            SET state = 'pending',
                recommendation_tx = $2,
                notice_sent_at = now(),
                standstill_ends_at = now() + make_interval(secs => $3::int)
          WHERE id = $1
          RETURNING ${RETURNING}`,
        [input.decisionId, input.recommendationTx.toLowerCase(), row.standstill_seconds],
      );
      const out = advanced[0];
      if (!out) throw new AwardStagingError(NOT_YOURS);
      return decision(out);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * Whether the award transaction may be sent yet, and the sentence to show when it may not.
 *
 * SEPARATE FROM `recordAward` BECAUSE THE SURFACE NEEDS IT BEFORE THE TRANSACTION, not after. The
 * whole point of staging is that the buyer is told why they are waiting; discovering the refusal
 * after signing would be discovering it after the money moved.
 *
 * NULL MEANS "NOTHING STOPS IT HERE", which is not the same as "the chain will accept it". The
 * registry's own refusals — the winner never revealed, delivery past the window, the policy's bid
 * floor, the rubric hash — are read from the chain and belong to the caller that can read it.
 */
export async function awardBlockedBecause(
  userId: string,
  orgId: string,
  decisionId: string,
): Promise<string | null> {
  if (typeof decisionId !== "string" || !UUID.test(decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{
        state: AwardState;
        price: string | null;
        standstill_ends_at: Date | null;
        threshold: string | null;
        sign_offs: string;
        unanswered: string;
      }>(
        `SELECT d.state, d.price, d.standstill_ends_at,
                o.award_sign_off_threshold AS threshold,
                (SELECT count(*) FROM award_sign_offs s WHERE s.decision_id = d.id) AS sign_offs,
                (SELECT count(*) FROM objections j
                  WHERE j.decision_id = d.id AND j.response IS NULL) AS unanswered
           FROM award_decisions d
           JOIN organizations o ON o.id = d.org_id
          WHERE d.id = $1`,
        [decisionId],
      );
      const row = rows[0];
      if (!row) throw new AwardStagingError(NOT_A_DECISION);
      if (row.state !== "pending") return NOT_FORWARD;
      if (row.standstill_ends_at !== null && new Date(row.standstill_ends_at) > new Date()) {
        return STANDSTILL_RUNNING;
      }
      if (Number(row.unanswered) > 0) return OBJECTION_UNANSWERED;
      // Two officers above the declared amount, one below it. NULL is undeclared and means one,
      // for the reason 0041 gives: `private` has no statutory minimum, so a default of two would
      // invent a control nobody asked for.
      if (
        row.threshold !== null &&
        row.price !== null &&
        BigInt(row.price) > BigInt(row.threshold) &&
        Number(row.sign_offs) < 2
      ) {
        return SIGN_OFF_SHORT;
      }
      return null;
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** Record that the award landed: pending → final. */
export async function recordAward(
  userId: string,
  orgId: string,
  input: { decisionId: string; awardTx: string },
): Promise<AwardDecision> {
  if (typeof input?.decisionId !== "string" || !UUID.test(input.decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  if (typeof input.awardTx !== "string" || !TX.test(input.awardTx)) {
    throw new AwardStagingError(NOT_A_TX);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<DecisionRow>(
        `UPDATE award_decisions SET state = 'final', award_tx = $2
          WHERE id = $1 AND state = 'pending'
          RETURNING ${RETURNING}`,
        [input.decisionId, input.awardTx.toLowerCase()],
      );
      const row = rows[0];
      // NO ROW MEANS THE DECISION IS NOT PENDING, which includes "already final". The transaction is
      // on chain either way, so this is a refusal to write the record twice and not a refusal of
      // the award — the sentence says the state, and the caller does not retry the transaction.
      if (!row) throw new AwardStagingError(NOT_FORWARD);
      return decision(row);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * Record a decision not to award, with its reason: → abandoned.
 *
 * THE CHAIN CAN ONLY RECORD AN ABSENCE. `cancelRFQ()` needs `commitCount == 0`, so after the first
 * bid the buyer cannot cancel; the only exit is to let `awardDeadline` pass and let anyone call
 * `closeNoAward()`. A deliberate decision not to award therefore has no on-chain act at all —
 * reached by a clock, triggered by a stranger. This row and an anchored AWARD_REJECTION memo are
 * the record of the decision itself.
 */
export async function abandon(
  userId: string,
  orgId: string,
  input: { decisionId: string; reason: string },
): Promise<AwardDecision> {
  if (typeof input?.decisionId !== "string" || !UUID.test(input.decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  if (typeof input.reason !== "string" || input.reason.trim() === "") {
    throw new AwardStagingError(REASON_REQUIRED);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<DecisionRow>(
        `UPDATE award_decisions SET state = 'abandoned', abandoned_reason = $2
          WHERE id = $1 AND state IN ('draft', 'pending')
          RETURNING ${RETURNING}`,
        [input.decisionId, input.reason.trim()],
      );
      const row = rows[0];
      if (!row) throw new AwardStagingError(NOT_FORWARD);
      return decision(row);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** An unsuccessful bidder's objection, during the standstill. */
export async function raiseObjection(
  userId: string,
  orgId: string,
  input: { decisionId: string; body: string },
): Promise<Objection> {
  if (typeof input?.decisionId !== "string" || !UUID.test(input.decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  if (typeof input.body !== "string" || input.body.trim() === "") {
    throw new AwardStagingError(BODY_REQUIRED);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<ObjectionRow>(
        `INSERT INTO objections (decision_id, org_id, body) VALUES ($1, $2, $3)
         RETURNING id, decision_id, org_id, body, raised_at, response, responded_at`,
        [input.decisionId, orgId, input.body.trim()],
      );
      const row = rows[0];
      if (!row) throw new AwardStagingError(NOT_A_DECISION);
      return objection(row);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** The buyer's answer. Required before the award is sent; the clock does not pause for it. */
export async function respondToObjection(
  userId: string,
  orgId: string,
  input: { objectionId: string; response: string },
): Promise<void> {
  if (typeof input?.objectionId !== "string" || !UUID.test(input.objectionId)) {
    throw new AwardStagingError(NOT_AN_OBJECTION);
  }
  if (typeof input.response !== "string" || input.response.trim() === "") {
    throw new AwardStagingError(BODY_REQUIRED);
  }
  try {
    await withTenant(userId, orgId, async (q) => {
      const { rowCount } = await q.query(
        "UPDATE objections SET response = $2, responded_at = now() WHERE id = $1",
        [input.objectionId, input.response.trim()],
      );
      if (rowCount === 0) throw new AwardStagingError(NOT_AN_OBJECTION);
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/**
 * The invited participants who have not been sent an assessment summary for this decision.
 *
 * WHAT `anchor` REFUSES ON, EXPOSED SO THE SURFACE CAN SAY WHO IS MISSING rather than only that
 * somebody is. The same query stands behind both, which is the point: a list that could drift from
 * the refusal would send a buyer round a loop they had already completed.
 *
 * THE INVITATION LIST AND NOT THE BIDDERS, which is the identity gap this system carries in three
 * places. A recommendation names an ADDRESS; a summary is owed to an ORGANISATION;
 * `participation.ts` records that an open tender admits addresses this workspace never saw. So
 * there is no way to enumerate "everyone who bid" as organisations, and the invitation list is who
 * this workspace can actually write to.
 *
 * The name is LEFT JOINed and may be null, the pattern `responsesFor` uses: `organizations` is
 * under row-level security and being findable is opt-in, so a participant who has not listed
 * themselves has no name to show. A null here is "the name is not shared with you" and not "no such
 * organisation".
 */
export async function awaitingSummary(
  userId: string,
  orgId: string,
  decisionId: string,
): Promise<{ orgId: string; name: string | null }[]> {
  if (typeof decisionId !== "string" || !UUID.test(decisionId)) {
    throw new AwardStagingError(NOT_A_DECISION);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{ org_id: string; name: string | null }>(
        `SELECT i.org_id, o.name
           FROM award_decisions d
           JOIN request_invitations i ON i.request_id = d.request_id
           LEFT JOIN organizations o ON o.id = i.org_id
          WHERE d.id = $1
            AND NOT EXISTS (
              SELECT 1 FROM assessment_summaries s
               WHERE s.decision_id = d.id AND s.org_id = i.org_id
            )
          ORDER BY o.name NULLS LAST, i.org_id`,
        [decisionId],
      );
      return rows.map((r) => ({ orgId: r.org_id, name: r.name }));
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

/** Everything recorded against one decision, for whoever may read it. */
export async function decisionDetail(
  userId: string,
  orgId: string,
  decisionId: string,
): Promise<{
  decision: AwardDecision;
  summaries: AssessmentSummary[];
  objections: Objection[];
  signOffs: { signer: string; signedAt: string }[];
} | null> {
  if (typeof decisionId !== "string" || !UUID.test(decisionId)) return null;
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<DecisionRow>(`${DECISION_COLUMNS} WHERE id = $1`, [
        decisionId,
      ]);
      const row = rows[0];
      if (!row) return null;
      /*
       * SEQUENTIAL, NOT `Promise.all`. `withTenant` hands out ONE pooled client, and pg refuses to
       * run two queries on a client that is already executing one — it warns today and removes the
       * behaviour in pg 9. Every other multi-read in this package is sequential for the same
       * reason; the parallelism that is safe is across `withTenant` calls, not inside one.
       */
      const summaries = await q.query<SummaryRow>(
        "SELECT id, decision_id, org_id, body, sent_at FROM assessment_summaries WHERE decision_id = $1 ORDER BY sent_at",
        [decisionId],
      );
      const objections = await q.query<ObjectionRow>(
        "SELECT id, decision_id, org_id, body, raised_at, response, responded_at FROM objections WHERE decision_id = $1 ORDER BY raised_at",
        [decisionId],
      );
      const signOffs = await q.query<{ signer: string; signed_at: Date }>(
        "SELECT signer, signed_at FROM award_sign_offs WHERE decision_id = $1 ORDER BY signed_at",
        [decisionId],
      );
      return {
        decision: decision(row),
        summaries: summaries.rows.map((s) => ({
          id: s.id,
          decisionId: s.decision_id,
          orgId: s.org_id,
          body: s.body,
          sentAt: new Date(s.sent_at).toISOString(),
        })),
        objections: objections.rows.map(objection),
        signOffs: signOffs.rows.map((s) => ({
          signer: s.signer,
          signedAt: new Date(s.signed_at).toISOString(),
        })),
      };
    });
  } catch (e) {
    throw asStagingError(e);
  }
}

type DecisionRow = {
  id: string;
  request_id: string;
  state: AwardState;
  name: string;
  winner: string | null;
  price: string | null;
  evaluation_hash: string | null;
  rubric_hash: string | null;
  decided_by: string;
  decided_at: Date;
  notice_sent_at: Date | null;
  standstill_ends_at: Date | null;
  recommendation_tx: string | null;
  award_tx: string | null;
  abandoned_reason: string | null;
};
type SummaryRow = { id: string; decision_id: string; org_id: string; body: string; sent_at: Date };
type ObjectionRow = {
  id: string;
  decision_id: string;
  org_id: string;
  body: string;
  raised_at: Date;
  response: string | null;
  responded_at: Date | null;
};

const RETURNING = `id, request_id, state, name, winner, price, evaluation_hash, rubric_hash,
  decided_by, decided_at, notice_sent_at, standstill_ends_at, recommendation_tx, award_tx,
  abandoned_reason`;
const DECISION_COLUMNS = `SELECT ${RETURNING} FROM award_decisions`;

const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());

function decision(r: DecisionRow): AwardDecision {
  return {
    id: r.id,
    requestId: r.request_id,
    state: r.state,
    name: r.name,
    winner: r.winner,
    // `numeric` arrives as a string through pg and stays one: a uint128 price does not survive a
    // double, and this value is quoted back to a bidder in a summary.
    price: r.price,
    evaluationHash: r.evaluation_hash,
    rubricHash: r.rubric_hash,
    decidedBy: r.decided_by,
    decidedAt: new Date(r.decided_at).toISOString(),
    noticeSentAt: iso(r.notice_sent_at),
    standstillEndsAt: iso(r.standstill_ends_at),
    recommendationTx: r.recommendation_tx,
    awardTx: r.award_tx,
    abandonedReason: r.abandoned_reason,
  };
}

function objection(r: ObjectionRow): Objection {
  return {
    id: r.id,
    decisionId: r.decision_id,
    orgId: r.org_id,
    body: r.body,
    raisedAt: new Date(r.raised_at).toISOString(),
    response: r.response,
    respondedAt: iso(r.responded_at),
  };
}

/**
 * This module's error mapping.
 *
 * 0041's two triggers raise `check_violation` with a named constraint, so a backwards transition and
 * a rewritten announcement arrive here as themselves rather than as a generic failure. A 23514 from
 * a constraint this mapping does not know is returned unchanged, so a future CHECK surfaces as
 * itself instead of being dressed as one of these.
 */
function asStagingError(e: unknown): Error {
  if (e instanceof AwardStagingError) return e;
  const { code, constraint, message } = e as {
    code?: string;
    constraint?: string;
    message?: string;
  };
  if (code === "23514") {
    if (
      constraint === "award_decisions_forward_only" ||
      constraint === "award_decisions_announced_is_frozen" ||
      constraint === "award_decisions_not_deleted"
    ) {
      return new AwardStagingError(NOT_FORWARD);
    }
    if (constraint === "award_decisions_name_present") return new AwardStagingError(NAME_REQUIRED);
    if (constraint === "award_decisions_winner_shape") return new AwardStagingError(NOT_A_WINNER);
    if (
      constraint === "award_decisions_evaluation_hash_shape" ||
      constraint === "award_decisions_rubric_hash_shape"
    ) {
      return new AwardStagingError(NOT_A_HASH);
    }
    if (
      constraint === "award_decisions_recommendation_tx_shape" ||
      constraint === "award_decisions_award_tx_shape"
    ) {
      return new AwardStagingError(NOT_A_TX);
    }
    if (constraint === "award_decisions_abandoned_names_a_reason") {
      return new AwardStagingError(REASON_REQUIRED);
    }
    if (
      constraint === "assessment_summaries_body_present" ||
      constraint === "objections_body_present" ||
      constraint === "objections_response_present"
    ) {
      return new AwardStagingError(BODY_REQUIRED);
    }
    return e as Error;
  }
  // 23505 unique_violation: the partial index, or a second summary to one organisation.
  if (code === "23505") {
    if (constraint === "award_decisions_one_live") return new AwardStagingError(ALREADY_LIVE);
    if (constraint === "assessment_summaries_decision_id_org_id_key") {
      return new AwardStagingError(ALREADY_SUMMARISED);
    }
    if (constraint === "award_sign_offs_pkey") return new AwardStagingError(ALREADY_SIGNED);
    return e as Error;
  }
  // 23503 foreign_key_violation: a request, decision or organisation that does not exist.
  if (code === "23503") {
    return new AwardStagingError(constraint?.includes("request") ? NOT_A_TENDER : NOT_A_DECISION);
  }
  // 42501 insufficient_privilege, and TWO UNRELATED FAULTS SHARE IT, as `orgWallet.ts` found: a
  // policy refusing a row written in another organisation's name, and a GRANT never applied. One
  // sends a reader to the session, the other to the migration.
  if (code === "42501") {
    return new AwardStagingError(
      /permission denied/i.test(message ?? "") ? UNAVAILABLE : NOT_YOURS,
    );
  }
  // 42883 / 42P01 / 42703: 0041 has not been applied here at all.
  if (code === "42883" || code === "42P01" || code === "42703") {
    return new AwardStagingError(UNAVAILABLE);
  }
  return e as Error;
}
