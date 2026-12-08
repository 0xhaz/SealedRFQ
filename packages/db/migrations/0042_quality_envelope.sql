-- The quality envelope: sealed by row-level security, opened by a named act, and recorded.
--
-- THE DEFECT THIS CLOSES IS LIVE, NOT MISSING. Sub-project 1 routed a bidder's proposal document
-- into the private `documents` store and said, in `attachProposalAction`'s own docstring, that it
-- "is sealed until sub-project 2's named unseal". It is not. `documents_owner_or_buyer` (0002,
-- rewritten by 0007) reads:
--
--     org_id = app.active_org() OR app.owns_request(request_id)
--
-- so the buyer can read every bidder's proposal the moment it is uploaded — during the bidding
-- window, before any reveal. 0002's comment explains why, and the explanation is correct for what it
-- was written about: "a document attached to a request is additionally visible to that request's
-- buyer, so a supplier's attachment reaches the person who asked for it and nobody else." That is
-- the right rule for an RFI response. A sealed bid's proposal is the opposite kind of object, and it
-- inherited the policy by being stored in the same table.
--
-- WHY THE PRICE HALF NEEDS NO HELP AND THIS HALF DOES. The commitment hash is the price's seal and
-- it is stronger than any envelope: during Bidding only `commitHash` is on chain and nobody,
-- including the buyer and including whoever operates this workspace, can read a price. The proposal
-- is off chain by necessity — the chain holds only `proposalHash` — so its seal is row-level
-- security, and this migration says that plainly rather than implying a cryptographic one. RLS stops
-- the buyer's session through the application. It does not stop database access, and no comment here
-- will claim it does.
--
-- THE TAMPER-EVIDENCE IS FREE AND IS THE STRONGEST PROPERTY HERE. The document released at unseal is
-- provably the one submitted: `revealBid` binds `proposalHash` into the commitment, so changing a
-- byte makes it no longer match what is on chain. That holds against the buyer, the supplier and the
-- operator alike and needs no new trust. This migration adds the seal; the chain already had the
-- evidence.

-- ───────────────────────── the envelope, registered ─────────────────────────
--
-- A REGISTRY RATHER THAN A COLUMN ON `documents`, for two reasons. `documents` also holds ordinary
-- RFI and RFQ response attachments, which SHOULD reach the buyer immediately and must keep doing so;
-- a flag on that table would make every reader of it decide which kind it had. And the envelope is
-- a fact about a BID — one per bidding organisation per tender, like `bid_bindings` — so it is keyed
-- the way a bid is.
CREATE TABLE bid_proposals (
  request_id  uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- RESTRICT: the envelope's whole claim is that this exact document was submitted, so the row may
  -- not outlive the document it names.
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  -- Bare hex, matching `documents.sha256` and `pack_documents.content_sha256`. The `0x` form is the
  -- chain's; this is the store's.
  sha256      text NOT NULL CONSTRAINT bid_proposals_sha256_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  -- ONE PER BIDDER PER TENDER, AND NEVER REWRITTEN. The proposal must be final before the commit
  -- transaction, because `revealBid` binds its hash — so a second one would be a bidder changing
  -- what they promised after sealing what they charged. No UPDATE and no DELETE policy below.
  PRIMARY KEY (request_id, org_id)
);

ALTER TABLE bid_proposals ENABLE ROW LEVEL SECURITY;

-- The bidding company reads its own, one line, `bid_bindings`' shape and 0007's reason: acting for
-- an organisation is a claim and `app.active_org()` is what checks the membership behind it.
CREATE POLICY bid_proposals_own ON bid_proposals FOR SELECT USING (org_id = app.active_org());
CREATE POLICY bid_proposals_own_write ON bid_proposals FOR INSERT WITH CHECK (
  org_id = app.active_org()
);

-- NO POLICY ON THIS TABLE MENTIONS THE BUYER, exactly as 0038 arranged for `bid_bindings`, and for
-- the same reason: the buyer's read is conditioned on time and on an act, and a permissive policy
-- carrying that condition could only ever be widened past by a later one. The function below is the
-- buyer's only route in.
GRANT SELECT (request_id, org_id, document_id, sha256, submitted_at)
  ON bid_proposals TO sealedrfq_app;
GRANT INSERT (request_id, org_id, document_id, sha256) ON bid_proposals TO sealedrfq_app;

-- ───────────────────────── the retention a bidder is told about ─────────────────────────
--
-- RETAINED SEALED FOR A DECLARED PERIOD, THEN DESTROYED. Published on the notice, so a bidder knows
-- before submitting how long their commercially sensitive proposal is held if the tender goes
-- nowhere. Indefinite retention was rejected: an open-ended hold on a losing bidder's proposal is
-- the thing data-protection regimes object to most directly, and this design already declines to
-- overstate what "sealed" means.
--
-- IT HAS A FLOOR AND NOT A FREE CHOICE: at least as long as the objection window, which is
-- sub-project 3's standstill on the same row. A no-award decision that can be challenged after the
-- evidence for it has been destroyed is a challenge nobody can answer — including a buyer who did
-- nothing wrong. Destruction at close was rejected for exactly that.
ALTER TABLE requests
  ADD COLUMN proposal_retention_days integer NOT NULL DEFAULT 365
    CONSTRAINT requests_retention_bounded
      CHECK (proposal_retention_days >= 0 AND proposal_retention_days <= 3650),
  ADD CONSTRAINT requests_retention_covers_objection_window
    CHECK (proposal_retention_days * 86400 >= standstill_seconds);

GRANT SELECT (proposal_retention_days), UPDATE (proposal_retention_days) ON requests TO sealedrfq_app;

COMMENT ON COLUMN requests.proposal_retention_days IS
  'How long an unopened bid proposal is retained sealed before destruction, declared per tender and published on the notice so a bidder knows before submitting. Floored by standstill_seconds: evidence for a decision must outlive the window in which the decision can be challenged.';

-- ───────────────────────── the opening ─────────────────────────
--
-- WHAT A NAMED OFFICER DID, WHEN, AND TO WHAT. Not a control — a record. Append-only, for addenda's
-- reason: a ceremony whose minutes can be rewritten is not a ceremony.
--
-- LATE BIDS GET NO ROW, BY CONSTRUCTION, and that is worth saying rather than modelling. Both commit
-- paths call `_requirePhase(r, Phase.Bidding)`, so a late submission is refused and never arrives.
-- The research's "late bids held unopened with a recorded decision" has nothing to record here. That
-- is an improvement on paper procurement and not a gap in this table.
CREATE TABLE envelope_openings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id  uuid NOT NULL REFERENCES requests(id) ON DELETE RESTRICT,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The officer. No ON DELETE, `addenda.issued_by`'s choice: who opened the envelopes is the record.
  opened_by   uuid NOT NULL REFERENCES users(id),
  opened_at   timestamptz NOT NULL DEFAULT now(),
  -- Declared on the notice, recorded here because the abstract a reader checks is "who bid, at what
  -- price, and for how long is that price good for".
  bid_validity_days integer NOT NULL DEFAULT 90
    CONSTRAINT envelope_openings_validity_bounded
      CHECK (bid_validity_days > 0 AND bid_validity_days <= 3650),
  note        text CONSTRAINT envelope_openings_note_present
                CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 4000),
  /*
   * THE SCORING LOCK, AND IT IS EVIDENCE RATHER THAN A GATE. Prices do not all appear at
   * `revealDeadline` — each bidder reveals when they choose — so NO interval is guaranteed
   * price-free and no lock here could prevent a score being written after a price was visible.
   *
   * What it can do is make the ordering checkable: this workspace timestamps the unseal and the
   * lock, the chain timestamps every reveal, and a third party compares them. That is weaker than
   * prevention and is the honest claim — and it is the claim the rest of this system makes
   * everywhere else: after-the-fact re-checkability rather than enforcement.
   */
  scores_locked_at timestamptz
);

CREATE INDEX envelope_openings_request ON envelope_openings (request_id);

-- Which envelopes were opened. SELECTIVE PER SUPPLIER, which is a property of the quality envelope
-- only: it is meaningless for price, which the chain publishes to everyone. The case it serves is a
-- staged process — open the envelopes of suppliers who passed a selection stage, leave the rest
-- sealed.
CREATE TABLE envelope_unseals (
  opening_id  uuid NOT NULL REFERENCES envelope_openings(id) ON DELETE RESTRICT,
  -- The BIDDING organisation whose envelope this opens.
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  PRIMARY KEY (opening_id, org_id)
);

-- Who was granted access: the evaluators named at the unseal. An evaluator is a PERSON IN AN
-- ORGANISATION — sub-project 4's ruling, that the subject is the organisation and a wallet is how a
-- person exercises it — and the address holding EVALUATOR on the attestation log is the mechanism by
-- which a memo is anchored, not the thing being identified.
CREATE TABLE opening_evaluators (
  opening_id  uuid NOT NULL REFERENCES envelope_openings(id) ON DELETE RESTRICT,
  user_id     uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (opening_id, user_id)
);

ALTER TABLE envelope_openings ENABLE ROW LEVEL SECURITY;
ALTER TABLE envelope_unseals ENABLE ROW LEVEL SECURITY;
ALTER TABLE opening_evaluators ENABLE ROW LEVEL SECURITY;

-- The buyer's own record. A bidder is NOT admitted: which of its rivals' envelopes a buyer opened,
-- and when, is bid intelligence about identified competitors. Publishing the ceremony to
-- participants is a decision of its own and this migration does not make it.
CREATE POLICY envelope_openings_buyer ON envelope_openings FOR SELECT USING (
  org_id = app.active_org()
);
CREATE POLICY envelope_openings_buyer_write ON envelope_openings FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);
-- UPDATE exists only to set the scoring lock, and only forward: see the trigger below.
CREATE POLICY envelope_openings_buyer_lock ON envelope_openings FOR UPDATE USING (
  org_id = app.active_org() AND app.owns_request(request_id)
) WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

CREATE POLICY envelope_unseals_buyer ON envelope_unseals FOR SELECT USING (
  EXISTS (SELECT 1 FROM envelope_openings o WHERE o.id = opening_id AND o.org_id = app.active_org())
);
CREATE POLICY envelope_unseals_buyer_write ON envelope_unseals FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM envelope_openings o
     WHERE o.id = opening_id AND o.org_id = app.active_org() AND app.owns_request(o.request_id)
  )
);

CREATE POLICY opening_evaluators_buyer ON opening_evaluators FOR SELECT USING (
  EXISTS (SELECT 1 FROM envelope_openings o WHERE o.id = opening_id AND o.org_id = app.active_org())
);
CREATE POLICY opening_evaluators_buyer_write ON opening_evaluators FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM envelope_openings o
     WHERE o.id = opening_id AND o.org_id = app.active_org() AND app.owns_request(o.request_id)
  )
);

-- The lock only ever goes from null to a time, and nothing else about an opening moves. A CHECK
-- cannot say that: it sees one row and not where it came from.
CREATE FUNCTION app.opening_is_append_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF OLD.scores_locked_at IS NOT NULL AND NEW.scores_locked_at IS DISTINCT FROM OLD.scores_locked_at
  THEN
    RAISE EXCEPTION 'a scoring lock is set once'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'envelope_openings_lock_set_once';
  END IF;
  IF NEW.request_id IS DISTINCT FROM OLD.request_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.bid_validity_days IS DISTINCT FROM OLD.bid_validity_days
     OR NEW.note IS DISTINCT FROM OLD.note THEN
    RAISE EXCEPTION 'the minutes of an opening are not rewritten'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'envelope_openings_minutes_are_frozen';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER envelope_openings_append_only BEFORE UPDATE ON envelope_openings
  FOR EACH ROW EXECUTE FUNCTION app.opening_is_append_only();

CREATE FUNCTION app.refuse_opening_delete() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  RAISE EXCEPTION 'the record of an opening is not deleted'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'envelope_openings_not_deleted';
END
$$;

CREATE TRIGGER envelope_openings_no_delete BEFORE DELETE ON envelope_openings
  FOR EACH ROW EXECUTE FUNCTION app.refuse_opening_delete();

GRANT SELECT (id, request_id, org_id, opened_by, opened_at, bid_validity_days, note, scores_locked_at)
  ON envelope_openings TO sealedrfq_app;
GRANT INSERT (request_id, org_id, opened_by, bid_validity_days, note)
  ON envelope_openings TO sealedrfq_app;
GRANT UPDATE (scores_locked_at) ON envelope_openings TO sealedrfq_app;
GRANT SELECT (opening_id, org_id), INSERT (opening_id, org_id) ON envelope_unseals TO sealedrfq_app;
GRANT SELECT (opening_id, user_id), INSERT (opening_id, user_id)
  ON opening_evaluators TO sealedrfq_app;

-- ───────────────────────── the seal itself ─────────────────────────
--
-- Whether a document is readable by the buyer of the request it is attached to.
--
-- TRUE FOR EVERYTHING THAT IS NOT A REGISTERED BID PROPOSAL, which is what keeps RFI and RFQ
-- response attachments working exactly as 0002 intended: no `bid_proposals` row, no seal, and the
-- buyer reads it the moment it is uploaded. The seal applies only to the one kind of document that
-- is the opposite sort of object.
CREATE FUNCTION app.document_unsealed(doc uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT NOT EXISTS (SELECT 1 FROM public.bid_proposals p WHERE p.document_id = doc)
      OR EXISTS (
           SELECT 1
             FROM public.bid_proposals p
             JOIN public.envelope_openings o ON o.request_id = p.request_id
             JOIN public.envelope_unseals u ON u.opening_id = o.id AND u.org_id = p.org_id
            WHERE p.document_id = doc
         )
$$;

REVOKE ALL ON FUNCTION app.document_unsealed(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.document_unsealed(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.document_unsealed(uuid) IS
  'Whether the buyer of a document''s request may read it. True unless the document is a registered bid proposal with no unseal naming its bidder — so RFI and RFQ response attachments are unaffected. SECURITY DEFINER because the caller is being asked about rows it cannot see; it answers only about a document id the caller already holds.';

-- DROP AND RECREATE, the shape 0007 and 0032 use for a policy whose meaning changes. The bidder's
-- own term is untouched; the buyer's gains the seal.
--
-- A SECOND TERM ON AN EXISTING POLICY RATHER THAN A SECOND POLICY, deliberately: permissive policies
-- OR, so adding `documents_buyer_unsealed` beside the old one would have left the old one admitting
-- everything and the new one admitting nothing extra. Narrowing requires editing the term that is
-- already there.
DROP POLICY documents_owner_or_buyer ON documents;

CREATE POLICY documents_owner_or_buyer ON documents FOR SELECT USING (
  org_id = app.active_org()
  OR (app.owns_request(request_id) AND app.document_unsealed(id))
);
