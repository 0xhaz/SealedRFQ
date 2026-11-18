import { withTenant } from "./index.js";

/**
 * One credential backs one organisation's seat on one tender.
 *
 * The organisation is the subject of the qualification nullifier, so a company gets one bidding
 * seat per tender however many wallets its people hold. This module closes the mirror-image hole:
 * one *credential* walking into two organisations and taking a seat in each on the same tender,
 * which is one person bidding twice under two company names.
 *
 * PER TENDER, AND THE SCOPE IS THE DESIGN RATHER THAN A LIMITATION. The key is
 * `(credential_digest, tender_id)`, so a person who changes employer qualifies for the new company
 * on a later tender — an ordinary career move, which a global binding made unrepresentable for ever
 * with no surface able to release it. It would also have overclaimed: sub-project 1's spec records
 * that one Concordium identity can back several credentials, each with its own identifier, so a
 * global binding binds only the honest, and that spec is explicit that the
 * same-person-behind-two-companies case is a disclosure obligation and not a cryptographic
 * property. The scope also matches the thing being protected — `claimedBy` on
 * `ConcordiumQualifier` is keyed by tender. 0035 is the migration, and it carries the long version.
 *
 * WHAT IS STORED IS NOT THE CREDENTIAL. The row holds a digest computed by the caller —
 * `HMAC(binding_secret, "binding:v1" || did)`, from `apps/web/lib/v2/credentialDigest.ts` — and
 * this module never sees, logs or persists a DID. Stable for the same credential, so first-wins
 * works; one-way, so the table leaked identifies nobody. Migration 0034 is where the table and the
 * two policies are, and it carries the longer version of that reasoning.
 *
 * WHY THE SIGNATURE TAKES A USER, WHICH THE PLAN'S DID NOT. The plan names
 * `bindCredentialToOrg(orgId, credentialDigest)`. That cannot work against these policies: both of
 * them are `organization_id = app.active_org()`, and `app.active_org()` (0007) returns the named
 * organisation only if the *session's user* is a member of it — naming an organisation is a claim,
 * not a grant. With no user id every call would be refused as a policy error. So the acting user is
 * a parameter, in the order `registerInterest` uses, and both values come from the server's own
 * session (`sessionTenant`) and never from a request body: an `orgId` taken from the caller would
 * let anybody who can POST claim another company's seat against an address they control.
 *
 * HOW THE THREE ANSWERS ARE TOLD APART, because this is the part that is easy to get wrong and the
 * reason is row-level security rather than SQL. The obvious route — catch the unique violation and
 * read the existing row's `organization_id` — cannot work: the read policy hides another
 * organisation's row, so there is nothing to read. The policy is used as the oracle instead:
 *
 *   1. `INSERT ... ON CONFLICT (credential_digest, tender_id) DO NOTHING RETURNING
 *      credential_digest`. A row came back → nothing held this seat → `"bound"`.
 *   2. Nothing came back, so the seat exists. `SELECT` it by digest *and tender*. The read policy is
 *      `organization_id = app.active_org()`, so a row is visible *only if it is this
 *      organisation's* → `"already-bound-here"`. Nothing visible → it belongs to another
 *      organisation → `{ conflict: true }`.
 *
 * No `SECURITY DEFINER` function is needed, and that arrangement preserves a property worth keeping
 * deliberately: THE CALLER NEVER LEARNS WHICH ORGANISATION HOLDS THE CREDENTIAL. "A rival has
 * already qualified with this credential" is a fact about another tenant's identity, and on a
 * sealed tender it is bid intelligence. The refusal says the seat is not available and nothing
 * about whose it is — which is also why the conflict is a value and not a message.
 *
 * WHY THE TWO STATEMENTS ARE NOT A RACE. `ON CONFLICT DO NOTHING` makes step 1 one statement rather
 * than a read followed by a write, so two concurrent proofs cannot both see "unbound" and both
 * insert. The loser of the race blocks on the winner's row, skips it, and its step-2 `SELECT` —
 * `READ COMMITTED`, so a fresh snapshot per statement — sees the winner's committed row if and only
 * if the policy lets it: the same organisation gets `"already-bound-here"`, another gets the
 * conflict. The outcome is the same as if they had arrived in sequence.
 *
 * WHERE THE REFUSALS LIVE. Two pre-checks, and each is here for a reason the database cannot cover.
 * The digest's shape is checked for the *sentence* — 0034's CHECK is the rule, and
 * `test/qualificationBinding.test.ts` proves it through the privileged pool so that proof does not
 * depend on this guard. The tender id's *type* is checked for a rule the database genuinely cannot
 * hold, which `tenderParam` sets out: a `number` past 2^53 has already lost precision, and no CHECK
 * can see that an integer used to be a different integer. The column's own bounds — non-negative,
 * whole, within a uint256 — are left to 0035 and not restated.
 *
 * Everything else is the database's: the composite primary key is first-wins per tender, and the
 * INSERT policy is the only thing that makes `organization_id` mean anything. No pre-check asks
 * whether the seat is already taken, deliberately — a read before the write would be the race
 * above, and a second layer in front of the rule is how a test keeps passing after the rule is
 * gone.
 */

/**
 * A refusal a caller can show a supplier.
 *
 * Its own class rather than `ParticipationError`: registration and qualification fail for unrelated
 * reasons and a caller that has to tell "you are not registered" from "that credential is spoken
 * for" is making a distinction its user interface also has to make.
 */
export class QualificationBindingError extends Error {
  constructor(
    message: string,
    readonly refusal: BindingRefusal = "rejected",
  ) {
    super(message);
  }
}

/**
 * WHICH STATE A REFUSAL IS ABOUT, so a caller can choose what to tell somebody without reading the
 * sentence back and matching on it.
 *
 * The sentences below are this module's and a caller is meant to show them: they say what is true
 * about the row that was attempted, which is the only thing this layer knows. What they cannot say
 * is what the person in front of the caller should DO, because that depends on what the caller
 * spent to get here — and for the Concordium verify route it spent an unrepeatable presentation.
 * So the tag is what lets that route replace one sentence and propagate the other four rather than
 * flatten all five into a single "ask for a new challenge and prove again", which is what it did
 * and which was advice the one reachable case could not act on.
 *
 * `"no-seat"` IS THE ONE THAT MATTERS AND IT IS USUALLY NOT A REFUSAL AT ALL. It is raised when the
 * INSERT policy finds no membership behind the organisation the session named — and `memberships`
 * is written only by the Clerk webhook (`migrations/0009_membership_projection.sql`), so the
 * ordinary cause is a workspace created moments ago whose projection has not landed yet, not
 * somebody naming a company they are not in. A caller that tells such a person to prove again sends
 * them to spend a second credential on a request that will fail the same way.
 */
export type BindingRefusal =
  /** No membership behind the named organisation on this session, so there is no seat to write. */
  | "no-seat"
  /** The digest is not the 64 lowercase hex characters this table stores. A caller's bug. */
  | "bad-digest"
  /** The tender id is not a tender id, by type or by range. A caller's bug. */
  | "bad-tender"
  /** Refused for a reason this module did not expect to be reachable. Ours to look at. */
  | "rejected";

/**
 * What a binding attempt can report.
 *
 * `"already-bound-here"` is a success and says nothing changed: the same company qualifying a
 * second wallet, or the same person clicking twice on a slow connection, must not be told its
 * credential belongs to somebody else. `{ conflict: true }` is the one refusal a caller has to
 * decide about, and it is a value rather than a thrown error because it is an ordinary outcome of
 * an honest request — on this tender, that credential is not this company's to spend.
 */
export type BindingOutcome = "bound" | "already-bound-here" | { conflict: true };

/**
 * 64 lowercase hex characters, which is how an HMAC-SHA256 digest is written.
 *
 * Refused rather than folded, matching 0034's CHECK exactly: a caller that produced an uppercased
 * or prefixed digest disagrees with the one that produced the stored digests, and the same
 * credential would then have two values and take two seats. That is worth an error the day it
 * happens rather than a silent normalisation.
 */
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Said to anybody whose session cannot support the row they are asking for.
 *
 * It describes the row and not the world, deliberately, and it carries the `"no-seat"` tag so a
 * caller can say something more useful. The INSERT policy is `organization_id = app.active_org()`
 * and `app.active_org()` reads `memberships`, which only the Clerk webhook writes (0009) — so the
 * common cause is a projection that has not landed for a workspace created moments ago, not a
 * session naming a company it is not in. This module cannot tell those two apart, which is exactly
 * why it states the fact and leaves the instruction to the layer that knows what it spent getting
 * here.
 */
const NO_SEAT_TO_TAKE =
  "that organisation is not the one you are acting for, so no qualification can be recorded against it";

/*
 * EVERY SENTENCE THIS MODULE CAN RAISE, NAMED, AND NO TWO OF THEM THE SAME.
 *
 * Not tidiness. A guard here exists only to give a better message than a raw SQLSTATE, so the test
 * that proves the guard must assert the guard's own words — and that test is worthless if the
 * constraint underneath says the same thing, because then deleting the guard leaves the test green.
 * This file had exactly that defect: the digest guard and the mapped `23514` shared one string, so
 * removing the regex changed nothing a test could see. The pairs below are deliberately distinct,
 * and `test/qualificationBinding.test.ts` asserts the exact string in each case.
 */
const BAD_DIGEST = "that is not a credential digest (64 lowercase hex characters)";
/**
 * The same column, refused by the database instead. Reachable only with the guard above gone or
 * bypassed, so it says so: a caller cannot act on this, and whoever sees it has found a bug.
 */
const DIGEST_REFUSED_BY_DB =
  "the database refused that credential digest, which the shape guard should have caught first — this is a bug";
/** The tender id's *type*, which is this module's to judge. See `tenderParam`. */
const BAD_TENDER =
  "that is not a tender id (pass a whole number, or a bigint above 2^53 so it stays exact)";
/** The tender id's *range*, which is 0035's to judge. Raised only by that constraint. */
const TENDER_OUT_OF_RANGE =
  "that tender id is out of range (a whole number from 0 to 2^256 - 1, and not NaN)";

/**
 * Bind this credential to this organisation on this tender, first-wins.
 *
 * The digest is the caller's to compute; this function's whole job is that the first organisation
 * to present it on a given tender keeps that seat.
 */
export async function bindCredentialToOrg(
  userId: string,
  orgId: string,
  credentialDigest: string,
  tenderId: bigint | number,
): Promise<BindingOutcome> {
  // A `typeof` before the regex, because this is reachable from untyped JavaScript and
  // `DIGEST.test(undefined)` would coerce rather than refuse. The sentence names the value and not
  // the credential: there is no credential here to name.
  if (typeof credentialDigest !== "string" || !DIGEST.test(credentialDigest)) {
    throw new QualificationBindingError(BAD_DIGEST, "bad-digest");
  }
  const tender = tenderParam(tenderId);

  return withTenant(userId, orgId, async (q) => {
    try {
      /*
       * `orgId` rather than anything from the row's side: the INSERT policy refuses any other
       * value, and passing the acting organisation is what keeps a conflict surfacing as a conflict
       * instead of as a policy refusal. The two are different sentences for the user and different
       * bugs in the log.
       */
      const inserted = await q.query(
        `INSERT INTO qualification_subjects (credential_digest, organization_id, tender_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (credential_digest, tender_id) DO NOTHING
         RETURNING credential_digest`,
        [credentialDigest, orgId, tender],
      );
      if (inserted.rowCount === 1) return "bound";

      /*
       * Nothing was inserted, so this credential already has this tender's seat. Whether this
       * organisation holds it is a question only the read policy can answer, and its answer is
       * whether the row is visible. Both halves of the key are named: a row for the same credential
       * on another tender is this organisation's business but is not this seat.
       */
      const visible = await q.query(
        "SELECT 1 FROM qualification_subjects WHERE credential_digest = $1 AND tender_id = $2",
        [credentialDigest, tender],
      );
      return visible.rowCount === 1 ? "already-bound-here" : { conflict: true };
    } catch (e) {
      throw asBindingError(e);
    }
  });
}

/**
 * The tender id, as a decimal string for a `numeric` column.
 *
 * A string and not a number on the wire, following `chainTenders.ts`: "numeric accepts a decimal
 * string; a bigint would be coerced through a double by the driver", and a tender id that has been
 * through a double is a tender id that may name a different tender.
 *
 * WHICH IS ALSO THE ONE RULE THIS GUARD HOLDS THAT THE DATABASE CANNOT. 0035's CHECK refuses a
 * negative, a fraction and anything above a uint256, and those stay the column's own rules — this
 * function does not restate them. What a CHECK cannot see is that a `number` above
 * `Number.MAX_SAFE_INTEGER` has *already* lost precision before it arrived: it is a valid integer,
 * it passes every constraint, and it binds the credential to the wrong tender. Only the type the
 * caller used can reveal that, so refusing it is this layer's job and nowhere else's. The honest fix
 * at the caller is a `bigint`, which is why one is accepted.
 */
function tenderParam(tenderId: bigint | number): string {
  if (typeof tenderId === "bigint") return tenderId.toString();
  if (typeof tenderId !== "number" || !Number.isSafeInteger(tenderId)) {
    throw new QualificationBindingError(BAD_TENDER, "bad-tender");
  }
  return tenderId.toString();
}

/**
 * The binding's error mapping.
 *
 * Deliberately short, because the interesting outcomes above are not errors. What is left is the
 * states in which the session cannot support the row at all, and they share one sentence: there is
 * nothing to disclose between "you are not a member of that organisation" and "that organisation
 * does not exist", and the caller supplies neither value from a request body anyway.
 */
function asBindingError(e: unknown): Error {
  const { code, constraint } = e as { code?: string; constraint?: string };
  // 42501 insufficient_privilege: the INSERT policy refused the row. Reached when the session has
  // no active organisation — no user, or a user that is not a member of the organisation it named,
  // so `app.active_org()` is NULL and the term is not true.
  if (code === "42501") return new QualificationBindingError(NO_SEAT_TO_TAKE, "no-seat");
  // 23503 foreign_key_violation: an `organization_id` no organisation has. Unreachable from here,
  // because the policy refuses that row first — `app.active_org()` cannot return an id that is not
  // in `memberships`, and that column references `organizations` too. Mapped so that a future
  // change which loosens the policy does not turn this into a raw pg error at a route.
  if (code === "23503") return new QualificationBindingError(NO_SEAT_TO_TAKE, "no-seat");
  // 23502 not_null_violation: a null in one of the three NOT NULL columns. Unreachable by the same
  // argument as 23503 and 23514 — the guards above refuse a null digest and a null tender, and a
  // null `organization_id` fails the INSERT policy as a 42501 before NOT NULL is reached. Mapped
  // for consistency: every state this statement can end in has a sentence, so a route never shows a
  // caller a raw SQLSTATE.
  if (code === "23502") {
    return new QualificationBindingError(
      "a binding needs a credential digest, an organisation and a tender",
      "rejected",
    );
  }
  // 23505 unique_violation: the conflict, arriving as an ERROR rather than as the `{ conflict: true }`
  // the happy path returns. The accessor's own statement cannot raise it, because `ON CONFLICT
  // (credential_digest, tender_id) DO NOTHING` suppresses exactly this — so seeing it means the
  // conflict target and the key have been allowed to diverge, which is a schema bug and not a
  // caller's mistake. Hence a sentence that says the seat is taken AND that this path should not
  // exist, rather than a quiet `{ conflict: true }` that would hide the divergence.
  if (code === "23505") {
    return new QualificationBindingError(
      "that credential already holds this tender's seat, raised as a violation rather than a conflict — the ON CONFLICT target no longer matches the key, which is a bug",
      "rejected",
    );
  }
  // 23514 check_violation, and it is told apart by constraint name because two constraints can
  // raise it and they are not the same mistake.
  //
  // 0035's tender CHECK is REACHABLE: a negative or out-of-range integer passes
  // `Number.isSafeInteger`, so the guard above lets it through on purpose — the column's bounds are
  // the column's to state, and restating them here would make a test of the CHECK pass with the
  // CHECK deleted. The sentence is produced here; the rule lives in the migration.
  if (code === "23514" && constraint === "qualification_subjects_tender_is_uint256") {
    return new QualificationBindingError(TENDER_OUT_OF_RANGE, "bad-tender");
  }
  // 0034's digest CHECK, unreachable through the guard above and mapped for a future caller that
  // reaches the pool another way.
  if (code === "23514" && constraint === "qualification_subjects_digest_is_sha256_hex") {
    return new QualificationBindingError(DIGEST_REFUSED_BY_DB, "bad-digest");
  }
  // Any other CHECK on this table — a third one, added by a migration this module has not been
  // taught about. It is NOT attributed to the digest, which is what this branch used to do: naming
  // the wrong column is worse than naming none, because it sends the reader to the wrong file. The
  // constraint's own name is the most useful thing known here, so it is what the sentence carries.
  if (code === "23514") {
    return new QualificationBindingError(
      `the database refused that binding on a constraint this module does not know about${
        constraint ? ` (${constraint})` : ""
      }`,
      "rejected",
    );
  }
  return e as Error;
}
