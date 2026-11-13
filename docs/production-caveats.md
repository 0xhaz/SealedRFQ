# Production caveats

Written 2026-11-12 against `main` at `1e0f2a3`, for a judge, an auditor, or the engineer who picks
this up next. Every statement below was checked against the code, not copied from another document
in `docs/`.

It is meant to be readable without reading the code. Where a claim turns on something specific, the
file is named so it can be checked; where something is untested or unexercised, that is said
plainly rather than softened.

**The one-sentence version.** SealedRFQ demonstrates a real cryptographic chain — a Concordium
identity proof, verified on Arc by the contract itself rather than by a trusted signer, gating who
may bid on a sealed-bid tender — and almost everything *around* that chain, including who an
organization is, who may sign for it, and what a tender's documents say, is scaffolding that has
not been built, has not been enforced, or has not been run.

---

## 1. What is actually real

Worth stating first, because the rest of this document is subtractive and a reader could otherwise
conclude there is nothing here.

- **A Concordium agent registration that a stranger can verify from an agent id alone.** SealedRFQ
  is agent 1 in CIS-8004 on Concordium testnet, Active, with the SHA-256 of its agent card anchored
  on chain and matching the bytes the site serves. `verify-agent.mjs 1` checks this the way an
  outsider would, trusting neither our records nor the card's claims about itself. `/evidence` runs
  the same function rather than reciting a stored result. (The number of individual checks is
  recorded inconsistently across `docs/` — ten in one place, fourteen in another, against 19
  `check()` calls in `packages/concordium/src/verifyAgent.ts`. The implementation is shared, so the
  page and the script cannot disagree; only the prose about them does.)
- **An identity proof verified by the contract, not by a signer.** `ConcordiumQualifier` on Arc
  verifies a Concordium finality certificate itself — a BLS12-381 aggregate signature over
  EIP-2537 precompiles, about 484,000 gas — before recording a qualification. There is no trusted
  attestor in the path and therefore no attestor key to steal. This is the project's strongest
  claim and it is genuinely demonstrated: one qualification recorded live on 2026-11-10 from a real
  wallet-produced presentation.
- **A qualification gate the contract enforces, at both ends.** A tender that demands a Concordium
  check refuses an unqualified bidder calling `commitBid` directly with no front end in the path,
  and asks again at award, so a supplier whose qualification lapsed between bidding and payment is
  refused the money while the tender survives for other bidders. Tested in
  `contracts/test/unit/QualifiedRFQRegistryV2.t.sol`.
- **Replay protection on the proof, in two layers.** The challenge seeds the proof's Fiat-Shamir
  transcript, so a proof made for one challenge cannot be presented under another; and the
  challenge itself is single-use, enforced in the `WHERE` clause of a conditional `UPDATE`, with a
  test that claims one challenge eight times concurrently and expects exactly one winner.
- **A proof bound to a bidder address.** The challenge's purpose is `tender:<id>:bid:<address>`, so
  a proof obtained for one address is refused for another. Verified live.
- **Tenant isolation in the database, with negative tests.** Row-level security, an app role whose
  column grants are deliberately narrow, and `SECURITY DEFINER` readers that re-check their own
  preconditions. `packages/db/test/tenancy.test.ts` and `directoryProfile.test.ts` attack it by
  reading as the wrong organization and by selecting withheld columns, and get `42501`.
- **Documents encrypted at rest behind a membership check.** AES-256-GCM, with access keyed to
  organization membership rather than to knowledge of a URL.
- **Two places where a model is refused rather than mislabelled.** The evaluator throws at startup
  if `LLM_PROVIDER` names anything but its deterministic scorer, because the provider name is
  written into a permanent on-chain attestation and no provider is implemented. The copilot throws
  at module load if `COPILOT_ROLE` asks it to score, rank or award.

---

## 2. What "verified" does not mean

This is the caveat that matters most, because the word appears on pages that help decide who may
bid.

### 2.1 On testnet the identity provider attests without checking anything

The qualification policy names identity provider **0 on Concordium testnet**, which is the test
issuer. It issues a credential to anyone who asks; no document is examined. A testnet identity needs
no real ID. `/evidence` says this in terms — "On testnet the issuer attests without checking
anything at all" — and the sweep confirmed the statement is present wherever the policy is shown.

Everything in §2.2 therefore applies *on top of* the fact that on testnet there is no check at all.

### 2.2 Even with a real issuer, a verified identity is narrow

A verified Concordium identity means an identity provider checked documents at some point and has
not revoked the credential. It is **not** evidence:

- that the company trades, or exists as a going concern;
- that it is solvent;
- that the person holding the credential may contract for it;
- of beneficial ownership;
- of any sanctions, debarment or PEP screening;
- of any capability, certification or past performance.

### 2.3 The jurisdiction is hard-coded, deployment-wide — and gate G11 is not met

`apps/web/lib/v2/qualification.ts` fixes the policy for the whole deployment:

```
issuers: [0], allowedCountries: ["DK", "FI", "NO", "SE"], basis: "residence"
```

Three consequences a reader should not have to find out by bidding:

1. **G11 says "no hard-coded jurisdiction". This is a hard-coded jurisdiction.** The gate is not
   met. A buyer cannot set the jurisdiction for their own tender; there is no per-tender policy.
2. **The chain says something different from the gate.** Every tender the application publishes
   carries `region = "global"` (§4.2), while a gated tender admits only Nordic residents. A supplier
   reading the chain sees a global tender they are silently ineligible for.
3. **The predicate is residence, not establishment.** It says where a *person* resides, by set
   membership so the specific country is not revealed. It says nothing about where a company is
   registered or where it would perform the work.

### 2.4 A proof binds a credential to an address — not a person to an organization

Three gaps, each stated in the code that has them:

- **Nothing checks that the proof's holder controls the bidder address.** The purpose binds a proof
  to an address; no signature over that address is ever required. Under the full design the bidder
  would be an `organization_signers` row whose control was established by signature. That layer is
  not built.
- **The nullifier binds a credential, not a person.** It is stable per credential and per tender, so
  a second wallet using the same credential collides. One Concordium identity can back several
  credentials, so it resists casual duplication and not a deliberate sybil.
- **Nothing ties any of it to an organization.** Qualification is recorded on Arc per wallet and per
  tender. There is no record anywhere that organization X is qualified.

---

## 3. What the directory and the profile claim, and on what basis

### 3.1 `verification_status` can read `issuer_verified` while nothing ever sets it

`organizations.verification_status` accepts `self_declared | pending | issuer_verified | expired |
revoked`. The directory renders `issuer_verified` as **"Company verified (as recorded)"**.

**Nothing in the application writes it.** Migration `0017` deliberately removed it from the app
role's `UPDATE` grant — its own comment explains that leaving it there would let an organization
mark itself verified and have the directory display that as company verification — and
`profile/actions.ts` says the field "is not a field here and must never become one". A direct
`UPDATE` from the app role raises `42501`, which `directoryProfile.test.ts` asserts.

So the state is reachable only by someone with admin database access. And the record it would set
holds **no issuer, no date and no evidence**, and **nothing expires it**. The badge's own text says
all of this beside it, which is the right mitigation, but the shape is worth being blunt about: it
is a column that says "an issuer verified this company" with no issuer, no date, no evidence, no
expiry and no writer.

### 3.2 Two of the RFC's four verification tiers do not exist

`apps/web/lib/v2/trustTiers.ts` returns one of two tiers: `self-declared` or `company verified`.
It also ships `UNREPRESENTED_TIERS`, which names the two missing ones and what each would need:

- **Identity verified** — a record that a named person with authority for this organization was
  verified, by whom and when, tied to the organization rather than to a user's wallet. No such
  record exists.
- **Criterion qualified** — a qualification against a stated criterion, read for this organization.
  Blocked twice over: qualification on Arc is per wallet and per tender, and the
  organization-to-wallet link that does exist is visible only to the organization itself, so a
  directory can never read another organization's.

Listing the gaps in the shipped code rather than approximating the tiers is the right call, and it
is also an admission that two of four tiers are decoration.

### 3.3 `pending`, `expired` and `revoked` all render as self-declared

Correct, and worth knowing: a supplier whose verification was **revoked** is shown at the same tier
as one who was never checked, distinguished only by a label.

---

## 4. The publish flow

### 4.1 It has never sent a transaction on Arc testnet

`docs/publish-flow-report.md` states it outright: *"No transaction was sent on Arc testnet. Nothing
in this work touched a chain."* This sweep did not find anything to contradict it. The RFQ 1
transactions that `/evidence` and the audit surface link to were sent by
`scripts/v2/demonstrate-qualification-gate.mjs`, not by the buyer path in the application.

So the escrow arithmetic, the permit, the deadline validation, the receipt parsing that reads the
RFQ id out of the logs, the gate transaction and the recovery paths for a published-but-unrecorded
tender are all **unexercised against a real chain**. They have unit tests. They have never taken a
buyer's money.

### 4.2 Several on-chain fields are placeholders or fixed defaults

Everything a tender publishes comes from `apps/web/lib/v2/publishParams.ts`. The following are not
derived from anything the buyer chose:

| Field | Value | What that means |
|---|---|---|
| `rubricHash` | `hashScoringRubric(STANDARD_RUBRIC)` | **Not a placeholder, and not per-tender.** It is the hash of the weights the evaluator actually applies — price 50, delivery 30, quality 20 — so the award's verification works and anyone can recompute it. What it is not is criteria the buyer chose: `requests` carries no rubric, so every tender published here commits to the same weights, and the publish page says so |
| `region` | `"global"` | Hard-coded. See §2.3 — it contradicts the gate |
| `retentionBps` | `0` | No retention is ever withheld |
| `transitWindow` | `0` | Fixed |
| `milestoneBps` | `[10000]` | Always a single milestone for the whole value. The milestone escrow model exists in the contracts and the application never uses more than one stage of it |
| `bidMode` | `0` (sealed) | Fixed, which is the right default for this product |
| `metadataURI` | the pack page's url, or `""` | Set from the pack — `<site>/tender/<request id>` for an openly-advertised tender, and empty where no url would resolve. See §4.3 |

### 4.3 A published tender commits to its pack, and usually does not point at it

**This section described an open gap and the gap is closed.** `metadataHash` is no longer a hash
over the request's id and title; it is the **manifest root of the pack version the tender commits
to** — one hash over the effective documents, the closing date and the rubric, the same value a bid
cites. A request with no published pack is refused rather than given an invented commitment, and
`requestCommitment` no longer exists. So a supplier can now prove which pack a bid was priced
against, and a buyer can prove what it published.

What remains, stated narrowly:

- **The url is usually absent, and that is deliberate rather than unfinished.** `metadataURI` is
  only set where the pack page would actually serve the reader: migration 0026 admits a stranger to
  `/tender/<id>` only for a request that is **not** `invite_only`, and `invite_only` defaults to
  true with nothing in the application setting it false. For every tender today the field is
  therefore `""`. The alternative was a url resolving to a 404, which on that route is the same
  answer as *no such tender* — a false statement about a funded tender, written permanently. The
  commitment is made either way. It is also `""` when `NEXT_PUBLIC_SITE_URL` is unset at build
  time, because a guessed host in immutable storage is the same false statement by another route.
- **A commitment is not a disclosure.** A supplier who does not already hold the pack cannot derive
  it from the root, so for an invite-only tender the documents still have to reach bidders through
  the workspace or out of band. What the chain now gives them is the means to *check* what they
  were given, not the means to find it.
- **Nothing records which version a tender committed to.** `chain_tenders` has no column for the
  root, so if an addendum is issued while a tender is being signed, the tender can commit to a
  superseded version. The recording step compares the committed root against the current version
  immediately afterwards and tells the buyer, which makes that case known rather than silent — but
  it is not persisted, and the chain's claim cannot be amended.
- **The url points at an HTML page, and this repo's only reader of the field wants JSON.**
  `apps/agent`'s `loadMetadata` fetches `metadataURI` expecting JSON; for an open tender it will
  get HTML, throw, and fall back to the default rubric with a warning. It fails safe, but a JSON
  view of the pack is what one would want to have pointed at and the value is permanent.

One smaller residue on the same subject, from the sweep: the on-chain **invitee list is addresses in
clear**, so a gated tender's invitation list is public and permanent. (The other — that a short
request title was subject to a dictionary attack because `metadataHash` committed to it — is closed
by the change above: no title is hashed onto the chain any more.)

### 4.4 There is a window in which a gated tender is ungated

`requireConcordium(rfqId)` is a second transaction, separate from `createRFQ`, and it is the
buyer's call by design — a deployment-wide switch would force the gate onto tenders that cannot
have it. Between the two, the tender exists and accepts bids from anybody.

This is the contract's design and the application surfaces it: if the gate transaction fails, the
tender is recorded as published with no qualification period and the buyer is told it is currently
ungated. `docs/g3-evidence.md` records the real window as two blocks, with nobody bidding in it.

**It is not closable from the application**, and two further properties are worth knowing:

- **`requireConcordium` is irreversible.** There is no call that removes the requirement. A buyer
  who gates a tender and then finds no supplier can qualify has no way back.
- **A gated tender cannot be awarded while the gate is unavailable.** `_screenWinner` reverts with
  `ConcordiumQualifierNotSet` if the qualifier is unset, and the epoch registry is fail-closed
  (§6.1), so a committee lapse blocks awards as well as qualifications.

### 4.5 The workspace invite list and the on-chain invite list are two different things

The workspace invites organizations; the contract invites addresses; nothing joins them. The
publish form refuses to proceed silently when a request is invite-only in the workspace and the
on-chain list is empty, and says why — which is the right behaviour, and also a statement that the
two notions of "invited" are not connected.

### 4.6 Once a tender is on chain, its closing date can never move again

**The closing date is now one value, which closes a gap.** `pack_versions.deadline_at` is hashed
into the manifest root and is what a supplier reads as "Bidding closes"; it is also what the publish
flow puts on chain as `bidDeadline`, which is the value `RFQBase` actually enforces. Those used to be
two separate inputs — one published, one typed again on the publish form — with nothing comparing
them, so a tender could advertise one closing date and refuse bids at another. The publish form no
longer asks for a closing date at all.

**And this is the capability that costs.** `RFQRegistry` takes `bidDeadline` once, at creation, and
there is no call that changes it. So once a tender has been published to a chain, **an addendum that
moves the deadline is refused** — the data layer refuses it, with a sentence saying why, and the pack
page removes the field and states the reason before a buyer types a date.

That is a real restriction on an ordinary procurement act. The spec says "A deadline extension is
itself a change and travels as an addendum", and the change tiers permit a later deadline as a
material change; both remain true for a pack that is published here and not on chain, where an
extension is simply the date that reaches the chain when the buyer signs. What is refused is an
extension *after* the commitment, because the pack would then publish a closing date the contract
will not honour: a bid arriving after the on-chain deadline is refused whatever the pack says, and a
supplier relying on the published extension pays a deposit to discover it. A false statement to every
bidder, with escrowed money behind it, is worse than a missing capability.

**And there is no instrument in this product that recovers from it.** The `fundamental` tier
prescribes cancel-and-reissue for a change this size, and the buyer-facing wording used to say so —
which was a dead end dressed as a button, for three reasons:

- `cancelRFQ` exists in `RFQRegistry.sol` and **has no caller in `apps/web`**. The only occurrences
  in this repository are bundled ABIs. There is no cancel control on any page.
- `cancelRFQ` reverts with `CannotCancel()` unless `status == Open && commitCount == 0`. So in the
  case a buyer most wants to extend — a tender that already has bidders — the instrument does not
  exist **on chain** either. Past the first committed bid the closing date cannot be changed by
  anyone, by any route.
- "Reissue it" cannot be done on this request. `publishedOnRegistry` withholds the publish control
  permanently once a link is recorded, and `chain_tenders` has no status column and no DELETE grant,
  so replacing the tender means a **new request with its own pack**, its own root and its own
  address — while this one's published pack stays published and its on-chain `metadataURI`, where
  one was written, keeps pointing at it. And because the freeze keys on a `chain_tenders` row
  existing rather than on the tender's on-chain phase, cancelling on the registry does **not**
  reopen this pack's deadline.

So what a buyer in that position actually has to do is act outside the product, in two steps: send
the registry's cancel from their own wallet while it is still accepted, and raise a new request with
a new pack. The refusal in `issueAddendum`, the note on the pack page, the `fundamental` tier's own
wording and the publish page's cancellation paragraph all say that now, and none of them names a
control. Making the deadline extendable needs a contract change and is not an application fix.

---

## 5. Authority, signers and wallets

### 5.1 A value-band signer nomination is enforced only for who may write it

`organization_signers` records which of an organization's linked wallets may sign for it, with an
approval scope (`award` or `payment`) and a value band. Writing a nomination is properly gated: it
requires an admin, the wallet must belong to a member, the band must be well-formed, a revocation
cannot be undone, and changing a band is a revoke plus a new nomination so the history survives.

**Nothing reads it to decide anything.** The only consumers in the entire tree are the two settings
pages that display the list. No contract consults it; no code path in the publish, award, reveal or
qualification flow consults it; the `organization_signers` table is not referenced by anything that
transacts. The wallets page says so in its own words: not checked is "that a signer ever acts within
its band, or that the chain agrees."

So a nomination is a record of an intention. A wallet with no nomination, or one acting far outside
its band, is refused by nothing.

### 5.2 `account_type` on a wallet link is caller-asserted

Migration `0013` added `account_type` with a `CHECK` over `eoa | contract` and its comment is
explicit that "the intended caller passes `verifyWalletSignature`'s `accountType` straight through,
and the `CHECK` only" constrains the string. The database cannot verify it. The wallets page renders
it as "Safe or contract account" or "Ordinary account".

Three related limits, from `docs/settings-surface-report.md` and confirmed in the code:

- The organization binding lives in the signed text, not in a column; `wallet_challenges` has no
  organization field and `consume_challenge` returns only wallet and expiry.
- **A contract account's owners can change after linking and nothing re-checks.** "Verified" on the
  page is a date, not a live check.
- Wallet challenges are never swept.
- EVM only. There is no Concordium account linking.

---

## 6. Operational fragility

### 6.1 The qualification gate stops working every 24 hours unless a job runs

`ConcordiumEpochRegistry` holds the Concordium finalization committee for a reward period, which is
**24 hours**, and it is **fail-closed**: a period with no committee registered refuses every
certificate, so every qualification stops. `.github/workflows/concordium-committee.yml` re-registers
it every six hours — deliberately more often than the period, so three consecutive failures can pass
unnoticed and the registry is still current — and the job fails unless the registry is actually
current when it finishes.

The dependencies are a scheduled GitHub Action (best-effort; the workflow comment acknowledges it
can be late), a repository secret holding the signing key, a public Arc RPC and a public Concordium
gRPC endpoint. `/evidence` renders `periodsBehind > 0` as a failure rather than a tick, which is
correct: that state is the design working *and* an outage of the feature.

### 6.2 On Arc testnet, a known-compromised key is the admin

Recorded in full as PII-2 in [`pii-sweep-report.md`](pii-sweep-report.md). In short:
`docs/workplan.md` records that every key in `.env.testnet` is treated as compromised, the V2
deployment's `admin` is from that set, and `QualifiedRFQRegistryV2.setQualifierV2` is gated on
`Roles.ADMIN`, which is `0x00` — OpenZeppelin's `DEFAULT_ADMIN_ROLE`, the role that key holds. So
on that deployment the gate is defeatable by whoever holds that key, either by repointing the
qualifier or by re-granting `QUALIFIER_ROLE`. Balances are zero and nothing of value is at risk, but
a judge reading `/evidence` is not told this, and the demonstration's meaning depends on it.

The mainnet deployment is V1, has `rfqCount` 0, has never held a balance, and is kept as an
immutable reference rather than upgraded.

### 6.3 The CIS-8004 registry on testnet cannot reference the agent's key

The CIS-8004 instance on testnet stores the *mainnet* CIS-8 address, so no `external_reference` is
acceptable to it however correct the binding is — which is why `agentRegistration.json` records
`referencedFromRegistry: false`. The binding itself is a CIS-8 fact and `ownerOfKey` answers for it
directly, so the verifier resolves the key through CIS-8 rather than through the agent's reference.
This is a testnet defect in somebody else's contract, handled correctly, and it means one link in
the badge chain is verified out of band rather than from the agent record.

### 6.4 The Concordium half has no local chain and is testnet-only

Agent registration, CIS-8004 badges, CIS-8 key binding and identity presentation cannot be run
locally at all. Every test that touches them either runs against testnet (`CCD_LIVE=1`, eleven
tests) or against a fixture.

---

## 7. What the application cannot tell you afterwards

### 7.1 There is no event index, so nothing is attributed per event

No table in the workspace schema records an application event, and nothing links a single on-chain
event to the wallet, member or organization behind it. The audit surface is explicit that the
evidence it shows is **deployment-level, not attributed to the organization or request**.

`chain_tenders` (migration `0018`) does link a workspace request to the RFQ number it became, which
is newer than `docs/audit-surface-report.md` describes. What remains absent is everything finer:
there is no per-event attribution, no request version history, and no organization-to-qualification
link.

### 7.2 The copilot persists nothing, so two runs can disagree with no record

No migration defines a table for an analysis; the agent's copilot endpoint has no `GET` because
"nothing is stored, so there is nothing to read back"; the analysis page is `force-dynamic` and
re-resolves every citation at render time.

That is the right default for a tool that must not look authoritative — but it means a second run is
a second model call, there is no record of what any particular buyer saw, and nothing can be
reproduced after the fact. The page says so. Three further properties follow:

- Every quote shown has been found in the response it is attributed to, **on the rendering machine,
  at render time** — not by the service that produced it. A statement whose sources all failed that
  check is dropped, and the count of what was removed is printed next to what was kept.
- The analysis is labelled with the model that **answered**, which can differ from the one asked
  for: the request sets `fallbacks: "default"`, so a safety-classifier refusal can be answered by a
  substitute model.
- Pressing the button **sends every selected RFI response, in full, to `api.anthropic.com`**. That
  is confidential supplier material leaving the deployment, by design, each time. The responding
  organizations are not named to the model (sources are aliased `S1`, `S2`, …) and ids and filenames
  are not sent, but the **RFI title is**, so a buyer who puts a counterparty's name in a title sends
  it.

### 7.3 An anonymous clarification is not anonymous

A supplier may ask a question on a tender anonymously, and the asker's address can be recovered by
any reader from the entry they are given. PII-1 in [`pii-sweep-report.md`](pii-sweep-report.md) has
the mechanism; `apps/agent/test/clarificationAnonymity.test.ts` proves it. No V2 surface reads the
endpoint, but the endpoint and its data are live on the deployed agent.

### 7.4 The pack download log can be padded, by anybody, permanently

`pack_downloads` is the addendum notification scope: when an amendment issues it must reach everyone
who took the documents, not everyone who was invited. It is append-only on purpose — a buyer that
could prune it could shrink the set an addendum had to reach and then say it had reached everyone —
and the consequence is the same fact read the other way: **a row nobody can remove**. Each `GET` of
a public download url writes one, there is no rate limiting anywhere in the application, and the
public pack page hands out the request id and every document id. So a deliberate caller can make the
list long enough to be unusable, and nothing through the application role can take any of it out.

Two mitigations and their limits, so that nobody reads more into them than is there:

- Three crawl controls (`rel="nofollow"` per link, the page's `noindex, nofollow`, and
  `app/robots.txt`) cover the *compliant* fetcher, and only the last actually prevents a fetch. None
  of them affects a caller that does not care.
- Migration `0027` records, per row, whether the token was presented in a cookie or minted on that
  request, and the buyer's pack page shows how many addressees took one file and never came back.
  That **labels** padding; it does not bound it, and nobody may be dropped from the notification
  scope on the strength of it, because a genuine supplier's first download looks exactly the same as
  a crawler's only one.

What is recorded, which the public page now states in the same terms: one row naming the file and
the instant, against an opaque random token scoped to that one tender, for every visitor — including
a signed-in visitor with no part in the tender. The exception is the buying organization and an
organization invited to that tender, which are recorded by name: both are already known to the
tender and already owed direct notice. Rate limiting the route, and streaming rather than buffering
each blob, are both open.

---

## 8. Engineering practice

### 8.1 The contracts job in CI never runs the contracts

`.github/workflows/ci.yml` runs, in order: `arc-forge fmt --check`, `arc-forge build --sizes`,
`arc-forge test -vv`.

`arc-forge fmt --check` **fails on 19 files** — confirmed by running it, exit 1, diffs in
`src/concordium/{ConcordiumQualifier,BLS}.sol`, `src/rfq/{SealedRFQAdapter,SealedBid}.sol`,
`src/interfaces/IRFQRegistry.sol`, eleven test files and both scripts. A failing step fails the job
and the steps after it do not run.

So Solidity formatting is not actually enforced, and — more seriously — **the contract build, the
unit tests, the property tests and the 5,000-run fuzz tests have not been running in CI.** Gate G5
is "escrow invariants hold under property tests"; `contracts/test/invariant/Accounting.invariant.t.sol`
exists and whether it passes is, on the evidence of CI, unknown. This is the single cheapest thing
on this list to fix and the one with the widest blast radius.

The `typescript` job (`pnpm lint`, `pnpm build`, `pnpm test`) is unaffected and does run.

### 8.2 Two near-misses worth keeping visible

Both are recorded in `workplan_v2.md` and both are the kind of defect this project's own argument is
about:

- `biome check --write` reformatted the checked-in agent card fixture, changing its SHA-256 — the
  one hash the registration attests to. `**/test/fixtures/**` is now ignored by the formatter, with
  a guard test that fails first and says why.
- The committee stake (about 2.7 × 10¹⁶ microCCD) exceeds `Number.MAX_SAFE_INTEGER`, so converting
  it through a double silently dropped the low digits of the one figure on `/evidence` whose whole
  purpose is comparison against a node. It is integer arithmetic now, with a test pinning it
  against what the lossy version produced.

### 8.3 Evidence on the audit pages is partly recorded rather than read

`apps/web/lib/v2/auditEvidence.ts` holds the qualification transaction hash, the bidder address, the
Concordium epoch (6535) and RFQ 1's two transaction hashes as **hard-coded constants**. The file is
honest about one of them — the epoch "is recorded here rather than read, because reading it needs
the agent service" — and `docs/audit-surface-report.md` lists the same thing under *Unsure*.

Where it is read live, it is read properly: `/evidence` re-runs the fourteen badge checks against
Concordium, reads the Arc contracts live, and recomputes the claim that joins them (that the key
bound in CIS-8 is the key holding `EVALUATOR` on Arc) inside the request. It keeps verified, failed,
absent and **unreachable** as four distinct outcomes, so "we could not ask" is never rendered as
"the answer is no". The hard-coded hashes are the exception, not the pattern, and they are labelled
with the network they were recorded on so a build pointed elsewhere cannot mis-resolve them.

One inconsistency found while checking: `docs/audit-surface-report.md` says committee period 272,
`workplan_v2.md` says 271, and `5042002-v2.json` says 272. The deployment file is authoritative; the
workplan entry is stale.

---

## 9. Stop/go gates, as they actually stand

From `workplan_v2.md` §"Stop/go gates", assessed against the code rather than against the ticks.

| Gate | Decides | Status |
|---|---|---|
| G1 | Concordium agent registration and badge verification | **Met.** Agent 1, card hash anchored, verifiable from an id alone |
| G2 | Real identity semantics with replay protection | **Met.** Driven with a real wallet 2026-11-10; two layers of replay protection, one of them observed working |
| G3 | Arc V2 rejects an unqualified direct `commitBid` | **Met**, and also at award. Tested with no front end in the path |
| G4 | Tenant isolation holds against API and URL attacks | **Met at the database layer**, with negative tests. Not red-teamed end to end — Phase 5's own red-team item is still open |
| G5 | Escrow invariants hold under property tests | **Unknown.** The invariant suite exists; CI has not been running it (§8.1) |
| G6 | Concordium x402 (optional) | Deferred, as the plan permits |
| G7 | Legacy safety | Satisfied 2026-11-10: mainnet `rfqCount` 0, zero balances, no customers. Stops being true the moment anyone posts a real tender |
| G8 | AI cannot award, release escrow or change criteria | **Met, and enforced in three places** rather than documented: configuration refusal at module load, a schema with nowhere to put a ranking and a forbidden-key walk that refuses the whole document, and aliasing so the model never learns who wrote what |
| G9 | Invitations cannot be bypassed by qualification alone | **Partly.** The contract screens invitees and qualification separately, so qualification alone does not admit an uninvited bidder. But the workspace invite list and the on-chain one are unconnected (§4.5), so "invited" means two different things |
| G10 | No unattended agent spending until the bypass is prevented in contract | Not reached; the plan's fallback (a human-approved delegated bid) is the intended scope reduction |
| G11 | No hard-coded jurisdiction, no implied legal certification | **Not met.** The jurisdiction is hard-coded deployment-wide (§2.3). The second half is honoured carefully — the limits of a verified identity are stated wherever the badge appears |

Phase 5's other items — the red-team pass over direct RPC, URL guessing and uninvited agents, and
the demo recording — were open when this was written.

---

## 10. If you are deciding whether to trust this with real procurement

Not yet, and the shortest honest list of what would have to change first:

1. **Fix CI** so the contracts are built and the property tests run (§8.1). Everything below is
   worth less while nobody knows whether the escrow invariants hold.
2. **Give an invited supplier a way to reach the pack the tender commits to.** The tender now
   commits to its pack's manifest root, but for an invite-only tender — which is every tender today
   — it carries no url, because the pack page is open to all or to none (§4.3). A bidder can check
   a pack it was given and cannot find one it was not. And let a buyer set the scoring criteria:
   `rubricHash` is a real commitment now, but to the same standard weights for every tender (§4.2),
   so "scored against a rubric fixed before bidding" is true and "scored against *this* tender's
   rubric" is not.
3. **Decide what `verification_status` means, and have something set it** — an issuer, a date,
   evidence, an expiry — or stop rendering it as company verification (§3.1).
4. **Make the signer nomination load-bearing** (§5.1), and establish that a bidder address is
   controlled by the organization whose credential was proved (§2.4). Those two together are what
   turn "a credential proved something" into "this company bid".
5. **Replace the hard-coded jurisdiction with a per-tender policy** (§2.3), which is also what
   closes G11.
6. **Re-key the Arc deployment away from the compromised admin** (§6.2), and say on `/evidence`
   which keys control what.
7. **Decide the clarification anonymity question** (§7.3) before anyone asks a question they
   believe is anonymous.
8. **Run the publish flow against a chain** (§4.1), twice from a clean state, which is Phase 4's
   own exit condition.

Items 1, 2 and 3 are the ones that would change an evaluator's reading of what this system is.
