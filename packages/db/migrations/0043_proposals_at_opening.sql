-- The buyer's route to the list of registered quality envelopes, once bidding has closed.
--
-- A SEPARATE FILE BECAUSE 0042 HAS RUN. Migrations are append-only: 0042 created `bid_proposals`
-- with no policy mentioning the buyer, deliberately, and this is the function that gives them the
-- one read they need. Putting it here rather than editing 0042 is the rule, not a preference.
--
-- WHAT THE BUYER GETS AND WHY NOT SOONER. This answers "which organisations have registered a
-- proposal on my tender, and what is each one's hash" — and that is not a harmless list. The hash is
-- bound into the commitment on chain, against an ADDRESS. So before bidding closes this read would
-- hand the buyer an organisation-to-address join over identified rivals, at the one moment they can
-- still move the tender with an addendum. After bidding closes it is simply the list the opening
-- ceremony is held over, and the buyer needs it to name whose envelopes they are opening.
--
-- THE GATE IS 0038's, VERBATIM IN SHAPE: `app.owns_request` and the latest pack deadline in the
-- past. Said once more because it is the condition this file exists to carry — and a definer
-- function rather than a policy for 0038's argument at length, that a time condition joining a
-- second table is exactly the shape that has produced this schema's visibility defects, and that a
-- later permissive policy could only widen past it.
--
-- NO ROWS FOR EVERY STATE THAT IS NOT "here they are": a tender the caller does not own, one that
-- does not exist, one with no published pack, one still open for bidding. All the same answer, for
-- 0026's reason — a caller holding a uuid must not be able to tell a tender that exists from one
-- that does not.
--
-- `document_id` IS RETURNED AND THE DOCUMENT IS STILL SEALED. Holding the id does not open the
-- envelope: `documents_owner_or_buyer` admits the buyer only where `app.document_unsealed(id)` is
-- true, which needs an `envelope_unseals` row naming that bidder. The id is what the unseal is
-- performed against, and what the opening record points at afterwards.

CREATE FUNCTION app.bid_proposals_at_opening(p_request uuid)
  RETURNS TABLE (org_id uuid, document_id uuid, sha256 text, submitted_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
DECLARE
  v_closes timestamptz;
BEGIN
  -- Ownership first, and `RETURN` with no rows rather than a raise.
  IF p_request IS NULL OR NOT app.owns_request(p_request) THEN
    RETURN;
  END IF;

  SELECT pg_catalog.max(v.deadline_at) INTO v_closes
    FROM public.pack_versions v
   WHERE v.request_id = p_request;

  -- NULL is an unpublished tender and refuses explicitly, rather than falling through a NULL
  -- comparison.
  IF v_closes IS NULL OR v_closes > pg_catalog.now() THEN
    RETURN;
  END IF;

  -- Columns qualified `p.` because the OUT parameters of a RETURNS TABLE function are variables in
  -- this body, and an unqualified `org_id` would be ambiguous rather than the column.
  RETURN QUERY
    SELECT p.org_id, p.document_id, p.sha256, p.submitted_at
      FROM public.bid_proposals p
     WHERE p.request_id = p_request
     ORDER BY p.submitted_at, p.org_id;
END
$$;

REVOKE ALL ON FUNCTION app.bid_proposals_at_opening(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bid_proposals_at_opening(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.bid_proposals_at_opening(uuid) IS
  'Every registered quality envelope on a tender, to the buying organisation the session is acting for, and only once the latest pack deadline has passed. No rows otherwise. Returns document_id, which does NOT open the envelope: the document stays sealed until an envelope_unseals row names its bidder. It is the buyer''s only route to this table — no policy on bid_proposals mentions the buyer.';
