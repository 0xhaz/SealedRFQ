# The settlement record

**Status:** design, awaiting review
**Sub-project 5 of 5.** Extends `2026-11-13-procurement-tender-architecture-design.md`.
Depends on sub-project 3 (`2026-11-17-award-staging-design.md`): nothing settles until something is
awarded.

## Why this exists, and why this spec is shaped differently

The architecture spec scoped this narrowly: *"whether escrow was funded, whether each milestone was
accepted or left to auto-release, and how long payment took. That is a byproduct of holding the
money, and the research found no incumbent registry offers it, because none of them are in the
payment path."*

**Most of that is already built.** `apps/agent` indexes the registry, the adapter and the
attestation log into SQLite (`modules/indexer/indexer.service.ts`), and
`modules/reputation/reputation.service.ts` already serves a two-sided `TrackRecord` over
`GET /reputation/:address`, consumed by the web app at `lib/agent.ts:336`. Its own comment already
made the central decision:

> *"Deliberately not a score. A single number would be the one thing on this site nobody could
> recompute… Both sides are counted. Procurement writes about supplier risk and rarely about buyer
> risk, yet a supplier choosing whether to spend a deposit is taking one: `acceptedOnTime` against
> `leftToAutoRelease` says whether this buyer answers at all, which no credit check would tell
> them."*

So this spec is not a design for new machinery. It is the audit of a record that already exists
against the claims it is being asked to carry, and the five gaps that stop it carrying them.

## What is already right, and is not up for revision

1. **Counts, not scores.** Every figure traces to a transaction a reader can check. A derived score
   would be the one unaccountable judgement in a system built to remove them.
2. **Both sides counted.** The buyer's record is the half no incumbent has, and the reason is
   structural: a registry that is not in the payment path cannot observe payment behaviour.
3. **Completed only, for recommendations.** `partners()` counts completed engagements, because
   *"an award that never finished is not a recommendation."*
4. **Derived from a public chain, so it needs no row-level security.** This is the only object in
   the system that is public by construction rather than by policy.

## What the record cannot answer today

### 1. It has no clock, so "how long payment took" is uncomputable

`engagements` and `milestones` store `startedTx`, `fundedTx`, `submittedTx`, `settledTx` — and **no
block number and no timestamp** (`apps/agent/src/db/schema.ts:64-90`). Every duration the
architecture spec names has to be fetched from the chain one receipt at a time, which is to say it
is not in the record.

`rfqs` stores `createdBlock`. `attestations` stores a column named **`ts`** which the indexer fills
with `Number(l.blockNumber)` (`indexer.service.ts:404`) — a block number under a name that reads as
a timestamp, which is worse than storing neither, because a consumer will divide it by 1000 and get
a date.

**Required:** every indexed row carries the block number *and* the block timestamp, named so they
cannot be confused, and `attestations.ts` is corrected. Payment latency is then a subtraction rather
than an expedition.

### 2. Five events are not indexed, and they are the behavioural ones

`applyAdapter` handles `EngagementStarted`, `MilestoneFunded`, `MilestoneSubmitted`,
`MilestoneAccepted`, `MilestoneRejected`, `EngagementCompleted`, `EngagementAbandoned`. The adapter
also emits **`ReceiptConfirmed`**, **`DeliveryExtended`**, **`DisputeRaised`**,
**`DisputeResolved`** and **`RejectionFinalized`**, and none reaches the database.

`ReceiptConfirmed` is the costly omission. The adapter is explicit that a buyer who confirms receipt
starts their own inspection clock, and one who says nothing *"is not allowed to block payment
forever"* — the clock starts anyway. So silence is already a distinct, observable behaviour with a
different payment consequence, and the current record cannot see it at all.

The dispute events are the other half: a rejection the supplier challenged and a rejection nobody
challenged are different facts about a buyer, and today both appear only as `state: "Rejected"`.

### 3. One figure means something other than what it is called

```ts
rfqsClosedWithoutAward: rfqsAsBuyer.filter(
  (r) => !r.winner && r.awardDeadline < Math.floor(Date.now() / 1000),
).length,
```

Its comment says *"Opened, then closed with no winner. Deposits refunded, but a supplier's effort
was spent."* The filter says something weaker: any tender past its award deadline with no winner —
including one nobody bid on, where no supplier's effort was spent at all. The metric that matters to
a supplier deciding whether to pay a deposit is **bids were committed and the buyer walked away**,
and distinguishing them needs a bid count the row already neighbours.

Sub-project 3 adds a fourth outcome — an abandoned award decision — which belongs in the same count
and must not be folded into it silently.

### 4. Retention is withheld and never recorded as returned

`milestones.retention` records what was held back. `retentionHeld` returns to the supplier at
completion, and nothing in the record says whether it did. A buyer who pays every milestone and
sits on retention has a clean record today.

### 5. A state the indexer never writes

`reputation.service.ts:70` filters `state === "Released" || state === "Accepted"`. The indexer only
ever writes `"Accepted"`. Harmless, and worth resolving rather than leaving: either `"Released"` is
a state something should write, or the branch goes.

## What each claim rests on

The record's trustworthiness is that every line names an event. Written out, so a reader can check
the mapping rather than trust it:

| Claim | Event | Field that carries it |
|---|---|---|
| escrow was funded | `MilestoneFunded` | `jobBudget`, `retention` |
| the supplier delivered | `MilestoneSubmitted` | `deliverable` |
| the buyer accepted | `MilestoneAccepted` | `automatic == false` |
| the clock paid instead | `MilestoneAccepted` | `automatic == true` |
| the buyer refused, with a reason | `MilestoneRejected` | `reason` |
| the supplier challenged the refusal | `DisputeRaised` | — *(unindexed)* |
| an arbiter split the money | `DisputeResolved` | `toSupplier`, `reason` *(unindexed)* |
| the buyer acknowledged arrival | `ReceiptConfirmed` | `at` *(unindexed)* |
| the buyer gave more time | `DeliveryExtended` | `newDeadline` *(unindexed)* |
| nothing arrived in time | `EngagementAbandoned` | `toBuyer`, `toSupplier` |

## The buyer's record is the novel half, and `automatic` is why it is honest

The research's finding is flat: *"no source retrieved documents suppliers accumulating formal
reputation about buyers — payment behaviour, award fairness, bid-cost burden… That is the one trust
signal no incumbent registry provides."*

The reason this system can is that it holds the money. But the same mechanism that makes payment
observable also makes a naive metric lie: because `autoRelease()` is permissionless and the clock
pays the supplier on the buyer's silence, **"the supplier got paid" is not evidence the buyer did
anything.** A latency figure that ignores `automatic` would rank a buyer who never reads their mail
alongside one who inspects and accepts the same day.

So the two are never summed. `acceptedOnTime` and `leftToAutoRelease` stay separate columns, and any
latency figure is reported separately for each.

**Settled: the buyer's record appears on their own tender's public notice**, as counts with their
denominator, those two columns among them. The decisive argument is that withholding it withholds
nothing: every figure is derived from a public chain, so a supplier — or anyone — can compute it
regardless, and leaving it off the page would only make the platform look like it was shielding
buyers. It is also the signal at the moment it is worth something, which is while a supplier is
deciding whether to spend a deposit.

## The index is a cache, not a source

The SQLite file is an index of a public chain. Anyone can rebuild it; nobody has to believe this
service about it. Two requirements follow:

- **Rebuildable from genesis**, and tested that way: wipe the file, replay, and the record is
  identical. An index that can only be caught up is a source pretending to be an index.
- **The record is not the workspace's.** It holds no tenant data, stays out of Postgres, and
  therefore sits outside the row-level security the rest of the system depends on — correctly, since
  everything in it is already public. The spec says this plainly so nobody later stores a private
  fact here because the table was convenient.

## The sample is tiny and self-selected

A settlement record exists only for an awarded tender that reached a milestone, and **no tender in
this system has completed end to end**. Every figure is currently zero. A supplier shown
"milestones delivered: 1" must be able to see that the denominator is 1.

The surface therefore shows counts with their `n`, never a rate without one, and never a badge. This
is the same discipline as refusing a score, applied to the reader rather than the formula.

## Whose record is it

The indexer keys everything by **address**. A company with two wallets has two records; a company
that rotates a key starts over; a company whose employee bids has the employee's record, not the
company's. Sub-project 2 recorded this gap for evaluators and sub-project 3 for award notices.

**Settled: the subject is the organisation**, by sub-project 4's ruling — a wallet is how a person
exercises it. So the record is presented per organisation, and the address-keyed rows become the
evidence beneath it rather than the unit of account.

### The attribution rule

**An event counts for an organisation when a live wallet link to one of its members existed at the
event's own block time.** Not "is linked today": a wallet linked to a company now may have acted
for someone else before, and one wrong attribution in a trust record costs more than a short one.

This is computable, and it is computable *because* of the first gap above — the rule needs each
event's block timestamp, which is precisely what `engagements` and `milestones` do not store today.
The two fixes are one piece of work.

### One half of the rule is exact and the other is not, and that has to be said

**The wallet half is exact.** `wallet_links` carries `verified_at` and `revoked_at`, revocation
cannot be undone (`app.keep_revoked()` raises on any attempt), and the live-address unique index is
partial on `revoked_at IS NULL`. So "was this address linked to this user at time T" has a true
answer for every T.

**The membership half is not, and the schema says so plainly.** `memberships` keeps one
`created_at` per (org, user) pair, and `membership_removals` keeps one `removed_at` — upserted with
`greatest()` on removal, and **deleted outright when the member is re-added**
(`0009_membership_projection.sql:91`). So the tables hold the *current* episode, not a history of
them. For a member who left and came back, the earlier episode is gone; for one who left, the
departure time survives but the join time does not.

Three consequences, and the design takes all three rather than pretending the rule is cleaner than
its inputs:

1. **Attribute what is determinable.** A current member whose `created_at` precedes the event, with
   a link live at that time, attributes. Everything else stays address-only history, shown as such.
2. **Start recording episodes now.** A small append-only `membership_episodes` table — org, user,
   joined, left — written by the same Clerk webhook path that maintains the projection, closes the
   gap going forward. This is new scope for this sub-project and is named here rather than
   discovered during implementation.
3. **Pre-ruling history is partly unrecoverable, and the surface admits it.** An organisation's
   record may legitimately show fewer events than its addresses did. Saying "attributed from <date>"
   is cheaper than a wrong number and is the same discipline as showing `n`.

## Out of scope

- **Delivery quality, defect rates, KPI scorecards, supplier performance management.** Excluded by
  the architecture spec's scope test: reporting about work this band does not do.
- **Contract performance notices, debarment, poor-performance publication.** Statutory machinery,
  and the fairness primitive worth copying from it — remediation precedes publication — has nothing
  to attach to until there is a performance assessment, which there is not.
- **Arbitration policy.** `resolveDispute` is `onlyRole(ARBITER)` and splits the entire escrowed pot
  by basis points in one call. Who holds that role and under what procedure is governance, not this
  record. Recording what they did is in scope; deciding how they decide is not.
- **Any contract change.** Every fact this record needs is already emitted.

## Open questions

1. **Is `DisputeResolved`'s `reason` resolvable?** It is a `bytes32`, like the accept and reject
   reasons. If it is a hash, the memo behind it needs publishing the way `attestations.memo` is, or
   the record shows that an arbiter moved money and cannot show why.
2. **Is the record portable?** A supplier's argument for it is that it travels — to another buyer,
   another platform, a lender. That needs a signed, verifiable export rather than an endpoint, and
   it is the one thing here that could plausibly justify its own sub-project later.

*Resolved:*

- **Whether the buyer's record appears on the public notice.** It does. See *The buyer's record is
  the novel half*.
- **The identity gap.** Answered by sub-project 4: the subject is the **organisation**, and a wallet
  is how a person exercises it.
- **What happens to pre-ruling address activity.** Attributed only where a live wallet link to a
  member existed at the event's block time; everything else stays address-only history. See *The
  attribution rule*, including the one half of it the current schema cannot support and the small
  table that closes the gap going forward.
