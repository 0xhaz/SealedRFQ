-- Pin the presentation-challenge functions' search_path. They are the last four that were not.
--
-- 0012 found this in `app.consume_challenge` and wrote down exactly why it matters: "a definer
-- function resolving names through the caller's path lets a session that can create temp tables
-- shadow `wallet_challenges`." It fixed that one function. The presentation-challenge family in
-- 0006 has the same shape and was not revisited, so all four kept resolving `presentation_challenges`
-- through the caller's `search_path`, which searches `pg_temp` first.
--
-- This is not theoretical here. `sealedrfq_app` holds TEMP on the database (PostgreSQL grants it to
-- PUBLIC by default), so the attack runs as the application role:
--
--     CREATE TEMP TABLE presentation_challenges (challenge text, purpose text, issued_at timestamptz,
--                                                expires_at timestamptz, consumed_at timestamptz);
--     INSERT INTO presentation_challenges VALUES ('forged', 'tender:42:bid', now(), now() + '1h', NULL);
--     SELECT * FROM app.peek_presentation_challenge('forged');   -- returns the forged row
--
-- What that costs: `peek` validates a challenge the server never issued, and `consume` marks a row
-- in the fake table while the real challenge stays unspent — so a genuine presentation can be
-- replayed. Replay protection is gate G2, and the nullifier's per-tender scope rests on the
-- challenge being single-use, so this undoes both.
--
-- Reaching it needs the ability to run arbitrary SQL as `sealedrfq_app`, which is a second bug
-- rather than a given. That is the argument for defence in depth, not against it: pinning costs
-- nothing and removes the escalation from whatever injection turns up later.
--
-- Signatures and results are unchanged, so `PostgresChallengeStore` is unaffected. Objects are
-- schema-qualified as well as pinned, because a pin alone still resolves an unqualified name
-- through whatever the pinned path contains.

CREATE OR REPLACE FUNCTION app.issue_presentation_challenge(
  p_challenge text, p_purpose text, p_ttl interval
) RETURNS TABLE (challenge text, purpose text, issued_at timestamptz, expires_at timestamptz)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  INSERT INTO public.presentation_challenges (challenge, purpose, expires_at)
  VALUES (p_challenge, p_purpose, pg_catalog.now() + p_ttl)
  RETURNING public.presentation_challenges.challenge, public.presentation_challenges.purpose,
            public.presentation_challenges.issued_at, public.presentation_challenges.expires_at
$$;

CREATE OR REPLACE FUNCTION app.peek_presentation_challenge(p_challenge text)
  RETURNS TABLE (challenge text, purpose text, issued_at timestamptz, expires_at timestamptz,
                 consumed_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  SELECT public.presentation_challenges.challenge, public.presentation_challenges.purpose,
         public.presentation_challenges.issued_at, public.presentation_challenges.expires_at,
         public.presentation_challenges.consumed_at
    FROM public.presentation_challenges
   WHERE public.presentation_challenges.challenge = p_challenge
$$;

CREATE OR REPLACE FUNCTION app.consume_presentation_challenge(p_challenge text)
  RETURNS TABLE (challenge text, purpose text, issued_at timestamptz, expires_at timestamptz)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$
  UPDATE public.presentation_challenges SET consumed_at = pg_catalog.now()
   WHERE public.presentation_challenges.challenge = p_challenge
     AND public.presentation_challenges.consumed_at IS NULL
     AND public.presentation_challenges.expires_at > pg_catalog.now()
  RETURNING public.presentation_challenges.challenge, public.presentation_challenges.purpose,
            public.presentation_challenges.issued_at, public.presentation_challenges.expires_at
$$;

CREATE OR REPLACE FUNCTION app.evict_expired_presentation_challenges()
  RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS
$$
DECLARE removed bigint;
BEGIN
  DELETE FROM public.presentation_challenges
   WHERE expires_at <= pg_catalog.now() - pg_catalog.make_interval(days => 1);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

-- `interval '1 day'` became `make_interval(days => 1)`: the literal form parses through the type
-- input path, and the qualified call does not depend on the search_path at all.
