# Architecture gap report — the V2 RFC against the code

What `docs/architecture_sealedRFQ_V2.md` (RFC-001 v0.5) requires, section by section, against what the
repository does, checked by reading the code rather than by trusting any document in `docs/`.

**Method.** The RFC was read in full. Every finding below names a file and line that was opened, and
every "absent" claim rests on a repo-wide search that would have found the thing had it existed; the
searches are quoted where the absence is the finding. Suites run to establish the baseline:

| Suite | Result |
|---|---|
| `forge test` in `contracts` (fork tests excluded) | 185 passed, 0 failed, 26 suites. Fuzz 1000 runs, invariants 256 × 64 (`foundry.toml:18-24`) |
| `npx vitest run` in `apps/web` | 415 passed, 47 files |
| `npx vitest run` in `apps/agent` | 128 passed, 12 files |
| `npx vitest run` in `packages/shared` | 71 passed, 1 skipped |

**15 findings: 2 critical, 4 high, 7 medium, 2 low.**

The three that matter most, in one line each:

1. **C1** — an app-published tender can never be awarded: the publish path writes a rubric hash no
   rubric can reproduce, so the evaluator always returns `NO_AWARD` and `award()` never finds its
   attestation.
2. **C2** — no supplier can qualify for any tender but RFQ 1: the only qualification page hard-codes
   `tenderId={1}`, while the publish form gates every tender by default.
3. **H1** — the anchored decision memo carries no Concordium provenance and the evaluator never
   checks its own badge, so the accountability claim lives on `/evidence` rather than in the record.

---

## 1. Requirements nothing in the code addresses

Ranked by what they would cost.

### C1 — critical — An app-published tender can never be awarded

Not "the rubric claim is weak". The award path is closed.

- `apps/web/lib/v2/publishParams.ts:271` writes `rubricHash: hashText(absentRubric(request.id))`,
  i.e. `sha256("sealedrfq.rubric.absent.v1\n<uuid>")`, and `:293` writes `metadataURI: ""`.
- `apps/agent/src/modules/evaluator/evaluator.service.ts:92-115` (`rubricFor`) loads the metadata
  document — `loadMetadata("")` returns `null` at `metadata.ts:116` — then falls back to
  `DEFAULT_RUBRIC` and compares `hashCanonical({schema:"sealedrfq.rubric.v1", criteria: DEFAULT_RUBRIC})`
  against the on-chain hash. A SHA-256 of canonical JSON cannot equal a SHA-256 of
  `"sealedrfq.rubric.absent.v1\n<uuid>"`, so `verified` is `false`.
- With `verified === false` the memo's rationale becomes "The rubric published with this RFQ does not
  match the hash fixed on-chain" and `decision` is `{outcome: "NO_AWARD"}`
  (`evaluator.service.ts:296-299`). `evaluateAndAttest` then anchors kind `AWARD_REJECTION` against
  subject `rfqId` rather than `AWARD_RECOMMENDATION` against `awardSubject(rfqId, winner)`
  (`:347-355`).
- `contracts/src/rfq/RFQRegistry.sol:111-115` reverts `EvaluationNotAttested` unless
  `attestationLog.isAttested(awardSubject(rfqId, winner), evaluationHash, AWARD_RECOMMENDATION)`.

So escrow taken by the publish path has exactly one exit: `closeNoAward`. RFC §12.2 P0 item 6,
§12.3 (1:32–2:30) and §8.10 step 4 are unreachable through the application.

**Aggravating: no path in the repository produces a rubric hash the evaluator can verify.**
`contracts/script/DemoLifecycle.s.sol:38` uses
`sha256("sealedrfq.rubric.v1{price:50,delivery:30,quality:20}")` — a hash of a string, not the JCS
hash the evaluator computes. The demo lifecycle works only because `:152` and `:175` attest their own
`memoHash` and never call the evaluator. The sole place the two agree is
`apps/agent/test/evaluator.test.ts:12`.

**Root cause, which is worse than the symptom.** Nothing persists a rubric.
`packages/db/migrations/0001_tenancy.sql:62-73` defines
`requests(id, org_id, type, status, title, parent_rfi_id, invite_only, created_at)` — no rubric
column, and `grep -n "ALTER TABLE requests" migrations/*.sql` returns only the RLS enable in
`0002_rls.sql:54`. There is no rubric table in any of the twenty migrations. The only route from a
copilot draft to a hashable rubric is `approveDraftCriteria`
(`apps/agent/src/modules/copilot/copilot.analysis.ts:349`), and
`grep -rn "approveDraftCriteria"` finds no caller outside `apps/agent/test/copilot.test.ts`.

**Cost:** the headline claim of the product — "scored against a rubric fixed before bidding, and
anyone can recompute it" — has no working instance, and a buyer who publishes loses nothing but
cannot finish.

### C2 — critical — No supplier can qualify for any tender but RFQ 1

- `apps/web/app/qualify/page.tsx:29` renders `<ProveQualification tenderId={1} />`. The literal `1`
  is the only tender id in the component tree: `grep -rn "ProveQualification"` across `apps/web`
  returns that one call site, the component itself and a prose reference in `PublishToArc.tsx:40`.
  The page's own comment records that the V1 bid page which held its twin is gone, "so this is now
  the only way to make the proof".
- Qualification is tender-scoped by construction:
  `ConcordiumQualifier.recordQualification(bidder, tenderId, …)` and
  `requireQualified(bidder, rfqId)` (`contracts/src/concordium/ConcordiumQualifier.sol:79, 135`),
  and `QualifiedRFQRegistryV2._screenBidder` passes `rfqId` (`:85`).
- `apps/web/components/workspace/PublishToArc.tsx:104` defaults `concordiumGate: true`, and
  `requireConcordium` has no counterpart that removes the requirement.

So the application's default publish produces a tender that nobody can become eligible for and from
which the gate cannot be lifted. `docs/production-caveats.md` §4.4 gets close — "A buyer who gates a
tender and then finds no supplier can qualify has no way back" — without noticing that this is the
case for every tender except RFQ 1. The contract-level gate G3 proves is unreachable from the
product.

**Cost:** the one thing the Concordium integration is for cannot be exercised by a user.

### H3 — high — §7.2's canonical `TenderManifest`, request versioning and approvals do not exist

`grep -rl` across `apps packages contracts` for each of `request_versions`, `policy_snapshot`,
`policySnapshotHash`, `evaluation_approval`, `audit_events` returns **nothing**. Consequences the
existing reports do not draw:

- **No second approver anywhere.** `requests` has no `approved_by`, `canonical_manifest_hash` or
  `workflow_version` (§9.6's `procurement_requests` names all three), and no approval table exists.
  §3.3 phase 05 ("Buyer author + independent approver"), §3.4 segregation of duties, §4.1 step 5,
  §9.6 ("group policy may require a second approver") and §12.2 P0 item 1 ("at least two members
  with distinct roles, authorization tests") have no implementation. The RFC's whole
  separation-of-duties story is absent, not partial.
- **No tender specification in the database at all.** A request is a title, a type, a status and an
  invite-only flag. There is no body, no `subjectHash`, no `documentBundleHash`, no
  `eligibilityPolicyHash`, no `contractTermsHash`, no `previousVersionHash`, no `minValidBids`, no
  `confidentialityLevel`, no `qualificationWindow`. `metadataHash` committing to id + title is the
  *symptom*; the cause is that there is nothing else to commit to.
- **No amendment log or frozen version.** `requests.title` and `status` are mutable with no history,
  so a published request can be edited after suppliers answered (§3.4 rubric freeze, §3.5 item 5
  "Every RFI has a frozen version and amendment log", §9.6 `request_versions`).
- **No signed, version-stamped response receipt.** `request_responses(id, request_id, org_id, body,
  created_at)` (`0001_tenancy.sql:86-93`) has no `version`, `response_digest`, `submitted_at` or
  `status`. §3.5 item 4 requires the app to "sign/version-stamp receipts"; §9.6's `rfi_responses`
  names all four columns.

**Cost:** every §3 governance control that depends on a frozen, approved, versioned artefact.

### H4 — high — Minimum competition still counts wallets, including ones whose eligibility has lapsed

`ProcurementPolicy.checkAward` tests `c.revealedBids` against `p.minRevealedBids`
(`contracts/src/governance/ProcurementPolicy.sol:41-43`), fed from `r.revealCount`
(`RFQRegistry.sol:132`), which is incremented in `revealBid` (`SealedBid.sol:70`). `revealBid`
performs **no** eligibility screening — `_screenBidder` is called from `_commit` (`:149`) and
`placeOpenBid` (`:92`) only — and `_screenWinner` re-checks the winner alone
(`QualifiedRFQRegistryV2.sol:69-74`). So a bidder qualified at commit and revoked or expired before
reveal still counts toward the competition minimum.

§6.5 says it in terms: *"Recompute eligible **distinct principals**, not simply `revealedBidCount`."*
§6.6 names `eligiblePrincipalCount` as the target metric and `revealedWalletCount` as "a useful
event counter, **not** competition".

Separately, concentration is still wallet-keyed: `buyerSupplierAwarded[buyer][winner]`
(`RFQRegistry.sol:26, 147`) indexes an address, so the `maxSupplierShareBps` cap
(`ProcurementPolicy.sol:52-60`) is evadable with a second wallet even on a gated tender. That is
F-04 verbatim, and §6.6's table assigns it to "New entity-aware risk engine; on-chain v2 if rule
must be unbypassable".

**Cost:** the F-04 fix is real at the qualifier and was not carried into the policy, so the two
rules the RFC singles out still mean what they meant in V1.

### M1 — medium — Invitations cannot be revoked or expired, on chain or off

- On chain: `RFQRegistry.addInvitees` (`:63-73`) has no counterpart; `_invited`
  (`RFQBase.sol:23`) is set-only-true and never cleared; `_screenWinner` re-checks qualification and
  not invitation.
- Off chain: `request_invitations(request_id, org_id, invited_at)`
  (`0001_tenancy.sql:76-82`) — no `token_digest`, `expires_at`, `revoked_at`, `status` or
  `accepted_at`.

§7.6 item 2 requires invitations that are "one-time, expire, cannot be forwarded to acquire
eligibility"; item 3 requires "an on-chain cancellation/revocation mechanism or correctly bounded
short expiration with documented revocation latency"; item 6 requires invitation revalidation at
award. ADR-022 asks to "Confirm permit scope, revocation, replacement invites". None of it is
expressible. §9.8's `tender_invitations` names every missing column.

### M4 — medium — The eligibility record is bound to no policy version and to no evidence

`ConcordiumQualifier.Qualification` holds `nullifier`, `checkedAtEpoch`, `expiresAt`, `present`
(`:45-51`). §6.5's permit additionally carries `eligibilityPolicyHash` and `proofReceiptHash`; a
`grep -rl` for either returns nothing. So:

- A qualification recorded under one eligibility policy stays valid if the policy changes. §3.6's
  publish-and-freeze and §6.5's "active tender policy hash" check have no on-chain anchor.
- Nothing links a qualification to the off-chain proof it rests on, and no table stores a receipt
  either — there is no `qualification_receipts` in any migration (§9.6 names it). §6.5's "permissioned
  access to the supporting proof or independently reproducible verification evidence" and §4.3's
  auditor pack entry for the eligibility predicate cannot be produced at all.

### M7 — medium — No reorg or finality handling in the indexer

`apps/agent/src/modules/indexer/indexer.service.ts:152-180` reads to `getBlockNumber()` with zero
confirmation lag and advances the cursor per chunk (`:206-211`). Events are filtered by address and
decoded client-side with no `(network, contract, txHash, logIndex)` identity and no rollback path.
§9.4 requires that identity, idempotent writes, replayable consumers and reorg handling "per network
semantics", plus "Do not report `verified` based on cached registry data beyond configured max age".

### Absent, and the RFC agrees they should be

Listed so the gap report is not read as silence: two-envelope RFP (§7.4, post-MVP), OCDS export
(§9.5, post-MVP), sponsored transactions (§8.6, stretch), a standstill/challenge window (§3.3 phase
14, which the RFC itself marks "not yet in current escrow"), and third-party arbitration (ADR-009,
open). No finding is raised against these.

---

## 2. Where the code and the RFC disagree — built differently, not missing

### M3 — medium — The deterministic scorer the RFC specifies is built, tested, and unused

`packages/shared/src/rubric.ts` implements §8.10 almost to the letter: schema
`sealedrfq.rubric.v2`, `weightBps` totalling exactly 10000 enforced by `parseRubric` (`:43-55`),
integer-only arithmetic with the division deferred to the end of each term (`:112-125`, `:136-146`),
a published tie-break cascade (`:156-163`), and `Evidence{criterionId, source, ref, value}`
(`:63-72`) answering §8.10's citation requirement. Its own suite covers reordering invariance and
hash stability.

The evaluator uses none of it. `evaluator.service.ts:16` defines its own
`Rubric = {price, delivery, quality}` as percentages; `:157` normalizes by
`weightTotal = price + delivery + quality || 1`, so weights need not total anything — §8.10 says
"Reject invalid weights or unspecified criteria" — and `:190-200` and `:225` score in floating
point, against §8.10's "integer arithmetic only" and test AI-04's bit-identical re-run. The
evaluator verifies `sealedrfq.rubric.v1` (`:100`, `:110`); the copilot drafts
`sealedrfq.rubric.v2` (`copilot.analysis.ts:327`, `:358`).

**Which looks wrong:** the evaluator. `rubric.ts` is the RFC's design and the better code; it should
be the scorer, and the v1 shape should go. Note that a rubric drafted by the copilot could not be
verified by the evaluator even if C1's storage gap were closed — the shapes differ, so the fix is
one change, not two.

### No EIP-712 `QualificationPermit` — deliberate supersession, and two fields were lost with it

§6.5 specifies a bidder-carried EIP-712 `QualificationPermit` with nonce, `validAfter`/`validUntil`,
`msg.sender == bidder` and domain checks; `grep -rl QualificationPermit` returns nothing. What exists
instead is a pre-registered, role-gated on-chain qualification whose freshness is anchored to a
Concordium finalization certificate verified on Arc
(`ConcordiumQualifier.sol:79-109` → `ConcordiumEpochRegistry.verifyCertificate`).

**Which looks wrong: neither.** This is the workplan's own stated intent — *"Concordium light client
… This replaces the signed permit as the source of eligibility"* (`workplan_v2.md`, Phase 2) — and it
is stronger on the RFC's own terms: there is no permit to replay, and §6.5's "An EIP-712 signature is
**not** replay-safe by itself" problem is dissolved rather than mitigated. ADR-007 explicitly left the
choice between "verifier-signed entitlement versus Merkle membership versus independently proven
cross-chain oracle" open, and this is the third option, built. The RFC text is what is stale.

Two of the permit's fields were genuinely lost in the swap and are recorded above as **M4**:
`eligibilityPolicyHash` and `proofReceiptHash`. The RFC's §6.5 interface sketch should be rewritten
around the epoch registry, keeping those two.

### The nullifier is keyed to a person, while the contract's comment says "entity"

`ConcordiumQualifier.sol:28-32` states that "Two wallets belonging to the same entity produce the
same nullifier for a given tender". The nullifier is an HMAC over the credential subject
(`packages/concordium/src/statements.ts:141-159`), and the only policy in the product proves
`countryOfResidence` — `basis: "residence"` at `apps/web/lib/v2/qualification.ts:27` — a **personal**
attribute. `statements.ts:135-139` admits the bound: *"It binds a credential, not a person."* The
contract's comment does not, and two employees of one company produce two nullifiers and count as two
principals.

**Which looks wrong:** the contract's comment, and `QUALIFICATION_POLICY.basis`. §6.6 and ADR-007B
require a *company* principal; `statements.ts:25-31` already lists the company attributes
(`legalName`, `legalCountry`, `businessNumber`, `registrationAuth`, `lei`) and
`qualificationStatement` supports `basis: "company"` — the deployment simply does not use it.

### H2 — high — Re-running an evaluation anchors a second, equally awardable recommendation

- `evaluator.service.ts:~307` puts `ts: Math.floor(Date.now() / 1000)` **inside** the hashed memo,
  so the `existing` lookup by `payloadHash` (`:~350`) misses on any call in a new second and
  `attest` is broadcast again.
- `AttestationLog` keys on `_attestations[subjectId][payloadHash]`
  (`contracts/src/governance/AttestationLog.sol:13`, uniqueness enforced at `:31-32` per *hash*),
  with no supersession, and `isAttested` is true for every one (`:49-52`).
- The two memos can name different winners: the `quality` term is read from mutable engagement
  history at evaluation time (`evaluator.service.ts:~173-177`) and is **not** part of `inputsHash`
  (`:~265`, which commits to budget, delivery window, rubric and bids only). So an auditor holding
  `inputsHash` cannot reproduce the score, and two valid recommendations for one tender can
  disagree, both awardable.
- `POST /rfqs/:id/evaluate` carries no `TokenGuard`
  (`apps/agent/src/modules/api/api.controller.ts:396-399`), unlike `award` (`:401-406`) and
  `qualifications` (`:415-417`). With x402 off — the default — an unauthenticated caller makes the
  EVALUATOR key broadcast a transaction once per second.

**Which looks wrong:** the code. G8 requires "idempotent side effects"; AI-08 requires "One operation
result" after a replayed request; AI-12 requires that a changed recommendation produce "a new
immutable version, signed reasons and authorized exception mechanism; **no silent overwrite**"; §8.3
requires a spending limit "per call, per tender, per day, per agent". The fix is to lift `ts` out of
the hashed payload (or key idempotency on `(rfqId, kind)` rather than the hash) and to guard the
endpoint.

### H1 — high — The anchored memo carries no Concordium provenance, and the evaluator never checks its own badge

`packages/shared/src/memo.ts:50-72` — `DecisionMemo` has `actor` (an address) and `model` (a string).
§8.2's `evaluator` block (`concordiumAgentTokenAddress`, `concordiumNetwork`, `externalArcSigner`,
`verifiedAtBlock`, `agentCardHash`, `policyVersion`, `modelId`, `promptTemplateHash`,
`evaluationCodeHash`) and §8.11's `AgentExecutionRecordV2.concordium` block are absent from the
schema, so the one artefact that is hash-anchored on Arc records nothing about the badge it is
attributed to.

Worse, nothing checks the badge on the path that signs.
`grep -rn "verifyAgent\|isActive\|ownerOfKey"` across `apps` finds `verifyAgentBadge` called only
from the web app (`apps/web/lib/v2/badgeEvidence.ts:63`, `apps/web/lib/v2/agentBadge.ts:34`);
`apps/agent/src/modules/evaluator/` imports nothing from `@sealedrfq/concordium`. So §8.1's first
step ("App→Reg: Verify evaluator Active, Card hash, linked signing key" *before* the evidence
bundle), §6.2 step 8 ("fail closed on invalid/revoked agent **at the application boundary**"), test
C-04 ("Revoke registry token/key → subsequent evaluation gated; stale cache cannot override
revocation") and test AI-09 ("Revoke evaluator badge during queued run → fail closed before
signing/attesting") have no implementation at all.

**Which looks wrong:** the code. The badge verification is excellent and is in the wrong process —
it runs where it is *displayed* (`/evidence`, `/agents`) and not where it is *relied on*.

### M5 — medium — The AWARDER prefilter omits the only cap that applies to the AWARDER

`apps/agent/src/modules/awarder/awarder.service.ts:30-50` hand-writes the `Policy` tuple with six
components. `IProcurementPolicy.Policy` has seven
(`contracts/src/interfaces/IProcurementPolicy.sol:9-28`); the seventh is `agentAwardCap`, the cap
`RFQRegistry.award:123-126` enforces *only* when `msg.sender != r.buyer`. The struct is all-static,
so the short ABI decodes the first six words correctly and silently discards the seventh. The
comment at `:12-14` claims the prefilter "mirrors ProcurementPolicy so the agent does not burn gas on
an award the contract will reject".

**Which looks wrong:** the ABI. The contract still refuses, so this costs a reverted transaction
rather than safety — but it is the one cap the agent path exists to respect, and the comment asserts
otherwise.

### M6 — medium — A revoked wallet is locked out of its own tender permanently

`ConcordiumQualifier.revoke` (`:115-121`) deletes `_qualifications[bidder][tenderId]` and leaves
`claimedBy[tenderId][nullifier]` set from `:100`. Re-qualifying the *same* address works
(`:97` allows `existing == bidder`); a *different* address for the same principal is refused with
`NullifierAlreadyUsed` for ever.

ADR-023 requires signer rotation and a company recovery path precisely so a revoked or lost agent key
does not trap a supplier's bid rights, and §6.5 lists "signer rotation and revocation" among the
mitigations for the qualifier trust assumption.

### M2 — medium — ADR-022's two release-blocking negative tests do not exist on V2

`grep -n "invitee\|inviteOnly\|invited" contracts/test/unit/QualifiedRFQRegistryV2.t.sol` returns
**zero matches**. The V2 registry is never tested with an invite-only tender at all, so neither of
§11.4's two rows exists:

- "Private Arc RFQ `commitBid` from qualified but uninvited organization → On-chain revert"
- "Private Arc RFQ `commitBid` from invited but unqualified organization → On-chain revert"

The invite-only tests are on V1 (`test/unit/RFQRegistry.t.sol:127`) and the Concordium tests
(`QualifiedRFQRegistryV2.t.sol:101-174`, `:299-344`) never combine the two gates. §11.4 makes
failing either one a **release blocker**.

The code is almost certainly correct — both checks sit in `_screenBidder` with `super` called first
(`QualifiedRFQRegistryV2.sol:79-86`, `SealedBid.sol:132-141`), and the override's own comment
explains that replacing rather than extending would drop the invite rule. So this is missing
evidence, not a missing gate. It is cheap to close and it is the one gap that would be noticed by a
judge reading §11.4.

### L2 — low — Type drift from the clarification anonymity fix

`apps/web/lib/agent.ts:217` types `ClarificationEntry.signature` as non-nullable `string`. The
service now returns `null` for anonymous entries
(`apps/agent/src/modules/clarifications/clarifications.service.ts`, type `Entry.signature: string | null`;
commit `00c1529`). Harmless today because nothing consumes it — `agent.clarifications`
(`lib/agent.ts:303`) has no caller, so §3.3 phase 07 and §7.6 item 4 equal Q&A exist in the service
and have no surface in the V2 workspace.

---

## 3. Already satisfied, recorded as pending

`docs/workplan_v2.md`'s Phase 1 and Phase 2 checkboxes are badly stale. Each of these is unticked and
built:

| Workplan item | Evidence |
|---|---|
| PostgreSQL schema for organizations, members, roles, invitations and wallet challenges | `packages/db/migrations/0001_tenancy.sql` through `0020_counterparty_organizations.sql`: `organizations`, `memberships`, `membership_removals`, `organization_signers`, `request_invitations`, `wallet_challenges`, `wallet_links` |
| Server-side tenant isolation with RLS **plus the negative tests for it** | `0002_rls.sql`; `packages/db/test/tenancy.test.ts` — 13 cases including "cannot bypass row-level security", "cannot reach a rival's document by knowing its id", "cannot write a response in another organization's name", "fails closed rather than open", "is refused a user id that is not a uuid" |
| Encrypted document store keyed to membership rather than URL knowledge | `packages/db/src/documents.ts:1,22,59` AES-256-GCM; access through `withTenant` + RLS, not a URL |
| `New Request` wizard with RFI first-class and conversion carrying `parentRfiId` | `apps/web/app/app/[org]/requests/new/page.tsx`, `requests/actions.ts:50,109`; `requests.parent_rfi_id` (`0001_tenancy.sql:69`). *Partly*: "separately versioned" is not built (H3) |
| Buyer copilot producing one RFI analysis and a draft RFQ with citations back to source documents | `apps/agent/src/modules/copilot/{copilot.analysis,copilot.citations,copilot.boundary}.ts`; `apps/web/app/app/[org]/requests/[id]/analysis/page.tsx`, which re-verifies every quote against the response on the rendering machine and prints what it removed |
| Frozen rubric format, versioned from the first commit | `packages/shared/src/rubric.ts` (`sealedrfq.rubric.v2`) and `packages/shared/test/rubric.test.ts`. *Built and unused* — see M3 |
| **Concordium light client: finalization committee, epoch transitions, aggregate verification over `BLS.sol`** | `contracts/src/concordium/ConcordiumEpochRegistry.sol` (284 lines) + `BLS.sol`; tests `ConcordiumEpochRegistry.t.sol`, `EpochTransitions.t.sol`, `ConcordiumQC.t.sol`, `BLSSpike.t.sol`, `G2Cost.t.sol`, `MsmCost.t.sol`; deployed at `0xf5c335a6…` with committee period 272 registered (`contracts/deployments/5042002-v2.json`); kept current by `.github/workflows/` cron every six hours. **This is the largest done-but-unticked item in the plan** |
| Invitation gate enforced on-chain, separately from qualification | `SealedBid.sol:134` — `if (r.inviteOnly && !_invited[rfqId][msg.sender]) revert NotInvited(msg.sender)`, reached by both commit entry points and `placeOpenBid`, independent of the qualification branch at `:135-140` |
| Foundry property and fuzz tests: escrow conservation, refunds, deposit forfeiture, milestone claimability, timeout paths, unauthorized award | `test/fuzz/Lifecycle.fuzz.t.sol`, `test/invariant/Accounting.invariant.t.sol` (`invariant_registryAccounting`, `invariant_adapterSolvent`, `invariant_acpHoldsLiveBudgets`), plus `Delivery.t.sol`, `Concentration.t.sol`, `Handover.t.sol`, `Governance.t.sol`. 185 passing |
| Negative tests: direct `commitBid` without a permit, expired, replayed, scoped to another RFQ, revoked principal at award | Four of the five, in the light-client idiom: `QualifiedRFQRegistryV2.t.sol:109` (direct call unqualified), `:130` (lapsed), `:118` (qualified for another tender), `:306` (revoked winner at award), `:322` (lapsed at award). "Replayed permit" has no analogue because there is no permit. The Phase 2 exit condition is effectively met |

Two further items are genuinely **not** met and should stay unticked:

- *"Keep the qualification check behind an interface, so a signed attestor remains a drop-in
  fallback"* — `ISupplierQualifier` (`contracts/src/interfaces/ISupplierQualifier.sol`) is the V1
  hook only. `QualifiedRFQRegistryV2` holds a concrete `ConcordiumQualifier` type (`:26`, `:44`,
  `:73`, `:85`), so the V2 gate is not swappable.
- *"Unique-principal checks replacing wallet counting for minimum bidders and concentration"* — half
  built; see H4.

**Also built and wired to nothing** (not "pending", but worth knowing before anyone rebuilds it):
`apps/web/lib/bidStore.ts` implements §7.3's reveal-secret recovery — salt derived from a wallet
signature, local cache, downloadable reveal file, re-derivation checked against the download — and
`grep -rn "bidStore" apps/web` returns **no importers, not even a test**. `apps/web/lib/xmtp.ts` is
imported only by `apps/web/test/xmtp.test.ts`. (**L1**)

---

## 4. Gate verdicts

### G6 — Concordium x402 — **not met, and the only x402 built is the one G6 forbids**

A repo-wide search for `x402` returns, outside documentation: `apps/agent/src/modules/x402/x402.config.ts`,
`x402.middleware.ts`, `apps/agent/src/tools/x402-buyer.ts`, `apps/agent/src/main.ts`,
`apps/agent/src/modules/api/api.controller.ts`, `apps/web/lib/agent.ts`, `apps/web/app/page.tsx` and
their tests. Every one is **Arc / Circle Gateway**: `x402.config.ts:17-20` hard-codes
`gateway-api.circle.com` and `gateway-api-testnet.circle.com` keyed by Arc chain ids, and
`:74` sets `network: "eip155:" + chainId`. There is no Concordium facilitator, asset, client or
payment anywhere.

ADR-008, ADR-014 and §8.5 say one rail, on Concordium, and that the legacy Circle route "must be
turned off for V2" and "must not double-charge V2 calls". G6 itself says: "if not, clearly defer it
and do **not** deploy a second Arc x402 stack."

Two aggravations:

- The paywall is applied to `POST rfqs/:id/evaluate` (`apps/agent/src/main.ts:55-56`). ADR-019 is
  titled "Concordium x402 only for opt-in tool commerce; **evaluator is not paywalled**", and §8.1
  states "No compulsory x402 fee on this path. The core evaluator runs as a platform procurement
  function." The one endpoint that must never be metered is the only one that is.
- `x402-buyer.ts` is a *paying* agent, so both halves of the forbidden rail are built.

Mitigation, which is real: it is off by default (`x402.config.ts:45`, `X402_ENABLED !== "true"`) and
throws rather than silently serving a paid endpoint free. So nothing is charged today, the paywall is
wired and pointed at the forbidden endpoint, and the required rail does not exist. **Defer it as G6
allows, and delete or fence the Arc stack rather than leaving it one environment variable from
contradicting ADR-014 and ADR-019 at once.**

### G8 — AI guardrails — **not met**; three clauses hold, four do not

Hold:

- *Frozen deterministic scoring.* The scorer is arithmetic with a declared total order
  (`evaluator.service.ts:~240-250`) and the service refuses to start under a provider it does not
  implement, rather than mislabelling the attestation (`:46-55`) — a genuinely good control.
- *Model cannot award or release escrow.* `RFQRegistry.award:111-115` requires an attested
  recommendation; `:123-126` caps a non-buyer award at `policy.agentAwardCap`, with zero disabling
  agent awards entirely (`IProcurementPolicy.sol:22-27`). Milestone release is role-gated in
  `AgenticCommerce`.
- *One source-cited RFI draft.* Built, and the citation gate re-verifies quotes locally and reports
  removals.

Do not hold:

- *"Model cannot modify criteria"* is satisfied **vacuously**: criteria cannot be set at all, because
  nothing persists a rubric and `approveDraftCriteria` has no caller (C1, M3). The clause passes for
  the wrong reason, which is not the same as passing.
- *"Idempotent side effects"* is defeated by the timestamp inside the hashed memo, on an
  unauthenticated endpoint (H2).
- *"Valid agent badges"* — the evaluator checks none and the memo records none (H1).
- *"Company delegation"* — `agent_delegations` is written by the UI (`packages/db/src/agents.ts:232`)
  and read only to list rows (`:111`, consumed at `apps/web/app/app/[org]/agents/page.tsx:86`).
  Nothing consults a delegation at execution time; there is no agent gateway, no
  `POST /v2/agents/:id/execute` and no supplier-agent runtime.
- *"Unauthorized tool rejection"* is demonstrated for `award` and `qualifications` via `TokenGuard`
  (`apps/agent/src/modules/auth/token.guard.ts`, failing closed when no token is configured — good),
  and not for `evaluate`.

**Your reading was right and is if anything generous:** no human-approval step is built —
`grep -rl evaluation_approval` returns nothing, there is no approval surface, and
`awarder.service.ts:75-111` awards straight from an attestation with no human in the loop. §8.10 step
7 permits an unattended award only under "a previously signed, narrow low-value delegation"; what
exists is a deployment-wide `agentAwardCap` set by the policy admin, which is a cap but not a
delegation and is not per-tender.

### G10 — Delegated hard limits — **not met; better-postured than that sounds, and the fallback is also unbuilt**

The schema makes an unattended economic action *inexpressible*, which is the right shape and is
better than the gate requires at the database layer
(`packages/db/migrations/0014_workspace_profile_and_agents.sql`):

- `allowed_actions` is a closed vocabulary — `read_tender`, `draft_response`, `ask_clarification`,
  `submit_response` — with no wildcard and no on-chain action, and the migration comment says why:
  "ADR-013's gate says agents draft and do not submit unattended until ADR-023's company account
  exists. Adding one is a migration that someone has to write and review."
- `tender_scope` is required, non-empty, capped at 100, with no "all tenders" spelling.
- `max_amount` and `daily_limit` are mandatory and positive with `daily_limit >= max_amount`, and the
  currency is stored because "a bare number caps nothing".
- `expires_at` is mandatory and capped at 366 days; revocation is one-way, enforced by the
  `app.freeze_delegation_revocation` trigger.

What is missing is everything the gate actually asks for:

- **No policy module and no company smart account.** `grep -rl "smart_account\|bidderSmartAccount"`
  returns nothing. §7.6 ("Preferred bidder identity: a company-controlled smart account… Agent
  runtime keys are delegated operators") and ADR-023 have no implementation, and §9.8's
  `company_smart_accounts`, `agent_bid_delegations` and `agent_spend_counters` tables do not exist.
- **The limits are enforced by nothing**, because no agent takes an economic action. §8.12 is
  explicit that this is not enough: "Do not treat Postgres settings or an API check as sufficient for
  an EOA that can directly bypass the gateway."
- **The stated fallback is not built either.** G10 says "If missing, demo human-approved delegated
  bid only"; §7.6 says "demonstrate a human company-signed bid and an attempted prohibited agent
  action". There is no bid or reveal UI at all — `PublishToArc.tsx` is the only `writeContract` in
  the web app (`grep -rn "writeContract\|sendTransaction" apps/web`) — and `bidStore.ts`, which holds
  the reveal-secret recovery §8.12 and ADR-023 require, has no importer.

So the honest statement is: the gate is not met, nothing violates it, and the demonstration the RFC
asks for in its place does not exist.

### G11 — Global/legal separation — **not met**

`apps/web/lib/v2/qualification.ts:24-28` fixes one deployment-wide policy:
`issuers: [0]`, `allowedCountries: ["DK", "FI", "NO", "SE"]`, `basis: "residence"`. Every tender asks
every supplier the same question, and `apps/web/lib/v2/publishParams.ts:275` records
`region: label("global")` on chain — so the tender says global and the gate says Nordic. ADR-020 is
"no geographic focus, preferred country or default region"; G11 is "no hard-coded default region".

Nothing per-request exists. A `grep -rl` over `apps packages contracts` for each of
`compliance_rule_pack`, `procurement_legal_context`, `policy_snapshot`, `policySnapshotHash`,
`MANUAL_COMPLIANCE_REVIEW` and `manual_legal_review` returns **nothing**. Concretely:

- No `organization_legal_entities`, `organization_operating_locations`,
  `procurement_legal_contexts`, `compliance_rule_packs`, `compliance_assessments` or
  `processor_transfer_controls` table in any of the twenty migrations (§9.8 names all six).
  `organizations.jurisdiction` is the single field §3.6 and §9.8 say explicitly must not decide
  compliance on its own — "A company's `jurisdiction` field **alone cannot select a complete law**".
- No policy snapshot is composed, hashed or frozen before publication, so §3.6's publish-and-freeze
  and §7.6 item 1's "jurisdiction/compliance snapshot" have no artefact.
- No `MANUAL_COMPLIANCE_REVIEW` state, so §3.6's blocking branch and §11.4's row "Unreviewed
  jurisdiction, expired pack, incompatible requirements or unsupported KYB issuer → relevant binding
  workflow returns `MANUAL_COMPLIANCE_REVIEW`" cannot occur.
- `organization_regions` (`0014:48-56`) is ISO 3166-1/-2 with blocs deliberately inexpressible —
  which is §9.8's "well-defined normalization layer, not free-form `region` strings" done right — but
  it is a *service-region* tag on a supplier profile, not a legal context for a request, and nothing
  reads it for eligibility.

G11's second half is honoured carefully, as `docs/production-caveats.md` §2.3 records: the limits of a
verified identity are stated in `statements.ts:9-18`, `qualification.ts:8-11` and on every surface
that shows a badge, and no legal certification is implied anywhere. One addition to what that report
says: `basis: "residence"` means the gate proves a *person's* country of residence, so the "one
principal per tender" rule is one *credential-holder* per tender, not one company — the company
attributes `qualificationStatement` already supports are not used.

---

## 5. Where my brief was wrong, and which other documents are stale

Checked against the code, your stated beliefs hold, with three corrections and two additions.

**Correct as stated:** `PublishToArc.tsx` is the only chain write in the web app (`grep -rn
"writeContract\|useWriteContract\|sendTransaction" apps/web` returns it, plus a `signMessage` for
wallet binding and a `signTypedData` for the USDC permit); there is no bid, reveal, award or escrow
UI; `DemoLifecycle.s.sol` drives that half. G1–G5, G7 and G9 hold at the level of the code, and 185
contract tests pass locally with fuzz at 1000 and invariants at 256 × 64. `metadataURI` is empty and
`metadataHash` commits to id and title. The copilot persists nothing (the analysis page says so in
its own comment). Per-event wallet attribution does not exist. A value-band signer nomination is
enforced only for who may write it.

**Correction 1 — G5's count.** 185 tests, not 188. The difference is `test/fork/ArcUsdc.fork.t.sol`,
which needs `ARC_TESTNET_RPC_URL` and the `arc` profile; the number you have presumably includes it.
Worth pinning down before it is quoted in a submission.

**Correction 2 — "no bid/reveal UI" understates what exists.** The reveal-secret machinery is built
and orphaned: `apps/web/lib/bidStore.ts` implements §7.3's wallet-signature salt derivation, local
cache and downloadable reveal file, and has zero importers. If you plan that work, read it first.

**Correction 3 — G8 is weaker than "half-met".** Two of the clauses you counted as holding do not:
idempotency is defeated by `ts` inside the hashed memo on an unauthenticated endpoint (H2), and
"valid agent badges" is unimplemented on the signing path (H1). And "AI cannot change criteria" holds
only because criteria cannot be set at all.

**Addition 1 — G6 is worse than "not met".** It is the one gate where something was built in the
direction the RFC forbids, on the one endpoint ADR-019 names as never to be paywalled. Default-off,
so nothing is live — but it is a configuration flag, not a design decision.

**Addition 2 — the Arc↔Concordium bridge is not the RFC's bridge.** There is no EIP-712 permit; the
light client superseded it, deliberately and for the better. The RFC's §6.5 and ADR-007/007A text is
stale against the code and should be rewritten rather than treated as a gap list.

**Documents found stale or wrong, beyond the four already known:**

- `docs/pii-sweep-report.md` **PII-1** says the anonymous-clarification leak is "Not patched,
  deliberately". It was patched eight minutes after that report was committed: the report is
  `8bbf675` at 14:57, the fix is `00c1529` at 15:05, and
  `clarifications.service.ts` now withholds the signature for anonymous entries and documents the
  trade-off. `docs/production-caveats.md` §7.3 ("An anonymous clarification is not anonymous",
  same commit) is stale for the same reason. The residue is the web-side type drift at L2.
- `docs/workplan_v2.md` Phase 1 and Phase 2 — eleven unticked items are built; see §3. The light
  client in particular is deployed, tested and on a cron, and is recorded as not started.
- `docs/production-caveats.md` §4.2 records the `rubricHash` placeholder accurately but stops at
  "the award's claim has nothing behind it". The harder consequence — that the award path is closed
  (C1) — is not drawn there or anywhere else.
- Nothing in `docs/` mentions the hard-coded `tenderId={1}` (C2), the two rubric schemas (M3), the
  missing `agentAwardCap` in the AWARDER ABI (M5), the non-idempotent attestation (H2), or that the
  evaluator never checks its own badge (H1).

---

## Suggested order of work

Three of these are one-line or one-file changes that convert a "not met" into "met", and they are at
the top for that reason.

1. **C2** — pass the real tender id into `ProveQualification`. Until this is done the Concordium gate
   cannot be used on any tender the app creates.
2. **H2** — lift `ts` out of the hashed memo (or key idempotency on `(rfqId, kind)`), and put
   `TokenGuard` on `POST /rfqs/:id/evaluate`. Closes G8's idempotency clause and an unauthenticated
   gas drain.
3. **M5** — add `agentAwardCap` to the ABI in `awarder.service.ts`.
4. **M2** — add §11.4's two negative tests to `QualifiedRFQRegistryV2.t.sol`. The behaviour is
   already there; the evidence is the deliverable.
5. **H1** — verify the badge in the evaluator before signing, and carry the §8.2 `evaluator` block in
   `DecisionMemo`. This is the difference between an accountability page and an accountable record.
6. **C1 + M3 + H3** — one piece of work, in this order: give `requests` a specification body and a
   `request_versions` table; store an approved `sealedrfq.rubric.v2` and publish its hash; switch the
   evaluator to `packages/shared/src/rubric.ts`; wire `approveDraftCriteria` behind a named approver.
   That closes the award path, retires the v1 rubric shape, and gives §3's approval controls
   somewhere to live.
7. **G6** — delete or fence the Arc x402 stack and record the Concordium rail as deferred, which is
   what G6 asks for.
8. **G11** — a per-request qualification policy with a frozen snapshot hash, and a
   `MANUAL_COMPLIANCE_REVIEW` state. Switching `basis` to `"company"` is the cheap first half and
   also improves H4's principal semantics.
9. **H4, M1, M4, M6** — the contract-side corrections: count eligible principals rather than reveals,
   make invitations revocable and revalidated at award, bind a qualification to a policy hash and a
   proof receipt, and release a nullifier claim on revocation.
10. **M7, G10** — reorg handling in the indexer; a company smart account if delegated bidding is in
    scope, or the human-signed demonstration G10 names as the alternative.
