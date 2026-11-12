# Procurement tender architecture

**Status:** design, awaiting review
**Supersedes:** the tender half of `docs/architecture_sealedRFQ_V2.md`. The Concordium identity,
agent registry and settlement halves of that document stand unchanged.
**Grounded in:** `reports/B2B procurement tender lifecycle.md` and its five note files

## Why this exists

The application models a tender as a title, a budget and a set of invited addresses. Research into
how tendering actually works — across EU, UK and US public procurement and every commercial
sourcing suite with retrievable documentation — found that the lifecycle everywhere turns on two
objects this system does not have:

- **a versioned document pack**, which is what the parties are actually agreeing to, and
- **a staged opening state machine with a middle state**, where the buyer can evaluate bids that
  rival bidders still cannot see.

The consequence is not a missing feature. Without a pack there is nothing for a clarification to
clarify, nothing for an addendum to amend, nothing for a bid to be non-compliant *with*, and
nothing for a performance record to be assessed against. The product currently terminates at "a bid
was received" rather than "a contract was performed", and the two known weaknesses — no documents,
and no tender ever completed end to end — are the same defect seen from opposite ends.

The commercial suites reach the same stage gates as the public directives without being compelled
to. Coupa positions auctions as the final step after every other parameter is settled; Jaggaer runs
prequalification as a separate upstream event; Oracle built lock → unlock → unseal with no
regulator asking. Convergent design under different incentives is good evidence the stages do real
work.

## Governing decisions

These were settled before design and constrain everything below.

1. **Private sector first; government regimes later if demand appears.** The mechanics are
   universal — document packs, addenda, acknowledgement, clarification registers, staged opening —
   and only the numbers and remedies are statutory. The battle of forms is contract law and applies
   to a private buyer identically.
2. **Jurisdiction is a policy layer, not a branch in the core.** The core knows one lifecycle. A
   regime supplies procedure types, day counts and triggers. We ship one regime, `private`, with no
   statutory minimums. EU and UK become additional entries rather than a rewrite.
3. **The chain holds money, commitments and timestamps. Nothing else.** Documents, clarifications,
   evaluation and notices live in Postgres with hashes anchored on Arc. This follows the evidence:
   the best-supported blockchain-specific benefit in the record is tamper-evident timestamping, and
   the most criticised design choice in the literature is immutability blocking amendment.
4. **We own the middle and integrate at the seams.** Not a suite competitor: intake and approvals
   stay upstream, contracts and invoices stay downstream, and the design only has to avoid
   foreclosing those connectors. See *Scope* below for the test this implies.
5. **Concordium extends to qualification credentials** — issuers attesting evidence a supplier
   discloses selectively — and that work comes fourth, after a tender completes end to end. Nothing
   needs qualifying until there is something to qualify for.

### Three things kept despite being government-shaped

Each costs almost nothing now and is expensive to retrofit:

- **`dispatched_at` and `published_at` as separate fields.** Regimes compute deadlines from
  dispatch, and conflating them is invisible until somebody challenges.
- **A per-recipient notification ledger.** Needed for addenda regardless of regime.
- **The deadline as a versioned attribute inside the pack manifest**, not a mutable column.

## Scope, and the test for it

The landing page already states the band: SealedRFQ owns **sourcing, sealed bids and award** and
**escrow and milestone payment**. Intake and approvals belong to Coupa, Ariba and Tonkean upstream;
contracts, invoices and spend analytics to Ironclad, ERP and P2P suites downstream.

That band is a moat because it is narrow, and an architecture document is where it quietly stops
being narrow. So one test governs what this design may contain:

> **In band if the sealed bid or the escrow produces or enforces it. Out of band if it is
> reporting layered on top afterwards.**

Applied: a document pack is in, because a bid is non-compliant *with* it and the rubric it carries
is what the evaluator is held to. Qualification is in, because it gates the bid. The record of
whether escrow was funded and when milestones paid is in, because escrow emits it. Delivery
quality KPIs, supplier scorecards, contract lifecycle and spend analytics are out — they are
reporting about work the band does not do, and incumbents already do them better.

### Integration posture

We own the middle and integrate at the two seams, rather than competing with a suite end to end.
Upstream, an approved requisition from Ariba or Coupa becomes a tender here. Downstream, an award
and its settlement record hand off to a contract system and an ERP. Architecturally this means two
things and no more: every object in this spec needs a **stable external identifier** so a suite can
reference it, and the lifecycle needs **events at the seams** — tender published, award made,
milestone paid — rather than an assumption that a human drives every transition from our UI.

Nothing in this sub-project builds those connectors. It only avoids designs that would make them
impossible later.

## The lifecycle

One shape, which the policy layer parameterises:

```
draft → published (pack v1) → [clarification | addendum (pack v2…n)] → closed
      → opening → evaluation → award → performance
```

This spec covers `draft` through `closed`. The rest is sub-projects 2, 3 and 5.

## Decomposition

Five sub-projects. Each gets its own spec and implementation plan.

| # | Sub-project | Depends on |
|---|---|---|
| 1 | **Document pack, addenda and clarifications** — this spec | — |
| 2 | Opening and evaluation — lock/unlock/unseal, two-envelope, scoring lock | 1 |
| 3 | Award staging — internal decision vs legal act, debrief | 2 |
| 4 | Qualification to bid — the pool, and Concordium credentials | 1 |
| 5 | Settlement record — what escrow itself evidences | 3 |

Sub-project 1 blocks everything. 4 can run in parallel with 2 and 3 once 1 exists. 5 needs
completed cycles and is genuinely last.

Two of these were narrowed by the scope test above. **4 is qualification to bid, not supplier
lifecycle management** — admission to a pool that gates bidding, and credentials a supplier
discloses for a tender. Onboarding, category management and periodic re-certification are Ariba
SLP's job and stay there. **5 is the settlement record, not supplier performance management** —
whether escrow was funded, whether each milestone was accepted or left to auto-release, and how
long payment took. That is a byproduct of holding the money, and the research found no incumbent
registry offers it, because none of them are in the payment path. Delivery quality, defect rates
and KPI scorecards are not ours.

---

# Sub-project 1: document pack, addenda and clarifications

## The two stores, and why there are two

The existing `documents` store is encrypted at rest, not content-addressed, and reachable only
through a membership check. Its own comment explains the choice: content-addressing is *"fine for a
tender pack everyone is meant to read and wrong for a confidential one"*, because possession of the
content would otherwise become permission to read it.

That reasoning is right, and it means the pack and the responses are different objects with
opposite access rules. A published tender pack is meant to be read; the property that made
content-addressing wrong for a response is the property that makes it right for a pack.

So:

- **`pack_documents`** — published pack files. Content-addressed **as a storage key**, so the
  bytes are self-verifying and a file stored twice is stored once. The hash is an identity, not a
  capability: serving is still authorised, and holding a hash does not entitle anyone to the file.
  What changes versus the private store is that a pack document may be served without decryption
  and, where the policy allows it, without an account.
- **`documents`** — unchanged. Supplier responses and confidential annexes stay encrypted and
  membership-gated.

Keeping them in one table with a visibility flag was considered and rejected: two opposite access
models sharing one policy is the shape that produced this codebase's last two visibility defects.

## Where the bytes live

**This needs no larger database.** Postgres already holds only metadata — id, organisation,
request, hash, filename, storage key — and `documents.ts` writes the bytes to disk under
`DOCUMENT_DIR`, sharded by key prefix. Nothing is stored as `bytea`, and nothing should be. A
thousand tenders carrying fifty documents each is fifty thousand small rows.

What changes is where the bytes go. Local disk is correct for development and wrong for
production: it has no redundancy, does not survive a replaced container on most hosts, prevents a
second application instance, and its backups sit outside the database's. Packs are also larger than
intuition suggests — surveyed platforms cap submissions anywhere from 10MB to 2.14GB with no
document limit, and construction packs carrying drawings run to multiple gigabytes.

**Bytes move to S3-compatible object storage behind a narrow interface** — `put`, `get`, `delete`,
keyed by content hash. The interface matters more than the provider: local disk stays the
development implementation so tests need no network, and production binds the same interface to a
bucket. The existing code already separates metadata from bytes, so this is one file.

**Cloudflare R2 is the recommended provider, for one specific reason: egress is free.** A tender
pack is downloaded by every supplier who considers bidding, which is precisely the access pattern
that makes S3 egress expensive. Any S3-compatible provider works; nothing in the design depends on
the choice.

**Content-addressing and object storage suit each other.** The key is the hash, so integrity is
checkable without a database lookup, a corrupted object is detectable on read, and the same file
attached to ten tenders is stored once. Deduplication is a property of the scheme rather than a
feature to build.

**Encryption splits along the same line as the stores.** The private store keeps encrypting before
upload, so the provider holds ciphertext and a leaked bucket yields nothing. A published pack
document needs no encryption — it is meant to be read — which also means it can be served from a
CDN edge rather than through the application.

**Size limits are policy, not architecture.** No standard exists across the platforms surveyed, so
the limit is configuration with a conservative default, enforced before upload begins rather than
after. Chunked and resumable upload, and what happens to a deadline when an upload is in flight
when it passes, are deliberately out of scope here and flagged for sub-project 2, where submission
timing becomes load-bearing.

## Objects

### `pack_documents`

One row per *version* of a file. Never updated; never deleted.

| column | notes |
|---|---|
| `id` | uuid |
| `request_id` | the tender |
| `kind` | `reference` \| `returnable` \| `process` |
| `filename` | as published |
| `content_sha256` | the storage key; content-addressed |
| `byte_size` | |
| `media_type` | |
| `supersedes` | nullable, points at the row this replaces |
| `created_at` | |

Three kinds, because they behave differently. **Reference** is read-only material (specification,
drawings, conditions of contract). **Returnable** is a template the bidder completes and submits
back (form of tender, pricing schedule). **Process** changes during the tender (the Q&A register,
addenda).

Superseded rows stay served. Proving which version a bid answered requires the old version to still
exist, and overwriting in place destroys the only evidence that matters.

### `pack_versions`

| column | notes |
|---|---|
| `id` | uuid |
| `request_id` | |
| `ordinal` | 1 at publication, +1 per addendum |
| `manifest_root` | see below |
| `deadline_at` | the bid deadline *as of this version* |
| `rubric_hash` | what bids will be scored against |
| `published_at` | |
| `addendum_id` | null for ordinal 1 |

The deadline and the rubric hash live **inside** the version because both are part of what a bidder
commits to. UK statute defines the terms of a procurement to include the award criteria; the same
logic applies commercially, and it is why the rubric belongs in the versioned set rather than in
separate configuration.

### `addenda`

| column | notes |
|---|---|
| `id`, `request_id` | |
| `number` | sequential per request, from 1 |
| `pack_version_id` | the version it creates |
| `summary` | what changed, in prose |
| `issued_by`, `issued_at` | |

An addendum always represents a material change. A clarification that changes nothing does not
create one, and a fundamental change cancels the tender rather than amending it — so there is no
tier column here, because every row is the same tier.

**An addendum is the only instrument that may change a published pack.** Not a convention — the
write path enforces it. A deadline extension is itself a change and travels as an addendum.

### `clarifications`

| column | notes |
|---|---|
| `id`, `request_id` | |
| `asked_by_org` | recorded, never displayed |
| `question`, `asked_at` | |
| `answer`, `answered_at` | |
| `published_at` | null until disclosed |
| `addendum_id` | set when the answer changed the pack |

Answering and disclosing are separate states so answers batch-publish simultaneously. A private
reply to one bidder is an unequal advantage, which is why the asker is suppressed even in the
buyer's own view: routing a question to whoever can answer it should not reveal who asked.

### `pack_acknowledgements`

| column | notes |
|---|---|
| `request_id`, `org_id`, `pack_version_id` | |
| `acknowledged_at` | |

Two gates, matching what the suites enforce. **Terms acceptance** before bidding is possible at all
(Ariba's Bidder Agreement; Jaggaer's prerequisites, which distinguish acknowledge-to-view from
acknowledge-to-bid). **Per-version acknowledgement** before a bid is accepted against that version.

### `pack_downloads`

| column | notes |
|---|---|
| `request_id`, `pack_document_id` | |
| `org_id` | nullable |
| `anon_token` | nullable; set when not signed in |
| `at` | |

Not analytics. This is the notification scope when an addendum issues — reach everyone who took the
documents, not everyone who was invited.

## The manifest

```
manifest = {
  schema: "sealedrfq.pack.v1",
  request_id, ordinal,
  deadline_at,
  rubric_hash,
  files: [ { filename, content_sha256, kind }, … ]   // sorted by content_sha256
}
manifest_root = sha256(canonical_json(manifest))
```

Sorted by hash rather than filename, so a rename that does not change content does not change the
root, and two callers who disagree about ordering still agree about the pack.

**Anchored on Arc at publication**: the root and the request reference, nothing more. That is the
entire on-chain footprint of this sub-project.

## Binding a bid to what it answered

The bid carries the `manifest_root` it was priced against.

Today, across every platform researched, proof is a bidder typing addendum numbers onto a form and
a buyer reconciling them by hand; the research found no evidence that any commercial platform binds
a bid to a document version cryptographically. Here the question becomes a string comparison, and
the buyer can distinguish three states at opening:

- **current** — root matches the latest version
- **stale** — root matches a superseded version, so the bidder priced an older pack
- **unknown** — matches no version of this tender

Stale is a decision for the buyer, not an automatic rejection; it is exactly the case that the
acknowledgement rules exist to surface.

**The bidder receives a receipt**: submission time, manifest root, bid commitment. Something they
hold. It is structured to accept a qualified electronic timestamp later — eIDAS Art 41(2) gives one
a presumption of integrity of the data bound to it — but that needs a qualified trust service
provider and is not day-one work.

## The policy layer

A policy is declarative data. Deadline computation is a pure function over it, testable without a
database.

```
computeDeadline(policy, procedure, flags, dispatchedAt, packComplete) → Date
```

The shipped policy is `private`: no statutory minimum, the buyer sets the deadline, and the only
rules that bind are the ones below. Regime entries added later supply minimums, modifiers, calendar
rules and standstill without the core changing.

### Change tiers

| tier | effect | decided by |
|---|---|---|
| clarification | no deadline movement | the system, when the pack is unchanged |
| material | extension required; mints a new pack version | the buyer, when the pack changes |
| fundamental | cancel and reissue; refused as an addendum | the buyer, explicitly |

A fundamental change is one that would have drawn **different bidders** — not one that changes what
they would price. The system cannot judge that, so it is the buyer's declaration, and choosing it
refuses to mint a version rather than silently doing the wrong thing.

Under the `private` policy no extension is automatic. The hook exists because regimes make it
arithmetic: a question asked in good time whose answer lands within six days of the deadline forces
an extension under EU rules, and the platform holds every input needed to enforce that — question
time, answer time, deadline. No incumbent does.

## Access and notification

Who may read a published pack document is decided by who may see the tender, not by holding its
hash. Under the `private` policy that is the owning organisation and the invited suppliers. An open
tender widens the audience without the store changing, and a regime that forbids a registration
wall widens it to anyone — which is why the store does not assume an account exists.

Anonymous download therefore only arises for a tender whose audience is wider than its invitee
list. Where it arises it is logged against a token. Identifying yourself is optional and
buys direct notice of addenda. Publication to the pack page is the primary notification and direct
notice the secondary — which is also what "reasonable efforts to reach every supplier that
downloaded" implies in the regimes that require it.

## What this deliberately excludes

- **Statutory timing, standstill, debriefing, notice publication, eForms.** Policy entries, later.
- **Counter-terms negotiation.** A bid that qualifies the buyer's terms is a non-compliant
  counter-offer; the primitive is a structured deviations register keyed to clause references, and
  it belongs with evaluation in sub-project 2.
- **Document preview, redlining, e-signature on the pack.** Not needed to complete a cycle.
- **Virus scanning and format conversion.** Real operational requirements, not architecture.
- **Chunked and resumable upload**, and what a deadline does to an upload still in flight. Deferred
  to sub-project 2, where submission timing becomes load-bearing.
- **The opening state machine.** Sub-project 2, and it needs a contract change.
- **Anything the scope test excludes**: supplier lifecycle management, delivery-quality KPIs,
  contract lifecycle, spend analytics. Not deferred — not ours.
- **The upstream and downstream connectors themselves.** This spec only keeps them possible, by
  giving every object a stable external identifier and emitting events at the seams.

## Testing

- `computeDeadline` and the manifest builder are pure: property tests over ordering, canonical
  form, and the three bid-binding states.
- Tenancy negative tests follow `packages/db/test/tenancy.test.ts`: an organisation with no
  relationship to a tender sees no pack document, and the test asserts no fixture is discoverable so
  it cannot pass vacuously.
- Mutation testing on the write-path enforcement: removing the addendum requirement must fail a
  test that proves a published pack cannot otherwise change.
- A superseded document stays served after being replaced — the property the whole binding rests on.

## What needs a lawyer before you claim compliance

The research could not verify everything, and the spec cites rules rather than certifying them.
Before telling a buyer this meets any regime:

- EUR-Lex returned HTTP 403 throughout; the EU Directive was read from the legislation.gov.uk
  mirror of the EU-derived text.
- The UK time-limit table came partly from Cabinet Office guidance rather than the Act.
- eIDAS 2.0 (Regulation (EU) 2024/1183) was not researched at all.
- The Commission proposed replacing the 2014 Directives in September 2026 (COM(2026) 590) — a
  proposal only, but it would cut six procedures to three.
- Whether NDA-gating a pack is compatible with the EU duty of free access from the notice date is
  unresolved; no authority was found either way.

## Migration

Additive. `documents` is untouched as a table, though its byte-writing moves behind the storage
interface described above — a change that can land before or after the pack work, since nothing in
the pack design depends on which implementation is bound. `requests` gains nothing; the pack hangs
off `request_id`.
Existing tenders have no pack and continue to work — `pack_versions` simply has no rows for them,
and the publish flow reports that rather than inventing one.

The current publish flow commits `metadataHash` over the request's id and title and leaves
`metadataURI` empty. Once a pack exists, `metadataURI` points at the published pack and
`metadataHash` becomes the manifest root — which is the gap the architecture audit ranked highest.
