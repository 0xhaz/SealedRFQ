# Verifying a decision

Every claim this project makes is supposed to be checkable by someone who does not trust it. This
page is how you do the checking by hand, without our software, using only the chain and a hashing
tool.

## What is actually being claimed

Three things, and it is worth separating them because they are proved differently.

1. **The tender you bid on is the tender that was judged.** Proved by a hash fixed on-chain before
   bidding opened.
2. **The reasoning behind the award was written before the result, not after.** Proved by a second
   hash, anchored when the decision was made.
3. **Nobody could see a rival's price before the reveal.** Proved by the commit and reveal mechanism, and
   only for sealed tenders. An open tender makes no such claim, and its audit page says so.
4. **On a gated tender, every bidder passed the buyer's eligibility check, and no entity bid
   twice.** Proved by the qualifier contract the registry consults at the bid and again at the
   award. Only on tenders where the buyer required it.

Everything else is **not** claimed and cannot be: that a supplier is competent, that goods
arrived, that a certificate is genuine. See the limits at the end.

## Checking the tender has not changed

The RFQ carries a `metadataHash` on-chain. The document it describes (scope, line items, terms,
rubric and requirements) is published separately.

Download the published document from the tender pack, then:

```
shasum -a 256 <the downloaded file>
```

Compare it with `metadataHash` on the RFQ. If they match, nothing has been edited since bidding
opened. If they do not, something changed after suppliers priced against it, and that is a serious
finding rather than a technicality.

## Checking the decision memo

The memo is the evaluator's reasoning: every bid, its score under each criterion, the flags raised,
and which supplier was recommended. Its hash is anchored in the `AttestationLog` contract.

To check it yourself:

1. Fetch the memo (`/audit/{id}` shows it, or the agent's API returns it)
2. Canonicalise it with [RFC 8785 JCS](https://www.rfc-editor.org/rfc/rfc8785), which orders keys so
   that two systems serialising the same object produce identical bytes
3. Take the SHA-256 of those bytes
4. Read the attestation from the contract and compare

A memo rewritten afterwards hashes differently and fails at step four. This is why the reasoning is
worth something: not because we say it was written honestly, but because a later edit is detectable.

The `/audit/{id}` page does this for you and reports four distinct outcomes. They are deliberately
not collapsed into "valid / invalid":

| | Meaning |
|---|---|
| **Verified** | The published memo hashes to the anchored value |
| **Mismatch** | The memo has been altered since the decision. A serious finding |
| **Anchored only** | A decision is on-chain but this agent does not hold the memo |
| **None** | Nothing has been anchored for this tender |

"Anchored only" is not a failure. A decision can be anchored by an evaluator we do not run; saying
"not verified" for a decision the chain plainly recorded would be crying wolf.

## Checking the award itself

The contract enforces this, so it does not require trust. You can confirm it anyway:

- The winner must have revealed a bid. A supplier who never revealed cannot be awarded.
- The award must cite an evaluation attested **for that specific winner**. Swapping in a different
  supplier reverts.
- The price must sit inside the published budget, the policy's caps, and the delivery window.

The evidence pack contains a deliberately reverted transaction where an over-budget award was
refused. That is the firewall working, and it is on-chain to be looked at.

## Checking a supplier's record

The supplier directory shows counts: tenders bid, revealed and won, engagements completed,
milestones delivered and rejected, and bids sealed but never revealed. Every one is derived from events the
chain published, so you can recount them from the chain yourself.

Deliberately not a score. A single number would be the one figure on this site nobody could
recompute, and a reputation derived by a formula only we know would be exactly the unaccountable
judgement this project argues against.

Company names, countries and certifications are **claimed**, signed by the wallet that published
them. The signature proves that address published those words. It proves nothing about whether they
are true, and the directory says so on every entry.

## Checking who you are dealing with

Two identity claims run through this system and they are proved differently, so check them
separately.

**A bidder's eligibility,** on a tender where the buyer required it. The registry asks
`ConcordiumQualifier` whether the address has a current qualification, at the bid and again at the
award, and the refusals are on-chain reverts rather than interface warnings:
`NotQualified` for no proof, `NullifierAlreadyUsed` for a second wallet of an entity that already
holds the tender's seat, `QualificationExpired` for a proof that lapsed between the bid and the
award. Nothing was recorded without a quorum-signed Concordium finalization certificate verified on
Arc first, which `ConcordiumEpochRegistry` enforces and fails closed.

**The evaluator's own identity.** The agent is registered as agent 1 in CIS-8004 on Concordium
testnet, and its [agent card](https://www.sealedrfq.com/.well-known/agent-card.json) names the
registry and the owner account. Trust the card for nothing but where to look: CIS-8 is then asked
whether that owner owns the key the card names. What ties it to anything here is that the key is
`0x82D0ab44CBdd811E6836C7F88ff6eCb094D26774`, the address holding `EVALUATOR` on the Arc
attestation log. One key, both chains, so the agent carrying the badge is the agent Arc records
decisions from. A badge that merely shared a project name with a deployment would prove nothing.

[`/evidence`](https://www.sealedrfq.com/evidence) re-runs both of these against a live Concordium
node when you load it and shows what each returned, with the CCDExplorer links to repeat it
yourself. Nothing on it is cached from a build.

## What none of this proves

- **That goods exist or arrived.** The contract compares hashes. For a file, the hash is the thing.
  For a shipment it is a document about the thing, and a person still has to open the box.
- **That a certification is genuine.** Stated requirements are reported as needing a human, never as
  satisfied.
- **That a supplier is the company it says it is.** On an ungated tender, identity is a wallet
  address and a signature and nothing more. On a gated one it is also a testnet Concordium
  credential proving residence, which is a real check on the person signing and still not evidence
  that the company is trading, is solvent, or that the signer may contract for it. The difference
  matters enough to be its own page: [Proving who may bid](proving-who-may-bid.md).
- **That an open tender was not priced off rivals.** On an open tender everybody could see every
  price; that is the mode working as designed, and the audit page states it rather than inheriting
  the sealed claim.

The operator of a deployment also holds keys, and what those keys can and cannot do is set out in
the repository's README. Read it before trusting any deployment, including this one.
