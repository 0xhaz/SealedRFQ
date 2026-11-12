# V2 lifecycle script

`contracts/script/V2Lifecycle.s.sol` and `contracts/script/v2-demo.sh` carry a tender that already
exists on `QualifiedRFQRegistryV2` through to completion. The buyer publishes the tender from the
application; this takes it from there. Nothing here creates a tender — `RFQ_ID` is an input.

`DemoLifecycle.s.sol` is the reference and the structure follows it. The differences are the ones
the V2 stack forces:

- The registry is read from `deployments/<chainId>-v2.json`, key `QualifiedRFQRegistryV2`. The
  escrow adapter, attestation log, policy and `AgenticCommerce` come from `deployments/<chainId>.json`,
  which is what that file's `reused` key records: `ProcurementPolicy`, `AttestationLog`,
  `SealedRFQAdapter` and `usdc` are shared with V1; the three Concordium contracts are not.
  `AgenticCommerce` is not listed under `reused` because V2 never calls it — it reaches ERC-8183
  only through the adapter — so the script takes it from the V1 file and checks it against
  `adapter.acp()`. All of the shared addresses are also checked against the registry's own
  immutables, so a stale deployment file is refused instead of spending escrow somewhere the
  registry is not looking.
- Two bidders by default. `BIDDERS=3` uses the third supplier key when it is present; `BIDDERS=1`
  is refused, because the live policy's `minRevealedBids` is 2 and a tender with one revealed bid
  cannot be awarded at all.
- Every figure that has to agree between commit and reveal — budget, deposit, delivery window,
  rubric hash, proposal requirement, bidding mode, milestone split — is read off the chain, because
  the buyer chose all of them in the UI.

## Running it

One command for the whole thing:

```sh
cd contracts
RFQ_ID=<id> ./script/v2-demo.sh testnet            # two bidders
RFQ_ID=<id> BIDDERS=3 ./script/v2-demo.sh testnet  # three
```

It sources `../.env.testnet`, waits on chain time between windows, prints the transaction hashes
for every stage and writes `deployments/v2-demo-<chainId>.json`. It is safe to re-run with the same
`RFQ_ID` after an interruption: it reports what is already done and carries on from there.

### Stage by stage

Each stage is one `arc-forge script` invocation. Export the environment once:

```sh
cd contracts
set -a; source ../.env.testnet; set +a
export RFQ_ID=<id>            # the tender the buyer published from the application
export BIDDERS=2              # or 3
```

Then, in this order:

| Stage | Command |
| --- | --- |
| status | `STAGE=status arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL"` |
| commit | `STAGE=commit arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| reveal | `STAGE=reveal arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| award | `STAGE=award arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| submit | `STAGE=submit arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| accept | `STAGE=accept arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| autorelease | `STAGE=autorelease arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |
| withdraw | `STAGE=withdraw arc-forge script script/V2Lifecycle.s.sol --rpc-url "$ARC_TESTNET_RPC_URL" --broadcast --slow` |

`status` sends nothing and is the one to run first. `submit` and `accept` (or `autorelease`) repeat
once per milestone; `v2-demo.sh` reads the milestone count off the tender and loops.

## What each stage requires

Every stage first loads both deployment files and refuses to continue if they disagree about the
adapter, the attestation log, the policy, or `AgenticCommerce`, or if any of those disagrees with
the registry's constructor arguments. Every stage also requires `RFQ_ID` to name a tender that
exists on the V2 registry, and `BUYER_PK` plus `BIDDERS` supplier keys counting from
`SUPPLIER_1_PK`. All deadlines are compared against `block.timestamp`, never wall clock.

**commit** — needs phase `Bidding`; none of the bidder keys may be the tender's own buyer; the
bidders must be invited if the tender is invite-only, qualified if it demands V1 qualification, and
qualified on Concordium if it demands that (below). Each bidder needs the deposit plus one USDC of
headroom, because on Arc gas is USDC too and a bidder holding exactly the deposit cannot pay for
the transaction that posts it. The tender's deposit must satisfy the policy's `minDepositBps`
against the bid this script would place, and the bid must be inside the policy award cap — both are
checked here rather than three windows later at the award. A bidder whose deposit is already held is
left alone; if all of them are, the stage says so and sends nothing, before the phase is even
checked, so a resumed run is not stopped by a window it has already passed. On an open tender the
bid is placed in the clear (permit, then `placeOpenBid`) and there is no reveal stage.

**reveal** — needs phase `Reveal` and a sealed tender. A bidder that never committed is skipped; one
that already revealed is left alone; if every committed bid is already revealed the stage says so
and sends nothing. It warns when the revealed count is still below `minRevealedBids`, because that
tender can only close with `closeNoAward`.

**award** — returns immediately if the tender is already awarded. Otherwise it needs phase `Award`;
at least `minRevealedBids` revealed bids; at least one revealed bid from a key this run holds (it
awards the cheapest of those); a winning quote inside the tender's delivery window; a price inside
the policy award cap, the deposit ratio, the concentration cap and the `agentAwardCap` that bounds
what an `AWARDER` key may commit unattended; the winner still qualified if the tender demands it;
`CCD_EVALUATOR_PK` or `EVALUATOR_PK` holding `EVALUATOR` on the attestation log; and **a free
engagement slot on the shared escrow adapter** (see below). It attests the `AWARD_RECOMMENDATION`
first, awards second, then settles each loser's deposit — skipping any deposit the chain has
already settled, so re-running cannot refund twice.

**submit** — needs an active engagement with nothing currently submitted and the milestone's
delivery deadline still open, and the engagement's supplier has to be one of the supplier keys. A
completed engagement is reported, not treated as an error.

**accept** — needs an active engagement with something submitted. If `BUYER_PK` is the tender's
buyer it accepts as the buyer. If it is not — the usual case for a tender published from the
application by a signed-in wallet — it falls back to `VERIFIER_PK`, which must hold `VERIFIER` on
both the adapter and the attestation log: it anchors a `MILESTONE_ACCEPT` memo and then accepts
against it, so the acceptance stays a recorded decision rather than an unexplained release of
escrow.

**autorelease** — needs an active engagement with something submitted and the acceptance window
closed, computed exactly as the adapter computes it (`receivedAt`, else `submittedAt + transitWindow`,
plus `acceptanceWindow`). It names the chain time the window closes when it is not.

**withdraw** — sends nothing for an account with nothing owed. When the tender's buyer is a wallet
this run does not hold, it prints what that buyer is still owed and says they must pull it
themselves; every payout in both contracts is pull-only.

## When a bidder is not qualified

`QualifiedRFQRegistryV2._screenBidder` calls `qualifierV2.requireQualified(bidder, rfqId)` on every
commit when the buyer set `requiresConcordium[rfqId]`, and `_screenWinner` asks the same question
again at the award. The script reads that flag and, when it is on, checks every bidder before
anything is broadcast — and the winner again before the award. A tender published without the gate
needs no qualification at all, which is the configuration most runs will be against.

Not qualified at all:

```
0x14dC79964da2C08b23698B3D3cc7Ca32193d9955 is not qualified for tender 1, and that tender demands a
Concordium check, so the commit would revert NotQualified. Record a qualification with
scripts/concordium/record-qualification.mjs (it needs QUALIFIER_ROLE on
0x9A676e781A523b5d0C0e43731313A708CB607508, and the committee for the current reward period must be
registered), or run this against a tender published without the gate
```

Qualified but lapsed gets its own sentence naming the expiry in chain time and the current chain
time, because "never qualified" and "qualified a week ago" are different problems. A tender that
demands the check with no qualifier set on the registry gets a third: that registry fails closed and
takes no bids at all. `v2-demo.sh` also prints a note up front when the tender is gated, naming the
qualifier contract.

## The shared adapter is the live blocker

V1 and V2 share one `SealedRFQAdapter`, and it keys engagements by RFQ id alone with no record of
which registry opened them. A V2 tender whose id a V1 tender already awarded therefore **cannot be
awarded**: `startEngagement` reverts `AlreadyStarted` from inside `award`, after the escrow has
moved in the same call.

On Arc testnet (5042002), read-only, on 2026-11-12:

- V1 `RFQRegistry` holds 6 tenders and has awarded ids 1, 2 and 6, so adapter engagements 1, 2 and
  6 are occupied.
- V2 `QualifiedRFQRegistryV2` holds 1 tender (id 1, `requiresConcordium = true`, now `NoAward` with
  no bids). **The next tender published from the application will be id 2, which collides.**

So the next app-published tender can be bid on and revealed but not awarded. Both the script and the
wrapper refuse before any money moves and say why; the fix is outside this task's file boundary
(either skip to a V2 id no V1 tender has awarded — 3, 4, 5, then 7 and up — or give V2 its own
adapter).

## What is not exercised

Nothing was sent to Arc testnet; that is the user's decision. What was done instead: a throwaway
`arc-anvil --network arc` chain, with V1 deployed and configured, `DeployV2` run against it, a local
`31337-v2.json` written, and tenders created by a scratch script standing in for the application.
Eight local tenders were run. All of it — the local deployment file, the scratch create script, the
local run state and the local broadcast artifacts — has been removed; none of it is committed.

Exercised locally, end to end, with real transactions on that chain:

- the full sequence for a sealed tender with two bidders: commit with permit, reveal, attest, award,
  settle the loser's deposit, three milestones (accept, auto-release, accept), withdraw. The money
  came out right: 600,000 back to the buyer (unspent budget plus stake), 505,000 to the winner
  (retention plus performance stake), 250,000 back to the loser;
- the same with `BIDDERS=3` and with an RFP tender (`requiresProposal`), where commit and reveal
  have to agree on a proposal hash;
- an open-mode tender, where the bid is a permit plus `placeOpenBid` and the reveal stage is skipped;
- the `VERIFIER` acceptance fallback, on a tender whose buyer was a wallet the run did not hold,
  including the note telling that buyer what they are still owed;
- re-running every stage on a finished tender, and re-running the whole wrapper on one: it walks
  through reporting work already done and sends nothing;
- resuming the wrapper on a tender that had only been committed: it picked up at reveal;
- the refusals for a non-existent `RFQ_ID`, `BIDDERS=1`, too few revealed bids to award, a gated
  tender with unqualified bidders, and deployment files that disagree about the adapter.

Not exercised, and why:

- **Anything against Arc testnet.** Compile, fmt, the 188-test suite and the local run are the whole
  of the evidence. In particular the permit path was exercised against arc-anvil's USDC precompile,
  not against the real testnet USDC, and the gas-headroom check assumes one USDC is enough on Arc.
- **The adapter id collision guard.** The condition was verified read-only on testnet, but no
  transaction or local run hit the branch: on the local chain V1 had awarded nothing, so no V2 id
  collided. The guard is a `require` over `adapter.getEngagement(id).status`, and the shell
  preflight is the same read; neither has been seen to fire.
- **A real Concordium qualification.** The failure paths were exercised; the success path was not,
  because recording a qualification needs a quorum-signed certificate for the current reward period
  and `QUALIFIER_ROLE`. So a gated tender has been proven to refuse, not to admit.
- **The concentration cap and the `agentAwardCap`.** Both pre-checks are computed the way
  `ProcurementPolicy.checkAward` computes them, but the live figures (floor and cap both 100 USDC)
  are far above anything the local runs or a 3 USDC tender reach, so neither limit was crossed.
- **Rejection, dispute, `settleExpired` and `closeNoAward`.** Out of scope: this script accepts or
  auto-releases, as `DemoLifecycle` does.

## Unsure about

- **`BIDDERS` default.** The brief asks both for two bidders by default and for the count to be
  driven by however many supplier keys are present. All three `SUPPLIER_*_PK` keys are present in
  `.env.testnet`, so those two readings conflict. The script defaults to 2 and treats `BIDDERS` as
  the override, refusing anything below 2 or above 3 and refusing a count the keys cannot supply.
  Change the default if the intent was "use every key you have".
- **Bid prices.** The buyer sets the budget in the UI, so the bids are 85%/90%/95% of it, which
  makes the cheapest bid the winner and keeps every bid inside the budget. A tender with an unusual
  deposit-to-budget ratio could still fail the policy's `minDepositBps` check; the script says so
  before bidding rather than at the award.
- **Transaction hashes.** This forge version does not print them to stdout, so `v2-demo.sh` reads
  them from `broadcast/V2Lifecycle.s.sol/<chainId>/run-latest.json` and compares the list with the
  previous stage's, so that a stage which sent nothing does not report the previous stage's
  transactions. If a future forge changes that file's shape, the hashes stop being printed — the
  stages themselves are unaffected.
- **Buyer balance on testnet.** `BUYER_ADDRESS` held 8.37 USDC when this was written. That funds one
  3 USDC tender with its 5% stake and little else.
- **`v2-demo.sh` on mainnet.** The `mainnet` case is wired like `demo.sh`'s for consistency. It has
  not been thought about beyond that, and `.env.mainnet` was not read.
