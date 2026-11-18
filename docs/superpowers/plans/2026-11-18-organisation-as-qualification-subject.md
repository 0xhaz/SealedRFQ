# Organisation as the Qualification Subject — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One bidding seat per organisation per tender, by making the organisation the subject of
the qualification nullifier — with no contract change and no redeployment.

**Architecture:** `ConcordiumQualifier.recordQualification` takes the nullifier as a `bytes32`
argument and never derives it, so the seat rule it already enforces (`claimedBy` refuses a second
wallet for the same nullifier) becomes a per-organisation rule the moment the subject handed to
`deriveNullifier` is the organisation rather than the credential. The work is therefore: domain-
separate the subject so the two kinds can never collide, resolve the organisation in the qualify
flow, bind each credential to exactly one organisation so a single credential cannot back two
seats, and say all of this on the surface.

**Tech Stack:** TypeScript, Next.js (App Router, see `apps/web/AGENTS.md`), PostgreSQL with RLS,
NestJS (`apps/agent`), vitest, `@concordium/web-sdk`.

**Spec:** `docs/superpowers/specs/2026-11-17-qualification-to-bid-design.md`, and the
2026-11-18 correction in `docs/superpowers/specs/2026-11-14-supplier-participation-design.md`
("Correction, 2026-11-18: change 1 needs no Solidity"). Read both.

**Not in this plan.** The qualification pool itself (pools, versions, applications, the decision
clock, the conditions split) is a second plan. The `ConcordiumQualifier` v2 contract work —
`reassign`, and the `revoke`/`claimedBy` defect — is a third, and neither this plan nor the pool
plan depends on it.

## Global Constraints

- **Never print or request a private key.** No key material in code, output, logs or commit
  messages.
- **Migrations are append-only at statement level.** Add a new numbered file; never edit one that
  has already run anywhere. The next free number is `0034`.
- **Column-level grants only, never table-wide**, except where `0002`'s blanket
  `GRANT ... ON ALL TABLES` already covers a relation.
- **`SECURITY DEFINER` functions are pinned**: `SET search_path = pg_catalog, pg_temp`, and every
  table reference qualified `public.*`.
- **Permissive RLS policies OR together.** A row is refused only when *every* policy refuses it. A
  new permissive policy cannot narrow an existing one — to narrow, change the existing policy.
- **The credential subject DID is never persisted or logged.** `app/api/concordium/verify/route.ts`
  states the existing rule: the subject goes to the agent to derive a nullifier *"and nowhere else:
  not into a row, a log line, an error, or the response."* Task 3 stores a one-way function of it,
  never the value.
- **One test suite at a time.** Run `packages/db`, `apps/web` and `packages/concordium` separately;
  never `vitest --root` from the repo root. Concurrent runs produce false failures.
- **In `apps/web` and `apps/agent`, never run a bare `npx vitest run`.** Both resolve
  `@sealedrfq/concordium` through `dist/`, which is gitignored, so a bare run can pass against
  stale compiled code — demonstrated during Task 2, where a `dist` patched to ignore `subjectKind`
  still produced a green agent suite. Use `pnpm test`, which builds the package first, or
  `pnpm --filter @sealedrfq/concordium build && npx vitest run <file>` for a single file.
  `turbo test` is also safe: its `test` task already declares `dependsOn: ["^build"]`.
  `packages/db` is exempt: it depends on the package, but only as a **type-only** import in
  `presentationChallenges.ts`, which is erased at runtime — a stale `dist` cannot change what its
  tests execute, only what `tsc` sees.
- **Do not start, restart or kill** the dev server on port 3111 or the Clerk webhook relay.
- **Do not modify the `sealedrfq` database destructively.** INSERT-only when seeding, and report
  any ids created. The test suites point at their own database via `DB=`.

## Review Focus

Five conditions the spec implies that no task's happy path exercises. Each has its test named in
the task that owns the code.

1. **A signed-in user with no active organisation reaches the qualify flow.** The subject cannot be
   resolved; the proof must be refused before the Concordium node is touched, with a sentence that
   says to register a company. Task 5.
2. **Two members of one organisation qualify the same tender from two wallets.** The second must be
   refused as a taken seat, not admitted as a second bidder. Task 5.
3. **One credential is presented for two different organisations on the same tender.** First-wins;
   the second is refused. This is the case the credential-level nullifier could never see. Tasks 3
   and 5 — once at the database and once as the refusal a supplier reads. Its mirror is a required
   test too: the same credential on a *different* tender for a different organisation must be
   **allowed**, because changing employer is not fraud.
4. **A credential-subject nullifier and an organisation nullifier for the same tender collide.**
   Must be impossible by construction, not by luck. Task 2.
5. **The binding secret is missing or too short at runtime.** Must fail loudly at the boundary
   rather than produce a weak or empty binding. Task 4.
6. **A company qualifies from a personal EOA rather than its Safe.** The seat binds to that wallet
   permanently for that tender — `revoke` frees nothing, so this is unrecoverable. The supplier must
   be warned before the proof, not after. Tasks 5 and 6.

---

### Task 1: Find out what a testnet credential actually carries

**Read-only. Nothing in the rest of this plan depends on the outcome** — it decides whether a later
upgrade from a workspace-asserted organisation to a third-party-verified registration number is
available, and the answer must be on the record either way.

The spec's correction names this as load-bearing and unverified: `businessNumber` appears only in
`packages/concordium/test/statements.test.ts`, nothing in the repository has ever requested it from
a live credential, and identity provider 0 on testnet *"attests without checking anything."*

**Files:**
- Create: `docs/concordium-credential-attributes.md`
- Read: `packages/concordium/src/statements.ts` (`COMPANY_ATTRIBUTES`), `scripts/concordium/record-qualification.mjs`

- [ ] **Step 1: Determine which attribute tags a testnet identity object from issuer 0 populates**

Use the existing node client and scripts as the starting point. Establish, for issuer 0 on
Concordium Testnet, whether `legalName`, `legalCountry`, `businessNumber`, `registrationAuth` and
`lei` are present and non-empty on a credential this project can actually obtain.

If answering needs a wallet action the agent cannot perform, stop and say exactly what is needed —
do not guess, and do not report an untested assumption as a finding.

- [ ] **Step 2: Write down the answer, including "unknown" where it is unknown**

One short document: which tags exist, which are populated, which are empty, which could not be
determined and why. State plainly that a test issuer's attestation is not evidence of anything.

- [ ] **Step 3: Commit**

```bash
git add docs/concordium-credential-attributes.md
git commit -m "Record what a testnet Concordium credential actually carries"
```

---

### Task 2: Domain-separate the nullifier's subject

Two kinds of subject will exist during and after this change — a credential DID and an organisation
id. If both are hashed the same way, a value of one kind could in principle be presented as the
other, and a reader cannot tell from an on-chain nullifier which rule produced it. Separate them in
the preimage so collision is impossible rather than unlikely.

**Files:**
- Modify: `packages/concordium/src/statements.ts` (`deriveNullifier`, around lines 141-160)
- Test: `packages/concordium/test/statements.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `deriveNullifier(input: { subject: string; subjectKind: "credential" | "organisation"; tenderId: number | string; secret: Uint8Array }): Promise<`0x${string}`>` — `subjectKind` is **required**, so every existing caller must choose.

- [ ] **Step 1: Write the failing tests**

```ts
it("gives different nullifiers to the same value under different subject kinds", async () => {
  const secret = new Uint8Array(32).fill(7);
  const asCredential = await deriveNullifier({ subject: "x", subjectKind: "credential", tenderId: 1, secret });
  const asOrganisation = await deriveNullifier({ subject: "x", subjectKind: "organisation", tenderId: 1, secret });
  expect(asCredential).not.toEqual(asOrganisation);
});

it("cannot be made to collide by moving characters between the kind and the subject", async () => {
  const secret = new Uint8Array(32).fill(7);
  // Length-prefixing the kind is what makes this hold; concatenation alone would not.
  const a = await deriveNullifier({ subject: "ax", subjectKind: "organisation", tenderId: 1, secret });
  const b = await deriveNullifier({ subject: "x", subjectKind: "organisation", tenderId: 1, secret });
  expect(a).not.toEqual(b);
});

it("is still stable for the same subject, kind and tender", async () => {
  const secret = new Uint8Array(32).fill(7);
  const once = await deriveNullifier({ subject: "org-1", subjectKind: "organisation", tenderId: 9, secret });
  const twice = await deriveNullifier({ subject: "org-1", subjectKind: "organisation", tenderId: 9, secret });
  expect(once).toEqual(twice);
});

it("still rejects a secret shorter than 32 bytes and an empty subject", async () => {
  await expect(deriveNullifier({ subject: "a", subjectKind: "organisation", tenderId: 1, secret: new Uint8Array(31) })).rejects.toThrow();
  await expect(deriveNullifier({ subject: "", subjectKind: "organisation", tenderId: 1, secret: new Uint8Array(32) })).rejects.toThrow();
});
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd packages/concordium && npx vitest run test/statements.test.ts`
Expected: FAIL — `subjectKind` is not a parameter.

- [ ] **Step 3: Add `subjectKind` to the preimage, length-prefixed like `tenderId` already is**

The existing comment explains the prefixing rule: *"Length-prefixed so `tender:1` + `2...` cannot
collide with `tender:12` + `...`"*. Extend the same discipline to the kind. Update the function's
doc comment to say what the kind is for.

- [ ] **Step 4: Update the one production caller, which must now state its kind**

`apps/agent/src/modules/qualifier/qualifier.core.ts:166` passes `subject` today. It passes the
kind through from its input rather than hard-coding one, so the decision stays with the caller that
knows what it resolved. Add the field to that module's input type beside `subject`, carrying the
same documentation about why a caller may not choose the nullifier itself.

- [ ] **Step 5: Run the suites**

Run: `cd packages/concordium && npx vitest run`, then `cd apps/agent && pnpm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/concordium apps/agent
git commit -m "Separate a credential subject from an organisation subject in the preimage"
```

---

### Task 3: Store the credential-to-organisation binding without storing the credential

One credential must not back two organisations' seats **on the same tender**. Detecting that needs a
stable per-credential value in a row — and the existing rule forbids putting the DID in one.

> **Amended 2026-11-18, after this task was first built (Rulings 7 and 8 in the ledger).** Two
> things below were wrong when written and are corrected in the text that follows:
> the binding is scoped **per tender**, not globally, and the accessor takes a `userId`.
> A global binding was both too strict — a person changing employer could never qualify at the new
> one — and too weak, since sub-project 1's spec records that one identity can back several
> credentials, so it bound only the honest. The fraud worth preventing is two seats on one tender
> via two companies. Migration `0034` created the global form and has already run, so `0035`
> rescopes it; append-only, both files stay.

**So the row holds `HMAC(binding_secret, "binding:v1" || did)`**: stable for the same credential, so
first-wins works; one-way, so a leaked table identifies nobody; and the same treatment the nullifier
itself already gets. The secret is the web application's own, **not** the agent's `nullifierSecret`
— two systems holding one secret is how a secret stops being one.

**Files:**
- Create: `packages/db/migrations/0034_qualification_subject_binding.sql`
- Create: `packages/db/src/qualificationBinding.ts`
- Modify: `packages/db/src/index.ts` (export it)
- Test: `packages/db/test/qualificationBinding.test.ts`

**Interfaces:**
- Consumes: `withTenant` / `withUser` from `packages/db/src/index.js`, following `participation.ts`.
- Produces: `bindCredentialToOrg(userId: string, credentialDigest: string, tenderId: number | string, orgId: string): Promise<"bound" | "already-bound-here" | { conflict: true }>` — argument order follows `registerInterest(userId, orgId, requestId)`, so in practice `(userId, orgId, credentialDigest, tenderId)`. The `userId` is required, not decorative: `withTenant(userId, orgId, fn)` needs it, and `app.active_org()` returns the named organisation only when the session's user is a member of it, so a call without it makes every insert `42501`.
- `orgDigest(orgId: string): string` is **not** part of this module — the organisation subject is the organisation id itself (Task 5).

- [ ] **Step 1: Write the migration**

`qualification_subjects`: `credential_digest text` (64 hex characters, CHECK it),
`tender_id numeric NOT NULL` with a CHECK that it is a non-negative integer, `organization_id uuid
NOT NULL REFERENCES organizations(id)`, `bound_at timestamptz NOT NULL DEFAULT now()`, and
`PRIMARY KEY (credential_digest, tender_id)`.

`tender_id` is `numeric` rather than `bigint` for the reason `0018_chain_tenders.sql` already gives
about `rfq_id`: it is a Solidity `uint256`, and "an id above 2^63 stored in a bigint either errors
or points at a different tender."

The composite primary key **is** the first-wins rule: a second organisation presenting the same
credential for the same tender collides on insert, while the same credential on a later tender is a
new row — which is what lets a person change employer. Enable RLS. Grant `SELECT, INSERT` on the named columns only. No
`UPDATE` grant and no `DELETE` grant — a binding is a fact, and re-binding a credential to another
organisation is the exact thing this table exists to refuse.

Policies, in the shape `0014` and `0029` use: a read policy for the active organisation's own row,
and an insert policy whose `WITH CHECK` refuses a row whose `organization_id` is not the active
organisation. A conflict must surface as a conflict and **not** as a policy refusal, or the caller
cannot tell "this credential belongs to another company" from "you may not write here".

- [ ] **Step 2: Apply it and confirm it is recorded**

Run: `DB=sealedrfq_test bash packages/db/scripts/migrate.sh`
Expected: `apply 0034_qualification_subject_binding.sql`, and a second run prints `skip`.

- [ ] **Step 3: Write the failing tests**

Follow `packages/db/test/tenancy.test.ts`, including its discipline that **no fixture is
discoverable**, so a tenancy test cannot pass vacuously.

```ts
it("binds a credential to one organisation and refuses a second", async () => { /* "bound", then { conflict: true } */ });
it("is idempotent for the same organisation presenting the same credential", async () => { /* "already-bound-here" */ });
it("does not let one organisation read another's binding", async () => { /* and asserts the row exists */ });
it("refuses a digest that is not 64 hex characters", async () => { /* CHECK, not a silent coercion */ });
```

- [ ] **Step 4: Run them and watch them fail**

Run: `cd packages/db && DB=sealedrfq_test npx vitest run test/qualificationBinding.test.ts`
Expected: FAIL — the module does not exist.

- [ ] **Step 5: Implement the module**

Follow `participation.ts` for shape and for where refusals live: pre-check only where the pre-check
buys a different sentence, and let the database enforce the rest. Distinguish the three outcomes by
inspecting the unique-violation on the primary key against the row's existing `organization_id`.

- [ ] **Step 6: Run the suite**

Run: `cd packages/db && DB=sealedrfq_test npx vitest run`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/db
git commit -m "Bind a credential to one organisation, by digest rather than identifier"
```

---

### Task 4: The digest, and failing loudly without a secret

**Files:**
- Create: `apps/web/lib/v2/credentialDigest.ts`
- Test: `apps/web/test/credentialDigest.test.ts`

**Interfaces:**
- Produces: `credentialDigest(did: string): string` — 64 lowercase hex characters, `HMAC-SHA256` over `"binding:v1"` and the DID, keyed by `QUALIFICATION_BINDING_SECRET`.
- Consumed by: Task 5.

- [ ] **Step 1: Write the failing tests**

```ts
it("is stable for the same DID and differs for another", () => { /* 64 hex chars */ });
it("throws when QUALIFICATION_BINDING_SECRET is unset", () => { /* not a silent empty key */ });
it("throws when the secret is shorter than 32 bytes", () => { /* same floor as deriveNullifier */ });
it("never returns the DID or any substring of it", () => { /* Review Focus 5 */ });
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && pnpm --filter @sealedrfq/concordium build && npx vitest run test/credentialDigest.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement it**

Read the secret at call time, not at module load, so a missing variable fails on the request that
needs it rather than at import and so tests can set it. Add it to `.env.example` with a comment
saying it must differ from the agent's `nullifierSecret` and why.

- [ ] **Step 4: Run the suite and commit**

Run: `cd apps/web && pnpm --filter @sealedrfq/concordium build && npx vitest run test/credentialDigest.test.ts`

```bash
git add apps/web/lib/v2/credentialDigest.ts apps/web/test/credentialDigest.test.ts .env.example
git commit -m "Derive a binding digest, and refuse to work without a real secret"
```

---

### Task 5: Resolve the organisation in the qualify flow and make it the subject

The route is unauthenticated today: it takes `tenderId`, `bidder`, `challenge` and `presentation`
from the body and knows nothing about who is asking. The organisation has to come from the session,
because a body-supplied one would let any caller claim any company's seat.

This is consistent with sub-project 1's model rather than a new restriction — identity is required
to bid, registration precedes bidding, and a registered supplier already has an organisation.

**Files:**
- Modify: `apps/web/app/api/concordium/verify/route.ts`
- Modify: `apps/web/app/qualify/page.tsx` (sign-in gate)
- Modify: `apps/web/lib/agent.ts` (`recordQualification`, around line 429)
- Test: `apps/web/test/qualificationBinding.test.ts`, `apps/web/test/concordiumRoutes.test.ts`

**Interfaces:**
- Consumes: `credentialDigest` (Task 4), `bindCredentialToOrg` (Task 3), `deriveNullifier`'s new `subjectKind` (Task 2).
- Produces: `recordQualification({ subject, subjectKind, bidder, tenderId })` — the agent client passes the kind through unchanged.

- [ ] **Step 1: Write the failing tests**

```ts
it("refuses a signed-in user with no active organisation before touching the node", async () => {
  // Review Focus 1: status 400, a reason naming registration, and no gRPC client constructed.
});
it("refuses a second wallet from the same organisation on the same tender", async () => {
  // Review Focus 2: the seat is taken; asserts the refusal is the taken-seat one, not a generic 400.
});
it("refuses a credential already bound to another organisation", async () => {
  // Review Focus 3: the conflict from Task 3 surfaces as its own reason.
});
it("still refuses a proof carried to a different address", async () => {
  // The existing wrong_purpose property must survive this change.
});
```

The existing suite replaces the challenge store with `InMemoryChallengeStore` through `vi.mock` so
the handlers run unmodified — follow that pattern. For the session, copy the Clerk mock this
repository already uses: `vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }))`, as in
`apps/web/test/packAmendmentActions.test.ts:30` (also `packForm`, `publishAction` and `tenant`).
The no-active-organisation case is that mock returning a session without an `orgId`.

- [ ] **Step 2: Run them and watch them fail**

Run: `cd apps/web && pnpm --filter @sealedrfq/concordium build && npx vitest run test/qualificationBinding.test.ts`
Expected: FAIL.

- [ ] **Step 3: Authenticate the route and resolve the organisation**

Read the session with Clerk's `auth()`, take the active organisation, and refuse with a specific
reason when there is none. Do this **before** `precheckChallenge`, so an unresolvable subject never
costs a node round trip — the same reasoning the route already applies to its cheap checks.

- [ ] **Step 4: Bind the credential, then qualify with the organisation as the subject**

After a successful verification and before recording: compute `credentialDigest(subject)`, call
`bindCredentialToOrg`, and refuse on conflict. Then call `recordQualification` with the
**organisation id** as `subject` and `"organisation"` as `subjectKind`.

The DID is still never persisted or logged. It is now used for two things in this request and then
discarded: the digest, and nothing else. Update the existing comment to say so, since its current
wording ("goes from here to the agent") stops being true.

- [ ] **Step 5: Gate the act, not the page**

`/qualify` is public today and **stays publicly readable.** The page carries
`QUALIFICATION_DESCRIPTION`, whose limits spec 1 requires in the UI — a verified identity is not
evidence of trading, solvency or authority to contract — and the public evidence page links here.
Hiding that behind sign-in removes public transparency and buys nothing.

What is gated is the **prove action**: it needs a session and an active organisation, and when
either is missing the page says so in place of the button, naming the next step. A supplier reaches
this page straight from a public notice, so "register your company" is a step, not an error.

The page's own comment currently justifies being public on the grounds that *"proving your own
wallet's attributes needs no account."* That reasoning stops being true when the subject is the
organisation. Replace it: the page is public because its disclosures are, and the act is gated
because the organisation must come from the session rather than the request body — otherwise a
competitor could claim another company's seat against an address they control. That is the whole
security property of this change and the comment should say so.

- [ ] **Step 6: Tell the surface whether this wallet is a Safe**

`listMemberWallets(userId, orgId)` already returns `account_type: "eoa" | "contract"` for each
linked wallet. Resolve the link for the `bidder` address and return the kind to the caller, so Task
6 can warn before the proof rather than after it.

Return it on the *pre-proof* path, not only with the result. A warning that arrives after the seat
is claimed is a notification, not a warning.

- [ ] **Step 7: Run the suites**

Run: `cd apps/web && pnpm test`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add apps/web
git commit -m "Qualify as a company: the organisation is the subject, resolved from the session"
```

---

### Task 6: Say whose seat it is — and refuse the bidder that would waste it

> **Amended 2026-11-18 (Rulings 14 and 2 in the ledger).** Two additions to the text below.
> **(a) An unlinked bidder is REFUSED, not warned about.** A checksum-valid typo in `bidder`
> permanently burns the company's only seat on that tender: `claimedBy[tender][nullifier]` is set to
> the wrong address and `revoke` leaves it set. A warning can be clicked through and the loss is
> irrecoverable, so this fails closed. Requiring the bidder to be a live `wallet_links` row of the
> acting organisation also agrees with sub-project 1's custody decision, where the bidding wallet is
> a company-owned Safe — a linked `contract` wallet. The Safe-versus-EOA warning below then applies
> only to wallets that *are* linked.
> Refuse in **both** routes: at challenge issuance, so the supplier is never sent to a wallet prompt
> for a proof that cannot be recorded, and again at verify, because a link can be revoked in the
> window between the two and verify is where the irreversible claim happens.
> **(b) The copy decision is a pure function.** This suite has no jsdom and no React Testing
> Library, so the component cannot be rendered in a test. Which warning applies — given the wallet's
> `account_type` and the outcome — belongs in a function tested directly, the way
> `packForm.test.ts` tests `packDocumentFromForm` rather than the form. Only a thin source tripwire
> asserts the component calls it.

The surface currently describes a personal proof. After Task 5 the act is the company claiming its
one seat on a tender, and a supplier who hits a taken seat needs to understand that their colleague
holds it — not that something broke.

**Files:**
- Modify: `apps/web/components/site/ProveQualification.tsx`
- Modify: `apps/web/app/qualify/page.tsx`
- Test: `apps/web/test/` — a rendering test asserting the taken-seat copy, following the existing
  component tests in that directory.

- [ ] **Step 1: Write the failing test**

Assert that the taken-seat outcome renders copy naming the organisation's existing seat holder
position (not the person, whom this surface does not know), and that the existing
`nullifier-used` path reaches it.

- [ ] **Step 2: Run it and watch it fail**

Run: `cd apps/web && pnpm test`

- [ ] **Step 3: Update the copy**

Three things have to be true on the page, and the first two already are for the old model:

- what the proof shows and what it does not — keep `QUALIFICATION_DESCRIPTION`'s existing limits
  verbatim, including that a verified identity is not evidence of trading, solvency or authority to
  contract;
- that the seat belongs to the **company**, one per tender;
- that a taken seat means a colleague already holds it, and what to do about it — which, until the
  v2 contract work lands, is that the seat cannot be moved. Say that rather than implying a
  transfer exists;
- **and, when the wallet is an `eoa` rather than a `contract`, that the seat will bind to that
  personal wallet for this tender and cannot be moved afterwards.** Blunt, because it is
  unrecoverable: `revoke` deletes the qualification but leaves `claimedBy` set, so re-qualifying the
  same address works and a different address is refused permanently — not even an operator holding
  `QUALIFIER_ROLE` can free it. Spec 1's custody decision is that the bidding wallet is a
  company-owned Safe reused across tenders; this warning is what makes that decision visible at the
  moment it matters.

The Safe is the recommended path and the copy should say so, rather than treating both wallet kinds
as equivalent choices.

- [ ] **Step 4: Run the suite and commit**

```bash
git add apps/web
git commit -m "Say that the seat belongs to the company, and what a taken seat means"
```

---

## Verification

Before the branch is considered done:

- `cd packages/concordium && npx vitest run` — green
- `cd packages/db && DB=sealedrfq_test npx vitest run` — green
- `cd apps/web && pnpm test` — green (this runs `tsc --noEmit` too)
- `cd apps/agent && pnpm test` — green
- `npx tsc --noEmit` clean in each workspace that has a config
- `DB=sealedrfq_test bash packages/db/scripts/migrate.sh` run twice: `apply` then `skip`
- One manual pass on the dev server already running on port 3111: reach `/qualify` signed out,
  signed in with no organisation, and signed in with one. **Do not restart the server.**

**Mutation check, per the spec's testing section.** The proof is a run where the forbidden thing
*succeeds*: temporarily remove the primary key from `qualification_subjects` and confirm the
"credential already bound to another organisation" test fails. Restore it. A rule whose test passes
without the rule is not tested.
