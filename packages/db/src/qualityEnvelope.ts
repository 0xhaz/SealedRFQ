import { withTenant } from "./index.js";

/**
 * The quality envelope: registered when a bid is prepared, sealed until a named act opens it.
 *
 * TWO ENVELOPES, AND ONLY ONE OF THEM IS THE CHAIN'S. The price envelope is the commitment hash and
 * it is stronger than anything here: during Bidding only `commitHash` is on chain and nobody —
 * including the buyer, including whoever operates this workspace — can read a price. The quality
 * envelope is the proposal document, which is off chain by necessity because the chain holds only
 * `proposalHash`, and its seal is row-level security.
 *
 * THAT SEAL IS STATED HONESTLY HERE AND IN 0042. It stops the buyer's session through the
 * application. It does not stop database access, and nothing in this module claims it does.
 *
 * WHAT THE SEAL IS NOT NEEDED FOR. The tamper-evidence is free and is the strongest property in the
 * whole arrangement: `revealBid` binds `proposalHash` into the commitment, so the document released
 * at unseal is provably the one submitted — change a byte and it no longer matches what is on chain.
 * That holds against the buyer, the supplier and the operator alike and needs no new trust.
 *
 * THE DEFECT THIS MODULE AND 0042 CLOSE WAS LIVE. Sub-project 1 stored the proposal in `documents`
 * and its own docstring said it "is sealed until sub-project 2's named unseal" — while
 * `documents_owner_or_buyer` admitted `app.owns_request(request_id)`, so the buyer could read every
 * proposal from the moment it was uploaded. 0002's policy was right about what it was written for,
 * an RFI response, and a sealed bid's proposal inherited it by sharing a table.
 */

export class EnvelopeError extends Error {}

export type BidProposal = {
  orgId: string;
  documentId: string;
  /** Bare hex, as the store holds it. The chain's form carries `0x`. */
  sha256: string;
  submittedAt: string;
};

export type EnvelopeOpening = {
  id: string;
  requestId: string;
  openedBy: string;
  openedAt: string;
  bidValidityDays: number;
  note: string | null;
  /** When scoring was locked. Evidence of an ordering, not a gate: see `lockScoring`. */
  scoresLockedAt: string | null;
  /** The bidding organisations whose envelopes this opening unsealed. */
  unsealed: string[];
  /** The people granted access at the unseal. */
  evaluators: string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;

const NOT_A_TENDER = "that is not a tender a proposal can be registered against";
const NOT_AN_OPENING = "that is not an opening";
const NOT_A_DOCUMENT = "that is not a document";
const NOT_A_HASH = "that is not a sha-256 of the document (64 hex digits, no prefix)";
const ALREADY_REGISTERED =
  "this organisation has already registered its proposal for this tender, and a proposal is final before the commitment binds its hash";
const NOT_YOURS = "that is not a tender this organisation called";
const NOTHING_TO_OPEN =
  "name at least one bidder whose envelope this opening unseals, because an opening that unseals nothing is a record of nothing";
const LOCKED_ONCE = "the scoring for this opening is already locked, and a lock is set once";
const UNAVAILABLE =
  "the quality envelope is not available in this database, which is a migration or grant that has not been applied";

/**
 * Register a bid's proposal document as its quality envelope.
 *
 * CALLED WHERE THE DOCUMENT IS STORED, not at commit time, and that is forced by the chain: the
 * proposal must be final before the commit transaction because `revealBid` binds its hash. A
 * registration that happened at commit would be registering a document the bidder could still have
 * swapped.
 *
 * A SECOND CALL IS A REFUSAL AND NOT AN OVERWRITE, `recordBidBinding`'s rule and for its reason: a
 * second proposal is a different promise, and the one that arrives second arrives after the bidder
 * has had longer to look around. The collision surfaces.
 */
export async function registerProposal(
  userId: string,
  orgId: string,
  input: { requestId: string; documentId: string; sha256: string },
): Promise<void> {
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new EnvelopeError(NOT_A_TENDER);
  }
  if (typeof input.documentId !== "string" || !UUID.test(input.documentId)) {
    throw new EnvelopeError(NOT_A_DOCUMENT);
  }
  if (typeof input.sha256 !== "string" || !SHA256.test(input.sha256)) {
    throw new EnvelopeError(NOT_A_HASH);
  }
  try {
    await withTenant(userId, orgId, async (q) => {
      await q.query(
        `INSERT INTO bid_proposals (request_id, org_id, document_id, sha256)
         VALUES ($1, $2, $3, $4)`,
        // Lower-cased, the normalisation every hash in this package gets: 0042's CHECK is written
        // against one spelling, so an upper-case digest would be refused by the constraint rather
        // than stored.
        [input.requestId, orgId, input.documentId, input.sha256.toLowerCase()],
      );
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

/** This organisation's own registered proposal for a tender, or null. */
export async function myProposal(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<BidProposal | null> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) return null;
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<ProposalRow>(
        `SELECT org_id, document_id, sha256, submitted_at
           FROM bid_proposals WHERE request_id = $1 AND org_id = $2`,
        [requestId, orgId],
      );
      return rows[0] ? proposal(rows[0]) : null;
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

/**
 * Open the envelopes: a named act, by a named officer, naming which bidders and which evaluators.
 *
 * THE WHOLE POINT IS THE RECORD, NOT THE PERMISSION. What this returns is minutes — who opened
 * what, when, who was let in — and the permission falls out of it, because `app.document_unsealed`
 * reads these rows. An implementation that granted access without writing the minutes would be the
 * same feature with the evidence removed, which is the thing every procurement regime asks for and
 * the research found missing from all seven suites it surveyed.
 *
 * SELECTIVE, AND THAT IS A PROPERTY OF THIS ENVELOPE ONLY. Naming a subset serves a staged process:
 * open the envelopes of suppliers who passed a selection stage, leave the rest sealed. It is
 * meaningless for price, which the chain publishes to everyone.
 *
 * AT LEAST ONE BIDDER, because an opening that unseals nothing is a record of nothing. The three
 * writes are one transaction, so a failure part-way leaves no half-ceremony.
 */
export async function openEnvelopes(
  userId: string,
  orgId: string,
  input: {
    requestId: string;
    /** The bidding organisations whose envelopes are opened. */
    unseal: string[];
    /** The people granted access. May be empty: the officer themselves is always `opened_by`. */
    evaluators?: string[];
    bidValidityDays?: number;
    note?: string;
  },
): Promise<EnvelopeOpening> {
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new EnvelopeError(NOT_A_TENDER);
  }
  const unseal = [...new Set(input.unseal ?? [])];
  if (unseal.length === 0) throw new EnvelopeError(NOTHING_TO_OPEN);
  if (unseal.some((o) => typeof o !== "string" || !UUID.test(o))) {
    throw new EnvelopeError("one of those is not an organisation whose envelope could be opened");
  }
  const evaluators = [...new Set(input.evaluators ?? [])];
  if (evaluators.some((u) => typeof u !== "string" || !UUID.test(u))) {
    throw new EnvelopeError("one of those is not a person who could be granted access");
  }

  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<OpeningRow>(
        `INSERT INTO envelope_openings (request_id, org_id, opened_by, bid_validity_days, note)
         VALUES ($1, $2, $3, coalesce($4, 90), $5)
         RETURNING id, request_id, opened_by, opened_at, bid_validity_days, note, scores_locked_at`,
        [input.requestId, orgId, userId, input.bidValidityDays ?? null, input.note ?? null],
      );
      const row = rows[0];
      if (!row) throw new EnvelopeError(NOT_YOURS);

      for (const target of unseal) {
        await q.query("INSERT INTO envelope_unseals (opening_id, org_id) VALUES ($1, $2)", [
          row.id,
          target,
        ]);
      }
      for (const who of evaluators) {
        await q.query("INSERT INTO opening_evaluators (opening_id, user_id) VALUES ($1, $2)", [
          row.id,
          who,
        ]);
      }
      return opening(row, unseal, evaluators);
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

/**
 * Lock the scoring for an opening.
 *
 * EVIDENCE, NOT A GATE, and the distinction is the whole of it. Prices do not all appear at
 * `revealDeadline` — each bidder reveals when they choose — so no interval is guaranteed price-free
 * and nothing here could prevent a score being written after a price was visible. What it does is
 * make the ordering CHECKABLE: this workspace timestamps the unseal and the lock, the chain
 * timestamps every reveal, and a third party compares them and sees which came first.
 *
 * That is weaker than prevention and is the honest claim. It is also the claim this system makes
 * everywhere else: after-the-fact re-checkability rather than enforcement.
 *
 * SET ONCE, by trigger as well as by this function. A lock that could be moved is a timestamp whose
 * only use — being compared against the chain's — it no longer supports.
 */
export async function lockScoring(
  userId: string,
  orgId: string,
  openingId: string,
): Promise<string> {
  if (typeof openingId !== "string" || !UUID.test(openingId)) {
    throw new EnvelopeError(NOT_AN_OPENING);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{ scores_locked_at: Date }>(
        `UPDATE envelope_openings SET scores_locked_at = now()
          WHERE id = $1 AND scores_locked_at IS NULL
          RETURNING scores_locked_at`,
        [openingId],
      );
      const row = rows[0];
      // No row is either "not yours" or "already locked"; the second is the one worth naming,
      // because a caller who sees it has the timestamp they wanted and need not retry.
      if (!row) throw new EnvelopeError(LOCKED_ONCE);
      return new Date(row.scores_locked_at).toISOString();
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

/** Every opening recorded on a tender, oldest first, for the buyer who held them. */
export async function openingsFor(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<EnvelopeOpening[]> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) return [];
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<OpeningRow>(
        `SELECT id, request_id, opened_by, opened_at, bid_validity_days, note, scores_locked_at
           FROM envelope_openings WHERE request_id = $1 ORDER BY opened_at`,
        [requestId],
      );
      const out: EnvelopeOpening[] = [];
      for (const row of rows) {
        // SEQUENTIAL: `withTenant` hands out one pooled client and pg refuses two queries on a
        // client already executing one. The parallelism that is safe here is across requests.
        const un = await q.query<{ org_id: string }>(
          "SELECT org_id FROM envelope_unseals WHERE opening_id = $1 ORDER BY org_id",
          [row.id],
        );
        const ev = await q.query<{ user_id: string }>(
          "SELECT user_id FROM opening_evaluators WHERE opening_id = $1 ORDER BY user_id",
          [row.id],
        );
        out.push(
          opening(
            row,
            un.rows.map((r) => r.org_id),
            ev.rows.map((r) => r.user_id),
          ),
        );
      }
      return out;
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

/**
 * Every bidder's registered proposal on a tender, for the buyer, once bidding has closed.
 *
 * THE SAME GATE AS `bid_bindings_at_opening` AND FOR 0038's REASON, which is worth restating because
 * it is not obvious: this read tells the buyer WHICH ORGANISATIONS have a proposal and what its hash
 * is, and that hash is on chain against an ADDRESS. So before bidding closes it would hand the buyer
 * an organisation-to-address join over identified rivals, at the one moment they can still issue an
 * addendum. After bidding closes it is the list the opening ceremony is held over.
 *
 * AN EMPTY LIST FOR EVERY STATE THAT IS NOT "here they are": not yours, no such tender, no published
 * pack, still open for bidding. A definer function rather than a policy, for 0038's argument at
 * length — a time condition joining a second table is the shape that has produced this schema's
 * visibility defects, and no policy on `bid_proposals` mentions the buyer at all.
 */
export async function proposalsAtOpening(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<BidProposal[]> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new EnvelopeError(NOT_A_TENDER);
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<ProposalRow>(
        `SELECT org_id, document_id, sha256, submitted_at
           FROM app.bid_proposals_at_opening($1)`,
        [requestId],
      );
      return rows.map(proposal);
    });
  } catch (e) {
    throw asEnvelopeError(e);
  }
}

type ProposalRow = {
  org_id: string;
  document_id: string;
  sha256: string;
  submitted_at: Date;
};
type OpeningRow = {
  id: string;
  request_id: string;
  opened_by: string;
  opened_at: Date;
  bid_validity_days: number;
  note: string | null;
  scores_locked_at: Date | null;
};

const proposal = (r: ProposalRow): BidProposal => ({
  orgId: r.org_id,
  documentId: r.document_id,
  sha256: r.sha256,
  submittedAt: new Date(r.submitted_at).toISOString(),
});

const opening = (r: OpeningRow, unsealed: string[], evaluators: string[]): EnvelopeOpening => ({
  id: r.id,
  requestId: r.request_id,
  openedBy: r.opened_by,
  openedAt: new Date(r.opened_at).toISOString(),
  bidValidityDays: Number(r.bid_validity_days),
  note: r.note,
  scoresLockedAt: r.scores_locked_at === null ? null : new Date(r.scores_locked_at).toISOString(),
  unsealed,
  evaluators,
});

/**
 * This module's error mapping.
 *
 * 0042's triggers raise `check_violation` with a named constraint, so a rewritten set of minutes and
 * a second lock arrive as themselves. A 23514 from a constraint this mapping does not know is
 * returned unchanged, so a future CHECK surfaces as itself rather than wearing one of these.
 */
function asEnvelopeError(e: unknown): Error {
  if (e instanceof EnvelopeError) return e;
  const { code, constraint, message } = e as {
    code?: string;
    constraint?: string;
    message?: string;
  };
  if (code === "23514") {
    if (constraint === "bid_proposals_sha256_shape") return new EnvelopeError(NOT_A_HASH);
    if (constraint === "envelope_openings_lock_set_once") return new EnvelopeError(LOCKED_ONCE);
    if (
      constraint === "envelope_openings_minutes_are_frozen" ||
      constraint === "envelope_openings_not_deleted"
    ) {
      return new EnvelopeError("the record of an opening is not rewritten or removed");
    }
    if (constraint === "requests_retention_covers_objection_window") {
      return new EnvelopeError(
        "a proposal retention period must be at least as long as the standstill this tender declared, because evidence for a decision has to outlive the window in which the decision can be challenged",
      );
    }
    return e as Error;
  }
  if (code === "23505") return new EnvelopeError(ALREADY_REGISTERED);
  // 23503 foreign_key_violation: a request, document, organisation or user that does not exist.
  if (code === "23503") {
    return new EnvelopeError(constraint?.includes("document") ? NOT_A_DOCUMENT : NOT_A_TENDER);
  }
  // 42501, and TWO UNRELATED FAULTS SHARE IT as `orgWallet.ts` found: a policy refusing a row
  // written in another organisation's name, and a GRANT never applied.
  if (code === "42501") {
    return new EnvelopeError(/permission denied/i.test(message ?? "") ? UNAVAILABLE : NOT_YOURS);
  }
  if (code === "42883" || code === "42P01" || code === "42703") {
    return new EnvelopeError(UNAVAILABLE);
  }
  return e as Error;
}
