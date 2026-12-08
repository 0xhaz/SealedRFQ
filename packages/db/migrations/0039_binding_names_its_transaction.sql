-- The buyer's opening read also returns the transaction the bid commitment travelled in.
--
-- WHAT THIS FIXES, AND WHY IT IS NOT COSMETIC. 0038 records `commit_tx` on every binding and grants
-- SELECT on it, and then `app.bid_bindings_at_opening` — the buyer's ONLY route to this table —
-- leaves it out of its result. So the one surface the column exists for cannot read it. The effect
-- showed up the moment the opening view was built: the opened bids are listed by wallet address
-- (that is what the registry stores), the bindings are listed by organisation (that is what the
-- workspace knows), and the page had to print a paragraph explaining that the two tables in front
-- of the reader were about the same bids and could not be joined.
--
-- THE JOIN IS THE TRANSACTION, AND THAT IS THE WHOLE POINT OF DOING IT THIS WAY. `commit_tx` names
-- the transaction that carried the commitment; that transaction has exactly one sender, and the
-- sender is the bidder whose address appears in the registry. So the buyer resolves company to
-- wallet by asking the CHAIN, against a transaction hash the bidder themselves supplied when they
-- recorded the binding. Nothing in this schema has to hold a reverse address-to-company index, and
-- `orgWallet.ts`'s rule survives intact: `app.org_live_wallet_kind` still answers only about an
-- address the caller already named, so no buyer can enumerate a rival's wallets, and no bidder's
-- wallet becomes discoverable through any tender they did not bid on.
--
-- A bidder could put somebody else's transaction hash in that column. They gain nothing by it and
-- lose their own binding: the join would attribute their pack version and accepted terms to another
-- address, which is a statement against their own interest, and `describeBinding`'s verdict would
-- then be read against a bid that is not theirs. The hash is also checkable — it is a public
-- transaction and the reader can follow it — which is this system's stated posture everywhere else:
-- after-the-fact re-checkability rather than enforcement. Nothing here treats the join as proof of
-- who bid; it is the bidder's own claim about which transaction was theirs, and the page says so.
--
-- WHY A NEW FILE AND NOT AN EDIT TO 0038. Migrations are append-only, and this one cannot be a
-- `CREATE OR REPLACE` in any case: Postgres refuses to replace a function whose OUT parameters
-- change, which a `RETURNS TABLE` column is. So the function is dropped and recreated, and
-- EVERYTHING 0038 SAID ABOUT IT HAS TO BE SAID AGAIN — the REVOKE from PUBLIC, the GRANT to
-- `sealedrfq_app`, the COMMENT. A DROP takes the grants with it, so a file that recreated the
-- function and stopped would leave the buyer's read dead with `permission denied`, which
-- `bidBinding.ts` reports as "this migration has not been applied" and which would be true.
--
-- The body is 0038's, unchanged in every respect that decides who sees what: ownership first, no
-- rows rather than a raise, the latest pack deadline in the past, every reference schema-qualified.
-- 0038's header is the argument for all of it and is not restated here.

DROP FUNCTION IF EXISTS app.bid_bindings_at_opening(uuid);

CREATE FUNCTION app.bid_bindings_at_opening(p_request uuid)
  RETURNS TABLE (
    org_id uuid,
    manifest_root text,
    terms_hash text,
    commit_tx text,
    committed_at timestamptz
  )
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_closes timestamptz;
BEGIN
  -- Ownership first. `RETURN` with no rows and never a raise: "you do not own that tender" and "no
  -- such tender" must be the same answer, for 0026's reason — a caller holding a uuid must not be
  -- able to tell a tender that exists from one that does not.
  IF p_request IS NULL OR NOT app.owns_request(p_request) THEN
    RETURN;
  END IF;

  SELECT pg_catalog.max(v.deadline_at) INTO v_closes
    FROM public.pack_versions v
   WHERE v.request_id = p_request;

  -- Bidding has to be over. NULL is an unpublished tender and refuses too, explicitly rather than
  -- by falling through a NULL comparison.
  IF v_closes IS NULL OR v_closes > pg_catalog.now() THEN
    RETURN;
  END IF;

  -- Every reference qualified `public.*`, and the columns qualified `b.` as well — the OUT
  -- parameters of a RETURNS TABLE function are variables in this body, and an unqualified
  -- `org_id` here would be ambiguous rather than the column.
  RETURN QUERY
    SELECT b.org_id, b.manifest_root, b.terms_hash, b.commit_tx, b.committed_at
      FROM public.bid_bindings b
     WHERE b.request_id = p_request
     ORDER BY b.committed_at, b.org_id;
END
$$;

-- REVOKE from PUBLIC first, the house rule for every definer function since 0016, and necessary
-- again here rather than inherited: the function above is a NEW function as far as the catalogue is
-- concerned, created with the default `EXECUTE` to PUBLIC that 0038 revoked from the old one.
REVOKE ALL ON FUNCTION app.bid_bindings_at_opening(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bid_bindings_at_opening(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.bid_bindings_at_opening(uuid) IS
  'Every bid binding on a tender, to the buying organisation the session is acting for, and only once the latest pack deadline has passed. No rows otherwise — a tender the caller does not own, one that does not exist, one with no published pack, and one still open for bidding are all the same answer. Returns commit_tx, whose sender is the bidder, so the buyer can join a binding to a bid by asking the chain rather than by this schema holding a reverse address-to-company index. It is the buyer''s only route to this table: no policy on bid_bindings mentions the buyer.';
