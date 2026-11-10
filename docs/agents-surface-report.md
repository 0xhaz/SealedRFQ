# My agents surface

## What was built
- `packages/db/src/agents.ts` (export `@sealedrfq/db/agents`): listAgents (agents plus delegations), registerAgent (insert and `record_agent_verification` in one transaction), recordVerification, getAgent, updateAgent, grantDelegation, revokeDelegation, revokeAllDelegations, delegationState. Postgres refusals (42501, 23505) are translated into sentences. No DELETE anywhere.
- `apps/web/lib/v2/agentBadge.ts`: live `verifyAgentBadge` with the deferred SDK import, no cache. The cache in badgeEvidence.ts suits a dashboard; a registration or "verify again" must answer about now, and the DB row with `verification_checked_at` is the record of when.
- `apps/web/lib/v2/agentRecord.ts`: pure mapping of evidence to the stored record, form parsing, age label, platform-agent check.
- `apps/web/app/app/[org]/agents/{page.tsx,actions.ts,AgentControls.tsx}`.
- Tests: `packages/db/test/agents.test.ts` (17, admin pool for seeding and every assertion) and `apps/web/test/agentRecord.test.ts` (16).

The individual checks have no column of their own, so they are stored inside the existing `key_binding` jsonb (`StoredFinding`: reason, owner, via, claimedKey, keyBinding, cardUrl, checks[]). `card_digest` holds the SHA-256 of the served card. No migration was touched.

## The four outcomes
| outcome | at registration | stored as | shown as |
|---|---|---|---|
| verified | registered | `verified`, digest, checks | "Provenance verified", with text saying it proves identity and key control and not authority |
| failed | **refused**, not stored; the failing checks are returned to the form | n/a | error plus the checks |
| absent | **refused**, not stored | n/a | error with the reason |
| unreachable | registered, with a warning | `unreachable`, no digest | amber "Could not check": an outage, not a finding; verify again |

On re-verify and rotate, whatever comes back is recorded, so a later failure or outage replaces an earlier pass. A stored `failed`/`absent` can therefore exist after re-verification (shown red / grey). Unverified (never checked, or reset by the DB trigger after a badge id/endpoint change) is its own grey state.

## Provenance vs authority on the page
Intro text states the distinction. Each agent card has a "Provenance" block (badge, bound key, card digest, age, per-check list) and a separate "Authority" block (delegations table: state, actions, scope count, caps with currency, expiry or revoked date). A verified agent with no active delegation shows "No active delegation. This agent may do nothing for this organisation, however its badge looks." The page also states that delegations are recorded here and nothing on it enforces them against an agent that ignores them, and that the status is a recorded result the DB does not enforce. Results older than 24h get a staleness warning; the age is always shown.

## Admin vs member
Members see everything. Admins additionally get register, verify again, rotate/change endpoint (save then verify), grant, revoke, revoke-all. Every action re-checks `org:admin` itself, and beneath that the 0015 RLS policies refuse a member (tested: member register/update/grant refused with nothing stored; member revoke changes 0 rows). The page's `isAdmin` only decides which controls are drawn.

## Verified against agent 1
- `node scripts/concordium/verify-agent.mjs 1`: "14 checks passed. The badge verifies."
- Through my own path (scratch test, since removed): `verifyBadgeNow("1")` -> outcome `verified`, 14 checks; `evidenceToRecord` -> `registerAgent` against the real local Postgres; read back via `listAgents`: status `verified`, `verification_checked_at` set, card_digest `dc12f239...2e12`, 14 checks in key_binding, `isPlatformAgent` true (page labels it the platform's evaluator, not supplier-owned).
- `verifyBadgeNow("99999999")` -> `absent`, "no agent 99999999 in the testnet registry".
- The `unreachable` path is covered by mapping and DB tests only; I did not take the node offline to exercise it live.

## Tests
| | before | after |
|---|---|---|
| apps/web | 243 / 33 files | 259 / 35 (+16 mine; the audit task's concurrent tests are also in this count) |
| packages/db | 170 / 7 | 187 / 8 |
| root `pnpm test` | 8/8 | 8/8 |

`npx tsc --noEmit` in apps/web: clean. `npx biome check packages/db`: clean (one file auto-fixed with --write). No biome claim for apps/web (it processes zero files).

## Could not verify
- The page was not viewed. `curl localhost:3111/app/foo/agents` returns 307 to Clerk sign-in, as expected. Rendering, the client forms and the server actions are type-checked and the data layer is tested, but never exercised in a browser or with a Clerk session.
- Mobile: all `<td>` carry `data-label` and `mobile.test.ts` passes, but no phone render.

## Concerns
1. The Concordium owner is not tied to the organisation. A verified badge says the agent's owner controls the key; any admin can register any agent id, including someone else's. The page does not claim otherwise, but nothing prevents it. The schema's per-organisation unique index also means two organisations can each "own" agent 1.
2. Nothing reads `agent_delegations` at runtime; delegations are bounded records, not enforced limits. The page says so.
3. `recordVerification` (SECURITY DEFINER) is not admin-gated in the DB; the action restricts it to admins, but a member calling the DB function directly could write a status. The migration already describes it as a recorded, not enforced, result.
4. "Revoke the agent" is revoke-all-delegations, since agent_profiles has no revoked state and there is no DELETE.
5. Commit hygiene: the concurrent audit task's commit `c5f0ff0` swept in my already-written `actions.ts`, `agentBadge.ts` and `agentRecord.ts` (it staged the tree). My own commit holds the rest. Content is correct; attribution of those three files is to the audit commit message.
6. Grant form submit_response is offered (it is in the schema vocabulary), labelled as committing the organisation.
