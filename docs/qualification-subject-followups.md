# Follow-ups from the organisation-as-qualification-subject work

Written 2026-11-18, when the work merged into `supplier-participation` as `38dfb08`.
Plan: `docs/superpowers/plans/2026-11-18-organisation-as-qualification-subject.md`.
Specs: `docs/superpowers/specs/2026-11-17-qualification-to-bid-design.md` and the 2026-11-18
"Correction" in `2026-11-14-supplier-participation-design.md`.

Each item below was found during that work, judged against it, and deliberately left. Nothing here
is unsafe today; the first two are the ones a user would notice.

## 1. A brand-new organisation is told we have a fault

**What happens.** A supplier whose organisation was created seconds ago has no `memberships` row
yet — the Clerk webhook writes it (`0009_membership_projection.sql:93`). `app.org_live_wallet_kind`
then raises `42501` because `app.active_org()` is NULL, `bidderWallet.ts` maps that to `"unknown"`,
and the surface says the bidder link "could not be checked … ours to fix". The truth is "reload in
a second".

**Why it is not urgent.** This is caught by the bidder check *before* the challenge is read and
before any proof is spent, in both routes. Nothing is lost; the sentence is just wrong, and the log
says failed lookup rather than missing projection row.

**The fix.** Distinguish the no-membership `42501` from a genuine lookup failure in
`apps/web/lib/v2/bidderWallet.ts` and route it to `MEMBERSHIP_NOT_READY`, which already exists and
says exactly the right thing. That constant is now near-unreachable, which is the tell.

**Do this first.** It needs its own red run: that file was deliberately fenced off during the last
fix round, so the change should not ride along with anything else.

## 2. The signed-in qualify surface has never been seen in a browser

`/qualify?tender=3` was checked signed out (200, gate sentence, company-seat and "cannot be moved"
copy present). The linked-`eoa` warning and the taken-seat block need a real Clerk cookie, so they
are test-covered only. One human minute.

## 3. `migrate.sh --reset` can cost a developer their own workspace

`packages/db/scripts/migrate.sh:23` runs `DROP ROLE IF EXISTS sealedrfq_app`, and a Postgres role is
**cluster-wide**. That role holds grants in every database in the cluster — 43 in `sealedrfq` at the
time of writing. So `--reset` on `sealedrfq_test` drops the test schema and then dies on the role
drop under `set -euo pipefail`: no migrations applied, no proof, an empty test database. In a
cluster where the drop succeeds, the role is recreated with a new OID and the developer's own
workspace loses its grants.

A guard is a few lines: refuse the role drop when another database depends on it, and say so.

## 4. `chain_tenders.rfq_id` accepts `NaN`

`0018_chain_tenders.sql:28` is `CHECK (rfq_id >= 0 AND rfq_id = trunc(rfq_id))`. Postgres `numeric`
has `NaN`, and `'NaN'::numeric >= 0` and `trunc('NaN') = 'NaN'` are **both true**. So `NaN` is an
acceptable `rfq_id` in the column whose own comment calls it "what the evidence page trusts".

`0035`/`0036` close the same hole for `tender_id` with an explicit `<= 2^256 - 1` ceiling. The same
ceiling fixes this, in a new migration.

## 5. `biome` is in no test script

`pnpm test` in `apps/web` and `apps/agent` runs builds, `tsc --noEmit` and vitest, but not `biome`.
Lint regressions are therefore not caught by any suite.

**The backlog is small, measured 2026-11-18:** `npx biome check .` reports **15 errors over 159
files**, of which only four are lint rules — `noUnusedTemplateLiteral` (1),
`noNonNullAssertion` (1) and `useTemplate` (2); the rest are formatting. Note also that
`biome.json` ignores `web/**`, so the largest body of code is outside its reach entirely. Clearing
fifteen and wiring `biome check` into the package `test` scripts is an afternoon, not a project —
and until it is done, a file can be committed unformatted with every suite green, which is how
`packages/db/test/counterparty.test.ts:97` has been failing unnoticed.

## 6. A departed member's wallet link cannot be revoked

`wallet_links_live_address` (`0011_wallet_links.sql:38`) is a **global** unique index on a live
address, so exactly one user may hold a live link for any address — including the company Safe. The
application grants `UPDATE (revoked_at)` only under the owner's own-row policy, so when the person
who linked the Safe leaves, nobody can revoke it and that address can never be re-linked.

Not a lockout: the seat binds to whichever address qualifies, so the company links a different Safe
and carries on. But it is a real operational edge, and it only bites because an unlinked bidder is
now refused rather than warned — which is the right trade for the reason in item 7.

## 7. Why an unlinked bidder is refused rather than warned

Recorded so nobody softens it without knowing the cost. `claimedBy[tenderId][nullifier]` is set to
whatever address qualifies, the nullifier is now the same for every attempt a company makes on that
tender, and `ConcordiumQualifier.revoke` deletes the qualification while **leaving `claimedBy`
set**. So a checksum-valid typo in the bidder address permanently burns that company's only seat on
that tender, and not even an operator holding `QUALIFIER_ROLE` can free it. A warning can be clicked
through; the loss cannot be undone.

## 8. Smaller items

- **`QualificationBindingError.refusal` defaults to `"rejected"`.** All nine construction sites tag
  it, but a future site that forgets is propagated verbatim rather than refused for forgetting.
  Making the tag required is the stricter design.
- **`binding_refused` answers 503 for two caller-bug states** (`bad-digest`, `bad-tender`), both
  unreachable from the verify route, so a propagated sentence shares a status class with a real
  outage.
- **`listMemberWallets` is caller-scoped for non-admins** and its SQL has no organisation filter —
  it relies entirely on RLS. Its docstring now warns about this and points at
  `app.org_live_wallet_kind`, because building an organisation-wide guard on it is how this work
  shipped its one merge blocker. The trap is documented, not removed.
- **The verify route's `typeof tenderId === "number"`** cannot carry a Solidity `uint256`: an id
  above 2^53 is mangled by `JSON.parse` before any code runs. Left deliberately — `rfqCount`
  increments from 1, and the database accessor refuses a rounded value loudly rather than binding
  the wrong tender. `chain_tenders.tender_id` is `bigint` for the same on-chain `uint256`, which is
  narrower than the value it holds.
- **Concordium testnet issuer 0 is not the company issuer.** The deployed policy names issuer `0`
  ("Concordium testnet IP", described as checking nothing). Issuer `4`, "Global FinReg Testnet", is
  the only testnet issuer whose own metadata claims *company* identities. So moving the nullifier's
  subject to a verified registration number later is a **policy** change as well as a subject
  change. Attribute availability is unresolved and unresolvable without a wallet — see
  `docs/concordium-credential-attributes.md`.
- **The agent's `TokenGuard` is one bearer token** covering both `/qualifications` and the award
  endpoints, and `NEXT_PUBLIC_AGENT_URL` publishes the address. Production now refuses
  `subjectKind: "credential"` unless `QUALIFICATION_ALLOW_CREDENTIAL_SUBJECT` is set, which closes
  the unused namespace at the HTTP boundary — but the boundary is a single shared secret, which is
  an architectural question rather than a bug.

## 9. `getPlatformFeeBps` is now dead exported code (2026-11-18)

Task 5's fix round moved the platform-fee read inside `readBidTender`'s own try, so a failed read
yields `TENDER_UNREADABLE_SAY` instead of a silent `0` — because this task made that figure part of
the terms a bidder accepts and part of `bid_bindings.terms_hash`, where a wrong number is a wrong
agreement rather than a wrong label.

The fix brief told the implementer to leave `getPlatformFeeBps` itself alone, on the stated grounds
that other callers depended on its shape. **That premise was false** — `readBidTender` was its only
caller. The function is therefore dead exported code in `apps/web/lib/rfq.ts:171-183`, and it still
carries the error-swallowing default that made the finding.

Delete it rather than repair it. Repairing a function nobody calls preserves the swallow for the
next caller to find.

## 10. `signUsdcPermit` does not pin the signing account (2026-11-18)

Task 5's round 2 pinned `account: address` on all four `writeContractAsync` calls in
`CommitBid.tsx`, because wagmi otherwise submits from the connector's active account at submit time
and a mid-flight account switch sends a commitment under the wrong `msg.sender` — an unrevealable
bid and a forfeited deposit.

`signUsdcPermit` has the same shape and was left alone: it passes no `account` to `signTypedData`,
so the permit can be signed by whichever account is active when the wallet prompts.

**This one fails safe.** USDC verifies the signature against the `owner` inside the typed data, so a
signature from the wrong account makes the permit invalid and the transaction reverts with nothing
taken. The bid is not placed and no deposit moves.

What is wrong is what the bidder is told: a revert here reads as an ordinary failure, with nothing
saying their wallet signed from a different account than the one bidding. Pin the account, and give
the mismatch its own sentence. The file is shared with the publish surface, so the change belongs in
its own commit rather than inside a bid round.

## 11. The reveal surface never shows the reveal deadline (2026-11-18)

Found by the Task 6 implementer, in its own work, and left out of scope deliberately.

`RevealBid` gates on `phase === "Reveal"`, which is correct: the registry will not accept a reveal in
any other phase. But a correct gate is not an answer to the question the bidder actually has, which
is *how long have I got*. The phase tells them they may reveal now; it says nothing about when the
chance disappears, and when it does disappear the deposit goes with it.

`readBidTender` in `apps/web/lib/v2/bidTender.ts` does not currently return `revealDeadline`, so the
server fact is not even reaching the page. `getRFQ` carries it (`revealDeadline`, `uint64`), as does
`pack_versions.deadline_at` for the bidding deadline, and the commit surface already renders a
deadline, so there is precedent for the shape.

Not fixed here because it needs a field added to `readBidTender`'s return and a line on the surface,
and both belong to a task that owns those files rather than to a reveal task that was reviewed
without them. A bidder who loses a deposit to a deadline they were never shown is the kind of
failure this project treats as the application's fault, not theirs, so this should not sit for long.

## 12. `deriveSecret`'s separate-signer arrangement is vestigial (2026-11-18)

`lib/v2/bidSecret.ts` implements and documents at length an arrangement where a Safe stays the bidder
while an **ordinary wallet the committing person controls** signs the salt message — a deterministic
ECDSA signature standing in for the Safe's own, which is assembled from its owners' and is not the
same twice. The header is the clearest writing in the file.

**The application never does this.** `CommitBid.tsx:361-365` calls `secretPlanFor(kind)` and, when
`plan.signer === "separate" && source === "signature"`, refuses outright with `SAFE_CANNOT_SIGN_SAY`;
`deriveSecret` is only ever called with `signer: address` equal to `bidder: address`. So a Safe's
record is always `saltSource: "random"`, `derivedBy: null`, and the spec amendment of 2026-11-18
— "a Safe gets the file alone" — is what the code actually does. `secretPlanFor` is live, because it
produces that refusal. `deriveSecret`'s separate-signer branch is reachable only from its own unit
tests.

This is not dead weight; it is a **misleading** survivor, and it has already cost something. The
Task 6 implementer wrote the reveal surface's prose and an unreachable `deriverKind` branch against
this arrangement, because the file that documents it reads as current design. A reviewer caught it.
The next implementer to read `bidSecret.ts` will be misled the same way.

Three options, in the order I would take them: delete the separate-signer branch and its tests and
cut the header down to why a Safe's secret is random; or keep it and add one sentence at the top
saying it is not reached and which amendment superseded it; or make it live, which means letting a
Safe bidder nominate a signing wallet at commit time and is a feature, not a cleanup.

Not done here because `bidSecret.ts` belongs to a task that was reviewed and closed, and because the
decision between those three is a design call rather than a repair. It needs its own commit either
way.

## 13. What the branch review parked, with its rulings (2026-11-19)

The whole-branch review of `placing-a-bid` and its two re-reviews raised 26 findings beyond the ones
fixed. Each was adjudicated and parked; these are the ones worth carrying, with the reason they were
parked rather than fixed, so nobody rediscovers them as new.

**Worth doing, in roughly this order:**

1. **The delivery window is whole days against a 5-minute contract floor.** `readDeliverySeconds`
   rounds to whole days while `RFQRegistry` accepts a window as small as 5 minutes, so a sub-day window
   makes bidding impossible with no sentence explaining why. Latent today only because `PublishToArc`
   hardcodes 86 400 — the first buyer who publishes a shorter window finds it.
2. **`bid_bindings.commit_tx` is length-checked only, and `0038`'s INSERT policy has no participation
   term** (both documented in the migration). **A binding is a self-claim.** Nothing on this branch is
   wrong because of it, but the opening view in a later sub-project must pair each row against the
   on-chain bid rather than trusting it.
3. **An off-app commitment cannot be revealed here.** The reveal surface is gated on workspace
   participation, so a bid committed outside the application has no path to reveal through it.
4. **`saveBid` swallows a storage failure**, so `savedLocally` can be true with nothing stored. The
   download gate is the real guarantee, which is why this is survivable.
5. **`replace()` in the mutation harness exits without calling `restore()`**, so a mutation with two
   writes can leave the first applied. See the README section added with this entry; the process rule
   compensates, the mechanism is unchanged.

**Correct as they stand, recorded so the asymmetry is not read as an oversight:**

6. **`REFUSE_SEAT_COLLEAGUE` is unreachable, and Review Focus #5 therefore fails as written.**
   `bidderFactsFrom` never yields `"colleague"` — and cannot, because answering "a colleague holds the
   seat" means answering about *other* addresses, which is exactly the enumeration `bidderFactsAction`
   was designed to refuse. The Review Focus item was written before that tension existed. The live
   refusal is a different sentence and still not a chain revert, which is what the item cared about.
7. **`describeTxError` keeps one call site**, `send()`'s outer catch, where everything reaching it is
   either pre-hash or the revert throw. Three of its branches assert non-submission, which is why it
   must never be reused on a panel holding a hash.
8. **`discardSeal` refuses once a hash exists**, so after a reverted commit the price cannot be changed
   without reloading. **Relaxing this guard would be the more dangerous edit:** `writeContractAsync` can
   reject over an already-submitted transaction, so a failed stage is not reliably "nothing on chain",
   and this is the one guard protecting a live commitment's secret.
9. **`"Nothing was committed."` is also the headline a failed *open* bid sees**, where the rest of that
   mode says "placed". Not false — sealed vocabulary on an open screen. One more branch on `sealed` in
   the same place if anyone is passing.
10. **`RECHECK_SENDS_NOTHING_SAY` overclaims on the no-pack path** ("writes down which document version
    you priced"). A tender cannot be published without a pack, so the path is near-unreachable.
11. Smaller: `SEAL_MISMATCH_SAY` names three causes where `sealMatches` compares seven;
    `COMMIT_STEPS`' `save-the-bid` is a state the component cannot produce, yet a test walks it;
    `lib/permit.ts` takes the permit deadline from the device clock (pre-existing, and `_permit`
    swallows failure so the revert is honest).

**The gap none of these is:** nothing on that branch has ever touched a chain, and nothing in `apps/web`
has touched a database. Every component decision is an extracted pure function or a drift lock over
source text, because there is no jsdom. **That is the branch's main risk and no amount of review
substitutes for it** — the single most valuable manual pass is to seal a bid, block the download, and
confirm the commit button stays disabled with its reason shown; then kill connectivity between the
wallet returning a hash and the receipt arriving, and read what the panel says.
