# Closing the document-citation gap

The workplan asked for *"one RFI analysis and a draft RFQ with citations back to source documents."*
The copilot shipped with a corpus of RFI response rows only, for the two reasons
`docs/copilot-report.md` recorded: there was no way to list a request's attachments, and there was no
text extractor. Both are now in place, and a citation can resolve to an uploaded file.

The short version of what changed, and the part that needs a human decision: **document text is now
sent to `api.anthropic.com`.** See [What leaves the machine](#what-leaves-the-machine-has-changed).

## What was added

| Path | What it is |
| --- | --- |
| `packages/db/src/documents.ts` | `documentsForRequest(userId, orgId, requestId)` |
| `packages/db/test/documents.test.ts` | 8 tests on that accessor, including the tenant-isolation negative |
| `apps/web/lib/v2/documentText.ts` | The extractor, and the readable/unreadable decision |
| `apps/web/test/documentText.test.ts` | 16 tests, offline, against real files |
| `apps/web/test/fixtures/*.pdf` | Three checked-in files: a text PDF, a scan, a PNG called `.pdf` |
| `apps/web/app/app/[org]/requests/[id]/analysis/page.tsx` | Documents in the corpus; the new disclosure; what was read |
| `apps/agent/src/modules/copilot/copilot.citations.ts` | `namesASource` — the identity gate documents made necessary |
| `apps/agent/src/modules/copilot/copilot.analysis.ts` | That gate applied to findings, requirements, scope and open questions |
| `apps/agent/src/modules/copilot/copilot.service.ts` | Prompt: sources may be documents; names in them are not to be used |
| `apps/web/package.json`, `pnpm-lock.yaml` | `unpdf` 1.9.1, pinned exact |

Nothing in `apps/agent` changed shape. The controller already validated `kind: "document"`, and
`AnalysisSource`/`CopilotSource` already carried `kind` throughout, so the agent needed no new field
— only the prompt and the gate.

## Which formats extract reliably, and which do not

**These work.**

| Format | How, and how well |
| --- | --- |
| PDF with a text layer | pdf.js via `unpdf`. Clean on the fixture written by a real printer driver: the extracted text matches the source lines exactly enough to quote from. |
| Plain UTF-8 text | `TextDecoder("utf-8", { fatal: true })`. A BOM is stripped and nothing else is — em dashes and curly quotes are left as written, because the citation matcher folds typesetting itself and pre-folding here would make a quote match something the document does not say. |

**These do not, and are reported rather than attempted.** Each is detected from the bytes, never from
the file name:

| What it is | What the buyer is told |
| --- | --- |
| A scan, or any PDF with no text layer | "it has no text layer… A scan or a photograph saved as a PDF reads this way, and there is no OCR here." |
| `.docx`, `.xlsx`, `.odt` (a zip container) | named as a zip container, with a pointer to re-upload as PDF |
| Pre-2007 `.doc`/`.xls`/`.ppt` (OLE) | named as a pre-2007 Office file |
| PNG, JPEG, GIF, TIFF, ISO media | named as the image it is |
| RTF, gzip, 7-Zip, RAR | named |
| A truncated, damaged or encrypted PDF | "it starts like a PDF but could not be parsed as one." |
| Text that is not valid UTF-8 | "its bytes are not valid UTF-8 text, whatever else they are." |
| A PDF whose fonts carry no `ToUnicode` map | "the characters recovered from it are not legible text…" |
| Anything else binary (a NUL in the first 8 KiB) | "a binary file of a kind nothing here recognises" |

**`.docx` is the biggest real gap.** Suppliers send Word files. Reading one means unzipping
`word/document.xml` and stripping tags — well understood, but either a second dependency
(`mammoth` pulls several, including a native canvas in `pdf-parse`'s case) or a hand-rolled zip
reader, which is the "clever" option this was told to avoid. It is refused with a sentence that tells
the buyer what to do instead. If `.docx` support is wanted, that is the next commit and it belongs
behind the same `judge()` checks.

**Not UTF-8 is strict on purpose.** A cp1252 file with one curly apostrophe is refused rather than
decoded loosely. A loose decode produces text-shaped noise that the model can quote and nobody can
check, which is the failure mode this change is supposed to prevent; a refusal is a named file the
buyer can see was left out. It will cost a few legitimate `.txt` and `.csv` files.

### Why `unpdf` 1.9.1

- **Zero runtime dependencies**, 2.1 MB unpacked, MIT. `pdf-parse` 2.x — the other obvious choice —
  pulls `pdfjs-dist` *and* `@napi-rs/canvas`, 21 MB with a native binary.
- **`engines: node >=22`**, which is exactly this workspace's engine and `.nvmrc`. The 2.x line
  requires node >=24 and was rejected for that reason alone; it is otherwise identical in behaviour
  on all five probe cases.
- It exists to make pdf.js work in Node without worker configuration, which is the whole of the
  problem being solved.
- **Pinned exact** (`"unpdf": "1.9.1"`, not `^1.9.1`).

The lockfile diff is 14 lines. `pnpm add` produced a 222-line diff by re-resolving `zod` from 4.6.5
to 3.25.76 across `viem`, `wagmi` and `@xmtp/browser-sdk`; that churn was discarded and the
dependency added by editing `apps/web/package.json` and running `pnpm install`, which touched
nothing else. Worth knowing for the next person who runs `pnpm add` here.

Three pdf.js options are set, for reasons that are not about correctness:

- `verbosity: 0` — pdf.js writes warnings to the console, and a warning can name what it was
  reading. Confirmed: the probe printed `Warning: Indexing all PDF objects` for every damaged file
  until this was set, and prints nothing now.
- `useSystemFonts: false`, `disableFontFace: true` — a supplier's file is parsed without reaching
  outside itself.
- `isEvalSupported: false` is **not** set: the pdf.js inside `unpdf` 1.9.1 no longer has the option,
  because it no longer compiles font programs through `Function`. It was tried and `tsc` rejected it.

## What happens to an unreadable document

It does not become a source. That is the whole design, and it is worth saying why it is not merely
tidy: a source with empty or garbled text still gets an alias, still goes to the model, and the
citation resolver would still accept a citation against it — `quote-not-found` only fires if the
quote is *absent* from the text, and the empty-string case is the one where "the model read this"
cannot be checked at all. A citation pointing at a document whose text was never recovered is exactly
the failure the copilot's existing tests were written to prevent, so the document is kept out of the
corpus entirely rather than filtered later.

What the buyer sees instead: the document named, with the reason, in a **What was read** panel below
the analysis, next to the list of sources that *were* sent and the alias each got. The page never
reads cleaner than the run was. The documents most likely to be dropped are scans, which are also the
documents most likely to be a signed quotation, so a buyer who could not see the drop would read a
partial analysis as a complete one.

No refusal reason quotes any content. A pdf.js error is caught and discarded rather than forwarded —
a parser message can carry the bytes it choked on — and the tests assert that a confidential number
in a malformed file does not appear in the sentence the page prints.

Thresholds, all in `documentText.ts` with their reasoning:

- 20 MB of bytes, 200 pages: bounds on work, since pdf.js on a hostile file is unbounded.
- 400 000 characters out: the agent's own per-source limit. Over it the document is left out **whole**
  and named, rather than truncated — half a document presented as a document is the lie the service
  already refuses a truncated corpus for, and rather than a 400 that kills the entire run.
- 40 characters minimum: `MIN_QUOTE_LENGTH` is 16, so anything shorter cannot support one citation
  with context around it.
- 5% illegible characters (control, `U+FFFD`, private-use area): one stray glyph is a typesetting
  accident, one in twenty is a broken encoding. Erring towards refusal is the safe direction here.

## What leaves the machine has changed

**Document text is now sent to `api.anthropic.com` in full.** This is a genuine expansion of the
disclosure the copilot previously made, and the user should decide about it deliberately.

The shape is unchanged — one TLS request, aliased sources, no filenames, no document ids, no
organisation names, nothing logged, nothing written to disk, nothing in error messages, and only on
an explicit button press. The tests that proved that for responses cover documents too, and a new one
asserts that an extracted document's `text` carries neither its id nor its filename.

What is different is the *content*, and it matters more than it sounds:

- An RFI answer was written by a supplier to be read by this buyer. **An attached document was not
  necessarily written to be read by anyone.** A supplier's quotation routinely carries named
  individuals, direct phone numbers, sub-contractors, other clients' references and prices from
  third parties, none of which anybody vetted for this purpose.
- Extraction is whole-file. There is no redaction and there cannot usefully be one: anything that
  altered the text would break the citations that are the point of this feature.

The page now says this above the button, in a warning panel rather than in body prose:

> Attached documents are included. A supplier's own file may hold names, contact details,
> sub-contractors and prices nobody vetted for this purpose, and all of its text is sent. Nothing
> here can read a name out of a letterhead and strip it. If a document should not leave this machine,
> detach it before running this.

Decryption and extraction happen only on the run, not on page load. A page view is one indexed query
that lists filenames; it opens nothing. That was a deliberate choice over extracting on load to draw
a richer pre-run table: looking at the page should not cost what using it costs, and the disclosure
that matters precedes the click either way.

### The hole documents open in the no-scoring boundary, and what was done about it

G8 holds: no score, no rank, no award, nowhere in the schema to put one, the forbidden-key scan
intact in both processes, `approveDraftCriteria` still called by nothing. None of the three layers
was weakened.

But gate 3 — the alias vocabulary gate — rested on a fact that documents make false. The model was
never told who wrote which response, so it could not prefer a name it did not have, and the strongest
claim it could make about one respondent was "S2", which gets dropped. **A letterhead hands the name
over anyway.** "The strongest terms came from Nordkap" is a recommendation that no forbidden-key scan
and no `\bS\d+\b` regex sees.

So `namesASource` now checks the source labels — which never leave the agent — against the prose the
model sends back. Matching is on whole words of the normalised text, on the full label and on its stem
with a trailing legal form removed (`Nordkap Components AS` also guards `Nordkap Components`). The
stem is only taken when two words are left, because a supplier called `Cable AS` would otherwise leave
`cable` as a needle and make "cable lead times run from stock to twelve weeks" an unsayable finding —
and a finding dropped for a false positive is a finding the buyer does not get.

While there, the same check and the alias check beside it were extended from findings to
**requirements, the draft scope and the open questions**. A gate that covered findings alone just
moved the sentence, and a requirement written around one respondent's answer is worse than a finding
about one: it is a requirement only that respondent can meet, and approving the draft publishes it.
The scope is blanked rather than dropped, since the schema has exactly one and the page already
prints "none proposed"; everything else is dropped with a removal record. The removal records name
the topic and never the name that caused the drop.

**The residual hole, which is not closed.** The labels are the responding organisations' names (from
`responsesFor`) and the filenames. A supplier who attached a document but wrote **no** response body
has their name nowhere in the labels — only inside the document text — and `namesASource` cannot see
it there. Joining `organizations` onto `documentsForRequest` to get the uploader's name was tried and
rejected: the `organizations` policies are `member_orgs()` or `discoverable`, so an inner join would
have **silently dropped the document row** for any non-discoverable supplier, which is worse than a
missing name. (`responsesFor` has that same latent bug today, on its own join.) Closing this properly
needs a left join and a second identity carried on `CopilotSource`, both of which cross into files
another task owns. It is the first thing to fix after this.

**What cannot be fixed.** The prompt now tells the model that a document may print a company's name
and that repeating it discards the statement whole. Prose is still not policeable: "the two
stockholders had the best terms" names nobody and no check can separate it from a legitimate market
finding. That was already true and is unchanged.

## How tenant isolation on the new accessor is proven

The accessor runs inside `withTenant`, so the transaction-local `app.current_user_id` /
`app.current_org_id` are set and the `documents_owner_or_buyer` policy decides —
`org_id = app.active_org() OR app.owns_request(request_id)`, the same policy `getDocument` is subject
to. Nothing is decrypted: a listing is a listing, and the bytes still come out one id at a time
through `getDocument`.

The one thing worth staring at is what the `WHERE` clause does *not* say. There is no `org_id = $2`.
Adding one would look like tightening and would break the feature: a supplier's attachment carries
that supplier's `org_id`, so filtering on the caller's organisation would hide from the buyer exactly
the files they asked for. RLS decides, and the function does not second-guess it in either direction.

The fixture adds a fourth organisation (`ORG_OUT` / `OUTSIDER`) that neither owns the request nor was
invited to it, and a second request of the buyer's. Eight tests:

1. the buyer who owns the request sees **both** bidders' attachments (`owns_request`);
2. the listing carries the `sha256` and the id that `getDocument` later returns;
3. an **invited rival** supplier sees its own attachment and not the other bidder's — the important
   one, because an invitation must not quietly become a view of everyone's files;
4. **a third organisation sees nothing at all** — the negative test asked for. `ORG_OUT` gets `[]`,
   the same answer it would get for a request that does not exist;
5. a caller with no session sees nothing;
6. every id handed out is readable by the same caller, proven by reading them all — the property that
   makes it safe to feed this into `getDocument`;
7. documents on another request, and documents attached to no request, are not listed;
8. a request id that cannot be a uuid is a question with an empty answer, not a cast error.

Tests 1 and 4 are the pair that matters: 1 proves the query returns rows under RLS at all, so 4's
empty list is isolation rather than a broken query.

## Test counts, before and after

The baseline moved under me. I measured against `1e0f2a3`; three other tasks committed during the
session (`7bb5683`, `8bbf675`, `03f158d`, `28d51ce`), two of which added test files. Both numbers are
given.

| Suite | At `1e0f2a3` (the stated baseline) | At `28d51ce`, before my change | After |
| --- | --- | --- | --- |
| `packages/db` | 262 / 12 files | 267 / 13 (+5, `searchPathPinning.test.ts`) | **275 / 13** (+8 mine) |
| `apps/agent` | 116 / 11 files | 128 / 12 (+12, `clarificationAnonymity.test.ts`) | **128 / 12**, of which `copilot.test.ts` 28 → **36** (+8 mine) |
| `apps/web` | 366 / 44 files | 366 / 44 | **382 / 45** (+16 mine) |
| `apps/web` `tsc --noEmit` | clean | clean | **clean** |
| root `pnpm test` | 8/8 | 8/8 | **8/8** |

Mid-session the root suite was 5/8 and `apps/agent` was `2 failed | 126 passed`, both from another
task's uncommitted rewrite of `apps/agent/test/clarificationAnonymity.test.ts` — it had flipped the
assertions to the fixed behaviour ahead of landing the service change. That file imports nothing from
`src/modules/copilot`, and the failures cleared once that task landed its fix. The final run below is
after it settled.

### Commands, with their real output

Baselines, at `1e0f2a3`, before any change:

```
$ cd packages/db && npx vitest run
 Test Files  12 passed (12)
      Tests  262 passed (262)

$ cd apps/agent && npx vitest run
 Test Files  11 passed (11)
      Tests  116 passed (116)

$ cd apps/web && npx vitest run
 Test Files  44 passed (44)
      Tests  366 passed (366)

$ cd apps/web && npx tsc --noEmit
tsc exit=0

$ pnpm test
 Tasks:    8 successful, 8 total
Cached:    8 cached, 8 total
```

After, at `e77a0b0`:

```
$ cd packages/db && npx vitest run
 Test Files  13 passed (13)
      Tests  275 passed (275)

$ cd packages/db && npx vitest run test/documents.test.ts
 ✓ test/documents.test.ts (18 tests) 1095ms

$ cd apps/agent && npx tsc --noEmit
(no output)

$ cd apps/agent && npx vitest run test/copilot.test.ts
 ✓ test/copilot.test.ts (36 tests) 23ms

$ cd apps/web && npx vitest run test/documentText.test.ts
 ✓ test/documentText.test.ts (16 tests) 521ms

$ cd apps/web && npx vitest run
 Test Files  45 passed (45)
      Tests  382 passed (382)

$ cd apps/web && npx tsc --noEmit
tsc exit=0

$ pnpm test
@sealedrfq/shared:test:       Tests   71 passed |  1 skipped (72)
@sealedrfq/concordium:test:   Tests  107 passed | 17 skipped (124)
@sealedrfq/agent:test:        Tests  128 passed (128)
@sealedrfq/web:test:          Tests  382 passed (382)
@sealedrfq/db:test:           Tests  275 passed (275)
 Tasks:    8 successful, 8 total
```

Formatting:

```
$ npx biome check packages/db/src/documents.ts packages/db/test/documents.test.ts \
      apps/agent/src/modules/copilot apps/agent/test/copilot.test.ts
Checked 9 files in 37ms. No fixes applied.

$ npx biome check apps/web
  × No files were processed in the specified paths.
```

**No biome pass is claimed for `apps/web`**, which biome processes zero files of.
`apps/web/test/fixtures/` stays inside the `**/test/fixtures/**` ignore, deliberately: the fixtures
are binary PDFs and a formatter that rewrote one would change its bytes.

One note on `biome check --write packages/db apps/agent`: it reformatted four files I had not
touched (`clarifications.service.ts`, `stats.service.ts`, `x402-buyer.ts`, `evaluator.test.ts`) —
pre-existing drift, reverted rather than committed. It also still reports the two pre-existing
`lint/style/useTemplate` errors in `evaluator.service.ts` that `docs/copilot-report.md` recorded.
Neither is mine.

No key appears in anything added. The fixtures' PDF metadata was rewritten in place to a fixed date
and a generic producer string, so they carry no local path, user name or OS build.

## What I am unsure about

**I did not see the page render.** Every `/app/*` route needs a Clerk session and this was a
non-interactive run, so I have not watched it paint. `tsc` is clean, every class name used
(`panel`, `head`, `hint`, `note`, `note warn`, `ledger`, `prose-p`, `muted mono-sm`) is one the file
already used in the same markup shape, and the new `WhatWasRead` panel reuses the `ledger` table
pattern from the pre-run list. That is as far as a compile gets you.

**`next build` was not run**, because a dev server is live on 3111 and a build would rewrite `.next`
underneath it. So I have not proven that Turbopack bundles `unpdf` cleanly in a production build.
It is pure ESM JavaScript with no native module and no WASM on the text-extraction path (the JBIG2
and OpenJPEG decoders, which do reference a filesystem `wasmUrl`, are only loaded for image
decoding, which this never does), and the dynamic `await import("unpdf")` keeps it off the static
graph. If it does trip, the fix is one line — `serverExternalPackages: ["unpdf"]` in
`next.config.ts`, which is outside the file boundary I was given.

**The illegible-share threshold is a judgement, not a measurement.** 5% separated the synthetic
private-use-area case from clean documents easily, but I have no corpus of genuinely broken
real-world PDFs to calibrate against. A document that trips it is named and left out, so the failure
is visible rather than silent, but a legitimate document with heavy symbol use could be refused.

**pdf.js is not bounded in time.** The byte and page limits bound the input, not the work. A PDF
crafted to make pdf.js loop would hold a request open. A timeout around the extraction would fix it
and belongs there; I did not add one rather than guess a number.

**Extraction is repeated on every run.** Nothing is cached, because nothing about an analysis is
persisted. A buyer who runs it twice decrypts and re-parses every attachment twice. That is the same
"no table for an analysis" gap `docs/copilot-report.md` already flagged, now slightly more expensive.

**The scanned-PDF fixture is synthetic.** It is a real one-page PDF written by a real printer driver
whose only content is a bitmap, which is structurally what a scan is, but it is not a photograph of
paper. The behaviour it proves — zero characters out of a perfectly valid PDF — is the behaviour that
matters, and it is the case I would most want tested against a real scanner's output before trusting
this in front of a buyer.

**I did not look at whether a document should carry a page or offset into its citation.** A citation
into a 40-page PDF resolves to an offset in the merged text, which the page does not show, so a buyer
following a document citation gets the quote and the filename and has to find it themselves.
`extractText` can return per-page text; using it would make a citation say "page 12", which is what a
procurement reviewer would actually want. Out of scope here, cheap later.
