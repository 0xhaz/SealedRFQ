-- Finish wallet linking, and let an administrator nominate signers.
--
-- Two gaps, found by reading 0011-0015 rather than the reports about them:
--
-- 1. Nothing issues a wallet challenge. 0012 dropped `app.issue_challenge` because it was login's and
--    said the linking flow must bring its own. This is that function. Without an issuer a challenge
--    is whatever the client invents, which proves only that someone once held the key.
--
-- 2. `organization_signers` was created in 0011 with RLS on and no grant to the application, and
--    0015 gated only agents. So there is no database gate on signers or on revoking a link yet;
--    this adds them, in the same shape as 0015, rather than assuming they exist. The table also
--    records no author, so "who nominated this" could not be answered.

-- ---- Challenge issuer ---------------------------------------------------------------------------

-- Callable only with an acting user, and the lifetime is capped here and not trusted to the caller:
-- a challenge that lives for a year is a signature anyone can collect and use later. The nonce is
-- the only secret in it; the address, chain, user and organisation it is bound to are restated in
-- the message the wallet signs, which the server rebuilds at verification time from the session, so
-- a nonce issued to one person cannot be spent as another's.
CREATE OR REPLACE FUNCTION app.issue_wallet_challenge(p_wallet text, p_ttl interval)
  RETURNS TABLE (nonce text, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF app.current_user_id() IS NULL THEN
    RAISE EXCEPTION 'issue_wallet_challenge: no acting user' USING ERRCODE = '42501';
  END IF;
  IF p_ttl <= interval '0' OR p_ttl > interval '15 minutes' THEN
    RAISE EXCEPTION 'issue_wallet_challenge: ttl must be positive and at most 15 minutes';
  END IF;
  IF p_wallet IS NULL OR length(p_wallet) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'issue_wallet_challenge: bad address';
  END IF;
  RETURN QUERY
    INSERT INTO public.wallet_challenges (nonce, wallet, expires_at)
    VALUES (gen_random_uuid()::text, p_wallet, pg_catalog.now() + p_ttl)
    RETURNING public.wallet_challenges.nonce, public.wallet_challenges.expires_at;
END
$$;
REVOKE ALL ON FUNCTION app.issue_wallet_challenge(text, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.issue_wallet_challenge(text, interval) TO sealedrfq_app;

-- ---- Helpers the policies need ------------------------------------------------------------------
-- memberships and wallet_links are RLS-protected, so reading them from a policy on another table is
-- done through SECURITY DEFINER functions, for the recursion reason recorded in 0002.

CREATE OR REPLACE FUNCTION app.is_org_member(p_user uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (SELECT 1 FROM public.memberships m
                   WHERE m.user_id = p_user AND m.org_id = app.active_org()) $$;
REVOKE ALL ON FUNCTION app.is_org_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_org_member(uuid) TO sealedrfq_app;

-- A wallet may be nominated only while its link is live and its owner belongs to the active
-- organisation. Otherwise an administrator could name a stranger's wallet, or one already revoked,
-- as the organisation's signer.
CREATE OR REPLACE FUNCTION app.wallet_nominable(p_link uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (SELECT 1 FROM public.wallet_links w
                   WHERE w.id = p_link AND w.revoked_at IS NULL AND app.is_org_member(w.user_id)) $$;
REVOKE ALL ON FUNCTION app.wallet_nominable(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.wallet_nominable(uuid) TO sealedrfq_app;

-- ---- wallet_links: administrators see members' links; an owner may revoke their own -------------

-- Needed so an administrator can pick a colleague's wallet to nominate. Read only, and only for
-- people in the active organisation: 0011's per-user policy still governs everything else.
CREATE POLICY wallet_links_org_admin_read ON wallet_links FOR SELECT
  USING (app.is_org_admin() AND app.is_org_member(user_id));

-- Column-level, so nothing but revoked_at can change after a link is made: not the address, not the
-- account type, not the challenge that vouched for it. 0011's FOR ALL policy already confines this
-- to the owner's own rows.
GRANT UPDATE (revoked_at) ON wallet_links TO sealedrfq_app;

-- Revocation is one-way. A revoked link that could be cleared would let the address be revived
-- without proving control again, and would make "revoked" a mood rather than a fact.
CREATE OR REPLACE FUNCTION app.keep_revoked() RETURNS trigger
  LANGUAGE plpgsql AS
$$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'revocation cannot be undone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER wallet_links_keep_revoked BEFORE UPDATE ON wallet_links
  FOR EACH ROW EXECUTE FUNCTION app.keep_revoked();

-- ---- organization_signers -----------------------------------------------------------------------

ALTER TABLE organization_signers
  ADD COLUMN nominated_by uuid REFERENCES users(id),
  ADD COLUMN created_at   timestamptz NOT NULL DEFAULT now();

-- 0011 left these open "until the first consumer". Closed now, so a band cannot be stored in a shape
-- nothing can read. The band is [min_amount, max_amount] in `currency`, as decimal strings (a float
-- would round an amount). Two signers may share a band on purpose: it means either may sign.
ALTER TABLE organization_signers
  ADD CONSTRAINT organization_signers_scope CHECK (approval_scope IN ('award', 'payment')),
  ADD CONSTRAINT organization_signers_band CHECK (
    coalesce(length(limits_json->>'currency') BETWEEN 1 AND 8, false)
    AND CASE
      WHEN limits_json->>'min_amount' ~ '^[0-9]{1,20}(\.[0-9]{1,6})?$'
       AND limits_json->>'max_amount' ~ '^[0-9]{1,20}(\.[0-9]{1,6})?$'
      THEN (limits_json->>'min_amount')::numeric <= (limits_json->>'max_amount')::numeric
      ELSE false END);

GRANT SELECT, INSERT ON organization_signers TO sealedrfq_app;
-- Only revocation is an UPDATE. Changing a band is a revoke and a new nomination, so the history of
-- what a signer was once allowed to do survives.
GRANT UPDATE (revoked_at) ON organization_signers TO sealedrfq_app;

CREATE TRIGGER organization_signers_keep_revoked BEFORE UPDATE ON organization_signers
  FOR EACH ROW EXECUTE FUNCTION app.keep_revoked();

-- 0011's single FOR ALL policy covered reads and writes together; split it, as 0015 did for agents.
DROP POLICY organization_signers_active_org ON organization_signers;
CREATE POLICY organization_signers_read ON organization_signers FOR SELECT
  USING (organization_id = app.active_org());
CREATE POLICY organization_signers_insert ON organization_signers FOR INSERT
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin()
              AND nominated_by = app.current_user_id()
              AND app.wallet_nominable(wallet_link_id));
CREATE POLICY organization_signers_revoke ON organization_signers FOR UPDATE
  USING (organization_id = app.active_org() AND app.is_org_admin())
  WITH CHECK (organization_id = app.active_org() AND app.is_org_admin());

COMMENT ON TABLE organization_signers IS
  'A record of who the organisation nominates to sign within a value band. Nothing here constrains an on-chain transaction: it is read by the application, not by the contracts.';
