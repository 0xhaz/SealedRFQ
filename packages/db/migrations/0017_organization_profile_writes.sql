-- Make the company profile editable, and narrow the write grant before doing so.
--
-- These two belong in one migration because either alone is a mistake. There is no UPDATE policy on
-- `organizations`, so today every profile edit silently affects zero rows and the page is read-only.
-- Adding the policy is the obvious fix and is also a trap: 0002 granted
-- `SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public`, and 0008 revoked only SELECT. The
-- table-wide UPDATE grant is therefore still live on every column, including `verification_status`
-- and the legal profile. Adding an UPDATE policy on its own would let any admin write
-- `issuer_verified` onto their own organization, and the directory renders that as "company
-- verified" — a badge a buyer uses to decide who may bid, self-asserted.
--
-- 0008 considered writes and left them: "writing a value discloses nothing. Revisit when the
-- definer reader is added." The disclosure reasoning was right and incomplete. `verification_status`
-- is not a secret, it is a claim, and the risk is integrity rather than confidentiality. The definer
-- reader it named arrived in 0014 (`app.organization_contact`), so this is that revisit.
--
-- Same fail-closed shape as 0008's SELECT: drop the table-level grant, re-grant named columns, and
-- a column added later is unwritable until someone grants it deliberately.
REVOKE UPDATE ON organizations FROM sealedrfq_app;
GRANT UPDATE (country, can_buy, can_supply, discoverable,
              summary, website, contact_email, contact_visibility,
              legal_name, jurisdiction, encrypted_company_number, legal_profile_visibility)
  ON organizations TO sealedrfq_app;

-- Withheld, each for its own reason:
--
-- - `verification_status` is an issuer's finding about this organization, not its own assertion.
--   Nothing writes it yet. Whatever eventually does must bring its own SECURITY DEFINER function,
--   the way 0012 required of the wallet-challenge issuer, rather than widening this grant.
-- - `name` belongs to Clerk and is written through `app.sync_organization`. A direct UPDATE here
--   would let the workspace and Clerk disagree about an organization's name with no reconciliation.
-- - `clerk_org_id` is the join to Clerk. Rewriting it repoints a Postgres tenant at a different
--   Clerk organization, which is a tenancy breach rather than an edit.
-- - `id` and `created_at` are identity and history.
--
-- The legal profile columns are granted for UPDATE while still withheld from SELECT. That asymmetry
-- is deliberate: an organization submits its own KYB details and cannot read them back through the
-- application role, only through a definer reader that consults `legal_profile_visibility`.

-- Only an administrator of the organization being edited, matching the gate 0015 established for
-- agent registration. `app.is_org_admin()` reads the role from the Clerk session, so this is the
-- database half of the check `requireOrgAdmin` makes in the application.
CREATE POLICY organizations_admin_update ON organizations FOR UPDATE
  USING (id = app.active_org() AND app.is_org_admin())
  WITH CHECK (id = app.active_org() AND app.is_org_admin());

-- Capability tags and service regions were app-gated only: 0014 wrote their policies before 0015
-- introduced `app.is_org_admin()`, so a member could INSERT directly against the database and
-- bypass the application's check. Editing what an organization claims it can supply is the same
-- kind of act as editing the rest of its profile, so it takes the same gate.
DROP POLICY organization_capabilities_write ON organization_capabilities;
DROP POLICY organization_regions_write ON organization_regions;
CREATE POLICY organization_capabilities_write ON organization_capabilities FOR ALL
  USING (organization_id = app.active_org() AND app.is_org_admin())
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());
CREATE POLICY organization_regions_write ON organization_regions FOR ALL
  USING (organization_id = app.active_org() AND app.is_org_admin())
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());
