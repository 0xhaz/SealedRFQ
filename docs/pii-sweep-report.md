# Data-leak sweep

Phase 5 of [`workplan_v2.md`](workplan_v2.md): *"Confirm no PII, confidential proposal or reveal
salt appears in any explorer, the repo or the logs."*

Swept 2026-11-12 against `main` at `1e0f2a3`. Scope: the working tree, all 286 commits of history,
the checked-in deployment and evidence JSON, the test fixtures, both CI workflows, every logging
call in `apps/web`, `apps/agent` and `packages`, and the one path that sends data to a third party
(`apps/agent/src/modules/copilot/` → `api.anthropic.com`).

**No live secret was found.** No private key, API key, session token, webhook secret or database
credential appears in the working tree or anywhere in history. The only `.env*` file ever committed
is `.env.example`, and it carries no credential.

**Six findings. Worst severity: medium.** One of them (PII-1) is an exploitable privacy break in
shipped code and has a test proving it; the rest are a trust boundary that needs recording, one
narrow error path, and three items that are deliberate but should be written down. The two classes
the brief ranks most severe — a reveal salt escaping, and a Concordium credential subject being
persisted or logged — came back clean, and the sections below say how that was established rather
than merely asserting it.

No secret value is reproduced anywhere in this document.

---

## Findings

### PII-1 — An anonymous clarification is not anonymous · **medium** · open

`apps/agent/src/modules/clarifications/clarifications.service.ts`, `present()`.

A supplier may ask a question on a tender anonymously. `present()` sets `author: null` for such an
entry and returns `signature` regardless — beside `rfqId`, `parentId`, `body` and `ts`, which are
every field `clarificationMessage()` puts into the signed preimage. A reader therefore rebuilds the
message from the entry they were handed, calls `recoverMessageAddress` with the signature next to
it, and has the asker's address. `clarificationMessage` is exported from both the agent and
`apps/web/lib/agent.ts`, so the recovery code already ships to the browser, and
`GET /rfqs/:id/clarifications` carries no `TokenGuard`, so the reader can be anybody.

The service's own header says anonymity exists because "asking can reveal strategy". The same
reasoning drives the qualification statement to prove jurisdiction by set membership instead of
revealing a country, on the grounds that "in a thin market, revealing where a losing bidder is
established can identify them". A question list that names everyone who looked at a tender gives
away more than the country would.

Proved, not argued: `apps/agent/test/clarificationAnonymity.test.ts` recovers the asker's address
from the public thread with no information the service withheld. Two tests, both passing against
the code as it stands.

**Not patched, deliberately.** Dropping the signature for anonymous entries costs the property the
existing suite asserts in *"hides an anonymous asker from readers but still records the signature"*
— that a reader can satisfy themselves a real wallet asked. Keeping both properties needs something
neither branch has (a ring signature, a server attestation that *some* bound wallet asked, or a
commitment opened only to the buyer). That is a design decision, not a redaction, and the brief
asks for the finding rather than the hasty patch. The new test file carries instructions to invert
it when the decision is made.

Mitigating, for severity: no surface in the V2 application reads this endpoint. The V1 tender pages
that rendered clarification threads were removed in the refactor, and nothing under
`apps/web/app/app/` consumes `agent.clarifications`. The endpoint and its data are still live on
the deployed agent.

### PII-2 — A compromised key holds `DEFAULT_ADMIN_ROLE` on the live Arc testnet V2 stack · **medium** · accepted risk, needs stating publicly

`apps/web/lib/deployments/5042002-v2.json`, `admin`.

`docs/workplan.md` records that every key in `.env.testnet` is treated as compromised: they shared a
file with a wallet carrying an EIP-7702 delegation to a sweeper. The `admin` recorded for the V2
deployment is from that set. `QualifiedRFQRegistryV2.setQualifierV2` is `onlyRole(Roles.ADMIN)`, so
whoever holds that key can point the registry at a permissive qualifier and defeat the Concordium
gate on every tender in the deployment. The deployment note already observes that the admin keeps
`DEFAULT_ADMIN_ROLE` and "can therefore re-grant" `QUALIFIER_ROLE`, which is the same exposure
reached a second way.

This is not a secret in the repository — the key is not here — and the balances are zero, so nothing
is at risk but the demonstration's own meaning. What is missing is disclosure: `/evidence` reads the
role holder live and presents it as the thing that makes the badge's claim true, and neither it nor
the audit surface says that the key above that role is known-compromised. Carried into
[`production-caveats.md`](production-caveats.md) as the first caveat about the gate.

### PII-3 — A credential subject DID can reach the response in one error path · **low** · needs a decision

`apps/web/app/api/concordium/verify/route.ts`, the `getPublicData` catch.

The standing instruction is that a Concordium credential subject DID is never persisted or logged.
Every path this sweep traced honours it (see *Credential subject DIDs* below), with one exception.
When `getPublicData` throws, the route returns `detail: \`could not resolve its credentials:
${detail}\`` where `detail` is the SDK's own error message. `getPublicData` resolves the credentials
the presentation *names*, by DID, so a resolution failure is exactly the kind of error that quotes
the identifier it failed on.

Marked low and unverified: whether the SDK's text actually carries the DID was not confirmed, the
destination is the holder's own browser rather than a log or a third party, and the holder already
knows their own DID. It is flagged because this is the one place on the path where the boundary is
drawn by somebody else's error text instead of by this code — every other place draws it
deliberately, and `recordQualification` goes as far as discarding a thrown message rather than
risk it. A fixed string with the reason, and the SDK message behind a debug flag, would make the
whole path consistent. Not changed here: the file is on the live qualification path and the fix
should come with its own test.

### PII-4 — The V1 agent document store is public in both directions · **low** · by design, worth recording

`apps/agent/src/modules/api/api.controller.ts`, `POST /documents` and `GET /documents/:sha256`.

Neither route is guarded. Content addressing is the only access control: knowing a file's SHA-256 is
permission to read it, and anyone may upload up to 10MB. That was the V1 design — published tender
terms are meant to be world-readable, and the comment says as much — but it also means the deployed
agent accepts unauthenticated uploads.

Nothing confidential goes there under V2. `uploadDocument` in `apps/web/lib/agent.ts` has no
callers; RFI responses and credentials live in `packages/db/src/documents.ts`, which encrypts them
with AES-256-GCM (IV ∥ tag ∥ ciphertext, mode `0o600`) and gates reads on organization membership
rather than URL knowledge — Phase 1's exit condition, met by the store the application actually
uses. The V1 store is a leftover whose cost is abuse, not disclosure.

### PII-5 — Two directories, two consent rules for the same email address · **low** · by design, worth recording

`apps/agent/src/modules/reputation/directory.service.ts` vs `packages/db/src/workspace.ts`.

The agent's `GET /suppliers` returns each profile's `contact` — an email address — to anyone,
unauthenticated, with no visibility flag. The V2 workspace directory reaches the same class of data
through `CASE WHEN contact_visibility = 'public' THEN app.organization_contact(id) END`, where the
`SECURITY DEFINER` re-checks `discoverable` and `public` itself and the column is not even in the
app role's `SELECT` grant.

The agent's profiles are self-published and signed by the supplier, so the consent is real in
substance; it is simply expressed by the act of signing rather than by a flag, and a supplier who
later wants the address withdrawn has no mechanism. Recorded because the same datum has two
different rules on two surfaces of one product, which is the sort of difference that becomes a
mistake when someone unifies them.

### PII-6 — Development credentials in the tree, all annotated · **informational** · no action

- `tools/local.sh` holds ten Anvil development private keys, under a comment naming them as
  "publicly known keys, worthless outside this chain". Correct: they are Foundry's published
  deterministic accounts. The same two appear in `apps/agent/test/*.test.ts` and in the new test
  file, labelled the same way.
- `compose.yaml` and `.env.example` carry `localdev` as the Postgres password for the local
  container, and `packages/db/scripts/migrate.sh` defaults to it.
- `apps/agent/test/token.test.ts` and `apps/web/test/*.test.ts` set literal `"t0ken"` and
  `"s3cret-token-value"` style values into `process.env` to exercise the guards.

None of these is a secret. They are listed so that a future reader who greps for a 64-character hex
string finds the answer here instead of raising an incident.

---

## What came back clean, and how that was established

### Reveal salts and unrevealed bids

Clean. A salt exists only in the browser.

`apps/web/lib/bidStore.ts` is the only module that handles one. It generates it from
`crypto.getRandomValues` or derives it as `keccak256(signature)` over a message scoped to chain,
registry, RFQ and bidder, keeps it in `localStorage` under a per-bid key, and offers it as a
downloaded JSON file. `saveBid` wraps the write in `try/catch` so a private window degrades to the
file rather than throwing.

The grep for `salt` across `apps/` and `packages/` returns `bidStore.ts`, one sentence in
`txError.ts` telling a user which values to re-supply after a `CommitmentMismatch`, and the
`RFQRegistry` ABI. Nothing in `apps/agent`, nothing in `packages/db`, nothing in any API route, no
log line, no URL, no error message, no fixture. The only place a salt is ever transmitted is
`revealBid`, on chain, which is the reveal — and an unrevealed bid's price never leaves the browser
at all, because the commitment is a hash and the agent's `bids` table records `price` only after a
`BidRevealed` event has already made it public.

### Concordium credential subject DIDs

Clean on every path but PII-3.

- **Not persisted.** None of the nineteen migrations in `packages/db/migrations/` defines a column
  for it; `grep subject` over `packages/db/src` returns one unrelated comment. The agent's SQLite
  schema (`apps/agent/src/db/index.ts`, created inline) has eight tables and no subject among them.
- **Not logged.** `qualifier.core.ts` logs `` `${tag}; nullifier ${nullifier}` `` where `tag` is one
  of two fixed strings — the nullifier is an HMAC under a server-held secret and is already on
  chain, so logging it discloses nothing new. `QualifierService` passes `this.log.log` and nothing
  else. The Nest app is created with `logger: ["log", "warn", "error"]`, no global exception filter
  and no request-body logging, and `POST /qualifications` validates without echoing the body.
- **Not returned.** `verify/route.ts` sends only `{ ok: true, qualification }`; `result.statements`
  and `result.subjects` are never serialised. The comment above the handoff states the rule and the
  code keeps it.
- **Not carried into an error.** `recordQualification` in `apps/web/lib/agent.ts` maps every agent
  response to a fixed string and, in its catch, deliberately discards the thrown message — "nothing
  in this call should be able to carry the subject into a log or a response" — which is the
  strongest version of the rule in the codebase.
- `credentialSubject` appears only in `packages/concordium/test/{presentation,statements}.test.ts`.

### Secrets in the repository and in history

Clean across 286 commits.

- Files ever added matching `.env*`, `*.export`, `*.pem`, `*.key`, `id_rsa`, keystore, `*.p12` or
  `*.jks`: **`.env.example` only**.
- `-G'(PRIVATE_KEY|PK)=0x[0-9a-f]{64}'` over all history returns one commit, `22b3d1d`, introducing
  `tools/local.sh` with the Anvil keys of PII-6.
- `.gitignore` excludes `.env.*` with an `!.env.example` exception, `*.export` and `*.export.json`
  with a comment explaining that a Concordium wallet export *is* the account, `demo-script.md`
  (which names the demo personas) and `docs/architecture_sealedRFQ_V2.md`. All four are honoured:
  neither ignored document is tracked, and no export file has ever existed in the tree.
- `.github/workflows/concordium-committee.yml` takes its signing key from
  `secrets.ARC_TESTNET_ADMIN_PK` and fails loudly when it is unset. The non-secret environment it
  does inline — registry address, public RPC, gRPC host — is annotated as deliberately open.
  `ci.yml` needs no credential at all.
- Checked-in deployment and evidence JSON (`apps/web/lib/deployments/*.json`,
  `contracts/deployments/*.json`, `apps/web/lib/v2/agentRegistration.json`) hold addresses,
  transaction hashes, a compressed secp256k1 **public** key, a card hash and a committee members
  hash. Nothing secret. `contracts/broadcast/**` holds transaction receipts, which carry senders and
  calldata but no keys.
- Fixtures: `contracts/test/fixtures/{bls-concordium,concordium-qc}.json` and
  `packages/concordium/test/fixtures/agent-1-card.json` are public chain data. Nothing from
  `.env.testnet` has been copied into a fixture or a test — the dev keys used in tests are Anvil's,
  which share no address with that file.

`.env.mainnet` was not opened at any point in this sweep.

### Personal data in logs, errors and telemetry

Clean.

- Every email address in the tree is on a `.example` domain: `sales@acme.example`,
  `hello@northwind.example`, `secret@quiet.example` and so on, all in fixtures. The grep that found
  them was run with the npm-scope false positives excluded, so the list is complete rather than
  truncated.
- Every `console.*` call outside tests: three in `apps/web/app/api/` (two Concordium, one Clerk),
  one warning in `apps/web/proxy.ts`, and the `x402-buyer` CLI, which prints only addresses,
  amounts and transaction hashes. The Clerk webhook logs `err instanceof Error ? err.message : err`
  and never the event payload — which matters, because that payload is where the user's name and
  email would be.
- Every `this.log.*` call in `apps/agent/src`: RFQ ids, addresses, transaction hashes, block ranges,
  byte counts, SHA-256 digests and fixed sentences. No name, no email, no user id, no document body.
- `packages/db/src/identity.ts` projects Clerk events into `users` and `memberships` without storing
  a name, an email or an avatar URL. The only email in the workspace schema is
  `organizations.contact_email`, which an organization types about itself and which the directory
  withholds unless `contact_visibility = 'public'`.
- There is no telemetry, analytics or error-reporting integration anywhere in the repository.

### Confidential proposal content, and what leaves the machine

`docs/copilot-report.md`'s account of what is sent to `api.anthropic.com` **checks out.** Verified
against the code rather than taken on trust:

- The request body is built in `copilot.service.ts` as `RFI: <title>`, a blank line, then
  `--- S1 ---\n<text>` per source, with the static `SYSTEM_PROMPT`. Nothing else.
- `aliasSources` in `copilot.citations.ts` hands the model `{ alias, source }` and the prompt reads
  only `source.text`. Document ids, filenames and responding organisation names live in `id` and
  `label`, which the prompt never touches — the type's own comment says "Only `text` is ever sent to
  a model", and that is true of the one call site.
- `copilot.model.ts` keeps the payload out of every error. A `fetch` rejection becomes the fixed
  string "the model could not be reached", explicitly because "a fetch failure can carry the request
  in its cause chain on some runtimes". A non-200 reads `error.type` out of the body and discards
  the rest, explicitly because "a 400 body can quote the request back".
- `CopilotService.analyse` logs the RFI id and a source count, under a comment saying why the
  sources themselves are not its to write to a log file.
- Nothing is persisted. No migration defines an analysis table; the analysis page is
  `force-dynamic`; the agent's copilot has no `GET` because "nothing is stored, so there is nothing
  to read back".

The other third-party egress points are read-only chain access — Arc RPC, Concordium gRPC — plus
Clerk (which is the identity provider and receives no tender data) and the Vercel/Railway hosts.

Three things about that request are worth a reader's attention even though the report is accurate,
and they are carried into the caveats document: the RFI **title** is sent, and a buyer who puts a
counterparty's name in a title sends it; the source text is the **full extracted text** of every
response, so confidential pricing does leave the deployment by design whenever a buyer presses the
button; and `fallbacks: "default"` means the answer may come from a model the request did not name,
which is why the analysis records the model that was *served*.

### Explorers

Nothing a tender writes on chain is confidential. `createRFQ` publishes a budget, deadlines,
deposit, category, region, a metadata hash, a rubric hash and an invitee address list; `commitBid`
publishes a hash; `revealBid` publishes the price the reveal exists to publish. The qualification
path records a `bytes32` nullifier — HMAC over a server-held secret, scoped per tender, one-way, so
the on-chain value does not identify a supplier and does not link across tenders.

One residue is worth naming rather than calling clean: the on-chain **invitee list is addresses in
clear**, so a gated tender's invitation list is public and permanent. It goes in the caveats.

A second residue recorded by this sweep has since been **closed**. `metadataHash` used to commit to
`requestCommitment(request.id, request.title)`, hashing the workspace request's **id and title**
onto a public chain — a hash is not a disclosure, but a short guessable title was subject to a
dictionary attack by anybody who could enumerate request ids. That field now commits to the
document pack's manifest root, which is a hash over file content hashes, a date and the rubric, and
no request title reaches the chain. `metadataURI`, where it is set at all, is the request's own
public pack url — a `gen_random_uuid` and nothing about the buyer.

---

## Commands run

```
git log --all --pretty=format: --name-only --diff-filter=A | sort -u | grep -iE '\.env|\.export|...'
git log --all -p -G'(PRIVATE_KEY|PK)=0x[0-9a-f]{64}'
git grep -nE '(0x)?[0-9a-fA-F]{64}'            # minus ABIs, broadcast, verification, lockfile
git grep -nEi '(private_?key|privkey|secret|api[_-]?key|token|password|mnemonic)[^a-z0-9_]*[:=]'
git grep -nE '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}'
git grep -nE 'console\.(log|error|warn|info|debug)' / 'log\.(log|warn|error|debug|verbose)\('
git grep -ni 'credentialSubject|credential_subject|did:ccd|did:concordium'
git grep -n 'salt' / 'subject' / 'verification_status' / 'account_type' / 'organization_signers'
grep -h 'CREATE TABLE' packages/db/migrations/*.sql
cd apps/agent && npx vitest run test/clarificationAnonymity.test.ts     # 2 passed
```

`.env.mainnet` was not read.
