-- The clarification register: the question-and-answer channel that runs beside a live tender.
--
-- Two properties are the whole table. **Equal disclosure** — an answer reaches every bidder at the
-- same moment or no bidder at all — which is why answering and disclosing are two states and not
-- one: a buyer writes the answer when it has it and the register goes out as a batch. A private
-- reply to one bidder is an unequal advantage, and every procurement regime surveyed treats it as
-- one. **Anonymity of the asker** — the asker is recorded and never displayed, to the other bidders
-- or to the buyer, because routing a question to whoever can answer it should not reveal who asked.
-- A buyer who knows which bidder is unsure about the collection window knows something about that
-- bidder's price.
--
-- Named `clarifications` as the spec names it. The on-chain RFQ thread in
-- `apps/agent/src/modules/clarifications/` is a different object entirely and shares no rows with
-- this one; the accessor here is `packClarifications.ts` so the two imports cannot be confused.
--
-- This is deliberately not `addenda`. 0023 says why: a clarification restates what the pack already
-- meant, so it changes no manifest root and mints no version. The two tables are the two halves of
-- one rule — if the answer changes the pack, it travels as an addendum and `addendum_id` below
-- records which one; if it does not, it lives here and the pack is untouched.

CREATE TABLE clarifications (
  -- The default is for the migration role. The application supplies its own, because the asker
  -- cannot read this row back: see the note on the SELECT policy, where that fact is the point.
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- CASCADE, and the trigger at the bottom of this file is what narrows it: a draft register goes
  -- with the draft tender, a disclosed one refuses to.
  request_id   uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  -- Recorded, never displayed. There is no SELECT grant on this column at the bottom of the file,
  -- and that is the whole anonymity mechanism — not the accessor's column list, which is only the
  -- second of two layers. 0008 and 0017 establish the rule: a withheld column is the only durable
  -- form of withholding, because an accessor that omits a field is one careless `SELECT` away from
  -- not omitting it.
  --
  -- Stored rather than dropped because an unattributable question cannot be rate-limited and a
  -- register nobody is accountable for is a channel for abuse; the migration role can read it, and
  -- that is the right level for an abuse investigation.
  --
  -- WHAT THIS COSTS, so that nobody re-grants it absent-mindedly: the application cannot notify the
  -- asker that their question was answered, cannot show a bidder "your questions", cannot count
  -- questions per organisation to throttle them, and cannot tell a planted question from a real
  -- one. Those are real features and they are all forfeit. Granting `SELECT (asked_by_org)` to
  -- `sealedrfq_app` buys any of them back and gives up the property the table exists for, because
  -- the buyer's own view runs through the same role. If one of them is ever needed, it needs a
  -- definer function that answers the narrow question without returning the column — not a grant.
  asked_by_org uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- `btrim` so whitespace is not a question. The same bound the accessor checks, so a refusal is a
  -- sentence rather than a constraint name in the usual case.
  question     text NOT NULL CONSTRAINT clarifications_question_present
                 CHECK (length(btrim(question)) BETWEEN 1 AND 4000),
  asked_at     timestamptz NOT NULL DEFAULT now(),
  answer       text CONSTRAINT clarifications_answer_present
                 CHECK (answer IS NULL OR length(btrim(answer)) BETWEEN 1 AND 4000),
  answered_at  timestamptz,
  -- Null until the register is disclosed. Every row in one disclosure carries the same instant,
  -- because `publishClarifications` sets them in a single UPDATE and `now()` is the transaction's
  -- clock: "at once" is observable in the data and not only in the code that wrote it.
  published_at timestamptz,
  -- The addendum this answer travelled as, when the answer changed the pack rather than restating
  -- it. Composite against `addenda_id_request`, for the reason 0023 gives for the same shape on
  -- `pack_versions`: without `request_id` in the key, one tender's clarification could cite
  -- another tender's addendum and nothing on either tender would record it.
  --
  -- There is no INSERT or UPDATE grant on this column, so nothing the application can run sets it
  -- today. That is the column-grant rule applied in the writing direction: the instrument that
  -- links an answer to an addendum does not exist in this migration's accessor, so the privilege to
  -- write it is granted by the migration that builds that instrument, deliberately and visibly.
  addendum_id  uuid,
  -- An answer and its timestamp are one fact. Either alone is a row that claims to be answered and
  -- carries no answer, or carries an answer nobody can date.
  CONSTRAINT clarifications_answer_dated CHECK ((answer IS NULL) = (answered_at IS NULL)),
  -- Disclosing an unanswered question tells every rival bidder what one of them is unsure about and
  -- returns nothing for it. This is the schema half of that rule; `publishClarifications` selects
  -- only answered rows, which is the half that makes a batch disclosure skip them rather than
  -- abort. Both are deliberate: the statement is what makes publication partial, this CHECK is what
  -- makes it impossible to get wrong from anywhere else.
  CONSTRAINT clarifications_published_is_answered
    CHECK (published_at IS NULL OR answered_at IS NOT NULL),
  CONSTRAINT clarifications_addendum_same_request
    FOREIGN KEY (addendum_id, request_id) REFERENCES addenda (id, request_id) ON DELETE RESTRICT
);

-- The register is read per tender and disclosed per tender; nothing reads it per asker, because
-- nothing can.
CREATE INDEX clarifications_request ON clarifications (request_id, asked_at, id);

ALTER TABLE clarifications ENABLE ROW LEVEL SECURITY;

-- The buyer sees its register in full. A bidder sees only what has been disclosed.
--
-- `app.owns_request` rather than a denormalised `org_id` column, which is where this departs from
-- `pack_documents` and `addenda`. Those denormalise the owning organisation so the policy needs no
-- join. Here a second organisation column would sit beside `asked_by_org`, and the one thing that
-- must never happen to this table is a confusion about which of its two organisation columns is the
-- one that may be read. The helper is SECURITY DEFINER, STABLE and pinned (0007), so the join is
-- hoisted and cached per statement; the cost is a planner node and the saving is a column that
-- cannot be mistaken for the asker.
--
-- Both helpers are scoped to `app.active_org()` and not `app.member_orgs()`, so a user who belongs
-- to two organisations does not read one organisation's register while acting for the other — 0007
-- is the precedent and the reason.
--
-- Note what the bidder's term does *not* include: its own undisclosed question. That is the cost of
-- doing this with row-level security, which decides rows and not columns — showing the asker its
-- own row would have to show the row's `answer` too, and an answer in the hands of one bidder
-- before the others is exactly the unequal advantage the two states exist to prevent. A bidder gets
-- the id of its question back from `askClarification` and sees it again when the register is
-- disclosed. Giving a bidder a view of its own pending questions needs a projection that omits
-- `answer` until `published_at` is set, which is a view with its own grants, not a policy.
--
-- That has one consequence worth stating, because it looks like a defect until it is read properly:
-- `INSERT ... RETURNING id` as the asker is **refused**, because PostgreSQL applies the SELECT
-- policy to the row RETURNING would hand back and this policy does not admit the asker's own
-- undisclosed row. So `askClarification` supplies the id instead of reading it back. The refusal is
-- the undisclosed-answer rule enforced at the one point it would be most tempting to break, and it
-- is checked by the test that a bidder sees nothing before disclosure — not by a comment.
CREATE POLICY clarifications_owner_or_disclosed ON clarifications FOR SELECT USING (
  app.owns_request(request_id)
  OR (published_at IS NOT NULL AND app.invited_to_request(request_id))
);

-- An invited bidder asks, in its own name. The `asked_by_org = app.active_org()` term is what makes
-- the stored asker trustworthy: without it a bidder could file a question under a rival's
-- organisation id, and since nothing can read the column back, nothing downstream would ever
-- contradict it.
--
-- The owning organisation is deliberately absent from this policy. A buyer in the asker's seat
-- could plant a question to justify an answer it wanted to publish, and because the register
-- withholds the asker from every reader, no reader could tell the planted question from a real one.
-- A buyer with something to say unprompted says it in an addendum or a `process` pack document,
-- both of which are attributed to it.
CREATE POLICY clarifications_asker_write ON clarifications FOR INSERT WITH CHECK (
  asked_by_org = app.active_org() AND app.invited_to_request(request_id)
);

-- Answering and disclosing, both the buyer's and nobody else's.
--
-- `published_at IS NULL` in USING is the append-only guarantee, and it has to be here because this
-- table cannot have 0023's. `addenda` gets immutability for free by having no UPDATE policy at all;
-- the register must be updated twice in its life, so the line is drawn at disclosure instead: once
-- a row is disclosed no UPDATE this role can write matches it, so the answer bidders were given
-- cannot be rewritten and the disclosure cannot be withdrawn. `answerClarification` refuses the
-- same thing with a sentence, and keeps the test for it in the statement as well, because a
-- disclosure committing between its read and its write would otherwise slip through.
--
-- WITH CHECK is spelled out rather than defaulted to USING: publication sets `published_at`, so a
-- new-row check inherited from USING would refuse the very statement this policy exists to allow.
CREATE POLICY clarifications_owner_answers ON clarifications FOR UPDATE
  USING (published_at IS NULL AND app.owns_request(request_id))
  WITH CHECK (app.owns_request(request_id));

-- No DELETE policy, so the application role cannot remove a row here directly whatever the state.
-- The route that is left is the cascade from `requests`, which bypasses row-level security — and
-- that is the hole 0022 found and closed for `pack_versions`.
--
-- The argument transfers exactly. Before disclosure the register is the buyer's own working list
-- and nobody has relied on it, so throwing the draft tender away must stay cheap. Disclosure is the
-- moment the answers become representations made to other organisations: bidders price against
-- them, and a buyer who can delete them can deny after the fact what it told everyone. A closed
-- tender is precisely when that question gets asked, so the tender being over is no reason to
-- allow it.
--
-- 0022 preferred a foreign key to a trigger, and gave a good reason: a referential check needs no
-- help from the application and runs whether or not the deleting session can see the referencing
-- row. That reason does not reach this case. There 'published' was a row in another table, so a
-- RESTRICT could express it; here it is a nullable column on the row being deleted, and no foreign
-- key can be conditional on a column's value. A trigger is the only form available. It is not
-- disablable from the application role either — `ALTER TABLE ... DISABLE TRIGGER` requires
-- ownership, and `sealedrfq_app` owns nothing.
--
-- `restrict_violation` as the SQLSTATE, so a caller that already distinguishes 0022's refusal by
-- code sees this one as the same kind of answer: the delete was refused by evidence, not by
-- privilege.
CREATE OR REPLACE FUNCTION app.refuse_disclosed_clarification_delete() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'a disclosed clarification cannot be deleted'
      USING ERRCODE = 'restrict_violation',
            DETAIL = 'clarification ' || OLD.id || ' was disclosed to the bidders on this tender';
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER clarifications_disclosed_resists_delete BEFORE DELETE ON clarifications
  FOR EACH ROW EXECUTE FUNCTION app.refuse_disclosed_clarification_delete();

-- The scope of that claim, stated as 0021 and 0022 state theirs. It stops the cascade from
-- `requests`, which is the only route the application role has to these rows. It is not a claim
-- that the rows are indestructible: `asked_by_org` cascades from `organizations`, which has no
-- DELETE policy at all today and so is unreachable from the application, but would become reachable
-- the day one is added — and that migration owns the question, exactly as 0022 says. TRUNCATE does
-- not fire row triggers, and the migration role owns these tables and can do as it likes; that is
-- what a migration role is.

-- 0002's blanket grant covered only the tables that existed then, so this one starts with nothing.
-- Column-level and never table-wide, so a column added by a later migration is unreadable until it
-- is granted deliberately — the rule 0008, 0017 and 0023 establish.
--
-- `asked_by_org` is absent from the SELECT list, and that is the anonymity requirement. It is not
-- an oversight to be tidied up: `SELECT *` on this table is refused outright for this role because
-- the wildcard expands to every column, so there is no spelling of a query that quietly includes
-- the asker. `answered_at` and `published_at` are granted because the disclosure statement filters
-- on them, and a column privilege is checked in a WHERE clause as well as in a target list.
GRANT SELECT (id, request_id, question, asked_at, answer, answered_at, published_at, addendum_id)
  ON clarifications TO sealedrfq_app;

-- `id` *is* insertable, unlike every other table in this area, and for the reason the SELECT policy
-- records: the asker cannot read its own row, so `RETURNING id` is refused and the id has to travel
-- in rather than out. `asked_at` is not insertable; nor are `answer`, `answered_at` and
-- `published_at` — a question arrives unanswered, and a row inserted already answered would be an
-- answer to a question nobody was ever asked.
GRANT INSERT (id, request_id, asked_by_org, question) ON clarifications TO sealedrfq_app;

-- Two updates and no others. The question cannot be edited after it is asked, the asker cannot be
-- changed, and `addendum_id` waits for the migration that writes it.
GRANT UPDATE (answer, answered_at, published_at) ON clarifications TO sealedrfq_app;
