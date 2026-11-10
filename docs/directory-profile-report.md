# Company profile and Supplier directory

Files: `apps/web/app/app/[org]/profile/{page,actions,ProfileControls}`, `.../directory/{page,actions,InviteControl}`,
`apps/web/lib/v2/trustTiers.ts`, `apps/web/components/v2/Standing.tsx`, additions to `packages/db/src/workspace.ts`,
tests `packages/db/test/directoryProfile.test.ts` and `apps/web/test/trustTiers.test.ts`. No migration, no `contracts/` change.

## The four tiers

| Tier | Representable? | Basis |
|---|---|---|
| self-declared | Yes | `verification_status` of `self_declared`. `pending`, `expired`, `revoked` are also shown as self-declared-tier with their own labels, because none of them is a current verification. |
| company verified | Only as a recorded claim | `issuer_verified`, which 0008 and the architecture doc (line 1183) define as "can become issuer_verified after suitable KYB proof". Labelled "Company verified (as recorded)". The page says the record holds no issuer, date or evidence, that nothing in this repo writes it (the app role cannot UPDATE organizations, and no grep hit writes it outside tests), and that nothing expires it. This is the one judgement call: I rendered it because it is the designed meaning of the state, but with the limits stated beside it. |
| identity verified | No | No column. A wallet link proves a user held a key; it is per user, not per organization, and is not an identity check. Needs a record, tied to the organization, of a named person with authority, who verified them and when. |
| criterion qualified | No | Qualification lives on Arc per wallet and per tender. The database has no organization-to-wallet link, and a directory is not scoped to one tender or criterion. |

Both missing tiers are named on both pages with what they need. A unit test asserts no status ever yields wording about identity or qualification, and that only `issuer_verified` yields the company tier.

## Consent is in the query

`supplierDirectory` selects an explicit column list: name, country, can_supply, status, summary, website, tags, regions. It cannot select `legal_name`, `jurisdiction`, `encrypted_company_number` or `contact_email` (not granted, SQLSTATE 42501) and does not select `legal_profile_visibility`. The address is `CASE WHEN contact_visibility = 'public' THEN app.organization_contact(id) END`, so the definer is not even called for a non-consenting organization, and the definer re-checks `discoverable` and `public` itself. Tags and regions come from tables whose policy is owner-or-discoverable. Own organization excluded. Tests (admin-seeded): a Quiet Co address of `secret@quiet.example`, ciphertext and legal names never appear in the serialized result; exact key set asserted; direct SELECT of each withheld column and `SELECT *` as another org fail 42501; the definer returns null for non-public and for public-but-unlisted. Mutation check: replacing the `discoverable`/`can_supply` filter with `true` failed 2 tests (RLS still held back the unlisted org, which is the second layer).

## Findings that need a decision (a migration, which I did not add)

1. **Profile fields cannot be edited by the app.** The app role has table-level UPDATE and INSERT on `organizations`, but there is no UPDATE policy, so an update affects 0 rows without error. A test pins this (admin-verified unchanged). `summary`, `website`, `contact_email`, `contact_visibility`, `discoverable` are therefore read-only on the profile page, and the page says so. Only capability tags and regions are editable.
2. **When that policy is added, `verification_status` must be removed from the app role's UPDATE grant in the same migration.** Today's grant includes it (and `legal_profile_visibility`, `legal_name`...). A plain "admin may update own org" policy would let an organization mark itself `issuer_verified`, which the directory would then display as company verified. The suggested shape is a SECURITY DEFINER `app.update_company_profile(...)` gated on `app.is_org_admin()` writing only the profile columns.
3. **Tag and region writes are not admin-gated in the database.** 0015 gated agents only; a member can INSERT directly (a test demonstrates this). The admin check is enforced in `setListing` (membership row) and in the action (Clerk role), which is application-level. A policy `AND app.is_org_admin()` on the write policies would close it.
4. Private legal/KYB fields have no reader (0008 anticipated a definer). The profile page says they are not readable and that `legal_profile_visibility` therefore gates nothing yet. Credential status, certification evidence and authorised contacts have no schema; the page says "not recorded".

## Invitation

The Invite control writes `request_invitations` through the existing `invite()`. The action first requires the invitee to appear in the caller's own `supplierDirectory` result, since `invite()` accepts any org id. The success message says it is an application record, not the on-chain invitation, and the side panel states ADR-022's point (Arc registry refuses uninvited suppliers and does not read this list). The control offers only the caller's own draft/open requests (tested).

## Tests

Before: apps/web 259 / 35 files, packages/db 187 / 8, root `pnpm test` 8/8.
After: apps/web **264 / 36** (+5), packages/db **202 / 9** (+15), root `pnpm test` 8 successful of 8.
`npx tsc --noEmit` in apps/web: clean (after `pnpm build` in packages/db, since web imports its dist). `npx biome check --write packages/db`: clean (it reformatted 2 files on first run). No biome claim for apps/web.

Commands: `npx vitest run` in apps/web and packages/db, `pnpm test`, `npx tsc --noEmit`, `npx biome check --write .` (packages/db), `pnpm build` (packages/db). Column grants verified via `information_schema.column_privileges` using a node pg script: app role SELECT on 13 columns without contact_email, legal_name, jurisdiction, encrypted_company_number; INSERT/UPDATE on all 17; `pg_policies` shows only two SELECT policies on organizations.

## Unsure / not done

- I did not see either page rendered: every `/app/*` route needs a Clerk session. Types, nav test and mobile test pass; layout is unverified visually. I used `btn sm`, `panel`, `kv`, `note`, `ledger` classes copied from the agents page.
- The directory search form is a GET form with plain text inputs, not a tag picker.
- `contact_email` for an org set `public` is shown as plain text in the directory, to any signed-in organization, by that org's own choice.
- Profile "Role" row reads can_buy/can_supply, which are also unwritable by the app.
