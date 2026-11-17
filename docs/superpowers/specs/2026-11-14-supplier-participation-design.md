# Supplier participation: discovery, registration, identity and delegation

**Status:** design, awaiting review
**Supersedes nothing.** Extends `2026-11-13-procurement-tender-architecture-design.md` (sub-project 1,
now implemented on branch `tender-document-pack`).

## Why this exists

The document pack is built. A buyer can assemble one, publish it, amend it by addendum, run a
clarification register, and commit the manifest root on chain. Every one of those has tests, and
several have mutation proofs.

None of it reaches a supplier.

There is no page on which a supplier can see a tender they were not told about, acknowledge a pack
version, ask a question, or place a bid. The accessors exist — `acknowledgePack`,
`acknowledgedOrdinal`, `askClarification` — and nothing calls them. The final whole-branch review
put it plainly: *there is now a pack, and still nothing for a clarification to clarify or for a bid
to be non-compliant with.*

This spec covers the half that is missing.

## What happened, because it changes the shape of the work

Commit `bd1f801` ("Retire the V1 application surfaces", 2026-11-10) deleted **7,400 lines across 45
files**. Among them:

| Deleted | Was |
|---|---|
| `app/rfqs/page.tsx` | the public tender board |
| `app/rfqs/new/NewRfqForm.tsx` | creation form with **visibility: public \| invited**, bid mode, scope, category, region, budget, deposit, stake, retention |
| `app/rfqs/[id]/bid/BidForm.tsx` | the bid form — price, delivery, quote, proposal, **accept-terms**, reveal file |
| `app/rfqs/[id]/pack/page.tsx` | a pack surface |
| `components/Proforma.tsx` (341 lines) | the proforma invoice |
| `components/RfqActions.tsx` (941 lines) | the supplier action surface |
| `components/TermsPanel.tsx`, `RequirementsPanel.tsx` | terms and requirements |
| `components/SupplierProfile.tsx`, `YourWork.tsx`, `TeamAccount.tsx` | the supplier's own view of itself |

V2 rebuilt the buyer's half and never rebuilt this one.

**So this is a restoration against a new data layer, not a greenfield design.** The interaction
decisions were made once already. What changed underneath is the pack, addenda, clarifications,
acknowledgements, the download log and the identity gate. Recovering the surfaces is cheaper than
designing them; re-deciding the interactions would be waste.

Machinery that survived the deletion and still has no caller:

- `apps/web/lib/rfq.ts` (`listRfqs`), `lib/boardFilter.ts`, `lib/taxonomy.ts` (`CATEGORIES`, `REGIONS`)
- `packages/shared/src/invoice.ts` — the commercial invoice, carefully bounded, tested, uncalled
- `packages/db/src/packAccess.ts` — `acknowledgePack`, `acknowledgedOrdinal`
- `packages/db/src/packClarifications.ts` — `askClarification`
- `apps/web/lib/v2/packBinding.ts` — `describeBinding`

## The decisions this design rests on

Each was settled in conversation and is recorded here so it is not re-litigated.

1. **A buyer chooses open or invited for every request, as a required field.** No default. The
   column `requests.invite_only` exists, defaults `true`, and nothing in the product has ever set
   it — that is the defect.
2. **A public notice, a gated pack.** The request — including a **description that does not yet
   exist** — is readable with no account, as are the pack's version history and its addenda. The
   **documents themselves, and the clarification register, require a registered company.** This
   supersedes the anonymous-download model that is currently built.
3. **A supplier registers their company to participate, and registration is automatic** — no buyer
   acceptance. A buyer who could decline registrations on an open tender could exclude quietly,
   which is the thing open tendering exists to prevent.
4. **Identity is required to bid, not to read.** Its purpose is legal recourse: if a supplier
   commits fraud there must be a verified legal entity to pursue.
5. **Qualification belongs to the company, not to a person.** Exactly one bidding seat per
   (company, tender).
6. **Delegation transfers the seat.** If the staff member holding it is occupied elsewhere, the
   company moves it to another. Two members bidding the same tender is fraud and must be
   impossible, not merely discouraged.
7. **`ConcordiumQualifier` is redeployed** to make 6 expressible — *corrected 2026-11-18: not 5.
   See the note below.*
8. **The bidding wallet is a company-owned contract wallet (a Safe), reused across every tender.**
   Staff turnover changes its owners, not its address. The consequence — every bid that company
   places is publicly linked on chain — is accepted.
9. **An addendum's `summary` needs a guardrail at the point of writing.** It is permanent,
   world-readable, buyer-authored free text with no redaction path.

## The access model

| Object | Public | Registered | Why |
|---|---|---|---|
| Request: type, title, **description**, category, region, deadline | ✅ | | The notice. A supplier must be able to tell whether a tender is for them before spending anything. |
| `pack_versions`: ordinal, manifest root, deadline, published-at | ✅ | | The root is already on chain as `metadataHash`; the closing date is notice-level. |
| `addenda`: number, summary, issued-at | ✅ | | **Staleness visibility.** A supplier assessing the notice must be able to see the requirement has moved, even behind a gated pack. |
| `pack_documents` and their bytes | | ✅ | The pack is the thing registration buys. |
| Clarification register | | ✅ | A conversation among participants. A public Q&A about documents nobody public can read is incoherent. |
| Download log | buyer only | | Unchanged. |

**`requests` has no `description` column** — `id, org_id, type, status, title, parent_rfi_id,
invite_only, created_at`. The V1 form carried *"Scope / Problem statement"* and it was deleted with
everything else in `bd1f801`. The notice cannot exist without reinstating it.

### What this supersedes

The anonymous-download apparatus built in Tasks 8 and 11b becomes unreachable: `anon_token`,
`tokenCookiePath`, the `HEAD`-that-logs-nothing handler, and the robots rules that stop a crawler
forging rows. That code is correct and recently reviewed; it simply stops having callers once every
downloader is a registered organisation.

Two problems it existed to solve dissolve rather than move:

- **Phantom rows.** No anonymous `GET` means no crawler, link-preview fetcher or antivirus prefetch
  can forge permanent entries in the buyer's notification scope. The condition is removed, not
  mitigated.
- **Addendum reachability.** Everyone holding documents is a registered organisation with a
  `contact_email`, so there is no unreachable participant to design around.

### The legal caveat

The research could not resolve *"whether NDA-gating a pack is compatible with the EU duty of free
access from the notice date… no authority was found either way."* This spec targets private-sector
procurement, where registration-gated documents are the norm. If public-sector is ever targeted, the
question returns and the answer may be that documents must be free from the notice date.

## The supplier journey

| Stage | Identity required | State today |
|---|---|---|
| Find a tender | none | **missing** — board deleted, `listRfqs` orphaned |
| Read the notice and the addendum history | none | **partly built** — no `description` to show |
| Register the company to participate | account + organisation | **missing** — one policy blocks it |
| Download the pack | registered participant | built, but **currently ungated** |
| Ask a clarification | registered participant | **built**, unreachable |
| Acknowledge a pack version | registered participant | **built**, unreachable |
| Qualify to bid | verified credential | built on chain, **wrong subject** |
| Bid | qualified seat holder | **missing** — form deleted |
| Award and settle | full identity | out of scope (sub-projects 3, 5) |

Anonymity has a ceiling. It is set at the notice: enough to decide whether a tender is worth
pursuing, and no further without saying who you are.

## Visibility, and the two lists that are not joined

`requests.invite_only` governs the **workspace**: who may register, ask and acknowledge. The
contract's `r.inviteOnly` governs the **chain**: who may commit a bid. They are separate, set
separately, and `publishParams.ts` already refuses to publish when the workspace says invited and
the on-chain invitee list is empty, unless the buyer confirms. That refusal is correct and stays.

**An open tender is open on both.** The chain admits any address; the workspace admits any
registered company. The app's registration gate is therefore a *workspace* gate — a wallet that
never registered can still bid on chain. That is accepted rather than fixed: the buyer screens
before awarding, which is the research's *ask once, self-declare, verify at award*. Making the
chain enforce registration would mean publishing as on-chain invite-only and adding each
registrant's address — a buyer-paid transaction per supplier, capped by `MAX_INVITEES`, which turns
an open tender into a gate the buyer pays to keep open.

## Registration

`request_invitations` is already `(request_id, org_id, invited_at)` — exactly "this organisation is
a participant on this tender" — and `app.invited_to_request` checks for a row. So registration needs
no new table and no rework of the clarification or acknowledgement rules: **a registered supplier
satisfies `0024` unchanged.**

One policy blocks it. The insert policy is buyer-only:

```
invitations_buyer_write (INSERT): app.owns_request(request_id)
```

A supplier must be able to insert their own row when the request is **open** and **published**. That
is a new policy in the same shape as the existing ones, not a redesign.

**The table must distinguish self-registration from invitation.** It records only `invited_at`. On a
closed tender the buyer invites; on an open one the supplier arrives. The buyer should see which,
because it is the difference between "I chose you" and "you turned up", and it matters to the record
more than to the code.

## Identity

### What the credential can attest

Concordium credentials here carry **company attributes** — `legalName`, `legalCountry` — from an
identity provider that checked them. The statement builder supports `RevealAttribute` as well as
`AttributeInSet`.

So qualification proves the country privately by set membership **and reveals `legalName`**, giving
every bid a third-party-verified company name. This is the legal recourse in 4: not a pseudonym plus
a court order, but a verified legal entity the supplier disclosed as the price of bidding.

**This reverses a deliberate privacy choice** and must be made knowingly. Today country is proven by
set membership specifically so *"a losing bidder does not disclose where it is registered."*
Revealing the legal name means losing bidders are identified too. In procurement that is normal — a
buyer knows who bid, not what they bid — but it is a trade, not an inheritance.

### What it is for, beyond the gate

`organizations` holds `legal_name`, `jurisdiction`, `encrypted_company_number` and
`verification_status`, all **self-declared** at registration. The credential's `legalName` is
**third-party checked**. The identity layer's real job is therefore to turn a self-declared profile
into a verified one, and `verification_status` is the field that has been waiting for it.

### What it does not attest

Stated because an identity layer that overstates itself is worse than none. The credential
establishes that an identity provider checked documents and has not revoked the credential. It is
**not** evidence that a company trades, is solvent, that the signer may contract for it, or of any
sanctions check. On testnet the issuer attests without checking anything.

**Anonymity revocation is not built**, and is an open question in the V2 RFC. Nothing in this design
depends on it: revealing `legalName` at bid time means there is no pseudonym to unmask.

## One seat per company, and how it moves

### The rule

Per (company, tender) there is **exactly one** wallet that may bid. The company holds the seat; a
staff member exercises it; the seat can be transferred; two members bidding the same tender is
impossible by construction rather than by policy.

### What the contract does today

`recordQualification` refuses a second wallet for the same nullifier:

```solidity
if (existing != address(0) && existing != bidder) {
    revert NullifierAlreadyUsed(tenderId, nullifier, existing);
}
```

That is the rule, enforced on chain — but keyed to a **person's** credential. Two staff with two
credentials produce two nullifiers, so the contract admits both and one company bids twice against
itself. The anti-sybil property holds perfectly for individuals and does nothing for the unit
procurement cares about.

And `revoke` deletes the qualification while **leaving `claimedBy[tenderId][nullifier]` set**, so
revoking the seat holder does not free the seat — it destroys it, locking the company out of that
tender entirely. Delegation is therefore impossible on the deployed contract.

### Correction, 2026-11-18: change 1 needs no Solidity

Checked against the deployed contract while planning sub-project 4. **`recordQualification` takes
the nullifier as a `bytes32` argument and stores it; the contract never derives it and has no
opinion about its subject.** The subject is decided entirely in
`packages/concordium/src/statements.ts` — `deriveNullifier` is an HMAC over a server-held secret,
the tender id and whatever `subject` the caller passes, and `qualifier.core.ts:166` passes the
credential identifier that verification returned.

So change 1 below is an off-chain change to one argument, and the existing on-chain logic delivers
the seat rule unaltered: two wallets presenting the same organisation produce the same nullifier,
and `claimedBy` refuses the second. **Decision 5 therefore needs no redeploy.** Change 2 and the
`revoke`/`claimedBy` defect are what require v2, and they are separable from everything decision 5
unblocks.

This matters beyond tidiness: specs 2, 3 and 5 all now rest on the organisation being the subject
of a qualification, and that ruling can land without a contract change, a deployment, or the
compromised ADMIN key.

### And the subject should be the registration number, not the legal name

`COMPANY_ATTRIBUTES` in the same file already lists **`businessNumber`**, **`registrationAuth`** and
**`lei`** alongside `legalName` and `legalCountry`, and `QualificationPolicy.reveal` exists for
exactly this purpose — its own comment says *"attributes the buyer needs in the clear to award and
pay — a registration number it can look up."*

So the nullifier's subject becomes the revealed **`registrationAuth` + `businessNumber`**,
normalised, rather than `legalName`. Three reasons, in order of weight:

1. **It closes a gap the code admits it has.** `statements.ts` records that the nullifier *"binds a
   credential, not a person. One Concordium identity can back several credentials, each with its own
   identifier, so a determined supplier can obtain two and bid twice… a minimum-bidder count is
   resistant to casual duplication, not to a deliberate sybil."* A registration number is the same
   for every credential a company holds, so the deliberate sybil is closed for the unit procurement
   actually counts.
2. **A number is precise where a name is not.** Spelling variants and cross-jurisdiction name
   collisions both produce wrong nullifiers — one splitting a company's seat, the other merging two
   companies'.
3. **The buyer needs it anyway** to pay and to pursue, which is the legal recourse decision 4 is for.

`legalName` is still revealed, for the human-readable record on the notice and the award. The
privacy trade is unchanged in kind and is the one decision 8 already accepted.

**Unverified and load-bearing:** nothing in this repository has ever requested `businessNumber` from
a live credential — it appears only in `packages/concordium/test/statements.test.ts`. On testnet the
issuer attests without checking anything, so whether a testnet credential carries a usable
`businessNumber` at all must be confirmed before the nullifier depends on it. If it does not, there
is no subject and qualification stops working entirely. Sub-project 4's plan verifies this first.

### The two changes

1. **The nullifier's subject becomes the organisation.** One seat per company per tender.
2. **The seat becomes transferable** — a `reassign` that moves the claim atomically against a fresh
   proof, so the old wallet is cleared and the new one recorded in one transaction. There must be no
   window in which the company has no bidder or two.

Delegation then composes with machinery that already exists: a staff member proves control of a
wallet (`wallet_links`, challenge-verified), and the organisation nominates it as a signer with an
approval scope, spending limits and an expiry (`organization_signers`). `agent_delegations` is the
same shape for agents, down to `tender_scope`.

### Custody: the wallet belongs to the company, not the staff member

`wallet_links.account_type` is already `eoa | contract`, and the code anticipates the reason:
*"(a Safe) that ECDSA recovery alone would reject"* — contract wallets are verified by EIP-1271
rather than plain recovery.

**The bidding wallet is a company-owned Safe.** Staff leaving means removing an owner key; the
address does not change. The bid, the deposit, the qualification and the award check all stay where
they are, and per-person accountability survives because the Safe records which owner signed.

This removes most of what delegation was for. The seat does not move when staff change, so there is
no reassignment to strand a committed bid. `reassign` remains necessary only for a deliberate change
of bidding wallet, and `organization_signers` continues to govern who inside the company may operate
the Safe — off chain, which is where an internal control belongs.

**A shared EOA key is explicitly rejected.** It buys the same continuity and gives up everything the
identity layer exists for: no per-person attribution on chain, and anyone who ever held the key holds
it forever, so revocation is impossible rather than merely unrecorded.

**One Safe is reused across tenders.** The per-tender nullifier prevents *credential* linkage across
tenders; a reused address defeats that at the *address* layer, publicly and permanently. That is
accepted, and it is consistent with revealing `legalName` at bid time — identity is already
surrendered at the tender boundary. The residual worth naming: a **losing** bidder's participation
becomes visible to everyone, across every tender, so competitors can map which work a company
chases. A Safe per tender would preserve unlinkability at the cost of multiplying custody.

### The seat is frozen once it has committed

Verified against the contracts: `revealBid` does **not** call `_screenBidder` — it checks the phase,
the commitment, double-reveal, price and proposal only. `_screenBidder` runs on `_commit` and on the
open-mode `placeBid`. But award calls `requireQualified(winner, rfqId)`.

So qualification is checked **at commit and again at award, never at reveal**. Moving the seat after
a commitment therefore strands the bid: the committer can still reveal, can still win on price, and
then **award reverts `NotQualified`** because the qualification belongs to another address. The
company submits the best bid and cannot be awarded it.

`reassign` must therefore be refused once the current seat holder has committed on that tender. The
registry knows `_bids[rfqId][holder].commitHash != 0`; the qualifier is a separate contract and
cannot see bids, so the new qualifier takes a registry reference and checks. An application-level
refusal would be bypassable by whoever holds `QUALIFIER_ROLE`, which is exactly the rule that gets
skipped once, in a hurry, by someone who means well.

The same mechanism has a quieter form: qualifications carry `expiresAt` and award re-checks, so a
qualification that **lapses** between commit and award strands the bid identically. The registry
comments say that re-check is deliberate — it forces a refresh against a recent certificate.

### What a Safe does not solve: the salt

The commitment is over a salt that never leaves the browser that made it. A Safe fixes custody of
the **key**; it does nothing for the **salt**. If the person who committed leaves and the salt goes
with them, the bid is unrevealable and the deposit forfeit — the failure the roleplay already
documents for a lost salt. A company bidding seriously needs the salt held where the company can
reach it, and that is an application concern this spec does not design.

### Redeploy

`setQualifierV2(ConcordiumQualifier q) external onlyRole(Roles.ADMIN)` — **one admin transaction on
the existing registry.** No registry redeploy; the epoch registry, adapter and policy are untouched.

Verified on 2026-11-14: `isQualified` is false for every test wallet on tenders 1 and 2, so the
record a redeploy destroys is **empty**. This is the cheapest this change will ever be.

The transaction needs the ADMIN key, which this project records as **compromised**. On testnet with
zero balances that is acceptable and is how `QUALIFIER_ROLE` was granted. It belongs in the record,
not in a footnote.

## Connected persons

Moving the nullifier to the organisation stops one company bidding twice. It also stops detecting
**the same person behind two companies**. Real procurement treats that as a disclosure obligation —
the UK's Central Digital Platform collects *"identity, financial, connected-persons and
exclusion-ground data"* — so it is a declaration at bid time, not a cryptographic property. It is
named here so it is not quietly lost when the nullifier moves.

## Out of scope

- **The buyer-side information architecture.** The new-request form's missing fields, the lifecycle
  the sidebar does not express, and the coherence pass over both halves are a separate design.
- **Award, debrief, settlement, the proforma invoice's reinstatement.** Sub-projects 3 and 5.
- **The qualification pool** with open entry and a decision SLA. Sub-project 4, and the research is
  explicit that it comes after completed cycles earn it.
- **Terms acceptance as a separate gate.** The deleted bid form had an accept-terms checkbox; this
  spec notes it belongs on the bid and leaves its mechanics to the implementation plan.
- **Streaming and metering the download route.** Known, deferred.

## Open questions

1. **Does the board read the chain or the database?** The orphaned `listRfqs` reads the registry and
   needs no account; the database path can show the title and description the chain does not carry.
   Under the access model above the notice is public either way, so this is a question about source
   of truth rather than about visibility.
2. **Where does the salt live?** See the custody section: a Safe survives staff turnover, a
   browser-held salt does not.
3. **What shape is an addendum's guardrail?** A warning at the point of writing, in the voice the
   publish page already uses, is the minimum. Making the addendum **structural first** — what moved:
   documents, deadline, rubric — with prose as an explicitly optional addition would mean the
   required part cannot carry a name by accident.

*Resolved while drafting:*

- **Whether a revoked signer's committed bid stands.** It does — revoking a signer off chain changes
  nothing the registry can see, and under company-Safe custody the seat does not move at all. The
  real hazard was reassignment after a commitment, which is now refused.
- **How an anonymous downloader learns of an addendum.** They do not exist under the access model:
  downloading requires a registered organisation, which is reachable.
