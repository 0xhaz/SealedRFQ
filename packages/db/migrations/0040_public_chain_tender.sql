-- The on-chain tender behind a publicly-advertised notice, readable by a stranger.
--
-- WHAT THIS IS FOR. Sub-project 5 settles that a buyer's settlement record appears on their own
-- tender's public notice: the counts of whether they accepted milestones or let the clock pay, with
-- their denominators. That record is keyed by ADDRESS, because the chain is, and the notice page has
-- no address — `app.public_tender` serves five columns of `requests` and a buyer's wallet is in
-- none of them. `chain_tenders` holds the link and had no public read at all.
--
-- 0026'S QUESTION, ANSWERED BEFORE WIDENING ANYTHING: may a stranger see it? Yes, and withholding
-- it withholds nothing. `RFQCreated` carries the buyer's address in its own arguments on a public
-- chain, `getRFQ` returns it to anyone who asks, and this workspace already prints block-explorer
-- links beside tenders. A supplier deciding whether to spend a deposit can compute the whole record
-- themselves from the chain; leaving it off the page would not protect the buyer, it would only make
-- the platform look as though it were shielding them. That is the spec's own argument and it is
-- recorded here because this is where the decision lands.
--
-- WHAT IT IS NOT. It is not a listing and cannot become one: `req` is required, and the gate is
-- `app.pack_is_public`, the same predicate `app.public_tender` and 0026's four policies use. A
-- caller holding no uuid learns nothing, a caller holding the uuid of a tender that was never
-- published openly learns nothing, and "no such tender" and "not advertised to you" stay the same
-- answer. In particular this does NOT let anybody enumerate an organisation's wallets, which is the
-- property `orgWallet.ts` is built around: it answers about one tender the caller already named, and
-- the address it leads to is the one that signed that tender's own creation.
--
-- A DEFINER FUNCTION RATHER THAN A POLICY ON `chain_tenders`, for 0026's first reason stated in its
-- own words: a permissive policy admitting a row publishes every column that table has and every
-- column it is ever given. `chain_tenders` is granted table-wide by 0018, so a public SELECT policy
-- there would also publish `org_id` — which is the buying organisation's internal identifier and has
-- no business on a public page — and would publish whatever a later migration adds without anybody
-- revisiting this decision. The function names six columns and widens nothing else.
--
-- `org_id` IS DELIBERATELY NOT AMONG THEM. Nor is `id`, nor `recorded_at`: when this workspace
-- happened to write the row down is a fact about the workspace, not about the tender, and a public
-- reader comparing it against the chain's own block time would be comparing two different events.

CREATE FUNCTION app.public_chain_tender(req uuid)
  RETURNS TABLE (
    request_id uuid,
    chain_namespace text,
    chain_id integer,
    registry text,
    rfq_id numeric,
    tender_id bigint,
    tx_hash text
  )
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT t.request_id, t.chain_namespace, t.chain_id, t.registry, t.rfq_id, t.tender_id, t.tx_hash
     FROM public.chain_tenders t
    WHERE t.request_id = req AND app.pack_is_public(req)
    -- Oldest first, matching `chainTendersForRequest`, so `liveLink`'s rule — the newest recording
    -- supersedes — means the same thing on both sides of the authentication line. A reader that
    -- took the first row on one page and the last on another would be reading two tenders.
    ORDER BY t.recorded_at $$;

-- REVOKE from PUBLIC first, the house rule for every definer function since 0016: EXECUTE defaults
-- to PUBLIC, so a definer function left that way is callable by any role a later change adds.
REVOKE ALL ON FUNCTION app.public_chain_tender(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.public_chain_tender(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.public_chain_tender(uuid) IS
  'The on-chain tender a publicly-advertised request became, to anybody holding its uuid, gated on app.pack_is_public. Six columns and not org_id: the buying organisation''s identifier has no business on a public page. Exists so a public notice can name the buyer''s address and show the settlement record derived from it, which any reader could compute from the chain regardless.';
