-- Award staging: the decision, the standstill, the summaries and the objections.
--
-- THE DEFECT THIS EXISTS FOR, in the research's own words: "a single 'Awarded' state conflates two
-- different events and skips the UK's ordering constraint." This system has that conflation in its
-- strongest possible form. `RFQRegistry.award()` decides, binds and pays in one transaction — it
-- sets `Status.Awarded`, rolls the winner's deposit into the performance stake, returns the unspent
-- budget and calls `adapter.startEngagement`, all at once. There is no moment between "we have
-- chosen" and "the money has moved".
--
-- THE TWO-STEP ALREADY EXISTS ON CHAIN AND NOTHING USED THE FIRST HALF. `award()` refuses unless an
-- AWARD_RECOMMENDATION is anchored for `awardSubject(rfqId, winner)` — per winner, not per tender —
-- so the chain already distinguishes a recommendation from an award, already timestamps the
-- recommendation separately, and already lets several competing recommendations coexist, one per
-- candidate, of which at most one can ever be awarded. That is the whole mechanism. This migration
-- adds no Solidity; it is a workspace that stops treating the attestation as a precondition to
-- satisfy on the way to a button.
--
-- THE COMMITMENT MOMENT IS draft → pending, NOT pending → final. Anchoring the recommendation is
-- when the decision stops being revisable in private. `award()` afterwards is execution.
--
-- WHAT THE WORKSPACE CAN AND CANNOT ENFORCE, said plainly here because every table below inherits
-- the limit. The chain authorises `award()` on `msg.sender == r.buyer || hasRole(AWARDER)` and knows
-- nothing about a standstill, a sign-off or an unanswered objection. So a buyer holding the private
-- key can award on day one whatever these rows say. Every control here is an application-level
-- control over the application's own path, and `signers.ts` already states the same limit for
-- nominations: "a nomination is a RECORD the application reads: no contract consults it, so it does
-- not stop anyone transacting on-chain." Nothing in this file implies a dual-control guarantee it
-- cannot keep.

-- ───────────────────────────── the declared standstill ─────────────────────────────
--
-- ZERO BY DEFAULT, DECLARED PER TENDER, ALWAYS DISCLOSED. The architecture spec defines `private` as
-- the regime with no statutory minimum — the buyer sets the deadlines — so a non-zero default would
-- invent a statutory minimum for the one regime defined as having none. Draft → pending → final
-- still exists at zero: a zero standstill removes the wait, not the staging.
--
-- IT HAS TO FIT INSIDE THE AWARD WINDOW, and that is not a preference. `_phase()` returns
-- `Phase.Award` only while `block.timestamp < r.awardDeadline`; afterwards `closeNoAward()` is
-- PERMISSIONLESS. So a standstill that overruns does not delay the award, it ends it — the clock
-- alone makes `award()` revert, and then any passer-by can release the escrow to the buyer and close
-- the tender at `Status.NoAward`, at a stranger's convenience. The publish form budgets this value
-- into `awardDeadline`; the column exists so there is something to budget.
--
-- CAPPED AT 30 DAYS, which answers the spec's own open question with a declared limit rather than
-- leaving none. Every day of standstill holds the buyer's budget AND every losing bidder's deposit:
-- `settleDeposit` requires `Status.Awarded` or `Status.NoAward`, so no loser can reclaim anything
-- until the award lands. In paper procurement a standstill costs the losers nothing; here they pay
-- for it in locked capital, which is why its length is disclosed on the notice — the people paying
-- should be able to read the price.
ALTER TABLE requests
  ADD COLUMN standstill_seconds integer NOT NULL DEFAULT 0
    CONSTRAINT requests_standstill_bounded
      CHECK (standstill_seconds >= 0 AND standstill_seconds <= 2592000);

GRANT SELECT (standstill_seconds), UPDATE (standstill_seconds) ON requests TO sealedrfq_app;

COMMENT ON COLUMN requests.standstill_seconds IS
  'Seconds between announcing a decision and the award binding. Zero is the default and the regime''s own answer, since `private` has no statutory minimum. Disclosed on the notice, because unsuccessful bidders pay for it in deposits they cannot reclaim until the award lands. Must fit inside the award window: past awardDeadline, closeNoAward is permissionless and ends the tender.';

-- ───────────────────────────── the decision ─────────────────────────────

CREATE TYPE award_state AS ENUM ('draft', 'pending', 'final', 'abandoned');

COMMENT ON TYPE award_state IS
  'draft: a named scenario, nothing anchored. pending: AWARD_RECOMMENDATION anchored, standstill running, the internal decision on the record and not yet binding. final: award() mined — the legal act and the money together, because the contract makes them one. abandoned: a decided not-award, which the chain can only record as an absence.';

CREATE TABLE award_decisions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- RESTRICT rather than CASCADE, the choice 0022 and 0023 make and for their reason: a decision
  -- announced to other organisations, with summaries sent against it, is not deletable by deleting
  -- the tender. A cascade here would be dead code that looked like permission.
  request_id    uuid NOT NULL REFERENCES requests(id) ON DELETE RESTRICT,
  -- Denormalised so the policies below need no join, as `addenda` and `chain_tenders` do. The write
  -- policy refuses a row whose org_id is not the active organization and `app.owns_request` confirms
  -- that organization owns the request, so the two cannot drift.
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  state         award_state NOT NULL DEFAULT 'draft',
  -- A scenario is NAMED, because several may exist in draft and "comparable" is the point of them.
  -- Jaggaer models exactly this and the research calls it "a deliberate refusal to let the internal
  -- decision masquerade as the legal act".
  name          text NOT NULL CONSTRAINT award_decisions_name_present
                  CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  -- The recommended winner's address. Null only for an abandonment, which recommends nobody.
  winner        text CONSTRAINT award_decisions_winner_shape
                  CHECK (winner IS NULL OR winner ~ '^0x[0-9a-f]{40}$'),
  -- Six-decimal USDC units. `numeric` for `chain_tenders.rfq_id`'s reason: a uint128 price in a
  -- bigint is a different number, and this column is what a summary quotes back to a bidder.
  price         numeric CONSTRAINT award_decisions_price_shape
                  CHECK (price IS NULL OR (price >= 0 AND price = trunc(price))),
  -- The hash `award()` will be sent with, and the one the attestation has to be anchored under. The
  -- registry compares it exactly and reverts `EvaluationNotAttested` otherwise.
  evaluation_hash text CONSTRAINT award_decisions_evaluation_hash_shape
                  CHECK (evaluation_hash IS NULL OR evaluation_hash ~ '^0x[0-9a-f]{64}$'),
  -- Must still equal what the tender committed at publication, which `policy.checkAward` compares.
  -- This is also why sub-project 2's rubric v2 is a version applying to later tenders rather than a
  -- migration of this one.
  rubric_hash   text CONSTRAINT award_decisions_rubric_hash_shape
                  CHECK (rubric_hash IS NULL OR rubric_hash ~ '^0x[0-9a-f]{64}$'),
  -- No ON DELETE, so a user row cannot be removed while a decision cites it — `addenda.issued_by`'s
  -- choice. Who decided is the substance of the record; a null there is a decision with nobody
  -- behind it.
  -- `uuid`, matching `users.id` and `addenda.issued_by`: the application passes the INTERNAL user
  -- id, which `app.current_user_id()` carries as a uuid. A Clerk id is text and lives in
  -- `users.clerk_user_id`, and a foreign key to it would be a key to the identity provider.
  decided_by    uuid NOT NULL REFERENCES users(id),
  decided_at    timestamptz NOT NULL DEFAULT now(),
  -- When every participant was told. The UK ordering constraint is that the assessment summary
  -- reaches each bidder BEFORE the award notice and the standstill runs from the notice, because a
  -- summary that arrives after the clock has started is a summary nobody can act on.
  notice_sent_at     timestamptz,
  standstill_ends_at timestamptz,
  -- The transaction that anchored the recommendation, and the one that awarded. Separate, because
  -- that separation is the entire subject of this table.
  recommendation_tx  text CONSTRAINT award_decisions_recommendation_tx_shape
                  CHECK (recommendation_tx IS NULL OR recommendation_tx ~ '^0x[0-9a-f]{64}$'),
  award_tx      text CONSTRAINT award_decisions_award_tx_shape
                  CHECK (award_tx IS NULL OR award_tx ~ '^0x[0-9a-f]{64}$'),
  -- Prose, and required when abandoning. `cancelRFQ()` needs `commitCount == 0`, so after the first
  -- bid a deliberate decision not to award has NO on-chain act at all: the chain records only an
  -- absence, reached by a clock, triggered by a stranger calling `closeNoAward`. That is a poor
  -- record of a real decision and this column plus an anchored AWARD_REJECTION memo is the fix.
  abandoned_reason text CONSTRAINT award_decisions_abandoned_reason_shape
                  CHECK (abandoned_reason IS NULL OR length(btrim(abandoned_reason)) BETWEEN 1 AND 4000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- An abandonment recommends nobody and names a reason; every other state that has left draft has
  -- a winner to award. Stated as one constraint so the two cannot be satisfied separately.
  CONSTRAINT award_decisions_abandoned_names_a_reason CHECK (
    (state <> 'abandoned' OR abandoned_reason IS NOT NULL)
    AND (state NOT IN ('pending', 'final') OR (winner IS NOT NULL AND evaluation_hash IS NOT NULL))
  )
);

-- AT MOST ONE LIVE DECISION PER REQUEST, which is the spec's own wording: "at most one row per
-- request may be `pending` or `final`". Several drafts are the point — they are comparable
-- scenarios — and the chain agrees, because `awardSubject` is per winner so several recommendations
-- can coexist with at most one awardable. A partial unique index says exactly that and nothing more.
--
-- 'abandoned' IS NOT IN THE SET, deliberately. A tender stays awardable until `awardDeadline`, so a
-- buyer who records an abandonment and then finds a reason to award has a history worth keeping
-- visible rather than a contradiction worth refusing. The trigger below is what stops a row
-- travelling backwards; this index is what stops two rows claiming the same award.
CREATE UNIQUE INDEX award_decisions_one_live ON award_decisions (request_id)
  WHERE state IN ('pending', 'final');

CREATE INDEX award_decisions_request ON award_decisions (request_id);

-- FORWARD ONLY, and append-only in every other column. Addenda's reason, restated: a decision whose
-- minutes can be rewritten is not a decision. The permitted moves are draft → pending, draft →
-- abandoned, pending → final and pending → abandoned; `final` and `abandoned` are terminal.
--
-- A TRIGGER AND NOT A CHECK, because a CHECK sees one row and cannot see where it came from. The
-- columns are frozen here too: a pending decision whose winner could be edited is a recommendation
-- that no longer matches the hash it was anchored under, which `award()` would refuse anyway — so
-- freezing them turns a confusing on-chain revert into a refusal with a sentence.
CREATE FUNCTION app.award_decision_forward_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF OLD.state = NEW.state THEN
    -- Nothing moved; the writable columns below are the ones a draft may still be edited through.
    NULL;
  ELSIF OLD.state = 'draft' AND NEW.state IN ('pending', 'abandoned') THEN
    NULL;
  ELSIF OLD.state = 'pending' AND NEW.state IN ('final', 'abandoned') THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'an award decision does not move from % to %', OLD.state, NEW.state
      USING ERRCODE = 'check_violation', CONSTRAINT = 'award_decisions_forward_only';
  END IF;

  -- What was decided is frozen once it has left draft. A draft is still being written.
  IF OLD.state <> 'draft' THEN
    IF NEW.request_id IS DISTINCT FROM OLD.request_id
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.winner IS DISTINCT FROM OLD.winner
       OR NEW.price IS DISTINCT FROM OLD.price
       OR NEW.evaluation_hash IS DISTINCT FROM OLD.evaluation_hash
       OR NEW.rubric_hash IS DISTINCT FROM OLD.rubric_hash
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.recommendation_tx IS DISTINCT FROM OLD.recommendation_tx
       OR NEW.notice_sent_at IS DISTINCT FROM OLD.notice_sent_at
       OR NEW.standstill_ends_at IS DISTINCT FROM OLD.standstill_ends_at THEN
      RAISE EXCEPTION 'an announced award decision is not rewritten'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'award_decisions_announced_is_frozen';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER award_decisions_forward_only BEFORE UPDATE ON award_decisions
  FOR EACH ROW EXECUTE FUNCTION app.award_decision_forward_only();

-- Nothing is ever deleted. Same instrument argument as `addenda`: a scenario that was compared and
-- then removed rewrites what the comparison was.
CREATE FUNCTION app.refuse_award_decision_delete() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  RAISE EXCEPTION 'an award decision is a record and is not deleted'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'award_decisions_not_deleted';
END
$$;

CREATE TRIGGER award_decisions_no_delete BEFORE DELETE ON award_decisions
  FOR EACH ROW EXECUTE FUNCTION app.refuse_award_decision_delete();

ALTER TABLE award_decisions ENABLE ROW LEVEL SECURITY;

-- The buyer sees its own decisions always; a participant sees one once the notice has gone out.
--
-- `notice_sent_at IS NOT NULL` IS A TERM ON THE ROW ITSELF, which is why this is a policy and not
-- the definer function 0038 insisted on for `bid_bindings`. That case conditioned on another
-- table's clock (`max(pack_versions.deadline_at) <= now()`) and 0038's header is a long argument
-- that a time-conditioned policy joining a second table is the shape that produced this schema's
-- visibility defects. Here the condition is one nullable column on the row being admitted: it is
-- readable in one line and a later permissive policy can only widen past it, which is the same
-- hazard every policy in this schema carries and no worse.
--
-- WHY A PARTICIPANT MUST SEE IT. The standstill exists so an unsuccessful bidder can object while
-- an objection is still cheap. A decision they cannot read is a standstill they cannot use.
CREATE POLICY award_decisions_owner_or_notified ON award_decisions FOR SELECT USING (
  org_id = app.active_org()
  OR (notice_sent_at IS NOT NULL AND app.invited_to_request(request_id))
);

CREATE POLICY award_decisions_owner_write ON award_decisions FOR INSERT WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

CREATE POLICY award_decisions_owner_advance ON award_decisions FOR UPDATE USING (
  org_id = app.active_org() AND app.owns_request(request_id)
) WITH CHECK (
  org_id = app.active_org() AND app.owns_request(request_id)
);

-- No DELETE policy, and the trigger above refuses it anyway: two layers only because the policy is
-- about who and the trigger is about whether, and the second survives a policy somebody adds later.
GRANT SELECT (
  id, request_id, org_id, state, name, winner, price, evaluation_hash, rubric_hash,
  decided_by, decided_at, notice_sent_at, standstill_ends_at, recommendation_tx, award_tx,
  abandoned_reason, created_at
) ON award_decisions TO sealedrfq_app;
GRANT INSERT (
  request_id, org_id, name, winner, price, evaluation_hash, rubric_hash, decided_by
) ON award_decisions TO sealedrfq_app;
GRANT UPDATE (
  state, name, winner, price, evaluation_hash, rubric_hash, notice_sent_at, standstill_ends_at,
  recommendation_tx, award_tx, abandoned_reason
) ON award_decisions TO sealedrfq_app;

-- ───────────────────────────── the assessment summary ─────────────────────────────
--
-- Per bidder, append-only: what the scores were, against which published rubric version, and why
-- this bid did not win.
--
-- THE PRICE HALF OF A DEBRIEF IS ALREADY PUBLIC HERE, AND THAT CHANGES WHAT THE REST IS FOR. Every
-- revealed price is on chain, so an unsuccessful bidder does not need the buyer's help to learn they
-- were not the cheapest — they could read it before the decision. What they cannot see is the
-- quality scoring and the compliance findings. So a summary in this system is about quality,
-- compliance and the pack version a bid answered, and carries no price disclosure because there is
-- none left to make.
CREATE TABLE assessment_summaries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id uuid NOT NULL REFERENCES award_decisions(id) ON DELETE RESTRICT,
  -- The organisation it is addressed to. An ADDRESS won the tender and an ORGANISATION is owed the
  -- reasoning, which is the identity gap sub-project 4 answers by ruling that the subject is the
  -- organisation and a wallet is how a person exercises it. `participation.ts` already records that
  -- an open tender admits addresses this workspace never saw, so a winning address may have no
  -- organisation to send anything to — a summary is owed to the organisation that holds the seat.
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  body        text NOT NULL CONSTRAINT assessment_summaries_body_present
                CHECK (length(btrim(body)) BETWEEN 1 AND 8000),
  sent_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (decision_id, org_id)
);

ALTER TABLE assessment_summaries ENABLE ROW LEVEL SECURITY;

-- The buyer reads every summary it sent; a participant reads only its own. A summary naming another
-- bidder's findings would be the quality half of a rival's debrief, which is the one half this
-- system seals.
CREATE POLICY assessment_summaries_buyer_or_addressee ON assessment_summaries FOR SELECT USING (
  org_id = app.active_org()
  OR EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org()
  )
);

CREATE POLICY assessment_summaries_buyer_write ON assessment_summaries FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org() AND app.owns_request(d.request_id)
  )
);

GRANT SELECT (id, decision_id, org_id, body, sent_at) ON assessment_summaries TO sealedrfq_app;
GRANT INSERT (decision_id, org_id, body) ON assessment_summaries TO sealedrfq_app;

-- ───────────────────────────── the objection ─────────────────────────────
--
-- Raised during the standstill, and visible afterwards: an objection that can be deleted is not a
-- remedy.
--
-- THE BUYER MUST RESPOND AND THE CLOCK DOES NOT PAUSE. Pausing was rejected rather than deferred,
-- for a mechanical reason: `awardDeadline` is fixed at publication and cannot move, so an objection
-- timed near it would push the award past the wall — at which point `closeNoAward()` lets a stranger
-- release the escrow and NOBODY gets the contract, the objector included. A pause would hand any
-- bidder a button that destroys the tender. An obligation to answer costs nothing and cannot be
-- aimed.
CREATE TABLE objections (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_id uuid NOT NULL REFERENCES award_decisions(id) ON DELETE RESTRICT,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  body        text NOT NULL CONSTRAINT objections_body_present
                CHECK (length(btrim(body)) BETWEEN 1 AND 8000),
  raised_at   timestamptz NOT NULL DEFAULT now(),
  response    text CONSTRAINT objections_response_present
                CHECK (response IS NULL OR length(btrim(response)) BETWEEN 1 AND 8000),
  responded_at timestamptz,
  CONSTRAINT objections_response_has_a_time CHECK (
    (response IS NULL) = (responded_at IS NULL)
  )
);

CREATE INDEX objections_decision ON objections (decision_id);

ALTER TABLE objections ENABLE ROW LEVEL SECURITY;

-- The objector and the buyer. Not other bidders: whether a rival objected, and on what grounds, is
-- not a fact this migration decides to publish, and widening it later is a decision of its own.
CREATE POLICY objections_objector_or_buyer ON objections FOR SELECT USING (
  org_id = app.active_org()
  OR EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org()
  )
);

-- A participant raises its own, in its own name, against a decision it has been told about. The
-- `notice_sent_at` term is what makes "during the standstill" mean something: before the notice
-- there is nothing to object to, and the policy on `award_decisions` would not have shown it anyway.
CREATE POLICY objections_participant_write ON objections FOR INSERT WITH CHECK (
  org_id = app.active_org()
  AND EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id
       AND d.notice_sent_at IS NOT NULL
       AND app.invited_to_request(d.request_id)
  )
);

-- Only the buyer answers, and only the answer is writable. The objection's own body is frozen the
-- moment it is raised, for the reason the whole table exists.
CREATE POLICY objections_buyer_responds ON objections FOR UPDATE USING (
  EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org() AND app.owns_request(d.request_id)
  )
) WITH CHECK (
  EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org() AND app.owns_request(d.request_id)
  )
);

GRANT SELECT (id, decision_id, org_id, body, raised_at, response, responded_at)
  ON objections TO sealedrfq_app;
GRANT INSERT (decision_id, org_id, body) ON objections TO sealedrfq_app;
GRANT UPDATE (response, responded_at) ON objections TO sealedrfq_app;

-- ───────────────────────────── sign-off ─────────────────────────────
--
-- THE FIRST CONSUMER OF A TABLE THAT HAS BEEN WAITING. `organization_signers` has carried
-- `approval_scope IN ('award','payment')` since 0011, and 0016 closed its amount band with the
-- comment that 0011 "left these open until the first consumer". This is it: who in the buying
-- organisation may move a decision from draft to pending, and for what amounts.
--
-- WHAT EXISTED AND WHAT DID NOT. `organization_signers.limits_json` already expresses WHO may sign
-- and for what amounts — 0016 notes that two signers may share a band on purpose, "it means either
-- may sign". HOW MANY is not expressible: the table says nothing about a count. So the threshold is
-- the one new value, and it goes on the organisation beside the nominations it governs.
--
-- NULL MEANS UNDECLARED, AND UNDECLARED MEANS ONE. The same argument as the standstill's zero
-- default: `private` is the regime with no statutory minimum, so defaulting to "always two" would
-- invent a control the buyer never asked for and would block every award in every existing
-- organisation the moment this migration ran.
ALTER TABLE organizations
  ADD COLUMN award_sign_off_threshold numeric
    CONSTRAINT organizations_sign_off_threshold_shape
      CHECK (award_sign_off_threshold IS NULL
             OR (award_sign_off_threshold >= 0 AND award_sign_off_threshold = trunc(award_sign_off_threshold)));

GRANT SELECT (award_sign_off_threshold) ON organizations TO sealedrfq_app;

COMMENT ON COLUMN organizations.award_sign_off_threshold IS
  'Six-decimal USDC amount above which moving an award decision from draft to pending needs two officers rather than one. NULL is undeclared and means one, for the reason the standstill defaults to zero: `private` has no statutory minimum and a default of two would invent one. Enforced by the application over its own path — the chain authorises award() on msg.sender and will never ask how many people agreed.';

CREATE TABLE award_sign_offs (
  decision_id uuid NOT NULL REFERENCES award_decisions(id) ON DELETE RESTRICT,
  -- No ON DELETE: who signed is the record.
  signer      uuid NOT NULL REFERENCES users(id),
  signed_at   timestamptz NOT NULL DEFAULT now(),
  -- THE NOMINATION IT RELIED ON, CAPTURED BY REFERENCE, so revoking a nomination later does not
  -- rewrite who signed. Nullable because a signature below the threshold relies on no nomination.
  signer_id   uuid REFERENCES organization_signers(id) ON DELETE SET NULL,
  PRIMARY KEY (decision_id, signer)
);

ALTER TABLE award_sign_offs ENABLE ROW LEVEL SECURITY;

CREATE POLICY award_sign_offs_buyer ON award_sign_offs FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org()
  )
);

CREATE POLICY award_sign_offs_buyer_write ON award_sign_offs FOR INSERT WITH CHECK (
  EXISTS (
    SELECT 1 FROM award_decisions d
     WHERE d.id = decision_id AND d.org_id = app.active_org() AND app.owns_request(d.request_id)
  )
);

GRANT SELECT (decision_id, signer, signed_at, signer_id) ON award_sign_offs TO sealedrfq_app;
GRANT INSERT (decision_id, signer, signer_id) ON award_sign_offs TO sealedrfq_app;
