# Publish to Arc: wiring the application to V2

The vertical slice used to run only through `scripts/v2/demonstrate-qualification-gate.mjs`. A buyer
can now publish an open workspace request as an on-chain RFQ on `QualifiedRFQRegistryV2` from the
application, with their own wallet signing, and the resulting request → RFQ link is recorded and
shown on the request page and on both audit surfaces.

This is the first chain write in `apps/web`. Before it, the app contained no `writeContract` and no
`sendTransaction` at all.

## What was built

| File | What it is |
| --- | --- |
| `apps/web/lib/v2/publishParams.ts` | Pure: workspace request + form → `RFQParams`, mirroring `RFQRegistry._validate` and `ProcurementPolicy.checkCreate`. Also the V2-only `requireConcordium` ABI fragment. |
| `apps/web/lib/v2/publishReceipt.ts` | Pure: the RFQ id, read out of the transaction receipt's `RFQCreated` log. |
| `apps/web/lib/v2/publishLinks.ts` | Pure: which explorer a recorded link may be rendered against, what its gate claims, grouping for an index. |
| `apps/web/app/app/[org]/requests/[id]/publishActions.ts` | `"use server"`: `recordPublishedRfqAction`, admin-gated, records through `recordChainTender`. |
| `apps/web/app/app/[org]/requests/[id]/publish/page.tsx` | `requireOrgAdmin`-gated page that hosts the control. |
| `apps/web/components/v2/PublishToArc.tsx` | Client: permit → create → gate → record, with every failure state spelled out. |
| `apps/web/components/v2/ChainTenderLinks.tsx` | Server: the recorded link, shown on the request page and both audit pages. |
| `apps/web/app/app/[org]/requests/[id]/page.tsx` | Shows the link; offers the publish entry point to an owning admin. |
| `apps/web/app/app/[org]/audit/page.tsx`, `audit/[request]/page.tsx`, `audit/_parts.tsx` | The "no RFQ linked" admission becomes a per-tender view wherever a link exists. |

Tests: `apps/web/test/publishParams.test.ts`, `publishReceipt.test.ts`, `publishLinks.test.ts`,
`publishAction.test.ts`.

## Where the RFQ id comes from, and why that is race-free

`rfqIdFromReceipt(receipt, registry, buyer)` in `apps/web/lib/v2/publishReceipt.ts` decodes the
`RFQCreated` log out of the receipt of the transaction the buyer just sent. It:

- requires `receipt.status === "success"`;
- considers only logs emitted by the registry that was called (address compared case-insensitively);
- considers only `RFQCreated`, decoded with `RFQRegistryAbi` — a log the ABI cannot read is skipped;
- considers only logs whose indexed `buyer` is the signer;
- throws if there are zero matches, and throws rather than choosing if there are more than one.

It is race-free because the log and the id were produced by the same execution. `rfqCount()` is not
consulted anywhere on this path. A counter read before or after the write is a different call from
the one that incremented it, so two buyers posting in the same block, a reorg, or simply another
create landing in between all yield the id of somebody else's tender — and nothing downstream could
detect it, because the audit surface presents a recorded link as fact. That is why an unreadable id
is a terminal state with no row written rather than a fallback to the counter.

The id stays a `bigint` end to end: receipt log → component state → decimal string across the server
action boundary → `BigInt()` → `recordChainTender` → `numeric` column → `BigInt(row)`. There is no
`Number` on the path, including in error messages. The crossing is a decimal string precisely
because a uint256 sent as a JSON number is rounded to a double, and `packages/db/test/chainTenders.test.ts`
demonstrates two distinct ids landing on the same value.

USDC is handled as 6-decimal integer units throughout (`parseUsdc`, `formatUnits(v, 6)`). There is
no `parseEther` anywhere in the flow; `publishParams.test.ts` asserts the factor of 10^12 between
the two readings explicitly, so an edit that reintroduced it fails.

## What happens when the transaction succeeds and the recording fails

Three distinct split states, each reported as what it is. None of them reports success.

**1. Create succeeded, the id could not be read** (`phase: "unidentified"`). The escrow has been
taken. Nothing is recorded, deliberately — the alternative is guessing an id. The buyer is shown the
transaction hash and told to open it on the explorer to see which RFQ it created, and that nothing
was recorded here. There is no retry button, because retrying the *recording* needs an id we do not
have.

**2. Create succeeded, the gate transaction did not land.** `requireConcordium` is a second
transaction by design — the contract takes that decision from the buyer, not from a deployment-wide
switch — so there is a window in which the tender is open and ungated. If the second write fails,
the link is recorded with `tenderId: null`, which is the truth, and the buyer is told the tender is
open but not gated and that any invited address can bid until it is set. The recorded row does not
claim a gate that is not set.

**3. Create (and gate) succeeded, the recording failed** (`phase: "unrecorded"`). This is the real
and permanent split: money is committed on Arc and the workspace does not know which tender it is.
The buyer sees "Published, but not recorded", the explicit statement that the escrow *has* been
taken and the tender *does* exist, the reason the write failed, the RFQ id and the transaction hash
to keep, and a **Record it now** button that retries only the recording and sends no transaction.
This follows `components/v2/ProveQualification.tsx`'s "Accepted, but not recorded", including its
honesty about what is spent and what is not.

Recovery is possible for (3) in the same session with one click, and for (1) and (3) later by hand,
because `chain_tenders` has no UPDATE or DELETE policy: a row cannot be rewritten, but a missing one
can still be inserted. There is deliberately no "record an id I typed in" field — that would make a
hand-entered number indistinguishable from a receipt-derived one on the audit page.

## Access control

- The control lives on `requests/[id]/publish`, gated by `requireOrgAdmin`, which redirects a
  member to their inbox. The page also `notFound()`s a request this organisation does not own.
- `recordPublishedRfqAction` re-checks: `sessionTenant()`, then `has({ role: "org:admin" })` — the
  same shape as `profileAction` — and then the table's own policy decides against the membership
  row. The three can disagree while a webhook is in flight and the database is the authority.
- The chain id and the registry address are **not** taken from the caller. They are this build's
  `CHAIN_ID` and `v2Contracts.QualifiedRFQRegistryV2`, so a crafted call cannot record a link
  pointing at an arbitrary address and have the audit surface render it as this organisation's
  tender. `publishAction.test.ts` asserts this against a call that supplies both.
- The request page only *hides* the entry point for a non-admin. That is a courtesy to the reader,
  not the control — the distinction `apps/web/test/tenant.test.ts` exists to keep.

## Wired from the request, not hardcoded

- **Publishable at all**: an RFI is refused (its answers bound nobody and it escrows nothing), and
  only an `open` request is published.
- **`requiresProposal`**: true for an RFP, false otherwise.
- **`category`**: the request type as a bytes32 label.
- **`metadataHash`**: `sha256` of `sealedrfq.request.v1\n<request id>\n<title>`, so the on-chain
  record commits to *which* workspace request it is and the link is checkable in one direction.
- **`invitees` / `inviteOnly`**: `invite_only` on the request decides whether an empty on-chain
  invite list is allowed. It is refused unless the buyer explicitly confirms a public tender,
  because the workspace invites *organisations* and the contract invites *addresses* and nothing
  joins those lists — an invited organisation's wallet is its own tenant data and RLS rightly will
  not show it to the buyer. So the addresses are pasted (reusing `lib/invitees.ts`).
- **`requiresQualification`** (the V1 flag): set only when the buyer asked for a verified-suppliers
  tender **and** the registry reports a non-zero V1 `qualifier()`. Asking for it without one reverts
  the creation with `QualifierNotSet`, and V2 does not set that hook, so on this deployment the flag
  is left off and the V2 `requireConcordium` gate is the operative one. Read live, not assumed.
- **Policy floors**: `minBuyerStakeBps` and `minDepositBps` are read from `ProcurementPolicy`, not
  hardcoded. The deposit is a share of the budget (always ≥ the floor on the award price, since the
  price cannot exceed the budget) and never zero, which the contract refuses.
- **Deadlines** are checked against chain time (`getBlock().timestamp`) plus the time the form has
  been open. The device's clock is a stopwatch, never a source.

## Tested without a chain

`publishParams.test.ts` (26), `publishReceipt.test.ts` (9), `publishLinks.test.ts` (9),
`publishAction.test.ts` (11) — 55 tests, no chain, no database, no Clerk. The pattern is
`packages/concordium/src/verifyAgent.ts`'s: the policy floors, the V1 qualifier's address and chain
time are arguments, and the receipt is a plain object whose logs the test encodes with the same ABI
the parser decodes with.

What they cover:

- USDC read as six decimals; a seventh decimal refused rather than truncated; the 10^12 gap against
  `parseEther` asserted.
- An RFI, a draft, a closed and a converted request refused.
- Escrow = budget + policy-floor stake; deposit never zero; a policy stake floor the registry would
  reject refused up front.
- Both gates, each only where it works, including the zero address treated as no qualifier.
- Invitee parsing, de-duplication, lowercasing, the 50 cap, non-addresses quoted back, and the
  refusal to silently publish an invite-only request as public.
- Deadlines against chain time, out-of-order timetables, window floors.
- The id taken from the log; exactness past `Number.MAX_SAFE_INTEGER` using the same colliding pair
  as the `chain_tenders` test; a same-event log from another contract ignored; another buyer's
  creation ignored; undecodable logs skipped; registry casing; reverted receipt, absent event and
  two matching events all refused rather than guessed.
- The action: no-session and non-admin refused with no write; registry and chain id not taken from
  the caller; uint256 exactness; `tenderId: null` for an ungated tender; malformed ids and hashes
  refused before the database; a `ChainTenderError` passed on and anything else not described;
  revalidation of the request page and both audit paths.

## Not verified until a real transaction is sent

**No transaction was sent on Arc testnet.** Nothing in this work touched a chain, and no key was
read, printed or used. That leaves the following unverified by execution:

- That `createRFQWithPermit` is accepted by the live registry with these exact parameters, including
  whether Arc USDC's ERC-2612 domain accepts the permit this app signs (`lib/permit.ts` claims it is
  verified on both Arc networks, but not from this call site).
- That the live `RFQCreated` log decodes as the encoded fixture does. The fixture is built from the
  same ABI, so the encoding is consistent by construction, but a registry deployed from a different
  ABI revision would not be caught.
- That `requireConcordium` succeeds from the buyer's wallet immediately after creation.
- The end-to-end split-state behaviour under a real failure (an actually reverted gate transaction,
  an actually failed recording).
- The gas/fee experience: USDC is the gas token on Arc, so the permit value is the escrow and the
  fee is separate; whether a wallet presents that comprehensibly is untested.

**I could not view the page.** Every `/app/*` route needs a Clerk session and this session has none.
Probing `http://127.0.0.1:3111/app/acme/requests/<id>/publish` returns `307` (the middleware's
redirect to sign-in), which shows the route exists but does **not** prove the page body compiled —
middleware runs first. The client/server boundary was checked by reading the import graph
(`PublishToArc` imports only wagmi, viem, `@sealedrfq/shared`, pure `lib/` modules and the
`"use server"` action; nothing from `@sealedrfq/db`, `@clerk/nextjs/server` or `next/cache`) and by
`tsc`. It was **not** checked by a bundler: `next build` was not run, because the dev server on 3111
shares `.next` and was to be left running.

## Commands and output

Baseline, before any change:

```
$ cd apps/web && npx tsc --noEmit          # (no output)
$ cd apps/web && npx vitest run
 Test Files  39 passed (39)
      Tests  285 passed (285)

$ pnpm test                                 # repo root
 Tasks:    8 successful, 8 total

$ cd packages/db && npx vitest run
 Test Files  12 passed (12)
      Tests  262 passed (262)
```

After:

```
$ cd apps/web && npx tsc --noEmit          # (no output)
$ cd apps/web && npx vitest run
 Test Files  44 passed (44)
      Tests  359 passed (359)

$ pnpm test                                 # repo root
 Tasks:    8 successful, 8 total

$ cd packages/db && npx vitest run
 Test Files  12 passed (12)
      Tests  262 passed (262)
```

`apps/web`: 285 → 359 tests, 39 → 44 files. `packages/db` and the root suite are unchanged, as
expected: nothing under `packages/db` was touched.

No biome claim is made for the web app:

```
$ npx biome check apps/web
Checked 0 files in 348µs. No fixes applied.
  × No files were processed in the specified paths.
```

## What I am unsure about

1. **The rubric hash.** No request in this workspace has a published scoring rubric, so
   `rubricHash` is `sha256("sealedrfq.rubric.absent.v1\n<request id>")`. The award path only requires
   the same value back, so this weakens nothing mechanically, and the page says in words that it is
   not a published rubric. It is still a placeholder in a field the contract's own comment describes
   as "sha256 of the published scoring rubric", and I would rather it came from a rubric document
   attached to the request. That is a schema change and out of scope here.
2. **`region` is `"global"`.** Nothing in the request or organisation profile is read for it. A
   buyer who cares about region cannot express it from this form.
3. **A single milestone at 100%, retention 0, transit 0, sealed bidding.** All reasonable defaults
   for a first publish, none of them editable here. The V1 RFQ form that once set these was removed
   from the app (`e22c49e`), so this form is deliberately narrower than the contract.
4. **Republishing.** The constraints allow a request to publish again to a *different* registry, and
   `ChainTenderLinks` shows every link rather than picking one. There is only one V2 registry on this
   deployment, so a second publish to the same registry is refused by the unique constraint and
   surfaces as "this request or RFQ is already recorded on that registry" — which reads as a
   recording failure when it is really a duplicate publish. The escrow for that second tender *has*
   been taken at that point. The publish page warns before the fact when a link already exists, but
   nothing prevents it.
5. **`tenderId` semantics.** I record `tenderId = rfqId` for a gated tender, because
   `QualifiedRFQRegistryV2` scopes a qualification to the RFQ id (`qualifierV2.requireQualified(bidder, rfqId)`)
   and the existing evidence (`QUALIFICATION.tenderId = 1`, `RFQ_ONE.id = 1`) agrees. The column's
   doc comment calls it "the Concordium qualification period", which is a different word for the same
   number on this deployment. `describeGate` refuses to explain away a row where the two differ,
   rather than assuming they cannot.
6. **Gate ordering.** Create, then gate, then record. The window between the first two transactions
   leaves the tender briefly open and ungated — a bidder could commit in it. That is the contract's
   design (the buyer owns the decision, so it cannot be set inside `createRFQ`), not a choice made
   here, and the UI says so; but on a busy chain it is a real exposure that only a contract change
   closes.
7. **`useAccount().chainId` vs the wallet's actual chain.** The form offers a "Switch to…" button
   when they disagree, and every call pins `chainId: CHAIN_ID`. I have not tested a wallet that
   reports one chain and signs on another.
