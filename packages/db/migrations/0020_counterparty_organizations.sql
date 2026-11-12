-- Let an organization read the name of the one it is transacting with.
--
-- `organizations` is readable to a session only through `orgs_member_read` (an organization you
-- belong to) and `orgs_discoverable_read` (one that published itself to the directory). Neither
-- covers the ordinary case of procurement: a buyer and a supplier who have a tender between them
-- and no other relationship. `discoverable` defaults to false, so that is the *default* state.
--
-- What that cost, before this migration, was not a missing name. `visibleRequests` and
-- `responsesFor` reach the name with an inner join, and an inner join against an invisible row
-- removes the row that referenced it. Both were measured against the live database:
--
--   * an invited supplier whose buyer is not discoverable saw 1 request under RLS and 0 through
--     `visibleRequests` — an empty inbox, with no sign a tender was ever sent to them;
--   * a buyer reading answers to their own tender saw 1 response under RLS and 0 through
--     `responsesFor` — a bid that silently did not exist.
--
-- Losing a bid is the worst failure this system has: nothing errors, nothing is logged, and both
-- sides believe the other did not act. The queries are also being changed to outer joins so that a
-- hidden organization can never again delete the row that points at it, but that alone would leave
-- a nameless supplier on the page. This is the half that makes the name appear.
--
-- Scope: only a counterparty, and only in the direction a request already establishes. Being
-- invited to a tender, or answering one, is a relationship both parties already know about — the
-- buyer chose the invitee, and the supplier chose to answer. It grants nothing about organizations
-- a session has never dealt with, so the directory's `discoverable` flag keeps meaning what it
-- meant: whether strangers may find you.
--
-- Columns are unaffected. 0008 narrowed the SELECT grant to named columns and withheld the legal
-- profile; a policy cannot widen a grant, so `legal_name`, `jurisdiction`,
-- `encrypted_company_number` and `contact_email` stay unreadable through this route.

/**
 * SECURITY DEFINER because the policy it serves is on `organizations`, and the tables it consults
 * carry their own policies. Evaluated as the caller, `requests` would be filtered by the very
 * visibility this function exists to decide, and `request_responses` would hide a rival's answer
 * from the supplier — so a buyer's view of who answered would depend on who is asking. As definer
 * it reads the facts plainly and returns one boolean.
 *
 * Pinned and schema-qualified like every other definer function here: unpinned, a caller holding
 * TEMP could shadow `requests` in `pg_temp` and assert any relationship it liked. 0019 has the
 * demonstration of that attack.
 */
CREATE OR REPLACE FUNCTION app.shares_a_request_with_active_org(org uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT EXISTS (
    -- The active organization owns a request that `org` was invited to or has answered.
    SELECT 1
      FROM public.requests r
     WHERE r.org_id = app.active_org()
       AND ( EXISTS (SELECT 1 FROM public.request_invitations i
                      WHERE i.request_id = r.id AND i.org_id = org)
          OR EXISTS (SELECT 1 FROM public.request_responses rr
                      WHERE rr.request_id = r.id AND rr.org_id = org) )
    UNION ALL
    -- `org` owns a request the active organization was invited to or has answered. Without this
    -- direction a supplier sees a tender from nobody, which is the inbox failure above.
    SELECT 1
      FROM public.requests r
     WHERE r.org_id = org
       AND ( EXISTS (SELECT 1 FROM public.request_invitations i
                      WHERE i.request_id = r.id AND i.org_id = app.active_org())
          OR EXISTS (SELECT 1 FROM public.request_responses rr
                      WHERE rr.request_id = r.id AND rr.org_id = app.active_org()) )
  )
$$;
REVOKE ALL ON FUNCTION app.shares_a_request_with_active_org(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.shares_a_request_with_active_org(uuid) TO sealedrfq_app;

-- Permissive, so it adds to the two policies already there rather than narrowing them.
CREATE POLICY orgs_counterparty_read ON organizations FOR SELECT
  USING (app.shares_a_request_with_active_org(id));
