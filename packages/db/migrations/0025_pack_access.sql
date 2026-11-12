-- The two records that make an addendum reachable: what each bidder has acknowledged, and who took
-- the documents.
--
-- 0023 gave the pack the one instrument that may change it. An instrument nobody can be shown to
-- have received is not an instrument, so two facts have to be recorded beside it. **Which version
-- each bidder has seen**, because "I have read the tender" is not something a bidder can be held to
-- once the tender has changed — "I have read ordinal 2" is, and that is why acknowledgement is per
-- version and not per request. And **who took the documents**, because that is the set an addendum
-- must reach: under an open tender the invitee list is not that set and does not contain it.
--
-- The spec sketches `pack_acknowledgements.pack_version_id`. It is stored here as the version's
-- *natural* key, `(request_id, ordinal)`, which `pack_versions_ordinal_once` already makes unique,
-- and the composite foreign key below therefore refuses an acknowledgement of a version that does
-- not exist. That is the same referent by a different name, and it is the only form in which the
-- refusal can be a constraint: the caller names a version by its ordinal — which is what a bidder
-- sees and what an addendum is numbered against — so a surrogate column would mean resolving the
-- ordinal in a subquery, and a subquery that matches nothing inserts nothing and raises nothing.
-- A rule enforced by an application's row count is a rule the next statement does not have.
--
-- Composite for the reason 0021, 0023 and 0024 are composite: without `request_id` in the key, one
-- tender's acknowledgement could point at another tender's version, and nothing on either tender
-- would record that it had happened.

-- Is this tender's pack published at all? One row in `pack_versions` exists only because somebody
-- published, so "has a version" *is* "is published" — the discriminator 0022 draws deletion around,
-- and no flag to keep in step with anything.
--
-- SECURITY DEFINER because the one caller that needs it has no session: the download policy below
-- is evaluated for an unauthenticated insert, and an unauthenticated session sees no `pack_versions`
-- row through that table's own policy, so an inline EXISTS would be false for every tender and the
-- term would refuse every anonymous download rather than only the ones against a draft.
--
-- Pinned and schema-qualified, because 0019 exists: four unpinned definer functions in this schema
-- were exploitable by a temp-table shadow — `sealedrfq_app` holds TEMP on the database, so an
-- unpinned body resolving `pack_versions` through the caller's search_path would read a forged
-- `pg_temp.pack_versions` and declare any tender published. `test/searchPathPinning.test.ts` asserts
-- this over the catalog rather than over a list of names, so this function is already covered by it.
--
-- What it discloses, stated because EXECUTE on a function is granted to PUBLIC by default and this
-- one answers for any id it is handed: a caller holding a request uuid learns whether that tender's
-- pack has been published. The ids are `gen_random_uuid`, so holding one is already most of what
-- guessing it would buy, and the alternative — asserting the term in a trigger, which needs no
-- EXECUTE — would move the rule out of the policies where a reader of this table will look for it.
CREATE OR REPLACE FUNCTION app.pack_is_published(req uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (SELECT 1 FROM public.pack_versions v WHERE v.request_id = req) $$;

GRANT EXECUTE ON FUNCTION app.pack_is_published(uuid) TO sealedrfq_app;

CREATE TABLE pack_acknowledgements (
  -- RESTRICT, not CASCADE, and for the reason 0023 gives: an acknowledgement is a statement one
  -- organisation made to another about what it had seen, and the version it names cannot be deleted
  -- (0022), so a cascade here would only ever be dead code that looked like permission.
  request_id      uuid NOT NULL REFERENCES requests(id) ON DELETE RESTRICT,
  -- The acknowledging bidder. The INSERT policy refuses a row whose `org_id` is not the active
  -- organisation, which is the whole of what makes this column trustworthy: an acknowledgement
  -- filed under a rival's name is a false statement about that rival, and it is the statement a bid
  -- gate will later read.
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The version, named as the bidder sees it. 1 is publication; higher ordinals were minted by an
  -- addendum, whose own number is a separate sequence (0023) — a bidder acknowledges a pack
  -- version, not an addendum, because the version is what the manifest root belongs to and the root
  -- is what a bid cites.
  ordinal         integer NOT NULL CHECK (ordinal >= 1),
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  -- One acknowledgement per organisation per version. Clicking twice is not two acknowledgements,
  -- and `acknowledgePack` inserts with ON CONFLICT DO NOTHING so it is not an error either.
  CONSTRAINT pack_acknowledgements_once PRIMARY KEY (request_id, org_id, ordinal),
  CONSTRAINT pack_acknowledgements_version_exists
    FOREIGN KEY (request_id, ordinal) REFERENCES pack_versions (request_id, ordinal)
      ON DELETE RESTRICT
);

-- The notification scope when an addendum issues. Not analytics: the question it answers is "who
-- must this reach?", which is why `downloadersFor` returns a distinct set and this table keeps every
-- row — "when did they take it?" is a different question and the log is the only place it is
-- answerable.
CREATE TABLE pack_downloads (
  -- A surrogate key, because the same organisation taking the same file twice is two downloads and
  -- both are facts. There is no natural key here.
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id       uuid NOT NULL REFERENCES requests(id) ON DELETE RESTRICT,
  -- Nullable, and this is the column the whole table is shaped around: under a policy that forbids
  -- a registration wall the downloader may have no account at all, so the store does not assume one
  -- exists. `anon_token` carries them instead.
  org_id           uuid REFERENCES organizations(id) ON DELETE CASCADE,
  -- An opaque, pseudonymous, persistent identifier supplied by the caller — nothing more.
  --
  -- WHAT IT MUST NOT BE, written here because the next person to touch the download route is the
  -- one who will be tempted: not an IP address, not a user agent, not a hash of either, and not a
  -- hash of anything else that identifies the person or the machine. The buyer reads this column.
  -- A token derived from an address makes the log a record of where each anonymous supplier sat,
  -- which nobody consented to and which a hash does not fix — the input space of an IPv4 address is
  -- enumerable in seconds, so a hash of one is the address. It is a value the route mints at random
  -- and keeps in a cookie, and its only job is to be the same token on the next request.
  --
  -- The CHECK bounds its shape, which is the only part of that a database can hold: too long for an
  -- address to pass, and no spaces or slashes, so a user agent string does not either. It cannot
  -- tell a random token from a hash, which is why the rule above is a sentence and not a constraint.
  anon_token       text CONSTRAINT pack_downloads_token_opaque
                     CHECK (anon_token IS NULL OR anon_token ~ '^[A-Za-z0-9_-]{16,128}$'),
  -- Which file. Composite against `pack_documents_id_request`, for the reason 0021 and 0023 give:
  -- without `request_id` in the key, a document of one tender could be logged against another, and
  -- the buyer would read it as somebody having taken a file it never published.
  pack_document_id uuid NOT NULL,
  at               timestamptz NOT NULL DEFAULT now(),
  -- Exactly one downloader. A row with neither names nobody and is not a notification target; a row
  -- with both makes two claims about one download and leaves `downloadersFor` to choose.
  CONSTRAINT pack_downloads_one_downloader CHECK ((org_id IS NULL) <> (anon_token IS NULL)),
  CONSTRAINT pack_downloads_document_same_request
    FOREIGN KEY (pack_document_id, request_id) REFERENCES pack_documents (id, request_id)
      ON DELETE RESTRICT
);

-- Both tables are read per tender: the bid gate asks "what has this bidder acknowledged on this
-- tender?", and the addendum asks "who took this tender's documents?".
CREATE INDEX pack_acknowledgements_request ON pack_acknowledgements (request_id, ordinal);
CREATE INDEX pack_downloads_request ON pack_downloads (request_id);

ALTER TABLE pack_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE pack_downloads        ENABLE ROW LEVEL SECURITY;

-- A bidder sees its own acknowledgements; the buyer sees every one on its tender, because "may this
-- bid be accepted against this version?" is the buyer's question. Scoped to `app.active_org()`
-- rather than `app.member_orgs()`, so a user in two organisations does not read one organisation's
-- acknowledgements while acting for the other — 0007 is the precedent and the reason.
--
-- A rival's acknowledgement is not visible to a bidder. It would say which rivals are still
-- engaged after a change, which is bid intelligence and none of their business.
CREATE POLICY pack_acknowledgements_own_or_buyer ON pack_acknowledgements FOR SELECT USING (
  org_id = app.active_org() OR app.owns_request(request_id)
);

-- An invited bidder acknowledges, in its own name. The buying organisation is deliberately absent:
-- acknowledgement is a statement a bidder makes about what it has seen, and a buyer row in this
-- table would say nothing while sitting in exactly the set a bid gate reads.
CREATE POLICY pack_acknowledgements_bidder_write ON pack_acknowledgements FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.invited_to_request(request_id)
);

-- No UPDATE and no DELETE policy, and no grant for either: an acknowledgement is not withdrawn,
-- not redated and not moved to another version. The scope of that claim, as 0021 to 0024 state
-- theirs: `org_id` still cascades from `organizations`, which has no DELETE policy today and is
-- therefore unreachable from the application; `request_id` RESTRICTs, so deleting the tender cannot
-- take an acknowledgement either, which 0022 has already made true of the version it names. The
-- migration role owns these tables and can do as it likes; that is what a migration role is.

-- The download log is the buyer's. A bidder reading it would learn which rivals are pricing the
-- work, which is the single most useful thing a competitor could be told about a sealed tender —
-- so not even the bidder's own row is visible to it, because a policy decides rows and "my own
-- download" and "a rival's download" are rows in the same shape.
CREATE POLICY pack_downloads_buyer_reads ON pack_downloads FOR SELECT USING (
  app.owns_request(request_id)
);

-- The one write in this schema that cannot consult `app.active_org()`, and the reason is in the
-- caller: a download is recorded by the public pack route for somebody who may have no account at
-- all, so there is no acting user, and `app.active_org()` is NULL by construction for every caller
-- of it. A term naming it would not make this safe; it would make the signed-in case impossible,
-- because `recordDownload` has no user id to establish a session with and so could never satisfy it.
--
-- So `org_id` on this table is the APPLICATION'S CLAIM AND NOT THE DATABASE'S FINDING. What that
-- permits, said plainly rather than left for somebody to discover: anyone who can run a statement
-- as `sealedrfq_app` can log a download against any published tender, as many times as it likes,
-- attributed to any organisation that exists or to any token of its choosing. The buyer's
-- downloader list can therefore be padded, and an organisation that never took the documents can be
-- made to appear in it — noise in a notification scope, and a misleading picture of who is engaged.
--
-- What it does not permit, which is why the shape is acceptable: nothing here reads, so no row of
-- any tender becomes visible; there is no UPDATE or DELETE policy, so an existing row cannot be
-- altered or removed and the log cannot be *shrunk*, only padded; and the term below means only a
-- tender whose pack has actually been published can accrue rows at all, so a draft tender's private
-- log cannot be written into by a stranger who has guessed a document id.
--
-- AND THE OTHER HALF OF THAT ASYMMETRY, said in the same breath because the sentence above is the
-- flattering half: the absence of an UPDATE and a DELETE path is also what makes a forged row
-- PERMANENT. A padded downloader cannot be removed through this role by anybody, the buyer whose
-- tender it is included — only by the migration role. So a rival's `org_id` written in through the
-- anonymous route makes that rival appear, permanently and in the buyer's own view, to hold
-- documents it never took; and because this list is the addendum notification scope, that is a false
-- statement about a third party inside the record that decides who an amendment must reach. The
-- padder needs a request uuid and one valid document id for the same tender, which is exactly what
-- the public pack page hands out. One-way-ness is a good property against a dishonest buyer and a
-- bad one against a padder, and both are the same missing policy. The remedy is upstream — rate
-- limiting at the route, as above — and not an UPDATE path here, which would give the buyer the
-- pruning this table exists to refuse.
--
-- Two alternatives were weighed and rejected. A SECURITY DEFINER function performing the insert
-- would bypass row-level security altogether and would still have no session to check `org_id`
-- against, so it buys nothing this policy does not have, while moving the rule out of the policies
-- and adding a fifth definer function to a schema that has already paid for unpinned ones (0019). A
-- separate login role holding INSERT on this table alone would narrow the blast radius on paper,
-- but the anonymous route runs in the same process, on the same credential store, as every other
-- query — `withTenant` is the only sanctioned path — so it separates nothing an attacker who can
-- reach the route cannot already do, and it would make this the one table whose writes are
-- reasoned about under a different role. It is the escalation if download padding ever becomes a
-- real problem; rate limiting at the route is the cheaper first answer.
--
-- The checkable version of this rule costs a signature change: pass the acting user, and add
-- `org_id IS NULL OR org_id = app.active_org()`. The anonymous path still cannot be checked, by
-- definition — an anonymous downloader is one nobody can authenticate — so the gain is confined to
-- the signed-in case. `test/packAccess.test.ts` carries a tripwire that fails the day somebody
-- makes that change, so the comment above is read rather than archaeologically reconstructed.
CREATE POLICY pack_downloads_log_write ON pack_downloads FOR INSERT WITH CHECK (
  app.pack_is_published(request_id)
);

-- 0002's blanket grant covered only the tables that existed then, so these start with nothing.
-- Column-level and never table-wide, so a column added by a later migration is unreadable until it
-- is granted deliberately rather than inheriting access from the table — the rule 0008, 0017, 0023
-- and 0024 establish.
--
-- `acknowledged_at` is readable and not insertable. It is evidence of *when* a bidder said it had
-- seen a version, which is what makes "you acknowledged ordinal 1 four days after ordinal 2 was
-- published" a sentence anybody can check; a caller-supplied value would be a backdated
-- acknowledgement, and the only reason to want one is to claim a thing that did not happen.
GRANT SELECT (request_id, org_id, ordinal, acknowledged_at) ON pack_acknowledgements TO sealedrfq_app;
GRANT INSERT (request_id, org_id, ordinal) ON pack_acknowledgements TO sealedrfq_app;

-- `at` likewise: the database's clock, not an input.
GRANT SELECT (id, request_id, pack_document_id, org_id, anon_token, at) ON pack_downloads TO sealedrfq_app;
GRANT INSERT (request_id, pack_document_id, org_id, anon_token) ON pack_downloads TO sealedrfq_app;
