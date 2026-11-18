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

**Decision: two recoveries, so neither is fatal alone.** The surface branches on `account_type`,
which `app.org_live_wallet_kind` already returns for the acting organisation, so the branch costs a
value already in hand.

| Bidder | Salt derived by | Second recovery | What the surface says |
|---|---|---|---|
| `eoa` | the bidding wallet itself | the file | this wallet can regenerate the secret |
| `contract` (Safe) | **an EOA the committing person controls** | the file | the person who signed can regenerate it; the file is the company's copy |

**The Safe is still the bidder; only the signer differs.** `saltMessage` names
`(chainId, registry, rfqId, bidder)` with `bidder` = the Safe, which is what the commitment binds —
nothing in the preimage says who produced the salt. So the message is signed with an ordinary
wallet, whose ECDSA signature is deterministic and therefore regenerable, while the Safe remains the
address that commits, holds the seat and pays the deposit. The non-determinism that defeats a Safe
signature is sidestepped rather than fought.

Record the deriving address in the saved bid and on the receipt, so the reveal surface can say
*"this bid's secret was derived by 0xabc…; sign with that wallet, or use the file."* It is a public
address and secret to nobody, and without it a reveal months later is a guessing game about which
colleague signed. Keep it in the bidder's own record, not server-side: which **person** inside a
supplier signed is not a fact the tender needs.

**And the file is a gate, not a warning.** The commit transaction is not offered until the reveal
file has actually been downloaded. Sub-project 4 refused an unlinked bidder rather than warning,
because the loss was irrecoverable; losing a Safe's salt is irrecoverable in exactly the same way,
and the same reasoning applies. A warning is something to click past.

So the two recoveries cover each other's gap: the signature survives a lost laptop, the file
survives staff turnover. Both are gone only if the company loses its people *and* its file.

### Amended 2026-11-18, during implementation: a Safe gets the file alone

The two-recovery table above does not survive contact with the browser, and the reason is worth
recording rather than quietly dropping. **The bidder is the connected wallet** — that is the address
which commits, holds the seat and pays the deposit — and a wallet connection has one active account.
So a Safe bidder cannot also sign the salt message with a separate ordinary wallet in the same flow:
doing so would require connecting an EOA, signing, then reconnecting as the Safe, and a
multi-connection ceremony in front of a money-moving transaction is its own hazard.

**So a Safe takes a random secret and the downloaded file is its only copy.** What makes that
survivable is the gate rather than the derivation: the commit transaction is not offered until the
file has actually been downloaded, so the single recovery is guaranteed to exist before the bid
does. The warning says plainly that the file is the only copy and that losing it loses the deposit —
it no longer promises a regeneration nobody can perform.

The separate-signer design is not wrong and is not deleted; it is unreachable from a surface where
the Safe is the connected wallet. A future surface that asks for a derivation signature *before* the
Safe connects could restore the second recovery, and an EOA bidder keeps both today.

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

**The proposal document, uploaded at commit.** Settled: it goes into the existing encrypted,
membership-gated `documents` store when the bid is committed, not at reveal. Sub-project 2's quality
envelope already assumes exactly this — *"a bidder submits the proposal before `bidDeadline`, because
its hash is bound into the commitment"* — and the two alternatives both cost more than they save.
Hashing locally and uploading at reveal leaves the buyer unable to know the document existed when
the bid was sealed, and turns a lost file into a compliant price with no proposal behind it.
Encrypting it to the bidder's key removes the row-level-security caveat but needs a key-custody
answer this project does not have, which is why sub-project 2 deferred it.
The caveat travels with the decision, in spec 2's own words: the seal **stops the buyer's session
through the application, not database access**, and no comment here will claim otherwise.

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

## Who may commit

**Settled: any member, until the company nominates a bid signer.** Nomination is opt-in, and binds
once taken.

The decisive fact is that `organization_signers` holds **zero rows**, so a hard requirement would
block every organisation on day one — a control nobody has configured yet is a closed door, not a
safeguard. So while no `bid` signer is nominated any member may commit; once one is, only a
nominated signer whose amount band covers the bid price may. That is how delegated authority
actually gets adopted: available before it is mandatory.

It needs one migration. The scope CHECK is
`approval_scope = ANY (ARRAY['award', 'payment'])` today, so `'bid'` is a third value and
`organization_signers` gains its second consumer after sub-project 3's award sign-off.

**The caveat is the same one award sign-off carries, and it is not smaller here.** The chain
authorises by address: whoever operates the Safe can commit directly, and
`organization_signers` is a record the application reads rather than a gate any contract checks.
What this buys is an internal control over the application's own path and an audit trail of which
nomination a commitment relied on — not a guarantee. The surface says so where it enforces it.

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

None outstanding.

*Resolved:*

- **Whether a Safe bidder gets a warning or a refusal.** Neither: two recoveries, with the file
  download as a gate on the commit and the salt derived by an ordinary wallet the committing person
  controls. See *The salt*.
- **Who at the company may commit.** Any member until a `bid` signer is nominated; then that
  signer, within their band. See *Who may commit*.
- **Where the proposal document lives before the deadline.** Uploaded at commit into the private
  store, sealed by row-level security, with sub-project 2's caveat about what that seal does and
  does not stop. See *What a bid carries beyond price*.
