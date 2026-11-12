-- The sessionless read: what a person with no account at all may see of a tender.
--
-- Every read policy 0021 to 0025 wrote is organisation-scoped — `org_id = app.active_org()` or
-- `app.invited_to_request(...)`, both of which are built on `app.current_user_id()`. A visitor with
-- no session has `app.current_user_id()` NULL and `app.active_org()` NULL, so it satisfies no term
-- of any of them, and the public pack page the spec requires would render an empty pack for every
-- tender in the system. This migration adds the one audience those policies do not have. It adds
-- nothing else: no existing policy is widened, no existing grant is widened, and the public terms
-- below are separate objects that can be dropped on their own to drop the public audience.
--
-- THE GATE IS TWO TERMS, AND BOTH OF THEM ARE THE SPEC'S.
--
-- *Not invite-only.* The spec's *Access and notification* section decides the audience and not the
-- store: "Who may read a published pack document is decided by who may see the tender, not by
-- holding its hash. Under the `private` policy that is the owning organisation and the invited
-- suppliers. An open tender widens the audience without the store changing ... **Anonymous download
-- therefore only arises for a tender whose audience is wider than its invitee list.**" The schema's
-- discriminator for that is `requests.invite_only`, which 0001 already carries and whose own comment
-- there reads "Invite-only is the default. A request nobody was invited to is visible to its owner
-- alone."
--
-- PUBLISHED-NESS ALONE WOULD NOT DO, AND THE MARGIN IS NOT SMALL. `invite_only` defaults to true, so
-- a gate without the first term would make every tender in this database world-readable the moment
-- it was published: its documents, its closing date, its manifest root, its addenda and its
-- disclosed register, to anybody holding the request uuid. `test/publicPack.test.ts` proves that by
-- deleting the term rather than by arguing it.
--
-- *Published.* A draft pack is the buyer's private working set — there is no root, nobody has relied
-- on anything, and 0022 draws deletion around the same line. "Has a version" *is* "is published",
-- the discriminator 0025 already uses.
--
-- The two terms live in one function so the policies below cannot drift apart on them, and so that
-- deleting either term is one edit a test can be written against.
--
-- WHAT THIS DOES *NOT* GATE ON, stated because a reviewer will look for it: `requests.status`.
-- Status is the tender's lifecycle, not its audience. A `closed` tender's published pack is the
-- record of what bidders were asked to price and what their bids answer; withdrawing it at the
-- deadline would remove the basis on which every bid was priced, and `cancelled` is the same story
-- with a worse smell. `app.public_tender` below returns the status, so a page can say "this tender
-- has closed" rather than having to hide the tender to express it.

-- Is this tender's pack readable by somebody with no account at all?
--
-- Named `pack_is_public` and not `pack_is_open`: `requests.status` has a value called `open`, and a
-- function that answered "is this tender open?" with "is this pack public?" is a sentence somebody
-- would misread in a policy, which is the last place to be ambiguous.
--
-- SECURITY DEFINER for 0025's reason, doubled. An unauthenticated session can see neither the
-- `requests` row (its policy is org-scoped) nor any `pack_versions` row, so an inline EXISTS inside
-- a policy would be false for every tender and the public term would refuse everybody rather than
-- only the invite-only and the unpublished.
--
-- Pinned and schema-qualified because 0019 exists: four unpinned definer functions in this schema
-- were exploitable by a temp-table shadow — `sealedrfq_app` holds TEMP on the database, so an
-- unpinned body resolving `requests` through the caller's search_path would read a forged
-- `pg_temp.requests` and declare any tender public. `test/searchPathPinning.test.ts` asserts this
-- over the catalog rather than over a list of names, so this function is covered by it the day it
-- lands.
--
-- What it discloses, stated because EXECUTE on a function is granted to PUBLIC by default and this
-- one answers for any id it is handed: a caller holding a request uuid learns whether that tender is
-- an openly-advertised one with a published pack. The ids are `gen_random_uuid`, so holding one is
-- already most of what guessing it would buy — 0025's own argument for `app.pack_is_published`.
CREATE OR REPLACE FUNCTION app.pack_is_public(req uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (SELECT 1 FROM public.requests r WHERE r.id = req AND r.invite_only = false)
      AND EXISTS (SELECT 1 FROM public.pack_versions v WHERE v.request_id = req) $$;

GRANT EXECUTE ON FUNCTION app.pack_is_public(uuid) TO sealedrfq_app;

-- TWO MECHANISMS, ONE RULE — read this before either of the two decisions below, because they look
-- inconsistent and are not.
--
-- A policy admits a row, and a row admits every column the role holds. So wherever this file opens
-- a table to a stranger, it has to answer the same question of every granted column: may a stranger
-- see this? Two tables answer "no" for one of their columns, and they get different treatments:
--
--   * `requests`  — reached through a definer function with a column list; NO policy, NO revoke.
--   * `addenda`   — reached through a policy, with `SELECT (issued_by)` revoked from the role.
--
-- The difference is not taste, it is what each table makes available:
--
--   `requests` holds a TABLE-WIDE `SELECT` grant from 0002, so there is no column-level grant to
--   revoke — the privilege is not expressed per column at all — and re-granting it column by column
--   would change what every authenticated reader of that table may select, with `createRequest`
--   running `RETURNING *` and `loadOwned` running `SELECT r.*` over it. It also has a consumer with
--   no WHERE clause, `workspace.visibleRequests`, so a permissive policy would widen every signed-in
--   organisation's inbox and not only the public path. No revoke is available and no policy is safe,
--   so the only remaining form that can name columns is a function.
--
--   `addenda` holds COLUMN-LEVEL grants (0023) and, when 0026 was written, had no reader anywhere in
--   `packages/db` — so revoking one column cost nothing and the policy stays the ordinary mechanism
--   that every other table here uses. Revoke-plus-policy is both available and sufficient.
--
-- WHAT A LATER READER SHOULD NOT DO: do not "make these consistent" by converting one into the
-- other. Turning `requests` into a policy re-admits every column it has and every column it gains;
-- turning `addenda` into a definer function replaces a working column-level grant with a second
-- RLS-bypassing function to pin and audit. Each table has the narrowest mechanism it can carry. If
-- `addenda.issued_by` is ever needed again, the shape to reach for is neither of these two — it is
-- an owner-rights VIEW with a column list, which gives per-audience control with no search_path
-- surface to pin and leaves both 0023's grant and the base policy where they are.

-- The tender's own public facts, and the one table here that does NOT get a policy.
--
-- TWO REASONS, EITHER OF WHICH WOULD BE ENOUGH, because a permissive SELECT policy on `requests`
-- would not stay inside the public page:
--
-- 1. `requests` IS GRANTED TABLE-WIDE. 0002 granted `SELECT ON ALL TABLES IN SCHEMA public` before
--    the column-grant rule existed, and `requests` is one of the tables that grant covered — it has
--    a table-level SELECT privilege to this day, not a column list. A policy admits a row, and a
--    row admits every column the role holds, so a public policy here would publish every column of
--    `requests` that exists now *and every column a later migration adds*, which is exactly the
--    failure 0008, 0017, 0021, 0023, 0024 and 0025 write column lists to prevent. Re-granting
--    `requests` column by column would fix that, and it is not this migration's business: it would
--    change what every authenticated reader of the table may select, and `createRequest` and
--    `loadOwned` both run `RETURNING *` / `SELECT r.*` against it.
--
-- 2. THE AUTHENTICATED READ PATH OVER `requests` HAS NO WHERE CLAUSE. `workspace.visibleRequests`
--    is `SELECT r.*, ... FROM requests r ORDER BY created_at DESC` and nothing else — "the policies
--    express it once", as its comment says. A permissive policy here would therefore put every
--    openly-advertised published tender into *every signed-in organisation's inbox*, and into
--    `getRequest`, which reads through it. That may well be a feature one day; it is a product
--    decision about tender discovery, it is not the sessionless read path this migration exists to
--    open, and it must not arrive as a side effect of one.
--
-- So the public facts of a tender come through a definer function with a column list instead, which
-- is the only form that can name columns at all — and which leaves `requests` exactly as visible to
-- authenticated readers as it was before this file.
--
-- The column list, asked of each column as "may a stranger see this?":
--   id         yes — the caller supplied it.
--   title      yes — it is what a public tender page exists to show.
--   type       yes — RFI/RFQ/RFP is the procedure, which a notice states.
--   status     yes — "this tender has closed" is the honest thing to show a stranger who arrives
--              late, and hiding it would mean hiding the tender.
-- And what is deliberately left out:
--   org_id     no, for want of a use rather than for secrecy: the buyer of an openly-advertised
--              tender is not a secret, but `organizations` is org-scoped so a stranger cannot
--              resolve the uuid to a name, and an opaque identifier of the buyer buys a public page
--              nothing. Serving the buyer's *name* needs a decision about `organizations`, which is
--              a separate question and not this one.
--   invite_only  no — it is false for every row this function returns, by the gate, so it carries
--              exactly no information.
--   parent_rfi_id  no — it is the uuid of an earlier, possibly still-private RFI, and whether this
--              tender descends from one is the buyer's internal lineage.
--   created_at no — when a buyer started drafting is internal timing. `pack_versions.published_at`
--              is the date a stranger has a reason to see, and it is served.
--
-- Pinned, schema-qualified and covered by `test/searchPathPinning.test.ts` for the reasons above.
-- It bypasses row-level security, as every definer function does, so the gate is in its own WHERE
-- and a tender that fails it returns zero rows rather than an error — the same answer as a tender
-- that does not exist, which is the answer a stranger must get for both.
CREATE OR REPLACE FUNCTION app.public_tender(req uuid)
  RETURNS TABLE (id uuid, title text, type request_type, status request_status)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT r.id, r.title, r.type, r.status
     FROM public.requests r
    WHERE r.id = req AND app.pack_is_public(r.id) $$;

GRANT EXECUTE ON FUNCTION app.public_tender(uuid) TO sealedrfq_app;

-- Four separate permissive policies rather than four edited ones. Permissive policies OR together,
-- so each of these adds an audience without touching what the existing policy on its table means,
-- and a reviewer can read the public term on its own instead of diffing a compound expression.
-- Dropping these four drops the public audience and nothing else.
--
-- These four tables take policies where `requests` could not, and the difference is the two reasons
-- above read in reverse: each is granted column by column (0021, 0023, 0024), so a later column is
-- unreadable until somebody grants it deliberately; and every accessor that reads them names a
-- `request_id` in its WHERE clause, so widening them adds no row to any listing. What the widening
-- does mean, said out loud because it is a change to the authenticated application arriving in a
-- migration aimed at the public one: once this lands, any signed-in organisation holding the uuid of
-- an openly-advertised published tender can read that tender's pack, versions, addenda and disclosed
-- register. That is the intent — "an open tender widens the audience without the store changing" —
-- and it is a decision rather than an inference.
--
-- Every `pack_documents` row of a published tender belongs to some version's manifest root:
-- `addPackDocument` refuses a published pack, so after publication the only way in is
-- `issueAddendum`, which mints the covering version in the same transaction. So "the pack is
-- published" admits no document that was never published, and the public list is the effective set
-- of exactly what some root commits to.
CREATE POLICY pack_documents_public_pack ON pack_documents FOR SELECT
  USING (app.pack_is_public(request_id));

CREATE POLICY pack_versions_public_pack ON pack_versions FOR SELECT
  USING (app.pack_is_public(request_id));

CREATE POLICY addenda_public_pack ON addenda FOR SELECT
  USING (app.pack_is_public(request_id));

-- `published_at IS NOT NULL` first, and it is the one term on this page that must never be removed.
-- An undisclosed answer is a private reply to one bidder, which is the unequal advantage the whole
-- three-state register exists to prevent: 0024 already carries this term for an invited bidder, and
-- this is the same rule holding for the widest audience there is. Removing it serves the buyer's
-- private working answer to the world — `test/publicPack.test.ts` deletes it and shows the answer
-- text coming back to a reader with no account, rather than asserting that it would.
--
-- Note which side of the AND the disclosure state is on: it is a column of the row, so it is
-- checked per row, and a register with one disclosed and one undisclosed entry serves one entry.
-- The gate is per tender; the disclosure is per answer.
CREATE POLICY clarifications_public_pack ON clarifications FOR SELECT
  USING (published_at IS NOT NULL AND app.pack_is_public(request_id));

-- `addenda.issued_by` is withdrawn from the application role, because the public term above admits
-- rows of that table and a policy cannot admit a row column by column.
--
-- It is the id of the natural person in the buying organisation who issued the instrument. Asked the
-- question this migration asks of every column — may a stranger see this? — the answer is no. It is
-- opaque to a stranger today (`users` is org-scoped, so the uuid resolves to nothing), but "opaque
-- unless you can join" is not a property anybody should rely on, and even unresolved it says that
-- addenda 1 and 3 came from the same hand and 2 from another, which is the buying organisation's
-- internal process and no part of what a tender notice publishes.
--
-- This is 0024's mechanism, used for 0024's reason. `clarifications.asked_by_org` is withheld from
-- this role entirely so that "no query this process can write returns it, including one written
-- later by somebody who never read this file", and that is the only kind of guarantee a column-level
-- rule can give — grants are per role, not per audience, so a column the buyer may read and a
-- stranger may not cannot be told apart by a grant. Between losing the guarantee for everybody and
-- losing the column for everybody, this takes the second: it costs nothing today, because nothing
-- in `packages/db` reads `addenda` at all (the only `FROM addenda` in the package is inside
-- `issueAddendum`'s own `INSERT … SELECT max(number)`, and `test/packs.test.ts` asserts the stored
-- value through the privileged pool), and `addendaFor` — the reader this migration's task adds —
-- deliberately does not return it either.
--
-- AND WHY A REVOKE HERE WHERE `requests` GOT A FUNCTION: see "TWO MECHANISMS, ONE RULE" above. The
-- short form is that this table's privileges are expressed per column and had no reader, so a
-- revoke is available and costs nothing; `requests` has a table-wide grant and a WHERE-less
-- consumer, so neither a revoke nor a policy was open to it.
--
-- `clarifications.asked_at` and `clarifications.addendum_id` are the same problem answered the other
-- way, and it is worth saying so here rather than leaving the asymmetry to be discovered. Both are
-- granted, both are admitted for a disclosed row by the term above, and neither is served: the
-- accessors' shared `selectRegister` names its columns and leaves them out, because 0024 argues that
-- a bidder's question time correlates with its invitation and its downloads and the buyer holds all
-- three. They are not revoked because the buyer's own register page has a real use for `asked_at`
-- and because an answer that became an addendum needs `addendum_id` to say so. So the guarantee on
-- those two is "no accessor selects them", which is weaker than the guarantee on `asked_by_org` and
-- on `issued_by`, and a future query that reaches for either should be read with that in mind.
--
-- The INSERT privilege is untouched: `issueAddendum` still records who issued every addendum, and
-- the column is still there, still NOT NULL, still a foreign key to `users`, and still readable to
-- the migration role. This withdraws the application's ability to *read* it, not the record. If the
-- buyer's own page ever needs to name the issuer, the way back is a deliberate
-- `GRANT SELECT (issued_by) ON addenda TO sealedrfq_app` in a later migration that argues for it —
-- and that migration must also decide what to do about the public term, because the grant would
-- hand the issuer to a stranger at the same time.
REVOKE SELECT (issued_by) ON addenda FROM sealedrfq_app;

-- No new grants for the public read. Every column the sessionless accessors select is already
-- granted to `sealedrfq_app` by 0021, 0023 and 0024, and the column that was not — and must not be
-- — is `clarifications.asked_by_org`, which 0024 never granted and which nothing here changes.
-- Stated rather than left as an absence, because "the public read needed no new grant" is the
-- claim that makes the column lists in those three migrations the whole answer to what a stranger
-- can see.
