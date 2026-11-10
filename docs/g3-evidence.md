# G3 evidence: the deployed qualification gate refuses and admits

Gate G3 (docs/workplan_v2.md): "Arc V2 rejects an unqualified direct `commitBid`."
Network: Arc testnet (chain 5042002). Reproduce with `node scripts/v2/demonstrate-qualification-gate.mjs --rfq 1`
(needs `forge build` for the ABIs in `contracts/out`, and `.env.testnet`; the simulations need no key).
`--dry-run` reads state and prints the plan without sending anything.

## Contracts
| | Address |
|---|---|
| QualifiedRFQRegistryV2 | `0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c` |
| ConcordiumQualifier | `0xfF49A3A89739b390161Be11F57dd5c945647C334` |
| ConcordiumEpochRegistry | `0xf5c335a603193ca5CBb93b6362510d022F264EA6` |

Before relying on any qualification: `ConcordiumEpochRegistry.periodsBehind()` = **0** (the registry is current; it
fails closed otherwise).

## The RFQ created: id 1
`rfqCount` was 0, so the next RFQ was id 1, the tender id for which the existing real Concordium qualification of
`0x5481...B9Ae` was recorded (`isQualified(0x5481..., 1)` = true at run time; recorded earlier from a real wallet proof).

| Parameter | Value |
|---|---|
| budget | 5 USDC |
| buyer stake | 500 bps = 0.25 USDC (live `ProcurementPolicy.minBuyerStakeBps`) |
| bid deposit | 0.25 USDC (= live `minDepositBps` 500 of the budget) |
| bid / reveal / award deadlines | now + 6 h / 8 h / 10 h |
| delivery / acceptance window | 3600 s / 3600 s, one milestone of 10000 bps, retention 0 |
| bid mode, proposal, invitees | Sealed, not required, none (public) |
| buyer | `0x3a9a536533fb2e33E0a6F6254B88065F6351C88E` (BUYER_PK) |

How the requirement is set: `RFQParams.requiresQualification` is the V1 hook (needs V1's `qualifier`, not used by V2) and
was left false. V2's own switch is a separate buyer-only call, `requireConcordium(rfqId)`, which sets
`requiresConcordium[rfqId]`. `_screenBidder`, reached by both commit entry points, checks it. Read back: `requiresConcordium(1)` = true.
Note the RFQ is briefly ungated between the createRFQ and requireConcordium transactions (two blocks); nobody bid in that window.

## Transactions (all status success)
| Step | Tx | Block |
|---|---|---|
| USDC approve 5.25 to registry | `0x74f09dceabdb4ea0262a9f37b243bb1035f330cfd786807d310f4bebcaae1be1` | 71756342 |
| createRFQ -> id 1 | `0x65299ea3f93c7d400bd3049f8e1505189a5aea1b27e22dadccffee5f793e0149` | 71756344 |
| requireConcordium(1) | `0xfc134ee01ba43c8e3912432de4397b256323a1288c8a6282a4090540519f03a0` | 71756346 |

Cost: 5.25 USDC escrowed from the buyer (recoverable: the RFQ can be cancelled or run its course) plus gas.
No `commitBid` was sent; both are simulations. The optional synthetic-qualification send was not done.

## The pair (same call, same contract, same RFQ, same moment)
Both are `eth_call` of `commitBid(1, <hash>)` with different `from`. No key is needed for either, which is the point:
the contract decides from `msg.sender` alone.

**1. Unqualified supplier** `0x4592DC5fdE2c2D7BDb5570F343c30aC5baA1dF99` (SUPPLIER_2; `isQualified` = false):
```
outcome: REVERT
error:   NotQualified(bidder=0x4592DC5fdE2c2D7BDb5570F343c30aC5baA1dF99, tenderId=1)
raw:     0xd3eb2333000000000000000000000000 4592dc5f...1df99 0000...0001   (selector of NotQualified(address,uint256))
```

**2. Genuinely qualified wallet** `0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae` (real Concordium proof, user's MetaMask):

2a. As-is, no setup:
```
outcome: REVERT
error:   Error("ERC20: transfer amount exceeds allowance")
```
This is a setup problem, not a gate result: the wallet has never approved USDC to the registry (allowance 0).
It is informative only in order: `_commit` calls `_screenBidder` before `_takeDeposit`, so reaching the deposit pull means
the qualification check had already passed. It is not a clean success, and I do not count it as one.

2b. With the missing allowance supplied in the simulation only:
```
outcome: SUCCESS   ("commitBid would succeed")
```
The allowance is an `eth_call` state override at USDC storage slot 10 (the standard `allowance[owner][spender]` layout;
the script found slot 10 by trying slots 0-19). Nothing is written to chain; the wallet's allowance is still 0.

## What this proves
- On the deployed contract, a direct `commitBid` from an address with no qualification for tender 1 is refused with the
  typed error `NotQualified`, and the same call from an address with a recorded qualification passes the gate.
- The difference between the two is the Concordium-derived qualification record, which for the second address came
  from a real wallet zero-knowledge proof (not a fixture). Gate G3 holds on the deployment, not only in Foundry.

## What this does not prove
- No bid was actually committed by the qualified address; success is a simulation with an overlaid allowance. A
  real commit needs the owner to approve USDC and sign, and we hold no key for that wallet.
- It says nothing about identity beyond what was proven earlier: that qualification exists on-chain for that address.
  This run does not re-verify the Concordium proof or the finality certificate.
- Only one unqualified address was tried, and only `commitBid` (not `commitBidWithPermit`, though both reach the same
  `_commit` and `_screenBidder`, per the code and the Foundry tests).
- Qualifications expire (24 h validity); `isQualified` was true at run time, so rerunning later may show
  `QualificationExpired` instead, which is the gate working, not a bug.

## Tests
Root `pnpm test`, 8/8 tasks, before and after: shared 71 (+1 skip), concordium 85 (+16 skip), agent 88, db 113, web 233.
Unchanged (this change adds a script and a package manifest only).

## Unsure about
- The allowance slot override relies on the node honouring `stateOverride` and on USDC using a standard mapping layout;
  it did, but this is an inference from one success at slot 10, not documentation.
- `contracts/out` is gitignored, so the script depends on a local `forge build`.
- `pnpm-lock.yaml` changed only to register `scripts/v2` (viem).
