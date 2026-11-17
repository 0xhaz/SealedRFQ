-- Is this address a live wallet link of the ORGANISATION, and what kind of account is it?
--
-- WHY THIS EXISTS AT ALL. The qualification routes refuse a proof whose `bidder` address is not a
-- live wallet link of the acting organisation, and they are right to: the qualifier writes
-- `claimedBy[tenderId][nullifier] = bidder` once, the nullifier's subject is the organisation, and
-- `revoke` leaves `claimedBy` set. A checksum-valid typo therefore parks the company's only seat on
-- that tender on an address nobody holds, permanently, and not even an operator holding
-- `QUALIFIER_ROLE` can move it. The guard is the last moment at which that mistake is recoverable.
--
-- WHAT WAS WRONG WITH THE GUARD. It asked `listMemberWallets` (src/signers.ts), which has no
-- organisation filter in its SQL and leans entirely on row-level security — and the two permissive
-- policies on `wallet_links` OR together to something user-scoped for everybody who is not an
-- administrator:
--
--   * `wallet_links_own` (0011)            — `user_id = app.current_user_id()`
--   * `wallet_links_org_admin_read` (0016) — `app.is_org_admin() AND app.is_org_member(user_id)`
--
-- So an administrator saw the organisation's links and every other member saw only their own. Put
-- that beside 0011's `wallet_links_live_address`, a GLOBAL unique index on
-- `(chain_namespace, chain_id, lower(address)) WHERE revoked_at IS NULL` — exactly ONE user in the
-- whole cluster may hold a live link for the company Safe — and the recommended custody path was
-- the one that broke. The Safe is linked by one colleague; everybody else resolved to "unlinked",
-- both routes refused them, and the copy told them to "link the wallet you will bid from", which
-- that unique index forbids. Sub-project 1's custody decision is that the bidding wallet SHOULD be
-- a company-owned Safe, so the refusal was aimed at the right answer.
--
-- WHY A SCALAR AND NOT A WIDER POLICY. The guard needs one bit of the organisation's wallet state:
-- is THIS address live for the company, and is it an EOA or a contract. Widening
-- `wallet_links_org_admin_read` to every member would instead hand every member the whole list —
-- which colleague holds which address, on which chain, since when. That is a disclosure nobody
-- asked for in exchange for a question that can be answered with one value, so no policy on
-- `wallet_links` is touched here. This function discloses the account type of an address the caller
-- already named, and nothing else: it cannot be enumerated into a list, because the caller must
-- supply the address to learn anything, and it never reveals WHICH colleague linked it.
--
-- WHICH ORGANISATION IT WILL ANSWER ABOUT, and this is the part a `SECURITY DEFINER` function has
-- to get right. A definer function runs as the owner with every policy inert, so one that answered
-- about any `p_org` on request would be a hole: anybody who can reach the pool could ask whether a
-- known address is a known rival's, which is both a wallet-ownership disclosure and, on a sealed
-- tender, bid intelligence. `p_org` is therefore CHECKED AGAINST `app.active_org()` RATHER THAN
-- TRUSTED. That is the choice between the two the plan allowed, and it is the stricter one: 0007's
-- `app.active_org()` returns the organisation named in `app.current_org_id` only if the session's
-- own user is a member of it by the memberships projection, so one function call establishes both
-- "this is a real organisation of this user's" and "this is the one they are acting for". Verifying
-- membership of `p_org` directly — `EXISTS (SELECT 1 FROM memberships ...)` — would answer about
-- any organisation the user belongs to, including one they are not acting for, which is the
-- cross-organisation read 0007 split `member_orgs()` and `active_org()` to end.
--
-- A mismatch RAISES rather than returning NULL, and that is deliberate too. NULL is already the
-- answer for "no live link", and a caller cannot tell a wrong-organisation bug from an unlinked
-- address if both are NULL. The accessor (`src/orgWallet.ts`) turns the raise into a failed lookup,
-- which the routes report as ours to fix — never as "that wallet is not linked", which would send a
-- supplier to re-link a wallet that was linked all along.

CREATE OR REPLACE FUNCTION app.org_live_wallet_kind(
  p_org       uuid,
  p_namespace text,
  p_chain     integer,
  p_address   text
) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_kind text;
BEGIN
  -- The membership check, and it is the whole authorisation of this function. See the header for
  -- why it is `app.active_org()` and not a direct `memberships` lookup. `IS DISTINCT FROM` because
  -- `app.active_org()` is NULL for a session with no user, or with a user who is not in the
  -- organisation it named: `p_org = NULL` would be NULL rather than false, and an `IF NULL THEN`
  -- falls through to the ELSE — which here would mean the raise is skipped and the lookup runs.
  IF p_org IS NULL OR p_org IS DISTINCT FROM app.active_org() THEN
    RAISE EXCEPTION 'org_live_wallet_kind: that is not the organisation this session is acting for'
      USING ERRCODE = '42501';
  END IF;
  IF p_namespace IS NULL OR p_chain IS NULL OR p_address IS NULL THEN
    RAISE EXCEPTION 'org_live_wallet_kind: namespace, chain and address are all required'
      USING ERRCODE = '22023';
  END IF;

  /*
   * ADDRESS MATCHING FOLLOWS THE COLUMN'S OWN RULE, which is not "lowercase everything".
   * 0011's CHECK is `chain_namespace <> 'eip155' OR address = lower(address)`: EVM addresses are
   * stored lowercase because checksum casing is only a typo guard, and other namespaces are stored
   * as given because Concordium addresses are base58, where case is data and lowercasing one
   * produces a different, unusable address. So an `eip155` address is folded before comparison —
   * a caller passing the checksummed spelling of a stored address means the same address — and
   * anything else is compared exactly. Folding a `ccd` address here would match a row that is not
   * the wallet the caller asked about, which on this surface decides where a seat lands.
   *
   * `revoked_at IS NULL`, because a revoked link is not a wallet the organisation can show is its:
   * the index above frees the address on revocation precisely so somebody else may claim it.
   *
   * The join to `memberships` is what makes this organisation-scoped: the link belongs to a person
   * and the person belongs to the company, which is the same two-step `app.wallet_nominable` (0016)
   * takes. The projection can lag a Clerk removal, as it can everywhere else it is read; a departed
   * colleague's link therefore stops answering here when their membership row goes, not before.
   *
   * `LIMIT 1` cannot change the answer today — `wallet_links_live_address` already makes a live
   * (namespace, chain, lower(address)) unique cluster-wide — and is here so that a future migration
   * relaxing that index turns this into "one of them" rather than a runtime error in a guard.
   */
  SELECT w.account_type INTO v_kind
    FROM public.wallet_links w
    JOIN public.memberships m ON m.user_id = w.user_id
   WHERE m.org_id = p_org
     AND w.revoked_at IS NULL
     AND w.chain_namespace = p_namespace
     AND w.chain_id = p_chain
     AND w.address = CASE WHEN p_namespace = 'eip155' THEN pg_catalog.lower(p_address)
                          ELSE p_address END
   LIMIT 1;

  -- NULL means no live link of this organisation's for that address, which is a fact about the
  -- address. `account_type` is NOT NULL (0013), so a found row can never answer NULL and the two
  -- cannot be confused.
  RETURN v_kind;
END
$$;

-- 0002 line 31's `GRANT EXECUTE ON ALL FUNCTIONS` was point-in-time over the functions that existed
-- then; this one did not, so it starts with nothing and must be granted deliberately. The hazard is
-- that the grant looks redundant to anybody who remembers 0002 and is not.
--
-- REVOKE from PUBLIC first, the house rule for every definer function since 0016: `EXECUTE` is
-- granted to PUBLIC by default, and a definer function callable by PUBLIC is callable by any role
-- a later change adds.
REVOKE ALL ON FUNCTION app.org_live_wallet_kind(uuid, text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.org_live_wallet_kind(uuid, text, integer, text) TO sealedrfq_app;

COMMENT ON FUNCTION app.org_live_wallet_kind(uuid, text, integer, text) IS
  'The account type of a live wallet_links row for this address held by any member of the organisation the session is acting for, or NULL if there is none. It answers about one address the caller named, so the wallet list of a colleague stays invisible; it raises 42501 when p_org is not app.active_org().';
