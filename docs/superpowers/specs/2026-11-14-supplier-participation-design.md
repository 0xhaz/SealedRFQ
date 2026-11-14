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
2. **Document packs are readable with no account.** Anonymous, logged by opaque cookie token.
   Already built and verified live.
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
7. **`ConcordiumQualifier` is redeployed** to make 5 and 6 expressible.

## The supplier journey

| Stage | Identity required | State today |
|---|---|---|
| Find a tender | none | **missing** — board deleted, `listRfqs` orphaned |
| Read and download the pack | none | **built**, live |
| Register the company to participate | account + organisation | **missing** — one policy blocks it |
| Ask a clarification | registered participant | **built**, unreachable |
| Acknowledge a pack version | registered participant | **built**, unreachable |
| Qualify to bid | verified credential | built on chain, **wrong subject** |
| Bid | qualified seat holder | **missing** — form deleted |
| Award and settle | full identity | out of scope (sub-projects 3, 5) |

Anonymity has a ceiling, and the ceiling is where obligation starts.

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

### The two changes

1. **The nullifier's subject becomes the organisation.** One seat per company per tender.
2. **The seat becomes transferable** — a `reassign` that moves the claim atomically against a fresh
   proof, so the old wallet is cleared and the new one recorded in one transaction. There must be no
   window in which the company has no bidder or two.

Delegation then composes with machinery that already exists: a staff member proves control of a
wallet (`wallet_links`, challenge-verified), and the organisation nominates it as a signer with an
approval scope, spending limits and an expiry (`organization_signers`). `agent_delegations` is the
same shape for agents, down to `tender_scope`.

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

1. **Does a revoked signer's already-committed bid stand?** The bid is on chain from a wallet; the
   authority behind it is off chain and revocable. If the seat moves after a commitment, whose bid
   is it?
2. **How does an anonymous downloader learn of an addendum?** A cookie token is not an address.
   Either the page states the burden is theirs, or registration becomes the price of being reached.
3. **Does the board read the chain or the database?** The orphaned `listRfqs` reads the registry and
   needs no account; the database path can show titles the chain does not carry.
