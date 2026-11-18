-- What a bid answered: the pack version it was priced against, and the terms it accepted.
--
-- WHY THIS TABLE EXISTS AT ALL. Sub-project 1's spec says the bid carries the `manifest_root` it
-- was priced against, and that the buyer can tell current / stale / unknown at opening.
-- `describeBinding` (apps/web/lib/v2/packBinding.ts) was built for exactly that judgment and has no
-- caller anywhere, because nothing ever recorded what a bid answered: there was nothing to compare.
-- `generateTerms` has the same hole from the other end — the terms are built and nothing records
-- that a bidder accepted them, though the spec makes accepting them a condition of bidding. Both
-- are facts a bid carries OFF CHAIN (the commitment on chain is a hash and says neither), so they
-- share one row, keyed the way a bid is: one per bidding company per tender.
--
-- INSERT-ONLY, AND THAT IS THE POINT OF THE GRANTS BELOW. No UPDATE and no DELETE policy, and no
-- UPDATE or DELETE grant for the application role. A bidder who could rewrite this row after seeing
-- an addendum could claim to have priced a version they never saw, which is the one fraud the
-- record exists to make impossible. The scope of that claim is the same one 0021, 0025 and 0034
-- state for theirs: the migration role owns the table and may do as it likes, and `request_id`
-- cascades from `requests`, which the owning buyer can delete — that is deleting the tender, not
-- rewriting what a bid answered.
--
-- THE BIDDER'S POLICY IS ONE LINE. THE BUYER'S READ IS NOT A POLICY AT ALL, and that asymmetry is
-- the whole design decision in this file.
--
-- The bidding company reads its own row: `org_id = app.active_org()`, the shape 0034 uses, for
-- 0007's reason — acting for an organisation is a claim and `app.active_org()` is what checks the
-- membership behind it.
--
-- The buyer needs EVERY row, but only once bidding has closed. Before then, knowing which pack
-- version a rival priced is live bid intelligence the buyer must not hold while they can still
-- issue an addendum: a buyer who can see that three of five bidders are still on version 1 learns
-- something about those bids, and can act on it with an instrument only they control. So the
-- buyer's access is conditioned on time, and a time-conditioned RLS policy joining
-- `pack_versions.deadline_at` — the obvious move — is exactly the shape that has produced this
-- schema's visibility defects (0036's header tells the most recent one at length: two permissive
-- policies OR-ing to something nobody intended). A policy is also the wrong place to put it
-- because permissive policies OR: a later migration adding one more policy to this table could not
-- narrow the time condition, only widen past it.
--
-- `app.bid_bindings_at_opening` below is therefore the buyer's only route in, and NO POLICY ON THIS
-- TABLE MENTIONS THE BUYER. The function is one auditable place for the time condition; the policy
-- stays simple enough to read in one line, which is the property that was missing where this went
-- wrong before.

CREATE TABLE bid_bindings (
  -- RESTRICT would be wrong here and is wrong for a reason worth stating: this row is evidence
  -- about a tender, not a reason a tender cannot be withdrawn. It cascades with the tender, as
  -- `pack_documents` does, and the published-pack protection (0022) is what stops a published
  -- tender being deleted out from under it.
  request_id    uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  -- The bidding company. Denormalised from nothing — it IS the bidder's identity here — and the
  -- subject of both policies below.
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The pack version this bid was priced against, in `pack_versions.manifest_root`'s own spelling:
  -- 0x-prefixed lowercase, because it crosses into viem as `Hex`. The CHECK is 0021's, character
  -- for character, and that is deliberate — `describeBinding` compares this value with those, and a
  -- bare or upper-cased hash here would read as "unknown" against an unchanged pack, which accuses
  -- a bidder of answering documents they never saw. `pack_documents.content_sha256` is bare hex and
  -- the two conventions must not be confused.
  --
  -- NOT NULL, and that is safe rather than optimistic: `publishParams.ts` refuses to publish a
  -- tender without a pack (`if (!input.hasPack) return { reason: "no-pack" }`), so every tender a
  -- supplier can bid on has at least one version with a root and a deadline. A bid priced against
  -- nothing is not a state this surface can produce; `describeBinding`'s "absent" verdict covers
  -- the bids placed before this table existed, which have no row here at all.
  manifest_root text NOT NULL CONSTRAINT bid_bindings_manifest_root_prefixed
                  CHECK (manifest_root ~ '^0x[0-9a-f]{64}$'),
  -- The terms the bidder accepted, as `generateTerms` hashes them. Same shape and same reason: it
  -- is a hash that crosses into viem, and it is only evidence if it is comparable.
  terms_hash    text NOT NULL CONSTRAINT bid_bindings_terms_hash_prefixed
                  CHECK (terms_hash ~ '^0x[0-9a-f]{64}$'),
  -- The transaction that carried the commitment on chain. A length bound and not a hash pattern,
  -- deliberately: the chain this commits on may not be the chain whose transaction ids are 32
  -- bytes of hex, and a pattern asserted here would refuse a correct value from a chain nobody has
  -- added yet. What the bound buys is that the column cannot hold the empty string, which would
  -- look like a recorded commitment and reference nothing.
  commit_tx     text NOT NULL CONSTRAINT bid_bindings_commit_tx_present
                  CHECK (length(btrim(commit_tx)) BETWEEN 1 AND 128),
  committed_at  timestamptz NOT NULL DEFAULT now(),
  -- One binding per company per tender. Both columns, because a company bids once per tender and
  -- the fact being recorded is about that pair; with no UPDATE grant this also makes a second
  -- record attempt a uniqueness violation rather than a silent overwrite, which is what the
  -- accessor turns into "already recorded".
  CONSTRAINT bid_bindings_pkey PRIMARY KEY (request_id, org_id)
);

-- The buyer's read is by request, and the function below filters by it.
CREATE INDEX bid_bindings_request ON bid_bindings (request_id);

ALTER TABLE bid_bindings ENABLE ROW LEVEL SECURITY;

-- The bidding company sees its own binding and nothing else — not even that another company has
-- one. That invisibility is the sealed part of a sealed tender: the count of rows on a tender is
-- the count of bids placed, and who placed them.
CREATE POLICY bid_bindings_own ON bid_bindings FOR SELECT USING (
  org_id = app.active_org()
);

-- A company records its own binding, in its own name. One term, and the participation term that
-- would read naturally beside it is deliberately absent.
--
-- WHY NOT `app.invited_to_request(request_id)` AS WELL. An open tender admits any address on
-- chain: `participation.ts` says so in as many words — "a wallet that never registered here can
-- still commit a bid". A participation term would refuse the record for exactly those bids, and
-- the loss falls on the buyer at opening, who would see a bid with no binding and no way to tell
-- it from one placed before this table existed. The term would not stop an unregistered bid; it
-- would only stop us writing down what it answered. What is left unguarded by its absence is a
-- company asserting "we priced version X of tender Y" about a tender it never bid on, which is a
-- self-claim about itself, visible to nobody until after the deadline, and matched against no bid.
CREATE POLICY bid_bindings_records_own ON bid_bindings FOR INSERT WITH CHECK (
  org_id = app.active_org()
);

-- WHICH BINDINGS MAY THE BUYER SEE, AND WHEN. The buyer's whole route in, because no policy above
-- mentions them. See the header for why this is a function and not a policy.
--
-- A definer function runs as the owner with every policy inert, so everything that would have been
-- a policy term has to be in here, and a missing one is a disclosure rather than an error:
--
--   * `app.owns_request(p_request)` — the caller is the buying organisation of THIS tender. 0007's
--     version, which is `r.org_id = app.active_org()`: so this is "the organisation this session is
--     acting for owns it", not "one of the caller's organisations owns it". NULL `p_request` yields
--     false from the EXISTS inside it, which is why no separate null branch is needed for scoping —
--     but it gets one anyway below, because fail-closed should not depend on a helper's internals.
--   * the deadline has passed — the condition this function exists to hold in one place.
--
-- THE DEADLINE IS `max(deadline_at)`, THE LATEST INSTANT, not the newest row's. Today those are
-- the same value and cannot differ: `checkDeadlineMove` refuses a deadline that is earlier than or
-- equal to the previous one, so a pack's deadlines are strictly increasing by ordinal. `max` is
-- written because it is the fail-closed reading if that ever stops being true — if a buyer could
-- shorten a deadline by addendum, the newest row would open this read early for bids priced under
-- a later closing date the bidders were shown.
--
-- A pack with no versions yields NULL, `NULL > now()` is NULL, the IF below does not take the
-- not-yet-closed branch on NULL — so it is tested explicitly. An unpublished tender therefore
-- discloses nothing through here, which matters because a draft's bindings would be rows about a
-- tender no supplier has seen.
--
-- WHICH SIDE OF THE INSTANT THE DEADLINE FALLS ON: `>` and not `>=`, so `deadline_at = now()` reads
-- as CLOSED and the bindings are disclosed. That is the permissive direction of the comparison, so
-- it needs a reason, and the reason is that the chain is the only authority on when bidding ends:
-- `contracts/src/rfq/RFQBase.sol:50` is `if (block.timestamp < r.bidDeadline) return
-- Phase.Bidding;`. At the instant the timestamp equals the deadline the tender is already out of
-- `Phase.Bidding` and `commitBid` is already refused, so there is no bid left for the signal to
-- influence. `>=` would hold the record back for one second after the contract had stopped taking
-- bids, which is the record disagreeing with the thing it is a record of. Tightening this to `>=`
-- therefore looks like hardening and is a divergence; `test/bidBinding.test.ts` pins the instant
-- inside one transaction, where `now()` is fixed, because no fixture can otherwise sit on it.
--
-- WHAT THIS CONDITION DOES NOT DO, because as stated above it implies more than it delivers.
-- Nothing refuses an addendum after the bid deadline has passed, and `checkDeadlineMove` permits a
-- strictly later deadline — so a buyer can read every binding the moment bidding closes and THEN
-- extend, holding exactly the signal this condition exists to withhold while the tender takes bids
-- again. That is consistent with this system's stated posture rather than a hole in it:
-- sub-project 2's spec offers "after-the-fact re-checkability rather than enforcement", and
-- reopening a closed tender is a public, versioned, attributable act — a numbered instrument, a new
-- manifest root, a notification to every downloader. So this condition withholds the signal from a
-- buyer who behaves ordinarily, and records rather than prevents the act of a buyer who does not.
-- A gate on amending a closed tender would be a different instrument, in the migration that
-- introduces closing as a state.
CREATE OR REPLACE FUNCTION app.bid_bindings_at_opening(p_request uuid)
  RETURNS TABLE (org_id uuid, manifest_root text, terms_hash text, committed_at timestamptz)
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
    SELECT b.org_id, b.manifest_root, b.terms_hash, b.committed_at
      FROM public.bid_bindings b
     WHERE b.request_id = p_request
     ORDER BY b.committed_at, b.org_id;
END
$$;

-- 0002 line 31's `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES` and `GRANT EXECUTE ON ALL
-- FUNCTIONS` were point-in-time over what existed then. Neither this table nor this function did,
-- so both start with nothing and must be granted deliberately — the hazard being that the grants
-- look redundant to anybody who remembers 0002 and are not.
--
-- Column-level and never table-wide, the rule 0008, 0014, 0017, 0021, 0023, 0024, 0025, 0027 and
-- 0034 keep: a column a later migration adds is then unreachable until it is granted on purpose,
-- rather than inheriting access from the relation.
--
-- `committed_at` is selectable and not insertable: when a bid was recorded is the database's
-- statement, not the bidder's.
GRANT SELECT (request_id, org_id, manifest_root, terms_hash, commit_tx, committed_at)
  ON bid_bindings TO sealedrfq_app;
GRANT INSERT (request_id, org_id, manifest_root, terms_hash, commit_tx)
  ON bid_bindings TO sealedrfq_app;

-- REVOKE from PUBLIC first, the house rule for every definer function since 0016: EXECUTE is
-- granted to PUBLIC by default, so a definer function left that way is callable by any role a
-- later change adds — including one created for a purpose that has nothing to do with this tender.
REVOKE ALL ON FUNCTION app.bid_bindings_at_opening(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bid_bindings_at_opening(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.bid_bindings_at_opening(uuid) IS
  'Every bid binding on a tender, to the buying organisation the session is acting for, and only once the latest pack deadline has passed. No rows otherwise — a tender the caller does not own, one that does not exist, one with no published pack, and one still open for bidding are all the same answer. It is the buyer''s only route to this table: no policy on bid_bindings mentions the buyer.';
