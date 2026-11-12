-- A workspace request and an on-chain RFQ are the same tender, and until now nothing recorded that.
--
-- The audit surface can show only deployment-level evidence — these contracts exist at these
-- addresses, this committee root matches Concordium — because no row anywhere says which Arc RFQ a
-- given request became. So a buyer cannot point at their own tender's escrow, and an invited
-- supplier cannot check that the qualification gate it passed belongs to the tender it was invited
-- to. Both of those are the whole claim of this system.
--
-- The link is recorded at publication, never derived afterwards. Matching on titles, amounts or
-- timestamps would make the audit trail rest on a heuristic, and an evidence page whose claims rest
-- on a guess is worse than one that admits it has none.

CREATE TABLE chain_tenders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id      uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  -- Denormalised from requests so the policies below need no join. The write policy's WITH CHECK
  -- refuses a row whose org_id is not the active organization, and `app.owns_request` confirms that
  -- organization owns the request, so the two cannot drift apart.
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- CAIP-2, matching wallet_links: `eip155` + 5042002 for Arc.
  chain_namespace text NOT NULL CHECK (length(chain_namespace) BETWEEN 1 AND 32),
  chain_id        integer NOT NULL,
  -- The registry holding this rfq_id. Two deployments on one chain number their RFQs from zero
  -- independently, so the address is part of the tender's identity rather than a label on it.
  registry        text NOT NULL CHECK (length(registry) BETWEEN 1 AND 128),
  -- A Solidity uint256. numeric rather than bigint: an id above 2^63 stored in a bigint either
  -- errors or points at a different tender, and this column is what the evidence page trusts.
  rfq_id          numeric NOT NULL CHECK (rfq_id >= 0 AND rfq_id = trunc(rfq_id)),
  -- The qualification period this tender gates on, where it gates on one. Null means the tender
  -- was published without a Concordium gate; it does not mean the gate is unknown.
  tender_id       bigint CHECK (tender_id IS NULL OR tender_id >= 0),
  -- The transaction that created the RFQ. This is the evidence; a reader checks it themselves.
  tx_hash         text NOT NULL CHECK (length(tx_hash) BETWEEN 1 AND 128),
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  -- Same reasoning as wallet_links: EVM casing is only a typo guard, so eip155 values are stored
  -- lowercase and compared directly. Other namespaces may carry case as data and are left alone.
  CHECK (chain_namespace <> 'eip155' OR (registry = lower(registry) AND tx_hash = lower(tx_hash))),
  -- An RFQ belongs to one request, and a request publishes once to a given registry. Re-publishing
  -- to a second registry stays possible; silently pointing two requests at one RFQ does not.
  CONSTRAINT chain_tenders_rfq_once UNIQUE (chain_namespace, chain_id, registry, rfq_id),
  CONSTRAINT chain_tenders_request_once UNIQUE (request_id, chain_namespace, chain_id, registry)
);

CREATE INDEX chain_tenders_request ON chain_tenders (request_id);

ALTER TABLE chain_tenders ENABLE ROW LEVEL SECURITY;

-- chain_tenders is a procurement table, so it scopes to `app.active_org()` and not to
-- `app.member_orgs()`: a user in two organizations must not see one organization's tenders while
-- acting for the other. 0007 explains why those two functions stay separate.
--
-- An invited supplier can read the link. That is the point of recording it: a supplier asked to bid
-- needs to reach the escrow and the qualification gate for the tender it was actually invited to,
-- and checking that for itself is exactly what it should not have to take on trust.
CREATE POLICY chain_tenders_owner_or_invited ON chain_tenders FOR SELECT USING (
  org_id = app.active_org() OR app.invited_to_request(request_id)
);

-- Only the owning organization records a link, and only for a request it owns. Without the
-- owns_request term a member could attach their own organization's id to somebody else's request.
CREATE POLICY chain_tenders_owner_write ON chain_tenders FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

-- No UPDATE and no DELETE policy, so neither is permitted. A recorded on-chain fact is not
-- editable: the transaction either happened or it did not, and a workspace that can rewrite which
-- RFQ a tender became can rewrite its own audit trail. A mistaken row is superseded by publishing
-- again to a different registry, which the uniqueness constraints allow.
GRANT SELECT ON chain_tenders TO sealedrfq_app;
GRANT INSERT (request_id, org_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash)
  ON chain_tenders TO sealedrfq_app;
