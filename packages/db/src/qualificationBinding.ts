import { withTenant } from "./index.js";

/**
 * One credential backs one organisation's seat.
 *
 * The organisation is the subject of the qualification nullifier, so a company gets one bidding
 * seat per tender however many wallets its people hold. This module closes the mirror-image hole:
 * one *credential* walking into two organisations and taking a seat in each, which is one person
 * bidding twice under two company names — exactly what the per-organisation seat exists to stop.
 *
 * WHAT IS STORED IS NOT THE CREDENTIAL. The row holds a digest computed by the caller —
 * `HMAC(binding_secret, "binding:v1" || did)`, from `apps/web/lib/v2/credentialDigest.ts` — and
 * this module never sees, logs or persists a DID. Stable for the same credential, so first-wins
 * works; one-way, so the table leaked identifies nobody. Migration 0034 is where the table and the
 * two policies are, and it carries the longer version of this reasoning.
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
 *   1. `INSERT ... ON CONFLICT (credential_digest) DO NOTHING RETURNING credential_digest`.
 *      A row came back → nothing held this digest → `"bound"`.
 *   2. Nothing came back, so the digest exists somewhere. `SELECT` it by digest. The read policy is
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
 * WHERE THE REFUSALS LIVE. One pre-check, on the digest's shape, and it is here for the sentence
 * rather than for the rule — 0034's CHECK is the rule, and `test/qualificationBinding.test.ts`
 * proves it through the privileged pool so that proof does not depend on this guard. Everything
 * else is the database's: the primary key is first-wins, and the INSERT policy is the only thing
 * that makes `organization_id` mean anything. No pre-check asks whether the digest is already
 * bound, deliberately — a read before the write would be the race above, and a second layer in
 * front of the rule is how a test keeps passing after the rule is gone.
 */

/**
 * A refusal a caller can show a supplier.
 *
 * Its own class rather than `ParticipationError`: registration and qualification fail for unrelated
 * reasons and a caller that has to tell "you are not registered" from "that credential is spoken
 * for" is making a distinction its user interface also has to make.
 */
export class QualificationBindingError extends Error {}

/**
 * What a binding attempt can report.
 *
 * `"already-bound-here"` is a success and says nothing changed: the same company qualifying a
 * second wallet, or the same person clicking twice on a slow connection, must not be told its
 * credential belongs to somebody else. `{ conflict: true }` is the one refusal a caller has to
 * decide about, and it is a value rather than a thrown error because it is an ordinary outcome of
 * an honest request — the credential is simply not this company's to spend.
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

/** Said to anybody whose session cannot support the row they are asking for. */
const NO_SEAT_TO_TAKE =
  "that organisation is not the one you are acting for, so no qualification can be recorded against it";

/**
 * Bind this credential to this organisation, first-wins.
 *
 * The digest is the caller's to compute; this function's whole job is that the first organisation
 * to present it keeps it.
 */
export async function bindCredentialToOrg(
  userId: string,
  orgId: string,
  credentialDigest: string,
): Promise<BindingOutcome> {
  // A `typeof` before the regex, because this is reachable from untyped JavaScript and
  // `DIGEST.test(undefined)` would coerce rather than refuse. The sentence names the value and not
  // the credential: there is no credential here to name.
  if (typeof credentialDigest !== "string" || !DIGEST.test(credentialDigest)) {
    throw new QualificationBindingError(
      "that is not a credential digest (64 lowercase hex characters)",
    );
  }

  return withTenant(userId, orgId, async (q) => {
    try {
      /*
       * `orgId` rather than anything from the row's side: the INSERT policy refuses any other
       * value, and passing the acting organisation is what keeps a conflict surfacing as a conflict
       * instead of as a policy refusal. The two are different sentences for the user and different
       * bugs in the log.
       */
      const inserted = await q.query(
        `INSERT INTO qualification_subjects (credential_digest, organization_id)
         VALUES ($1, $2)
         ON CONFLICT (credential_digest) DO NOTHING
         RETURNING credential_digest`,
        [credentialDigest, orgId],
      );
      if (inserted.rowCount === 1) return "bound";

      /*
       * Nothing was inserted, so the digest is held. Whether this organisation holds it is a
       * question only the read policy can answer, and its answer is whether the row is visible.
       */
      const visible = await q.query(
        "SELECT 1 FROM qualification_subjects WHERE credential_digest = $1",
        [credentialDigest],
      );
      return visible.rowCount === 1 ? "already-bound-here" : { conflict: true };
    } catch (e) {
      throw asBindingError(e);
    }
  });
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
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege: the INSERT policy refused the row. Reached when the session has
  // no active organisation — no user, or a user that is not a member of the organisation it named,
  // so `app.active_org()` is NULL and the term is not true.
  if (code === "42501") return new QualificationBindingError(NO_SEAT_TO_TAKE);
  // 23503 foreign_key_violation: an `organization_id` no organisation has. Unreachable from here,
  // because the policy refuses that row first — `app.active_org()` cannot return an id that is not
  // in `memberships`, and that column references `organizations` too. Mapped so that a future
  // change which loosens the policy does not turn this into a raw pg error at a route.
  if (code === "23503") return new QualificationBindingError(NO_SEAT_TO_TAKE);
  // 23514 check_violation: 0034's digest CHECK. Unreachable through the guard above, and mapped for
  // the same reason — it is the constraint's sentence, not a new state.
  if (code === "23514") {
    return new QualificationBindingError(
      "that is not a credential digest (64 lowercase hex characters)",
    );
  }
  return e as Error;
}
