-- Let a company nominate who may commit a bid.
--
-- `bid` joins `award` and `payment` because a bid is a financial commitment, so the same
-- delegated-authority record governs it: who may sign, within what band, in which currency.
--
-- THIS RECORD IS ADVISORY. The chain authorises by address, so whoever operates the bidding wallet
-- can commit a bid regardless of what this table says. What the record buys is an internal control
-- over the application's own path to a commitment, and an audit trail of which nomination a
-- commitment relied on. It does not make an unnominated bid impossible.
--
-- A CHECK cannot be widened in place, so this drops and re-adds it; migrate.sh runs the file as one
-- transaction, so there is no moment without the constraint.
ALTER TABLE organization_signers
  DROP CONSTRAINT organization_signers_scope,
  ADD CONSTRAINT organization_signers_scope CHECK (approval_scope IN ('award', 'payment', 'bid'));
