# SealedRFQ on Arc, with Concordium identity

Sealed-bid B2B procurement. A buyer publishes a tender and funds it in the same transaction;
suppliers who can prove they are eligible commit sealed bids with a USDC deposit; an evaluator
scores the revealed bids against a rubric whose hash was fixed before bidding opened; an on-chain
policy decides whether the award is allowed at all; and the winner is paid milestone by milestone
through ERC-8183 escrow, with retention released at final acceptance.

Two chains, because they answer different questions. [Arc](https://docs.arc.io) holds the money and
the rules: USDC is both the settlement asset and the gas. [Concordium](https://concordium.com)
answers who the parties are, and answers it in zero knowledge, so a supplier proves they meet the
buyer's eligibility rule without disclosing their name, their date of birth or even their country.

**It runs end to end at [www.sealedrfq.com](https://www.sealedrfq.com).** Three things have
happened on Arc testnet, and they are checkable in three different places, which is worth saying
rather than collapsing into one claim:

| What | Where to check it |
|---|---|
| A complete lifecycle: three milestones delivered, accepted and paid, retention released, both stakes returned, nothing left unclaimed | The engagement's delivery page in the app, and the registry and adapter on the Arc explorer |
| The policy refusing an over-budget award the evaluator had recommended | `contracts/deployments/evidence-5042002.json`, one explorer link per step, regenerated from broadcast receipts |
| The registry refusing a bid from a supplier with no Concordium proof | The gated tender's own notice, and the `NotQualified` revert on chain |

The evidence pack covers the second of those, not all three: it is regenerated per deploy from the
lifecycle script, and the identity gate and the retention release came after the run it holds.
[`/evidence`](https://www.sealedrfq.com/evidence) is the live counterpart and re-runs every
Concordium check against a node when you load it.

Start with the [architecture](#architecture) for the shape, the
[lifecycle](#how-it-works) for the mechanism, or
[`/docs`](https://www.sealedrfq.com/docs) for the same documentation this repository carries,
rendered.

> Work in progress for the Arc Microgrants program. Plan: [`docs/workplan.md`](docs/workplan.md).
> Design: [`docs/architecture.md`](docs/architecture.md) · Stack: [`docs/techstack.md`](docs/techstack.md).

## Architecture

Two chains, three runtimes and one database. Arc holds the money and the rules; Concordium answers
who the parties are; Postgres holds the documents and the tenancy that neither chain should carry.

```mermaid
flowchart TB
  subgraph CLIENT["Browser"]
    W["EVM wallet<br/>signs every tender transaction"]
    C["Concordium Browser Wallet<br/>makes the ZK presentation"]
  end

  subgraph WEB["apps/web — Next.js on Vercel"]
    PUB["Public, no account<br/>/tender · /qualify · /evidence · /audit · /docs"]
    APP["Workspace behind Clerk<br/>/app/:org — publish, bid, open, score, deliver"]
    API["/api/concordium/verify<br/>checks the presentation, records the seat"]
  end

  AG["apps/agent on Railway<br/>indexes Arc · scores bids · anchors memos<br/>x402 paywall on the one metered route"]
  DB[("Postgres on Supabase<br/>organisations · tenders · document packs<br/>row-level security, tenant per request")]

  subgraph ARC["Arc testnet — chain 5042002"]
    REG["QualifiedRFQRegistryV2<br/>create · commit · reveal · award"]
    QUAL["ConcordiumQualifier<br/>who may bid, and one seat per company"]
    EPOCH["ConcordiumEpochRegistry<br/>verifies Concordium finality on Arc"]
    POL["ProcurementPolicy<br/>caps the award"]
    ATT["AttestationLog<br/>anchors the decision memo"]
    ADP["SealedRFQAdapter<br/>milestones, retention, disputes"]
    ESC["AgenticCommerce<br/>ERC-8183 escrow, USDC"]
  end

  CCD[("Concordium testnet<br/>CIS-8004 agent registry · CIS-8 keys<br/>identity providers")]

  W --> APP
  W --> PUB
  C --> API
  APP --> DB
  PUB --> DB
  APP --> AG
  API --> QUAL
  API -. "verifies the proof against" .-> CCD
  PUB -. "re-runs every identity check live" .-> CCD
  AG --> ATT
  AG --> REG
  APP --> REG
  REG -. "asks at the bid and again at the award" .-> QUAL
  QUAL -. "refuses without a finalized certificate" .-> EPOCH
  REG -. "award must pass" .-> POL
  REG -. "award must cite" .-> ATT
  REG --> ADP --> ESC
```

### What each boundary refuses

The arrows above are cheap to draw. What makes the shape worth anything is what each one will not
pass, so each row below is a refusal rather than a feature.

| Boundary | Refuses |
|---|---|
| Browser → `/app` | Any request without a Clerk session and an organisation. A missing key answers **503**; it never degrades a protected route into a public one |
| `/app` → Postgres | Every query runs inside a tenant context. A query without one matches no rows, because row-level security has nothing to compare against — not an error, just silence, which is why the context is set in one place |
| Browser → Arc | Nothing is signed by us. The buyer's and the supplier's own wallets send every tender transaction; the server reads the chain and never spends from it |
| `/api/concordium/verify` → `ConcordiumQualifier` | A presentation that fails verification, a challenge already spent, a wallet the organisation has not linked, or a company that already holds this tender's seat |
| `ConcordiumQualifier` → `ConcordiumEpochRegistry` | A qualification whose Concordium finalization certificate is missing, stale or not quorum-signed. Fail-closed: a reward period with no registered committee refuses every certificate |
| Registry → `ProcurementPolicy` | An award over budget, under the minimum bidder count, outside the delivery window, or over the concentration cap |
| Registry → `AttestationLog` | An award to any supplier the anchored memo did not name |
| Agent → Arc | Any award above `agentAwardCap` when the sender is not the tender's own buyer, which is the line between the machine recommending and the machine committing. A buyer spending their own money is not capped; `AWARDER` is. And `AttestationLog` takes nothing from a key without `EVALUATOR` |

### The monorepo

```
contracts/              Foundry (Solidity 0.8.28, OpenZeppelin 5.7)
  src/rfq/              RFQRegistry, QualifiedRFQRegistryV2, SealedRFQAdapter, the bid primitives
  src/concordium/       ConcordiumQualifier, ConcordiumEpochRegistry, BLS
  src/core/             AgenticCommerce (ERC-8183) and its hook interface
  src/governance/       ProcurementPolicy, AttestationLog, Roles
  deployments/          One JSON per chain, plus the regenerated evidence pack

apps/web/               Next.js. The public notice board, the workspace, /qualify and /evidence
apps/agent/             Long-running indexer, evaluator and attestor. SQLite index, x402 paywall

packages/shared/        USDC 6-decimal helpers, Arc chain config, decision-memo schema + hashing
packages/db/            Postgres schema, append-only migrations, RLS policies, the seed scripts
packages/concordium/    Qualification statements, presentation verification, CIS-8/CIS-8004 reads

docs/                   The documentation, rendered at /docs from these same files
```

Three of those are load-bearing in a way the tree does not show. `packages/shared` holds the memo
schema **and** its hashing, so the agent that writes a memo and the browser that re-hashes one
cannot disagree about what the bytes are. `packages/db` owns the migrations as append-only
statements, because a migration that edits an earlier one leaves two databases that both claim to
be at the same version. And `packages/concordium` holds the qualification statement in one place:
the statement sent to the wallet and the statement checked on the way back have to be identical, or
the check verifies a question nobody asked.

## How it works

Three parties act on a tender and none of them can do another's job. The evaluator judges but
cannot award. The buyer awards but cannot judge a second time. The contract enforces and decides
nothing.

![A sequence diagram across three lanes: buyer, evaluator and supplier. 1: the buyer posts a tender and funds it in the same transaction. 2: the supplier seals a bid and posts a deposit, which nobody can read. 3: bidding closes and the supplier reveals it. 4: the evaluator scores every revealed bid against the rubric published before bidding opened, writes a memo and anchors its hash on-chain, then recommends one bidder but cannot award. 5: the buyer awards, and only the bidder the memo named. 6 and 7 repeat per milestone: the supplier delivers, and the buyer accepts or says nothing until the window lapses, with payment releasing either way. 8: final acceptance releases the retention and returns both stakes.](apps/web/public/diagrams/tender-flow.svg)

Every arrow is a transaction somebody signed. Underneath them, `QualifiedRFQRegistryV2` owns
everything up to the award and `SealedRFQAdapter` owns everything after it, on top of an ERC-8183
escrow (`AgenticCommerce`). `ProcurementPolicy` holds the caps, `AttestationLog` holds the anchored
decisions, and `ConcordiumQualifier` holds the answer to who was allowed to bid.

```mermaid
flowchart LR
  subgraph REG["QualifiedRFQRegistryV2 — everything up to the award"]
    direction LR
    A["createRFQ<br/>budget + buyer stake escrowed"]
    B["commitBid<br/>deposit + sealed hash"]
    C["revealBid<br/>re-hash must match the commit"]
    D["award<br/>policy check + attested winner"]
    A --> B --> C --> D
  end

  subgraph ADP["SealedRFQAdapter — everything after it"]
    direction LR
    E["milestone jobs<br/>one ERC-8183 job each"]
    F["accept / reject / auto-release<br/>payment per milestone"]
    G["final acceptance<br/>retention + both stakes released"]
    E --> F --> G
  end

  D ==>|"price, stake and winner's deposit move<br/>unused budget refunded to the buyer"| E

  POL["ProcurementPolicy<br/>budget cap · minimum bidders<br/>deposit ratio · concentration"]
  ATT["AttestationLog<br/>anchored decision memo"]
  ESC["AgenticCommerce<br/>ERC-8183 escrow"]
  QUA["ConcordiumQualifier<br/>eligible · one seat per company<br/>time-bounded, so it is asked twice"]

  QUA -. "bid refused without a proof" .-> B
  QUA -. "award refused if it lapsed" .-> D
  POL -. "award must pass" .-> D
  ATT -. "award must cite" .-> D
  ESC -. "holds the money" .-> E
```

0. **Qualify,** on a tender where the buyer required it. A supplier proves on Concordium that they
   meet the buyer's eligibility rule, the proof discloses only that the rule is met, and the
   qualification is recorded against the company so one company holds one seat. Skipped entirely on
   a tender with no gate. [Proving who may bid](docs/proving-who-may-bid.md) is the detail.
1. **Create.** Budget and buyer stake are pulled into escrow in the same transaction that opens the
   RFQ, so a supplier never bids against an unfunded one.
2. **Commit.** A bid is `keccak256(contract, chainId, rfqId, bidder, price, deliveryDays,
   proposalHash, salt)` plus a USDC deposit. The bidder's address is *inside* the hash, so copying
   someone else's commitment is useless — they could never reveal it. On a gated tender the
   registry asks the qualifier here and reverts before the bid exists.
3. **Reveal.** The contract re-hashes the claimed values and compares. A bid that is never revealed
   forfeits its deposit; that forfeiture is what makes a sealed bid binding rather than an option.
4. **Award.** Checked against `ProcurementPolicy` (budget cap, minimum bidders, deposit ratio,
   rubric match, concentration), against an evaluator's recommendation anchored for that exact
   winner, *and* against the qualifier a second time, because a contract cannot see a credential
   being revoked. The price, the buyer stake and the winner's deposit move to the adapter; unused budget
   returns to the buyer; the winner's deposit becomes a performance stake.
5. **Milestones.** One ERC-8183 job per milestone. The supplier submits a deliverable hash, the
   buyer accepts or rejects with a reason, and retention accrues until final acceptance releases it
   along with both stakes.

### How it tells a buyer from a supplier

There is no registration and no account type. Identity is **positional** — it is whatever you did,
recorded when you did it:

| | Becomes | Stored as |
|---|---|---|
| Whoever calls `createRFQ` | the buyer | `rfq.buyer = msg.sender`, with their money escrowed in the same call |
| Whoever calls `commitBid` | a supplier | `_bids[rfqId][msg.sender]`; the deposit is the only entry ticket |
| Whoever wins | the supplier of record | `engagement.supplier`, fixed at award |

Every later check compares `msg.sender` against those stored addresses (`NotBuyer`, `NotSupplier`).
Nothing is granted, so roles are per RFQ, not per account: the same wallet can be a buyer on one and
a supplier on another. A buyer cannot bid on their own RFQ (`BuyerCannotBid`).

Granted roles exist only for the **agent keys**, through OpenZeppelin `AccessControl`, and they are
deliberately narrow: `EVALUATOR` scores and anchors but cannot award, `AWARDER` awards but only the
bidder an evaluator already recommended, `VERIFIER` signs off milestones but can never refund a
deposit, `ARBITER` can only split escrow that is already in dispute.

| Action | Who |
|---|---|
| `createRFQ` | anyone — becomes the buyer |
| `commitBid`, `revealBid` | anyone — becomes a supplier |
| `cancelRFQ`, `addInvitees` | that RFQ's buyer |
| `award` | the buyer **or** `AWARDER`, both bound by policy and the attested recommendation |
| `submit` | the winning supplier (ERC-8183 checks `job.provider`) |
| `acceptMilestone`, `rejectMilestone` | the buyer **or** an attested `VERIFIER` |
| `raiseDispute` | the supplier |
| `resolveDispute` | `ARBITER` |
| `settleDeposit`, `closeNoAward`, `autoRelease`, `settleExpired`, `withdraw` | **anyone** |

### Why that last row is permissionless

Those functions decide nothing; they enforce a clock that has already run out. `autoRelease` pays
the supplier only if the buyer stayed silent past the acceptance window. `closeNoAward` refunds only
after the award window closed with no award. `settleDeposit` refunds a revealed loser or forfeits an
unrevealed bid. `withdraw` only ever pays `msg.sender` from their own credited balance.

If these required permission, either party could hold the other hostage by simply doing nothing.
Leaving them open means a stranger or a keeper bot can push the state forward and the outcome is
identical whoever calls — the caller cannot choose *what* happens, only *when* someone stops waiting.

## Concordium: who the agent is, and who may bid

Three things in this system come from Concordium, and each of them answers a question Arc cannot.

**The evaluator has an identity you can check.** The agent is registered as agent 1 in CIS-8004 on
Concordium testnet, owned by
[`4DBCxp3G…7FGb`](https://testnet.ccdexplorer.io/testnet/account/4DBCxp3GVDmTwtB1Z718ojSCEy1eBp6oJ7RrNTJk8BUsJn7FGb).
Its [agent card](https://www.sealedrfq.com/.well-known/agent-card.json) carries the badge
extension and names the registry it is registered in, and the card is trusted only for where to
look: CIS-8 is then asked whether that owner owns the key the card names. A card pointing at
somebody else's binding fails.

What makes the badge worth anything here is that the key it binds is
`0x82D0ab44CBdd811E6836C7F88ff6eCb094D26774`, the address holding `EVALUATOR` on the Arc
attestation log. One key, both chains: the agent carrying the badge is the agent Arc records
decisions from. A badge that merely shared a project name with a deployment would prove nothing.

| | CCDExplorer |
|---|---|
| Agent registry (CIS-8004) | [`13042.0`](https://testnet.ccdexplorer.io/testnet/instance/13042/0) |
| Key registry (CIS-8) | [`12940.0`](https://testnet.ccdexplorer.io/testnet/instance/12940/0) |
| Agent owner account | [`4DBCxp3G…7FGb`](https://testnet.ccdexplorer.io/testnet/account/4DBCxp3GVDmTwtB1Z718ojSCEy1eBp6oJ7RrNTJk8BUsJn7FGb) |

**Suppliers prove eligibility without handing over their identity.** A buyer may require a
Concordium check on a tender. The supplier proves residence within an accepted set of countries,
and the proof discloses only that the rule is met: no name, no date of birth, not even which
country. `ConcordiumQualifier` records the result against the organisation, and
`QualifiedRFQRegistryV2` asks it twice, at the bid and again at the award. The second check exists
because a contract cannot see a revocation, so a qualification is time-bounded and has to be
refreshed. It refuses the award rather than the reveal, so a supplier whose proof lapsed loses the
tender and keeps the deposit they posted while they were eligible.

Each qualification carries a nullifier scoped to one tender. Two wallets belonging to the same
entity produce the same nullifier, so the second is refused with `NullifierAlreadyUsed`. That is
what a minimum-bidder rule has to mean to mean anything, since counting wallets counts nothing.

**Concordium finality is verified on Arc, not asserted.** `ConcordiumEpochRegistry` checks a
quorum-signed finalization certificate before any qualification is recorded, so a qualifier who
cannot produce a genuine, recent certificate cannot register anything whatever it claims to have
checked. It is fail-closed: a reward period with no registered committee refuses every
certificate.

The three contracts that do this on Arc are in the
[testnet deployment](#live-on-arc-testnet-chain-5042002) above, listed there once rather than in
two places that can drift apart. [`/evidence`](https://www.sealedrfq.com/evidence) re-runs every one
of these checks live against a Concordium node and shows what each one returned. Nothing on it is
cached from a build.

### What this does not establish

Four limits, written down because an identity claim that overstates itself is worse than none.

Identity provider 0 on Concordium testnet is the test issuer and attests without checking
anything. A qualification here is a testnet identity and not a verified company.

A residence proof is an attribute of the person signing. It is not evidence that the company is
trading, is solvent, or that the signer may contract for it.

The nullifier is an HMAC over a server-held secret. The contract enforces that one nullifier is
claimed once per tender; deriving it honestly is the verifier's job, and a dishonest verifier
could issue two.

Concordium exposes no state proof for its committee, so the signer set is registered by an updater
and taken on trust. That is tolerable only because it is public and falsifiable: anyone can read
the same committee off a Concordium node and compare it with the hash registered on Arc.

## Live on Arc testnet (chain 5042002)

This is the deployment the application runs against, and the one every link on
[`/evidence`](https://www.sealedrfq.com/evidence) resolves to.

**The V2 stack is three new contracts, not a new system.** `QualifiedRFQRegistryV2` supersedes
`RFQRegistry` and adds the identity gate; the policy, the attestation log and the escrow adapter
underneath it are the **same deployed contracts** V1 used. That is deliberate. The attestation log
is the evidence the whole project rests on, and a V2 with a fresh log would orphan every earlier
decision.

| Contract | Address | |
|---|---|---|
| `QualifiedRFQRegistryV2` | [`0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c`](https://explorer.testnet.arc.io/address/0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c) | new in V2 |
| `ConcordiumQualifier` | [`0xfF49A3A89739b390161Be11F57dd5c945647C334`](https://explorer.testnet.arc.io/address/0xfF49A3A89739b390161Be11F57dd5c945647C334) | new in V2 |
| `ConcordiumEpochRegistry` | [`0xf5c335a603193ca5CBb93b6362510d022F264EA6`](https://explorer.testnet.arc.io/address/0xf5c335a603193ca5CBb93b6362510d022F264EA6) | new in V2 |
| `ProcurementPolicy` | [`0xa92F54993dDBc38C35f60445A1e4c38bc7e73B9F`](https://explorer.testnet.arc.io/address/0xa92F54993dDBc38C35f60445A1e4c38bc7e73B9F) | shared with V1 |
| `AttestationLog` | [`0xBE3b811E8c812910E8bCC662Deff9C0CB829C24a`](https://explorer.testnet.arc.io/address/0xBE3b811E8c812910E8bCC662Deff9C0CB829C24a) | shared with V1 |
| `SealedRFQAdapter` | [`0xD63Be85613D24701678978AF208d72E38025d34c`](https://explorer.testnet.arc.io/address/0xD63Be85613D24701678978AF208d72E38025d34c) | shared with V1 |
| `AgenticCommerce` (ERC-8183) | [`0xeAbaBEc32b8d2e5a060440117275DE7D2BC511c6`](https://explorer.testnet.arc.io/address/0xeAbaBEc32b8d2e5a060440117275DE7D2BC511c6) | shared with V1 |

The role keys are split so that a leak costs one capability rather than all of them.
`QUALIFIER_ROLE` on `ConcordiumQualifier` is held by
[`0xcd81F6b5…44C2`](https://explorer.testnet.arc.io/address/0xcd81F6b5c9Ae5D62fDF5af4A906916ab167144C2)
and nothing else, and it was revoked from the admin key in the same run that granted it, so the
admin can no longer record a qualification. It keeps `DEFAULT_ADMIN_ROLE` and can therefore
re-grant if that key is lost, which is the trade and is written down rather than glossed.

### The V1 registry, superseded and still live

`RFQRegistry` at [`0x5975775736…6984`](https://explorer.testnet.arc.io/address/0x597577573654D0b4cA085BDBE5474fe38e126984)
is no longer what the application posts to. It was not touched, cannot be touched, and still works:
nothing here is upgradeable, so superseding a contract means deploying beside it rather than
changing it. Anyone can still call it directly, and anything still held in it leaves by the
permissionless route that [contract migration](#contract-migration-how-funds-get-out-of-a-version-we-retire)
describes. `scripts/v1/settle-and-withdraw.mjs --dry-run` lists what would move without needing a
key.

The other four V1 addresses on this chain are the four marked *shared with V1* in the table above,
listed once rather than twice so that a later edit cannot leave two copies disagreeing.

The registry itself was redeployed **2026-09-27** so that a bid's delivery is stored in **seconds** rather than whole days.
Previously a bid could only say "14 days" while the buyer's window was seconds, so any window
shorter than a day could not be met by *any* bid and the award reverted every time — a tender took
deposits, revealed normally, then refused every award. The 2026-09-24 deployment carried open
tenders, an enforced delivery window, a cap on what an agent may award unattended, receipt
confirmation, transit windows, delivery extensions and compensatory settlement; all of that is
unchanged here. The previous deployment is still on-chain and
still works; its addresses are kept in `contracts/deployments/archive/` because the tenders run
against it are part of the record and its explorer links remain valid for them.

`contracts/deployments/evidence-5042002.json` lists one explorer link per lifecycle step of the last
full run, including the policy firewall rejecting an AI-recommended over-budget award. Every entry
resolves on the current contracts — it is regenerated from the broadcast receipts after each
deploy, never hand-maintained.

The x402 payment is recorded separately in `contracts/deployments/x402-<chainId>.json`, because it
has no explorer link to give: Circle's Gateway batches settlement off-chain and returns no
transaction hash to the payer. The paywall and the payment are real and the record carries the
challenge terms, the amount and the balance either side of it — but the settlement is Circle's to
publish, not ours, and the pack says so rather than implying an on-chain trail that does not
exist.

Run it yourself: `./script/demo.sh testnet`.

## Live on Arc mainnet (chain 5042)

Deployed **2026-10-02** at block 23850939. Settlement and gas are both USDC at
`0x3600000000000000000000000000000000000000`.

**The V1 mechanism only.** The Concordium identity stack is testnet-only, and so is the
application: nothing on mainnet has run a tender, `rfqCount` is 0 and every balance is 0. What
mainnet proves is that these contracts deploy and configure on the real chain for about twenty
cents, not that anybody has used them there.

| Contract | Address |
|---|---|
| `RFQRegistry` | [`0x0a63a12c852d92A7c187bCa6968f9abF4720420c`](https://explorer.arc.io/address/0x0a63a12c852d92A7c187bCa6968f9abF4720420c) |
| `SealedRFQAdapter` | [`0xA2437fC10632A37cBe5F854C43D553A8e212700d`](https://explorer.arc.io/address/0xA2437fC10632A37cBe5F854C43D553A8e212700d) |
| `AgenticCommerce` (ERC-8183) | [`0x03Fd0F608a8e1beE036D1d5A7a9C05349ad52534`](https://explorer.arc.io/address/0x03Fd0F608a8e1beE036D1d5A7a9C05349ad52534) |
| `ProcurementPolicy` | [`0xbd56363310dDC5c7A1716b158982b91aCfd05c43`](https://explorer.arc.io/address/0xbd56363310dDC5c7A1716b158982b91aCfd05c43) |
| `AttestationLog` | [`0x986C49d9701a9d57dbF3786a44C108b1518542b8`](https://explorer.arc.io/address/0x986C49d9701a9d57dbF3786a44C108b1518542b8) |

The whole deploy cost **0.1954 USDC**. The policy is live at a 60% supplier concentration cap above
a $250,000 floor, a $100,000 budget ceiling, a $100 cap on what the agent may award unattended, and
a minimum of two revealed bids.

The platform fee is **0 BP**. The rate is readable on-chain before anyone bids, and the supplier
pays it rather than the buyer, so a fee introduced later cannot be applied retroactively to a
tender already priced against a published rate.

`ADMIN_ROLE` and `DEFAULT_ADMIN_ROLE` are **not yet renounced**. Both are one-way, and renouncing
them freezes the policy and the fee permanently — which is the point, but it is worth doing after
the parameters have been exercised rather than before.

## Run it locally (no testnet funds)

`arc-anvil` gives a throwaway chain with Arc's rules, the USDC precompile and prefunded accounts, so
the whole stack runs offline — and its clock can be pushed forward instead of waiting out bidding,
reveal and acceptance windows.

```bash
pnpm local            # builds the packages, then chain + contracts + seeded RFQs + agent + web on :3000
pnpm local:demo       # the full lifecycle end to end in ~90s, warping past every window
pnpm local:warp 5m    # skip a window without waiting it out
pnpm local:status
pnpm local:down
```

`pnpm local` prints the MetaMask settings (chain 31337) and the account keys to import. Each starts
with 1,000,000 USDC. The seeded RFQs deliberately sit in different phases — one sealed, one in
reveal as an RFP, one price-only — and supplier 3 never reveals anywhere, so deposit forfeiture is
part of the seeded state. The lifecycle itself is driven by `local:demo` and read back from the chain
and the agent. The workspace under `/app` can drive it by hand instead, once Clerk keys and the
Postgres below are in place; `local:demo` exists because warping a window is faster than waiting
one out.

> Account #9 is skipped throughout: it is the USDC proxy admin on a local Arc chain, and the proxy
> refuses calls from its own admin.

### Accounts are optional locally

Clerk keys are not in the repository — `apps/web/.env.local` is gitignored — and `pnpm local` does
not invent them. Without them the site still serves everything that needs no account: the landing
page, `/evidence`, `/audit/{id}`, `/qualify` and `/docs`. Every route under `/app` answers **503**.
It degrades rather than opening: a missing key must never turn a protected route into a public one.

To turn accounts on, create a Clerk development instance and put its keys in `apps/web/.env.local`.
Next reads that file, not the repo root's `.env.local`, which `tools/local.sh` regenerates on every
run; keys already exported in your shell are forwarded to the web app by `tools/local.sh`, so either
place works.

```bash
# apps/web/.env.local
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_…   # the browser bundle only sees NEXT_PUBLIC_*
CLERK_PUBLISHABLE_KEY=pk_test_…               # the server reads this name
CLERK_SECRET_KEY=sk_test_…
CLERK_WEBHOOK_SIGNING_SECRET=whsec_…          # only exists once a webhook endpoint does
APP_DATABASE_URL=postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq
DOCUMENT_ENCRYPTION_KEY=                      # 32 bytes of hex: openssl rand -hex 32
```

`/app` also needs the Postgres that holds the tenant state, which `pnpm local` does not start:

```bash
pnpm --filter @sealedrfq/db db:up
pnpm --filter @sealedrfq/db db:migrate
```

## Develop

```bash
pnpm install
git submodule update --init --recursive

pnpm test                    # TypeScript packages
cd contracts && forge test   # unit tests (MockUSDC) + read-only Arc forks

# Arc rules (system precompiles, blocklist): Arc Foundry v0.8.0-1, installed as arc-forge.
# https://github.com/circlefin/arc-foundry/releases (aarch64-apple-darwin / linux builds)
cd contracts && FOUNDRY_PROFILE=arc ARC_TESTNET_RPC_URL=https://rpc.testnet.arc.io arc-forge test
```

Keys live in `.env.testnet` / `.env.mainnet` (gitignored); see `.env.example`. `chmod 600` them —
copying one to the other does not carry the mode across, and a 644 file holding mainnet keys is
readable by anything running as you.

`ADMIN_PK` is the deployer, and that address becomes `ADMIN_ROLE`, `DEFAULT_ADMIN_ROLE` and the
initial `platformTreasury`. **Use a wallet that only administers** — one that also posts tenders
makes the operator a participant, and the arrangement is permanent once the roles are renounced.

## Deploying

Two services. The web app is a static-ish Next.js front end that talks to the chain from the user's
own wallet; the agent is a long-running process that indexes, scores and attests.

**Web → Vercel.** Set the project's Root Directory to `apps/web` and turn on "Include source files
outside of the Root Directory", because the build reaches up to the workspace for
`@sealedrfq/shared`. `apps/web/vercel.json` already carries the install and build commands.

The public half, compiled into the browser bundle:

```
NEXT_PUBLIC_ARC_CHAIN_ID=5042002
NEXT_PUBLIC_ARC_RPC_URL=https://rpc.testnet.arc.io
NEXT_PUBLIC_AGENT_URL=https://<your-agent>.up.railway.app
NEXT_PUBLIC_SITE_URL=https://www.sealedrfq.com      # absolute URLs in the agent card and metadata
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_…
ENS_RPC_URL=<optional: an Ethereum mainnet RPC, to show wallet names beside addresses>
```

And the half that must not reach the bundle. The workspace needs every one of these; without them
`/app` answers 503 rather than opening:

```
CLERK_PUBLISHABLE_KEY=pk_…                 # the server reads this name, not the NEXT_PUBLIC_ one
CLERK_SECRET_KEY=sk_…
CLERK_WEBHOOK_SIGNING_SECRET=whsec_…       # only exists once a webhook endpoint does
APP_DATABASE_URL=postgres://…              # the RLS-constrained role, never the owner
DATABASE_CA_CERT=-----BEGIN CERTIFICATE…   # newlines as \n; the pooler is TLS-only
PG_POOL_MAX=…                              # serverless: several instances share one pooler
DOCUMENT_ENCRYPTION_KEY=<openssl rand -hex 32>
BLOB_STORE=…                               # where an encrypted tender pack is written
QUALIFICATION_BINDING_SECRET=<openssl rand -hex 32>    # binds a credential to a company
QUALIFICATION_NULLIFIER_SECRET=<openssl rand -hex 32>  # derives the one-seat-per-tender nullifier
```

The last two are load-bearing and fail closed rather than quietly: a deployment missing
`QUALIFICATION_BINDING_SECRET` refuses every proof at `/qualify`, before the presentation is
verified and before the challenge is spent, and says the fault is the operator's. That check exists
because the first version read the secret *after* verification, so a misconfigured deployment burnt
every presentation it was given and blamed the supplier's credential.

Rotating either is not a no-op. The nullifier secret decides which seat a company holds, so
changing it reissues every seat; the binding secret decides which credential maps to which
company. Generate them once per deployment and keep them.

**Agent → Railway.** The `Dockerfile` is at the repository root rather than under `apps/agent`,
because that is where Railway reliably picks it over its own Railpack autodetection — left in the
app directory it was ignored, and Railpack tried to build the whole pnpm monorepo and failed on a
workspace package the build context excludes. `railway.json` also states the start command, since
Railway otherwise infers `pnpm start` and pnpm is a builder-stage tool deliberately absent from the
runtime image. If a deploy still fails that way, clear any Custom Start Command on the service under
Settings → Deploy, and check Settings → Build says Dockerfile. Two more things are easy to get
wrong:

- **Add a Railway Volume mounted at `/data`**, on the service, before the first deploy. The index
  lives in SQLite, and a container filesystem is discarded on every deploy — without a volume the
  agent re-indexes from the deployment's `startBlock` each time it restarts. `DATABASE_URL` already
  defaults to `file:/data/agent.db`. The Dockerfile deliberately does not declare `VOLUME`: Railway
  rejects that instruction and expects the mount to be configured on the service instead.
- **Set `AGENT_API_TOKEN` and `CORS_ORIGIN`.** `NEXT_PUBLIC_AGENT_URL` is compiled into the browser
  bundle, so the agent is called directly from the user's browser and is public by construction.

```
ARC_CHAIN_ID=5042002
ARC_RPC_URL=https://rpc.blockdaemon.testnet.arc.network
CORS_ORIGIN=https://www.sealedrfq.com   # the host the browser lands on; comma-separate if several
AGENT_API_TOKEN=<openssl rand -hex 32>
EVALUATOR_PK=…   AWARDER_PK=…   VERIFIER_PK=…   ARBITER_PK=…
X402_ENABLED=true  X402_PAY_TO=…  X402_PRICE=0.05
```

`POST /rfqs/:id/award` and `POST /reindex` are **disabled until `AGENT_API_TOKEN` is set**, rather
than open until it is. The first makes the service broadcast a transaction signed by the awarder
key; the second is a free way to exhaust the RPC budget. The on-chain policy still prevents an
award the evaluator never recommended, so neither is a route to the escrow — but choosing *when* a
buyer's award lands is not a stranger's choice to make.

The role keys are hot on the host. That is the honest cost of an agent that acts on its own, and it
is why the keys are split per role: a leaked evaluator key can score and attest but cannot award or
move escrow.

## Paying the agent: x402

Scoring an RFQ costs real inference, so `POST /rfqs/:id/evaluate` can be sold rather than given
away. It speaks [x402](https://x402.org) v2 — the HTTP 402 handshake for machine payments. An unpaid
call gets a 402 whose `PAYMENT-REQUIRED` header carries the terms; the caller signs a USDC
authorisation and retries. Circle runs a facilitator that settles Arc on both networks, so the fee
is USDC, paid to a USDC-settled service, on a chain where USDC is also the gas:

```
$ curl -X POST https://<agent>/rfqs/1/evaluate        # HTTP 402, body {}
PAYMENT-REQUIRED: { "x402Version": 2,
  "accepts": [{ "scheme": "exact", "network": "eip155:5042002",
                "asset": "0x3600000000000000000000000000000000000000",
                "amount": "50000", "payTo": "0x…" }] }
```

Circle's `exact` scheme signs against their `GatewayWalletBatched` contract rather than USDC's own
EIP-3009 domain, which is what makes a five-cent price practical: payments batch instead of
settling one transaction at a time. Settling each call on its own would cost more than the call.

**Only that one route is metered.** `GET /rfqs/:id/evaluation` and `GET /audit/:id` are free and
always will be. The argument this whole project makes is that a losing bidder can re-hash the memo
and check it against the chain without anyone's permission; charging for that would contradict it.
What is sold is *compute on demand* — the scheduler scores every RFQ on its own anyway.

Fees land in the seller's Gateway balance, not its wallet, and `withdraw` moves them out for a flat
fee of about 0.0035 USDC. At five cents a call that is 7% of one evaluation, so withdraw in batches
rather than per call — and note that a balance below the fee cannot be withdrawn at all.

Off unless `X402_ENABLED=true`. Enabled on a chain Circle cannot settle, or without a payout
address, the agent refuses to boot rather than quietly serving a paid endpoint for free. `GET /meta`
advertises the price, so a buying agent can budget the call without provoking a 402 to discover it.

## AI recommends; humans authorize; protocol enforces

Three parties hold three different powers here, and none of them can take another's.

The **evaluator** scores every revealed bid against the rubric published before bidding opened, and
anchors a memo anyone can re-hash. It cannot award.

The **buyer** awards — but only to the bidder the attested evaluation named. Swapping in a different
supplier reverts.

The **contract** refuses an award the policy forbids, whoever asks. The evidence pack contains a
deliberately reverted transaction where an over-budget award was rejected; that is the firewall
working, not a failure.

So the machine does the reading and the arithmetic, a person makes the decision that spends money,
and the protocol enforces the rules neither of them can quietly bend. Payment then follows the work:
each milestone releases on acceptance, or on a clock if the buyer says nothing, so the money at risk
at any moment is one milestone rather than the whole contract.

## What the operator can and cannot do

This project's claim is that a buyer and a supplier can run a tender between themselves. That claim
is only worth as much as the powers held by whoever deployed the contracts, so here they are in
full. Read this before trusting a deployment — including this one.

**Cannot, by construction:**

- **Take your money.** There is no rescue, sweep, drain or `selfdestruct` anywhere. `withdraw()`
  has no role check and no pause: once an amount is credited to an address, only that address can
  move it, and nothing can stop it.
- **Freeze your money.** There is no pausable modifier in any contract. A buyer recovers escrow via
  `closeNoAward` once the award deadline passes — permissionless, and not gated on policy, so it
  cannot be blocked by changing the rules afterwards. A losing supplier recovers their own deposit
  via `settleDeposit` without the buyer's cooperation.
- **Rewrite the rules.** Nothing is upgradeable. There are no proxies, no initialisers and no
  `delegatecall`. The code at the published addresses is the code that will run forever.
- **Forge a decision.** An award requires an evaluation attested on-chain for that specific winner,
  and the winner must have revealed. A memo is re-hashable by anyone; a rewritten one fails the
  audit endpoint.

**Can, today:**

| Role | Power | Why it exists |
|---|---|---|
| `ADMIN` (OZ default admin) | Grant itself every other role below | Configuration; it is the root key |
| `ADMIN` on AgenticCommerce | Raise the platform fee — applied when a milestone **releases**, so it reaches already-funded jobs | ERC-8183 reference behaviour. **Set to 0 and, on mainnet, to be locked there by renouncing admin** |
| `AWARDER` | Award a tender **without the buyer** | Lets the agent close an award the buyer has walked away from. It still cannot pick a bidder the attested evaluation did not recommend |
| `VERIFIER` | Accept or reject a milestone on any engagement | Delegated review. A verifier must anchor its reason in the `AttestationLog` first — the buyer need not |
| `ARBITER` | Split escrow on an engagement that is already `Disputed` | Quality disputes only; it cannot touch a healthy engagement. See the work plan §6c for why there is no neutral third party and why we do not claim one |

**So the honest summary:** the operator cannot take or freeze funds, but can decide *where a
disputed engagement's money goes* and *whether a submitted milestone is accepted*. That is an
intermediary. A deployment that wants to drop the claim entirely should renounce `ADMIN`, `VERIFIER`
and `ARBITER` after configuration, which makes the role set permanent and locks the fee at zero —
at the cost of never being able to change `setPolicy`, `setQualifier` or `setKindRole` again. This
deployment keeps them on testnet deliberately, and the mainnet decision is recorded in the work
plan.

**Also worth knowing:** wallet addresses and signed clarifications are on-chain permanently and
cannot be erased; bidding is permissionless, so there is no sanctions or AML screening; and the
generated terms are a restatement of what the escrow does, not legal advice.

## Contract migration: how funds get out of a version we retire

Nothing is upgradeable, which is what makes the guarantees above true — and it means a future
version is a **new deployment, not an upgrade**. There is deliberately no admin path to move
in-flight escrow into it, because that path is exactly the one an attacker or a subpoena would use.

So a retirement is a drain, not a migration:

1. **Deploy v2 alongside v1.** Both stay live. v1 keeps working for everything already in it.
2. **Stop new business on v1** in the interface. There is no on-chain kill switch by design, so v1
   remains usable directly by anyone who wants it — which is the point of publishing it.
3. **Let v1 finish itself.** Every path in v1 terminates: an RFQ reaches Awarded, NoAward or
   Cancelled; an engagement reaches Completed, Resolved or Abandoned. Every terminal state credits
   `withdrawable`, and `withdrawable` never expires.
4. **Push, do not pull.** `settleDeposit`, `closeNoAward`, `autoRelease`, `settleExpired` and
   `finalizeRejection` are all **permissionless**. Anyone — including the operator, with no special
   privilege — can advance a stalled participant's funds to *claimable*. The operator can therefore
   retire v1 without holding a single key that could divert a payment.
5. **The last step belongs to the owner.** `withdraw()` pays `msg.sender`, so nobody can claim on
   another's behalf. Residual balances stay claimable indefinitely rather than being swept.
6. **Watch `totalHeld` fall to zero.** That is the retirement condition, and it is public.

Two things a v2 must carry rather than abandon:

- **The attestation history.** `AttestationLog` is the evidence the whole project rests on. A v2
  with a fresh log orphans every earlier decision, so the audit path has to read both, and the
  published addresses of retired versions are part of the record — not something to delete.
- **A migration of a live engagement, if ever needed, must require both parties' signatures.** Any
  mechanism that lets an operator move an engagement without the buyer and the supplier both
  consenting reintroduces precisely the power this design exists to refuse.

## Which procurement instruments this covers

This table is about the **contracts**. The V2 application does hold RFIs, off-chain in Postgres, and
converting one produces a new tender rather than rewriting the RFI — see `packages/db/README.md`.
That does not change the row below: an RFI still has nothing on-chain to guarantee.

| | Covered | How |
|---|---|---|
| **RFQ** | yes | Sealed price + delivery bids on defined items, awarded against a published rubric |
| **RFP** | yes | `requiresProposal` RFQs seal a proposal document hash alongside the price, so the method cannot be revised after rival bids open. Milestone escrow with retention and acceptance windows is RFP machinery: nobody holds back 10% when buying laptops |
| **RFI** | no, by design | An RFI has no price, no award and no money at stake, so every guarantee here (funded-before-open, deposit forfeiture, the policy firewall) would have to be switched off to support it. Its on-chain analogue is supplier **qualification**, which V2 does implement: `requireConcordium` plus `ConcordiumQualifier` answers "who may bid on this?", though it answers about eligibility rather than capability |

Two-envelope evaluation (technical scores locked before prices open) is a roadmap item: today both
are revealed together and weighed by the published rubric.

## Sealed bids and lost secrets

A sealed bid hides its price behind `keccak256(registry, chain, rfq, bidder, price, days, salt)`.
Revealing needs that exact salt, and an unrevealed bid forfeits its deposit — that forfeiture is what
makes a commitment binding, so there is no contract-level "I lost it" refund: it would let a bidder
decline to reveal whenever the reveal looked unprofitable.

Recovery therefore has to live in the client, and the V1 client did it two ways: the salt was
derived from a wallet signature over a bid-scoped message, so the same wallet could regenerate it on
any device, and every commit was also cached in the browser and offered as a downloadable reveal
file before the transaction was sent. Re-committing with a fresh secret during bidding takes no
second deposit — that part is a property of the contract and is still true.

Both paths are live in the V2 workspace. `apps/web/lib/bidStore.ts` holds the derivation and the
file format; `components/workspace/CommitBid.tsx` derives the salt from a wallet signature, caches
the commitment in the browser and offers the reveal file before the transaction is sent, and
`RevealBid.tsx` reads either back. So a supplier who changes device can regenerate the salt from
the same wallet, and one who keeps the downloaded file can reveal without it.

What none of that changes is the contract: it will not accept a reveal that does not re-hash, and
no deployment can refund an unrevealed bid without destroying the reason a sealed bid binds.

## Arc rules this codebase follows

- Settlement is the USDC ERC-20 interface at `0x3600…0000` (6 decimals). Never `msg.value`.
- Payouts are pull-only (`withdraw()`), so a blocklisted recipient parks funds instead of bricking a flow.
- One confirmation is final; no confirmation counters. `block.prevrandao` is never used.

## Path to production

What stands between this and real buyers, in the order it would have to be done.

**Identity that means something.** Testnet IdP 0 attests without checking, so the first move is
Concordium mainnet with real identity providers, and a policy written per tender by the buyer
rather than one hard-coded country set. The contracts already take the policy as a parameter; what
changes is who issues the credential.

**A committee updater that is somebody's job.** `ConcordiumEpochRegistry` is fail-closed and its
signer set expires every reward period, so a missed update stops every qualification in the
system. Today that is a script. In production it is a monitored service with alerting, and a
documented manual path for when it fails.

**Secrets out of environment variables.** The nullifier HMAC secret and the qualifier key live in
`.env` files. Both belong in a KMS, with the qualifier key in an HSM, because a leaked qualifier
key can write qualifications for anyone.

**The honest gap in CIS-8004.** The testnet instance is configured against the mainnet CIS-8
address, so it refuses external references however correct the binding is. On mainnet that
mismatch disappears. Until then the badge verifies through our own check rather than through the
registry's.

**Everything that is already true of the Arc half.** The contracts run on Arc mainnet with real
USDC, a complete lifecycle has settled there, and the procurement policy refuses an over-budget
award today. The V2 Concordium stack is testnet only, so promoting it is a deploy and a
configuration change rather than new mechanism.

**What a buyer still has to do themselves.** This proves a person is who an issuer says they are.
It does not vet a supplier. Trading history, insurance, certifications and the authority to
contract are all outside it, and a procurement team that treated a Concordium badge as
pre-qualification would be making a mistake this system cannot stop them making.
