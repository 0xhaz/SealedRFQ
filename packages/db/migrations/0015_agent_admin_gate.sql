-- Who may create agents and delegations, as opposed to who may see them.
--
-- 0014 bounded what a delegation can say. This bounds who can say it. ADR-013: a badge proves
-- provenance, not authority, and an agent acts only under a company-approved delegation. A plain
-- member minting a spending delegation is exactly what that forbids, so creating and changing
-- agents and delegations needs `clerk_role = 'org:admin'` in the active organization.
--
-- Reads are untouched: every member sees the organization's agents and what they may do. Hiding who
-- can spend on your behalf would not be a security property.
--
-- Revocation needs the same role as creation. A delegation that only an absent person can revoke is
-- worse than one a member made, and a member who can revoke can also quietly un-grant what an admin
-- set up, so the two powers are kept together.
--
-- There is still no DELETE on either table, on purpose and not by omission: an agent that acted and
-- was then deleted would take its own history with it. `status` and one-way revocation already say
-- "stop using this".
--
-- memberships is RLS-protected, so the role lookup is a SECURITY DEFINER function; a policy reading
-- it directly would hit the recursion recorded in 0002.

CREATE OR REPLACE FUNCTION app.is_org_admin() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (
     SELECT 1 FROM public.memberships m
      WHERE m.user_id = app.current_user_id()
        AND m.org_id = app.active_org()
        AND m.clerk_role = 'org:admin') $$;
REVOKE ALL ON FUNCTION app.is_org_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_org_admin() TO sealedrfq_app;

-- 0014's single FOR ALL policy on agent_profiles covered reads and writes together; split it.
DROP POLICY agent_profiles_active_org ON agent_profiles;
CREATE POLICY agent_profiles_read ON agent_profiles FOR SELECT
  USING (organization_id = app.active_org());
CREATE POLICY agent_profiles_insert ON agent_profiles FOR INSERT
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());
-- Repointing an agent's endpoint or badge id changes who is being trusted, so it is admin work too.
CREATE POLICY agent_profiles_update ON agent_profiles FOR UPDATE
  USING (organization_id = app.active_org() AND app.is_org_admin())
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());

DROP POLICY agent_delegations_insert ON agent_delegations;
CREATE POLICY agent_delegations_insert ON agent_delegations FOR INSERT
  WITH CHECK (organization_id = app.active_org() AND granted_by = app.current_user_id()
              AND app.is_org_admin());
DROP POLICY agent_delegations_revoke ON agent_delegations;
CREATE POLICY agent_delegations_revoke ON agent_delegations FOR UPDATE
  USING (organization_id = app.active_org() AND app.is_org_admin())
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());

-- Said in the schema, not only in a header: status is a recorded result, not an enforced one.
-- Nothing in the database stops an agent with status 'verified' from being used, and nothing here
-- re-runs the check. The check is packages/concordium/src/verifyAgent.ts, which anyone can run from
-- an agent id; this column is what the application last reported it said, and when.
COMMENT ON COLUMN agent_profiles.status IS
  'Result of the last verification the application recorded, not a guarantee and not enforced. Authority comes only from agent_delegations.';
COMMENT ON COLUMN agent_profiles.verification_checked_at IS
  'When the recorded verification ran. A verified status older than this proves nothing about now.';
