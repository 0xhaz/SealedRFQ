import type { PoolClient } from "pg";
import { withTenant } from "./index.js";

/**
 * A supplier puts its own company on an open tender.
 *
 * One INSERT, and the reason this module is three functions long is that almost everything it needs
 * already exists. `request_invitations` has always meant "this organisation is a participant on
 * this tender", `app.invited_to_request` has always been a test for a row in it, and every gate
 * built on that function — the clarification register, pack acknowledgements, the effective
 * document list, the addendum notification scope — is already correct for a row written here,
 * because none of them asks how the row got there. Registration needed no new table and no rework
 * of those rules; it needed a second INSERT policy, which is 0029.
 *
 * REGISTRATION IS AUTOMATIC, AND THAT IS A DESIGN DECISION RATHER THAN A SIMPLIFICATION. There is
 * no buyer acceptance step and no pending state, because "a buyer who could decline registrations
 * on an open tender could exclude quietly, which is the thing open tendering exists to prevent."
 * A buyer screens before awarding instead, which is where screening belongs: refusing a bid is a
 * decision on the record, and refusing a registration is one nobody ever sees.
 *
 * WHAT THIS GATE IS NOT. It is a *workspace* gate, not a chain gate. An open tender admits any
 * address on chain, so a wallet that never registered here can still commit a bid; the design
 * accepts that rather than fixing it, because making the chain enforce registration would mean
 * publishing as on-chain invite-only and paying a buyer transaction per registrant — "an open
 * tender into a gate the buyer pays to keep open."
 *
 * WHERE THE REFUSALS LIVE, because they are not all in the same place and a reader should not have
 * to work that out from the code.
 *
 * Three of the four terms in `invitations_supplier_registers` are enforced by the database alone,
 * and this module does not pre-check any of them. That is a departure from the house style —
 * `askClarification` asks `app.invited_to_request` before its INSERT so that a refusal is a
 * sentence rather than a `42501` — and it is deliberate. There, the pre-check distinguishes states
 * that deserve different sentences. Here all three collapse into one refusal on purpose: an
 * invite-only tender, an unpublished one and a tender that does not exist must be indistinguishable
 * from the outside, for 0026's reason — a supplier must not be able to tell a tender it cannot see
 * from a tender that is not there. A pre-check would buy no sentence and would put a second layer
 * in front of the rule, which is a way to make the test that proves the rule keep passing after the
 * rule is gone.
 *
 * The fourth, the buyer exclusion, is pre-checked, and it is the one case where the pre-check earns
 * its place for exactly the reason the other three do not: it is the one state that must NOT be
 * answered with the refusal above. `REFUSED` says "no such tender, or it is not open for
 * registration" to somebody who cannot see the tender; said to a buyer looking at its own tender it
 * is simply false, and false in the direction that sends them hunting for a publication problem
 * they do not have.
 *
 * WHAT THE GUARD IS NOT, since it was briefly the only gate and a reader of the git history will
 * find it described that way. As of 0030 the database refuses the buyer's own `source = 'self'` row
 * twice over — `invitations_buyer_write` requires `source = 'buyer'` and
 * `invitations_supplier_registers` requires `NOT app.owns_request(...)` — so the guard produces the
 * sentence and no longer carries the rule. When 0029 landed it did carry the rule, because 0004's
 * policy was the bare term `app.owns_request(request_id)` and permissive policies OR, so the buyer's
 * row was admitted whatever 0029 said. 0030 is the file that fixed it and the place the reasoning
 * lives; `test/participation.test.ts`'s matrix block is where the database's own refusal is tested
 * with this guard out of the path.
 */

/**
 * A refusal a caller can show a supplier.
 *
 * A class of its own rather than `PackError`, which `packs.ts` and `packClarifications.ts` share.
 * Those two are the same surface — the register is part of the pack — and this is not: registration
 * is what happens *before* a supplier has a pack, and a caller discriminating "the pack refused
 * this" from "joining the tender refused this" is making a distinction its user interface also has
 * to make.
 */
export class ParticipationError extends Error {}

/**
 * A uuid, so a malformed id asks about something that cannot exist rather than raising a cast
 * error from inside the transaction. Duplicated from `packs.ts` and `packClarifications.ts` rather
 * than exported between them, for the reason the second one gives: the pattern is one line and the
 * alternative is widening another module's surface for a constant.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One refusal for every way this can fail except the buyer's.
 *
 * "No such tender" and "that tender is not open to registration" are the same sentence by design:
 * telling them apart would confirm the existence of an invite-only tender to anyone holding its
 * uuid, which is the disclosure 0026 built `app.pack_is_public` to avoid and `publicTender`
 * answers 404 for.
 */
const REFUSED = "no such tender, or it is not open for registration";

/**
 * Register this organisation as a participant on an open, published tender.
 *
 * `{ registered: false }` rather than an error when the row is already there, and that is the one
 * behaviour in this module worth as much as any refusal. A supplier double-clicking a button on a
 * slow connection must not be shown a red box about a tender it is in fact registered on: the
 * second call reports what is true — nothing changed — and the row it would have written is the row
 * already present. `ON CONFLICT DO NOTHING` makes that one statement rather than a read followed by
 * a write, so there is no window for two concurrent clicks to both see "not registered" and for one
 * of them to then fail on the primary key.
 *
 * It also keeps the earlier provenance. If the buyer invited this organisation first, the existing
 * row says `source = 'buyer'` and stays saying it: the buyer did choose them, and a later
 * self-registration is a duplicate rather than a correction.
 */
export async function registerInterest(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<{ registered: boolean }> {
  // A `typeof` before the regex, because this is reachable from untyped JavaScript and
  // `UUID.test(undefined)` would coerce rather than refuse.
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new ParticipationError("that is not a request id");
  }

  return withTenant(userId, orgId, async (q) => {
    try {
      /*
       * The one pre-check in this module, and it is here for the sentence rather than for the rule.
       * Two policy terms refuse this row underneath (0029 and 0030); what they cannot do is tell a
       * buyer looking at its own tender something other than "no such tender". See the module
       * docstring.
       */
      if (await owns(q, requestId)) {
        throw new ParticipationError(
          "that is your own tender, and the buying organisation does not register as a participant on it",
        );
      }
      const result = await q.query(
        `INSERT INTO request_invitations (request_id, org_id, source)
         VALUES ($1, $2, 'self')
         ON CONFLICT DO NOTHING`,
        [requestId, orgId],
      );
      return { registered: result.rowCount === 1 };
    } catch (e) {
      if (e instanceof ParticipationError) throw e;
      throw asParticipationError(e);
    }
  });
}

/** The policy's own term, asked as a question so a refusal can be a sentence instead of a 42501. */
async function owns(q: PoolClient, requestId: string): Promise<boolean> {
  const { rows } = await q.query<{ owns: boolean }>("SELECT app.owns_request($1) AS owns", [
    requestId,
  ]);
  return rows[0]?.owns === true;
}

/**
 * Registration's error mapping.
 *
 * Every mapped state answers with the same sentence, which is the point rather than laziness: the
 * three SQLSTATEs below correspond to "the tender is invite-only", "the tender has no published
 * pack", "you named another organisation" and "no such tender", and a supplier must not be able to
 * tell those apart.
 */
function asParticipationError(e: unknown): Error {
  const code = (e as { code?: string }).code;
  // 42501 insufficient_privilege: the row-level security policy refused the row. This is the
  // ordinary refusal — invite-only, unpublished, or an organisation that is not the active one.
  if (code === "42501") return new ParticipationError(REFUSED);
  // 23503 foreign_key_violation: a request id no tender has. The policy refuses that first, because
  // `app.pack_is_public` is false for an id matching nothing, so this is reachable only if a tender
  // is deleted inside this transaction's window.
  if (code === "23503") return new ParticipationError(REFUSED);
  // 23514 check_violation: 0029's `source IN ('buyer','self')`. Unreachable from here — this module
  // writes the literal `'self'` — so it is mapped for the next writer on this table rather than for
  // any state a caller can reach today.
  if (code === "23514") return new ParticipationError(REFUSED);
  return e as Error;
}
