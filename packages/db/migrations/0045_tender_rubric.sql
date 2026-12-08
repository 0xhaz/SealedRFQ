-- A tender carries its own scoring rubric, instead of every tender committing to the same weights.
--
-- WHAT THIS CLOSES, IN THE WORDS OF THE FILE THAT ASKED FOR IT. `packages/shared/src/scoringRubric.ts`
-- says: "**This is not the end state.** A buyer should set criteria per tender, and the tender should
-- commit to those — that is what `rubric.v2` is shaped for and what the RFC asks for. Until
-- `requests` can carry a rubric, every published tender commits to the standard weights below."
-- This is `requests` carrying a rubric.
--
-- IT IS NULLABLE, AND NULL IS NOT A GAP — it is the standard weights, which is what every tender
-- published so far committed to. A request with no rubric publishes exactly the hash it publishes
-- today, over exactly the same criteria, and is scored exactly the same way. Nothing about an
-- existing tender changes, which matters more than usual here: `rubricHash` is immutable in contract
-- storage from the moment a tender is created, and `ProcurementPolicy.checkAward` compares what an
-- award passes against what the tender committed. A migration that altered the meaning of an
-- existing tender's hash would make its award unsendable.
--
-- BOTH SCHEMAS STAY RESOLVABLE, which sub-project 2's spec requires in as many words: "Packs already
-- published committed a v1 hash and keep it. The spec requires both schemas to remain resolvable."
-- `sealedrfq.rubric.v1` is the three standard weights hashed by `hashScoringRubric`;
-- `sealedrfq.rubric.v2` is this column, hashed by `hashRubric`. The evaluator reads the schema field
-- and picks the matching pair, so neither is a migration of the other.
--
-- WHAT A RUBRIC MAY CONTAIN IS NARROWER THAN `rubric.v2` CAN EXPRESS, and the narrowing is honest
-- rather than lazy. The schema permits arbitrary criteria; the evaluator can only measure what it
-- can observe — the price and delivery on a revealed bid, and a supplier's completed engagements on
-- this deployment. A buyer who could name "cultural fit" as a criterion would be naming something
-- nothing can score, and the rubric's hash would then commit the tender to a promise no evaluation
-- can keep. So the application restricts the criteria to the measurable set and the publish form
-- says so; the column stores whatever passed that check, and `parseRubric` in `@sealedrfq/shared`
-- remains the authority on the shape.
--
-- jsonb RATHER THAN COLUMNS, because the thing being stored is a document whose canonical hash is
-- the point. `hashCanonical` sorts keys and hashes the whole structure; splitting it across columns
-- would mean reassembling it before every hash, and a reassembly that differs by one field name
-- produces a hash that matches nothing. One value, hashed as it is stored.

ALTER TABLE requests
  ADD COLUMN rubric jsonb
    CONSTRAINT requests_rubric_is_v2 CHECK (
      rubric IS NULL
      OR (
        -- Shape only. The weights totalling 10000, the ids being unique and the directions being
        -- valid are `parseRubric`'s job: it already refuses "a rubric that does not add up scores
        -- every bid against a different denominator", and a second copy of that arithmetic in SQL
        -- is a second place for it to drift.
        jsonb_typeof(rubric) = 'object'
        AND rubric ->> 'schema' = 'sealedrfq.rubric.v2'
        AND jsonb_typeof(rubric -> 'criteria') = 'array'
        AND jsonb_array_length(rubric -> 'criteria') >= 1
      )
    );

GRANT SELECT (rubric), UPDATE (rubric) ON requests TO sealedrfq_app;

COMMENT ON COLUMN requests.rubric IS
  'The scoring rubric this tender commits to, as a sealedrfq.rubric.v2 document, or NULL for the standard weights under sealedrfq.rubric.v1. Null is not a gap: it is what every tender published before this column existed committed to, and it hashes identically. Immutable once the pack is published — see the trigger below — because rubricHash is fixed in contract storage at tender creation and checkAward compares against it.';

-- ───────────────────────── it is fixed when the pack is ─────────────────────────
--
-- A PUBLISHED PACK'S RUBRIC CANNOT MOVE, and this is the same rule `pack_versions` already enforces
-- for the deadline, for a stronger reason. `publishPack` fixes "the documents, the deadline and the
-- rubric as one hash", bidders price against that root, and the tender commits `rubricHash` on
-- chain where nothing can change it. A buyer who edited this column afterwards would produce a
-- workspace that disagrees with the chain about what the bids were scored against — and the
-- evaluator would read the new rubric, hash it, find it does not match `rubricHash`, and report
-- `verified: false`, which reads as "the criteria could not be confirmed" rather than as "the buyer
-- changed them".
--
-- So the refusal is here, where it can say which. `issueAddendum` can still move the rubric the way
-- it moves documents — through a numbered instrument that mints a new version — and that path sets
-- the column with the migration role rather than through this trigger's check, because an addendum
-- is the published act this one is protecting.
CREATE FUNCTION app.refuse_published_rubric_change() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$
BEGIN
  IF NEW.rubric IS DISTINCT FROM OLD.rubric
     AND EXISTS (SELECT 1 FROM public.pack_versions v WHERE v.request_id = OLD.id)
  THEN
    RAISE EXCEPTION 'this tender''s pack is published, so its scoring rubric is fixed: bidders priced against a root that commits it, and the tender''s rubricHash is in contract storage where nothing can change it'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'requests_published_rubric_is_fixed';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER requests_published_rubric_is_fixed BEFORE UPDATE OF rubric ON requests
  FOR EACH ROW EXECUTE FUNCTION app.refuse_published_rubric_change();
