import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { withTenant } from "./index.js";
import { PackError } from "./packs.js";

/**
 * The clarification register: the question-and-answer channel that runs beside a live tender.
 *
 * Two properties are the whole module, and both are properties of the *schema* — this file is the
 * sentence each refusal says, not the thing that enforces it.
 *
 * **Equal disclosure.** Answering and disclosing are separate states. The buyer writes an answer
 * when it has one and the register goes out as a batch, so an answer reaches every bidder at the
 * same instant or no bidder at all. A private reply to one bidder is an unequal advantage: it is
 * the most common way a competitive process is quietly made uncompetitive, and every procurement
 * regime surveyed treats simultaneous disclosure as the remedy. `publishClarifications` is one
 * UPDATE for that reason — every row it discloses carries the same `published_at`, because that is
 * the transaction's clock, so "at once" is a fact in the data rather than a claim about the code.
 *
 * **Anonymity of the asker.** The asker is recorded and never returned — not to the other bidders,
 * and not to the buyer either. A buyer who knows which bidder is unsure about the collection window
 * knows something about that bidder's price, and a bidder who knows a rival is asking about penalty
 * clauses learns where that rival is weak. The enforcement is a column privilege: `sealedrfq_app`
 * holds no SELECT on `clarifications.asked_by_org`, so no query this process can write returns it,
 * including one written later by somebody who never read this file. The accessor below also names
 * its columns, which is a second and weaker layer — weaker because it protects only the callers
 * that go through it.
 *
 * What that costs is written out in 0024 and is worth repeating here, because the temptation will
 * arrive as a feature request: there is no way to notify the asker that their question was
 * answered, no "your questions" list for a bidder, and no per-organisation question count to
 * throttle with. Those are real features and they are all forfeit. Buying one back with
 * `GRANT SELECT (asked_by_org)` gives up the property the register exists for, because the buyer's
 * own view runs through the same role.
 *
 * Named `packClarifications` so it cannot be confused with `apps/agent/src/modules/clarifications/`,
 * which is the on-chain RFQ thread: a different object sharing no rows with this one.
 *
 * And deliberately not an addendum. A clarification restates what the pack already meant, so it
 * changes no manifest root and mints no version — 0023 and `issueAddendum` refuse the tier by name.
 * An answer that *does* change the pack is an addendum, and `clarifications.addendum_id` is where
 * the two meet; nothing here writes it yet, and 0024 grants no privilege to.
 */

/**
 * A uuid, so a malformed id asks about something that cannot exist rather than raising a cast
 * error. Duplicated from `packs.ts` rather than exported from it: the pattern is one line and the
 * alternative is widening that module's surface for a constant.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The bound the columns hold, checked here so a refusal is a sentence and not a constraint name. */
const MAX_TEXT = 4000;

/** One entry of the register as a reader sees it. The asker is not a field, by construction. */
export type RegisterEntry = {
  id: string;
  question: string;
  answer: string | null;
  publishedAt: Date | null;
};

/**
 * A bidder asks a question about a tender it was invited to.
 *
 * The asker is stored and nothing can read it back, so the policy's `asked_by_org =
 * app.active_org()` term is load-bearing in a way most write policies are not: without it a bidder
 * could file a question under a rival's name and no later read could ever contradict it, because no
 * later read can see the column at all. Anonymity and attribution have to be got right at the same
 * moment, in the INSERT, or not at all.
 *
 * The invitation is checked here as well as in the policy, and only for the sentence. `42501` says
 * nothing a caller can show a user, and "no such tender, or you were not invited to it" is one
 * refusal for the two states deliberately: an uninvited bidder must not be able to tell a tender it
 * cannot see from a tender that does not exist.
 *
 * The id is generated here rather than read back with `RETURNING`, and that is not a style choice.
 * PostgreSQL applies the SELECT policy to the row `RETURNING` would hand back, and the asker is not
 * admitted to its own undisclosed row — so `RETURNING id` is refused outright. The refusal is the
 * undisclosed-answer rule holding at the one place it would be most natural to leak: the asker
 * learns the id of the question it just asked and nothing else about the row, ever, until the
 * register is disclosed to everybody.
 */
export async function askClarification(
  userId: string,
  orgId: string,
  input: { requestId: string; question: string },
): Promise<{ id: string }> {
  // `input?.` and a `typeof` on every string: this is called from untyped JavaScript, and a
  // `.trim()` on an absent field throws a `TypeError` before the transaction opens — outside
  // `withTenant`, where no error mapping downstream would recognise it as a refusal.
  if (typeof input?.requestId !== "string" || !UUID.test(input.requestId)) {
    throw new PackError("that is not a request id");
  }
  const question = assertText(input.question, "question");

  return withTenant(userId, orgId, async (q) => {
    try {
      // The same term the INSERT policy evaluates, so the check and the policy cannot disagree
      // about who may ask.
      if (!(await invited(q, input.requestId))) {
        throw new PackError("no such tender, or you were not invited to bid for it");
      }
      const id = randomUUID();
      const result = await q.query(
        `INSERT INTO clarifications (id, request_id, asked_by_org, question)
         VALUES ($1, $2, $3, $4)`,
        [id, input.requestId, orgId, question],
      );
      if (result.rowCount !== 1) throw new PackError("could not record the question");
      return { id };
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asClarificationError(e, "no such tender, or you were not invited to bid for it");
    }
  });
}

/**
 * The buyer writes the answer. Nobody is told yet.
 *
 * `answered_at` is set and `published_at` is left null, which is the entire point of two states:
 * the buyer can answer the questions as they arrive, over days, and the register still goes out in
 * one piece. Until it does, the answer is visible to the buyer alone — not even to the bidder that
 * asked, because an answer in one bidder's hands before the others is the advantage this shape
 * exists to prevent, and row-level security decides rows rather than columns, so a row the asker
 * could see would be a row with the answer in it.
 *
 * A disclosed answer is not rewritten. The refusal is in three places and that is not redundancy
 * for its own sake: the sentence below is for the caller, the `published_at IS NULL` in the UPDATE
 * is what holds when a disclosure commits between this function's read and its write, and the
 * UPDATE policy's own `published_at IS NULL` is what holds for any other statement this role might
 * ever run. Only the last of the three is a guarantee.
 */
export async function answerClarification(
  userId: string,
  orgId: string,
  input: { id: string; answer: string },
): Promise<void> {
  if (typeof input?.id !== "string" || !UUID.test(input.id)) {
    throw new PackError("that is not a clarification id");
  }
  const answer = assertText(input.answer, "answer");

  await withTenant(userId, orgId, async (q) => {
    try {
      /*
       * Read the row first, to tell three states apart that a bare UPDATE reports as one.
       *
       * An UPDATE refused by a policy affects no rows and raises nothing, so "no such
       * clarification", "not yours to answer" and "already disclosed" would all arrive as a count
       * of zero. The first two are answered with one sentence on purpose — a bidder must not learn
       * from an error whether a clarification id it guessed exists on somebody else's tender — and
       * the third is a state the buyer needs to be told about by name.
       *
       * This read runs under the SELECT policy, so a bidder sees only disclosed rows here and the
       * ownership test below refuses it anyway.
       */
      const { rows } = await q.query<{ request_id: string; disclosed: boolean }>(
        `SELECT request_id, published_at IS NOT NULL AS disclosed
           FROM clarifications
          WHERE id = $1`,
        [input.id],
      );
      const found = rows[0];
      const mine = found !== undefined && (await owns(q, found.request_id));
      if (!mine) throw new PackError("no such clarification, or it is not yours to answer");
      if (found.disclosed) {
        throw new PackError(
          "that clarification has been disclosed to the bidders, and a disclosed answer is not rewritten",
        );
      }

      const result = await q.query(
        `UPDATE clarifications
            SET answer = $2, answered_at = now()
          WHERE id = $1 AND published_at IS NULL`,
        [input.id, answer],
      );
      // Zero rows past the checks above means the register was disclosed in the moment between
      // them and this statement. The state is the one the sentence describes, so it is the same
      // sentence.
      if (result.rowCount !== 1) {
        throw new PackError(
          "that clarification has been disclosed to the bidders, and a disclosed answer is not rewritten",
        );
      }
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asClarificationError(e, "no such clarification, or it is not yours to answer");
    }
  });
}

/**
 * Disclose every answered, undisclosed entry on this tender, in one statement.
 *
 * One statement rather than a read followed by writes, and that is the design decision worth
 * noticing. `packs.ts` takes a row lock on `requests` before the reads its writers act on, because
 * the invariants there span two tables and READ COMMITTED lets two transactions each read the
 * other's precondition. Here the read and the write are the same statement, so there is no window
 * to interleave into and no lock to take: the set disclosed is exactly the set that satisfied the
 * predicate at the moment of the write.
 *
 * It also makes "at once" literal. `now()` is the transaction's start time, so every row in one
 * disclosure carries the same `published_at` — a reader can see from the data that two answers went
 * out together, which a loop of single-row updates could not have shown.
 *
 * Unanswered entries are skipped rather than refused. A tender's register is rarely all answered at
 * the same moment, so refusing the batch would mean the buyer could never disclose anything until
 * it had answered everything — and the pressure that creates is to answer badly. Disclosing the
 * question without its answer is worse still: every rival would learn what one of them is unsure
 * about and get nothing for it. So the unanswered ones wait for the next disclosure, and 0024's
 * CHECK makes that true of any other statement as well.
 */
export async function publishClarifications(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<{ published: number }> {
  if (typeof requestId !== "string" || !UUID.test(requestId)) {
    throw new PackError("that is not a request id");
  }

  return withTenant(userId, orgId, async (q) => {
    try {
      // The same term the UPDATE policy evaluates. Without the sentence a bidder calling this
      // would silently disclose nothing and be told it had succeeded with a count of zero.
      if (!(await owns(q, requestId))) {
        throw new PackError("no such tender, or its register is not yours to disclose");
      }
      const result = await q.query(
        `UPDATE clarifications
            SET published_at = now()
          WHERE request_id = $1
            AND answered_at IS NOT NULL
            AND published_at IS NULL`,
        [requestId],
      );
      return { published: result.rowCount ?? 0 };
    } catch (e) {
      if (e instanceof PackError) throw e;
      throw asClarificationError(e, "no such tender, or its register is not yours to disclose");
    }
  });
}

/**
 * The register as this caller may see it: everything for the buyer, the disclosed entries for a
 * bidder, nothing for anybody else.
 *
 * **Never the asker.** The field does not exist on the returned shape and the column is not in the
 * SELECT list, and neither of those is the guarantee — the guarantee is that `sealedrfq_app` holds
 * no SELECT privilege on `asked_by_org`, so `SELECT *` on this table is refused outright for this
 * role and there is no spelling of a query here that could include it by accident.
 *
 * Nothing the asker is derivable from is returned either, which matters more than withholding the
 * field. This codebase has already shipped one leak of exactly that shape — a value withheld from
 * its field while something computed from it was returned alongside, so the withheld value could be
 * recovered from the reply. So: `id` is a `gen_random_uuid`, carrying nothing. `asked_at` is not
 * returned, because a bidder's own question time correlates with its invitation and its pack
 * downloads, and a buyer holds all three. `published_at` is shared by every row in a batch, so it
 * separates nobody.
 *
 * Two residual channels, named rather than hidden. The ordering is by `asked_at`, so a reader
 * learns the order questions were asked in — which bounds other askers' times against its own, and
 * is the price of a register that reads chronologically, as a published register conventionally
 * does. And the answer is the buyer's prose: a buyer that writes "as Rival Haulage asked" has
 * disclosed the asker itself, and no schema can prevent that.
 *
 * No `org_id` in the WHERE clause and no join to `organizations`, for the reasons
 * `effectivePackDocuments` records: entitlement belongs to the policy, and an inner join against an
 * organisation row a session cannot see deletes the row that referenced it (0020).
 */
export async function clarificationsFor(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<RegisterEntry[]> {
  // A list, so an unreadable or malformed tender is an empty register rather than a refusal: the
  // caller asking cannot tell "no such tender" from "nothing disclosed yet", which is the answer an
  // uninvited organisation should get.
  if (typeof requestId !== "string" || !UUID.test(requestId)) return [];
  return withTenant(userId, orgId, async (q) => selectRegister(q, requestId));
}

/**
 * One statement for the register, shared with the sessionless reader in `publicPack.ts`.
 *
 * Shared and not copied because the column list here is a *withholding* and not a convenience.
 * Three of the table's columns are deliberately absent — `asked_by_org`, which this role holds no
 * privilege on at all, and `asked_at` and `addendum_id`, which it does — and the reasons are in the
 * docstring above: a bidder's question time correlates with its invitation and its downloads, and
 * the buyer holds all three. A second copy of this statement in the public reader is a second place
 * for somebody to add `asked_at` back "because the page wants to show when it was asked", which is
 * exactly how the leak this module was written against happened: a value withheld from its field
 * while something computed from it was returned alongside.
 *
 * Note what is *not* here: no `published_at IS NOT NULL`. Disclosure is the policy's to decide —
 * `clarifications_owner_or_disclosed`, which carries that term for the buyer and for every
 * participant — and this statement must return every row the session is entitled to so that the
 * buyer can see its own undisclosed working answers. A term here would hide them from the one reader
 * who needs them, and it would also put a second layer in front of the rule that keeps an
 * undisclosed answer from the bidders until the batch reaches all of them, which sounds like
 * prudence and is really a way to make the test that proves the rule pass when the rule is gone.
 *
 * 0026's `clarifications_public_pack` was the third policy named here and 0031 dropped it: the
 * register is no longer readable without an account at all, because "a public Q&A about documents
 * nobody public can read is incoherent".
 */
export async function selectRegister(q: PoolClient, requestId: string): Promise<RegisterEntry[]> {
  const { rows } = await q.query<{
    id: string;
    question: string;
    answer: string | null;
    published_at: Date | null;
  }>(
    `SELECT id, question, answer, published_at
       FROM clarifications
      WHERE request_id = $1
      ORDER BY asked_at, id`,
    [requestId],
  );
  return rows.map((r) => ({
    id: r.id,
    question: r.question,
    answer: r.answer,
    publishedAt: r.published_at,
  }));
}

/** The policy's own term, asked as a question so a refusal can be a sentence instead of a 42501. */
async function owns(q: PoolClient, requestId: string): Promise<boolean> {
  const { rows } = await q.query<{ owns: boolean }>("SELECT app.owns_request($1) AS owns", [
    requestId,
  ]);
  return rows[0]?.owns === true;
}

async function invited(q: PoolClient, requestId: string): Promise<boolean> {
  const { rows } = await q.query<{ invited: boolean }>(
    "SELECT app.invited_to_request($1) AS invited",
    [requestId],
  );
  return rows[0]?.invited === true;
}

/**
 * Every string this module takes, guarded with `typeof` before anything is called on it.
 *
 * The parked finding this exists to not repeat: a sibling module guards one input against untyped
 * JavaScript and then calls `.trim()` on the next one unguarded, so an absent field throws a raw
 * `TypeError` from outside the transaction that no error mapping catches. There is one helper here
 * so that adding a field cannot half-guard it.
 *
 * Trimmed before it is stored, because the columns check `length(btrim(...))`: storing the untrimmed
 * value would let a 4000-character question with leading spaces pass the column and fail here, or
 * the reverse.
 */
function assertText(value: unknown, what: "question" | "answer"): string {
  if (typeof value !== "string") throw new PackError(`a ${what} is text`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_TEXT) {
    throw new PackError(`a ${what} is between 1 and ${MAX_TEXT} characters`);
  }
  return trimmed;
}

/**
 * The register's error mapping. `PackError` is reused rather than a parallel class invented: a
 * caller discriminating "this is a pack-area refusal I can show someone" should not have to learn a
 * second name for the same thing, and the clarification register is part of the pack's surface.
 *
 * `refusal` is passed in because the states behind one SQLSTATE differ by caller here, as they do
 * between `asPublishError` and `asAddendumError` in `packs.ts`: a `42501` from asking is "you were
 * not invited", and from disclosing is "that register is not yours".
 */
function asClarificationError(e: unknown, refusal: string): Error {
  const code = (e as { code?: string }).code;
  /*
   * 42501 insufficient_privilege, which is three things here and the same answer to all of them: a
   * refused row-level security policy, a refused UPDATE, or a read of a column this role does not
   * hold — which is how `asked_by_org` is withheld, so a future query that reaches for it fails
   * closed with a refusal rather than returning the asker.
   */
  if (code === "42501") return new PackError(refusal);
  // 23503 foreign_key_violation: a request id that no tender has. The policy refuses that first,
  // so this is reachable only if a tender is deleted mid-transaction.
  if (code === "23503") return new PackError(refusal);
  // 23514 check_violation: a column refused a value — a blank question or answer past the guards
  // above, or a `published_at` on an unanswered row. A caller bug rather than a state.
  if (code === "23514") return new PackError("that clarification is not storable as given");
  // 23001 restrict_violation is deliberately not mapped. It is raised by 0024's trigger on an
  // attempt to delete a disclosed clarification, which no function here does; a caller deleting a
  // tender should see the refusal as it is, not as a sentence about clarifications it did not name.
  return e as Error;
}
