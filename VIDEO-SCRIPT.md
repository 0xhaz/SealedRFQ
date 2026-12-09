# SealedRFQ — three-minute demo script

A recording script: spoken dialogue on the left of each beat, what to have on screen beside it.
Read it aloud once before recording — the timings assume roughly 150 words a minute, and the whole
thing is about 450 words, which leaves air.

Everything described here is live on **https://www.sealedrfq.com** against **Arc testnet (chain
5042002)** and **Concordium testnet**. Nothing in this script needs a local server.

---

## Before you press record

**1. Seed state.** Already done. The production database holds ten tenders, and on chain:

| What | Where | Shows |
|---|---|---|
| `lifecycle` — Automated case-packing line, Klang DC | rfq **10** | delivered and paid across three milestones, retention released |
| `bidding` — 1,200 handheld barcode terminals | rfq **11** | open for bids, pack superseded by addendum 1 |
| `qualified` — Controlled-substance cold chain, 14 depots | rfq **13** | Concordium gate armed: an unqualified commit is refused on chain |
| `reveal`, `noaward`, `sounding` | database | public notices anyone can open without an account |

**Which account is which.** You have three organisations in the switcher and they are not
interchangeable. The buyer is your own; both suppliers were created for this fixture
(`packages/db/scripts/seed-demo.mjs`).

| Organisation | Role | Bids from |
|---|---|---|
| **0xhaz's Org** | **Buyer / requestor** — owns every tender in the Inbox | — |
| **Nordwind Logistik AS** | Supplier | `0xC6FD9B17137945b0399a0e923F45056fE107851D` |
| **Baltic Automation Oy** | Supplier | `0x4592DC5fdE2c2D7BDb5570F343c30aC5baA1dF99` |

Three ways to tell at a glance, in increasing order of certainty:

- **The request rows** name their owner. Every row in the Inbox says *0xhaz's Org* beside the title —
  that is the buyer, whoever you happen to be acting as.
- **The "Acting as" panel** at the top of the Inbox is the organisation you are currently acting for.
- **The bid page refuses you outright** when you are the owner. `bidEligibility` checks `isOwner`
  first, before participation, phase or qualification, so a buyer who opens their own tender's bid
  page is told so rather than shown a form that fails later.

Switch to a **supplier** org before any bidding beat, and make sure the wallet selected in MetaMask
is that org's address from the table above. Bidding is decided about the address that commits, not
about your sign-in — the form says so in as many words.

**2. Mint a fresh tender to bid on live.** Its window has to start when *you* sit down, or it will
have lapsed before the browser is open. Run this **immediately** before recording:

```bash
cd packages/db
STATE_FILE=seed-demo-state.prod.json MINUTES=40 STAGE=selfbid node scripts/seed-remote.mjs
```

That gives you forty minutes of bidding on a brand-new tender — enough to record several takes of
the sealing step. It prints the request id; keep the tab open.

**3. Tabs to have ready**, in order of use:

1. `https://www.sealedrfq.com` — the landing page
2. `https://www.sealedrfq.com/tender/e81b4d7b-9547-4455-8425-76c77f4c3c5f` — the
   Concordium-gated notice: public to read, refused at the bid
3. `https://www.sealedrfq.com/qualify` — the Concordium gate
4. The new `selfbid` tender's bid page — signed in
5. `https://www.sealedrfq.com/app/<your-org>/requests/022d3a44-c1ea-49c8-acfa-7fffa0721dda/delivery` — the finished engagement
   (the **invoice** link sits on the last milestone row, and only that row has one — beat 6 says why)
6. `https://www.sealedrfq.com/evidence` — verification

**4. One honest caution before you narrate.** The money is testnet USDC, so an award reads as
`0.425 USDC` rather than a six-figure contract. Don't hide it and don't dwell on it — the line in
beat 6 handles it. Likewise, Concordium **identity provider 0 on testnet attests without checking
anything**. Say "testnet identity", never "verified company", or the claim is false.

---

## 0:00 – 0:18 · The problem

> **SCREEN** — the landing page, scrolling slowly. Pause on **After the award** long enough
> for one milestone to pay out; it animates on its own, and the three milestone chips are
> clickable if you want to hold one.

"Procurement awards are decided in private. The buyer sees every bid before choosing, the scoring
criteria can be reinterpreted afterwards, and a losing supplier is rarely told why. Favouritism and
an honest decision look identical from the outside. The usual fix is an audit trail written by the
same party that made the decision."

---

## 0:18 – 0:40 · A public notice, and who may bid

> **SCREEN** — tab 2, the public notice at `/tender/e81b4d7b-…` (*Controlled-substance cold chain,
> 14 depots*). Signed out, to show it needs no account. Scroll past **What this tender asks for** to
> the panel headed **Before you can bid on this tender**, let the four numbered steps sit on screen
> for a beat, then click the `/qualify` link in step 3.

"SealedRFQ puts the decision somewhere neither party controls. The notice is public — no account,
no login. Bidding is not. On this tender the buyer has required Concordium, so the contract
refuses a bid from any address without a current proof: it reverts with NotQualified, on chain,
before the bid exists. The proof shows only that the person signing satisfies the buyer's
eligibility rule — not their name, not their date of birth, not even which country they're in.
And two wallets belonging to one company collide on the same nullifier, so one company gets one
seat."

---

## 0:40 – 1:12 · The sealed bid

> **SCREEN** — the bid form on the fresh tender, at
> `/app/<supplier-org>/requests/<id>/bid`, **acting as a supplier org**, with that org's wallet
> selected in MetaMask.
>
> A sealed bid is **five gated steps**, not one submit. The form shows only the outstanding one and
> will not offer the next until the current one is done, so rehearse the whole sequence once before
> you record — step 4 in particular stops a presenter who is expecting a single click.
>
> 1. **Accept the terms.** Tick the box under the terms panel. They restate what the escrow
>    contract does, and accepting is a condition of bidding.
> 2. **Enter your price and delivery time**, then seal. The commitment is computed in this browser;
>    nothing has been sent yet.
> 3. **Keep the bid in this browser**, so this device can reveal it later.
> 4. **Download the reveal file.** This is a gate, not a reminder: the transaction is not offered
>    until the file is on disk, because a sealed bid can only be revealed with its exact secret and
>    an unrevealed bid forfeits its deposit. Let the download land on screen — it is a good beat.
> 5. **Send.** The wallet pops **twice** on an ordinary wallet: first an ERC-2612 **permit
>    signature** for the deposit (no gas, no transaction), then the **commit transaction** itself.
>    A company Safe takes a different path — an approval transaction and then the bid, two
>    transactions — and the form says which one you are on before you start.
>
> Land on the confirmation showing the commitment hash.

"Now the bid. The price is hashed in the browser with a random salt that never leaves it. What goes
on chain is the hash and a deposit — the chain records *that* you bid, never *what* you bid. The
buyer cannot see it. Neither can we. And the deposit is what makes it binding rather than a free
option: fail to reveal later and you forfeit it."

---

## 1:12 – 1:38 · Reveal and scoring

> **SCREEN** — the opening page on an already-revealed tender, both prices visible. Then the
> analysis tab showing the rubric hash.

"When bidding closes, each bidder reveals, and the contract checks the price against the hash they
committed to earlier. Only then does anyone see the numbers. The evaluator scores them against a
rubric whose hash was fixed on chain *before* bidding opened — so the criteria cannot be
reinterpreted after the prices are known. It is arithmetic, not a language model, because a score
has to be reproducible by anyone holding the same rubric and the same bids."

---

## 1:38 – 2:02 · The award the contract refuses

> **SCREEN** — the award panel. If you have time, show the refusal list on `/evidence`.

"The evaluator recommends; it does not decide. Its memo is anchored on chain, and the registry then
refuses to award any supplier that memo did not name. The buyer can award the recommended bidder,
or nobody — there is no third option. Over budget, too few bidders, a rubric that doesn't match the
published hash, too much spend concentrated on one supplier: each of those is a refusal from the
contract, not a warning from the interface."

---

## 2:02 – 2:38 · Delivery and the money

> **SCREEN** — the delivery page for the Klang case-packing line. Three milestones, all accepted,
> retention released, engagement **Completed**. Click **invoice** on the last row, let the
> plain-text commercial invoice fill the screen for two or three seconds, then come back.

"Award is where most procurement demos stop, and it's where the interesting part starts. Payment
runs milestone by milestone through ERC-8183 escrow. Here the supplier delivered three times, the
buyer accepted three times, and each acceptance released that milestone's share — thirty, thirty,
forty percent — with five percent held back and paid out at final acceptance. The invoice is
generated from those figures rather than typed: the price, the split and the retention were all
fixed on chain before anyone drew it up, so it restates the contract instead of asserting anything
new. These are testnet amounts, so they're small; the mechanism is the one a real contract would
use. And if the
buyer simply goes quiet past the acceptance window, anyone can trigger the release. A supplier who
delivered cannot be held hostage."

---

## 2:38 – 3:00 · The claim, checkable

> **SCREEN** — `/evidence`. Let the Concordium panel finish its live check so the badge, the
> CIS-8 key binding and the epoch registry are all on screen, then the CCDExplorer link. Finish
> on the landing page.

"The agent doing the scoring has an identity you can check. It's registered in Concordium's
agent registry, it carries the Verified by Concordium badge, and the key that badge binds is the
same key Arc records its decisions from. One key, both chains. Every claim on this page re-runs
against a live Concordium node when you load it, and the links go straight to CCDExplorer. An
audit trail anyone can repeat is worth more than one we wrote about ourselves. SealedRFQ, on Arc
and Concordium."

---

## If a take goes wrong

- **The wallet pops the wrong network.** Arc testnet is chain 5042002. Switch before recording; a
  mid-take network switch costs twenty seconds of silence.
- **The fresh tender lapsed.** Re-run the `STAGE=selfbid` command. A tender keeps the deadline it
  committed to on chain, so there is no extending one after the fact — only minting another.
- **The first page load bounces through `accounts.dev`.** That is Clerk's development-instance
  handshake and it happens once per browser. Load every tab before you record and it will not
  appear in the take.
- **A page shows a superseded-pack warning.** That is the `bidding` tender behaving correctly —
  its on-chain tender commits to pack v1 and an addendum has since published v2. Either explain it
  in one line or use a different tender.
