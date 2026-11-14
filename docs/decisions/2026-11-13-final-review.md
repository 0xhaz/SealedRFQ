# Final whole-branch review — `tender-document-pack`

**Range:** `6a901c0..7200e24`, 28 commits, 53 files, +11,827/−105.
**Read:** the rubric, the spec in full, the plan in full, all 378 lines of the ledger, migrations 0021–0026 in full, `packs.ts`, `publicPack.ts`, `packAccess.ts` (write path), `packClarifications.ts` (signatures), `packManifest.ts`, `tenderPolicy.ts`, `packDownload.ts`, the download route, the public page, the buyer pack page and its actions, `publishParams.ts`, `publishActions.ts`, `proxy.ts`, `robots.ts`, plus live read-only queries against both databases and the contract's bid-phase check.

**Verified, not assumed:**

| Claim | Result |
|---|---|
| `packages/db` | 439 passed / 19 files, exit 0 (single run) |
| `apps/web` | 575 passed / 53 files, exit 0 |
| `apps/web` `tsc --noEmit` | exit 0 |
| `schema_migrations` | 26 rows on both databases, `0001`–`0026`, no gaps |
| Policy fingerprint over the six new tables | identical on `sealedrfq` and `sealedrfq_test` (md5 `61a00128…`) |
| Column-privilege fingerprint, same six tables, `sealedrfq_app` | identical on both (md5 `69d79bdd…`) |
| Table-wide SELECT/UPDATE/DELETE on the six new tables | **false** for all six; `requests` still table-wide, as 0026 argues |
| `app.pack_is_public`, `app.pack_is_published`, `app.public_tender` | all `prosecdef = t` with `search_path=pg_catalog, pg_temp` |
| Superseded rows admitted to the sessionless reader | confirmed live (`SET LOCAL ROLE sealedrfq_app`, rolled back) |
| `biome.json`'s `web/**` entry | confirmed to exclude `apps/web`; see M7 for the measured consequence |

No database was modified. No `GET` was issued to a download URL. The dev server and the Clerk relay were not touched.

---

## Strengths

These are not courtesies; they are the reason the findings below are so few.

1. **The migration set reads as one document written by one person.** Six implementers, and the composite-foreign-key idiom (`(id, request_id)` targets on `pack_documents`, `addenda`, `pack_versions`) is used identically in five places for the same stated reason — one tender's row cannot reference another tender's. Grant discipline is perfect: all six tables start with nothing and receive column lists, and I verified no table-wide privilege leaked in.
2. **The CASCADE/RESTRICT choices are a coherent argument, not six local decisions.** `pack_documents` cascades (a draft is housekeeping); `pack_versions` RESTRICTs (publication is a representation made to others); `addenda`, `pack_acknowledgements` and `pack_downloads` RESTRICT for the same reason stated by reference; `clarifications` cascades with a trigger because the discriminator is a nullable column on the row being deleted and no FK can express that. Each file names the one before it. This is the single best piece of work on the branch.
3. **The two-mechanisms block in 0026** (definer function for `requests`, revoke-plus-policy for `addenda`) anticipates the exact "fix" that would reintroduce the leak and refuses it in advance, with the reasons that make the two cases different. The reasoning was found by reading the *consuming* code (`visibleRequests` has no WHERE clause) rather than the schema, which is the only way it could have been found.
4. **Three independent crawler controls with an honest account of which one actually prevents a fetch**, and the `/robots.txt`-is-behind-Clerk catch, which is the kind of thing that is only ever found by trying it.
5. **The entitlement rule lives in exactly one layer, deliberately, with the reason written down**: a second copy in `publicPack.ts` or in the page would make the policy-deletion mutation proofs pass with the policy gone. `publicTenderSurface.test.ts` enforces the absence. That is a genuinely sophisticated testing argument and it is correct.
6. **`contentDisposition`, `servableMediaType`, `attachment`-always, and the `siteOrigin` guard** treat buyer uploads and deployer environment values as hostile input, with the right trade each time. The dev database contains a document literally named `conditions"; filename="evil.html`, which tells me this was tested rather than reasoned about.
7. **The ordering of entitlement-read before log-write in the download route**, and the discovery (by mutation) that reversing it gives a stranger a 503/404 oracle distinguishing a tender being prepared from one it was not invited to. That is the best single argument in the ledger for the mutation discipline.

---

## Issues

### Critical (must fix)

#### C1. The pack's deadline and the chain's bid deadline are two separate inputs that nothing compares — and an addendum cannot move the one that is enforced

**Where:** `packages/db/src/packs.ts:438-527` (`pack_versions.deadline_at`, hashed into the root) versus `apps/web/lib/v2/publishParams.ts:557` (`bidDeadline: BigInt(toUnix(form.deadlines.bid) ?? 0)`), typed again on the publish page from `apps/web/lib/deadlines.ts` presets. `PublishPack` (`publishParams.ts:160-170`) carries `manifestRoot`, `ordinal` and `address` — and no deadline, so `buildCreateParams` has nothing to compare even if it wanted to.

**What is wrong.** The spec makes the deadline a versioned attribute *inside* the pack ("Three things kept despite being government-shaped": "The deadline as a versioned attribute inside the pack manifest, not a mutable column") and this branch implements that correctly — `requests` has no deadline column, which I verified. The deadline a supplier is shown is `pack_versions.deadline_at`: the public page prints `Bidding closes ${instant(current.deadlineAt)}` and the manifest root commits to it. The deadline that is *enforced* is `RfqCreateParams.bidDeadline`, which the buyer types on a different page, from presets, with no reference to the pack. `RFQBase.sol:50` ends `Phase.Bidding` at `bidDeadline`, and `SealedBid.sol:89` requires `Phase.Bidding` to commit a bid.

So two things follow:

- A buyer can publish a pack closing 30 November and then escrow a tender that refuses bids after 20 November. The public page says one date, the contract enforces the other, and no layer anywhere notices. Nothing in the branch tests, warns or refuses this.
- **`issueAddendum` can extend the pack deadline; nothing can extend the chain's.** `checkDeadlineMove` permits a later deadline and mints ordinal 2 carrying it; `RFQRegistry.sol:241` sets `bidDeadline` once at creation. The spec says "A deadline extension is itself a change and travels as an addendum" — the addendum travels, the extension does not. A supplier who relies on the published extension finds `commitBid` reverted. This is the one case where the branch actively tells a bidder something the system will not honour.

**Why this is Critical rather than Important.** It is not a missing surface; it is the surface that exists producing a false statement with escrowed money behind it, on the single path this branch made mandatory (`buildCreateParams` now *refuses* to publish without a pack, so every tender published after this merge goes through it). The contrast inside the branch is the proof that it is an oversight rather than a design: the pack's *other* versioned attribute, `rubric_hash`, agrees with the chain by construction — both come from `hashScoringRubric(STANDARD_RUBRIC)` (`actions.ts:143`, `publishParams.ts:548`). The deadline is the only one that was left to the buyer twice, and it is the one suppliers act on.

**Fix.** Carry `deadlineAt` on `PublishPack`, and either (a) derive `bidDeadline` from it and remove the field from the publish form, which is the shape the spec implies, or (b) keep the field and have `buildCreateParams` refuse when `bidDeadline !== pack.deadlineAt`, with the sentence naming both. Then decide what an addendum's deadline move means for a tender already on chain — at minimum, refuse it with an explanation, or report it the way `staleCommitment` reports the version race. Task 12's `checkCommitment` is the precedent for the reporting shape and the right place to put the comparison.

---

### Important (should fix)

#### I1. There is no supplier-facing read path, so for every tender the product can create, the pack is readable only by the organisation that wrote it

**Where:** `apps/web/app/app/[org]/requests/[id]/pack/page.tsx:52` — `if (request.org_id !== orgId) notFound();`. The link to that page is rendered only under `canPublish = isOwner && isOrgAdmin` (`requests/[id]/page.tsx:42,115`). The public page and download route are gated on `app.pack_is_public`, whose first term is `invite_only = false`; `requests.invite_only` defaults to `true` and nothing in the application sets it false. `packDocumentBytes` — the org-scoped byte reader Task 4 built precisely for this audience — has **no caller anywhere** (grep over `apps/`).

**What is wrong.** The spec's audience is explicit: "Who may read a published pack document is decided by who may see the tender... Under the `private` policy that is the owning organisation and the invited suppliers." The database implements that faithfully — every pack policy carries `OR app.invited_to_request(request_id)` and Task 4 mutation-tested it. The application serves it to nobody. An invited supplier has no page that lists a pack document and no route that returns its bytes. The buyer's own pack page refuses them by org id; the public path refuses them by `invite_only`; and the inbox and request pages contain no reference to a pack (verified: zero occurrences of "pack" in `inbox/page.tsx`).

**Why the known items do not cover this.** Known item from Task 11 is recorded as a *product* dependency — "the public page will show nothing for every tender that exists today... the route stays inert until the open-tender decision is made". That is true and it is the smaller statement. The larger one is that the branch has no reader for the pack but its author, so the sub-project's goal — "a versioned document pack that a bid can be bound to" — is not reachable for any tender in the system, with or without the open-tender decision. Flipping `invite_only` to false would not fix it either, because that widens the audience to *everyone* rather than to the invited suppliers the `private` policy names; the invited-supplier case has no surface in either configuration.

This is a plan gap, not an implementation defect: the plan's Task 11 treated the public page as the pack-reading surface, Task 11a correctly narrowed it to open tenders on the spec's authority, and no task was ever created for what that narrowing left uncovered. Every per-task reviewer was right. The body of work has no counterparty.

**Fix.** One page under `/app/[org]/requests/[id]/pack` (or a read-only variant) that drops the `request.org_id !== orgId` refusal and renders the policy's answer, plus a download route calling the already-built `packDocumentBytes`. The data layer is complete; this is a surface.

#### I2. The clarification register has no input path, and both bidder-side writes are unreachable for the audience the public path serves

**Where:** `askClarification` (`packClarifications.ts:84`) has no caller in `apps/web`. The only clarification UI is the buyer's `ClarificationControls.tsx`, whose empty state reads "Nobody has asked anything yet. A question arrives here from an invited bidder" — a channel that does not exist. `acknowledgePack` and `acknowledgedOrdinal` likewise have no caller (this is known item 5, correctly listed).

**And the part that is not in the known list.** `clarifications_asker_write` requires `app.invited_to_request(request_id)`, and so does `pack_acknowledgements_bidder_write`. I checked `app.invited_to_request`'s body live: it is `EXISTS (SELECT 1 FROM request_invitations WHERE request_id = $1 AND org_id = app.active_org())` — strictly row-based and entirely independent of `invite_only`. So on an *openly advertised* tender with no invitation rows, which is the only kind of tender the public pack path serves, **no organisation can ask a clarification or acknowledge a version at all** — not for want of a UI, but by policy. Task 7 and Task 8 defined "a bidder on this tender" as "invited"; Task 11a defined "the public audience" as "not invite-only". The two definitions do not overlap, and nobody compared them because no single task held both.

That matters beyond this branch: the per-version acknowledgement gate is meant to be enforced before a bid is accepted (sub-project 2). If that gate is built against `pack_acknowledgements` as it stands, an open-tender bidder can never satisfy it, so the gate would refuse every bid on exactly the tenders the public path exists for.

**Fix.** Decide what "a supplier on this tender" means once, in one predicate, and have both write policies and the public read gate use it. The honest reading of the spec is `invited OR (published AND NOT invite_only)` — i.e. an open tender's participants are self-selected. Then add the asker's form; without it the register, the trigger that protects disclosed rows, the batch-disclosure statement and the buyer's answer UI are all unreachable code.

#### I3. The public download route is an unauthenticated, unmetered writer into an append-only table, and padding defeats that table as thoroughly as deletion would

**Where:** `route.ts` `GET` → `recordDownload` → `pack_downloads_log_write` (`0025`), whose only term is `app.pack_is_published(request_id)`. No rate limiting exists anywhere in the application; `0025` and `robots.ts` both say so.

**What is wrong.** `0025`'s own analysis frames the asymmetry as benign: "the log cannot be *shrunk*, only padded", and the remedy is "rate limiting at the route". The ledger's crawler ruling then accepts phantom rows as "noise... the known cost". Both assessments are about accidental fetchers. A deliberate one gets a different result: the public page hands out the request uuid and every document uuid, one `GET` writes one permanent row, there is no cap and no prune path through the application role for anybody including the buyer. N requests is N rows. Past some N, `downloadersFor` returns a list in which the real suppliers cannot be found — and that list *is* the addendum notification scope, which `packAccess.ts` itself calls the thing whose failure "every regime surveyed treats as fatal to the procurement". Padding does not merely add noise to the list; at volume it destroys its function, which is the same outcome the no-DELETE design exists to prevent.

**And there is an amplification factor nobody priced.** Both `GET` and `HEAD` call `publicPackDocumentBytes` → `readVerifiedBytes`, which reads the whole blob into a `Buffer` and SHA-256s it (`packs.ts:395`). So an unauthenticated probe costs a full file read plus a full hash, and `HEAD` — correctly made write-free — is now a free way to make the server do that work repeatedly. Today the blast radius is bounded by the 900 KB upload ceiling, which means the two items deferred as independent (`a server action caps uploads at 1MB` and `packDocumentBytes fully buffers each blob`) are in fact each other's only mitigation. Raising the cap to carry the packs the spec describes — "construction packs carrying drawings run to multiple gigabytes" — converts this into remote memory and IO exhaustion by a caller with no account. Task 4 rated the buffering a Minor when only an authenticated owner could trigger it; `0026` and Task 11b changed who can trigger it and the rating was never revisited.

**Fix.** Rate-limit the route (per token and per address, before the read). Stream bytes rather than buffering, or verify by streaming hash, before the upload cap is lifted — and treat "lift the upload cap" as blocked on it.

#### I4. The public page's privacy notice is false for a signed-in visitor, and for them identifying yourself is not optional

**Where:** `app/tender/[request]/page.tsx:137-143`: "Taking a document records an opaque token in a cookie and nothing else about you — no name, no address — and its only purpose is that the buyer can reach you directly if the tender is amended." The route: `orgId = (await sessionTenant())?.orgId ?? null`, and if non-null the row is written with that organisation and no token. I read `sessionTenant` (`lib/v2/tenant.ts:45`): it returns the active org for *any* signed-in session, with no relation to the tender required.

**What is wrong.** A supplier with an account who opens an openly advertised tender's pack and clicks `download` has their organisation's identity written permanently into the buyer's notification scope, with no notice, no choice, and no removal path for anyone through the application role. The page tells them the opposite, in bold, in the one place where a reader is deciding whether to look. The spec is specific about this: "Identifying yourself is optional and buys direct notice of addenda." Here it is automatic and misdescribed.

It is also the one signal the rest of this schema works hardest to withhold. `pack_downloads_buyer_reads` refuses a bidder even its own row because "which rivals are pricing a sealed tender is the single most valuable thing a competitor could be told" — and the same route hands the buyer exactly that about every signed-in visitor. (Today the buyer's page renders only `downloaders.length`, so the exposure is latent in the UI; the row and the accessor are not latent, and the data belongs to the buyer to read.)

**Fix.** Either make it a choice — a "take these documents as my organisation" control, with the anonymous token as the default, which is what the spec describes — or change the sentence to say what is actually recorded. The second is one line and should not wait.

---

### Minor

**M1. 0026 claims a published tender admits no unpublished document; a draft supersession falsifies it.** `0026` argues: "`addPackDocument` refuses a published pack, so after publication the only way in is `issueAddendum`... So 'the pack is published' admits no document that was never published." A document added and then superseded *before* publication is in no manifest root, yet `pack_documents_public_pack` admits it (confirmed live: the policy has no supersedes term and returns superseded rows) and `publicPackDocumentBytes` serves it by id. Exposure is small — the id appears on no page — but Task 10 kept the "Replaces" control specifically as the buyer's remedy for a document added to a draft *in error*, and for a confidential file added in error that remedy is weaker than the ruling assumed. Either say so in both places, or exclude from the public policy any document no version covers.

**M2. Three copies of "current = the highest ordinal" survive the extraction that was meant to end them.** `currentPackVersion` (`publishParams.ts:338`) is used by the publish page and the publish action. The buyer pack page (`pack/page.tsx:80`) and the public page (`tender/[request]/page.tsx:116`) still carry their own identical `reduce`. Task 10's carry-to-final-review asked for exactly this extraction and Task 12 built it without adopting it in the two pages. One import each.

**M3. `tender/[request]/page.tsx:38` names `test/publicTenderPage.test.ts`, which does not exist.** The tripwire it describes is real and lives in `test/publicTenderSurface.test.ts`. A reader who checks the claim finds no file and may conclude the guard is imaginary.

**M4. Nothing refuses or warns about two documents with the same filename in one pack.** There is no uniqueness constraint on `(request_id, filename)` and no check in `packForm`. The obvious way for a buyer to update a file is to upload it again; doing so without choosing "Replaces" publishes two different documents both called `spec.pdf`, both in the manifest root, both listed and served. The plan's Review Focus covers identical *bytes* (correctly: both filenames must stay) and never the same *name* with different bytes, which is the likelier mistake and the one with a legal consequence — a bid that answers "the specification" answers two of them. A warning in `AddPackDocument` when the filename already exists in the effective set would close it; the draft state is still correctable, so this is a UI gap rather than a data defect.

**M5. The pack deadline has no upper bound, and no instrument corrects an over-long one.** `packDeadlineFromForm` refuses a past instant and nothing else, so `2206` for `2026` publishes. After that: the deadline cannot move earlier (by design), the pack cannot be unpublished, and `0022` refuses to delete the request. The product's only escape is to abandon the record and start again. A sanity ceiling is two lines and the error is otherwise permanent.

**M6. `issueAddendum`'s refusal names an instrument the product does not have.** "cancel this one and reissue it rather than amending it" — there is no cancel action; `setStatusAction` offers `open` and `closed` only. Task 10 ruled that the no-withdrawal gap "must not be implied by any affordance or wording", and this is the same mistake in the data layer's own copy.

**M7. The lint gate's exclusion of `apps/web`, diagnosed and measured.** `biome.json`'s `"web/**"` is matched unanchored by Biome 1.9, so it excludes `apps/web` as well as the untracked legacy Vite app in `./web`. I verified this: with the entry removed, `biome check apps/web` processes 178 files; with it present, `biome check apps/web/lib/v2/packDownload.ts` reports "No files were processed". `"./web/**"` does *not* anchor it — I tried. Since `./web` is untracked (not in `git ls-files`), the fix is to drop the entry. Measured consequence: 20 lint-rule violations (`noNonNullAssertion`, `useTemplate`, `noControlCharactersInRegex`, one `a11y` in CSS) and ~92 formatter diffs, **all in files that predate this branch** — none of this branch's new files violates a rule, which corroborates the ledger's claim.

**M8. The superseded-document property has no path in the product.** The public page tells a reader that "a document that an addendum replaced stays downloadable by its own link even though it is not in the list above" — and no page anywhere lists those links. Nothing in the branch shows a pack's superseded rows to anyone. The property the whole binding rests on is reachable only by someone who kept an old URL, which is also why known item 3 (the untested served-bytes assertion on the public path) is harder to dismiss than it looks: the behaviour is both untested *and* unexercisable through any surface.

---

## A. Cross-task coherence

The ones the ledger does not name are I1, I2, C1, M2 and M4 above. In summary, since the shape matters more than the list:

- **Two definitions of "a supplier on this tender"** — `invited_to_request` (Tasks 7, 8) and `NOT invite_only AND published` (Task 11a) — which do not overlap, so the records built for bidders cannot be written by the bidders the public path admits. (I2)
- **Two definitions of the deadline** — `pack_versions.deadline_at` (Task 5) and `form.deadlines.bid` (pre-existing, touched by Task 12) — one published, one enforced, never compared. The branch removed the *old* duplicate commitment (`requestCommitment`) and left this one. (C1)
- **An abstraction introduced and then not adopted**: `currentPackVersion` (Task 12) versus two surviving inline reduces (Tasks 10, 11b). (M2)
- **A comment made false by a later task**: `0023`'s grant list, which 0026 revokes a column from — handled honestly, with a "STALE AS OF 0026" block, and worth noting as the counter-example: when a task *did* invalidate an earlier comment, somebody said so in the earlier file. The two that slipped are `0026`'s "admits no document that was never published" (M1) and the nonexistent test filename (M3).
- **A layer whose caller was never planned**: `packDocumentBytes`, `askClarification`, `acknowledgePack`, `acknowledgedOrdinal`, `describeBinding`. The ledger lists four of these as accessors with no consumer and rules the omission acceptable as "building a layer before its caller". That is right for three of them. For `packDocumentBytes` and `askClarification` it is not a layer before its caller — it is the absence of the counterparty, which is what turns thirteen correct tasks into a buyer console. One correction to the ledger: `downloadersFor` *does* have a consumer in the code (`pack/page.tsx:71`), though only `.length` is rendered.

---

## B. The security surface as one system

I walked it as one path. The sessionless boundary is the best-defended thing in this repo, and the findings are not where I expected them.

**What a stranger gets.** `/tender/<uuid>`: five accessors on `withTenant(null, null)`, every entitlement decision in `app.pack_is_public`, four absent states byte-identical (the Task 11b reviewer measured 1895 bytes under one SHA-256; I did not re-measure). `/tender/<uuid>/download/<uuid>`: `GET` writes, `HEAD` does not (verified by the re-reviewer live; I did not re-issue). `/robots.txt`. Nothing else is reachable and I could not find a column served that should not be.

**What a stranger can learn.** Whether a uuid they already hold is an openly advertised published tender — `app.pack_is_public` is the schema's first *absolute* (non-caller-relative) definer predicate, which the Task 8 reviewer identified correctly, and the INSERT policy is the same oracle without needing EXECUTE, so revoking nothing would close it. Ids are `gen_random_uuid`; holding one is most of what guessing it would buy. I agree with the ruling.

**What a stranger can forge.** Unbounded permanent rows in `pack_downloads`, against any published tender, attributed to any token — and, if the route ever reads an org id off the request, to any organisation. The route is clean today (the tripwire checks both the `orgId` line-list and that the request object is never touched, and I confirmed the two handlers take `_request` and never read it). The known blind spot — a cookie-derived org id passing both tripwires — is real and parked correctly: `jar.get` is legitimately allowed and the remedy (move the cookie read into `packDownload.ts` so the route never calls `jar.get`) is cheap enough to just do. The finding the tripwires do not reach at all is volume: see I3.

**The boundary between the sessionless and the org-scoped path.** This is where I looked hardest and it holds, with one thing worth stating because it is a change to the authenticated application that arrived in a migration aimed at the public one, and `0026` says so out loud: any signed-in organisation holding the uuid of an openly advertised published tender can now read that tender's pack, versions, addenda and disclosed register through the *org-scoped* accessors, and can read any of its document bytes through `packDocumentBytes` by document id. That is the intent. Its one unexamined consequence is I4: the same widening is what makes a rival's casual look at an open pack a permanent, undisclosed statement to the buyer.

**Column discipline across the boundary.** `pack_documents.org_id`, `pack_versions.org_id` and `addenda.org_id` are granted and admitted to the sessionless reader by the public policies; no accessor selects them, so nothing leaks today. `0026` goes to real trouble to withhold `requests.org_id` from `public_tender` ("an opaque identifier of the buyer buys a public page nothing") while the same uuid sits one `SELECT` away in three other tables the same migration opens. That is not a leak — it is the asymmetry `0026` itself warns about for `asked_at` and `addendum_id`, present in a third place and unmentioned. Worth one sentence in the file.

---

## C. Where your rulings were wrong

Four, in descending order of how much I think it matters. The other 66 I would have made the same way, and several — the `invite_only` upholding, the Task 11 split, the `requests`-definer upholding, the `publicPackUri` absent-cause widening — are better than what a reviewer would have proposed.

**1. Parking the `invite_only` retraction question (Task 11a) stopped being right at Task 12, and that re-opening never happened.** When you parked it, the cost of a retraction was "a published public record withdrawn by one UPDATE" — bad, and bounded by the application. Task 12 then pointed `metadataURI` at precisely that gate. After it, one `UPDATE requests SET invite_only = true` makes a permanent on-chain URI resolve to a 404 — and a 404 on that route is this system's deliberate answer for *no such tender*, so the chain ends up making the exact false statement that Task 12's decision 2 was written to avoid, reached by the route you left open. Your own ruling on Task 11a's `status` decision contains the principle: a buyer-writable column must not become a one-UPDATE soft-delete of a public record. `invite_only` is now that column *and* an input to immutable storage. The remedy is small and belongs with it: refuse `invite_only` false → true once `pack_versions` has a row (a trigger, since the discriminator is a column on the row being updated — `0024`'s own precedent for why a trigger is sometimes the only available form).

**2. The cookie-gate decline (Task 11b) is right in direction and accepted a dichotomy you had just finished rejecting.** Your reasoning — over-inclusion beats under-inclusion, because a bidder who priced a superseded pack because no addendum reached them is worse than a phantom row — is correct, and I would not overturn it. But the choice you ruled on was "log every GET" versus "log only cookie-bearers", and those are not the only two. The route already knows whether the token was *presented* or *minted on this request*: it holds `minted` as a separate variable. One boolean column would let `downloadersFor` distinguish a visitor who came back from a single-shot fetch, keeping every row and over-inclusion intact while giving the buyer a way to read the list. You declined the reviewer's remedy on the merits and then adopted its framing — which is the same error you overturned the implementer for two rulings earlier ("It called the alternatives a dichotomy and the reviewer showed that is false"). The decline also rests on the premise that the cost is noise; I3 argues the cost is unbounded and eventually destroys the list.

**3. "Do not add consumers" (Task 8, reaffirmed at Task 9) was right about the tables and closed the question for a class that contained something else.** The scope-creep argument is sound for `acknowledgePack`, `acknowledgedOrdinal` and `describeBinding`: a record built before its notifier is ordinary. But the ruling was framed as being about orphaned *accessors*, which made the missing-consumer problem look like a four-function list, and so the thing that is not on that list never got a line in the ledger: there is no surface by which any supplier can read a pack (I1) or ask a question (I2). Those are not callers waiting on a later sub-project — they are the audience this sub-project is for. I am not saying you should have built them mid-plan; I am saying the gap deserved the same "spec requirement with no task" entry you gave terms acceptance, and it did not get one, because the accessor framing hid it. That is the one place where the ledger's own structure cost you a finding.

**4. Deferring the administrator term (Task 10) — upheld, with the expiry date moved.** Your reasoning holds today: the server action is the sole writer and checks admin first, verified in both actions files. What has changed since the ruling is that `0026` made the pack tables the schema's visible precedent for "public-readable, owner-writable, no administrator term", and sub-projects 2 and 4 will be written by implementers reading these six files as the house pattern. `0017` established the opposite rule. Add the term before sub-project 2 starts, not "when a writer forgets".

**Two notes rather than corrections.** (a) Your Task 12 ruling to park "one rule, two definitions" (`publicPackUri`) is right, and the duplication is actually three-way now: the SQL gate, the TypeScript mirror, and the download route which deliberately mirrors neither. The comment you required makes that readable, so this can wait for the shared predicate. (b) The comment-only edits to four applied migrations: I checked the files and agree with your conclusion — every added line is a comment or blank, all outside `$$`-quoted bodies, and the applied databases fingerprint identically to each other, which is the strongest check available given `migrate.sh` keeps no checksum. "Tolerated, not sanctioned" is the honest description, and the honest remedy is a checksum column in `schema_migrations` so the next person cannot do it by accident.

---

## D. Is the spec satisfied?

**As a data subsystem: yes, and with more rigour than the spec asked for.** Every object the spec specifies exists with the columns it specifies, the two documented divergences (`addenda.pack_version_id` absent, `pack_acknowledgements` keyed on `(request_id, ordinal)`) are improvements with sound arguments, the manifest and its root are exactly the spec's construction including the sort-by-hash property, the policy layer is declarative data with the pure deadline function the spec names, the change tiers behave as the table says, the addendum is enforced as the sole instrument on the connection that writes, the register's two states and the asker's anonymity are enforced by column grant rather than by convention, and `metadataHash`/`metadataURI` now point at the pack — which the spec calls the gap the architecture audit ranked highest. Four of the spec's five Testing bullets are met, two by live mutation.

**As a working subsystem: no.** The pieces do not connect, and the spec's own framing is what makes that fatal rather than cosmetic — "Without a pack there is nothing for a clarification to clarify, nothing for an addendum to amend, nothing for a bid to be non-compliant *with*". There is now a pack. There is still nothing for a clarification to clarify, because no supplier can ask one (I2); nothing a bid is non-compliant *with*, because no supplier can read the pack (I1) and no bid carries a root (below); and the one instrument that reaches the chain contradicts the pack's own deadline (C1).

**Spec requirements with no implementation, beyond the two you listed:**

1. **The read audience of the `private` policy** — "the owning organisation and the invited suppliers". Database yes, application no. (I1)
2. **The clarification channel's input** — the spec's `clarifications.asked_by_org`, `question`, `asked_at` describe a bidder asking. Nothing lets one. (I2)
3. **"Binding a bid to what it answered"** — the spec says "The bid carries the `manifest_root` it was priced against" and makes the three-state comparison the section's whole point. `describeBinding` implements the comparison; nothing captures, stores or displays a presented root (grep: no `manifestRoot` consumer on the bid side anywhere in `apps/`, `packages/` or `contracts/`). The question the spec says "becomes a string comparison" cannot be asked, because there is no string. Defensibly sub-project 2's work — but the spec puts it in this section, and the plan assigned Task 9 the function without assigning anyone the field.
4. **The bidder's receipt** — "submission time, manifest root, bid commitment. Something they hold." Nothing. Reasonably sub-project 2.

**Correctly satisfied where I expected a gap:** the storage interface (the spec asks for the interface, names local disk as the development implementation and says "nothing in the design depends on the choice" — Task 1 delivers exactly that); stable external identifiers; not foreclosing the seam events.

---

## E. The migration set as a unit

Read together, `0021`–`0026` are the strongest part of the branch, and I checked the things that cannot be checked from a diff.

- **Naming:** consistent. Tables `pack_*` except `addenda` and `clarifications`, both named as the spec names them, with the `apps/agent` collision addressed by the module name rather than the table name. Policies read `<table>_<audience>_<verb>`; constraints read `<table>_<claim>`. One pattern inconsistency the ledger already caught: `addenda_request` is redundant with the leading column of `addenda_number_once`, matching what `0021` did, so one of the two habits is wrong and it is worth settling once.
- **Grants:** verified live — none of the six tables carries a table-wide SELECT, UPDATE or DELETE for `sealedrfq_app`; every privilege is column-level; `asked_by_org` was never granted and `issued_by` is revoked. `0025`'s `acknowledged_at` and `at` are readable and not insertable, which is the right asymmetry for timestamps that are evidence.
- **Contradicting policies:** none found. The closest is by design and reasoned: `pack_downloads_log_write` admits an insert for a published invite-only tender while `pack_is_public` refuses the read, which is a divergence the download route handles by ordering and whose reversal the fix-round mutation proved leaks a state oracle. The right thing happened here.
- **Definer functions:** all three new ones pinned to `search_path=pg_catalog, pg_temp`, schema-qualified, and covered by `searchPathPinning.test.ts`, which asserts over the catalog rather than a name list. `app.refuse_disclosed_clarification_delete` is `SECURITY INVOKER`, pinned, and reads only `OLD`, so it is not the `0019` class.
- **A table reachable by a path its comments deny:** one, and it is small — `0026`'s "admits no document that was never published" (M1). Everything else I tried to falsify held, including the claim that the public terms add no row to any existing listing (every accessor names a `request_id`) and the claim that `requests` is untouched for authenticated readers.
- **`schema_migrations` versus the files:** 26 rows, `0001`–`0026`, identical on both databases, and the policy and column-privilege fingerprints match across them, so no mutation residue survived any of the many DDL mutations run this session. The one structural weakness is the ledger's: filename-only, no checksum, so the four comment-only edits are undetectable by the tool and were verified by hand instead.

---

## F. What a real user would hit, that nothing tests

Five, in the order I would expect them to happen.

1. **A supplier is invited, opens the tender, and there is no pack anywhere.** (I1) Nothing tests it because no test has a supplier reading a pack through a surface.
2. **The buyer types the closing date twice and the two disagree.** (C1) Nothing tests the relationship because no test holds both values.
3. **The buyer re-uploads `spec.pdf` to fix a typo and forgets "Replaces".** (M4) Two live `spec.pdf`s in the published root; no refusal, no warning, no test.
4. **The buyer's first act after publishing is to notice the deadline is wrong.** If it is too early, an addendum fixes it — in the database, not on chain (C1). If it is too late, nothing fixes it: no earlier move, no unpublish, no delete (M5). The product's advice at that moment, from `issueAddendum` itself, is to cancel and reissue, which it cannot do (M6).
5. **A link preview, a security scanner or a bored visitor touches a download URL.** Every touch is a permanent addressee nobody can remove, and at volume the buyer's notification list stops being usable (I3). The three crawl controls cover the compliant case well; nothing covers the rest, and the ruling that accepted phantom rows priced them as noise.

Honourable mention, because it is the only one of these that *is* handled and I expected it not to be: a buyer uploading a 3 MB drawing gets an actionable sentence, not Next's "Body exceeded 1 MB limit" — both `PackControls` and `AddendumControls` check `file.size` client-side before the POST, so the framework error is unreachable through the UI.

---

## Declined to judge

- **Pre-existing lint and `tsc` errors** in `apps/agent`, `packages/db/test/counterparty.test.ts`, `packages/shared/test/invoice.test.ts` and the 20 rule violations in `apps/web` — all predate the branch; only the *gate's* blindness is this branch's business (M7).
- **The 1 MB server-action upload ceiling as an architecture question** (chunked/resumable upload) — the spec defers it to sub-project 2 by name. Its interaction with the public read path is I3 and is judged.
- **Whether an openly advertised tender should be search-discoverable** — `0026` and `robots.ts` both defer it explicitly as a product decision; the conservative default is the right placeholder.
- **The anonymity-by-elimination channel between `downloadersFor` and the register** — documented at length in `packAccess.ts`, correctly unfixable from either side, and the ruling to document rather than solve is right.
- **The 24-hour UTC day in `earliestLawfulDeadline`** — inert while only `private` ships, comment now honest about the direction of the error.
- **`chain_tenders` not persisting the committed root** — known, and the detection-now/persistence-later split is a sound call; the forensic gap is real and smaller than C1, which is the same boundary's bigger problem.
- **The keyless-clone path** — unverifiable without restarting the dev server, which I was forbidden to do and would not have done anyway. The structural fix in the route is present and reads correctly.
- **Everything in sub-projects 2–5** — opening, evaluation, award, qualification, settlement.

---

## Recommendations (process, not code)

1. **The ledger's one structural blind spot was its unit of analysis.** Orphan accessors were tracked as functions, which is why "no supplier can read a pack" never got an entry: it is not a function, it is an absent surface, and nothing in the plan's shape would have produced a row for it. For the next sub-project, keep a second list per task: *which actor can now do what they could not before*. Thirteen tasks would have produced thirteen rows naming only the buyer, and the gap would have been visible by Task 6.
2. **`migrate.sh` should hold a checksum.** The comment-only edits were harmless in fact and you proved it, but the proof cost you a careful hand audit of four files and the tooling cannot repeat it.
3. **The one-suite-at-a-time rule and the "a fingerprint must travel with its query" rule** are both worth promoting out of this ledger into the project's own agent instructions. Both were learned the expensive way here.

---

## Assessment

**Ready to merge?** **With fixes.**

**Reasoning.** The schema, the policies, the pure modules and the public read path are the best-argued work in this repository, and the test suites, the type check and both databases are in the state the ledger claims. But the branch makes a pack mandatory for publication while the one value the pack publishes to suppliers — the closing date — is contradicted by the value the contract enforces (C1), and that must not reach a funded tender. Beneath it, the subsystem has no counterparty: the audience the spec names cannot read a pack, ask a clarification or acknowledge a version, which is why thirteen clean task reviews can still add up to a buyer console rather than a document pack a bid answers.

Fix C1 and I4 before merging — one is money and immutable state, the other is a false privacy statement to strangers and is one line. I1, I2 and I3 are the work that turns this into the subsystem the spec describes; they are plan gaps rather than defects in what was built, and they belong in a short follow-up plan rather than in a fix round on this branch — but the branch should not be described as delivering the document pack until I1 and I2 are closed.
