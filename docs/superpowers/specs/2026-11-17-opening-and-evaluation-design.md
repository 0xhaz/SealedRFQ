# Opening and evaluation

**Status:** design, awaiting review
**Sub-project 2 of 5.** Extends `2026-11-13-procurement-tender-architecture-design.md`.
Depends on sub-project 1, which is implemented on branches `tender-document-pack` and
`supplier-participation`.

## Why this exists

A tender can now be assembled, published, amended and read. Bids can be committed and revealed on
chain. Nothing between those two facts is modelled: there is no record of who opened what, no
separation between what a bidder promises and what they charge, no apparatus for scoring either, and
no way to show afterwards that a quality score was fixed before a price was visible.

The research puts it bluntly about systems of this kind: they "reliably cover the steps that are
adversarial and record-shaped (submit, seal, open, timestamp) and omit the steps that are dialogic,
discretionary or remedial". This spec is the first half of that omission.

## The decisions this rests on

Settled in conversation, recorded so they are not re-litigated.

1. **The chain decides when a price is readable; the workspace records the act.** The reveal window
   governs price. No workspace state claims to withhold it.
2. **Two envelopes.** The price envelope is the chain's. The quality envelope — the proposal
   document — is off-chain, sealed, and opened by a named act.
3. **The quality envelope's seal is row-level security, stated honestly.** It stops the buyer's
   session through the application. It does not stop database access, and no comment will claim it
   does.
4. **The scoring lock is evidence, not a gate.** It records an ordering that a third party can check
   against the chain's own timestamps.

## What the chain already settles, and why that is not negotiable

`_phase()` in `RFQBase.sol` is **derived, not stored**:

```solidity
if (block.timestamp < r.bidDeadline)    return Phase.Bidding;
if (block.timestamp < r.revealDeadline) return Phase.Reveal;
if (block.timestamp < r.awardDeadline)  return Phase.Award;
return Phase.NoAward;
```

Three consequences the design must obey rather than work around.

**The commitment is the seal, and it is stronger than an envelope.** During Bidding only
`commitHash` is on chain. Nobody — including the buyer — can read a price. This property already
exists and this spec adds nothing to it.

**An on-chain "unseal" is impossible.** `revealBid(price, …)` publishes the price *in the
transaction itself*; the value is in the calldata and in the mempool before it is mined. No contract
transition can un-publish that. A genuine act-decided opening would require bids encrypted on chain
and decrypted at unseal — a different cryptosystem, a key-holding committee, and outside this
sub-project. **This is why option "change the contract" was rejected rather than deferred.**

**A late bid cannot exist.** Both commit paths call `_requirePhase(r, Phase.Bidding)`, so a late
submission is refused and never arrives. The research's "late bids held unopened with a recorded
decision" has nothing to record here. That is an improvement on paper procurement, and the spec says
so rather than modelling an impossible case.

### The asymmetry this leaves, named rather than hidden

Bidders reveal themselves, one at a time, during the window. A bidder who reveals last cannot change
their price — the commitment binds it — but **can decline to reveal**, forfeiting the deposit to
conceal a losing price. The first revealer has no such option. No workspace record changes this, and
the design does not pretend otherwise.

## The quality envelope

| | Price envelope | Quality envelope |
|---|---|---|
| Lives | on chain | content-addressed blob store |
| Sealed by | the commitment hash | row-level security |
| Opened by | the reveal window | a named act |
| Selective per supplier | no | yes |
| Tamper-evident | yes, by commitment | yes, by `proposalHash` |

A bidder submits the proposal **before `bidDeadline`**, because its hash is bound into the
commitment. The chain holds only `proposalHash`; the document goes to the store sub-project 1 built.

**The tamper-evidence is free and is the strongest property here.** The document released at unseal
is provably the one submitted: change a byte and its hash no longer matches what is on chain. That
holds against the buyer, the supplier and the operator alike, and it needs no new trust.

`requiresProposal` already makes the registry refuse a bid without one — the existing hook this
builds on.

### Selective unlock

Unseal names which suppliers' envelopes are opened. The case it serves is a staged process: open
the envelopes of suppliers who passed a selection stage, leave the rest sealed. It is a property of
the quality envelope only; it is meaningless for price, which the chain publishes to everyone.

### Retention of an envelope nobody opened

**Settled: retained sealed for a declared period, then destroyed.** The period is published on the
notice, so a bidder knows before submitting how long their proposal is held if the tender goes
nowhere.

It has a floor rather than a free choice: **the period must be at least as long as the objection
window** sub-project 3 defines. A no-award decision that can be challenged after the evidence for it
has been destroyed is a challenge nobody can answer, including a buyer who did nothing wrong.

Indefinite retention was rejected, because an open-ended hold on a losing bidder's commercially
sensitive proposal is the thing data-protection regimes object to most directly, and this design
already declines to overstate what "sealed" means. Destruction at close was rejected for the floor
above.

## The opening event record

What a named officer did, when, and to what. Not a control — a record.

| Recorded | Source |
|---|---|
| The officer | the acting user |
| Timestamp | the act |
| Who was granted access | the evaluators named at unseal |
| Which envelopes were opened | the unseal's own scope |
| The abstract — who bid, at what price | derived from the chain after reveal |
| Bid validity period | declared in the notice |

**Late bids: no row, by construction.** See above.

The record is append-only, for the same reason addenda are: a ceremony whose minutes can be rewritten
is not a ceremony.

## The evaluation apparatus

### The rubric is already committed, so this is a version, not a migration

Today:

```ts
SCORING_RUBRIC_SCHEMA = "sealedrfq.rubric.v1"
ScoringRubric = { price: number; delivery: number; quality: number }
STANDARD_RUBRIC = { price: 50, delivery: 30, quality: 20 }
```

That hash sits in `metadataHash` and inside every published manifest root. It is immutable.

A rubric carrying weights, per-requirement maxima, section-to-team binding and recorded reasoning is
**`sealedrfq.rubric.v2`**, and it applies only to tenders published after it exists. Packs already
published committed a v1 hash and keep it. The spec requires both schemas to remain resolvable, and
`EvaluatorService`'s existing refusal to start on a non-deterministic configuration carries forward
to v2 unchanged.

### What v2 adds

- **Per-requirement maxima and weights**, so "quality: 20" becomes a structure rather than a number.
- **Section-to-team binding** — which evaluators score which sections.
- **Recorded reasoning for qualitative criteria.** The research is explicit that qualitative criteria
  must be *recorded*, not formalised away, and notes consensus and moderation scoring are absent from
  all seven suites it surveyed. A qualitative score without its reasoning is the defect.
- **Disqualification as a reversible state with a recorded reason.** Every suite surveyed makes it
  terminal; that is the thing to get right rather than copy.

## The scoring lock

Prices do not all appear at `revealDeadline` — each bidder reveals when they choose — so **no
interval is guaranteed price-free** and the lock cannot be a gate.

It is instead a checkable ordering:

- the workspace timestamps the quality unseal and the scoring lock,
- the chain timestamps every reveal,
- a third party compares them and sees which came first.

That is weaker than prevention and is the honest claim. It is also the claim the rest of this system
makes: after-the-fact re-checkability rather than enforcement.

## Bid modes

`BidMode.Open` posts prices in the clear during Bidding. **There is no seal in that mode**, the
quality envelope's unseal is the only opening that means anything, and the opening record degenerates
to a log. Every mechanic in this spec names which mode it applies to; nothing quietly assumes sealed.

## Out of scope

- **Award staging** — draft/pending/finalized, assessment summaries, the standstill clock, debrief.
  Sub-project 3, which inherits this spec's evaluation output.
- **The qualification pool.** Sub-project 4.
- **Settlement evidence.** Sub-project 5.
- **Encrypting the quality envelope.** Decided against for now; the design keeps document handling
  shaped so it can be added without changing the flow.
- **Any change to the registry.** This sub-project adds no Solidity.

## Open questions

None outstanding.

*Resolved since drafting:*

- **Whether unseal requires more than one officer.** It does, above an amount the buyer declares,
  and one officer below it — the same rule sub-project 3 applies to award sign-off, which is where
  its mechanics are written down. `organization_signers` already expresses *who* may sign and for
  what amounts; the *threshold* is new.
- **What happens to a sealed envelope when a tender closes with no award.** Retained sealed for a
  declared period, floored by the objection window, then destroyed. See *Retention of an envelope
  nobody opened*.
- **Who may be an evaluator.** The identity question is answered by sub-project 4: the subject of a
  qualification, a seat, a pool membership and a settlement record is the **organisation**, and a
  wallet is how a person exercises it. An evaluator is therefore a person in an organisation, and
  the address holding `EVALUATOR` on the attestation log is the mechanism by which they anchor a
  memo — not the thing being identified. Section-to-team binding attaches to the person.
