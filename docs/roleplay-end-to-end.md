# Roleplay: one tender, start to finish

> ## One thing to do before you spend anything. Read this first.
>
> **Your next tender lands on an occupied id.** V1 and V2 share one `SealedRFQAdapter`
> (`0xD63Be85613D24701678978AF208d72E38025d34c`), keyed by RFQ id alone. V1 awarded ids **1, 2 and
> 6**; V2's `rfqCount()` reads **1**, so the next one it creates is **id 2** — and `award` reverts
> with `AlreadyStarted(2)` from inside the adapter. Verified against the live chain while writing
> this: `getEngagement` returns a buyer for ids **1, 2 and 6**, and the zero address for 3, 4, 5, 7
> and 8. Both the lifecycle script and its wrapper refuse before any money moves, so you cannot hit
> this by accident.
>
> Ids 2 and 6 are held by `0x0E128580d848fB51849ab6564467A9BA79B4820c` — the sweeper address below
> that you must never fund. That is *why* those two ids are occupied.
>
> Step past it first, with a throwaway tender that becomes id 2. **This now costs more than it used
> to, because a tender with no published pack is refused before your wallet opens.** The throwaway
> needs its own pack:
>
> 1. New RFQ request, then open it.
> 2. On its **document pack** page, upload one document — any file; a one-line text file is enough,
>    a pack with no documents cannot be published.
> 3. Publish the pack with any closing date comfortably in the future.
> 4. Publish to Arc with a small budget — `0.1` — and the **Concordium gate off**, which saves one
>    transaction.
> 5. Cancel it while it has no bids, then withdraw:
>
> ```bash
> arc-cast send 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c 'cancelRFQ(uint256)' 2 \
>   --private-key "$BUYER_PK" --rpc-url https://rpc.testnet.arc.io
>
> # cancelRFQ CREDITS the escrow back, it does not transfer it. This is the call that pays you.
> arc-cast send 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c 'withdraw()' \
>   --private-key "$BUYER_PK" --rpc-url https://rpc.testnet.arc.io
> ```
>
> So the real cost is: a few minutes of pack work, gas on three transactions, and **0.105 USDC**
> (0.1 budget + the 5% stake) at risk until `withdraw()` returns it. There is no cancel control in
> the application — `cancelRFQ` has no caller in `apps/web` — so that `cast send` is the only route,
> and it is refused once any bid is committed, which is why you do it before anybody bids.
>
> The real tender is then id 3 and awardable. The lasting fix is a separate adapter for V2, which
> means a redeploy — and a redeploy of `ConcordiumQualifier` would destroy every qualification
> record, so the throwaway id costs less.
>
> **Three earlier blockers are fixed** and the scenes below now hold. A published tender used to
> commit a rubric hash the evaluator could never reproduce, so it could be bid on and revealed and
> never awarded; it now commits the hash of the criteria the scorer actually applies. `/qualify`
> used to hard-code tender 1, so nobody could qualify for anything else; it takes the tender from
> the query string now — `/qualify?tender=3`. And a tender used to commit to no documents at all;
> it now commits to its published pack, which is the change that adds Scene 1b below and takes a
> field off Scene 2's form.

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
| **Northwind** (buyer) | `BUYER_PK` | 3.15 USDC for Run 1, plus 0.105 for the throwaway, plus Run 2's budget and stake, plus gas |
| **Suppliers A and B** | `SUPPLIER_1_PK`, `SUPPLIER_2_PK` | 0.15 USDC each + gas |
| **Supplier C** (spare) | `SUPPLIER_3_PK` | only if you want a third bid |
| **Evaluator / awarder** | `EVALUATOR_PK`, `AWARDER_PK` | gas only |

Those names are the ones in `.env.testnet`. **Every key in that file is compromised** and is fine
for testnet and for nothing else. If you would rather not reuse them, generate fresh ones and
override the same variable names — nothing in the scripts cares which key is behind a name.

**Never fund `0x0E128580d848fB51849ab6564467A9BA79B4820c`.** It is EIP-7702 delegated to a sweeper
and anything sent there is gone.

The buyer needs 3.15 for Run 1, plus 0.105 for the throwaway tender in the box above, plus Run 2's
budget and stake, plus gas. Checked while writing this, the buyer
(`0x3a9a536533fb2e33E0a6F6254B88065F6351C88E`) held **8.372780 USDC** — comfortable, and worth
re-reading rather than assuming, because gas comes out of the same balance.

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

### Scene 1b. Northwind writes down what it is actually buying

*Buyer, in the browser. No wallet, no chain, no money — and no tender without it.*

**Assemble the document pack** on the request page, or go straight to
`/app/<org>/requests/<id>/pack`. This scene did not exist in the earlier roleplay and it is now the
one that makes the rest of the story true: a tender commits to its pack, so a request with no
published pack is refused at the publish page before your wallet opens.

Upload what a bidder would price against — the specification as `reference`, a pricing sheet as
`returnable`, the conditions as `process`. For a first run one small file in each kind is plenty;
one file of any kind is the minimum, because a pack with no documents cannot be published.

Then **publish the pack**, and this is where you set **the closing date**. One date, "Bidding
closes", and it is the tender's bid deadline: it is hashed into the version's manifest root
alongside the documents and the rubric, it is what the public pack page prints, and it is what the
registry will enforce. Pick something far enough out that Scene 3 has room and close enough that
Scene 4 does not mean waiting a day — an hour or two is comfortable for a run you are doing in one
sitting.

Note what you have just done, because it is final: publication fixes those documents, that date and
the scoring rubric as one hash. There is no unpublish. After this, a change is a numbered addendum.

### Scene 2. Northwind publishes it

*Buyer, in the browser, signing twice.*

Open **Publish this request**. Set the budget to `3`. Paste Supplier A's and Supplier B's
**addresses** into the invitee field.

> **There is no bid deadline on this form any more, and do not go looking for one.** "Bidding
> closes" is displayed, with the pack version's ordinal beside it, and it has no input: it is the
> date you set in Scene 1b. It used to be typed here *as well*, and the value the contract enforced
> was this one — so a buyer could publish a pack closing on the 30th and escrow a tender that
> refused bids after the 20th, with the page saying one date, the contract enforcing the other, and
> nothing comparing them. The field was removed rather than validated, because a comparison still
> leaves the same date typed twice. You still type two dates: when revealing closes and the award
> deadline, both of which must fall after the pack's closing date.

> Invitees are addresses you type, not the organisations you invited in the workspace. The two
> lists are deliberately not joined: an invited organisation's wallet belongs to that organisation,
> and row-level security will not show it to you. The comment at `lib/v2/publishParams.ts:14` says
> so. **Leave the field empty and the tender is open to anyone** — which is a legitimate choice,
> and not the one to make on your first run. Because every request this application creates is
> invite-only in the workspace, an empty list makes you tick a second box confirming that a public
> tender is intended, rather than publishing a workspace-private request to the world by default.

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

# the pack the tender committed to
docker exec -i sealedrfq-pg psql -U sealedrfq -d sealedrfq \
  -c "SELECT request_id, ordinal, manifest_root, deadline_at FROM pack_versions ORDER BY ordinal;"
```

and the **Audit** page, which until this moment could only say the contracts exist, and should now
name your tender.

The `manifest_root` of the highest ordinal is what went on chain as `metadataHash`, and its
`deadline_at` is what went on as `bidDeadline`. Those two equalities are the new thing this run
proves, and they are what let a stranger check afterwards what suppliers were asked to price.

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

*Suppliers, after the bid deadline passes in chain time — the date you set on the pack in Scene 1b,
which is the only closing date this system has.*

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

The part the project is named for. A second tender, published **with the Concordium gate on** — and
with its own document pack, assembled and published exactly as in Run 1 Scene 1b, because the
refusal applies to every tender and not only the first.

### Scene 0. Check the gate is actually open before you spend anything

The committee must be re-registered every reward period, which is **24 hours**, and
`ConcordiumEpochRegistry` is **fail-closed**: a period with no committee refuses every certificate,
so a stale registry turns Run 2 into two refused bids and proves nothing. It was fresh while this
was written — `isFresh true`, `currentEpoch 6594`, `currentPeriod 274`, `periodsBehind 0` — which
tells you nothing about today. Read it yourself:

```bash
arc-cast call 0xf5c335a603193ca5CBb93b6362510d022F264EA6 'isFresh()(bool)' \
  --rpc-url https://rpc.testnet.arc.io
```

`isFresh` is the one that matters. `periodsBehind` can read 0 while the gate is shut — that was a
real monitoring bug, fixed, and the two are not interchangeable.

### Scene 1. One supplier proves they may bid

*Supplier A, in the browser, with the Concordium Wallet for Web on Testnet.*

Go to **`/qualify?tender=<the RFQ id>`** — the id matters, because the proof is bound to that one
tender and the server refuses it for any other. Enter Supplier A's **Arc address** and prove. The wallet shows exactly what is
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
- The `pack_versions` row — `manifest_root` and `deadline_at` — beside the `metadataHash` and
  `bidDeadline` in `getRFQ`. This pair is what makes the documents checkable later
- B's refused bid — the error, not just the absence
- The balances before and after

The evidence pages read the chain live rather than reciting a recorded pack, which is better for a
stranger and worse for you in a month: a hash in a document is what lets you re-check a claim after
the testnet has moved on.

## Worth exercising while you are in there

Three surfaces that cost no transaction and that neither this document nor the walkthrough used to
mention.

**The pack page**, with all four of its instruments: assembling documents, publishing the version,
issuing a numbered addendum, and answering and disclosing clarifications. The refusals are as
informative as the happy path — a `fundamental` tier is refused as a new tender rather than an
amendment, a `clarification` tier is refused as minting no version, and an addendum that moves
nothing is refused outright.

**The public pack page**, `/tender/<request-id>`, readable with **no account at all**. It serves a
sessionless reader only when the request is not invite-only *and* a version is published. Since
every request this application creates is invite-only, your own run's tender will 404 there — that
is the gate working, not a broken page — so exercise it against a request that is not invite-only.
Checked against the dev server while writing this: `/` 200, an open seeded tender 200, an
invite-only one with a published pack 404, `/robots.txt` 200 and disallowing `/tender/`.

**The download route**, `/tender/<request-id>/download/<document-id>` — with one warning, because
it is not what a GET usually does. **A GET here writes a row** into `pack_downloads`, recording who
took the documents, because that is who an addendum must reach; the table has no UPDATE and no
DELETE path through the application. `HEAD` answers the same headers and logs nothing, and is
exported for precisely that reason. Probe with `HEAD`, download with `GET`, and know which you are
doing.

## What this does not prove

Worth saying plainly, because the run will feel conclusive and is narrower than it feels.

- **Nothing here is a human-approval step.** Gate G8 asks that AI cannot award, release escrow or
  change criteria. The evaluator is deterministic and the contract holds the line, but the approval
  flow a person would recognise is not built.
- **The tender does point at a specification now — but it carries no address to it.**
  `metadataHash` is the pack version's manifest root: the effective documents, the closing date and
  the rubric in one hash. `metadataURI` is an absolute url to `/tender/<request-id>` where that is
  readable without an account, and **empty for two distinct reasons**: the request is invite-only,
  so its pack page serves nobody and a host would not change that; or `NEXT_PUBLIC_SITE_URL` is
  unset, so the code refuses to guess a host rather than write a relative path or a localhost
  address into immutable storage. Both apply to the dev server today — every request this
  application creates is invite-only, and that variable is not set in `apps/web/.env.local` — so a
  tender published from it **commits the root and no url**. That is honest silence, not a defect:
  an empty url says "ask the buyer for the pack", a wrong one would be a false statement about a
  funded tender.
- **There is no supplier-facing UI for any of the new scope.** `acknowledgePack` and
  `askClarification` exist in `packages/db`, with tests and with row-level security written for
  them, and nothing in `apps/web` calls either. A supplier cannot acknowledge a pack version or ask
  a clarification anywhere in the product; the buyer's side of the register is built and the
  asker's side is not. And on an **open** tender nobody could ask even once that screen exists: the
  INSERT policy requires `app.invited_to_request` (migration `0024`) while the public pack page
  admits readers on `invite_only = false` (migration `0026`), so the reader who can see the pack is
  exactly the one the policy will not let question it.
- **A published tender's closing date is final, and `invite_only` is frozen.** Once a
  `chain_tenders` row exists, an addendum moving the deadline is refused — the registry fixes
  `bidDeadline` at creation, so an extension the contract will not honour would be a false
  statement published with the pack's authority. Documents and the rubric still travel as an
  addendum normally; only the date is frozen. Separately, migration `0027` refuses the
  `false → true` move on `invite_only` once a pack version exists, so a published open tender cannot
  be made invited again.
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
your laptop clock. And the bidding deadline is the pack's `deadline_at`, not anything typed on the
publish form.

**The publish page offers no wallet, only "this request has no published document pack."** Scene 1b
has not been done, or its pack was assembled and never published. The link on that notice goes
where you need to go. Nothing was sent and nothing was spent.

**"This pack's closing date has already passed."** You set it too close in Scene 1b, or this
device's clock differs from the network's. The fix is not on the publish form, because the date is
not on the publish form: issue an addendum extending it on the pack page, then come back — and that
works only while the request has no `chain_tenders` row. Once the tender is on chain the closing
date cannot be moved by anyone, by any route.

**You want to pull a tender back.** There is no control for it here. `cancelRFQ` has no caller in
`apps/web`, so it is a transaction you send from the buyer's own wallet, the contract refuses it
once a single bid has been committed, and a successful cancel *credits* the escrow rather than
transferring it — `withdraw()` is the call that returns the money. The commands are in the box at
the top of this document.
