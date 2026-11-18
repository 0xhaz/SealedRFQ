# Placing a bid

**Status:** design, awaiting review
**The rung the decomposition skipped.** Extends
`2026-11-13-procurement-tender-architecture-design.md`. Depends on sub-project 1, which is built;
sub-project 2 consumes what this produces.

## Why this exists

The five sub-projects were drawn around the steps research found missing — the document pack,
opening and evaluation, award staging, qualification, the settlement record. Bidding was not among
them, because bidding was assumed to exist. It does not.

A supplier can now read a public notice, register their company, download the pack, acknowledge a
version and qualify a seat on a tender. Then they stop, because **there is no surface that places a
bid.** Verified by name against the contract rather than by impression: `commitBid`,
`commitBidWithPermit`, `placeOpenBid`, `revealBid` and `settleDeposit` each have **zero** non-test
callers in `apps/web`, and the only hit for `computeCommitment` is `bidStore.ts`'s own copy of the
preimage. The workspace has fourteen pages, none of them for bidding.

(The first sweep searched for `placeBid`, which exists nowhere — the open-mode entry point is
`placeOpenBid`. A pattern that misses a function is indistinguishable from an absent function, so
the names above are the contract's, read out of `SealedBid.sol`.)

The cause is in sub-project 1's own spec, which records V2's deletions — `BidForm.tsx`
("price, delivery, quote, proposal, **accept-terms**, reveal file"), `RfqActions.tsx` (941 lines,
"the supplier action surface"), `Proforma.tsx` (341 lines). Sub-project 1 restored the **front** of
the supplier journey. Nobody was assigned the act it leads to.

**The libraries survived the surface.** Checked by symbol across `apps` and `packages`, excluding
tests and `dist`: `invoiceNumber`, `buildInvoice`, `renderInvoice`, `generateTerms`, `deriveWork`
and `milestoneLedger` each have **zero** production callers. This is a restoration, not a design.

## What the chain fixes, and will not negotiate

The commitment preimage is exact (`SealedBid.sol:13-26`):

```solidity
keccak256(abi.encode(
    address(this), block.chainid, rfqId, bidder, price, deliverySeconds, proposalHash, salt
))
```

Five consequences the surface must obey.

**The bidder is in the preimage.** A commitment made for one address cannot be revealed by another,
so the wallet that commits is the wallet that must reveal — and under sub-project 4's seat rule it
is also the wallet holding the seat. One address, three roles, no way to split them.

**`proposalHash` is bound in.** The reveal docstring says why: *"an RFP proposal cannot be rewritten
after seeing the competition any more than the price can."* So in RFP mode the document must be
final **before** the commit, not uploaded at reveal.

**Reveal re-derives and compares.** `revealBid` recomputes the commitment and reverts
`CommitmentMismatch` on any difference. Every field is therefore load-bearing to the byte, including
`deliverySeconds`.

**Qualification is checked at commit, not at reveal.** `_screenBidder` has exactly two call sites —
`_commit` (`SealedBid.sol:149`) and the open-mode `placeOpenBid` (`:92`) — and `revealBid` checks
phase, commitment, double-reveal, price and proposal only. Sub-project 1 established the
consequence: a seat that moves after a commitment strands the bid, because award re-checks.

**Losing the salt forfeits the deposit.** There is no recovery path in the contract and there must
not be: forfeiting on non-reveal is what makes a deposit mean anything.

## The salt, which V1 already answered — and which the Safe decision breaks

Sub-project 1's spec deferred this and listed it as an open question: *"Where does the salt live? A
Safe survives staff turnover, a browser-held salt does not."* It was written without knowing the
answer was already in the repository.

`apps/web/lib/bidStore.ts` survived V2 intact and is not orphaned prose — it is a complete design:

- **`saltMessage`** builds a plain-English message scoped to `(chainId, registry, rfqId, bidder)`,
  so signing it elsewhere cannot yield another bid's salt, and the bidder reads it in the wallet.
- **`saltFromSignature`** is `keccak256(signature)`. So the salt is **derived, not stored**: whoever
  controls the wallet can regenerate it at reveal time, months later, from any browser.
- **`saveBid` / `loadBid` / `downloadBid`** keep it locally *and* offer a file, because the module's
  own comment is careful about why derivation is not enough: *"Wallets that follow RFC 6979 … sign
  deterministically, so the same message always yields the same salt. **That is not guaranteed by
  the spec**, so the caller must still keep the downloaded file: before revealing we re-derive and
  check the result against the commitment recorded on-chain, and fall back to the file when it does
  not match."*

That last sentence is the design's best idea and must survive the restoration: **the on-chain
commitment is the oracle.** A re-derived salt is never trusted on faith; it is checked against the
commitment before the reveal is sent, and the file is the fallback. The bidder cannot be fooled by a
wallet that changed its signing behaviour between commit and reveal.

### The new problem: a Safe cannot do this

Sub-project 1 decided the bidding wallet is a **company-owned Safe**, reused across tenders, so
staff turnover changes its owners rather than its address. Sub-project 4 then made the seat require
a wallet the organisation has linked. Both are right. Together they break salt derivation.

A Safe is a contract. It does not produce an ECDSA signature over a personal message; it answers
EIP-1271, and this project already verifies that path — `packages/shared`'s
`walletSignature.test.ts` and `safe.live.test.ts`, which confirms Safe's fallback handler is
deployed on Arc testnet. But a Safe's 1271 signature is **assembled from owner signatures**, so it
depends on which owners signed and in what order. It is not deterministic, and RFC 6979 says nothing
about it.

So for the custody arrangement this project recommends, `saltFromSignature` is unreliable and the
downloaded file becomes the *only* recovery — which is precisely the loss sub-project 1 feared, now
attached to the path it recommended.

**Decision: the surface branches on `account_type`, and says which branch it is on.**

| Bidder | Salt | Recovery | What the surface says |
|---|---|---|---|
| `eoa` | derived from the signature | re-derive, checked against the commitment; file as fallback | the wallet can regenerate this |
| `contract` (Safe) | random (`randomSalt`) | **the file only** | this cannot be regenerated — keep the file |

`wallet_links.account_type` already distinguishes them and sub-project 4's
`app.org_live_wallet_kind` already returns it for the acting organisation, so the branch costs one
value that is already in hand.

**Rejected: a server-derived salt.** Deriving it like the nullifier — HMAC over a server secret and
the tender — would make the salt recoverable for everyone and is the obvious idea. It is refused
because the salt is the only thing hiding the price: a server that can compute the salt can
enumerate plausible prices against the on-chain commitment and unseal every bid before the reveal
window. That is the one property this system exists to provide, and no convenience buys it back.

**Named rather than hidden:** a sealed bid only the bidder can open is a sealed bid only the bidder
can lose. That asymmetry is inherent, not a defect, and the surface's job is to make the loss hard
and its consequence unmissable — not to pretend it away.

## What a bid carries beyond price

Each of these exists in the data layer with no surface asking for it.

**Terms acceptance.** The deleted form had an accept-terms checkbox; sub-project 1 noted it
"belongs on the bid" and left its mechanics open. `generateTerms` in `lib/terms.ts` builds the
terms and has no caller. Accepting them is a condition of bidding, not of reading.

**The pack version the bid answers.** `describeBinding` in `lib/v2/packBinding.ts` already returns
`current`, `stale`, `absent`, `no-pack` or `unreadable` for a manifest root. A bid must carry the
root it was priced against, and `acknowledgedOrdinal` (`packAccess.ts:190`) already records which
version the company acknowledged. A bid priced against a superseded version is the buyer's decision
at opening, not an automatic refusal — so the surface shows the state and lets the bidder proceed
knowingly.

**The proposal, in RFP mode.** `requiresProposal` makes the registry refuse a bid without one, and
the hash is in the commitment, so the document is uploaded and hashed before the commit.

**The deposit.** `commitBidWithPermit` exists, so the deposit can be approved and taken in one
transaction rather than two.

**The receipt.** Sub-project 1 specified it and nothing issues one: submission time, manifest root,
bid commitment — something the bidder holds. It is also the natural place to put the salt file.

## Open bid mode needs none of this

`placeOpenBid` posts prices in the clear during Bidding: no salt, no commitment, no reveal, and
nothing to lose. Every mechanic above is sealed-mode only, and the surface must not show a bidder a
salt file for a tender that never had a secret.

## Out of scope

- **Award, and anything after it.** Sub-project 3.
- **The invoice and the proforma.** Sub-project 5. The builder is written, tested and uncalled, and
  it already states its own limits — not a tax invoice, no VAT or GST treatment, no jurisdiction,
  and it proves payment is *due* rather than that goods exist. Those limits must travel onto
  whatever surface renders it.
- **Milestones, acceptance, retention, disputes.** Sub-project 5; `milestoneLedger` and `deriveWork`
  are waiting.
- **Any contract change.** The commitment, the deposit, the permit path and the phase checks are
  all built.
- **Seat transfer.** Still absent, so a committed bid's wallet is final for that tender.

## Open questions

1. **Does a Safe bidder get a warning, or a refusal?** Sub-project 4 refused an unlinked bidder
   because the loss was irrecoverable. A Safe's salt is equally irrecoverable if the file is lost —
   but refusing Safes would refuse the custody arrangement this project recommends, which cannot be
   right. A warning seems forced; whether it is enough is a product decision.
2. **Who at the company may commit?** `organization_signers` nominates wallets with an approval
   scope and a band, and nothing consults it. A bid is a financial commitment, so it is the obvious
   second consumer after award sign-off — and the same honest caveat applies: the chain authorises
   by address, not by nomination.
3. **Where does the proposal document live before the deadline?** Sub-project 1 built a
   content-addressed store for *published pack* files and kept the private `documents` store
   encrypted and membership-gated. A bidder's proposal is the second kind, and whether it is
   uploaded at commit or merely hashed locally and uploaded at reveal changes what the buyer can
   see and when. Sub-project 2's quality envelope assumes the former.
