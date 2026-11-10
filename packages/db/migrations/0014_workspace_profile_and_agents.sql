-- Schema for the four workspace surfaces still missing: company profile, supplier directory,
-- my agents, audit (RFC 9.6).
--
-- Two of these tables were left out of the identity refactor because nothing read them; see
-- docs/v2_saas_refactor_followups.md. Each now has a consumer. Everything here is keyed on
-- `app.active_org()` and none of it reads another protected table from a policy, so the recursion
-- recorded in 0002 cannot recur. The two places a policy needs a fact about `organizations` go
-- through a SECURITY DEFINER function, as 0002 prescribes.
--
-- The thread through the agent tables: a Concordium badge proves PROVENANCE, not commercial
-- authority (ADR-013, ADR-023). So a profile records what a verifier concluded and when, and has no
-- column that says an agent may do anything. Authority lives in `agent_delegations` alone, and that
-- table is built so that the loose version of a grant cannot be written down by accident.

-- ---------------------------------------------------------------------------------------------
-- Company profile
-- ---------------------------------------------------------------------------------------------

ALTER TABLE organizations
  ADD COLUMN summary text CHECK (length(summary) <= 2000),
  -- https only: the directory renders this as a link, and a `javascript:` URL in a profile that
  -- other tenants click would be stored XSS with an organization's name on it.
  ADD COLUMN website text CHECK (website ~ '^https://[^[:space:]]+$' AND length(website) <= 300),
  -- Withheld from the application role below, like the legal profile. A discoverable organization
  -- has agreed to be findable, not to have its mailbox harvested by every signed-in session.
  ADD COLUMN contact_email text CHECK (contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'
                                       AND length(contact_email) <= 254),
  ADD COLUMN contact_visibility text NOT NULL DEFAULT 'organization'
    CHECK (contact_visibility IN ('organization','public'));

-- 0008 narrowed SELECT to named columns on purpose, so a new column is unreadable until granted.
-- summary, website and contact_visibility are the directory's public face. contact_email is
-- deliberately NOT granted; app.organization_contact below is its only reader.
GRANT SELECT (summary, website, contact_visibility) ON organizations TO sealedrfq_app;

-- Capability tags and service regions are their own tables because the directory filters on them,
-- and an indexed membership test beats scanning an array column per organization.
CREATE TABLE organization_capabilities (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- A slug, not free text: "Cold-chain" and "cold chain " must not be two tags a buyer has to
  -- guess between.
  tag             text NOT NULL CHECK (tag ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  PRIMARY KEY (organization_id, tag)
);
CREATE INDEX organization_capabilities_tag ON organization_capabilities (tag);

CREATE TABLE organization_regions (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- ISO 3166-1 alpha-2, optionally with an ISO 3166-2 subdivision (`MY`, `US-CA`). Blocs such as
  -- `EU` are not expressible; list the countries.
  region          text NOT NULL CHECK (region ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$'),
  PRIMARY KEY (organization_id, region)
);
CREATE INDEX organization_regions_region ON organization_regions (region);

-- A policy on these tables cannot ask `organizations` whether the owner is discoverable: that is
-- an RLS-protected table, and 0002 records what Postgres does about it.
CREATE OR REPLACE FUNCTION app.org_is_discoverable(p_org uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_org AND o.discoverable) $$;
REVOKE ALL ON FUNCTION app.org_is_discoverable(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.org_is_discoverable(uuid) TO sealedrfq_app;

ALTER TABLE organization_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_regions      ENABLE ROW LEVEL SECURITY;

-- Readable by the owner and, once listed, by everyone: the tags are what make a listing searchable.
-- Writes are the active organization's only; a member of another organization cannot tag you.
CREATE POLICY organization_capabilities_read ON organization_capabilities FOR SELECT
  USING (organization_id = app.active_org() OR app.org_is_discoverable(organization_id));
CREATE POLICY organization_capabilities_write ON organization_capabilities FOR ALL
  USING (organization_id = app.active_org()) WITH CHECK (organization_id = app.active_org());
CREATE POLICY organization_regions_read ON organization_regions FOR SELECT
  USING (organization_id = app.active_org() OR app.org_is_discoverable(organization_id));
CREATE POLICY organization_regions_write ON organization_regions FOR ALL
  USING (organization_id = app.active_org()) WITH CHECK (organization_id = app.active_org());

GRANT SELECT, INSERT, DELETE ON organization_capabilities, organization_regions TO sealedrfq_app;

-- The reader for the withheld column. The organization itself always sees its own address; anyone
-- else sees it only if the organization both listed itself and chose `public`.
CREATE OR REPLACE FUNCTION app.organization_contact(p_org uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ SELECT o.contact_email FROM public.organizations o
    WHERE o.id = p_org
      AND (o.id = app.active_org() OR (o.discoverable AND o.contact_visibility = 'public')) $$;
REVOKE ALL ON FUNCTION app.organization_contact(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_contact(uuid) TO sealedrfq_app;

-- ---------------------------------------------------------------------------------------------
-- Supplier-owned agents
-- ---------------------------------------------------------------------------------------------

CREATE TABLE agent_profiles (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  a2a_endpoint    text CHECK (a2a_endpoint ~ '^https://[^[:space:]]+$' AND length(a2a_endpoint) <= 300),
  -- The CIS-8004 token id that packages/concordium/src/verifyAgent.ts takes. numeric(20,0) rather
  -- than bigint because token ids there are u64 and bigint tops out at 2^63. node-postgres returns
  -- it as a string, which is what BigInt() wants.
  concordium_agent_id numeric(20,0) CHECK (concordium_agent_id >= 0),
  -- Everything below is a record of one verification run, not a property of the agent. It is
  -- written only through app.record_agent_verification; see the grants.
  card_digest     text CHECK (card_digest ~ '^[0-9a-f]{64}$'),
  key_binding     jsonb CHECK (jsonb_typeof(key_binding) = 'object'),
  -- The outcomes verifyAgent distinguishes, and keeping `absent` and `unreachable` apart from
  -- `failed` is the point: an outage must not be stored as a finding against the agent.
  status          text NOT NULL DEFAULT 'unverified'
    CHECK (status IN ('unverified','verified','failed','absent','unreachable')),
  verification_checked_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- A status with no time is a claim valid forever, which is the thing this table must not say.
  CHECK ((status = 'unverified') = (verification_checked_at IS NULL)),
  -- Verified means the badge was found; a verified row with no id to have checked is incoherent.
  CHECK (status <> 'verified' OR concordium_agent_id IS NOT NULL),
  -- Target of the composite foreign key from agent_delegations, so a delegation cannot pair one
  -- organization's agent with another organization's name.
  UNIQUE (id, organization_id)
);
-- Per organization, not global: a global unique would let one tenant squat another's badge id and
-- lock the real owner out, and the badge itself (not this table) is what proves ownership.
CREATE UNIQUE INDEX agent_profiles_org_badge ON agent_profiles (organization_id, concordium_agent_id)
  WHERE concordium_agent_id IS NOT NULL;

-- Changing what is being verified discards the verification. Otherwise an agent verified at one
-- endpoint could be repointed at another and keep its badge in the UI.
CREATE OR REPLACE FUNCTION app.reset_agent_verification() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$ BEGIN
  IF NEW.concordium_agent_id IS DISTINCT FROM OLD.concordium_agent_id
     OR NEW.a2a_endpoint IS DISTINCT FROM OLD.a2a_endpoint THEN
    NEW.status := 'unverified';
    NEW.verification_checked_at := NULL;
    NEW.card_digest := NULL;
    NEW.key_binding := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.reset_agent_verification() FROM PUBLIC;
CREATE TRIGGER agent_profiles_reset_verification BEFORE UPDATE ON agent_profiles
  FOR EACH ROW EXECUTE FUNCTION app.reset_agent_verification();

CREATE TABLE agent_delegations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id        uuid NOT NULL,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  granted_by      uuid NOT NULL REFERENCES users(id),
  -- Same-organization by construction. A plain agent_id foreign key would let a delegation point at
  -- another tenant's agent, and a policy cannot check that without reading agent_profiles.
  FOREIGN KEY (agent_id, organization_id) REFERENCES agent_profiles (id, organization_id),
  -- A closed vocabulary, non-empty, and no wildcard. On-chain actions (committing or revealing a
  -- bid) are absent on purpose: ADR-013's gate says agents draft and do not submit unattended until
  -- ADR-023's company account exists. Adding one is a migration that someone has to write and
  -- review, which is the right amount of friction.
  allowed_actions text[] NOT NULL
    CHECK (cardinality(allowed_actions) > 0
           AND allowed_actions <@ ARRAY['read_tender','draft_response','ask_clarification','submit_response']),
  -- Request ids the agent may act on. Required and non-empty: "all tenders" is not expressible, so
  -- widening scope means listing what you are widening to. No foreign key, because the requests an
  -- invited supplier acts on belong to the buyer and are not this organization's rows.
  tender_scope    uuid[] NOT NULL CHECK (cardinality(tender_scope) BETWEEN 1 AND 100),
  -- Both bounds mandatory and positive; "no limit" has no spelling. The currency is stored because
  -- a bare number caps nothing: 500 of what.
  currency        text NOT NULL DEFAULT 'USDC' CHECK (currency ~ '^[A-Z]{3,10}$'),
  max_amount      numeric(20,6) NOT NULL CHECK (max_amount > 0),
  daily_limit     numeric(20,6) NOT NULL CHECK (daily_limit >= max_amount),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Mandatory and capped at a year, so every delegation lapses unless somebody renews it.
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '366 days')
);
CREATE INDEX agent_delegations_agent ON agent_delegations (agent_id);
CREATE INDEX agent_delegations_org ON agent_delegations (organization_id);

-- Revocation is one-way. Clearing revoked_at would turn "removed" into "removed until someone
-- notices", and an audit trail that can be rewritten is not one.
CREATE OR REPLACE FUNCTION app.freeze_delegation_revocation() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS
$$ BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'a revoked delegation cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.freeze_delegation_revocation() FROM PUBLIC;
CREATE TRIGGER agent_delegations_freeze_revocation BEFORE UPDATE ON agent_delegations
  FOR EACH ROW EXECUTE FUNCTION app.freeze_delegation_revocation();

ALTER TABLE agent_profiles     ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_delegations  ENABLE ROW LEVEL SECURITY;

CREATE POLICY agent_profiles_active_org ON agent_profiles FOR ALL
  USING (organization_id = app.active_org()) WITH CHECK (organization_id = app.active_org());

-- granted_by is pinned to the caller: a member cannot record a grant as somebody else. That the
-- caller is a member at all is already implied, because active_org() is non-null only for one.
CREATE POLICY agent_delegations_read ON agent_delegations FOR SELECT
  USING (organization_id = app.active_org());
CREATE POLICY agent_delegations_insert ON agent_delegations FOR INSERT
  WITH CHECK (organization_id = app.active_org() AND granted_by = app.current_user_id());
CREATE POLICY agent_delegations_revoke ON agent_delegations FOR UPDATE
  USING (organization_id = app.active_org()) WITH CHECK (organization_id = app.active_org());

-- Column-level grants, because the row policy decides WHOSE rows and cannot decide WHICH fields.
-- An agent's own owner must not be able to write `status = 'verified'`: that column is evidence,
-- and evidence the subject can type is not evidence. No DELETE on either table: removing a
-- delegation would erase what an agent was once allowed to do, and revoking says the same thing
-- while keeping the record.
GRANT SELECT ON agent_profiles, agent_delegations TO sealedrfq_app;
GRANT INSERT (organization_id, name, a2a_endpoint, concordium_agent_id) ON agent_profiles TO sealedrfq_app;
GRANT UPDATE (name, a2a_endpoint, concordium_agent_id) ON agent_profiles TO sealedrfq_app;
GRANT INSERT (agent_id, organization_id, granted_by, allowed_actions, tender_scope, currency,
              max_amount, daily_limit, expires_at) ON agent_delegations TO sealedrfq_app;
-- A grant is immutable once made: to widen or extend, grant again. Only revocation is an edit.
GRANT UPDATE (revoked_at) ON agent_delegations TO sealedrfq_app;

-- The one writer of verification state. The verdict is still the caller's to report, since the
-- application is what runs verifyAgent; what this removes is the ability to set it by editing a
-- row, and to leave the timestamp behind. It stamps `now()` itself and acts only on the active
-- organization's agent.
CREATE OR REPLACE FUNCTION app.record_agent_verification(
  p_agent uuid, p_status text, p_card_digest text, p_key_binding jsonb
) RETURNS timestamptz
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS
$$ UPDATE public.agent_profiles
      SET status = p_status, card_digest = p_card_digest, key_binding = p_key_binding,
          verification_checked_at = now()
    WHERE id = p_agent AND organization_id = app.active_org()
    RETURNING verification_checked_at $$;
REVOKE ALL ON FUNCTION app.record_agent_verification(uuid, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_agent_verification(uuid, text, text, jsonb) TO sealedrfq_app;
