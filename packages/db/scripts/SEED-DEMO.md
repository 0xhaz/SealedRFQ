# Demo seed

`seed-demo.mjs` fills the development workspace and Arc testnet with a tender in every phase.

**Untracked and disposable.** This is a fixture, not part of the product. Delete the three
`seed-demo*` files and `seed-demo-state.json` whenever you like.

## Why it touches the chain at all

`requests.status` is `draft/open/closed/converted/cancelled` and nothing else. The phases a buyer
actually talks about — Bidding, Reveal, Award, Awarded, NoAward, Cancelled — are derived from
`block.timestamp` in `RFQBase._phase`. **No row in Postgres can produce them.**

And `apps/web/lib/v2/arcEvidence.ts` resolves the V2 contracts as `BY_CHAIN[CHAIN_ID] ?? null`
with only `5042002` registered, so the local anvil chain — the one whose clock you *can* warp —
cannot drive the V2 bidding surfaces at all. Real testnet transactions are the only route.

## Why it goes through the application's own functions

Every row is written by the function the product uses: `createRequest`, `publishPack`,
`issueAddendum`, `invite`, `acknowledgePack`, `askClarification`, `recordChainTender`,
`updateCompanyProfile`. Nothing is INSERTed directly.

A hand-written INSERT would have to reproduce the pack manifest hash, the ordinal bookkeeping and
the row-level-security predicates — and a fixture that reproduces those is a fixture that can
disagree with them. Twice during this seed the database refused something and was right to; that
only happens if you use the real door.

## Running it

Set `DOCUMENT_DIR` to where the dev server reads blobs, or pack documents will be written
somewhere the app cannot find them.

```bash
cd packages/db
export DOCUMENT_DIR=$PWD/../../apps/web/data/documents

STAGE=db      node scripts/seed-demo.mjs   # requests, packs, addenda, clarifications, invitations
STAGE=wallets node scripts/seed-demo.mjs   # link the supplier wallets (see the caveat below)
STAGE=extend  node scripts/seed-demo.mjs   # push any lapsed closing date forward, before creating
STAGE=create  node scripts/seed-demo.mjs   # create every tender on chain, record the links
STAGE=commit  node scripts/seed-demo.mjs   # place the sealed bids
STAGE=reveal  node scripts/seed-demo.mjs   # reveal the bids whose tenders reached Reveal
STAGE=award   node scripts/seed-demo.mjs   # attest an AWARD_RECOMMENDATION, then award
STAGE=deliver node scripts/seed-demo.mjs   # deliver and accept every milestone, then withdraw
STAGE=settle  node scripts/seed-demo.mjs   # closeNoAward, then settle every deposit
STAGE=status  node scripts/seed-demo.mjs   # what the chain and the database currently say

./scripts/seed-demo-wait.sh                # waits on chain time, then reveals, awards and reports
node scripts/seed-demo-verify.mjs          # read the seed back through the app's own read paths

# A fresh tender with nothing committed, so you can seal your own bid and then reveal it:
MINUTES=40 STAGE=selfbid node scripts/seed-demo.mjs
```

## The identity gate, and what a script cannot do

`qualified` is a tender with `concordium: true`, which makes `STAGE=create` call
`requireConcordium(rfqId)` as the buyer after creating it. A separate call on purpose: the gate is
the BUYER's decision, not the operator's, and one deployment-wide switch would force it onto
tenders that neither need it nor can have it. The stage reads `qualifierV2` back before arming and
refuses if the registry has none, because the gate fails closed — a tender demanding a check that
cannot be performed takes no bids at all, which is the right behaviour and a terrible accident.

**Nothing is seeded into it, and that is the gate working rather than an omission.** A
qualification needs a zero-knowledge presentation from a real Concordium wallet:
`recordQualification` verifies a quorum-signed finalization certificate on chain rather than
taking the qualifier's word, so no script can produce one. The seeded suppliers therefore cannot
bid here, and `commitBid` from one of them reverts with `NotQualified(address,uint256)` — selector
`0xd3eb2333`, confirmed against rfq 12 on Arc.

To demonstrate the ACCEPTING side a person has to prove with a Concordium testnet wallet at
`/qualify?tender=<rfqId>`. A qualification stands for `validitySeconds`, 24 hours on this
deployment, so it has to be done on the day it is shown.

Check `isFresh()` on `ConcordiumEpochRegistry` before relying on any of this. It is fail-closed and
its committee must be re-registered every reward period; a stale one refuses every certificate, so
the gate would refuse everything for a reason that has nothing to do with the bidder.

## Past the award, which is where the interesting part starts

`award` does more than it looks like: `RFQRegistry.award` calls `adapter.startEngagement` in the
same transaction, which funds the first milestone's ERC-8183 job and opens it. So every awarded
tender has always had a live engagement — and the seed stopped there, leaving `/delivery` rendering
a real page about a contract on which nothing had happened. The one thing a procurement demo most
needs to show, that the money reaches the supplier when the work lands, was the one thing no stage
performed.

`STAGE=deliver` carries it the rest of the way. For each tender marked `deliver: true` it reads the
engagement and the job, does the single next thing those two allow, and repeats:

- a **funded** job is one the supplier delivers against — `submit(jobId, deliverable)`
- a **submitted** one is the buyer's to accept — `acceptMilestone(rfqId, reason)`, which releases
  that milestone's share
- anything else ends that tender's turn

Two different keys sign those, and that is the point rather than an inconvenience: `submit` refuses
anyone but the job's provider, and `acceptMilestone` refuses anyone but the buyer. Because each
pass re-reads the chain rather than counting, the stage is resumable — interrupt it after milestone
two and the next run sees "milestone three, funded" and carries on.

Then it withdraws. **The adapter pays by credit, not by transfer**: `_release` books an amount the
payee claims with `withdraw()`. A seed that stopped at `Completed` would leave a contract claiming
it had paid and a wallet balance disagreeing.

The `lifecycle` tender exists for this. `awarded` is a single 100% milestone with no retention, so
its engagement opens and closes in one acceptance and never shows a payment schedule at all;
`lifecycle` is `milestoneBps: [3000, 3000, 4000]` with `retentionBps: 500`. **Those are fixed at
`createRFQ` and nowhere else** — `award` hands them straight to `startEngagement` — so a tender
meant to show more than one milestone has to have said so before a single bid was placed. There is
no later call that adds one.

What it does not do: reject a milestone, dispute one, or let one lapse. All three are real and the
adapter implements them; they are just not what a demo of the successful path should leave behind.

## Seeding a database that is not the local container

```bash
cd packages/db
STATE_FILE=seed-demo-state.prod.json STAGE=db node scripts/seed-remote.mjs
```

`seed-remote.mjs` reads `APP_DATABASE_URL`, `DATABASE_CA_CERT`, `DOCUMENT_ENCRYPTION_KEY` and
`BLOB_STORE` from `.env.seed` at the repository root (override with `ENV_FILE`), then imports the
seed. It is a separate entry point rather than a flag because `@sealedrfq/db` builds its pool at
module scope and ESM hoists imports: a loader inside `seed-demo.mjs` would set the variables after
the pool had already been built against localhost, seeding the wrong database while printing the
right host. The file is parsed, never sourced, for the reason `migrate.sh` gives at length.

**`STATE_FILE` is not optional here.** The state file records `requestId`s — primary keys in one
particular database — and every stage skips work it finds recorded. Point the seed at a second
database while reading the first one's state and `STAGE=db` reports every tender as already made,
creates nothing, and leaves the later stages building on rows that do not exist. The output looks
like success.

**`DOCUMENT_ENCRYPTION_KEY` must match the deployment's.** Seed with a different key and the pack
documents exist, hash correctly, and cannot be decrypted by the running application — a failure
nobody meets until somebody downloads one.

**Memberships are written here, which they are not locally.** `requireOrg` resolves the workspace
from the session's organisation and row-level security keys every procurement table to a membership
row. Clerk delivers webhook events but does not backfill them, so a membership created before the
endpoint existed is never sent, and a freshly migrated database has none. `STAGE=db` calls
`upsertMembership` — the same `app.sync_membership` the webhook calls — or the seeded tenders would
be invisible to the only person who should see them.

`STAGE=selfbid` is a stage and not a fixed entry in `TENDERS` because it is the one tender whose
window has to start when a **person** sits down. The original fixed `selfbid` entry proved the
point: its window was set during `STAGE=db`, `STAGE=extend` judged the time left sufficient, and it
had lapsed into Reveal before a browser was ever opened. A tender on chain keeps the date it
committed to, so there is no repairing that one — only minting another. Run this stage each time
you want to exercise the seal-and-reveal path.

`KEYS=reveal,award` limits a stage to those tenders. That matters: the short-window tenders have
minutes to live, so create and commit those first and leave the three-day ones for afterwards.

Every stage is idempotent — it reads what already exists and leaves it alone. State carries in
`seed-demo-state.json`.

## The timing, and the trap in it

`RFQRegistry._validate` constrains only the **order** of the three deadlines and that the first is
in the future. There is no minimum window, and `PRIVATE_POLICY.minTenderDays` is `null`, so
`publishPack` accepts a closing date minutes away. That is what lets a whole lifecycle run in about
twenty-five minutes instead of a week.

The trap: publishing the pack and creating the tender are separate stages, so a slow database stage
can spend the entire window before the chain ever sees the tender. `STAGE=extend` is the recovery,
and it uses the product's own instrument — a material addendum carrying a later deadline.

It only works **before** `STAGE=create`. `issueAddendum` refuses a deadline move once the tender is
on chain (`ON_CHAIN_DEADLINE_FIXED`), because a tender keeps the date it committed to. Run
`extend` immediately before `create`, never after.

## What it cheats at, stated plainly

**`STAGE=wallets` links a wallet without a signature.** The real flow issues a challenge, the
wallet signs it, and `linkWallet` spends the challenge against the recovered address. Here the
challenge is issued and spent in the same breath, so nothing proves the user holds those keys.
A script cannot produce a browser signature. Revoke these links before trusting anything about
wallet custody.

**The seeded bids have a derived salt.** `saltFor(rfqId, who)` is a hash of the tender and the
bidder, so a later stage can recompute it and reveal. A real bid must never work this way — the
salt is what makes a sealed bid sealed, and the application derives it in the browser and keeps it
there. The consequence is that these bids cannot be revealed from the UI: the browser has no local
record of them. Seal your own bid on the `selfbid` tender to exercise that path.

**No `bid_bindings` rows.** A binding records the pack root and terms hash a bid was priced
against, and the terms hash comes from `apps/web/lib/terms.ts`, which this package cannot import.
`bindingsForOpening` has no page consumer yet, so nothing visible depends on it. A bid you place
through the application records its own binding properly.

## The phase is derived; the status is stored

These are two different things and they disagree on purpose. `phase()` is computed from
`block.timestamp`, so a tender past its award deadline **reports NoAward while its stored `status`
is still Open**. `settleDeposit` checks the status, not the phase, so until somebody calls
`closeNoAward` no deposit can move and the escrow sits with the registry.

`closeNoAward` is permissionless once the tender is expired or unawardable — which is what
`STAGE=settle` does before settling anything. Without it, every `settleDeposit` reverts with
`WrongPhase` and the seeded deposits all read as `Held`, which looks like the money went nowhere.

Settling makes all three outcomes in `BidDeposit`'s docstring visible: `Refunded` to a revealed
loser, `Forfeited` to the buyer where a bidder never revealed, and `RolledOver` for the winner
(done at award, not here).

## Gates that are not bugs

- The invite-only tenders return **404 on `/tender/<id>`**. That route is the public notice; a
  private tender has none. The public ones (`reveal`, `noaward`, `sounding`) return 200.
- `registerInterest` is **self**-registration and migration 0029 opens it only on a public tender.
  On an invite-only one the buyer's `invite` already made the supplier a participant, so the
  refusal is correct — which is why the seed treats registering and acknowledging as two acts.
- Only the `material` tier mints a pack version. A `clarification` restates what the pack already
  says and so invalidates nobody's acknowledgement; a `fundamental` change would have drawn a
  different field of bidders and is therefore a new tender.
- A disclosed clarification **cannot be deleted** —
  `app.refuse_disclosed_clarification_delete()`. Once an answer has gone to the bidders, removing
  it would rewrite what they were told. Re-running `STAGE=db` before the guard existed left
  duplicate questions on one tender for exactly this reason; they are cosmetic and permanent.

## Money

Six-decimal USDC throughout; on Arc it is both the gas token and the settlement asset, so
`parseEther` would be out by a factor of 10^12. Budget 0.50 USDC a tender, 5% buyer stake, 0.05
USDC deposit a bid. Seven tenders and ten bids cost the buyer about 3.75 USDC of the 8.37 it held.

The live policy (read 2026-11-26) requires `minBuyerStakeBps` 500, `minDepositBps` 500 and
`minRevealedBids` **2** — which is why any tender meant to reach Awarded has two reveals, and why
the `noaward` tender has only one.
