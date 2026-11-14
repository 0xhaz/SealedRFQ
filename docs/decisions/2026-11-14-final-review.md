# Final whole-branch review — `supplier-participation` (12beb67..211aed2)

**Scope.** Four tasks, ten commits, migrations `0028`–`0032`, plus the `migrate.sh` runner change.
Reviewed as one body of work rather than task by task. Read in the order given: rubric, spec, plan,
the 32-entry ledger, then the diff used only to locate things — detail read from the working tree
and from both live databases.

**Verification performed.** Both suites run once each, one at a time, from inside the package:
`packages/db` **480 passed / 20 files**, `apps/web` **601 passed / 54 files** — both match the
claimed state. Both databases at 32 migrations with `schema_migrations` byte-matching the
directory listing (`diff` of `ls migrations` against each ledger: empty). `pg_dump --schema-only`
diff between `sealedrfq` and `sealedrfq_test`: identical except one privilege, see M5. All
read-only; no DDL, no DML, no `GET` to a download url, nothing touched on 3111.

---

## Strengths

Worth saying before the findings, because several of these are unusual and the rest of this
document is about where the body of work does not hold together.

- **The gate works, and I verified it as a stranger rather than reading the policies.** `SET ROLE
  sealedrfq_app` with no GUCs on the dev database: `pack_documents` 0 rows, `clarifications` 0 rows,
  and `app.public_tender` returns the five columns with the description. The access-model table's
  two gated rows are gated and its three public rows are public, at the layer that decides it.
- **0030 is the right fix for the right reason.** The permissive-OR premise error was real, the
  narrowing is the only form that could close it (a second permissive policy could not), the
  four-way matrix closes live (`invitations_buyer_write` is now `app.owns_request(...) AND source =
  'buyer'`), and 0030's own rejection of "defence in depth" in favour of "individually necessary" is
  the correct reading and the one that keeps each term mutation-provable.
- **The runner fix is the best change on the branch.** `{ cat "$m"; printf INSERT…; } | psql
  --single-transaction` closes two distinct failures for all 32 files instead of one file, and it
  replaced an edit to an applied migration rather than adding to it. The leading `\n` on the printf
  means a file ending in a line comment cannot swallow the ledger insert — checked, and 0032 does
  end in a comment block.
- **Every `SECURITY DEFINER` function in `app` is pinned.** 25 of 25 carry `search_path=pg_catalog,
  pg_temp`, including the re-created `app.public_tender`. The DROP+CREATE restored the ACL exactly:
  `proacl` on `public_tender` is character-identical in shape to `pack_is_public` and
  `owns_request`.
- **The download route's read → log → bytes ordering, and its single-404 refusal set with the
  cross-package coupling test.** The six-sentence set with a count assertion and producer-side pins
  is a genuinely hard thing to keep honest and it is kept honest.
- **The ledger records four of the controller's own errors with the mechanism, not the apology.**
  That is why this review could spend its budget on what no seat had looked at.

---

## A. Cross-task coherence

### C1 (Critical) — the notice tells a stranger to do something no code can do

`apps/web/app/tender/[request]/page.tsx:239-247`:

> **What you need.** An account, and an organisation to act for … **Sign in to the application and
> register this tender from there.**

There is no "from there". `registerInterest` has **no caller anywhere in `apps/web`** — the only
hits outside `packages/db` are a comment in the download route and four migration comments:

```
$ grep -rn registerInterest apps/
apps/web/app/tender/[request]/download/[document]/route.ts:32: * ... and `registerInterest` is what
```

`apps/web/app/app/[org]/` contains `agents audit directory inbox profile requests settings` and
nothing under any of them registers an organisation on a third party's tender. A supplier who signs
in cannot even *find* the tender: `visibleRequests` reads `requests` under
`requests_owner_or_invited`, which is false for them until the row this plan exists to let them
write exists.

So the branch's Goal line — "A supplier can read what a tender asks for without an account, **and
register their company to get the documents**" — is half delivered, and the half that is not
delivered is asserted as delivered on a world-readable page, in bold, as an instruction. The plan's
own Scope note assigns surfaces to Plan 3, so the *tasks* were executed as written; it is the plan
that contradicts its Goal, and it is this page that tells a user the Goal was met.

This is Critical rather than Important because it is the one statement in the branch that a real
stranger will act on, it is wrong, and it is wrong about the branch's own subject. Two cheap exits:
say the notice's registration is not yet open, or ship the button. What must not ship is the
instruction.

### I1 (Important) — the buyer's addendum UI still computes the notification scope from the download log, and the premise used to re-justify the 503 is false

Two findings that are one mechanism.

First, the factual error. `apps/web/app/tender/[request]/download/[document]/route.ts:259`:

> `downloadersFor` has no production caller and nothing in `apps/web` reads `pack_downloads` at all.

False. `apps/web/app/app/[org]/requests/[id]/pack/page.tsx:3,72` imports and calls it, and feeds the
result into the addendum control as two user-visible numbers (`:172,180`). This also makes the
user's deferred item 2 wrong on its second clause: *nothing links the download route* is true;
*`downloadersFor` has no production caller* is not.

Second, what that caller renders. `pack/AddendumControls.tsx:246-252`, printed beside the Issue
button at the moment a buyer changes a published requirement:

```
notifies === 0
  ? "nobody has taken these documents yet, so there is no direct notice owed."
  : `${notifies} addressees have taken these documents and are owed direct notice…`
```

`notifies` is `downloaders.length` — a count of `pack_downloads` rows. 0031 §4 and the route's own
docstring both declare that the log **stops being the notification scope** and that the scope is now
`request_invitations` ("the log stops being the notification scope (the design says so …) and becomes
evidence of *which file* a bidder took"). The only surface in the product that states the scope to
the buyer was not moved with it.

The consequence in the branch's actual state is the worst arrangement of it: nothing links the
download route, so `pack_downloads` gains no new rows, so `notifies` is 0 for every tender, so a
buyer issuing an addendum is told **"there is no direct notice owed"** while every registered
participant is owed exactly that. The design's phantom-row paragraph says addendum reachability
"dissolves rather than moves" because "every holder of documents is an organisation with a
`contact_email`" — and the number that would have expressed that is still counting the old set.

Part of the understatement pre-dates the branch (an invited supplier who never downloaded was
never in the log either). What is new is the contradiction: one task declares the scope moved and
another leaves the only statement of it behind, and a third writes a false premise into a comment
to justify narrowing a different claim. `oneShot` is the same story in miniature —
`tokenReturned === false` cannot occur for an org-attributed row, so the sentence about one-shot
fetches is now permanently unreachable copy.

### I2 (Important) — the buyer can delete a self-registration, which is the exclusion the spec exists to prevent

`0004_invitation_writes.sql:14`, untouched by this branch:

```sql
CREATE POLICY invitations_buyer_revoke ON request_invitations
  FOR DELETE USING (app.owns_request(request_id));
```

Verified live: that policy is still `app.owns_request(request_id)` with no `source` term, nothing
references `request_invitations` by foreign key, and there is no trigger on the table. So the
owning organisation may delete a `source = 'self'` row, and when it does:

- the supplier loses `app.invited_to_request`, and with it `pack_documents`,
  `clarifications`, `pack_versions`/`addenda` through the invited path and `requests` itself;
- the supplier's own already-asked clarifications become unreadable to them
  (`clarifications_owner_or_disclosed` requires `app.invited_to_request`);
- the supplier leaves the addendum notification scope;
- the `source = 'self'` provenance that 0029 added *so the record shows who turned up* is the thing
  that is destroyed, and `request_invitations` has no audit trail;
- the supplier is told nothing. `registerInterest` would then report `{ registered: true }` again,
  so a buyer can delete on a loop and the supplier sees a successful registration each time.

The spec settles this in one sentence, quoted in four places on this branch including twice in UI
copy: *"A buyer who could decline registrations on an open tender could exclude quietly, which is
the thing open tendering exists to prevent."* The product now says so to both parties —
`NewRequestForm.tsx` tells the buyer "registration is automatic — **you cannot decline it**", and the
notice tells the supplier it is "not reversible from this side" — while a live DELETE policy makes
it reversible from the other side, silently.

Reachability today is raw SQL only; no action calls a revoke. That puts it in the same class as the
mutable-notice hole, and it belongs in the **same grouped question** to the user, as a third member:
*may a buyer change or withdraw a published public record without an instrument?* The answer for
`description`, for `invite_only` and for a self-registration row has to be one answer.

This is the ruling gap I would most want back. 0030's whole subject was "0004's term is right about
whose tender and silent about what kind of row" — and the DELETE policy three lines below the INSERT
policy in that same file has exactly the same defect, for the same reason, and was not brought into
the four-way matrix.

### I3 (Important) — the publish page misdescribes what goes on chain, at the moment of the on-chain commit

`apps/web/app/app/[org]/requests/[id]/publish/page.tsx:212-215`, shown to the buyer beside the
`metadataURI` that is about to be written to the registry:

> **The pack's address goes on chain too.** `<uri>` — an absolute url … **It serves the documents,
> the addenda and the disclosed clarification register to anyone, with no account.**

After 0031 that url serves the notice, the published version history and the addenda. It serves no
document and no clarification to anyone without an account. This is the one screen where a buyer
decides to make a permanent public pointer to a page whose contents they are being told about
incorrectly, and it is the screen whose sibling panel correctly explains the invite-only case. Task
3 corrected four code comments (`proxy.ts`, `packDownload.ts`, `packs.ts`, `packClarifications.ts`)
and this UI sentence was not among them.

### I4 (Important) — `packAccess.ts` still holds the pre-0031 doctrine and contradicts the route that calls it

`packages/db/src/packAccess.ts`, three places, none corrected:

- `:21-26` — "**The download log is the notification scope.** When an addendum issues, it must reach
  everyone who took the documents — not everyone who was invited. Under an open tender those are
  different sets and the second does not contain the first … That is what the nullable `org_id` and
  the `anon_token` are for". Under registration the second set *does* contain the first, which is
  the design's own reasoning, and the route's docstring says so in as many words.
- `:28-29` — "`recordDownload` is the one write in this package with no acting user, because the
  public pack route serves somebody who may have no account."
- `:193-196` — "this is called by the public pack route, which serves a supplier who may have no
  account — **the spec is explicit that a regime forbidding a registration wall widens the audience
  to anyone**, and that identifying yourself is optional and buys direct notice of addenda."

The last one cites a superseded spec paragraph as live authority. Together they mean the module that
*owns* `downloadersFor` and `recordDownload` states the opposite doctrine to the route that calls
them, and I1 is what happens when someone builds against the module rather than the route. This is
the file Task 3's correction pass should have included and did not; its list named four files and
stopped.

### I5 (Important) — `HEAD` lost the (request, document) pairing, and the docstring still claims parity

Task 3 moved the pairing check out of the read and onto the log write. At base the route read
`publicPackDocumentBytes(requestId, documentId)`; now it reads `packDocumentBytes(userId, orgId,
documentId)` — the request segment is not consulted — and the pairing is enforced solely by
`pack_downloads_document_same_request FOREIGN KEY (pack_document_id, request_id)` on the
`recordDownload` insert (verified in the catalog).

`HEAD` deliberately does not log. So `HEAD` never evaluates the pairing:

- `GET /tender/<B>/download/<docA>` → 404, the shared `NOT_FOUND`.
- `HEAD /tender/<B>/download/<docA>` → **200**, with `content-length` and the real
  `content-disposition` filename of document A, for any participant of A, under any request segment
  at all.

The route's own docstring says the opposite — "a `HEAD` must give the same status and the same
`Content-Length` as the `GET` it precedes" — and the helper comment says "One header set for both
methods, so a `HEAD` cannot drift from the `GET` it describes". The ledger records that this single
ordering now carries four rules; `HEAD` carries three of them.

Disclosure impact is small: the caller is already entitled to the document and learns nothing about
tender B. The defect is the divergence and the false claim about it, on a route whose entire
docstring is an argument about making refusals indistinguishable. A client that pre-flights with
`HEAD` gets 200 then 404.

### I6 (Important) — `title` has no bound anywhere, while `description` got one in two layers

Verified across all three layers:

- `apps/web/app/app/[org]/requests/actions.ts:33-34` — `if (!title)` and nothing else.
- `packages/db/src/requests.ts` — `requireDescription` enforces 1–4000; there is no
  `requireTitle`.
- `requests` in both databases — `requests_description_states_something CHECK (length(btrim(…))
  BETWEEN 1 AND 4000)` and **no constraint on `title`**.
- `NewRequestForm.tsx:81` — `<input id="title" name="title" required>`, no `maxLength`; the
  textarea beside it has `maxLength={4000}`.

Task 1's ruling on `convertAction`'s `title.trim() || "Untitled tender"` is right and its reasoning
is the reason this matters: *"a public notice heading nobody chose"*. A 60,000-character heading is
also a public notice heading nobody chose, it reaches `<h1>`, the `<title>` tag and
`generateMetadata`, and it is as permanent as the description because there is no UPDATE path for
either. The two fields went onto the same public page in the same branch and only one of them came
with a bound. Deferred item 7 names the *layer* split; the live gap is the missing bound.

---

## B. The access model as one system

Walked `0028`–`0032` against the live catalog, then as a sessionless reader.

**What a stranger reaches, confirmed empirically.** With `SET ROLE sealedrfq_app` and no GUCs on the
dev database: the notice's five columns through `app.public_tender`; two `pack_versions` rows with
ordinal, root, deadline, rubric hash and published-at; one `addenda` row with number, summary and
issued-at; zero `pack_documents`; zero `clarifications`; zero `organizations`; zero `requests`
directly; zero `request_invitations`; zero `pack_downloads`; zero `pack_acknowledgements`. The line
the design draws is the line the database draws.

**The seam held.** `app.public_tender` is the only path into `requests` for a stranger, it is
`SECURITY DEFINER`, pinned, `public.*`-qualified, gated on `app.pack_is_public(r.id)` and names five
columns. 0026's two reasons for a function rather than a policy are both stronger at five columns
than four, and `description` is the first concrete instance of "a column a later migration adds" —
`sealedrfq_app` holds `requests` SELECT at relation level, so a permissive policy would have
published it the moment 0028 ran. 0028's refusal to add a no-op column grant is correct and I
verified the premise (`information_schema.table_privileges` shows relation-level SELECT/INSERT/
UPDATE/DELETE; `pg_attribute.attacl` on `description` is NULL).

**M1 (Minor) — one rule, two answers: `org_id`.** 0032 states the withholding of `org_id` as a
guarantee with a reason — "the buying organisation's identity is not part of the notice, and it is
the id that joins a tender to everything else that organisation does" — and `publicPack.ts:105`
repeats it. But the two surviving public policies admit whole rows of tables where `org_id` *is*
granted:

```
addenda       → id, issued_at, number, org_id, request_id, summary
pack_versions → addendum_id, deadline_at, id, manifest_root, ordinal, org_id, published_at,
                request_id, rubric_hash
```

and a sessionless `SELECT org_id FROM pack_versions WHERE request_id = …` returns
`d3c1f1c5-…b493f1`. `publicPack.test.ts:738-757` pins `org_id` as reachable on both, deliberately.
So the stranger-facing claim is enforced by one accessor's column list on one table and by nothing
at all on the two beside it. Live harm is small — a bare uuid that resolves to no name for a
sessionless reader — but it is cross-tender linkage of one buyer, which is precisely the harm 0026
and 0032 both name, and the remedy is the one 0026 already used on `addenda.issued_by`: a column
`REVOKE` with the argument written down, or a sentence in 0032 conceding that the guarantee is
`app.public_tender`'s and not the notice's.

**What a determined party can do that no single task's reviewer would have seen.** The one I found
is I2: registration is the gate, the gate is a row, and the row is deletable by the counterparty the
spec says must not be able to decline it. Everything else I probed held — the cross-tender pairing
is a genuinely composite FK whose validation bypasses RLS; `invitations_visibility` still hides the
participant list from a bidder; `clarifications.asked_by_org` and `addenda.issued_by` are still
unreachable; the four absent notice states are indistinguishable, and `registerInterest`'s three
refusals collapse to one sentence by design with the one exception (the buyer's own tender) that
must not share it.

---

## C. Where the rulings were wrong

Direct, as asked. Of the 32, these are the ones I would change.

**1. Task 3's "FIX the A finding as precision only" — wrong, on a false premise, and three seats
accepted it.** The ruling replaced the 503's justification with "an append-only record with no
reader yet … a claim that does not depend on a surface nobody has built", on the grounds that
`downloadersFor` has no production caller. It does: `pack/page.tsx:72`, feeding `notifies` and
`oneShot` into the addendum control. The claim that was removed — "a bid disputed later is argued
from it" — was overstated about *disputes* but closer to true about *readers* than the sentence that
replaced it. The ruling made the comment less accurate, not more, and the false premise then
concealed I1 from everyone: if the log has no reader, nothing can be stale about what its reader
says. The lesson is the one the ledger keeps re-learning in the other direction: *verify the
premise, including when the premise is that something is dead.* A one-line grep would have settled
it.

**2. Task 2's 0030 ruling — right fix, wrong half of 0004.** Narrowing `invitations_buyer_write` to
`source = 'buyer'` is correct and verified. But the ruling's framing — "0004's term is right about
WHOSE tender and silent about WHAT KIND OF ROW" — applies verbatim to `invitations_buyer_revoke`,
which sits three lines below it in the same migration, has the same bare `app.owns_request`
expression, and lets the buyer undo the thing 0029 exists to let a supplier do. The four-way matrix
is a matrix over INSERT. The table acquired a second writer in this plan and its DELETE rule was
never re-read. That is I2, and it is the one finding here that a per-task reviewer could not have
been expected to catch but the controller, mid-way through narrowing that exact file, could.

**3. Task 4's decision to keep closing the component-prop/attribute XSS route by grepping source —
wrong, and the ledger documents its own failure.** Three successive layers (sink list → usage
assertions → attribute-axis ban), each walked by the next reviewer, two of them reported as closed
when they were not, two fix rounds spent, and the route is still open for any prop name outside the
five attributes. The pre-flight ruling that turned `renderedNotice(...)` into a structural tripwire
was reasonable. Continuing to iterate on source-grep assertions after the first walk was not: each
layer bought a test that pins where in the file `tender.description` appears, which a legitimate
refactor must now update, and none of them can assert the property. The correct ruling was the one
deferred — make the dependency decision, or assert nothing, write the hazard down once next to the
interpolation, and stop. Two further notes: the gap is slightly **worse than deferred item 3 states**,
because `a.summary` and `tender.title` are the same buyer-authored world-readable free text on the
same page and the usage assertions key only on `tender.description`; and the attribute-axis ban is a
good test, and is good because the implementer checked the page before accepting it, which is the
behaviour the three rulings before it did not get.

**4. Task 1's "Untitled tender" ruling — right, incomplete.** See I6. The ruling's own argument
("a public notice heading nobody chose") covers the unbounded case and was applied only to the blank
case.

**5. Not wrong, and worth recording as correct against my own re-check.** The no-column-grant
rulings (0028, 0029) are right and I verified the privilege facts independently. The
BEGIN/COMMIT → runner replacement is right and is the strongest change on the branch. The
permissive-OR self-correction is right and the live policy matches. Holding Task 4's dispatch until
Task 3's review returned was right. `MERGE_BASE = 12beb67` is right. The grouping ruling (mutable
notice with `invite_only` as one question, because both want one instrument) is right, and I would
add the DELETE hole to that group rather than open a second question.

**6. On the deferred list: nothing is materially worse than judged except item 2** (the
`downloadersFor` clause is false, and I1 follows from it) **and item 3** (it extends to `a.summary`
and `title`). Item 5 (`robots.ts`) is correctly Minor but its framing understates one thing — see
M3: the stale *rule* is live, not just the stale docstring, and its harm is nil only because a
second control also points the wrong way. Items 1, 4, 6 and 7 are as judged; item 6's description of
the concurrency residual is exactly right.

---

## D. Is the spec satisfied?

**At the policy layer, yes, and exactly.** The access-model table is the test and I ran it as a
stranger rather than reading it: notice ✅, `pack_versions` ✅, `addenda` ✅, `pack_documents` and
bytes gated, clarification register gated, download log buyer-only. `requests.description` exists,
is `NOT NULL`, is bounded at the data layer, and is published by a deliberate act in its own
migration. A supplier may insert their own `request_invitations` row on an open published tender,
the row satisfies `app.invited_to_request` unchanged, and `0024`/`0025`/`0021`/`0023` therefore all
work for a self-registered supplier with nothing added — which is the spec's own claim about
registration needing no new table, and it is true.

**As a journey, no.** The spec's supplier-journey table has three stages this plan was to move:

| Stage | Spec said | After this branch |
|---|---|---|
| Find a tender | missing | still missing — no board, nothing in the product links `/tender/<id>`, and the page is `noindex, nofollow` behind a live `Disallow: /tender/` |
| Read the notice | partly built, no description | **built** |
| Register the company | missing, one policy blocks it | the policy no longer blocks it; **nothing calls it** |
| Download the pack | built, ungated | gated, and reachable by nobody through any UI |

So the spec's section on registration is satisfied on paper and not in practice — which is the exact
failure mode the question names, and which the spec itself diagnoses about its predecessor: *"the
accessors exist … and nothing calls them."* `registerInterest` joins `acknowledgePack`,
`acknowledgedOrdinal` and `askClarification` on that list. The branch did not reduce that list; it
added one entry to it and one surface that tells a stranger the entry is reachable.

Two things make the entry's absence worse than ordinary plan sequencing. The first is C1: the page
instructs the user. The second is that the two halves of the branch's premise now point at each
other — the documents left the public read set in Task 3 on the strength of registration replacing
it, and registration has no caller, so the net product change for a supplier is that documents which
were downloadable by anybody are downloadable by nobody.

**Verdict on D: the data layer satisfies the spec's access model; the branch does not give a
supplier an entry into a tender.**

---

## E. The migration set as a unit

Read `0028`–`0032` together and checked against both catalogs.

- **Naming and shape.** Consistent; policy names follow the `<table>_<actor>_<verb>` house style
  (`invitations_supplier_registers`), constraint names follow `<table>_<predicate>`
  (`requests_description_states_something`, `request_invitations_source_known`). Each file opens
  with what it does and why, each states its grant decision explicitly rather than by omission.
- **Grant discipline.** 0028 and 0029 each refuse a column grant with the same verified argument
  (relation-level grants from 0002 already cover a new column; a no-op grant would misrepresent the
  table as column-granted and would survive a future table-wide revoke). 0030 and 0031 grant
  nothing. 0032 re-states `GRANT EXECUTE` because `DROP FUNCTION` takes privileges with it — I
  confirmed the resulting `proacl` matches its siblings, including the `=X` default to `PUBLIC`
  which 0026 also had, so nothing widened.
- **No policy contradicts another.** The seventeen policies across the six tables in play were read
  as a set. Both `request_invitations` INSERT policies are permissive and now disjoint on `source`.
  No `AS RESTRICTIVE` policy anywhere. The one contradiction in the set is not between two policies
  but between a policy and a comment (M1), and the one gap is a policy nobody re-read (I2).
- **No definer function unpinned.** 25/25.
- **`schema_migrations` consistent with the files.** Exact match on both databases.
- **Append-only at statement level — holds at HEAD, and the history records the exception.** Of
  `0021`–`0032`, only `0028` was touched more than once in range. Stripping comments and blank lines
  and hashing: `e9c3f5c` → `89477d31…`, `d68292d` → `659a1414…`, `94a6e03` → `89477d31…`. So the
  statements were edited by the BEGIN/COMMIT ruling and restored byte-identically by the revert; HEAD
  satisfies the invariant and the middle commit does not. Worth one line in the merge record, since
  anyone who checks out `d68292d` applies a different 0028 than the ledger recorded.

**Does the quote-verbatim correction mechanism work?** Partly, and the honest answer has two halves.

*For a grep, yes.* Each false sentence appears in both the file that wrote it and the file that
corrects it, and because the filenames sort numerically the correction always prints second:

```
"changes the set of rows the …"                 → 0029, 0030
"is the one term on this page that must never…" → 0026, 0031
"Four separate permissive policies …"           → 0026, 0031
"HEAD handler that answers headers and logs…"   → 0031, 0032
```

*For a reader, no.* Someone who opens `0029` or `0031` and reads it top to bottom never learns it
was corrected. Nothing at the top of a corrected file says so, and the chain is now three hops deep
in the directory with four forward edges and no back edges. 0029's own "WHY NOT FIX IT HERE"
paragraph points forward only generically rather than naming 0030, which the ledger already parked
as a Minor and which is the half that would have made the mechanism work for a reader too.

The cheap completion is a comment-only edit the project has precedent for (0021, 0023, 0025, 0026
and 0028 all took one, each verified outside a dollar-quoted body): one line at the top of 0026,
0029 and 0031 — `-- SUPERSEDED IN PART BY 00xx; see that file before relying on anything here.` It
changes no statement, so the invariant the append-only rule protects is untouched, and it is the
difference between a mechanism that works for whoever thinks to grep and one that works for whoever
opens the file.

**M5 (Minor) — the two databases are not identical in privileges.** `pg_dump --schema-only` with
ACLs differs in exactly one substantive line: `REVOKE USAGE ON SCHEMA public FROM PUBLIC` exists on
`sealedrfq` and not on `sealedrfq_test`, where `public` is still owned by `pg_database_owner`. No
migration performs that revoke — it is an artifact of `migrate.sh --reset` having dropped and
recreated the schema on the dev database. Effect today is nil (table-level privileges still gate
everything), but it means the suites run against a schema whose own ACL is *more* permissive than
dev's, and "applied to both databases and the schemas match" — asserted five times in the ledger — is
true of the schema and not of the schema's privileges, which is the layer this whole access model
rests on. One line in a migration would make it a fact rather than an artifact.

---

## F. What a real person hits that nothing tests

Five, in the order I would fix them.

1. **A supplier reads the notice and tries to register.** C1. The page tells them to sign in and
   register; there is nothing to click, and the tender is invisible in their workspace. Nothing
   tests that the instruction corresponds to a reachable action, and no test could — the thing it
   names does not exist.

2. **A signed-in supplier who is not a participant follows a pack link.** The route's redirect-rather-
   than-404 argument is written for the caller with *no session* — "sends a supplier looking for a
   broken link instead of a registration button". The signed-in non-participant, who is the likelier
   visitor (a colleague forwarded the url; they signed in first), falls through to
   `packDocumentBytes`, gets the bare shared 404 — *"There is no such document on that tender, or it
   is not yours to read."* — and is told nothing about registering. The route's own reasoning applies
   to them and its behaviour does not. No test invokes the handler at all (no route harness), so
   neither branch is exercised end to end.

3. **A buyer proofreads the notice they just wrote.** They cannot. `description` is rendered in
   exactly one place in the application — the public page — and nowhere in the workspace: not the
   inbox, not the request page, not the publish page, which is the last gate before an irreversible
   on-chain commit. There is no UPDATE path by design. So a 4,000-character permanent public notice
   is write-only from its author's side, and the only way to read it back is to retype the public url
   by hand from a mono-spaced string on the publish page. Compounding it: `maxLength={4000}` makes a
   browser **silently truncate** a longer paste, with no counter and no warning, so a buyer who
   pastes a 6,000-character scope publishes the first two thirds of it and is never told.

4. **A buyer issues an addendum.** I1. They are told "nobody has taken these documents yet, so there
   is no direct notice owed" while registered participants exist who are owed it. Tested only
   against the old model.

5. **A buyer types a very long or very strange title.** I6. No bound at any layer; it lands in `<h1>`,
   `<title>` and the metadata description, permanently. And the branch's XSS work pins
   `tender.description` by name while `tender.title` and `a.summary` — same provenance, same page,
   same absence of a sanitiser — are covered only by the attribute-axis ban.

Honourable mention, not in the five: nothing prevents a request with `status = 'draft'` from having a
published pack, in which case the public notice renders "This tender is draft. The notice stays
published, because it is the record of what bidders were asked to price." `publishPack` checks the
deadline, the rubric and the uuid, and not the status.

---

## Declined to judge

- The on-chain half of the spec (qualifier v2, org-scoped nullifier, `reassign`, commit-freeze,
  redeploy) — Plan 2, explicitly out of this plan's scope.
- The board, the gated pack page, acknowledgement and clarification input surfaces, the bid form —
  Plan 3. Named in D only where this branch's own copy claims one of them exists.
- The addendum `summary` guardrail (spec decision 9) — the plan defers it by name pending spec open
  question 3.
- Streaming and metering the download route; rate limiting it — spec "Out of scope" and
  `packAccess.ts`'s own note.
- Whether an openly advertised tender *should* be search-discoverable — 0026 defers it by name; M3
  reports only that the branch left two controls pointing the wrong way without taking the decision.
- The thirteen tasks of the previous plan (base `12beb67`) — already reviewed and fixed; the merge
  base ruling is correct and I did not re-derive it.
- `biome`/lint measurement — settled with evidence in Task 1 by a reviewer who reproduced the
  artifact; no reason to re-run it.
- The EU free-access legal question — unresolved in the research and out of a code review's reach.

---

## Assessment

**Ready to merge? Merge after fixes.**

Must fix before merge — all three are false statements shipped to a user, all three are small:

1. **C1** — the notice's "register this tender from there". Either ship the action or say it is not
   yet open.
2. **I1** — `notifies`/`oneShot`, and the false `downloadersFor` premise in the route comment. The
   number must come from the participant list or the sentence must stop claiming to be the scope.
3. **I3** — the publish page's "serves the documents … to anyone, with no account".

Should fix before merge, each a few lines: **I4** (`packAccess.ts`'s three stale paragraphs — they
are what I1 was built on), **I5** (either enforce the pairing in `HEAD` or correct the parity claim),
**I6** (a bound on `title`).

For the user's decision, grouped as one question: the mutable `description`, the `invite_only`
retraction gap, **and `invitations_buyer_revoke`** (I2) are three faces of *may a buyer change or
withdraw a published public record without an instrument?* Three answers given separately will not
agree.

Defer with the rest: M1–M5, and the dependency decision behind deferred item 3.

**Reasoning.** The database half of this branch is the strongest work in the repository — the gate is
exactly where the spec draws it, I confirmed it as a stranger rather than by reading policies, the
migration set is coherent as a unit, and the runner fix is a net improvement to every migration that
has ever run. The application half has not caught up with it: four surfaces still describe the
pre-0031 world, one of them is a world-readable instruction to do something impossible, one of them
tells a buyer they owe no notice when they do, and the branch's own headline deliverable —
registration — has no caller. None of that is hard to fix, and none of it should merge as it stands.
