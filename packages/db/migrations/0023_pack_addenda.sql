-- An addendum: the one instrument that may change a published pack.
--
-- Every procurement regime surveyed agrees on exactly one mechanic. A change to a published tender
-- travels as a single numbered, approved instrument; it reaches every participant at once; and a
-- bidder records which instruments it has seen. That is what this table is. It is not a log of
-- edits, because an edit is not a thing a bidder can acknowledge — a number is.
--
-- There is no `tier` column, and that is a statement rather than an omission. A clarification
-- restates what the pack already meant, so it changes no root and produces no row here. A
-- fundamental change would have drawn different bidders, so it cancels and reissues rather than
-- amending. Only a material change reaches this table, so every row carries the same tier and
-- storing it would invite a row that claims otherwise. `ChangeTier` is therefore an input to
-- `issueAddendum` and never a column.

CREATE TABLE addenda (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- RESTRICT, not CASCADE, and for the reason 0022 gives about `pack_versions`: an addendum is a
  -- representation made to other organisations, and the version it minted cannot be deleted, so a
  -- cascade here would only ever be dead code that looked like permission.
  request_id  uuid NOT NULL REFERENCES requests(id) ON DELETE RESTRICT,
  -- Denormalised from `requests` so the policies below need no join, as `pack_documents` does. The
  -- write policy refuses a row whose org_id is not the active organization and `app.owns_request`
  -- confirms that organization owns the request, so the two cannot drift.
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Sequential per request from 1. This is the bidder's handle on "which instruments have you
  -- seen?", so it is a stored, consecutive number rather than the version ordinal: ordinal 1 is
  -- publication, which is no addendum, and a bidder asked to acknowledge "addendum 2" for the
  -- first change would be acknowledging something it was never sent.
  number      integer NOT NULL CHECK (number >= 1),
  -- Prose, and required. The addendum's whole function is to tell a bidder what moved; a row with
  -- a blank summary is a version mint with no explanation, which is the thing this table replaces.
  -- `btrim` so whitespace is not a summary.
  summary     text NOT NULL CONSTRAINT addenda_summary_present
                CHECK (length(btrim(summary)) BETWEEN 1 AND 4000),
  -- No ON DELETE, so a user row cannot be removed while an addendum cites it — the same choice
  -- `agent_grants.granted_by` (0014) makes. Who issued an amendment is part of the record; a null
  -- there would leave a change to a published tender with nobody behind it.
  issued_by   uuid NOT NULL REFERENCES users(id),
  issued_at   timestamptz NOT NULL DEFAULT now(),
  -- Two addenda numbered the same leave a bidder's acknowledgement pointing at either of them.
  CONSTRAINT addenda_number_once UNIQUE (request_id, number),
  -- The target of the composite reference added to `pack_versions` below.
  CONSTRAINT addenda_id_request UNIQUE (id, request_id)
);

CREATE INDEX addenda_request ON addenda (request_id);

-- The spec sketches a `pack_version_id` column here, pointing at the version the addendum creates.
-- It is deliberately not present: `pack_versions.addendum_id` already records that same one-to-one
-- fact, and two columns pointing at each other can disagree while one cannot. Keeping both would
-- also force a circular foreign key — neither row can be inserted first with both columns NOT NULL
-- — which is resolvable only by making one nullable and stamping it with an UPDATE afterwards. That
-- would mean an UPDATE policy and grant on an append-only table, to maintain a value that is
-- already derivable. `SELECT ... FROM pack_versions WHERE addendum_id = $1` is the inverse, and the
-- unique index below makes it single-valued.

-- 0021's CHECK was one-directional — `ordinal > 1 OR addendum_id IS NULL` — so publication could
-- not claim an addendum, but an ordinal-3 version citing none passed. The converse is asserted now:
-- a pack cannot change except through an addendum, so a version past the first must name the
-- instrument that minted it. Together the two CHECKs say `ordinal = 1` if and only if
-- `addendum_id IS NULL`.
--
-- 0021 deferred this to keep the insert order free, on the reasoning that a CHECK binds committed
-- state. It does not: a CHECK in Postgres is evaluated per row at statement time and cannot be
-- deferred, so this does fix the order — the addendum row is inserted first and the version row
-- carries `addendum_id` in its own INSERT. That is the order `issueAddendum` uses, and it needs no
-- UPDATE on either table. Recorded because the reasoning in 0021 is wrong even though the
-- conclusion to defer was harmless.
ALTER TABLE pack_versions
  ADD CONSTRAINT pack_versions_amendment_has_addendum
    CHECK (ordinal = 1 OR addendum_id IS NOT NULL);

-- The foreign key 0021 could not write, and composite for the reason `pack_documents.supersedes`
-- is composite: without `request_id` in the key, one tender's addendum could mint a version of
-- another tender's pack, and nothing on either tender would record that it had happened.
--
-- RESTRICT rather than CASCADE: deleting an addendum must not take the version it minted with it.
-- The version's root is what bids were priced against, and a route that removed both would be a
-- route to making a delivered bid unverifiable — the dispute this schema exists to settle.
ALTER TABLE pack_versions
  ADD CONSTRAINT pack_versions_addendum_same_request
    FOREIGN KEY (addendum_id, request_id) REFERENCES addenda (id, request_id) ON DELETE RESTRICT;

-- One addendum mints one version. Two would leave the addendum's number describing two different
-- roots, so a bidder acknowledging that number would not have said which pack it had seen.
CREATE UNIQUE INDEX pack_versions_addendum_once
  ON pack_versions (addendum_id) WHERE addendum_id IS NOT NULL;

ALTER TABLE addenda ENABLE ROW LEVEL SECURITY;

-- The same visibility as the pack itself, and for the same reason: an addendum that the invited
-- supplier cannot read is not an instrument that reaches every participant at once, which is the
-- one property every regime agrees an addendum must have. Scoped to `app.active_org()` rather than
-- `app.member_orgs()`, so a user in two organizations does not read one organization's addenda
-- while acting for the other (0007).
CREATE POLICY addenda_owner_or_invited ON addenda FOR SELECT USING (
  org_id = app.active_org() OR app.invited_to_request(request_id)
);

-- Only the owning organization issues one, and only against a request it owns. Without the
-- owns_request term a member could attach its own organization's id to somebody else's tender.
CREATE POLICY addenda_owner_write ON addenda FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

-- No UPDATE and no DELETE policy, so an addendum cannot be edited or removed on its own. That is
-- the point of a numbered instrument: rewriting a summary after the fact rewrites what bidders were
-- told they had acknowledged. The scope of the claim, as 0021 and 0022 state theirs: `org_id` still
-- cascades from `organizations`, which the application cannot delete today; and the RESTRICT on
-- `request_id` means deleting the tender cannot take an addendum either, which is already true of
-- the version it minted. The migration role owns these tables and can do as it likes.
--
-- 0002's blanket grant covered only the tables that existed then, so this one starts with nothing.
-- Column-level, so a column added by a later migration is unreadable until granted deliberately —
-- the rule 0008 and 0017 establish. `id` is not insertable: it defaults, and the row returns it.
--
-- STALE AS OF 0026, AND LEFT STANDING RATHER THAN REWRITTEN, because this file has run everywhere:
-- `0026` revokes `SELECT (issued_by)` from `sealedrfq_app`. It opened this table to a reader with no
-- account — `addenda_public_pack` admits every row of an openly-advertised published tender — and a
-- policy cannot admit a row column by column, so the id of the person who signed the instrument
-- would have been reachable by a stranger. The INSERT grant below is untouched: `issueAddendum`
-- still records the issuer, the column is still NOT NULL and still a foreign key, and the migration
-- role still reads it. So the live privilege on this table is this list MINUS `issued_by`, and 0026
-- is where the argument lives. (Comment only; no statement in this file has changed.)
GRANT SELECT (id, request_id, org_id, number, summary, issued_by, issued_at)
  ON addenda TO sealedrfq_app;
GRANT INSERT (request_id, org_id, number, summary, issued_by)
  ON addenda TO sealedrfq_app;
