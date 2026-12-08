-- An envelope may only be registered by a participant, over its own document.
--
-- THE HOLE 0042 LEFT, found by its own test. `bid_proposals_own_write` was one line:
--
--     org_id = app.active_org()
--
-- which is the shape 0038 uses for `bid_bindings`, and the branch review of `placing-a-bid` already
-- parked the observation about that one: "`bid_bindings.commit_tx` is length-checked only, and
-- 0038's INSERT policy has no participation term. A binding is a self-claim." Nothing on that branch
-- was wrong because of it. Here it is worse in two ways, so it is closed rather than parked.
--
-- WHAT IT ADMITTED. Any organisation holding a request's uuid — never invited, never a bidder —
-- could insert a `bid_proposals` row against that tender, naming ANY document id, including a
-- document belonging to one of the real bidders. Two consequences:
--
--   1. The buyer's `bid_proposals_at_opening` list is the roll the opening ceremony is held over, and
--      a stranger could put an entry on it. The minutes of an opening would then record envelopes
--      unsealed for an organisation that never bid.
--   2. A document could be claimed by an organisation that does not own it, which makes
--      `app.document_unsealed` answer about a row written by somebody with no relationship to the
--      file. It does not leak the document — the SELECT policy admits the owning organisation and
--      the request's buyer, and a stranger is neither — but a registry whose rows can name other
--      people's files is not a registry anybody should reason from.
--
-- WHAT IT DOES NOT CLOSE, said plainly rather than implied. This is still a SELF-CLAIM about which
-- document a bid answers: a bidder can register any of their OWN documents for a tender they were
-- invited to, and nothing here checks that the hash matches the `proposalHash` in their commitment.
-- The chain is what checks that — `revealBid` binds the hash, so a proposal that does not match is
-- a reveal that fails — and after-the-fact re-checkability rather than enforcement is this system's
-- stated posture. What changes is that the claim now has to be made by somebody with standing, about
-- a file that is theirs.
--
-- TWO TERMS AND BOTH ARE LOAD-BEARING. Participation alone would let an invited supplier claim a
-- rival's document; document ownership alone would let a stranger register their own file against a
-- tender they have nothing to do with.

DROP POLICY bid_proposals_own_write ON bid_proposals;

CREATE POLICY bid_proposals_own_write ON bid_proposals FOR INSERT WITH CHECK (
  org_id = app.active_org()
  AND app.invited_to_request(request_id)
  AND EXISTS (
    SELECT 1 FROM documents d
     WHERE d.id = document_id
       AND d.org_id = bid_proposals.org_id
       AND d.request_id = bid_proposals.request_id
  )
);

COMMENT ON TABLE bid_proposals IS
  'The quality envelope: which document a bid answers, one row per bidding organisation per tender, never rewritten. Registered only by a participant, over a document of its own, attached to the same tender (0044). Still a self-claim about which document — the chain checks the hash, because revealBid binds it. No policy here mentions the buyer: app.bid_proposals_at_opening is their only route in.';
