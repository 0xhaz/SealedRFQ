# Members & roles and Wallets & signers: report

## Corrections to the brief, found by reading
- The tables are both in `0011_wallet_links.sql`; there is no `0009`/`0010` of that name. `0015` is `0015_agent_admin_gate.sql`.
- **`0015` does not gate signers or wallet revocation.** It gates agents only. `organization_signers` had RLS on and no grant to the application role, and `wallet_links` had no UPDATE grant. "The gate already exists" was not true for these tables, so I added it and tested it.
- Nothing issued a wallet challenge (`0012` dropped `issue_challenge`; `consume_challenge` and `wallet_challenges` remain). Followup #31.

## Migration 0016 (unavoidable)
`packages/db/migrations/0016_wallet_challenge_issuer_and_signers.sql`. Needed because:
1. The issuer must be SECURITY DEFINER (`wallet_challenges` is closed to the app). `app.issue_wallet_challenge(wallet, ttl)`: pinned search_path, `public.*` names, REVOKE PUBLIC, GRANT to app; requires an acting user; ttl capped at 15 minutes in the database.
2. Signers had no grant and no author column. Added `nominated_by`, `created_at`, grants (SELECT, INSERT, UPDATE(revoked_at) only; no DELETE), split policies (read for the active org; insert and revoke need `app.is_org_admin()`; insert also requires `nominated_by = current user` and `app.wallet_nominable(link)`: live link, owner is a member), CHECKs on scope (`award|payment`) and band shape, a one-way-revocation trigger on signers and wallet_links, `UPDATE(revoked_at)` on wallet_links, and an admin-read policy so an admin can see members' links to nominate them.
3. It was committed by the concurrent task inside `e3990b8` (broad staging); I did not edit it afterwards. It was applied to the local DB by hand and recorded in `schema_migrations`.

## What the wallet link verifies, and does not
Flow: `requestLinkChallengeAction` issues a server nonce (10 min, single use) and builds the message server-side; the wallet signs it; `linkWalletAction` rebuilds the same message from the session, calls `verifyWalletSignature` (EOA by recovery, Safe by EIP-1271, unchanged), then `linkWallet` spends the nonce and inserts.
Verified: the signer controls the address now (for a contract, that its `isValidSignature` said yes on the target chain at that moment); the nonce was issued by this server, unspent, unexpired and for this address; the signed text names address, chain, user and organisation, so a signature for another person or org does not verify.
An RPC outage throws in `verifyWalletSignature`; `verifyAndLink` returns `unreachable`, the page says nothing was checked and nothing linked. Signature is checked before the nonce is spent so a wrong signature does not burn it.
Not verified: the organisation binding lives in the signed text, not a database column (`wallet_challenges` has none; `consume_challenge` returns only wallet and expiry). `account_type` is caller-asserted (0013). A contract's owners can change after linking and nothing re-checks. A Safe whose signature is not yet approved on chain will be refused. EVM only; no Concordium linking. Challenges are never swept (pre-existing). "Verified" on the page is a date, not a live check.
Only admins reach these pages, so only an admin can link a wallet from the UI; a plain member has no link surface yet, so nominees are in practice admins' wallets plus any member links made elsewhere.

## What a value-band nomination enforces, and where
Enforced in Postgres: only an admin of the active org can write (RLS, tested with a non-admin through the accessor and by a raw INSERT); the nominator is the caller; the wallet is live and its owner a member; scope and band are well-formed (min <= max, decimal strings, USDC); revocation is one-way; no DELETE.
Enforced by the application read `signersFor`: not revoked, not expired, link live, owner still a member (by the membership projection, which can lag), amount within band.
**Not enforced anywhere:** no contract consults it (contracts untouched), and nothing calls `signersFor` yet. It is a record of who the org says may sign. The page says so. Overlapping bands are allowed on purpose (either may sign). Removing a member in Clerk does not revoke the nomination; it is ignored by `signersFor` once the projection catches up.

## Members
Clerk's `<OrganizationProfile routing="hash" />` mounted, plus a panel of active signers and who nominated them (names from Clerk, falling back to id). No role column, no copy of the member list.

## Which wallet acted on each on-chain event
Not built. No table holds on-chain events by sender and a log scan takes minutes (followup #33). The page says so and links each address to the explorer. Nothing attributes events.

## Tests
| suite | before | after |
|---|---|---|
| apps/web | 259 / 35 files | 279 / 38 (15 mine: walletLink, signerForm; the rest is the other task's trustTiers) |
| packages/db | 187 / 8 as briefed; 202 / 9 measured at start (other task's tests) | 226 / 10 (24 new in signers.test.ts) |
| packages/shared | 71 + 1 skip | 71 + 1 skip |
| root pnpm test | 8/8 | 8/8 |
`apps/web` `npx tsc --noEmit`: clean. `npx biome check packages/db`: 22 files, no fixes. Biome was not run on apps/web (it processes none).
I changed two assertions in `packages/db/test/identity.test.ts` that pinned the pre-0016 schema (signers with `{}` limits and `payments`; "application has no access to signers"); the second became "cannot DELETE a signer".
Not viewed: every `/app/*` page needs a Clerk session, so I did not load either page. Server actions, Clerk component rendering and the wagmi connect/sign flow are type-checked and the logic unit-tested, not exercised in a browser.

## Unsure
- `OrganizationProfile` with hash routing inside the shell layout, and its styling, unseen.
- Safe signing through an injected wallet (async approval) is untested.
- `verifyAndLink` casts the viem client (`as never`) because the chain-specific client type differs from `PublicClient`.
- `wallet_nominable` returns a boolean about any link id for any caller; ids are random uuids.
