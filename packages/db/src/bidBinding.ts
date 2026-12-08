import type { Hex } from "viem";
import { withTenant } from "./index.js";

/**
 * What a bid answered: the pack version it was priced against, and the terms it accepted.
 *
 * TWO FACTS WITH NOWHERE TO LIVE, WHICH IS WHY THIS MODULE EXISTS. The commitment a bid makes on
 * chain is a hash; it says neither of these things. Sub-project 1's spec says the bid carries the
 * `manifest_root` it was priced against, and that a buyer can tell current / stale / unknown at
 * opening — and `describeBinding` (apps/web/lib/v2/packBinding.ts) was built for exactly that
 * judgment and has no caller anywhere, because nothing recorded what a bid answered, so the
 * function had nothing to compare. `generateTerms` has the same hole from the other end. This
 * module is the record those two compare against.
 *
 * WHAT THE RECORD IS NOT. It is not the bid, and it is not a claim that the bid was placed: the
 * commitment lives on chain and this row is the off-chain statement that accompanies it. Nothing
 * here decides whether a stale or unbound bid may be submitted or opened — that is a gate, and
 * `describeBinding` is careful to say the same thing about itself. This only says what the bid
 * answers.
 *
 * ONE ROW PER COMPANY PER TENDER, AND IT IS NEVER REWRITTEN. 0038 grants SELECT and INSERT on named
 * columns and nothing else, and defines no UPDATE or DELETE policy. That is the whole security
 * property of the table: a bidder who could amend this row after an addendum landed could claim to
 * have priced a version they never saw, and the evidence a dispute turns on would be the evidence
 * the interested party controls. So a second attempt is a refusal (`ALREADY_RECORDED`) rather than
 * an overwrite.
 *
 * WHERE THE REFUSALS LIVE, in the sense `participation.ts` means it, because they are deliberately
 * not all here.
 *
 * The SHAPE of the two hashes is checked by the database and NOT pre-checked here. That is a
 * departure from the house habit of asking the rule before stating the sentence, and it is on
 * purpose: a regex in this file in front of 0038's CHECK is a second layer in front of a rule,
 * which is the thing that makes a test of the rule keep passing after the rule is deleted. The
 * sentence is not lost — Postgres names the constraint it refused on the error, so the mapping
 * below turns each of the three into its own sentence. What this module does do is lower-case the
 * two hashes before writing, the same normalisation `packs.ts` applies to `rubric_hash`: checksum
 * or upper-case spelling is a transport detail and the same hash, and 0038 stores one spelling so
 * that `describeBinding` can compare values rather than normalise them at every reader.
 *
 * WHO MAY READ BACK, which is the part worth reading the migration for. The bidding company's own
 * read is a one-line policy (`org_id = app.active_org()`). The buyer's is not a policy at all:
 * `bindingsForOpening` calls `app.bid_bindings_at_opening`, a `SECURITY DEFINER` function that
 * confirms the caller owns the tender AND that the latest pack deadline has passed. Before the
 * deadline the buyer gets nothing, because which version a rival priced is live bid intelligence
 * while the buyer can still issue an addendum. A time-conditioned RLS policy would have been the
 * obvious way to say that and is the exact shape that has produced this schema's visibility
 * defects; no policy on `bid_bindings` mentions the buyer at all.
 */

/**
 * A refusal a caller can show, or log.
 *
 * Its own class rather than `PackError`: recording what a bid answered is not editing a pack, and
 * the surfaces are different. The buyer's read has no error of its own to report — "not yours",
 * "still open for bidding" and "nothing recorded" are all an empty list, for the reason stated on
 * `bindingsForOpening`.
 */
export class BidBindingError extends Error {}

/** What a bid answered, as 0038 stores it and as `describeBinding` wants to read it. */
export type BidBinding = {
  /** The bidding company. */
  orgId: string;
  /** The `pack_versions.manifest_root` this bid was priced against, lower-cased. */
  manifestRoot: Hex;
  /** The hash of the terms the bidder accepted, lower-cased. */
  termsHash: Hex;
  /**
   * The transaction that carried the bid commitment, as the bidder gave it.
   *
   * THE JOIN FROM A BINDING TO A BID, and the reason 0039 exists. A bid is an address and a binding
   * is an organisation; this transaction has one sender, and that sender is the address. So a buyer
   * resolves the two by asking the chain, and nothing in this schema holds a reverse
   * address-to-company index — `orgWallet.ts`'s rule, intact.
   *
   * IT IS THE BIDDER'S CLAIM AND NOT A PROOF. Nothing here checks that this transaction exists, is
   * on the right chain, or commits on this tender; a reader who wants that follows the hash. A
   * bidder who names somebody else's transaction loses their own binding to that address, which is
   * a statement against their own interest.
   */
  commitTx: string;
  /** When the binding was recorded, ISO 8601. The database's statement, not the bidder's. */
  committedAt: string;
};

/**
 * A uuid, so a malformed id asks about a tender that cannot exist rather than raising a cast error
 * from inside the transaction. Duplicated from `packs.ts`, `participation.ts` and
 * `qualificationBinding.ts` rather than shared, for the reason the second of those gives: the
 * pattern is one line and the alternative is widening another module's surface for a constant.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * EVERY SENTENCE THIS MODULE CAN RAISE, NAMED, AND NO TWO THE SAME — the rule
 * `qualificationBinding.ts` states at length: a guard exists to give a better message than a raw
 * SQLSTATE, so the test that proves it asserts its own words, and that test is worthless if two
 * different faults answer with one sentence. Each of the three shape refusals below is reached two
 * ways — from the `typeof` guard, for a caller in untyped JavaScript, and from the constraint the
 * database names — because they are the same fact about the same value and not two faults.
 */
const NOT_A_TENDER = "that is not a tender a bid binding can be recorded against";
const NOT_A_ROOT =
  "that is not a pack version to price against (a manifest root is 0x and 64 hex digits)";
const NOT_A_TERMS_HASH =
  "that is not a hash of the terms accepted (it is 0x and 64 hex digits, as the terms are hashed)";
const NOT_A_TRANSACTION = "that is not the transaction that carried the bid commitment";
/** 0038's primary key, and a deliberate refusal: what a bid answered is a fact, not a draft. */
const ALREADY_RECORDED =
  "this organisation has already recorded what its bid on this tender answered, and that record is not rewritten";
/** 0038's INSERT policy said no: the named organisation is not the one this session acts for. */
const REFUSED = "a bid binding is recorded in your own organisation's name, and that one is not it";
/** 0038 missing, or the `GRANT EXECUTE` to `sealedrfq_app` missing. A deployment fault, said as one. */
const OPENING_UNAVAILABLE =
  "the bid binding read for opening is not available in this database, which is a migration or grant that has not been applied";

/**
 * Record what this organisation's bid on a tender was priced against, and which terms it accepted.
 *
 * `Promise<void>` rather than a row or a flag, because there is one outcome worth distinguishing
 * and it is a refusal: a second call for the same tender and organisation does NOT quietly succeed.
 * That is the opposite of `registerInterest`'s `ON CONFLICT DO NOTHING`, and the difference is the
 * point — a double-clicked registration is harmlessly the same row, whereas a second binding would
 * be a different statement about what was priced, and the one that arrives second is the one
 * written after the bidder had time to see an addendum. So the collision surfaces.
 *
 * `userId` as well as `orgId`, in the order `registerInterest` and `orgLiveWalletKind` use and for
 * their reason: `app.active_org()` (0007) returns the named organisation only if the session's own
 * user is a member of it, so naming one is a claim and not a grant. Both come from the server's
 * session and never from a request body.
 */
export async function recordBidBinding(
  userId: string,
  orgId: string,
  input: { requestId: string; manifestRoot: Hex; termsHash: Hex; commitTx: string },
): Promise<void> {
  // `typeof` before anything else, because this is reachable from untyped JavaScript, where
  // `UUID.test(undefined)` would coerce rather than refuse and `undefined.toLowerCase()` would
  // throw a TypeError that is not a refusal anybody can show.
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new BidBindingError(NOT_A_TENDER);
  }
  if (typeof input.manifestRoot !== "string") throw new BidBindingError(NOT_A_ROOT);
  if (typeof input.termsHash !== "string") throw new BidBindingError(NOT_A_TERMS_HASH);
  if (typeof input.commitTx !== "string") throw new BidBindingError(NOT_A_TRANSACTION);

  // Lower-cased, not validated: see the module docstring. 0038's CHECK is the only statement of
  // what a manifest root looks like, and it answers through `asBidBindingError` below.
  const manifestRoot = input.manifestRoot.toLowerCase();
  const termsHash = input.termsHash.toLowerCase();
  // Trimmed, so the value stored is the value validated: 0038's CHECK bounds `btrim(commit_tx)`,
  // and writing the untrimmed string would mean the column was checked on one string and holds
  // another. It is the same normalise-then-write the two hashes above get, and the reason is the
  // same — a transaction id with a stray newline is the same transaction, and a reader comparing
  // this against a chain's own spelling would find it was not.
  const commitTx = input.commitTx.trim();

  try {
    await withTenant(userId, orgId, async (q) => {
      await q.query(
        `INSERT INTO bid_bindings (request_id, org_id, manifest_root, terms_hash, commit_tx)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.requestId, orgId, manifestRoot, termsHash, commitTx],
      );
    });
  } catch (e) {
    throw asBidBindingError(e);
  }
}

/**
 * Every bid binding on a tender, for the buyer, once bidding has closed.
 *
 * An EMPTY LIST for every state that is not "here they are", and that is the design rather than a
 * shortcut. A tender this session's organisation does not own, a tender that does not exist, one
 * with no published pack, one still open for bidding, and one nobody has recorded a binding on all
 * answer the same way, because 0038's function answers them the same way. Telling them apart would
 * confirm the existence of a tender to anybody holding a uuid (0026's rule) and, worse, would turn
 * "still open" into a readable signal about a tender a buyer does not own.
 *
 * The caller that matters is the opening view, which pairs each row with `describeBinding` to say
 * current / stale / unknown. A bid with no row here is `describeBinding`'s "absent", which is a
 * statement about the bid and not about this read — which is why nothing here invents a row.
 *
 * EACH ROW NAMES ITS TRANSACTION (0039), which is how the opening view joins a binding to a bid
 * without this schema holding an address-to-company index: the transaction's sender is the bidder.
 * Resolving it is the caller's work and happens on the chain, not here — a database that followed
 * a transaction hash would be a database with an RPC client in it.
 */
export async function bindingsForOpening(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<ReadonlyArray<BidBinding>> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new BidBindingError(NOT_A_TENDER);
  }

  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query<{
        org_id: string;
        manifest_root: string;
        terms_hash: string;
        commit_tx: string;
        committed_at: Date;
      }>(
        `SELECT org_id, manifest_root, terms_hash, commit_tx, committed_at
           FROM app.bid_bindings_at_opening($1)`,
        [requestId],
      );
      return rows.map((r) => ({
        orgId: r.org_id,
        manifestRoot: r.manifest_root as Hex,
        termsHash: r.terms_hash as Hex,
        commitTx: r.commit_tx,
        // `timestamptz` arrives as a Date through pg; ISO 8601 so a caller serialising this to a
        // client does not depend on the driver's parse settings for the wire format.
        committedAt: new Date(r.committed_at).toISOString(),
      }));
    });
  } catch (e) {
    throw asBidBindingError(e);
  }
}

/**
 * This module's error mapping, and the place its sentences come from.
 *
 * The three shape refusals are told apart by the constraint Postgres names on the error rather than
 * by anything this file re-derives: one SQLSTATE, three rules, three different things for a reader
 * to go and fix. A 23514 from a constraint this mapping does not know is returned unchanged, so a
 * future CHECK on this table surfaces as itself instead of being dressed as one of these.
 */
function asBidBindingError(e: unknown): Error {
  if (e instanceof BidBindingError) return e;
  const { code, constraint, message } = e as {
    code?: string;
    constraint?: string;
    message?: string;
  };
  // 23514 check_violation: 0038's three CHECKs, each its own fact about its own value.
  if (code === "23514") {
    if (constraint === "bid_bindings_manifest_root_prefixed")
      return new BidBindingError(NOT_A_ROOT);
    if (constraint === "bid_bindings_terms_hash_prefixed") {
      return new BidBindingError(NOT_A_TERMS_HASH);
    }
    if (constraint === "bid_bindings_commit_tx_present") {
      return new BidBindingError(NOT_A_TRANSACTION);
    }
    return e as Error;
  }
  // 23505 unique_violation: the primary key. A binding for this tender and organisation is there
  // already, and the table has no UPDATE grant by design.
  if (code === "23505") return new BidBindingError(ALREADY_RECORDED);
  // 23503 foreign_key_violation: a request id no tender has. Same sentence as a malformed id,
  // because it is the same fact.
  if (code === "23503") return new BidBindingError(NOT_A_TENDER);
  // 42501 insufficient_privilege, and TWO UNRELATED FAULTS SHARE IT, as `orgWallet.ts` found: the
  // INSERT policy refusing a row written in another organisation's name, and `EXECUTE` never having
  // been granted on 0038's function. One sends a reader to the session, the other to the migration,
  // and the message is the only thing that separates them.
  if (code === "42501") {
    return new BidBindingError(
      /permission denied/i.test(message ?? "") ? OPENING_UNAVAILABLE : REFUSED,
    );
  }
  // 42883 undefined_function / 42P01 undefined_table: 0038 has not been applied here at all.
  if (code === "42883" || code === "42P01") return new BidBindingError(OPENING_UNAVAILABLE);
  // Anything else — a dropped connection, a statement timeout — is returned as it is. It is not a
  // refusal and must not be dressed as one.
  return e as Error;
}
