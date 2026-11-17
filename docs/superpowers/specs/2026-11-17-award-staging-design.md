# Award staging

**Status:** design, awaiting review
**Sub-project 3 of 5.** Extends `2026-11-13-procurement-tender-architecture-design.md`.
Depends on sub-project 2 (`2026-11-17-opening-and-evaluation-design.md`), whose evaluation output is
this sub-project's input.

## Why this exists

The research states the defect in one line: *"A single 'Awarded' state conflates two different
events and skips the UK's ordering constraint."* Jaggaer models named, comparable award **scenarios**
moving draft → Pending Award → Finalized, and holds the event in "Under Evaluation" until the public
notice and its protest countdown complete — *"a deliberate refusal to let the internal decision
masquerade as the legal act."*

This system has the conflation in its strongest possible form. `RFQRegistry.award()` decides, binds
and pays in one transaction: it sets `Status.Awarded`, rolls the winner's deposit into the
performance stake, returns the unspent budget to the buyer, and calls
`adapter.startEngagement(…)` — all at `RFQRegistry.sol:140-178`. There is no moment between "we have
chosen" and "the money has moved".

## The two-step already exists on chain, and nobody uses the first half

`award()` refuses unless an `AWARD_RECOMMENDATION` has been anchored for exactly this winner:

```solidity
if (!attestationLog.isAttested(
        awardSubject(rfqId, winner), evaluationHash, AttestationKinds.AWARD_RECOMMENDATION
    )) revert EvaluationNotAttested(evaluationHash);
```

`awardSubject(rfqId, winner) = keccak256(abi.encode(rfqId, winner))` — **per winner, not per
tender**. So the chain already distinguishes a recommendation from an award, already timestamps the
recommendation separately, and already allows several competing recommendations to coexist, one per
candidate winner, of which at most one can ever be awarded.

That is the whole mechanism this sub-project needs. It is not a contract change; it is a workspace
that stops treating the attestation as a precondition to satisfy on the way to a button.

**This sub-project adds no Solidity.** `AWARD_REJECTION` is also already a mapped kind
(`AttestationLog.sol:20`). Its only caller is a unit test proving the kind is attestable
(`contracts/test/unit/Governance.t.sol:40`); nothing in production anchors one — see
*Not awarding*.

## The three states

| State | Where it lives | What it is |
|---|---|---|
| **draft** | workspace only | one or more named scenarios, comparable, nothing anchored |
| **pending** | `AWARD_RECOMMENDATION` anchored; standstill running | the internal decision, on the record, not yet binding |
| **final** | `award()` mined | the legal act and the money, together — because the contract makes them one |
| **abandoned** | workspace + an `AWARD_REJECTION` memo | a decided not-award, which the chain can only record as an absence |

The buyer's own commitment moment is **draft → pending**, not pending → final. Anchoring the
recommendation is when the decision stops being revisable in private. `award()` afterwards is
execution.

Append-only, for addenda's reason: a decision whose minutes can be rewritten is not a decision.

## The standstill clock, and the three things it runs into

A standstill is the point of the two-step: a period after the decision is announced and before it
binds, in which an unsuccessful bidder can object while an objection is still cheap. Here it
collides with three facts, and all three are load-bearing.

**1. `awardDeadline` is a wall, and past it the tender is not merely late — it is destructible by a
stranger.** `_phase()` returns `Phase.Award` only while `block.timestamp < r.awardDeadline`;
afterwards `Phase.NoAward`, and `closeNoAward()` is **permissionless** (`RFQRegistry.sol:183`). So a
standstill that overruns does not delay the award — it ends it. The clock alone makes `award()`
revert, and `closeNoAward()` then lets any passer-by release the escrow to the buyer and close the
tender at `Status.NoAward`, so the chosen supplier's award is unreachable by the deadline and
irrevocably gone shortly after, at a stranger's convenience. **The standstill must fit inside the
award window**, which means its length is a
publish-time commitment: `awardDeadline ≥ decision + standstill + a margin for the award
transaction`. Sub-project 1's publish form sets `awardDeadline` by hand today
(`lib/deadlines.ts:49`, `Deadlines = {reveal, award}`); it has to budget the standstill into that
value, the way the bid deadline was single-sourced from the pack.

**2. The unsuccessful bidders pay for the standstill in locked capital.** `settleDeposit()` requires
`Status.Awarded` or `Status.NoAward` (`BidDeposit.sol:16`), so **no losing bidder can reclaim a
deposit until the award lands**. In paper procurement a standstill costs the losers nothing; here
every additional day holds their money. The design does not hide this: the standstill's length is
disclosed in the notice, because the people paying for it should be able to read the price.

**3. The winner can stop being awardable while the clock runs.** `_screenWinner` is re-checked at
award, deliberately — *"a supplier eligible when they bid may not be when the money moves"*
(`RFQRegistry.sol:107-110`). A longer gap is a larger chance the winner's qualification has lapsed
by the time the transaction is sent. Sub-project 4 owns qualification; this sub-project owes the
pending state a live warning when the recommended winner's eligibility expires before
`standstill_ends_at`.

These three are why the standstill is modelled as a **declared, bounded period with a deadline
budget**, and not as an open-ended "awaiting signature" state.

### What the standstill ships as

**Settled: zero by default, declared per tender, always disclosed.** The architecture spec defines
`private` as the regime with no statutory minimum — the buyer sets the deadlines — so a non-zero
default would be inventing a statutory minimum for the one regime defined as having none. The buyer
declares a standstill when they publish, and it appears on the notice, so a supplier can see before
committing a deposit how long that deposit may sit after the decision.

Draft → pending → final still exists at zero. The recommendation is anchored before the award
either way; a zero standstill removes the wait, not the staging.

**The workspace enforces it, and says that is what it is doing.** The application refuses to send
the award transaction before `standstill_ends_at`. The chain cannot: `award()` authorises on
`msg.sender == r.buyer || hasRole(AWARDER)` and knows nothing about a standstill, so a buyer holding
the private key can award on day one. The refusal is therefore an application-level control over the
application's own path, labelled as such wherever it is shown — the same honesty the row-level
security claims carry everywhere else in this system.

## Scenarios, and refusing a recommendation the chain cannot honour

A scenario is a named, comparable candidate award: which bidder, at what price, on what score, with
the reasoning. Several may exist in draft. Anchoring one moves the decision to pending.

Before a scenario may be anchored, the workspace checks everything `award()` will check, because
discovering an unawardable recommendation at the transaction is discovering it after the decision
was announced:

| Refusal | Source |
|---|---|
| winner never revealed | `WinnerNotRevealed` |
| `deliverySeconds > deliveryWindow` | `DeliveryExceedsWindow` |
| winner fails screening | `_screenWinner` |
| price > budget, or the policy's bid-count floor unmet | `policy.checkAward` |
| `rubricHash` ≠ the tender's committed rubric | `policy.checkAward` |
| an agent awarding above `agentAwardCap` | `AgentAwardCapExceeded` |

Two of these deserve naming. The delivery-window refusal is a **disqualification the chain
enforces absolutely** — sub-project 2 asks for disqualification to be reversible with a recorded
reason, and that applies to the workspace's own judgments, not to these. And `rubricHash` must
still equal what the tender committed at publication, which is why sub-project 2's rubric `v2` is a
version applying to later tenders rather than a migration of this one.

## Assessment summaries, and what a debrief can honestly contain

The UK ordering constraint is that the assessment summary goes to each bidder **before** the award
notice, and the standstill runs from the notice. The spec keeps that order under the `private`
policy too, because the order is the substance: a summary that arrives after the clock has started
is a summary nobody can act on.

A summary is per bidder, append-only, and says: what the scores were, against which published
rubric version, and why this bid did not win.

**The price half of a debrief is already public here, and that changes what the rest is for.** Every
revealed price is on chain. An unsuccessful bidder does not need the buyer's help to learn they were
not the cheapest — they can read it, and they could read it before the decision. What they cannot
see is the quality scoring and the compliance findings, which is exactly the half sub-project 2
seals. So a debrief in this system is about quality, compliance and the pack version a bid answered;
it carries no price disclosure, because there is none left to make.

This also weakens the usual argument for standstill (information asymmetry closing) and leaves a
narrower, truer one: the losers learn the *reasoning*, and have a bounded window to say it is wrong
before escrow moves.

## Not awarding

`cancelRFQ()` requires `r.commitCount == 0` (`RFQRegistry.sol:76`). **After the first bid, the buyer
cannot cancel.** The only exit is to let `awardDeadline` pass and let anyone call `closeNoAward()`.

So a deliberate decision not to award has no on-chain act at all — the chain records only an
absence, reached by a clock, triggered by a stranger. That is a poor record of a real decision, and
the fix needs no contract change:

- the workspace records the decision, its reason and its author, append-only;
- the reason is anchored under the existing, production-unused **`AWARD_REJECTION`** kind, so the memo is
  timestamped and tamper-evident like every other decision memo;
- the notice tells every participant, and the summaries are sent as if an award had been made,
  because the bidders are owed the same reasoning either way.

A buyer who abandons a tender after bids were committed cannot recover the escrow early, with one
exception the contract grants: `closeNoAward()` also opens at `revealDeadline` when fewer bids
revealed than `policy.minRevealedBids` requires. Otherwise the wait runs to `awardDeadline`. The
spec treats that as correct rather than as a gap — abandoning a tender other people spent money
bidding on should not be instant — and it means an abandonment decision still has to be recorded
and notified long before the chain reflects it.

## Sign-off: the first consumer of a table that has been waiting

`organization_signers` has carried `approval_scope IN ('award', 'payment')` since 0011, and 0016
closed its amount band with the comment that 0011 *"left these open until the first consumer"*. This is
the first consumer: who in the buyer's organisation may move a decision from draft to pending, and
for what amounts.

**It is a record, not a gate on chain.** `signers.ts` says so plainly: *"A nomination is a RECORD
the application reads: no contract consults it, so it does not stop anyone transacting on-chain."*
The chain authorises `award()` by `msg.sender == r.buyer || hasRole(AWARDER)` and nothing else. So
sign-off is enforced in the application, over the workspace's own transition, and the spec states
that limit rather than implying a dual-control guarantee it cannot keep.

### The rule

**Settled: two officers above an amount the buyer declares, one below it.** This is delegated
authority as every procurement function already runs it, and it is the same rule for sub-project 2's
quality unseal — the two acts that are irreversible or that expose every bidder. Judging a pool
application stays single-officer (sub-project 4), because a refusal there carries a reason and a
re-application rather than moving money.

**What exists and what does not.** `organization_signers` already carries a per-signer amount band
in `limits_json` — 0016 closed its shape with the note that two signers may share a band on purpose,
*"it means either may sign."* So *who* may sign, and for what amounts, is expressible today. **How
many** is not: the table says nothing about a count, so the threshold is a new value, one column on
the organisation beside the nominations it governs.

And the caveat holds for both acts: the application enforces this over its own path. The chain
authorises `award()` on `msg.sender == r.buyer || hasRole(AWARDER)` and will never ask how many
people agreed.

## Objects

Append-only. Nothing here is updated in place except the state column, and that only forward.

**`award_decisions`** — one row per scenario. `request_id`, `state` (`draft` | `pending` |
`final` | `abandoned`), the recommended winner's address, `evaluation_hash`, `rubric_hash`,
`decided_by`, `decided_at`, `notice_sent_at`, `standstill_ends_at`, `recommendation_tx`,
`award_tx`, `abandoned_reason`. At most one row per request may be `pending` or `final`.

**`award_sign_offs`** — `decision_id`, the signer, when. The nomination it relied on, captured by
reference, so revoking a nomination later does not rewrite who signed.

**`assessment_summaries`** — `decision_id`, `org_id`, body, `sent_at`. One per participant.

**`objections`** — `decision_id`, `org_id`, body, `raised_at`, and the buyer's response. Raised
during the standstill, and visible afterwards: an objection that can be deleted is not a remedy.

**Settled: the buyer must respond, and the clock does not pause.** The objection and the response
are both recorded acts, and the workspace refuses the award transaction until a response exists.
Pausing the clock was rejected rather than deferred, and for a mechanical reason: `awardDeadline` is
fixed at publication and cannot move, so an objection timed near it would push the award past the
wall, at which point `closeNoAward()` lets a stranger release the escrow and **nobody** gets the
contract — including the objector. A pause would hand any bidder a button that destroys the tender.
An obligation to answer costs nothing and cannot be aimed.

Every table is organisation-scoped under row-level security the way `pack_versions` and `addenda`
are, with the same honesty as sub-project 2: RLS stops a session through the application, not
database access.

### The identity gap, again

A recommendation names an **address**; a summary and an objection belong to an **organisation**. The
link runs through `wallet_links` and `request_invitations`, and `participation.ts` already records
that an open tender admits addresses the workspace never saw: *"a wallet that never registered here
can still commit a bid."* So a winning address may have no organisation to send a summary to. This
is the same unresolved identity question sub-project 2 records, surfacing in a second place, and it
is now blocking two sub-projects rather than one.

## Out of scope

- **Signature and contract execution.** `award()` starts the engagement; a counter-signed contract
  document is a connector at the downstream seam, not ours.
- **Statutory day counts.** The `private` policy ships with no minimum standstill; the buyer
  declares one. Regime entries supply minimums later.
- **Post-award performance notices, KPIs, debarment.** Out by the architecture spec's scope test —
  reporting about work the band does not do.
- **The settlement record.** Sub-project 5.
- **Any contract change.** The recommendation/award split, the rejection kind and the per-winner
  subject all already exist.

## Open questions

1. **How long may a standstill be before the escrow cost becomes the objection?** Every day holds
   the buyer's budget and every losing bidder's deposit. There is no technical limit; there may want
   to be a declared one, or at least a warning on the publish form.

*Resolved while drafting:*

- **Whether award sign-off requires two officers.** It does, above a declared amount. See *The
  rule*, and the same answer governs sub-project 2's unseal.
- **The standstill's default and who enforces it.** Zero, declared per tender, disclosed on the
  notice, refused by the application and not by the chain. See *What the standstill ships as*.
- **What an objection does.** The buyer must respond; the clock does not pause. See *Objects*.
- **The identity gap** — an awarded address with no organisation behind it. Answered by
  sub-project 4: the subject of a qualification, a seat, a pool membership and a settlement record
  is the **organisation**, and a wallet is how a person exercises it. An award notice is owed to the
  organisation that holds the seat.
