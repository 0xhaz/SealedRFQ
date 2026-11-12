# The buyer copilot

Phase 1's last open item: *"Buyer copilot producing one RFI analysis and a draft RFQ with citations
back to source documents."* Built to a production bar, which here mostly means that the three things
that could go wrong — a model that ranks suppliers, a citation nobody can follow, and a confidential
document leaving the machine without the user knowing — are each stopped by code rather than by a
sentence in a prompt.

## What was built

| Path | What it is |
| --- | --- |
| `apps/agent/src/modules/copilot/copilot.boundary.ts` | The no-scoring gate: startup refusal, forbidden-key scan |
| `apps/agent/src/modules/copilot/copilot.citations.ts` | Source aliasing and citation resolution |
| `apps/agent/src/modules/copilot/copilot.analysis.ts` | The output schema, its strict parser, `approveDraftCriteria` |
| `apps/agent/src/modules/copilot/copilot.model.ts` | `CopilotModel` interface, the Claude client, the single model id |
| `apps/agent/src/modules/copilot/copilot.service.ts` | The prompt and the orchestration |
| `apps/agent/src/modules/copilot/copilot.controller.ts` | `POST /copilot/rfi-analysis`, token-guarded |
| `apps/agent/src/main.ts` | Four added lines registering the controller and the service |
| `apps/web/lib/v2/copilot.ts` | The web's own, independent display-time gate |
| `apps/web/app/app/[org]/requests/[id]/analysis/page.tsx` | The buyer's surface |
| `apps/agent/test/copilot.test.ts`, `apps/web/test/copilot.test.ts` | 47 tests, all offline |

## What leaves the machine, and when

Nothing leaves on a page load. The analysis runs only when the buyer submits the form on
`/app/<org>/requests/<id>/analysis`, which is a form and not a link specifically so that Next's
link prefetching cannot spend a model call nobody asked for.

On that submit, two hops happen.

**Web → agent**, over the existing `NEXT_PUBLIC_AGENT_URL` with the `AGENT_API_TOKEN` bearer. The
body carries the RFI id, its title, and for every response: its database id, the responding
organisation's name, and the full response text. In a single-host deployment this is loopback; in a
split deployment it is a network hop between two services the same operator runs.

**Agent → `api.anthropic.com/v1/messages`**, over TLS, one request. It carries:

- the static system prompt;
- the RFI's title;
- the **full text of every source**, verbatim.

It does **not** carry the document ids, the filenames, the responding organisations' names, the
buying organisation, the request id, or any user identifier. Sources are relabelled `S1`, `S2`, … in
the order given, and the alias→source mapping never leaves `copilot.service.ts`. The model therefore
reads what the suppliers wrote without learning who any of them are.

That is the disclosure the user needs: **supplier response text is sent to Anthropic in full.** It is
the thing being analysed, so there is no version of this feature that does not do it. What is
negotiable, and what I chose, is everything around it: no identities, no logging, no disk, one
request, and only on an explicit click. The page states all of this above the button, before the
buyer presses it, in those words.

The text is never logged — `CopilotService` logs the RFI id and a source count and nothing else. It
is never written to disk. It is kept out of error messages deliberately in three places: the fetch
failure path in `copilot.model.ts` discards the thrown error rather than forwarding it (a `fetch`
rejection can carry the request body in its cause chain on some runtimes), the non-2xx path reports
only the HTTP status and the API's own `error.type` rather than the response body (a 400 body can
quote the request back), and the JSON-parse failure reports "the model did not return JSON this
module can read" rather than `JSON.parse`'s message, which quotes the offending text. The same rule
is applied on the web side in `requestAnalysis`.

Nothing is stored. There is no table for an analysis and migrations were out of scope, so each run is
a fresh model call. The page says so rather than letting a buyer assume a refresh is free.

## How a fabricated citation is caught

A citation is `{ sourceId, quote }` — a reference to a source plus the words claimed to have been
read. It is checked twice, by two independent pieces of code, on two machines.

**First, in the agent** (`copilot.citations.ts`), against the corpus the model was actually given:

- the alias names no supplied source → `unknown-source`;
- the quote is under 16 normalised characters → `quote-too-short` (a four-word quote appears in half
  the corpus, so matching it proves nothing);
- the quote is not a substring of that source's normalised text → `quote-not-found`.

Matching normalises case, whitespace runs, the three dash shapes and curly quotes, and nothing else.
A model that re-wraps a line or straightens an apostrophe still resolves; a model that paraphrases
does not. That is the line being drawn: tolerant of typesetting, intolerant of invention.

**Second, in the web app** (`apps/web/lib/v2/copilot.ts`), against the sources *this request* read out
of Postgres, at render time. This is not decoration. The first check says the model did not invent a
quote; the second says the thing about to be rendered is backed by a row this user is entitled to,
verified by the process that is rendering it. The logic is duplicated rather than shared, because one
implementation used twice is one gate claiming to be two — and `apps/web` cannot import from
`apps/agent` anyway.

Two deliberate refusals in the resolver:

- **No cross-source rescue.** A citation whose alias is unknown is not then searched for by content.
  Finding the words in another source would make an invented reference resolve and hide the
  fabrication; finding them in the *wrong* source would hide an attribution error, and attribution is
  the entire content of a citation. Both are tested.
- **Nothing is repaired.** A statement that loses every citation is dropped, not shown unsourced. A
  statement that keeps one and loses another is shown with the loss printed next to it.

What the buyer sees: the surviving findings, and above them a count — "N citations could not be found
in the answers they named and were dropped. M statements lost every source and were removed:" with
each removal named. The removal record carries the finding's *topic* and the dropped quote's
*length*, never the quote. A fabricated quote is still a sentence a model wrote about somebody's
confidential bid, and the drop record is the one part of this that gets logged and rendered.
`expect(JSON.stringify(verified)).not.toContain("twenty year unconditional")` is the test for that.

Draft requirements are held to a stricter rule than findings: a requirement with no resolved citation
is dropped outright, because a requirement is a thing a supplier will be held to and approving one in
a draft is a single click.

The tests asked for are `apps/agent/test/copilot.test.ts` → "a fabricated citation does not survive
into an analysis" (4 cases) and `apps/web/test/copilot.test.ts` → "the display-time citation gate"
(8 cases), including one that feeds a fabricated citation through the real `requestAnalysis` path
with a stubbed agent and proves the web-side gate kills it even if the agent passed it.

## How the no-scoring boundary is enforced, and where

Gate G8 is "AI cannot award, release escrow or change criteria". `EvaluatorService` holds the same
line by refusing at *startup* if `LLM_PROVIDER` names anything other than its deterministic scorer,
rather than mislabelling an attestation later. The copilot has four gates, in order of how early they
fire.

**1. Configuration, at module load.** `copilot.boundary.ts` reads `COPILOT_ROLE` at import and throws
unless it is unset or `advisory`. `COPILOT_ROLE=evaluator` does not start the process. This exists
because the obvious way to misuse a module that already reads every response and already holds an API
key is to point it at the decision, and it would appear to work: the output would carry no hash,
nothing could recompute it, and a losing supplier would be told a model read their bid. The accepted
set can be widened by an author who has read the gate; it cannot be widened by a deployment.

**2. Shape.** The output schema has no field for a supplier, no number attached to one, and no
ordering of anything. Findings are about the market and carry `topic`/`statement`/`citations`; the
draft carries a title, scope, requirements, criteria and open questions. There is nowhere to put a
ranking. The parser is strict in both directions — a missing field is a refusal and so is an extra
one — and before the shape check it walks the parsed JSON for `FORBIDDEN_KEYS` (`score`, `rank`,
`winner`, `award`, `recommended`, `preferred`, `supplier`, `bidder`, `vendor`, …, key-normalised so
`total_bps`, `totalBps` and `TotalBPS` are one key). A hit **refuses the whole document** rather than
stripping the field, because a filtered analysis reads exactly like a clean one and the buyer would
have no way to know.

**3. Vocabulary.** The model is never told who wrote which response. It cannot prefer a name it does
not have, and the most it can express about one respondent in prose is "S2". A statement containing
an alias is dropped with the reason "it singled out one respondent instead of describing the market".
This is the gate I think is genuinely strong rather than merely present: the privacy measure and the
anti-ranking measure turn out to be the same measure.

**4. Display.** `apps/web/lib/v2/copilot.ts` runs the same forbidden-key scan again on whatever the
agent returned, and refuses to render any of it on a hit. A boundary enforced only in the process that
produces the output stops existing the moment that process is wrong, replaced, or pointed at the
wrong deployment. The page is where the visible failure would be, so the page gets the last check.

**Criteria specifically.** The workplan asks for a draft RFQ, and criteria are part of one, so the
copilot proposes them — expressed in the frozen `sealedrfq.rubric.v2` format and validated by
`parseRubric` itself, so a draft can never carry criteria that would be refused after a buyer approved
them. A proposal that fails that check is **discarded, not normalised**: repairing weights that do not
total 10000 would mean this module choosing the criteria, which is exactly what G8 forbids. The only
route from a proposal to something publishable is `approveDraftCriteria(criteria, { approvedBy, approvedAt })`,
which refuses a blank approver and which **nothing in this module calls**. A person carries the
proposal across that line.

Nothing in `apps/agent/src/modules/copilot/` imports the evaluator, the awarder, or anything that
scores.

## Model selection

From the `claude-api` skill: **`claude-opus-5-5`**, defined once, in
`copilot.model.ts` as `COPILOT_MODEL_ID`. Nothing else in the repository repeats it — the analysis
records the model that was *served* and the web app displays whatever it is told.

Three choices worth flagging:

- **No SDK.** The call is `fetch` against `/v1/messages` with `anthropic-version: 2026-10-21`. The
  skill prefers the official SDK, and it is right to; adding `@anthropic-ai/sdk` means editing
  `apps/agent/package.json` and the workspace lockfile, both outside my file boundary and both shared
  with two concurrently running tasks. One non-streaming request needs nothing the SDK provides. If
  this grows streaming, tool use or batching, the SDK is the right answer and `AnthropicCopilotModel`
  is the thing to replace. Flagged as a deliberate deviation, not an oversight.
- **`thinking` is omitted and `output_config: { effort: "high" }` is set.** On this model thinking is
  always on and any explicit configuration, including a budget, is a 400.
- **Refusal fallback is enabled** (`anthropic-beta: server-side-fallback-2026-07-01` with
  `fallbacks: "default"`), per the skill's default. A safety classifier declining a commercial
  document would otherwise stop the analysis. This is why `complete()` returns the *served* model and
  the analysis records that rather than `COPILOT_MODEL_ID`: when a fallback runs, the answer did not
  come from the model we asked for, and this repository has already made the mistake of anchoring a
  model name against work that model did not do.

**The model is optional.** `CopilotModel` is an interface, `analyseRfi(model, input)` takes it as an
argument, and all 47 tests run against a stub with no key and no network. A missing
`ANTHROPIC_API_KEY` makes `copilotModelFromEnv()` return null, `CopilotService.analyse` throw
"the buyer copilot is not configured on this deployment: ANTHROPIC_API_KEY is not set. It produces
nothing rather than something that looks like an analysis", and the page print that sentence. There is
no template, no canned text and no empty result that could render as "the market said nothing".

## Test counts, before and after

| Suite | Before | After |
| --- | --- | --- |
| `apps/agent` | 88 tests / 10 files | **116 tests / 11 files** (+28) |
| `apps/web` | 285 tests / 39 files | **304 tests / 40 files** (+19) |
| `apps/web` `tsc --noEmit` | clean | clean (for my files — see below) |
| root `pnpm test` | 7/8 (db contention) | **8/8** |
| `packages/db` | 262 (alone) | 262 |

The root suite was **not 8/8 at baseline**, and the failure was not mine: `@sealedrfq/db` failed 63
tests inside the turbo run and passed 262/262 when run alone — contention on the shared Postgres
with a concurrently running task. Mid-session it failed again on `@sealedrfq/web`, on
`components/v2/PublishToArc.tsx`, an untracked file belonging to another task that imported a
non-existent `explain` from `@/lib/txError`; I verified that was the only file in `apps/web` with a
type error and did not touch it. After both tasks settled, the final run is **8/8**.

### Commands, with their real output

Baselines, before any change:

```
$ cd apps/agent && npx vitest run
 Test Files  10 passed (10)
      Tests  88 passed (88)

$ cd apps/web && npx vitest run
 Test Files  39 passed (39)
      Tests  285 passed (285)
$ npx tsc --noEmit
tsc exit=0

$ pnpm test
@sealedrfq/db:test:  Test Files  11 failed | 1 passed (12)
@sealedrfq/db:test:       Tests  63 failed | 199 passed (262)
 Tasks:    7 successful, 8 total
Failed:    @sealedrfq/db#test

$ cd packages/db && npx vitest run       # the same suite, nothing else running
 Test Files  12 passed (12)
      Tests  262 passed (262)
```

After:

```
$ cd apps/agent && npx vitest run
 Test Files  11 passed (11)
      Tests  116 passed (116)

$ cd apps/agent && npx tsc --noEmit
(no output)

$ cd apps/agent && npx biome check --write src/modules/copilot test/copilot.test.ts src/main.ts
Checked 8 files in 117ms. No fixes applied.

$ cd apps/web && npx vitest run
 Test Files  40 passed (40)
      Tests  304 passed (304)

$ cd apps/web && npx tsc --noEmit        # run before the other task's file appeared
(no output)

$ cd apps/web && npx tsc --noEmit | sed 's/(.*//' | sort -u    # run after it appeared
components/v2/PublishToArc.tsx

$ pnpm test                              # final run, after both concurrent tasks settled
@sealedrfq/concordium:test:  Tests  107 passed | 17 skipped (124)
@sealedrfq/shared:test:      Tests   71 passed |  1 skipped (72)
@sealedrfq/agent:test:       Tests  116 passed (116)
@sealedrfq/db:test:          Tests  262 passed (262)
@sealedrfq/web:test:         Tests  330 passed (330)    # 304 mine + another task's
 Tasks:    8 successful, 8 total
```

`biome check apps/web` processes zero files, so **no biome pass is claimed for the web app.** For
`apps/agent`, `biome check --write` is clean on my files. Note that `biome check src` reports 5
pre-existing errors elsewhere in the agent, two of them `lint/style/useTemplate` in
`evaluator.service.ts` on the same wrapped-message idiom; I used `[...].join(" ")` instead so the
copilot adds none.

Also confirmed: no key appears in any file I added. The model client reads `ANTHROPIC_API_KEY` from
the environment and the fixtures are invented company names and invented quotes.

## What I am unsure about, and what is missing

**There is no accessor to list a request's documents, so the corpus is RFI responses only.**
`packages/db/src/documents.ts` has `putDocument` and `getDocument(userId, orgId, documentId)` and
nothing that enumerates the documents attached to a request. I was told to report such a gap rather
than add one, so: the copilot needs

```ts
export async function documentsForRequest(
  userId: string, orgId: string, requestId: string,
): Promise<{ id: string; filename: string; sha256: string }[]>
```

in `packages/db/src/documents.ts`. Everything downstream already supports it: `AnalysisSource` and
the citation types carry `kind: "document" | "response"` throughout, the page renders a document
citation differently, and the agent's request body accepts document sources today. Until it exists,
the headline — "citations back to source *documents*" — is only half delivered: citations resolve
back to RFI response records, which are real, checkable, tenant-scoped rows, but not to uploaded
files. Adding the accessor plus text extraction (the bytes are AES-256-GCM ciphertext and most will
be PDFs, which needs an extractor this repo does not have) is the remaining work.

**The page is not linked from anywhere.** The natural place is
`apps/web/app/app/[org]/requests/[id]/page.tsx` or `components/v2/RequestActions.tsx`, both owned by
other tasks this session. The route is `/app/<org>/requests/<id>/analysis` and needs one `<Link>`.

**I could not view the page.** Every `/app/*` route needs a Clerk session and this is a
non-interactive run, so I have not seen it render. `tsc` is clean and every class name used is one I
checked exists in `app/styles/ledger.css` with the markup shape its rule expects (`.kv` with `.k`,
`.stack-label` with a `<b>`, `.qa`/`.qa-a` for a statement and its citations, `.flags`/`.flag` for
drops, `.note.warn` without an inline margin because `.panel > .note.warn` supplies its own). I also
did not run `next build`, because a dev server is running on 3111 and a build would rewrite the
`.next` directory underneath it. So the page compiles and typechecks and I have not watched it paint.

**Prose is not policed, and cannot be.** The structural gates make a machine-readable ranking
impossible and the alias scheme makes naming a supplier impossible, but a sentence like "two of the
five respondents cannot meet a ten-day lead time" is a legitimate market finding and "the strongest
responses came from the two stockholders" is not, and no check I can write separates them reliably.
What stops the second from being useful to an unscrupulous buyer is that it names nobody. I think that
is sufficient; I am flagging it rather than claiming it is airtight.

**The alias-in-prose regex is case-sensitive**, matching the exact `S1` form the prompt hands out.
Lowercasing it would catch real standards — "class s1 fire rating" — and a finding dropped for a false
positive is a finding the buyer does not get. A model that writes "s3 quotes from stock" in lower case
therefore slips past gate 3, and lands in front of the buyer as visible nonsense rather than a hidden
recommendation. That is the right failure mode but it is a gap in the gate.

**The endpoint trusts its caller completely.** The agent holds no Postgres credentials and should not
start holding them, so the web app — which already has the session entitling the buyer to those
documents — reads them and passes the text in. That is the right division, and it means the entire
entitlement check lives in `requireOrg` plus `request.org_id !== orgId` on the page, with
`AGENT_API_TOKEN` as the only thing standing between a stranger and an analysis of arbitrary text they
supply. `TokenGuard` fails closed when the token is unset, so forgetting it disables the endpoint
rather than exposing it. Worth a second opinion all the same.

**I did not meter the endpoint with x402**, unlike `POST /rfqs/:id/evaluate`, which is the other
endpoint here that spends inference. The copilot's caller is the web app with a bearer token, not a
paying agent, so x402 would break it. If the copilot should be sellable, that is a design decision I
did not make.

**Each run is a fresh model call** because nothing is persisted. For a production bar this is the
weakest part of the design: a buyer who refreshes pays twice, and two runs over the same responses can
disagree. The fix is a table and a migration, both out of scope here. An `analyses` row keyed on
`(request_id, inputs_hash)` would make a re-run free and make the analysis quotable later, which is
what the rest of this system does with its memos.
