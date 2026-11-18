# Placing a Bid — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A qualified supplier can commit a sealed bid and reveal it, from the tender they are a
participant on, without ever being able to lose the secret by accident.

**Architecture:** The bid surface is a sibling of `pack/` and `publish/` under the existing request
route, because `requests/[id]/page.tsx` already serves a participant as well as the owner
(`isOwner = request.org_id === orgId`, branched throughout). The commitment is computed and the
transaction signed in the browser — `apps/web/lib/bidStore.ts` survived V2 intact and already
holds the salt, commitment and file machinery. The server's only jobs are to decide eligibility,
take the proposal document into the private store, and record the receipt.

**Tech Stack:** TypeScript, Next.js (App Router — read `apps/web/AGENTS.md` first), wagmi/viem,
PostgreSQL with RLS, vitest.

**Spec:** `docs/superpowers/specs/2026-11-18-placing-a-bid-design.md`. Read it; every decision below
comes from it, and its three settled questions are not open for re-litigation.

## Global Constraints

- **Never touch the `sealedrfq` database.** It holds the user's own workspace, and a previous agent
  destroyed their membership row with a `TRUNCATE` and locked them out. `DB=sealedrfq_test` for
  everything.
- **Never run `packages/db/scripts/migrate.sh --reset`.** It drops the cluster-wide `sealedrfq_app`
  role, which holds 43 grants in the user's own database; the drop fails under `set -euo pipefail`
  *after* the schema is already gone.
- **Migrations are append-only at statement level.** The next free number is `0037`. Comment-only
  edits to an applied file are permitted (`0028` and `0034` both carry one); statement edits are not.
- **Column-level grants only.** `0002`'s blanket `GRANT ... ON ALL TABLES` is point-in-time and
  reaches nothing new.
- **Permissive RLS policies OR together.** A row is refused only when *every* policy refuses it, so
  a new permissive policy cannot narrow an existing one.
- **Never a bare `npx vitest run` in `apps/web` or `apps/agent`.** All three workspace packages ship
  only from gitignored `dist` directories, so a bare run can pass against stale compiled code. Use
  `pnpm test`, or `pnpm --filter @sealedrfq/shared build && pnpm --filter @sealedrfq/concordium build && pnpm --filter @sealedrfq/db build && npx vitest run <file>` for one file.
- **One suite at a time.** Never `vitest --root` from the repository root; concurrent suites produce
  false failures here.
- **Every refusal is its own named constant with its own distinct sentence**, and tests assert the
  literal string written out, not an imported constant — an imported constant only proves the module
  agrees with itself. Two layers sharing wording has already made two layers untestable in this
  project.
- **Do not start, restart or kill** the dev server on port 3111 or the Clerk webhook relay.
- **Never print or request a private key.** No new dependencies.

## Review Focus

Conditions the spec implies that no happy path exercises. Each has its test named in the task that
owns the code.

1. **The bidder commits, then loses the browser.** For an EOA the salt re-derives; for a Safe only
   the file remains. The reveal surface must handle both and must never present a re-derived salt it
   has not checked against the on-chain commitment. Task 6.
2. **A Safe bidder tries to commit without downloading the file.** The transaction must not be
   offered at all — this is a gate, not a warning. Task 5.
3. **The pack moved after the bid was priced.** `describeBinding` returns `stale`; the bidder must be
   able to proceed knowingly, because a stale bid is the buyer's decision at opening and not an
   automatic refusal. Task 2.
4. **An RFP tender with no proposal attached.** `requiresProposal` makes the registry revert, so the
   surface must refuse first and say which document is missing. Task 2.
5. **A second member of the same company tries to bid.** The seat is already held, and the refusal
   must name the seat rather than reporting a chain revert. Task 2.
6. **A nominated `bid` signer exists and the price exceeds their band.** Refused, naming the band —
   and refused in the application only, which the sentence must not overstate. Task 1.
7. **The buyer reads bid bindings before bidding has closed.** Must return nothing: which version a
   rival priced is a signal the buyer should not hold while they can still issue an addendum.
   Task 2a.
8. **A bidder tries to rewrite what their bid answered** after an addendum. No `UPDATE` or `DELETE`
   grant exists, so it is refused by the absence of a privilege rather than by a check. Task 2a.

---

### Task 1: The `bid` signer scope, and the opt-in rule

`organization_signers` holds **zero rows**, so a hard nomination requirement would block every
organisation. Nomination is therefore opt-in: any member may commit while no `bid` signer exists,
and once one does, only a nominated signer whose band covers the price may.

**Files:**
- Create: `packages/db/migrations/0037_bid_signer_scope.sql`
- Modify: `packages/db/src/signers.ts` (add `"bid"` to `SIGNER_SCOPES`)
- Create: `apps/web/lib/v2/bidAuthority.ts`
- Test: `packages/db/test/signers.test.ts` (extend), `apps/web/test/bidAuthority.test.ts`

**Interfaces:**
- Produces: `bidAuthority(input: { nominated: ReadonlyArray<{ minAmount: string; maxAmount: string; currency: string; address: string }>; bidder: string; priceUnits: bigint; currency: string }): { may: true } | { may: false; say: string }` — pure, no database.

- [ ] **Step 1: Write the migration**

One statement: drop and re-add `organization_signers_scope` so the array is
`ARRAY['award', 'payment', 'bid']`. A CHECK cannot be widened in place, so it is a drop and a create
in one file, which `migrate.sh` already wraps in a single transaction.

Say in the comment why `bid` joins the other two: a bid is a financial commitment, so the same
delegated-authority record governs it — and say that the record is advisory, because the chain
authorises by address and whoever operates the wallet can commit regardless.

- [ ] **Step 2: Apply it twice**

Run: `DB=sealedrfq_test bash packages/db/scripts/migrate.sh`
Expected: `apply 0037_bid_signer_scope.sql`, then `skip` on the second run.

- [ ] **Step 3: Write the failing tests for `bidAuthority`**

```ts
it("lets any member bid when the company has nominated no bid signer", () => { /* { may: true } */ });
it("refuses a bidder who is not a nominated signer once one exists", () => { /* names nomination */ });
it("refuses a nominated signer whose band does not cover the price", () => { /* names the band */ });
it("admits a nominated signer at both ends of their band", () => { /* inclusive, min and max */ });
it("refuses a band in another currency rather than comparing the numbers", () => { /* USDC vs EUR */ });
it("gives each refusal its own sentence", () => { /* all distinct, asserted as literals */ });
```

The currency test is the one that matters: `limits_json` stores amounts as decimal strings with a
`currency`, and comparing 1000 EUR against 1000 USDC as numbers would admit a bid nobody authorised.

- [ ] **Step 4: Run them and watch them fail**

Run: `cd apps/web && pnpm test -- test/bidAuthority.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 5: Implement `bidAuthority`**

Compare amounts as decimal strings scaled to integer units, never as floats — `limits_json`'s own
CHECK stores them as strings for that reason. The refusal sentences say the application refused,
not that the bid is impossible.

- [ ] **Step 6: Extend the signers suite for the new scope**

A `bid`-scoped nomination round-trips and a nonsense scope is still refused by the CHECK.

- [ ] **Step 7: Run both suites and commit**

```bash
git add packages/db apps/web/lib/v2/bidAuthority.ts apps/web/test/bidAuthority.test.ts
git commit -m "Let a company nominate who may commit a bid, without requiring it"
```

---

### Task 2: May this organisation bid, and if not, what does it say

Everything that can stop a bid, in one pure function, because this project has learned that a
decision buried in JSX cannot be tested.

**Files:**
- Create: `apps/web/lib/v2/bidEligibility.ts`
- Test: `apps/web/test/bidEligibility.test.ts`

**Interfaces:**
- Consumes: `bidAuthority` (Task 1) — its already-computed **result**, never the nomination rows, so no caller is invited to pre-filter them.

> **Amended 2026-11-18, after Task 2 was built. This block previously told the implementer to
> consume `describeBinding`, and that was wrong twice over.**
>
> `describeBinding(presented, versions)` needs the **root the bid was priced against**. At
> eligibility time no bid exists, so there is no presented root — the implementer had to synthesise
> a stand-in root from each ordinal, which turns an ordinal comparison into something that merely
> looks like a root comparison. Compare the ordinals directly instead.
>
> `describeBinding` belongs to the **buyer's opening view**, comparing the root Task 2a records
> against the published versions. That is what sub-project 1 built it for — its only mention in the
> codebase, a comment at `publishActions.ts:66`, says exactly that. It is not this task's to call.
>
> The two pack tests below also contradicted each other: "refuses an unacknowledged latest version"
> and "warns when the acknowledged version is superseded" describe the **same state** with opposite
> expectations. The coherent reading, which the implementer chose and which stands: **no
> acknowledgement at all refuses; an older version acknowledged warns.**
- Produces: `bidEligibility(input: BidContext): BidEligibility` where `BidContext` carries `isOwner`, `isParticipant`, `phase`, `bidMode`, `acknowledgedOrdinal`, `latestOrdinal`, `qualified`, `seatHolder`, `bidderWalletKind`, `requiresProposal`, `hasProposal`, `authority`; and `BidEligibility` is `{ can: true; warnings: ReadonlyArray<string> }` or `{ can: false; because: Reason; say: string }`.

- [ ] **Step 1: Write the failing tests**

One per refusal, each asserting its literal sentence, plus these which are the Review Focus cases:

```ts
it("refuses the buyer's own organisation, because a buyer cannot bid on itself", () => {});
it("refuses an organisation that is not a participant", () => {});
it("refuses once bidding has closed, naming the phase rather than the clock", () => {});
it("refuses when the seat is held by a colleague's wallet, naming the seat and not a chain error", () => {});
it("refuses an RFP with no proposal attached, naming the document", () => {});
it("refuses an unacknowledged latest pack version", () => {});
it("WARNS rather than refuses when the acknowledged version is superseded", () => {
  // Review Focus 3: a stale bid is the buyer's decision at opening, not ours to refuse.
});
it("WARNS that a Safe's secret cannot be regenerated, and does not refuse", () => {});
it("requires no salt machinery at all in open bid mode", () => {});
it("gives every refusal and every warning its own distinct sentence", () => {});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && pnpm test -- test/bidEligibility.test.ts`

- [ ] **Step 3: Implement it**

Order the checks so the earliest, cheapest and most explanatory refusal wins: owner, participant,
phase, then the gates a supplier can act on. A refusal the supplier can fix should never be hidden
behind one they cannot.

- [ ] **Step 4: Run and commit**

```bash
git commit -m "Decide in one function whether a company may bid, and what to say when it may not"
```

---

### Task 2a: What the bid answers — the manifest root and the accepted terms

**Inserted during self-review, because two things the spec requires had no task and no home.**

Sub-project 1's spec says *"the bid carries the `manifest_root` it was priced against"* and that the
buyer can distinguish **current / stale / unknown** at opening. `describeBinding` was built for
exactly that — and it has **no caller anywhere**, only a mention in a comment at
`publishActions.ts:66`. Nothing records what a bid was priced against, so the function has nothing
to compare. Likewise `generateTerms` builds the terms and nothing accepts them, though the spec
says accepting them is a condition of bidding.

Both are facts a bid carries off chain, so they share one table and one migration.

**Files:**
- Create: `packages/db/migrations/0038_bid_binding.sql`
- Create: `packages/db/src/bidBinding.ts`
- Modify: `packages/db/src/index.ts` (export it)
- Test: `packages/db/test/bidBinding.test.ts`

**Interfaces:**
- Produces: `recordBidBinding(userId, orgId, input: { requestId: string; manifestRoot: Hex; termsHash: Hex; commitTx: string }): Promise<void>` and `bindingsForOpening(userId, orgId, requestId): Promise<ReadonlyArray<{ orgId: string; manifestRoot: Hex; termsHash: Hex; committedAt: string }>>`.

- [ ] **Step 1: Write the migration**

`bid_bindings`: `request_id`, `org_id`, `manifest_root text` (CHECK `^0x[0-9a-f]{64}$`),
`terms_hash text` (same shape), `commit_tx text`, `committed_at timestamptz NOT NULL DEFAULT now()`,
`PRIMARY KEY (request_id, org_id)`. Enable RLS. Grant `SELECT, INSERT` on the named columns only —
no `UPDATE`, no `DELETE`: what a bid answered is a fact, and a bidder who could rewrite it after
seeing an addendum could claim to have priced a version they never saw.

**The bidder's own policy is simple; the buyer's read is not, and must not be a policy.** A policy
of `org_id = app.active_org()` lets the bidding company read its own row. The buyer needs every
row, but **only once bidding has closed** — before then, knowing which version a rival priced is a
signal the buyer should not have while they can still issue an addendum. A time-conditioned RLS
policy joining `pack_versions.deadline_at` would be the obvious move and is exactly the shape that
has produced visibility defects here.

So the buyer's read is a **`SECURITY DEFINER` scalar-returning function** instead:
`app.bid_bindings_at_opening(p_request uuid)`, pinned with
`SET search_path = pg_catalog, pg_temp`, every reference `public.*`, which confirms the caller owns
the request (`app.owns_request`) **and** that the latest `pack_versions.deadline_at` has passed,
and otherwise returns no rows. One auditable place for the time condition, the same shape as
`app.org_live_wallet_kind`. `GRANT EXECUTE` explicitly.

- [ ] **Step 2: Apply it twice**

Expected: `apply 0038_bid_binding.sql`, then `skip`.

- [ ] **Step 3: Write the failing tests**

Follow `packages/db/test/tenancy.test.ts`, **including its discipline that the test asserts no
fixture is discoverable**, so a tenancy test cannot pass vacuously.

```ts
it("lets a bidding company read its own binding and not another bidder's", () => {});
it("refuses the buyer every binding while the bid deadline is in the future", () => {
  // The signal the time condition exists to withhold.
});
it("gives the buyer every binding once the deadline has passed", () => {});
it("refuses a manifest root that is not 32 lowercase hex bytes", () => {});
it("has no UPDATE or DELETE grant, so what a bid answered cannot be rewritten", () => {
  // Read from information_schema, as the catalog tripwires in this suite already do.
});
```

- [ ] **Step 4: Run them and watch them fail**

Run: `cd packages/db && DB=sealedrfq_test npx vitest run test/bidBinding.test.ts`

- [ ] **Step 5: Implement the module**

Model it on `packages/db/src/participation.ts` for shape and on `orgWallet.ts` for calling a definer
function. One named sentence per refusal.

- [ ] **Step 6: Mutation evidence**

Drop the deadline condition from the definer function and show the buyer's early-read test go red.
Confirm the mutation landed by reading `pg_get_functiondef()` back out of the catalogue — the
strongest landing check available, and the one this project settled on for SQL.

- [ ] **Step 7: Commit**

```bash
git commit -m "Record what a bid answered, and show the buyer only once bidding has closed"
```

---

### Task 3: Take the proposal document, and hash it the way the chain will

**Files:**
- Create: `apps/web/app/app/[org]/requests/[id]/bid/actions.ts`
- Test: `apps/web/test/bidProposal.test.ts`

**Interfaces:**
- Consumes: `putDocument` from `@sealedrfq/db/documents`, `sessionTenant` from `lib/v2/tenant`.
- Produces: `attachProposalAction(formData: FormData): Promise<{ ok: true; proposalHash: Hex } | { ok: false; say: string }>`.

- [ ] **Step 1: Write the failing tests**

```ts
it("returns the sha256 of the uploaded bytes, which is what the commitment binds", () => {});
it("refuses a signed-out caller before reading the file", () => {});
it("refuses a caller with no active organisation", () => {});
it("refuses an empty file rather than hashing zero bytes", () => {});
it("refuses a file above the configured size limit, naming the limit", () => {});
it("stores through putDocument and never writes the bytes anywhere else", () => {});
```

Follow `apps/web/test/packForm.test.ts` for the server-action harness and
`vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }))` for the session, as
`packAmendmentActions.test.ts:30` does.

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Implement the action**

The document goes into the **private** `documents` store, which is encrypted and membership-gated —
not the content-addressed pack store, which exists for files meant to be read. The spec's reason
travels in a comment: the proposal is sealed until sub-project 2's named unseal, and that seal is
row-level security, which stops the buyer's session through the application and not database access.

- [ ] **Step 4: Run and commit**

---

### Task 4: The salt, the file, and which wallet derived it

**Files:**
- Modify: `apps/web/lib/bidStore.ts` (extend `SavedBid`; do not change the preimage)
- Create: `apps/web/lib/v2/bidSecret.ts`
- Test: `apps/web/test/bidSecret.test.ts`

**Interfaces:**
- Consumes: `saltMessage`, `saltFromSignature`, `randomSalt`, `computeCommitment` from `lib/bidStore.ts`.
- Produces: `secretPlanFor(kind: "eoa" | "contract"): { derive: boolean; say: string }` and `SavedBid` gains `derivedBy: \`0x${string}\` | null` and `saltSource: "signature" | "random"`.

- [ ] **Step 1: Write the failing tests**

```ts
it("derives from the bidding wallet for an EOA", () => {});
it("derives from a separate signer for a Safe, because a Safe signature is not deterministic", () => {});
it("records which address derived the secret, so the reveal surface can name it", () => {});
it("records a random secret as random, so nothing later offers to re-derive it", () => {});
it("keeps the deriving address out of anything sent to the server", () => {
  // Which PERSON inside a supplier signed is not a fact the tender needs.
});
it("still produces the same commitment the contract computes", () => { /* against computeCommitment */ });
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Implement it**

`saltMessage` is unchanged and still names the **Safe** as `bidder` — that is what the commitment
binds, and nothing in the preimage says who produced the salt. Only the signer differs. Put that
sentence in the code, because it is the whole reason this works.

- [ ] **Step 4: Run and commit**

---

### Task 5: The bid page, and the commit

**Files:**
- Create: `apps/web/app/app/[org]/requests/[id]/bid/page.tsx`
- Create: `apps/web/components/workspace/CommitBid.tsx`
- Modify: `apps/web/app/app/[org]/requests/[id]/page.tsx` (offer the link to a participant)
- Test: `apps/web/test/bidSurface.test.ts`

**Interfaces:**
- Consumes: `bidEligibility` (Task 2), `recordBidBinding` (Task 2a), `attachProposalAction` (Task 3), `secretPlanFor` (Task 4), `generateTerms` from `lib/terms.ts`, `chainTendersForRequest` from `@sealedrfq/db/chainTenders`, `acknowledgedOrdinal` from `@sealedrfq/db/packAccess`.

- [ ] **Step 1: Write the failing tests**

This suite has **no jsdom and no React Testing Library**, so these are structural tripwires over
source text in the style of `apps/web/test/publicTenderSurface.test.ts` — which says so in its own
header. Assert that the page calls `bidEligibility` and renders its sentence rather than composing
one, and that the commit button is behind the download gate:

```ts
it("renders the eligibility sentence rather than building its own", () => {});
it("does not offer the commit transaction until the reveal file has been downloaded", () => {
  // Review Focus 2. A warning is something to click past; this is a gate.
});
it("offers the link on the request page to a participant and not to the owner", () => {});
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Build the page**

Server component: resolve the tenant, load the request, the chain tender, the acknowledged ordinal
and the seat, call `bidEligibility`, and render either its refusal or the client component.

- [ ] **Step 4: Build `CommitBid.tsx`**

Model it on `components/workspace/PublishToArc.tsx`, which already does the wagmi dance —
`useWriteContract`, `waitForTransactionReceipt`, chain switching and connection. Use
`commitBidWithPermit` where the wallet supports permit so the deposit is one transaction rather than
two, and `commitBid` otherwise. In open bid mode call `placeOpenBid` and show no secret machinery at
all.

**The order is load-bearing:** accept the terms, compute the commitment, save it locally,
*require the download*, and only then offer the transaction. A commitment sent before its secret is
safely held is the one sequence that can lose a deposit.

Terms acceptance is part of this step, not a separate surface: `generateTerms` from `lib/terms.ts`
renders them, the bidder accepts, and the hash of what they accepted goes to
`recordBidBinding` with the manifest root. Accepting terms is a condition of **bidding**, not of
reading — a reader never sees this gate.

- [ ] **Step 5: Run the suite and commit**

---

### Task 6: Reveal, with the chain as the oracle

**Files:**
- Create: `apps/web/components/workspace/RevealBid.tsx`
- Modify: `apps/web/app/app/[org]/requests/[id]/bid/page.tsx` (reveal in the reveal phase)
- Test: `apps/web/test/bidReveal.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
it("re-derives the secret and checks it against the on-chain commitment before revealing", () => {
  // Review Focus 1, and the best idea in bidStore.ts: a re-derived salt is never trusted on faith.
});
it("falls back to the uploaded file when the re-derived secret does not match", () => {});
it("names the address that derived the secret, so the right colleague signs", () => {});
it("offers only the file for a bid whose secret was random", () => {});
it("refuses a file whose commitment does not match the chain, rather than sending a doomed reveal", () => {});
```

- [ ] **Step 2: Run them and watch them fail**

- [ ] **Step 3: Build it**

Read the committed `commitHash` from the registry with `readContract`. Try, in order: the local
record, a re-derivation (only when `saltSource === "signature"`), then an uploaded file. Each
candidate is checked by recomputing the commitment and comparing — never by trusting its origin.

- [ ] **Step 4: Run and commit**

---

### Task 7: The receipt

Sub-project 1 specified it and nothing issues one.

**Files:**
- Create: `apps/web/lib/v2/bidReceipt.ts`
- Modify: `apps/web/components/workspace/CommitBid.tsx` (offer it after the commit)
- Test: `apps/web/test/bidReceipt.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
it("carries the submission time, the manifest root and the commitment", () => {});
it("carries the deriving address and the salt, because it is also the reveal file", () => {});
it("says plainly that losing it may forfeit the deposit", () => {});
it("is stable for the same bid, so two downloads do not disagree", () => {});
```

- [ ] **Step 2: Run them, watch them fail, implement, commit**

The receipt and the reveal file are the same artifact. One download, not two — a bidder asked to
keep two files keeps neither.

---

## Verification

Before the branch is considered done:

- `cd packages/db && DB=sealedrfq_test npx vitest run` — green
- `cd apps/web && pnpm test` — green (runs three package builds and `tsc --noEmit`)
- `cd apps/agent && pnpm test` — green
- `cd packages/concordium && npx vitest run` — green
- `DB=sealedrfq_test bash packages/db/scripts/migrate.sh` twice — `apply` then `skip`
- One manual pass on the dev server already running on port 3111. **Do not restart it.**

**Mutation evidence is required for every rule, and this project has catalogued seven ways a
mutation can lie.** Confirm the mutation landed *before* reading any result, and say how:

1. a macOS-incompatible `sed -i` that silently applies nothing;
2. an anchor-absence check used on a **move**, where the anchor still exists elsewhere;
3. a partially-applied swap whose second anchor was no longer unique;
4. `git diff --numstat` printing nothing for an **untracked** file;
5. `--numstat` reporting your own rewrite rather than your one-line mutation;
6. an absent-anchor check matching the original text inside a **comment**;
7. an anchor that survives only as a **declaration** elsewhere in the file.

Prefer reading the mutated artifact back — grep for the mutated text present *and* the original
absent, outside comments — over trusting any diff statistic. Where a test's coverage is the claim,
run a **control**: apply the mutation, revert the *test file*, and show which test was doing the
work.
