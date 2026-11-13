# Publishing a tender on Arc testnet, start to finish

This is the first time any of this code sends a transaction. Every test for the publish flow runs
without a chain — the receipt, the policy floors and the clock are all injected — so what follows
is the first real contact. Expect to find something. That is the point of doing it deliberately
rather than during a demo.

It spends testnet USDC from your own wallet. Nothing here touches mainnet.

Everything below was read from Arc testnet while writing this, so the numbers are live rather than
remembered.

## What you are about to do

Assemble a document pack, publish it, publish the request behind it as a tender on
`QualifiedRFQRegistryV2`, and record in Postgres which on-chain RFQ it became. At the end, a
stranger can follow the tender from the audit page to the chain, and from the chain's
`metadataHash` back to the documents suppliers were asked to price, which is the claim the whole
project rests on.

**The pack is not optional and it comes first.** Publishing to chain is refused outright for a
request with no published pack — `buildCreateParams` returns `ok: false` with the `NO_PACK`
sentence and the page withholds the signing control and links you to the pack page instead
(`apps/web/lib/v2/publishParams.ts:374`, `:484`). The order is: create the request → add documents
to the pack → **publish the pack** → publish to chain.

Two things leave your wallet in one transaction: the **budget** and your **buyer stake**. The stake
is the policy's floor, currently **500 bps — 5% of the budget**, read live from
`ProcurementPolicy` while writing this. A 2 USDC budget therefore escrows 2.10 USDC.

## Before you start

**You cannot rehearse this locally.** V2 is registered for chain 5042002 only
(`apps/web/lib/v2/arcEvidence.ts:58`), so on a local anvil the publish panel reports no registry and
nothing happens. `pnpm local` will not exercise this path. `NEXT_PUBLIC_ARC_CHAIN_ID` is unset in
`apps/web/.env.local`, so the app defaults to 5042002 and the dev server on 3111 is already pointed
at testnet — "test it locally first" means *this* server against *that* chain, not a local chain.
A build for 31337 would resolve no V2 at all and the page would say so.

The pack half, on the other hand, rehearses locally perfectly well: assembling and publishing a
pack touches Postgres only. Nothing leaves your wallet until the publish page does.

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
native (18d):  2896135678338709992
ERC-20 (6d):         2896135          →  both are 2.896135 USDC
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

**5. The Concordium gate, if you plan to use it.** Read from
`ConcordiumEpochRegistry` (`0xf5c335a603193ca5CBb93b6362510d022F264EA6`) while writing this:

```
isFresh: true    currentEpoch: 6594    currentPeriod: 274    latestPeriod: 274    periodsBehind: 0
```

**Do not trust that line — read it again yourself before you need the gate.** The committee must be
re-registered every reward period, which is 24 hours, and the registry is fail-closed: a period
with no committee refuses every certificate. The deployment note at
`contracts/deployments/5042002-v2.json` says exactly that.

```bash
arc-cast call 0xf5c335a603193ca5CBb93b6362510d022F264EA6 'isFresh()(bool)' \
  --rpc-url https://rpc.testnet.arc.io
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

**Step 3 — assemble the document pack.** `/app/<org>/requests/<id>/pack`, or "Assemble the document
pack" on the request page. Add at least one document — a pack with none cannot be published
(`packages/db/src/packs.ts:581`). Each document is filed as `reference`, `returnable` or `process`.
Nothing is committed yet; this is a draft set you can add to and supersede freely. The pack page is
open to the owning admin whatever the request's status, so if you prefer to assemble before opening
the request, that works too — only the *chain* publish needs an `open` request.

**Step 4 — publish the pack, and choose the closing date here.** The publish form on that page asks
for **one date: "Bidding closes"**. That is the tender's bid deadline. It is stored as an instant,
hashed into the version's manifest root along with the documents and the rubric, printed on the
public pack page, and handed to the contract as `bidDeadline` when you publish to chain. You will
tick an acknowledgement that publishing fixes those documents, that date and the rubric as one
hash. There is no unpublish.

This is the step most likely to catch you out, so it is worth saying flatly: **the closing date is
chosen now, not when you publish the tender.** It used to be typed a second time on the publish
form, where the contract's value came from, so a pack could say the 30th while the registry
enforced the 20th. The field was removed rather than validated (`apps/web/lib/deadlines.ts`, the
`Deadlines` comment).

**Step 5 — go to the publish page.** `/app/<org>/requests/<id>/publish`, or the "Publish this
request" button on the request page. The page reads the policy floors, the chain's clock and the
pack's current version live before offering you anything. If you skipped step 4 it will not offer
you a wallet at all — it says the request has no published pack and links you back.

**Step 6 — connect, and check the network.** The page uses your injected wallet. If MetaMask is on
another chain it will offer to switch; accept, or the transaction goes to the wrong place.

**Step 7 — fill in the tender.** Budget `1`. Three things to read rather than skim:

- **"Bidding closes" is shown, not asked.** It is the pack's date, with the version ordinal beside
  it, and there is no input. If it is wrong, the fix is an addendum on the pack page — and only
  while the tender is not yet on chain.
- **Two dates you do type:** when revealing closes, and the award deadline. Both are checked against
  *chain* time rather than your computer's clock, and both must fall after the pack's closing date.
  A laptop clock minutes out would otherwise set a date the chain has already passed, and the only
  symptom is a refusal you cannot explain. The presets offset from the pack's date, not from now.
- **Invitees are addresses you type.** Leave the field empty and the tender is open to any address.
  Because every request this application creates is invite-only in the workspace, publishing with
  an empty list makes you tick a second box confirming a public tender is intended
  (`publishParams.ts:557`).

**Step 8 — sign.** You will see a permit signature and then the transaction itself. The permit is
what lets the registry pull the USDC without a separate approval. Read the amounts in MetaMask
before approving: budget plus stake, in USDC.

**Step 9 — wait for the receipt.** The RFQ id is decoded from the `RFQCreated` event in the
receipt, filtered to this registry and your address, and refused if there is no match or more than
one. It is never read from `rfqCount()` — two buyers in one block would record a link pointing at
someone else's tender.

**Step 10 — the link is recorded.** The page records which RFQ the request became and sends you
back. It also re-checks that the root it committed is still the pack's current version: if an
addendum landed while the form was open, it says the tender committed to a superseded version
rather than leaving you to find out later.

## Verify it worked

Four places should now agree.

**On chain** — substitute the RFQ id the page showed you:

```bash
arc-cast call 0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c \
  'getRFQ(uint256)((address,uint8,bool,bool,bool,uint64,uint64,uint64,uint128,uint128,uint128,bytes32,bytes32,bytes32,bytes32,uint16,uint32,uint32,uint32,uint8,uint32,uint32,uint128,uint128,address,uint128,bytes32))' \
  <RFQ_ID> --rpc-url https://rpc.testnet.arc.io
```

The first field is the buyer: it should be your address.

**In Postgres** — and the pack version's root is the thing to compare, because that is what the
tender commits to:

```bash
docker exec -i sealedrfq-pg psql -U sealedrfq -d sealedrfq \
  -c "SELECT request_id, rfq_id, tender_id, tx_hash, recorded_at FROM chain_tenders;"

docker exec -i sealedrfq-pg psql -U sealedrfq -d sealedrfq \
  -c "SELECT request_id, ordinal, manifest_root, deadline_at, published_at
      FROM pack_versions ORDER BY request_id, ordinal;"
```

The `manifest_root` of the highest ordinal should equal `metadataHash` in the `getRFQ` tuple above,
and `deadline_at` should equal its `bidDeadline`.

**In the application:** the audit page, which until now could only show deployment-level evidence —
these contracts exist at these addresses — and should now name your tender.

**With no account at all:** `http://localhost:3111/tender/<request-id>` — the public pack page. It
serves a reader with no session on two terms together: the request is not invite-only, and a
version is published (`app.pack_is_public`, migration `0026`). Every request this application
creates is invite-only, so **for your own test tender this will be a 404, and that is the gate
working rather than a broken page.** To see the surface at all, exercise it against a request that
is not invite-only; there is seeded data for both cases, and checked against the running dev server
while writing this, `/` is 200, an open seeded tender is 200, an invite-only one with a published
pack is 404, and `/robots.txt` is 200 and disallows `/tender/`.

## What will look wrong, and is not

**The tender is briefly ungated.** Between `createRFQ` and the call that sets `requireConcordium`,
the tender accepts bids without the Concordium check. That is the contract's design, surfaced in
the UI rather than hidden. Closing it needs a contract change and a redeploy.

**`metadataURI` is empty, and that is honest silence rather than a gap.** `metadataHash` is not
empty and no longer commits to the tender's own name: it is the pack version's manifest root — one
hash over the effective documents, the closing date and the rubric. The *address* is the part that
can be absent, for two distinct reasons, and the publish page names which one applied before you
sign:

- **The request is invite-only.** Its pack page serves nobody — not even an invited supplier, who
  reads the pack inside the workspace — so there is no public url to advertise. Checked first,
  because it is the stronger absence: configuring a host would not make that page serve anyone.
- **`NEXT_PUBLIC_SITE_URL` is unset.** `metadataURI` goes into contract storage as an absolute url,
  and this code refuses to guess a host rather than write a relative path or a localhost address
  into immutable state.

Both are true of the dev server today: every request the application creates is invite-only, and
`NEXT_PUBLIC_SITE_URL` is not set in `apps/web/.env.local`. **So a tender you publish from this
server commits the root and no url.** An empty url says "ask the buyer for the pack"; a wrong one
would be a false statement about a funded tender, which is worse.

**`rubricHash` is a real commitment now, not a placeholder.** It is
`hashScoringRubric(STANDARD_RUBRIC)` — the hash of the criteria the scorer actually applies — both
in the `createRFQ` params and inside the pack version's manifest root. A published tender used to
commit a rubric hash the evaluator could never reproduce, so it could be bid on and revealed and
never awarded. What is still fair to say is that the rubric is a fixed standard one rather than
criteria this buyer chose.

**`region` is `"global"` — and it is not.** The jurisdiction proof is hard-coded deployment-wide to
DK/FI/NO/SE, so a tender labelled global admits only Nordic residents. This is gate G11 and it is
not met.

**You cannot publish the same request twice to this registry.** The second attempt is refused
before your wallet opens. It used to be allowed with a warning, which escrowed a second budget
against a tender nothing could record. Publishing to a *different* registry is still how a mistaken
tender is superseded.

**The closing date is now final, and nothing moves it.** Once a `chain_tenders` row exists for the
request, an addendum that moves the deadline is refused — the registry fixes `bidDeadline` at
creation and nothing afterwards changes it, so an extension the contract will not honour would be a
false statement published with the pack's own authority
(`ON_CHAIN_DEADLINE_FIXED`, `packages/db/src/packs.ts:368`). **Documents and the rubric still
travel as an addendum, as normal** — only the date is frozen. Get this date right at step 4; after
step 10 no control here and no call on the registry will move it.

**There is no cancel control in this application.** `cancelRFQ` has no caller in `apps/web`, so
withdrawing a tender is a transaction you send yourself from the buyer's wallet against the
registry — and the contract refuses it once a single bid has been committed
(`if (r.status != Status.Open || r.commitCount != 0) revert CannotCancel();`,
`contracts/src/rfq/RFQRegistry.sol:79`). A successful cancel *credits* the escrow back rather than
transferring it, so it takes a second call, `withdraw()`, to reach your wallet.

## Worth exercising while you are in here

None of this costs a transaction, and none of it existed when this document was first written.

**The pack page**, `/app/<org>/requests/<id>/pack`. Four instruments live there: assembling
documents, publishing the version, issuing a numbered addendum, and answering and disclosing
clarifications. Try the refusals as well as the happy path — a `fundamental` tier is refused as a
new tender rather than an amendment, a `clarification` tier is refused as minting no version, and an
addendum that moves nothing is refused because every stored row is material.

**The public pack page**, `/tender/<request-id>`, readable with **no account** on the two terms
above. This is the surface that makes the on-chain `metadataHash` checkable by a stranger.

**The download route**, `/tender/<request-id>/download/<document-id>`. One warning, because it is
not what a reader expects from a GET: **a GET here writes a row** into `pack_downloads` — a table
with no UPDATE and no DELETE path through the application — recording who took the documents,
because that is who an addendum must reach. A `HEAD` answers the same headers and logs nothing, and
is exported for exactly that reason. If you are probing rather than downloading, use `HEAD`.
`robots.txt` disallows `/tender/` so a crawler cannot forge that provenance.

## Two limits worth stating plainly

Neither is a bug to go and find, and both will be the first things a careful reader asks about.

**There is no supplier-facing UI for any of this.** `acknowledgePack` and `askClarification` exist
in `packages/db` with tests and with row-level security written for them, and nothing in `apps/web`
calls either. So a supplier cannot acknowledge a pack version or ask a clarification anywhere in
the product — the buyer's side of the register is built and the asker's side is not. And on an
**open** tender nobody could ask even once that screen exists: the INSERT policy requires
`app.invited_to_request(request_id)` (migration `0024`), while the public pack page serves readers
on `invite_only = false` (migration `0026`), so the reader who can see the pack is precisely the one
the policy will not let question it.

**`invite_only` is frozen once a pack version exists** — in one direction. Migration `0027` refuses
the `false → true` move, because that would be a one-UPDATE retraction of a published public
record. So a published open tender cannot be made invited again. There is also no control anywhere
to set the flag either way: `createRequest` defaults it to `true` and nothing in the application
passes anything else.

## If it fails

**"This request has no published document pack."** Not a failure — you are at step 5 without having
done step 4, and the page links you back. Nothing was sent, and nothing was spent.

**"This pack's closing date has already passed."** The pack's `deadline_at` is now in the past, so
bidding would close before the tender existed and the contract would refuse it. The fix is not on
the publish form, because the date is not on the publish form: issue an addendum extending it on
the pack page — which works only while the request has no `chain_tenders` row — then come back. If
it looks wrong, this device's clock may differ from the network's.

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

Capture the transaction hash and the explorer link while you have them — and the pack version's
`manifest_root`, which is the one value that makes the documents checkable afterwards. The evidence
pages read live rather than reciting a recorded pack, but a hash in a document is what lets someone
check your claim a month from now.

One caveat about the evidence page while you are there: it presents the `EVALUATOR` role as what
makes the badge's claim true, and the key holding `DEFAULT_ADMIN_ROLE` over that stack on testnet is
one the workplan records as compromised. `setQualifierV2` is admin-only, so on testnet the gate is
defeatable by whoever holds that key. Balances are zero and this is testnet, but the page does not
say it, and a judge reading it would not know.
