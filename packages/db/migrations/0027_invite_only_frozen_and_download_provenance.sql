-- Two rules the final whole-branch review found, and they share a file because one of them is a
-- column on a table the other does not touch: there is no relation between them beyond the round
-- of work they arrived in, and splitting them into 0027 and 0028 would say there was.
--
--   1. `requests.invite_only` is frozen once the pack has a published version, because retracting
--      it turns a permanent on-chain URI into a 404.
--   2. `pack_downloads.token_presented`, so the buyer can tell a visitor who came back from a
--      one-shot fetch without any download going unlogged.

-- ============================================================================================
-- 1. A published open tender cannot be made invite-only again.
-- ============================================================================================
--
-- WHAT WAS TRUE BEFORE THIS FILE. `requests_owner_write` (0007) is FOR ALL with
-- `org_id = app.active_org()` on both sides, and `sealedrfq_app` holds a table-wide UPDATE on
-- `requests` from 0002. So one `UPDATE requests SET invite_only = true` by any member of the owning
-- organisation withdraws a published pack page from the whole world. Everything 0026 opened —
-- `app.pack_is_public`'s first term is `invite_only = false` — closes in one statement, and the
-- page answers 404.
--
-- WHY THAT PARTICULAR 404 IS THE PROBLEM, and why this stopped being a product question when the
-- publish flow started writing `metadataURI`. A 404 on `/tender/<id>` is this system's deliberate
-- answer for *no such tender*: `publicTender` returns null for a malformed id, for an id matching
-- nothing, for an invite-only tender and for an unpublished one, and the page makes all four
-- indistinguishable so that an unannounced tender's existence is not leaked. `lib/v2/publishParams.ts`
-- then writes `<origin>/tender/<id>` into `RfqCreateParams.metadataURI`, which is contract storage
-- attached to escrowed money and is not editable afterwards — and it refuses to write that url at
-- all for a tender this gate would not admit, on exactly this reasoning: "an on-chain url that
-- resolves to [a 404] would be the chain saying 'no such tender' about a tender that is real,
-- published and funded — a worse statement than saying nothing."
--
-- A retraction produces that statement by the other route. The url was true when it was signed and
-- is made false by one UPDATE, permanently, with the money still escrowed and the manifest root
-- still committed. The same argument has already been made in this schema about a different column:
-- `requests.status` is buyer-writable, and 0026 refuses to put it in the gate because a status term
-- "would be a one-UPDATE retraction of a published public record". `invite_only` is now that column
-- *and* an input to immutable storage, which is strictly the worse of the two, and it was parked
-- while the cost was only "a public page withdrawn".
--
-- WHAT IS FROZEN AND WHAT IS NOT. Only the false → true direction, and only once a version exists:
--
--   * A draft open tender can still be closed back up. Nobody has been shown anything, no root
--     exists, 0022 lets the whole request be deleted, and the pack page already serves nobody —
--     "has a version" *is* "is published", the discriminator 0022, 0025 and 0026 all draw their
--     lines around, and no second flag to keep in step with it.
--   * true → false is untouched. Opening a tender up widens an audience; it withdraws nothing and
--     falsifies no statement already made. It is also the transition the product needs and does not
--     yet have a surface for.
--   * Every other column of `requests` is untouched. This refuses one transition, not an UPDATE.
--
-- A TRIGGER, AND THE REASON IS THAT NO POLICY CAN SEE WHAT CHANGED. 0022 preferred a foreign key to
-- a trigger and gave the reason — a referential check needs no help from the application and runs
-- whether or not the deleting session can see the referencing row — and 0024 had to take the
-- trigger anyway, because its discriminator was a nullable column on the row being changed and no
-- foreign key can be conditional on a column's value. This case is 0024's, one step further on:
--
--   A foreign key cannot express it at all. There is no referencing row; the rule is about a
--   column's value moving.
--
--   A policy term cannot express it either, and this is the part worth being precise about. An
--   UPDATE policy evaluates USING against the old row and WITH CHECK against the new one, and the
--   two are separate expressions over separate rows — neither can name the other, so "this row's
--   `invite_only` was false a moment ago" is not a sentence a policy can write. The closest a
--   policy gets is a WITH CHECK over the new row alone, `NOT (invite_only AND
--   app.pack_is_published(id))`, and that is not a narrower version of this rule — it is a
--   different and wrong one: `invite_only` defaults to true and nothing in the application sets it
--   false, so every published tender in this database is invite-only *and* published, and such a
--   term would refuse every UPDATE to every one of them. `setStatusAction` closing a tender would
--   fail. The rule is about a transition, and only `OLD` and `NEW` together name a transition.
--
--   It would also mean dropping and recreating `requests_owner_write`, which is FOR ALL — so the
--   INSERT and DELETE paths would be rewritten by a migration that has business with neither.
--
-- So the trigger is not a fallback here; it is the only form that can state the rule. It is not
-- disablable from the application role either: `ALTER TABLE ... DISABLE TRIGGER` requires ownership
-- and `sealedrfq_app` owns nothing.
--
-- `app.pack_is_published` rather than an inline EXISTS, for 0025's reason and one more. The
-- function is SECURITY DEFINER and pinned, so it answers the same way whatever session runs the
-- UPDATE — an inline EXISTS would be evaluated under the caller's policies in a SECURITY INVOKER
-- trigger, and a session that cannot see the `pack_versions` row would be told the pack is
-- unpublished and allowed the retraction. It is also the same term 0025 and 0026 ask, so this file
-- cannot come to a different conclusion about what "published" means than the gate it is
-- protecting.
--
-- SECURITY INVOKER, like 0024's, and for the same reason: the body reads only `NEW` and calls one
-- definer function, so it needs no privilege of its own. Pinned and schema-qualified because 0019
-- exists — `test/searchPathPinning.test.ts` asserts the pinning over the catalog rather than over a
-- list of names, so this function is covered by it the day it lands.
--
-- `restrict_violation` as the SQLSTATE, so that a caller which already tells 0022's and 0024's
-- refusals apart by code reads this one as the same kind of answer: refused by evidence, not by
-- privilege.
CREATE OR REPLACE FUNCTION app.refuse_invite_only_retraction() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF app.pack_is_published(NEW.id) THEN
    RAISE EXCEPTION 'an openly advertised tender whose pack is published cannot be made invite-only again'
      USING ERRCODE = 'restrict_violation',
            DETAIL = 'request ' || NEW.id || ' has a published pack version, and its pack page is the public record of what bidders were asked to price';
  END IF;
  RETURN NEW;
END
$$;

-- `UPDATE OF invite_only` and a `WHEN` clause, so the ordinary UPDATE pays nothing: the first skips
-- every statement that does not mention the column, and the second skips every row whose value is
-- not making this particular move. `OLD.invite_only = false AND NEW.invite_only` is safe to write
-- as a plain comparison because the column is `NOT NULL` (0001).
CREATE TRIGGER requests_published_pack_stays_public
  BEFORE UPDATE OF invite_only ON requests
  FOR EACH ROW WHEN (OLD.invite_only = false AND NEW.invite_only = true)
  EXECUTE FUNCTION app.refuse_invite_only_retraction();

-- The scope of the claim, stated as 0021, 0022 and 0024 state theirs. It stops every UPDATE the
-- application role can write, which is the only route it has to this column. It is not a claim that
-- the value is immutable: the migration role owns the table and can do as it likes, which is what a
-- migration role is for, and nothing here speaks to a tender whose pack was never published.
--
-- No grants: no new table and no new column in this half.

-- ============================================================================================
-- 2. Which downloads came back, and which were a single fetch.
-- ============================================================================================
--
-- THE CHOICE THIS COLUMN REPLACES. A reviewer proposed that a `GET` with no token present should
-- write nothing, so that a crawler — which keeps no cookies, so every pass mints a fresh token —
-- stops padding the buyer's notification scope. That was declined, and rightly: a real supplier
-- behind a privacy extension, a corporate proxy that strips cookies, or `curl -O` would then take
-- the documents and never be logged, and the addendum that amends the pack they are pricing would
-- never reach them. Over-inclusion beats under-inclusion, because a phantom addressee costs a
-- notification and a missing one costs the procurement.
--
-- But those were not the only two options, and the route already holds the distinction: it knows
-- whether the token it is about to log was *presented* in a cookie or *minted on this request*. One
-- boolean keeps every row — nobody is missing from the scope — and still lets the buyer tell a
-- visitor who came back from a one-shot fetch. That is strictly better than either of the two
-- choices that were weighed, and it is what this column is.
--
-- WHAT IT DOES AND DOES NOT MEAN, because the obvious misreading is "false means a crawler". It
-- does not. The *first* fetch of a genuine supplier mints a token too, so a single `false` row says
-- only that this fetch began a new addressee. The signal is in the aggregate: a token that appears
-- once, with `false`, and never again, is a visitor who did not come back; a token with any `true`
-- row is one that did. `downloadersFor` reads it as `bool_or`, per addressee, and says exactly
-- that.
--
-- NULLABLE, AND NULL IS NOT A THIRD STATE OF THE SAME QUESTION. A download attributed to an
-- organisation has no token, so "was the token presented?" has no answer rather than a false one —
-- and a signed-in organisation has identified itself, which is strictly stronger than a token that
-- came back. The CHECK below ties the two columns together so neither can be written without the
-- other's agreement.
--
-- NOT A FINGERPRINT, and the paragraph 0025 writes about `anon_token` reaches this column too. It
-- is one bit about *this request*, derived from whether a cookie this process set earlier came
-- back. It is not a visit count, not a session, not a timestamp a visit can be reconstructed from.
-- The buyer reads it, as it reads the token, so nothing that identifies the person or the machine
-- may be smuggled in beside it later.
ALTER TABLE pack_downloads ADD COLUMN token_presented boolean;

-- NOT VALID, and this is a deliberate exemption rather than a convenience.
--
-- The rule is "a token row says which, and an organisation row says nothing" — and it is enforced
-- for every INSERT and UPDATE from this statement onward. What it cannot be is retroactive: the
-- rows written before this column existed carry NULL beside a token, and there is no honest value
-- to backfill them with. Writing `false` would assert that each of those fetches minted its token,
-- which nobody knows; writing `true` asserts the opposite. Deleting them to tidy the constraint is
-- the pruning this table exists to refuse — `downloadersFor`'s own comment is that a buyer who
-- could shrink this log could shrink the set an addendum had to reach and then say it had reached
-- everyone — and the migration role doing it on the buyer's behalf is the same act with better
-- manners.
--
-- So the legacy rows stay, visibly exempt (`pg_constraint.convalidated = false` records it), and
-- `bool_or` returns NULL for them, which reads as "not recorded" and is the truth. Validating this
-- constraint later is not a goal and would fail; the rows it would fail on are evidence.
ALTER TABLE pack_downloads ADD CONSTRAINT pack_downloads_token_provenance
  CHECK ((anon_token IS NULL) = (token_presented IS NULL)) NOT VALID;

-- Readable and insertable, unlike `at`: this one *is* the caller's claim, as `org_id` and
-- `anon_token` already are. It is the route saying what it saw in the cookie jar, and 0025's
-- analysis of what that permits — anyone who can run a statement as `sealedrfq_app` can log a
-- download attributed to anything it likes — extends to this column without changing: a padder who
-- can already choose the token can already choose whether to claim it was presented. What the
-- column adds is not a guarantee about a hostile caller; it is a distinction the honest route can
-- now make, which it previously threw away.
--
-- Column-level and never table-wide, the rule 0008, 0017, 0023, 0024 and 0025 establish. Stated as
-- a fresh grant on an existing table so that 0025's grant list stays the record of what 0025 did.
GRANT SELECT (token_presented) ON pack_downloads TO sealedrfq_app;
GRANT INSERT (token_presented) ON pack_downloads TO sealedrfq_app;
