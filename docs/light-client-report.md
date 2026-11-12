# Concordium light client, finished to a production bar

Phase 2's *"Concordium light client: finalization committee, epoch transitions, aggregate
verification"*. The checkbox was stale in both directions: more was built than it implied, and the
parts that were missing were not the parts the item named.

## What was already complete, and is not touched here

Your reading was right. Aggregate verification and committee encoding are done.

- **Committee encoding** (`packages/concordium/src/committee.ts`). Sorted by baker id, keys
  decompressed to EIP-2537's 256-byte form, 288 bytes per member. Pinned against
  `contracts/test/fixtures/concordium-qc.json` — a committee the deployed contract has already
  accepted on-chain — rather than against a second copy of the same assumptions. Duplicate bakers,
  an empty committee and a wrong-length key all fail loudly.
- **Aggregate verification** (`contracts/src/concordium/BLS.sol`,
  `ConcordiumEpochRegistry.verifyCertificate`). One pairing product against a negated G2 generator,
  signers aggregated by G2 addition, quorum measured in stake rather than headcount. Verified
  against a real mainnet certificate: 72 members, 51 signers, 68.2% of stake. Subgroup checks are
  left to the precompiles and `RegistryEdges.t.sol` confirms they actually happen.
- **Fail-closed staleness.** `periodsBehind`, `isFresh`, `requireFresh`, and certificate age bounded
  in *both* directions with one epoch of future tolerance. Already tested.
- **Multi-updater registration.** One key cannot assert a committee alone; disagreeing proposals
  register nothing; the stake is part of the proposal so agreeing on members alone is not agreement.
- **Automation.** `scripts/concordium/update-committee.mjs` on a six-hour cron with a before/after
  `--check`, idempotent, refusing to overwrite a period that already holds a different committee.

None of this was rebuilt.

## What was genuinely missing

### 1. The off-chain quorum gate disagreed with the contract, and was one basis point from firing

`finality.ts` decided quorum on a basis-point proxy:

```js
const signedStakeBps = Number((signedStake * 10_000n) / committee.totalStake);
if (signedStakeBps <= 6_667) throw new Error(...);
```

The contract's rule is `signedStake * 3 >= totalStake * 2`. The floor to basis points makes these
two disagree, one-sidedly: the client was *stricter* than the chain it was reporting on, and
strictest exactly at the threshold.

Measured against the live testnet committee:

```
testnet totalStake 26995242058176729 > MAX_SAFE_INTEGER True
two thirds exactly 17996828038784486
bps of 2/3         6666
```

Two thirds of the live testnet committee's stake reads **6666 bps**. The gate refused everything at
or below 6667. So a genuine quorum certificate anywhere in the band between two thirds and roughly
6667 bps was discarded by the client and never reached the chain — and the client would have looked
broken on precisely the certificates that were fine. Today's live run carries **6668 bps**, one
basis point above the old cutoff.

The decision is now `meetsStakeQuorum(signed, total)`, which is the contract's own comparison in
bigint. Basis points are still reported, because saying *how much* signed is useful; they no longer
decide anything.

### 2. Nothing pinned a total stake past `Number.MAX_SAFE_INTEGER`

The committed fixture is mainnet, whose total is 8.8e15 — comfortably inside a double. Testnet's is
2.7e16, which is not, and `Number()` loses exactly one microCCD of it:

```
testnet totalStake 26995242058176729
through a double   26995242058176728   delta -1
```

Every existing test would have passed with `Number` put back into the encoder's sum or the quorum
comparison. Two tests now pin it past the boundary: one through `encodeCommittee`, checking both the
summed total and the stake words in the bytes the contract hashes, and one through
`meetsStakeQuorum` on two committee totals that collapse to the same double and for which the
correct answer differs.

### 3. `--check` read the gap instead of the gate, so it could call a shut gate current

The health signal was `periodsBehind() === 0n`. The gate the contract actually applies is
`committees[currentPeriod].present`, which `isFresh()` exposes. These are not the same predicate,
and the gap can read zero while the gate is shut: register a period *ahead* of the clock while the
clock's own period is missing and `periodsBehind` returns 0, because it only measures
`currentPeriod > latestPeriod`.

CI would then have gone green while every qualification was refused — a stale committee reported as
a valid one, which is the worst defect available in this area, sitting in the monitoring layer
rather than the contract. `contracts/test/EpochTransitions.t.sol::test_registeringAheadDoesNotOpenTheGateEarly`
pins the state. `--check` now exits on `isFresh()`. **No redeploy needed**: `isFresh()` is already on
the live contract and was simply not being asked.

### 4. The automation treated a reward period boundary as a failure, in both directions

The script compared the proof's period against the registry's and died if they differed, with a
message about clocks disagreeing. That conflates four different situations:

| | What it is | What to do |
|---|---|---|
| Concordium has not entered the period Arc's clock is in | every boundary, lasts minutes | wait |
| Concordium has entered the next period, Arc's clock has not | every boundary, the other side | wait |
| Concordium is in the period and nobody registered it | the updater is down | act |
| Concordium's epoch is far from Arc's derived one | `epochDurationMs` is wrong | investigate |

The first two need nobody and happened every day. Exiting non-zero on them trains everyone to
ignore a red job at every boundary, which costs more than it buys.

`packages/concordium/src/epochTransition.ts` now holds that decision as a pure function over both
chains' views, with six outcomes — `current`, `registrable`, `awaiting-concordium`,
`awaiting-clock`, `clock-disagreement`, `unreachable` — each carrying a severity of `ok`, `wait` or
`alarm`, and a one-line summary. Because it takes both views as arguments, every case is unit-tested
offline; none of them can be arranged against a live chain on demand.

**The live run found a flaw in my first version of this.** On Arc testnet, Concordium's last
finalized epoch reads *ahead* of the registry's derived epoch in steady state (6567 against 6566).
My first classifier called any Concordium-ahead period boundary a clock disagreement, which would
have raised an alarm for an hour out of every twenty-four, every day. The lead is now measured in
epochs with a one-epoch grace: within it, a boundary is `awaiting-clock` and a wait; beyond it, it is
a `clock-disagreement` and an alarm, because `epochDurationMs` is immutable in the registry and no
amount of waiting fixes a wrong one.

`readFinalizedEpoch` returns `{reachable: false, reason}` rather than throwing. "We could not ask"
stays a third answer, and which of `wait` or `alarm` an outage costs turns entirely on whether the
gate is open — an unreachable node with the gate open costs nothing; the same outage with the gate
shut means qualification is refused and cannot be fixed without a node. Both verified live.

### 5. A dry run demanded a signing key

`--dry-run` sends nothing but required `ADMIN_PK`, so the one mode safe to run anywhere was the one
mode that needed the secret. It no longer does.

### 6. The contract named the wrong period when a cross-boundary committee was missing

`verifyCertificate` consults two different periods, and they are the same number only most of the
time: `requireFresh()` asks about the period the *clock* is in, and the committee lookup asks about
the period the *certificate* is in. For the epochs either side of a boundary they differ.

The logic was already right — that is the important finding below. The diagnostic was not. With the
clock's period registered and the certificate's missing, the old revert was
`StaleRegistry(currentPeriod, latestPeriod)`, and both of those numbers describe the period that *is*
present — `requireFresh` would have reverted first otherwise. Confirmed against the deployed source
before changing anything:

```
[FAIL] Error != expected error: StaleRegistry(838, 838)
```

An operator reading that saw a complaint about a registered period and no mention of the missing one.
A fail-closed system that cannot explain itself is indistinguishable from a broken one, which is the
repo's own stated reason for making `periodsBehind` public. There is now a distinct
`NoCommitteeForEpoch(certificateEpoch, certificatePeriod)`.

## Transition cases now covered

`contracts/test/EpochTransitions.t.sol`, 11 tests. The real mainnet certificate is reused under a
shorter reward period, because the quorum signature commits to the block hash, round and epoch and
to nothing about period length: epoch 5865 is the **last** epoch of period 837 when a period is 7
epochs, and the **first** epoch of period 1173 when a period is 5. One real signature therefore
reaches both sides of a boundary.

A certificate from the previous period, verified while the clock is in the next (RPE 7):

- verifies across the boundary with both committees held — the committee-changed-mid-flight case
- still verifies at the far edge of the age bound, two epochs and a boundary away
- the boundary does not extend the age bound
- names the certificate's own period when that committee is missing
- the certificate's own committee does **not** open a stale gate — the fail-closed property under a
  rollover
- the wrong period's members are refused on the hash, before any pairing

A certificate from the period the clock has not reached (RPE 5):

- verifies within the one epoch of permitted skew, boundary or not
- refused when the clock's period is unregistered, even though the certificate's is held
- refused at two epochs of skew

A registry that falls behind and catches up (RPE 7):

- backfilling an older period does not move `latestPeriod` backwards or make the registry read fresh
- registering ahead of the clock does not open the gate early, and `periodsBehind` reads 0 while it
  is shut — the state behind finding 3

`packages/concordium/test/epochTransition.test.ts`, 21 tests: the quorum boundary and the
double-collapse pair, both directions of a period boundary with and without grace, a clock
disagreement, an unreachable node with the gate open and shut, and a direct assertion that no
unreachable-node path ever returns `current`.

**All six cross-boundary contract cases passed against the deployed logic before I changed
anything.** The contract handles transitions correctly today; what was missing was the tests proving
it, one misleading revert reason, and the automation around it. Worth saying plainly, since the
original item implies the verification was incomplete and it was not.

### Not covered

- **An era change.** `eraGenesis` is immutable and a protocol update means a new deployment, which
  is the honest representation. There is no test for the deployment procedure because there is no
  code for it.
- **A committee whose membership changes but whose stake does not**, verified against a real
  signature. The placeholder committees in the transition tests carry no valid signature, so the
  wrong-period-members case is caught on the hash rather than on the pairing. Catching it on the
  pairing would need a second real certificate from an adjacent period, which I do not have.
- **The `GlobalContext` update path** from the design doc, item 4. Still unimplemented, unchanged by
  this work.
- **`confirmationsRequired` on the live deployment.** I did not read it from chain; the tests cover
  1 and 2.

## Redeploy

**A redeploy is needed for finding 6 to take effect, and I do not recommend doing it for that
alone.** The decision is yours.

The deployed `ConcordiumEpochRegistry` at `0xf5c335a603193ca5CBb93b6362510d022F264EA6` already
refuses correctly in every transition case tested. The change is the revert *reason*, not the
decision. Nothing a bidder or buyer can do differs; only what an operator reads when it fails.

Findings 1–5 are off-chain and are live now with no redeploy.

What adopting the contract change would cost:

1. Deploy a new `ConcordiumEpochRegistry` with the same constructor arguments.
2. Grant `UPDATER_ROLE` and register the current period's committee, else the gate is shut on
   arrival.
3. `ConcordiumQualifier.finality` is `immutable`, so a new qualifier too, plus its `QUALIFIER_ROLE`
   grant.
4. `QualifiedRFQRegistryV2.setQualifierV2` — one admin transaction. The top-level registry does
   **not** need redeploying.
5. **The real cost, which is not gas:** `ConcordiumQualifier`'s qualification records and per-tender
   nullifier claims do not migrate. Every currently-qualified bidder would have to re-qualify, and
   the one-principal-one-bid history for open tenders resets. Gas is a few cents on Arc testnet; this
   is the part that matters.

My suggestion is to carry the change and deploy it with the next functional one.

## Test counts, before and after

Before:

```
$ cd packages/concordium && npx vitest run
 Test Files  9 passed | 2 skipped (11)
      Tests  85 passed | 16 skipped (101)

$ cd contracts && forge test
Ran 24 test suites: 177 tests passed, 0 failed, 0 skipped (177 total tests)
```

After:

```
$ cd packages/concordium && npx vitest run
 Test Files  10 passed | 2 skipped (12)
      Tests  107 passed | 17 skipped (124)

$ cd contracts && forge test
Ran 27 test suites in 2.00s (6.80s CPU time): 188 tests passed, 0 failed, 0 skipped (188 total tests)

$ pnpm test
 Tasks:    8 successful, 8 total
```

The live suite, which the baseline counts as skipped, run against real testnet:

```
$ CCD_LIVE=1 npx vitest run finality
 ✓ test/finality.live.test.ts (5 tests) 2527ms
      Tests  5 passed (5)
```

Formatting:

```
$ npx biome check --write packages/concordium scripts/concordium/update-committee.mjs
Checked 30 files in 44ms. Fixed 1 file.

$ arc-forge fmt --check src/concordium/ConcordiumEpochRegistry.sol test/EpochTransitions.t.sol
CLEAN
```

### The live runs

```
$ node scripts/concordium/update-committee.mjs --check
registry        0xf5c335a603193ca5CBb93b6362510d022F264EA6
updater         (none: reporting only)
arc epoch/period  6566 / 273
ccd epoch         6567
latest registered 273, periods behind 0
gate              open

[ok] current: the registry holds period 273 and Concordium's last finalized block is in period 273
EXIT=0
```

An unreachable node with the gate open — a wait, exit 0, and no verdict on the registry:

```
$ CCD_GRPC_HOST=no-such-node.invalid node scripts/concordium/update-committee.mjs --check
ccd epoch         unreachable (Name resolution failed for target dns:no-such-node.invalid:20000)
gate              open

[wait] unreachable: Concordium could not be reached (Name resolution failed for target
dns:no-such-node.invalid:20000); the registry already holds period 273, so nothing is being refused
EXIT=0
```

The full update path, dry, now keyless:

```
$ node scripts/concordium/update-committee.mjs --dry-run
[ok] current: the registry holds period 273 and Concordium's last finalized block is in period 273

committee from block 0xd14e177d646290ca2275d979c8c34c34ba6135d0ef1cab927426afd22feb77e2
  epoch 6567, 6668 bps of stake signed
  membersHash 0x45bea528d4a27d9d25cd8ba4d831bc377e4c340e99e3d0b2898a981a5e993d30
  totalStake  26995242058176729

period 273 already registered with this committee; nothing to do
EXIT=0
```

`--json` emits the same state machine-readably, for a dashboard that needs the distinction rather
than a paragraph about it.

## What I am unsure about, and what I found broken but did not fix

- **`--check`'s exit code at a boundary.** It still exits 1 whenever the gate is shut, including
  during a legitimate `awaiting-concordium` or `awaiting-clock` wait. That is fail-closed and is the
  status quo, and the message now names which of the states it is — but the CI job will still go red
  for a few minutes at some reward period boundaries. Making the transient a warning means editing
  `.github/workflows/concordium-committee.yml`, which is outside my file boundary, so I left the
  exit semantics alone rather than silently changing what CI means. Your call. The `--json` output
  carries `severity` if you want the workflow to branch on it.
- **The one-epoch grace is a guess calibrated on one observation.** Concordium read one epoch ahead
  of the registry today. I do not know the normal range of that lead, or whether it is stable across
  the day. If it ever reaches two epochs in normal operation, `clock-disagreement` will fire
  spuriously. The threshold is a parameter with a documented default rather than a constant, so it
  can be widened without a code change, but it wants a few days of observation.
- **`arc-forge fmt --check` fails on 19 files on `main`, before any of my changes** —
  `ConcordiumQualifier.sol`, `BLS.sol`, `SealedBid.sol`, `SealedRFQAdapter.sol`,
  `IRFQRegistry.sol`, both scripts, and eleven test files. CI runs this check, so it is presumably
  already red. Plain `forge fmt` reformats all of them, which would have swept up another task's
  files, so I formatted only my own two and left the rest. Worth a dedicated formatting commit that
  touches nothing else.
- **`packages/concordium`'s `tsc --noEmit` reports pre-existing strictness errors in five test
  files** (`agentCard.test.ts`, `presentation.test.ts`, `committee.test.ts`,
  `finality.live.test.ts`). `src/` is clean and `pnpm build` passes, because
  `tsconfig.build.json` excludes tests. Not mine and not fixed.
- **`packages/db` was failing 8 tests mid-session** (`test/signers.test.ts`, with a leftover
  deadlock and leftover rows) from a concurrent task's in-progress work — untracked
  `chainTenders` files and a modified `packages/db/package.json`. It was passing again by the end, so
  root `pnpm test` reports 8/8, but the intermediate 7/8 was not caused by anything here.
- **The `uint128 totalStake`** in `Committee` holds 2.7e16 with enormous headroom, so this is not a
  present concern. I did not test the boundary at 2^128 because reaching it needs a committee stake
  larger than any plausible token supply, and a test for it would assert something about viem's
  encoder rather than about this contract.
