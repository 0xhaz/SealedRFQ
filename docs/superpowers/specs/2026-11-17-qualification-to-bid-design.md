# Qualification to bid

**Status:** design, awaiting review
**Sub-project 4 of 5.** Extends `2026-11-13-procurement-tender-architecture-design.md`.
Depends on sub-project 1, specifically the `ConcordiumQualifier` v2 redeploy specified in
`2026-11-14-supplier-participation-design.md`. Independent of 2, 3 and 5.

## Why this exists

The architecture spec narrowed this deliberately: **qualification to bid, not supplier lifecycle
management** — *"admission to a pool that gates bidding, and credentials a supplier discloses for a
tender. Onboarding, category management and periodic re-certification are Ariba SLP's job and stay
there."*

And the research fixes its position in the order: *"Qualification-pool membership and invited RFQ
come after that, because they are the thing the completed cycles earn."* The pool is not a feature
bolted beside open tendering — it is what open tendering produces. A buyer who has completed
tenders has a list; the list is what makes an invited tender something other than an excuse to
exclude.

Sub-project 1 built the gate. This builds the thing the gate consults.

## The finding that shapes everything: a pool cannot be made of nullifiers

`ConcordiumQualifier`'s own documentation states the property it was designed for:

> *"The nullifier does not identify anyone across tenders, by construction."*

A pool is membership **across** tenders. A nullifier is unlinkable **across** tenders. These are the
same sentence with opposite signs, and any design that builds the pool out of nullifiers either
fails or quietly destroys the unlinkability it was built to provide.

So the two mechanisms answer different questions and never share a key:

| | The pool | The nullifier |
|---|---|---|
| Asks | is this company admitted to bid on work of this kind? | has this principal already taken the seat on *this* tender? |
| Scope | across tenders, durable | one tender, by construction |
| Lives | Postgres, under row-level security | on chain, in the qualifier |
| Subject | the organisation | the organisation (after the v2 redeploy) |
| Links across tenders | yes, that is the point | no, that is the point |

The v2 redeploy makes both subjects the organisation, which is what lets the two coexist without
either leaking into the other: the pool knows the company and nothing about its bids; the qualifier
knows a seat was claimed and nothing about which company across tenders.

## The three-rung evidence ladder, which the research hands over intact

The EU's arc, from the research: *"the ESPD is a self-declaration under Art 59, and only the
tenderer the authority has decided to award is asked to produce all supporting documents — **ask
once, self-declare, verify at award**."*

That maps onto three states this system already has, and one it is about to:

| Rung | What is held | Where it already is |
|---|---|---|
| **Self-declared** | the company's own account of itself | `organizations.legal_name`, `jurisdiction`, `encrypted_company_number`, `verification_status = 'self_declared'` |
| **Issuer-verified** | a Concordium credential, checked by an identity provider | `verification_status = 'issuer_verified'`; proven at bid time |
| **Documented** | supporting documents, from the intended awardee only | sub-project 3's **pending** state |

The third rung is the one worth noticing: *"only the tenderer the authority has decided to award"*
produces documents, and sub-project 3 created exactly that moment — a decision that is on the record
and not yet binding. Document production belongs in the standstill, not in the pool. A pool that
demanded documents from every applicant would impose the cost the ESPD exists to remove.

`verification_status` has carried `self_declared | pending | issuer_verified | expired | revoked`
since migration 0008, and migration 0017 already settled that the organisation cannot write it —
*"an issuer's finding about this organization, not its own assertion."* The ladder's middle rung is
built and unused.

## What a condition of participation may be, and the line it draws

The research states the bounds precisely. A condition of participation **cannot** require
performance insurance in place before award, **cannot** require audited accounts from companies not
obliged to audit, **cannot** require a previous contract with a particular authority, and **cannot**
demand specific qualifications without accepting equivalents — but it **may require evidence a third
party other than the supplier can verify**.

The last clause is a description of a Concordium credential, which is why this sub-project is the
one where the identity layer earns its place rather than decorating it.

The first clauses draw a line the schema has to respect. **"Must accept equivalents" is hostile to a
set-membership proof.** A gate of the form `legalCountry ∈ {MY, SG}` admits no equivalent: either
the commitment is in the set or it is not, and there is nowhere for a supplier to argue. So
conditions split in two, and the split is structural:

- **Verifiable conditions** — attested by a credential, checked mechanically, no discretion and no
  appeal needed because there is nothing to disagree about.
- **Judged conditions** — assessed by a person, recorded with a reason, and **equivalents are
  argued here**. A refusal is a decision on the record, and a decision on the record can be
  reconsidered.

A gate that cannot be argued with belongs in the first column only when no equivalent could exist.
Anything else is a judgment wearing a proof's clothing.

## Open entry and a decision clock

A pool that gates bidding is an exclusion mechanism, and its fairness is entirely procedural. The
same reasoning already in `participation.ts` applies with more force here — *"a buyer who could
decline registrations on an open tender could exclude quietly, which is the thing open tendering
exists to prevent."* An opaque pool is that failure made durable.

So:

- **Anyone may apply.** No invitation, no sponsor, no fee.
- **A stated decision period**, declared by the pool and visible before applying. The clock starts
  at a complete application and is part of the pool's published terms, like a deadline in a pack.
- **A refusal carries its reason**, in the judged-conditions vocabulary above, to the applicant.
- **Re-application after remedy is allowed**, which is the research's fairness primitive —
  *remediation precedes publication* — applied at the entrance instead of the exit. A refusal that
  cannot be remedied is a debarment, and debarment is out of scope.
- **Expiry is not refusal.** Membership lapses and is renewed; the record keeps both.

The decision period is a commitment the application can measure itself against. An application
sitting unanswered past it is the pool's failure, shown as such, not a quiet queue.

## Who owns a pool

**Settled: buyer-owned, with one application.** Both answers were buildable and they produce
different schemas, so this was decided before the objects below were fixed.

**Buyer-owned pools.** Each buying organisation keeps its own list. It follows the
product thesis — trust is built in stages and an invited tender is the last one — and it already has
a seed: `reputation.partners(buyer)` returns the suppliers this buyer has completed engagements
with, *"so a buyer running a second tender should be able to invite the people who delivered the
first."* A buyer-owned pool is that list, made explicit, with an open door added to it.

**A platform-wide pool.** One admission decision serves every buyer, which is the UK Central
Digital Platform's model — enter data once, release it per procurement with a share code. Cheaper
for suppliers and far more consequential to get wrong: one refusal would exclude a company from the
whole market, and the operator becomes a gatekeeper the architecture spec never intended it to be.

The decision is buyer-owned, with the share-code idea kept in a narrower form: a supplier's
**credential and self-declaration are entered once** and presented to any pool, so the applicant's
cost is paid once even though the decision is made per buyer. The thing that must not be centralised
is the *judgment*.

A platform-held verification tier was considered as a third option and collapses into this one:
`organizations.verification_status` already holds an issuer's finding, and migration 0017 already
settled that the organisation cannot write it. That is the platform tier, and it is a column rather
than a pool.

## Objects

**`qualification_pools`** and **`pool_versions`** — owned by a buying organisation. The pool carries
`name` and `description`; the version carries the declared decision period and the conditions of
participation as structured data, the verifiable ones as credential requirements and the judged ones
as prose criteria.

**Settled: a pool is versioned, and a tender binds the version it published against.** Tightening
conditions mints a new version that governs only tenders published after it, exactly as a pack
version governs only the bids priced against it. A live tender can therefore never be narrowed after
bids are committed, and a pending application is judged against the version it applied under.

The alternative — tightening mid-tender as an addendum on every live tender that references the pool
— was rejected as disproportionate: one pool change would issue five addenda and extend five
deadlines. Grandfathering was rejected as unkeepable: `award()` re-checks eligibility on chain, so a
workspace promise that a qualification stands would be contradicted by a reverting transaction.

**`pool_memberships`** — `pool_id`, `org_id`, `state` (`applied` | `admitted` | `refused` |
`expired` | `withdrawn`), `decided_by`, `decided_at`, `reason`, `expires_at`. Append-only in the
sense addenda are: a state change is a new fact, and a refused application that was later admitted
keeps both rows.

**`pool_conditions_met`** — which condition was satisfied by what: a credential proof, or a named
person's judgment with its reason. This is what makes a refusal answerable and an admission
auditable.

**One officer judges an application.** Sub-projects 2 and 3 require two above a declared amount for
unseal and award sign-off; this act is deliberately outside that rule. A refusal here carries a
reason and a re-application, so the safeguard is that it can be argued with, not that two people
made it. Nothing here moves money.

Tenders reference a pool rather than naming suppliers. `requests` gains the reference;
`requiresQualification` on chain stays exactly as it is.

### What an open tender may gate on

**Settled: verifiable conditions only.** An open tender may reference a pool's
credential-attested conditions — identity, jurisdiction — and may never gate on a judged one. Part
of this is the status quo made explicit, since bidding already requires the identity layer; the rest
buys something real, because "open to anyone registered in MY or SG" is a legitimate open-tender
restriction and there is no equivalent to argue about.

Every discretionary refusal is reserved for an invited tender. That keeps sub-project 1's guarantee
intact where it matters: on an open tender nobody can be declined by a judgment, so the quiet
exclusion automatic registration exists to prevent cannot reappear upstream.

### No contract change

`recordQualification(bidder, tenderId, …)` is granted by `QUALIFIER_ROLE`, and the service holding
that role decides what to check before it records. Making the pool a precondition of that service's
check needs no Solidity: the on-chain gate already refuses a bid without a qualification
(`requiresQualification`, with `QualifierNotSet` refusing a tender that demands one with no qualifier
configured), and the chain does not need to know *why* the service was satisfied.

This sub-project therefore adds no Solidity beyond the v2 redeploy sub-project 1 already specified
and verified as cheap — no wallet is qualified on any tender, so nothing is stranded by replacing it.

**And less than that, as it turns out.** Sub-project 1's spec carries a correction dated
2026-11-18: `recordQualification` takes the nullifier as an argument and never derives it, so moving
its subject to the organisation is a change to one off-chain value, not a contract change. The v2
redeploy is needed only for seat *transfer* (`reassign`) and for the `revoke`/`claimedBy` defect.

The organisation-as-subject ruling that specs 2, 3 and 5 now depend on therefore lands with no
Solidity, no deployment and no use of the compromised ADMIN key — which is why it is planned and
built first, ahead of both the pool and the contract work.

## Expiry, and the hazard it shares with sub-project 3

A qualification carries `expiresAt`, and `award()` re-checks eligibility deliberately: *"a supplier
eligible when they bid may not be when the money moves."* Sub-project 3 adds a standstill between
the decision and the award, which lengthens exactly that gap.

So pool membership expiry and the award standstill interact, and the failure is concrete: a winner
whose membership lapses mid-standstill becomes unawardable, the award transaction reverts, and the
tender dies at `awardDeadline` with the escrow released by a stranger. Sub-project 3 already owes the
pending state a warning for this; this sub-project owes it the expiry date to warn about, and renewal
has to be possible while a decision is pending rather than only between tenders.

## The identity gap ends here

Sub-projects 2, 3 and 5 each record the same unresolved question from a different angle: an
evaluator who is an address versus a person in an organisation; an award notice owed to an
organisation but naming an address; a track record keyed to an address that a key rotation resets.

**This sub-project answers it**, because the v2 redeploy moves the nullifier's subject to the
organisation, and the pool is organisation-keyed by necessity. After it, the system has one answer:
the subject of a qualification, a seat, a pool membership and a settlement record is the
**organisation**, and a wallet is how a person exercises it.

That is why sub-project 4 can run in parallel with 2 and 3 but should not run after them: it settles
something they both assume.

## Out of scope

- **Supplier lifecycle management, category management, managed re-certification programmes.**
  Excluded by the architecture spec. Credential re-establishment forced by `expiresAt` is mechanical
  and in scope; a periodic review programme is not.
- **Debarment and exclusion lists.** A refusal that cannot be remedied is a different instrument
  with different safeguards, and the research's sources on debarment are explicitly contested.
- **Anonymity revocation.** Not built, an open question in the V2 RFC, and nothing here depends on
  it: revealing `legalName` at bid time leaves no pseudonym to unmask.
- **Sanctions, solvency and authority-to-contract checks.** The credential attests that an issuer
  checked documents and has not revoked. Sub-project 1 already states what it is not evidence of,
  and a pool must not imply more than its conditions actually verified.
- **Connected-persons disclosure.** One person behind two companies remains a declaration at bid
  time, not a cryptographic property — recorded in sub-project 1 so it would not be lost when the
  nullifier's subject moved, and still true here.

## Open questions

None outstanding.

*Resolved:*

- **Whether a pool's conditions bind the tenders that reference it.** They do: the pool is
  versioned and a tender binds the version it published against. See *Objects*.
- **Who may judge an application.** One named officer, outside the two-officer rule that governs
  unseal and award sign-off, because a refusal here is answerable rather than irreversible.
- **Buyer-owned or platform-wide.** Buyer-owned, one application, judgment never centralised. See
  *Who owns a pool*.
- **What an open tender with a pool means.** Verifiable conditions only; judged conditions require
  an invited tender. See *What an open tender may gate on*.
