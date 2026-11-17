-- One credential backs one organisation's seat, recorded without storing the credential.
--
-- The organisation is becoming the subject of the qualification nullifier — `deriveNullifier` in
-- `packages/concordium` now takes a `subjectKind`, and the web route will pass the organisation id
-- as the subject — so one company gets one bidding seat per tender however many wallets its people
-- hold. That alone leaves the mirror-image hole open: one
-- *credential* could walk into two organisations and take a seat in each, which is the same person
-- bidding twice under two company names — exactly what the per-organisation seat exists to stop.
--
-- Detecting it needs a stable per-credential value in a row, and the standing rule forbids putting
-- the DID in one. So the row holds `HMAC(binding_secret, "binding:v1" || did)`, computed in the web
-- application (`apps/web/lib/v2/credentialDigest.ts`): stable for the same credential, so
-- first-wins works; one-way, so this table leaked identifies nobody; and the same treatment the
-- nullifier itself already gets. The secret is the web application's own and NOT the agent's
-- `nullifierSecret` — two systems holding one secret is how a secret stops being one.
--
-- WHAT THE PRIMARY KEY IS. It is not an identity column and not a convenience: the uniqueness of
-- `credential_digest` **is** the first-wins rule. A second organisation presenting the same
-- credential collides on insert, and there is no other place in this system where that collision
-- could be noticed — the chain sees nullifiers, which are per tender, and would see two different
-- ones. Delete the key and the rule is gone with it, which is why `test/qualificationBinding.test.ts`
-- is proved by dropping it and watching the cross-organisation test go red.
--
-- ### CORRECTION — READ 0035 BEFORE RELYING ON THE PARAGRAPH ABOVE, added to this file after 0035
-- landed. Only comments in 0034 have been edited; not one statement has, and the file still applies
-- exactly as it did.
--
-- The paragraph above describes a key on `credential_digest` ALONE, which is what this file creates
-- and what **0035 replaces with `PRIMARY KEY (credential_digest, tender_id)`**. Three claims below
-- are therefore stale, and left in place rather than rewritten because the reasoning that produced
-- them is still worth reading:
--
--   * "uniqueness of `credential_digest`" is now uniqueness of the PAIR. One credential may back
--     two organisations' seats on two DIFFERENT tenders — a person changing employer — and is still
--     refused a second organisation's seat on the SAME tender, which is the fraud.
--   * `ON CONFLICT (credential_digest)` below is now
--     `ON CONFLICT (credential_digest, tender_id)` in `src/qualificationBinding.ts`.
--   * the global binding this file describes was both too strict (a job change was unrepresentable
--     for ever, with no surface able to release it) and too weak (one Concordium identity can back
--     several credentials, so it bound only the honest while reading as a cryptographic guarantee it
--     never was). 0035's header carries the full argument.
--
-- SO DO NOT "TIDY" THE KEY BACK TO ONE COLUMN ON THE STRENGTH OF THIS FILE. That is the regression
-- 0035 exists to prevent, and `test/qualificationBinding.test.ts` proves it by mutation both ways.
--
-- HOW THE THREE OUTCOMES ARE TOLD APART, because this is the part that is easy to get wrong and the
-- reason is row-level security rather than SQL. The caller must distinguish "newly bound" from
-- "this organisation already bound it" from "another organisation holds it". The obvious route —
-- catch the unique violation and look at the existing row's `organization_id` — cannot work here:
-- the read policy below hides another organisation's row, so there is nothing to look at. The
-- policy is therefore used as the oracle instead of fought:
--
--   INSERT ... ON CONFLICT (credential_digest) DO NOTHING RETURNING credential_digest
--   -- ^ 0035 widens this to `ON CONFLICT (credential_digest, tender_id)`, and the SELECT below to
--   --   name both halves of the key. The shape of the argument is unchanged.
--     a row came back  → the binding is new.
--     nothing came back → the digest exists somewhere; SELECT it by digest.
--       visible   → it can only be this organisation's, because that is what the policy allows.
--       invisible → it belongs to another organisation.
--
-- No SECURITY DEFINER function, and a property worth keeping deliberately: the caller never learns
-- *which* organisation holds the credential, because that is another tenant's data and "a rival has
-- already qualified with this credential" is bid intelligence. The refusal says that the seat is not
-- available, and nothing about whose it is.

CREATE TABLE qualification_subjects (
  -- The credential, as a value that is not the credential. 64 lowercase hex characters because
  -- that is what an HMAC-SHA256 digest is written as, and the CHECK is here rather than in the
  -- caller so the column's domain is a property of the table: a truncated, uppercased or
  -- empty-string digest is a row that would silently bind the wrong thing, and first-wins over a
  -- degenerate value binds every credential that produced it to whoever arrived first.
  --
  -- Lowercase only, and refused rather than folded. A digest this table cannot recognise is a bug
  -- in the caller that computed it, and normalising it here would hide the day two callers disagree
  -- about the encoding — at which point the same credential has two digests and takes two seats.
  -- `PRIMARY KEY` here, on this column alone, is what 0035 replaces with the composite
  -- `(credential_digest, tender_id)`. See the correction at the top of this file.
  credential_digest text PRIMARY KEY
    CONSTRAINT qualification_subjects_digest_is_sha256_hex
      CHECK (credential_digest ~ '^[0-9a-f]{64}$'),
  -- The organisation that holds the seat this credential backs. Trustworthy because of the INSERT
  -- policy below and for no other reason: a binding filed under a rival's name would spend that
  -- rival's one credential, and because there is no UPDATE and no DELETE path it would spend it
  -- permanently.
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- When, from the database's clock and never from an input. It is evidence of which organisation
  -- was first, and a caller-supplied value would be a backdated claim to a seat. Not granted for
  -- insert below, which is what makes that true rather than merely intended.
  bound_at timestamptz NOT NULL DEFAULT now()
);

-- No index beyond the primary key, stated so the next reader does not take its absence for an
-- oversight. Every read of this table is by digest — that is the only question it answers — and the
-- primary key serves it. `organization_id` is never a search key here: "has this organisation
-- qualified?" is answered on chain, per tender, by `claimedBy`.
--
-- The CASCADE above, with the same scope the 0021–0025 tables state for theirs: `organizations` has
-- no DELETE policy, so deleting one is unreachable from the application role and the cascade is not
-- a path anybody can take. Through the migration role it means deleting an organisation releases
-- the credentials bound to it, which is the right answer for a tenant that no longer exists —
-- RESTRICT would instead make this table the thing that refuses to let a company be removed.

ALTER TABLE qualification_subjects ENABLE ROW LEVEL SECURITY;

-- An organisation sees its own bindings and nothing else. Not even the existence of another
-- organisation's row, and that invisibility is load-bearing twice over: it is what keeps "a rival
-- holds this credential" from being readable, and it is the oracle the accessor uses to tell
-- "already bound here" from "bound elsewhere" (see the module docstring and the note above).
--
-- `app.active_org()` and never `app.member_orgs()`, for 0007's reason: acting for an organisation
-- is a claim the session makes, and the function is what checks the membership behind it. A user in
-- two organisations therefore reads one organisation's bindings while acting for it, and not both.
--
-- The buyer is deliberately absent, unlike `pack_acknowledgements`. A buyer has no use for this
-- table — it decides nothing a buyer does — and a buyer who could read it could tell which of its
-- bidders had qualified under a credential some other bidder also tried to use, which is a fact
-- about two suppliers' identities that no tender needs.
CREATE POLICY qualification_subjects_own_binding ON qualification_subjects FOR SELECT USING (
  organization_id = app.active_org()
);

-- An organisation binds a credential to itself, in its own name. One term, in the shape 0029 and
-- 0025 use, and it is the only term there is to have: any credential may be bound by any
-- organisation that has not been beaten to it, so the sole question this policy can ask is whether
-- the row is about the organisation writing it.
--
-- A CONFLICT MUST SURFACE AS A CONFLICT AND NOT AS A POLICY REFUSAL, which is why this term is
-- about `organization_id` alone and why the accessor inserts its own organisation's id and never a
-- caller-supplied one. "This credential belongs to another company" and "you may not write here"
-- are different sentences for the user and different bugs for whoever reads the logs. Note that
-- `ON CONFLICT DO NOTHING` suppresses only the uniqueness error: an attempt to insert a *different*
-- organisation's `organization_id` is still refused by this WITH CHECK as a 42501, which is a third
-- and distinct failure. `test/qualificationBinding.test.ts` keeps the two apart.
CREATE POLICY qualification_subjects_binds_own ON qualification_subjects FOR INSERT WITH CHECK (
  organization_id = app.active_org()
);

-- No UPDATE policy and no DELETE policy, and no grant for either below: a binding is a fact.
-- Re-binding a credential to another organisation is the exact thing this table exists to refuse,
-- and an UPDATE path would be that refusal with a hole in it — the second organisation would not
-- collide, it would simply overwrite. The scope of the claim, as 0025 states its own: the migration
-- role owns this table and can do as it likes, which is what a migration role is for, and
-- `organization_id` cascades from a table the application cannot delete from.

-- 0002 line 31 ran `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public`, which is
-- a point-in-time grant over the tables that existed then. This table did not, so it starts with
-- nothing and must be granted explicitly — the hazard being that the grant looks redundant to
-- anybody who remembers 0002 and is not.
--
-- Column-level and never table-wide, the rule 0008, 0014, 0017, 0023, 0024, 0025 and 0027 keep: a
-- column a later migration adds is then unreachable until it is granted deliberately, rather than
-- inheriting access from the relation.
--
-- `bound_at` is selectable and not insertable, for the reason the column states.
GRANT SELECT (credential_digest, organization_id, bound_at) ON qualification_subjects TO sealedrfq_app;
GRANT INSERT (credential_digest, organization_id) ON qualification_subjects TO sealedrfq_app;
