# Audit and verification surface: report

## Built
- `apps/web/app/app/[org]/audit/page.tsx`: index of the organisation's own requests (card-layout table, every td labelled), a form to open the public memo check, deployment evidence, and a "which audit is this?" panel.
- `.../audit/[request]/page.tsx`: request and lineage (RFI -> RFQ parent/child), documents with stored sha256, an explicit "No anchored decision is recorded" panel, deployment evidence.
- `.../audit/check/route.ts`: validates an RFQ number and 303-redirects to the public `/audit/<n>`.
- `.../audit/_parts.tsx`, `apps/web/lib/v2/auditEvidence.ts` (links, real evidence), `auditRecords.ts` (tenant-scoped reads via `withTenant`, no `organizations` read), `apps/web/test/auditEvidence.test.ts`.

## Own view vs public check
The public `/audit/[id]` is untouched and not reimplemented. This surface never re-hashes a memo. It says on the page that it is the organisation's own record, member-only, and proves nothing to outsiders, and links to the public check and `/evidence`.

## Important limitation (not invented around)
The schema has no link from a request to an on-chain RFQ number, no request version history, and no org-to-qualification link. So: tenders show "no RFQ linked" (a statement about the workspace, not the chain); "versions" is shown as lineage only, with a note that no edit history exists; the real evidence is shown as deployment-level, explicitly not attributed to the organisation or request. A migration would be needed to attribute (out of bounds).

## Real evidence and network labels
Arc txs (qualification 0x9e92...c390, RFQ 1 create, requireConcordium gate, committee period 272) are labelled "Arc testnet (5042002)" and built from the arcTest explorer, not `chain.ts`'s build-target helper, so a build on another chain cannot mis-resolve them. Qualification bidder 0x5481...B9Ae, tender 1, Concordium epoch 6535 (epoch is recorded, not read live). Concordium agent 1, owner 4DBCxp3G..., card hash dc12f239..., key-binding/register/anchor txs from agentRegistration.json, labelled "Concordium testnet", linked to ccdexplorer testnet. Page notes testnet IdP 0 does not check documents.

## Tests
Before: apps/web 243 tests / 33 files; root pnpm test 8/8. After: 249 tests / 34 files; root 8/8 successful. `npx tsc --noEmit` in apps/web: no output (clean). Biome not run (it processes zero web files).

## Commands
- `npx tsc --noEmit` -> clean
- `npx vitest run` -> 34 files, 249 passed
- `pnpm test` (root) -> Tasks: 8 successful, 8 total
- Dev server check: unauthenticated /app/x/audit hits Clerk; I could not view the rendered pages (no session), so rendering and the SQL are unexercised against a live database.

## Unsure
- SQL in auditRecords.ts is untested against Postgres (type::text casts, count subqueries).
- The check form markup/style classes (`button-row`, `btn-nav`) were reused, not visually checked.
- Epoch 6535 and the qualification fields are hard-coded from the task brief and g3-evidence, not read from chain.
