-- The scoring criteria of a publicly-advertised tender, readable by a stranger.
--
-- WHY A STRANGER NEEDS THEM. The evaluator verifies a rubric by hashing what it scored with and
-- comparing against the `rubricHash` in contract storage, and until 0045 there was nothing to read:
-- every tender committed the standard weights, so falling back to them matched. A tender that
-- carries its own criteria has to publish them somewhere a machine can fetch, or the evaluation
-- reports "the criteria could not be confirmed" on a tender whose rubric was published perfectly.
--
-- 0026'S QUESTION, ANSWERED: may a stranger see it? Yes, and more than that — they should. A bidder
-- deciding whether to spend a deposit is entitled to know what their bid will be scored against,
-- and anybody auditing the award afterwards needs the criteria to recompute the result. The hash is
-- already on a public chain; publishing the preimage is what makes that hash mean anything. A
-- scoring rubric nobody can read is a commitment to nothing.
--
-- IT IS NOT A LISTING AND CANNOT BECOME ONE. `req` is required, the gate is `app.pack_is_public` —
-- the same predicate `app.public_tender` and 0040 use — and "no such tender", "not advertised to
-- you" and "no rubric of its own" are all the same answer: a single NULL row. A caller holding no
-- uuid learns nothing.
--
-- A DEFINER FUNCTION RATHER THAN WIDENING `app.public_tender`, for two reasons. That function is
-- pinned at exactly five columns by a test whose whole point is that adding a sixth means answering
-- 0026's question deliberately — and this is a different question with a different answer, so it
-- gets its own function rather than being smuggled into that one. And `requests` is granted
-- table-wide by 0002, which is why 0026 refused to put a policy on it at all; a function naming one
-- column widens nothing else.
--
-- NULL IS THE STANDARD WEIGHTS, NOT AN ABSENCE, and the caller renders it as such. A tender with no
-- rubric of its own committed `hashScoringRubric(STANDARD_RUBRIC)`, so the honest public answer is
-- the standard weights rather than silence — "this tender uses the standard weights" is a fact, and
-- serving nothing would make it indistinguishable from a rubric that failed to publish.

CREATE FUNCTION app.public_tender_rubric(req uuid)
  RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT r.rubric
     FROM public.requests r
    WHERE r.id = req AND app.pack_is_public(req) $$;

REVOKE ALL ON FUNCTION app.public_tender_rubric(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.public_tender_rubric(uuid) TO sealedrfq_app;

COMMENT ON FUNCTION app.public_tender_rubric(uuid) IS
  'The scoring rubric of a publicly-advertised tender, to anybody holding its uuid, gated on app.pack_is_public. NULL for a tender that is not public, does not exist, or carries no rubric of its own — the caller serves the standard weights for the last, which is what such a tender''s rubricHash commits to. Exists so the evaluator can fetch the criteria it must hash against the chain''s committed value.';
