# Workspace schema report (migration 0014)

Scope: `packages/db` only. New: `migrations/0014_workspace_profile_and_agents.sql`, `test/workspaceSchema.test.ts`.

## Tables and why they have this shape

**agent_profiles** (RFC columns, plus `created_at`). Verification state (`status`, `card_digest`, `key_binding`,
`verification_checked_at`) is a record of one run, not a property of the agent.
- `status` mirrors the four outcomes of verifyAgent plus `unverified`: verified / failed / absent / unreachable. An outage is not stored as a finding.
- CHECK `(status='unverified') = (verification_checked_at IS NULL)`: a verdict without a time (valid forever) is unrepresentable. CHECK verified requires a `concordium_agent_id`.
- `concordium_agent_id` is `numeric(20,0)` (u64 token id; bigint is 2^63). Returned as a string by node-postgres. Tested with 2^64-1.
- Unique `(organization_id, concordium_agent_id)`, not global: a global unique lets one tenant squat another's badge id.
- A BEFORE UPDATE trigger resets verification when `concordium_agent_id` or `a2a_endpoint` changes.
- App role has column-level INSERT/UPDATE on (name, a2a_endpoint, concordium_agent_id) only. Verification fields are written only by `app.record_agent_verification` (SECURITY DEFINER, stamps `now()`, acts on the active org's agent only). No DELETE.
- `a2a_endpoint` https only; digest 64 lowercase hex; key_binding must be a JSON object.

**agent_delegations**. Unbounded is hard to express:
- `allowed_actions` non-empty, subset of a closed vocabulary (read_tender, draft_response, ask_clarification, submit_response). No wildcard. On-chain actions deliberately absent (ADR-013 gate: draft, not unattended submit).
- `tender_scope uuid[]` NOT NULL, 1 to 100 entries: "all tenders" has no spelling. No FK (requests belong to the buyer).
- `max_amount` > 0 and `daily_limit >= max_amount`, both NOT NULL; added `currency` (default USDC) since a bare number caps nothing.
- `expires_at` NOT NULL, `> created_at` and `<= created_at + 366 days`. Added `created_at`.
- Composite FK `(agent_id, organization_id)` to `agent_profiles(id, organization_id)`: same-org enforced without a policy reading agent_profiles.
- App grants: SELECT, INSERT (explicit columns), UPDATE (revoked_at) only. A grant is immutable; widening means granting again. Trigger makes revocation one-way (SQLSTATE 23514). Policy pins `granted_by = app.current_user_id()`. No DELETE.

**organizations columns**: `summary`, `website` (https only), `contact_visibility` (organization|public) granted for SELECT. `contact_email` deliberately NOT granted (a listed org agreed to be findable, not harvestable); the only reader is `app.organization_contact(uuid)`: own org always, else only if discoverable AND visibility public.

**organization_capabilities(tag slug)** and **organization_regions(ISO 3166-1/-2 code)**: own tables with PK (org, value) and an index on the value for directory filtering. SELECT policy: active org OR `app.org_is_discoverable(org)` (a SECURITY DEFINER function, since organizations is RLS-protected). Write policy: active org only.

All new functions: `SET search_path = pg_catalog, pg_temp`, `public.*` qualified, REVOKE ALL FROM PUBLIC, explicit GRANT EXECUTE to sealedrfq_app (trigger functions revoked only). No policy reads another protected table directly.

## Grant verification (information_schema, live DB after migrate)

organizations SELECT columns for sealedrfq_app (13): can_buy, can_supply, clerk_org_id, contact_visibility, country, created_at, discoverable, id, legal_profile_visibility, name, summary, verification_status, website. (`contact_email`, legal_name, jurisdiction, encrypted_company_number absent, as intended.)

Column privileges, agent tables (INSERT/UPDATE):
- agent_profiles INSERT: a2a_endpoint, concordium_agent_id, name, organization_id. UPDATE: a2a_endpoint, concordium_agent_id, name.
- agent_delegations INSERT: agent_id, allowed_actions, currency, daily_limit, expires_at, granted_by, max_amount, organization_id, tender_scope. UPDATE: revoked_at.

Table privileges: agent_profiles SELECT; agent_delegations SELECT; organization_capabilities and organization_regions SELECT, INSERT, DELETE.
The test suite re-asserts the organizations grant list via information_schema.

## Tests

Before: packages/db 113 tests / 6 files; root `pnpm test` 8/8 (turbo cached).
After: packages/db **164 tests / 7 files** (+51); root `pnpm test` 8/8.
Mutation check: temporarily granting `contact_email` and disabling RLS on agent_delegations made 4 tests fail; both reverted afterwards.

Commands run (abbreviated): `pnpm db:migrate` (applied 0014); `npx vitest run` (baseline: 113 passed / 6 files; after: 164 passed / 7 files); `pnpm test` (8 successful, 8 total); `npx biome check --write packages/db` (fixed 1 file, then clean).

## Unsure / concerns

- RESOLVED in 0015: creating/updating agents and creating/revoking delegations require `clerk_role = 'org:admin'` in the active org via `app.is_org_admin()` (definer). Reads stay open to members. Member tests assert the row-level-security message, not just 42501; member revoke/update affects 0 rows. Mutation check (function returning true) failed 3 gate tests. Tests: db 164 -> 170 (7 files); turbo --force 8/8. No DELETE is deliberate (history); status comment says recorded, not enforced.
- Action vocabulary and 366-day cap are my choices; verify against the Agent surface.
- No DELETE on agents/delegations means an agent cannot be removed by the app role (no retired state added).
- `record_agent_verification` trusts the caller's verdict (the app runs verifyAgent). Not a stronger posture than today.
- Public `website`/`summary` of discoverable orgs are readable by every signed-in session (row policy 0005 plus new grants).
- The shared dev DB had 0014 applied by `db:migrate`.
