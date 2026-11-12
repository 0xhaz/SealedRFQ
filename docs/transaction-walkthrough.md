# Publishing a tender on Arc testnet, start to finish

This is the first time any of this code sends a transaction. Every test for the publish flow runs
without a chain — the receipt, the policy floors and the clock are all injected — so what follows
is the first real contact. Expect to find something. That is the point of doing it deliberately
rather than during a demo.

It spends testnet USDC from your own wallet. Nothing here touches mainnet.

Everything below was read from Arc testnet while writing this, so the numbers are live rather than
remembered.

## What you are about to do

Publish a workspace request as a tender on `QualifiedRFQRegistryV2`, and record in Postgres which
on-chain RFQ it became. At the end, a stranger can follow the tender from the audit page to the
chain, which is the claim the whole project rests on.

Two things leave your wallet in one transaction: the **budget** and your **buyer stake**. The stake
is the policy's floor, currently **500 bps — 5% of the budget**. A 2 USDC budget therefore escrows
2.10 USDC.

## Before you start

**You cannot rehearse this locally.** V2 is registered for chain 5042002 only
(`apps/web/lib/v2/arcEvidence.ts`), so on a local anvil the publish panel reports no registry and
nothing happens. `pnpm local` will not exercise this path.

**1. Wallet and network.** MetaMask, with Arc testnet:

| | |
|---|---|
| Network name | Arc Testnet |
| RPC | `https://rpc.testnet.arc.io` |
| Chain ID | `5042002` |
| Currency symbol | `USDC` |
| Explorer | `https://explorer.testnet.arc.io` |

**2. Funds — and one thing worth understanding first.** On Arc, USDC is both the gas token and the
settlement asset. The native balance and the ERC-20 at `0x3600000000000000000000000000000000000000`
are **the same money shown two ways**: 18 decimals natively, 6 decimals through the token. They are
not two balances. Checked against your admin address while writing this:

```
native (18d):  2898610878338709992
ERC-20 (6d):         2898610          →  both are 2.898610 USDC
```

Check your own, substituting your wallet address:

```bash
arc-cast balance 0xYOUR_ADDRESS --rpc-url https://rpc.testnet.arc.io
arc-cast call 0x3600000000000000000000000000000000000000 \
  'balanceOf(address)(uint256)' 0xYOUR_ADDRESS --rpc-url https://rpc.testnet.arc.io
```

You need budget + 5% + a little for gas. **Start with a 1 USDC budget**, which escrows 1.05 USDC.
There is no reason to risk more on a path that has never run.

**3. The services.** Dev server on `http://localhost:3111`, Postgres up, and — if you want the
membership webhook working — the Clerk relay:

```bash
clerk webhooks listen --token c_FzFRChjNC2 --forward-to http://localhost:3111/api/clerk/webhook
```

**4. You must be an organisation admin.** Publishing commits money, so the page requires
`org:admin` and the server action re-checks it. A member is redirected to their inbox.

**5. The Concordium gate, if you plan to use it.** Live right now:

```
isFresh: true    currentPeriod: 273    latestPeriod: 273    periodsBehind: 0
```

`isFresh` is the one that matters. `periodsBehind` can read 0 while the gate is shut — that was a
real monitoring bug, fixed, and worth knowing because the two are not interchangeable.

## The walkthrough

**Step 1 — create an RFQ, not an RFI.** `/app/<org>/requests/new`, and choose "RFQ, binding" in the
Type field. The form defaults to RFI, and an RFI is refused at publish: it gathers information and
binds nobody, so it is not a funded tender. Converting an RFI produces a separate RFQ.

**Step 2 — open it.** A new request is created as `draft`, and only an `open` request can be
published, so that the tender on chain and the request suppliers can answer are the same thing. On
the request page, press the button that moves it to open.

**Step 3 — go to the publish page.** `/app/<org>/requests/<id>/publish`, or the "Publish this
request" button on the request page. The page reads the policy floors and the chain's clock live
before offering you anything.

**Step 4 — connect, and check the network.** The page uses your injected wallet. If MetaMask is on
another chain it will offer to switch; accept, or the transaction goes to the wrong place.

**Step 5 — fill in the tender.** Budget `1`. Read the deadlines it proposes — they are built from
*chain* time, not your computer's clock, deliberately: a laptop clock minutes out would otherwise
set a closing date the chain has already passed, and the only symptom is a refusal you cannot
explain.

**Step 6 — sign.** You will see a permit signature and then the transaction itself. The permit is
what lets the registry pull the USDC without a separate approval. Read the amounts in MetaMask
before approving: budget plus stake, in USDC.

**Step 7 — wait for the receipt.** The RFQ id is decoded from the `RFQCreated` event in the
receipt, filtered to this registry and your address, and refused if there is no match or more than
one. It is never read from `rfqCount()` — two buyers in one block would record a link pointing at
someone else's tender.

**Step 8 — the link is recorded.** The page records which RFQ the request became and sends you back.

## Verify it worked

Three places should now agree.

**On chain** — substitute the RFQ id the page showed you:

```bash
arc-cast call 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c \
  'getRFQ(uint256)((address,uint8,bool,bool,bool,uint64,uint64,uint64,uint128,uint128,uint128,bytes32,bytes32,bytes32,bytes32,uint16,uint32,uint32,uint32,uint8,uint32,uint32,uint128,uint128,address,uint128,bytes32))' \
  <RFQ_ID> --rpc-url https://rpc.testnet.arc.io
```

The first field is the buyer: it should be your address.

**In Postgres:**

```bash
docker exec -i sealedrfq-pg psql -U sealedrfq -d sealedrfq \
  -c "SELECT request_id, rfq_id, tender_id, tx_hash, recorded_at FROM chain_tenders;"
```

**In the application:** the audit page, which until now could only show deployment-level evidence —
these contracts exist at these addresses — and should now name your tender.

## What will look wrong, and is not

**The tender is briefly ungated.** Between `createRFQ` and the call that sets `requireConcordium`,
the tender accepts bids without the Concordium check. That is the contract's design, surfaced in
the UI rather than hidden. Closing it needs a contract change and a redeploy.

**The tender points at no document.** `metadataURI` is empty and `metadataHash` commits only to the
request's id and title. A real tender would commit to the specification; this one does not yet.

**`rubricHash` is a placeholder.** No rubric document exists on a request, so the value is
documented as a placeholder rather than a commitment to published criteria.

**`region` is `"global"` — and it is not.** The jurisdiction proof is hard-coded deployment-wide to
DK/FI/NO/SE, so a tender labelled global admits only Nordic residents. This is gate G11 and it is
not met.

**You cannot publish the same request twice to this registry.** The second attempt is refused
before your wallet opens. It used to be allowed with a warning, which escrowed a second budget
against a tender nothing could record. Publishing to a *different* registry is still how a mistaken
tender is superseded.

## If it fails

**"Published, but not recorded."** The transaction succeeded and the database write did not. Your
money is committed and the workspace does not know which tender it is. The retry sends no
transaction — it only records the link again. Take the hash from the page before leaving it.

**The id could not be read.** The transaction succeeded but no matching `RFQCreated` event was
found. Nothing is recorded, and the page hands you the hash. Look at the receipt in the explorer
before trying anything else.

**The gate transaction failed.** The RFQ exists and is open but ungated, recorded with a null
tender id and described as "open but not gated" rather than as a Concordium-gated tender.

**It reverted.** Check the stake floor is still 500 bps and that your balance covers budget + stake
+ gas. Remember it is one balance, not two.

## Afterwards

Capture the transaction hash and the explorer link while you have them. The evidence pages read
live rather than reciting a recorded pack, but a hash in a document is what lets someone check your
claim a month from now.

One caveat about the evidence page while you are there: it presents the `EVALUATOR` role as what
makes the badge's claim true, and the key holding `DEFAULT_ADMIN_ROLE` over that stack on testnet is
one the workplan records as compromised. `setQualifierV2` is admin-only, so on testnet the gate is
defeatable by whoever holds that key. Balances are zero and this is testnet, but the page does not
say it, and a judge reading it would not know.
