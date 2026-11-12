# Roleplay: one tender, start to finish

> ## Two scenes below do not work yet. Read this first.
>
> Found by auditing the architecture against the code after this was written, and verified by hand
> through every link.
>
> **Scene 5 cannot award.** `publishParams.ts:271` commits
> `rubricHash: hashText(absentRubric(request.id))` — a hash of a placeholder string. The evaluator
> compares it against `hashCanonical({ schema: "sealedrfq.rubric.v1", criteria })`, which that
> placeholder can never equal, so `verified` is false, no winner is recommended, and
> `RFQRegistry.award` reverts with `EvaluationNotAttested`. **A tender published from the
> application can be bid on and revealed, but not awarded.** Its only exit is `closeNoAward`.
>
> The root cause is that three rubric notions exist and none are joined: the `v2` model in
> `packages/shared/src/rubric.ts` (used only by its own test and the copilot), the `v1` weights the
> evaluator actually scores with, and this placeholder. `requests` has no rubric column, so the
> publish flow has nothing real to commit to.
>
> **Run 2 cannot qualify.** `app/qualify/page.tsx:29` hard-codes `<ProveQualification tenderId={1} />`
> and it is the only qualification surface, so a supplier can qualify for RFQ 1 and nothing else.
> Meanwhile `PublishToArc` defaults `concordiumGate: true` and `requireConcordium` is irreversible —
> so publishing with the default leaves a tender nobody can ever bid on.
>
> **Your next tender lands on an occupied id.** V1 and V2 share one `SealedRFQAdapter`
> (`0xD63Be85613D24701678978AF208d72E38025d34c`), keyed by RFQ id alone. V1 awarded ids **1, 2 and
> 6**; V2 holds one tender, so the next one it creates is **id 2** — and `award` reverts with
> `AlreadyStarted` from inside the adapter. Verified against the live chain: ids 1, 2 and 6 are
> occupied, 3, 4, 5 and 7 are free.
>
> Step past it before spending anything real. Publish a throwaway tender with the smallest budget
> you like — it becomes id 2 — then cancel it while it has no bids, which returns the escrow:
>
> ```bash
> arc-cast send 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c 'cancelRFQ(uint256)' 2 \
>   --private-key "$BUYER_PK" --rpc-url https://rpc.testnet.arc.io
> ```
>
> The real tender is then id 3 and awardable. The lasting fix is a separate adapter for V2, which
> is a redeploy.
>
> **Until these are fixed:** Run 1 is good up to and including Scene 4, with the gate switched
> **off** — which the form will not do for you — and only on an id past the collision. Run 2 is
> blocked entirely.

A script for driving the whole system by hand on Arc testnet, with four wallets and two people's
worth of roles played by one. Read it once before starting — there is a decision in the casting
that changes what you can prove.

Everything numeric here was read off the live deployment while writing this, not remembered.

## The decision you have to make first

**One Concordium identity can qualify exactly one bidder per tender.** `ConcordiumQualifier`
records one nullifier per tender and refuses a second wallet presenting the same credential — that
is the anti-sybil property working, not a bug, and `packages/concordium/src/statements.ts:124`
explains why it was built that way.

**The policy requires two revealed bids before any award** (`minRevealedBids: 2`, read from the
live `ProcurementPolicy`).

Those two facts cannot both be satisfied by one person with one Concordium identity on one gated
tender. So the roleplay is two runs:

| | Tender | Bidders | What it proves |
|---|---|---|---|
| **Run 1** | Gate off | 2 | The money: escrow, sealed bids, reveal, award, milestone, withdrawal |
| **Run 2** | Gate on | 1 qualified + 1 not | The gate: an unqualified bidder is refused on chain |

Run 1 is the lifecycle. Run 2 is the claim the project is named for. Do them in that order — if
something is wrong with the plumbing, you want to find it on the cheaper run.

## Cast

| Role | Wallet | Needs funding |
|---|---|---|
| **Northwind** (buyer) | `BUYER_PK` | 3.15 USDC + gas |
| **Suppliers A and B** | `SUPPLIER_1_PK`, `SUPPLIER_2_PK` | 0.15 USDC each + gas |
| **Supplier C** (spare) | `SUPPLIER_3_PK` | only if you want a third bid |
| **Evaluator / awarder** | `EVALUATOR_PK`, `AWARDER_PK` | gas only |

Those names are the ones in `.env.testnet`. **Every key in that file is compromised** and is fine
for testnet and for nothing else. If you would rather not reuse them, generate fresh ones and
override the same variable names — nothing in the scripts cares which key is behind a name.

**Never fund `0x0E128580d848fB51849ab6564467A9BA79B4820c`.** It is EIP-7702 delegated to a sweeper
and anything sent there is gone.

One balance, two views: USDC is the gas token and the settlement asset. The native balance (18
decimals) and the ERC-20 at `0x3600000000000000000000000000000000000000` (6 decimals) are the same
money. Check a wallet with:

```bash
arc-cast call 0x3600000000000000000000000000000000000000 \
  'balanceOf(address)(uint256)' 0xWALLET --rpc-url https://rpc.testnet.arc.io
```

---

# Run 1 — the money

A 3.00 USDC tender, no Concordium gate, two sealed bids, an award, a milestone and a withdrawal.

### Scene 1. Northwind writes the tender

*Buyer, in the browser.*

`/app/<org>/requests/new` → type **RFQ, binding** → title it something you will recognise on
chain. Create as a draft, then open it: a draft cannot be published, because the tender on chain
and the request suppliers answer have to be the same thing.

> Use **RFP** instead if you want to exercise `requiresProposal`, which makes the registry refuse a
> bid with no proposal document. Run 1 is easier to read as an RFQ; come back for RFP once the
> plumbing is proven.

### Scene 2. Northwind publishes it

*Buyer, in the browser, signing twice.*

Open **Publish this request**. Set the budget to `3`. Paste Supplier A's and Supplier B's
**addresses** into the invitee field.

> Invitees are addresses you type, not the organisations you invited in the workspace. The two
> lists are deliberately not joined: an invited organisation's wallet belongs to that organisation,
> and row-level security will not show it to you. The comment at `lib/v2/publishParams.ts:14` says
> so. **Leave the field empty and the tender is open to anyone** — which is a legitimate choice,
> and not the one to make on your first run.

Leave the Concordium gate **off** for this run.

The page will show what leaves your wallet: **3.00 budget + 0.15 buyer stake = 3.15 USDC**, the
stake being the policy's 500 bps floor. You sign a permit, then the transaction.

When it lands, the RFQ id is read out of the `RFQCreated` event in the receipt — never from a
counter, because two buyers in one block would otherwise record a link to someone else's tender.

**Stop here and check three places agree** before spending anything else:

```bash
# the chain
arc-cast call 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c 'phase(uint256)(uint8)' <RFQ_ID> \
  --rpc-url https://rpc.testnet.arc.io

# the workspace
docker exec -i sealedrfq-pg psql -U sealedrfq -d sealedrfq \
  -c "SELECT request_id, rfq_id, tender_id, tx_hash FROM chain_tenders;"
```

and the **Audit** page, which until this moment could only say the contracts exist, and should now
name your tender.

### Scene 3. Two suppliers bid blind

*Suppliers, at a terminal. There is no bidding screen — the sealed bid, the award and the escrow
live in the contracts, which is what the landing page means when it says they have no screen here.*

```bash
cd contracts
RFQ_ID=<id> ./script/v2-demo.sh testnet commit
```

Each supplier posts a **0.15 USDC deposit** (5% of budget, the policy's `minDepositBps`) and a
commitment hash. Nothing about the price is on chain yet — that is the point. Suggested prices,
matching the original demo so the narration still works: **A bids 2.80, B bids 2.95.**

### Scene 4. The window closes and both reveal

*Suppliers, after the bid deadline passes in chain time.*

```bash
RFQ_ID=<id> ./script/v2-demo.sh testnet reveal
```

The commitment is checked against the revealed price. A reveal that does not match the commitment
is refused, which is the whole mechanism: nobody could have changed their mind after seeing a
rival's number, because there was no number to see.

### Scene 5. The evaluator recommends, the contract disposes

*Evaluator, then awarder.*

```bash
RFQ_ID=<id> ./script/v2-demo.sh testnet award
```

The evaluator attests a recommendation and the awarder awards. The scorer is deterministic
arithmetic against a rubric — `EvaluatorService` refuses to start if it is configured to be
anything else — so the recommendation can be recomputed from the same bids by anyone.

The contract will refuse an award over budget, to an unrevealed bidder, or beyond the agent's cap.
If you want to see that rather than read it, award the over-budget bid: the original demo keeps a
2.80/2.95/**3.40** spread precisely so the third one gets refused on chain.

### Scene 6. Delivery, acceptance and the money moving

```bash
RFQ_ID=<id> ./script/v2-demo.sh testnet milestone
RFQ_ID=<id> ./script/v2-demo.sh testnet withdraw
```

The losing supplier's deposit comes back. The winner's milestone is accepted and the escrow pays
out on a pull, not a push. Check the balances you noted in the cast table — they should now tell
the story on their own.

---

# Run 2 — the gate

The part the project is named for. A second tender, published **with the Concordium gate on**.

### Scene 1. One supplier proves they may bid

*Supplier A, in the browser, with the Concordium Wallet for Web on Testnet.*

Go to `/qualify`, enter Supplier A's **Arc address**, and prove. The wallet shows exactly what is
being asked. The server issues the challenge — a proof whose challenge the holder chose would show
only that they once held a credential, not that they are answering this tender now.

What this establishes is narrower than it looks, and the page says so: an identity provider checked
documents and has not revoked the credential. It is not evidence that a company trades, is solvent,
that the signer may contract for it, or of any sanctions check. **On testnet the issuer attests
without checking anything at all.**

### Scene 2. Supplier B does not

Deliberately. Leave B unqualified.

### Scene 3. Both try to bid

```bash
RFQ_ID=<id2> ./script/v2-demo.sh testnet commit
```

**A is accepted. B is refused on chain** — `_screenBidder` calls `requireQualified` before anything
else, and `contracts/src/rfq/SealedBid.sol:127` checks the invitation separately from the
qualification, so neither substitutes for the other.

That refusal is gate G3, and it is the thing worth capturing on video: not that a qualified bidder
succeeds, but that an unqualified one cannot, with no way around it from the application.

This run stops here. With one Concordium identity you cannot reach two revealed bids on a gated
tender, and the policy will not award on one. That is the system being consistent, not a gap.

---

## What to capture while you have it

- Every transaction hash, and the explorer link for each
- The `chain_tenders` row joining your workspace request to its RFQ
- B's refused bid — the error, not just the absence
- The balances before and after

The evidence pages read the chain live rather than reciting a recorded pack, which is better for a
stranger and worse for you in a month: a hash in a document is what lets you re-check a claim after
the testnet has moved on.

## What this does not prove

Worth saying plainly, because the run will feel conclusive and is narrower than it feels.

- **Nothing here is a human-approval step.** Gate G8 asks that AI cannot award, release escrow or
  change criteria. The evaluator is deterministic and the contract holds the line, but the approval
  flow a person would recognise is not built.
- **The tender points at no specification.** `metadataURI` is empty and `metadataHash` commits only
  to the request's id and title.
- **`region` says `"global"` and is not.** Jurisdiction is hard-coded deployment-wide to
  DK/FI/NO/SE, so a tender labelled global admits only Nordic residents. That is gate G11, and it
  is not met.
- **On testnet the qualification gate is defeatable by whoever holds the admin key**, because
  `setQualifierV2` is admin-only and the key holding it is recorded as compromised. Balances are
  zero and this is testnet, but `/evidence` presents that role as what makes the badge's claim true
  without saying so.
- **The buyer stake, deposit, retention and windows are the policy's floors and fixed defaults.**
  They are not a considered commercial position.

## If something goes wrong

**"Published, but not recorded."** The chain took it and the database did not. Money is committed
and the workspace cannot name the tender. The retry sends no transaction — it records the link
again. Take the hash off the page before you leave it.

**A bid reverts with `NotQualified`.** Expected in Run 2 for B. In Run 1 it means the gate is on
when you meant it off; check `requiresConcordium[rfqId]`.

**A bid reverts with `NotInvited`.** The address is not in the invitee list. You either typed a
different address than the one bidding, or invited nobody and expected the tender to be open — it
is open only when the list is empty.

**A reveal is refused.** The revealed price and salt must hash to the commitment exactly. The salt
never leaves the browser that made it; if you have lost it, that bid cannot be revealed, and the
deposit is forfeit by design.

**Nothing happens at a deadline.** Every wait here is chain time. Compare `block.timestamp`, not
your laptop clock.
