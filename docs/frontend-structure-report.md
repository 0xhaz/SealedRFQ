# Frontend structure: what changed in apps/web, and what I could not check

Four commits on `main`, from `5269752` (`a78ea78`, `7a7da60`, `5a63af0`, `6fb2c81`).
The visual identity is untouched: ledger paper, dot grid, `4px 4px 0` offset shadows,
monospace for data, Fraunces for display. No typeface, no layout concept and no
structural device changed. Two accent colours moved a few percent darker for contrast
and that is the whole of it.

A fifth commit, `0ba9436` ("Write the walkthrough for the first real publish on Arc
testnet", `docs/transaction-walkthrough.md`), landed at 16:07 during this session and is
not mine. It touches no file under `apps/web`. `docs/audit-surface-report.md` is still
untracked, as asked.

## 1. The stylesheet: 6,766 lines to 2,496

```
$ git show 5269752:apps/web/app/styles/ledger.css | wc -l
    6766
$ wc -l apps/web/app/styles/ledger.css
    2496 apps/web/app/styles/ledger.css
```

4,270 lines, 63% of the file. 1,053 selector parts became 393 after the automated
pass; 4,037 declarations became 1,432; 12 `@keyframes` became 3. Then two blocks the
pass had kept by coincidence went by hand (§4), leaving 365 rules and 178 distinct
classes.

### How a class was judged dead, and why I trust it

The decision is made by a postcss parse, never by matching text. The script is
`prune.mjs`, kept in the session scratchpad; everything below describes what it does.

**Building the live set.** Every file that can put a class on an element, read as a list
rather than by walking the filesystem:

- every git-tracked `.ts .tsx .js .jsx .mjs .cjs .json .html .svg` in the repository,
- plus every file of those kinds under `apps/web`, tracked or not.

414 files. Each is tokenised with `/[A-Za-z_][A-Za-z0-9_-]*/g`, which keeps a hyphenated
name whole: `btn-primary` yields one token, not `btn` and `primary`. A class is live if
any of those files mentions it anywhere — in JSX, in a string, in a comment. That is
deliberately generous. It is why `.lj-run-btn` survives on nothing but a comment in
`test/ui.test.ts`, which is the behaviour the brief asked for.

Two exclusions, both load-bearing:

- The repository root holds an **untracked `web/`** — the V1 Vite app this stylesheet was
  written against, outside the pnpm workspace (`pnpm-workspace.yaml` lists only
  `apps/* packages/* scripts/*`) and outside git (`git ls-files web | wc -l` → 0).
  Reading it marks the entire V1 vocabulary live: with `web/` in scope the pass removed
  28 names instead of 392. Every `.lj-*`, `.mcp2-*` and `.btn-orb` in this stylesheet is
  also in `web/src/styles.css`.
- Prose files. `docs/` is rendered into `/docs` through `marked`, which emits no class
  attributes, and `git grep -c 'class=' -- '*.md' '*.html'` finds exactly one match
  repo-wide (`docs/workplan.md:286`, a draft headline using `.accent`, which is live in
  JSX anyway). So a word like "primary", "toast" or "stat" in a sentence cannot style
  anything, and counting it only keeps rules nothing applies.

**Why no class is built from a fragment.** The live set is only safe if every class name
appears somewhere as a whole token. I checked the three ways that could fail:

```
$ grep -rnE 'className=\{`[^`]*[a-z]\$\{' app components
app/evidence/page.tsx:292:   <div className={`note${… ? "" : " warn"}`}>
components/v2/AppFrame.tsx:39:  <div className={`app-frame${open ? " nav-open" : ""}`}>
components/v2/AppFrame.tsx:73:  className={`nav-item${active ? " is-active" : ""}`}
$ grep -rnE 'setAttribute\(.class|\.className *=' app components
(no output)
```

All three interpolate a complete class behind a space, never a fragment. Every dynamic
value is a string literal — the `cls: "p-awarded"` maps in `components/v2/Standing.tsx`,
`lib/v2/trustTiers.ts`, `app/audit/[id]/page.tsx` and `app/app/[org]/agents/page.tsx`,
and the ternaries above. Nothing concatenates a prefix with a variable, and nothing sets
`className` imperatively.

**Deciding a rule.** Selectors are split on commas at paren depth zero, so
`body.printing-doc > *:not(.print-sheet)` and `.a:is(.b, .c)` stay intact. For each part,
only the classes at **paren depth zero** decide its fate: a class inside `:not()` narrows
a rule that still applies without it, so an unused name there must never delete the rule
around it. The file has 16 functional pseudo-classes and all of them are `:not(`. A part
dies when any of its gating classes is dead; the surviving parts are rejoined and the
rule is kept, so `.badge.p-reveal, .badge.p-award` loses one half and keeps the other.
A rule with no surviving part is removed, then `@media`/`@supports` shells emptied by
the pass go innermost-first, then `@keyframes` no surviving `animation` names, then any
section comment whose every node was removed — ownership recorded from the tree *before*
anything was deleted, so a header that still introduces a live rule is never touched.

**The check that makes this trustworthy.** A second script re-parses both the original
and the result and compares them as a map from (at-rule context, selector part) to the
exact declaration text:

```
original selector-part keys: 1053  pruned: 393
lost: 660  changed-body: 0  newly appeared: 0
lost WITHOUT a dead class (would be a bug): 20
  @keyframes ljfade || @kf from
  … (all 20 are keyframe steps of the 9 dropped @keyframes)
keyframes before: 12 after: 3 dropped: ljfade ljpulse ljorb ljdot ljspin ljwait ljstep ailine minipill-in
declarations: 4037 -> 1432
```

`changed-body: 0` is the important line: every surviving rule has byte-identical
declarations. `newly appeared: 0` means nothing was invented. The only losses without a
dead class are the keyframe steps inside the nine animations whose callers all went, and
no surviving `animation` declaration names any of them.

### Eleven unreferenced names kept on purpose

Each sits on a surface that renders today, where being wrong costs a page its styling and
no test says so:

`.p-bidding` `.p-reveal` `.p-cancelled` — the phase badges, beside four siblings
(`p-award` `p-awarded` `p-noaward` `p-none`) that do render, for phases the domain has.
`.badge-inline` — two lines of spacing on `.badge`.
`.warn-text` — one line of colour; `warn` renders in 20 files.
`.no-print` — inside the `@media print` block `test/ui.test.ts` guards.
`.qa-q` — the question half of a clarification thread whose `.qa`/`.qa-a` render.
`.caps-grid` — the grid around the `.cap` cards on `/qualify`.
`.row-open` — the disclosure control on an inbox `.row`.
`.hero-note` `.hero-cost` — two lines of the landing hero.

### Removals I was less than certain about

About 340 of the 392 removed names are unmistakable V1: `.lj-*` (the guided walkthrough,
~180 names), `.mcp-*`/`.mcp2-*` (the MCP drawer and band), `.jr-*`/`.jd-*`/`.judge-*`
(the judge demo), `.x402-*`, `.fw-*` and `.policy-note`/`.policy_blocked`/`.POLICY_BLOCKED`
(the policy firewall), `.ai-takeover*`, `.dm-*`, `.wallet-menu`/`.wm-*`, `.latest-run*`/`.lr-*`,
`.sp-*`, `.drawer-backdrop`/`.drawer-x`, `.btn-orb`, `.sq-*`/`.side-quest`, `.ps-*`/`.proof-strip`,
`.mode-banner`/`.mode-tag`/`.mode-text`, `.live-dot`/`.live-testnet`, `.desk-summary*`/`.dsum-*`,
`.ds-more*`/`.ds-tools`, `.story-act`/`.story-acts`/`.story-stamp`/`.story-links`, `.hdr-more*`,
`.feed-item`/`.feedish`/`.avatar`, `.toast`, `.gauge`/`.val`/`.gain`/`.ace`/`.ai`/`.ink`/`.ja`/`.showcase`/`.solid`,
`.sim-tag`/`.fund-error`/`.pool-actions`/`.sm-cta`.

These are the ones I was not sure about. Each names a feature V1 had; in each case the
logic is still in the repository but no page renders it, which is what decided me.
A grep for every one of these in `app/` and `components/` finds nothing outside the
stylesheet.

| Removed | Why it was ambiguous | What decided it |
| --- | --- | --- |
| `.lines-row` `.lines-head` `.lines-remove` `.lines-foot` `.duration-input` | a line-item editor; `.lines` is kept | `lib/lineItems.ts` and `lib/duration.ts` have tests but **no page imports them** |
| `.pack-head` `.pack-sub` `.pack-note` `.pack-foot` | the tender pack document; `.pack` and `.pack-actions` are kept | nothing renders a pack; `pack-actions` survives only through `test/mobile.test.ts` |
| `.terms-body` `.accept-terms` `.terms-actions` | terms a supplier agrees to | `lib/terms.ts` has tests, no page imports it; the publish page sets clauses with `.prose-p` |
| `.board-filters` `.filter-label` | a filter row; `.filter-row` is kept | `lib/boardFilter.ts` has tests, no page imports it |
| `.work-row` `.payout-row` | rows of work and of money held | `lib/work.ts` is referenced only as a word |
| `.form-nav` `.form-nav-title` `.has-nav` `.form-section` | a sectioned form with a side nav | `NewRequestForm` is flat: `btn-primary button-row field field-hint form full head note panel under-button warn` |
| `.party-name` `.party-addr` | parties on an audit record | the audit pages set parties with `.kv` |
| `.team-account` | a marker beside an organization name | nothing renders it; had a section comment of its own |
| `.qa-form` | the ask-a-question form, while I kept `.qa-q` | no form exists; the analysis page renders only `.qa`/`.qa-a` |
| `.txlink` | a transaction row | `ChainTenderLinks` uses `head hint kv mono note panel warn` |
| `.stat` and its five descendants | stat tiles under a `.stats` grid | neither `.stat` nor `.stats` appears in any `className` |
| `.hero-badge` `.hero-live` `.hero-agent-link` `.hero-cta-checking` | the hero is live | the hero renders `hero hero-cta hero-links hero-metrics hero-sub hero-tagline` only |
| `.site-logo` `.site-logo-link` `.arc-wordmark` | the masthead | `Header.tsx` uses `wordmark`; `app/page.tsx` uses `arc-word` |
| `.k-read` `.k-write` `.k-pay` `.k-audit` | `.k` renders on the analysis page | these four were the MCP tool-kind keys |
| `.btn-nav.primary` `.lj-gate-opt.primary` | `.btn-nav` renders | no standalone `primary` token exists anywhere in `apps/web` |
| `.danger` `.field-wallet` `.chip-btn` `.btn-agent` `.btn-working` | variants whose base class renders | no page applies any of them |
| `.presets-label` `.roles-grid` `.role-icon` `.role-name` `.role-can` | `.presets` and `.role` are kept | the agent-roles grid was V1 |

### The residue the rule leaves behind

36 of the 178 surviving classes appear in no `className` anywhere. Most are kept by a
word in **another package**, which the liveness rule cannot tell from a class name. I
have not removed them: each is a few lines, and guessing wrong here is invisible. Listed
with where their one mention lives, for whoever wants to finish the job:

```
.bar       apps/agent/src/modules/evaluator/evaluator.service.ts
.body      apps/agent/src/db/index.ts
.cap       apps/agent/src/modules/api/api.controller.ts
.choice    apps/agent/src/modules/evaluator/evaluator.service.ts
.dot       apps/agent/src/modules/copilot/copilot.citations.ts
.drawer    apps/web/components/workspace/AppFrame.tsx   (the word, in a comment)
.empty     apps/agent/src/modules/clarifications/clarifications.service.ts
.feed      packages/db/test/documents.test.ts
.lines     apps/web/lib/milestones.ts
.meta      apps/agent/src/modules/api/api.controller.ts
.msg       apps/agent/src/modules/indexer/indexer.service.ts
.num       apps/web/lib/v2/auditRecords.ts
.opt       apps/agent/test/x402.test.ts                 ("opt-in", in a comment)
.pack      apps/agent/src/tools/x402-buyer.ts
.partners  apps/agent/src/modules/api/api.controller.ts
.preset    apps/web/components/workspace/PublishToArc.tsx
.primary   apps/web/app/app/[org]/agents/AgentControls.tsx
.ring      apps/agent/src/modules/clarifications/clarifications.service.ts
.risk      apps/agent/src/modules/copilot/copilot.service.ts
.role      apps/agent/src/db/index.ts
.section   apps/web/app/app/[org]/agents/page.tsx
.selected  apps/agent/src/modules/copilot/copilot.boundary.ts
```

plus `.filter-row` and `.pack-actions` (named in `test/mobile.test.ts`) and the eleven
kept deliberately above.

## 2. Should it be split into several files? No

I decided against it, and the stylesheet's own header now says why.

- `test/ui.test.ts` and `test/mobile.test.ts` read `app/styles/ledger.css` by path and
  assert on its **text** — the weak `button { cursor: pointer }` floor, the
  `display: none` print rule, the `.print-sheet` pair. A split makes `ledger.css` an
  `@import` shell and both tests go dark. Repointing them at a concatenation would be
  editing the two tests that exist to stop this file breaking silently, which the brief
  rules out and which I think is right.
- A split *by concern* means reordering rules, and order here is load-bearing. The
  `.chip` bug in §3 is precisely what accidental reordering produces. I cannot view the
  workspace pages, so I cannot check the result of a reorder.
- A split that only cuts the file into contiguous chunks preserves the cascade but
  produces files named after history, not concern — no easier to work in.

At 2,496 lines with no duplicate selectors left, the remaining difficulty is the order
of the sections, not the size of the file, and a split does not fix that. What I did
instead: replaced the header comment, which still described a port that had finished and
listed `.lj-*` as part of the vocabulary, with a map of the sections and a note that the
order is deliberate.

## 3. Specificity collisions

A script compares every (property, selector part) pair whose class sets overlap, and
flags a later declaration that cannot win. Five real ones, all now fixed; the rest of
the output is false positives where the element parts differ (`.doc-body pre code`
against `.doc-body th`).

**`.chip`, declared twice — a live bug on every public page.** `.chip` at line 123 is
the masthead's navigation chip: square, 4px radius, inked border, `2px 2px 0` shadow,
mono. `.chip` at line 2014, written 1,800 lines later inside a `/* ── Board filters ──`
section, is a rounded pill: `border-radius: 999px`, `display: inline-block`, `--line`
border, muted text, 12px. Same specificity, so the later one won on order alone, and
only the properties it did not set survived from the first — leaving the navigation as a
muted pill with the top bar's hard shadow still underneath it and the hover translate
still attached. `.chip:hover` collided the same way, with both rules applying.

```
$ curl -s http://localhost:3111/ | grep -oE '<a class="chip"[^>]*href="[^"]*"'
<a class="chip" href="/app"
<a class="chip" href="/evidence"
<a class="chip" href="/docs"
```

Three on `/`, `/evidence`, `/docs` and `/qualify`. The filter row it was written for does
not exist in any component. Fixed by scoping the pill to `.filter-row .chip`, which also
has to cancel the masthead's shadow and hover transform now that the base rule reaches
it. **This changes how the navigation chips look** — from pill to square — and I could
not view either state. The square version is the one the theme describes.

**Three pairs where a selector appeared twice and the second only cancelled the first.**
`.hero h1 { margin: 26px 0 26px }` at 169 against `.hero h1 { margin-top: 10px }` at 980:
merged to `margin: 10px 0 26px`, identical computed value. `.tagline` at 112 and 977
(`white-space: nowrap`): merged. `.right { margin-left: auto }` at 436 against the later
`.right { … margin-left: 0 }` whose comment explains that `auto` was the bug: both
removed, nothing else referenced either.

**One dangling re-assertion.** `.drawer { position: fixed; /* re-assert for stacking
context of .drawer-x */ }` — `.drawer-x` went with V1 and the base `.drawer` already sets
`position: fixed`. Removed.

Remaining duplicate selectors, all benign — a grouped rule followed by a specific one,
setting different properties, each with a comment saying why: `.panel > .kv` (three
places), `.panel > .note`, `.panel > .memo`, `.panel > .field-err`, `.mono`,
`.doc-body code`, `.doc-body th`, `.panel tr.row`, `body`.

## 4. Two blocks removed by hand

The word scan kept both by coincidence and neither styles anything:

- The **stat-tile grid**. `.stats` survived on `agent.ts`'s `stats()` API method; its only
  child class `.stat` had already gone with V1, so the container styles nothing even
  where it is rendered — and it is rendered nowhere. `.stats`, `.stats.compact`, the
  `max-width: 1100px` override and the two `.shell > .stats` rhythm rules.
- The **judge demo's modal shell**. `.judge` survived on the word "judge" in
  `lib/v2/documentText.ts`. The judge demo is one of the sections this work set out to
  delete.

## 5. Quality floor

**Keyboard focus — was broken, now fixed.** The whole file had two focus rules:
`.field input:focus` (which sets `outline: none` and replaces it with a red offset
shadow, fine) and `.row-open:focus-visible`. Everything else — every `.btn`,
`.btn-primary`, `.chip`, `.nav-item`, `.doc-link`, every bare link and button — relied on
whichever ring the browser draws, which on these cream cards is a thin blue line and on a
`.btn` with its own hard shadow is hard to find at all. Added one rule:

```css
:focus-visible {
  outline: 2px solid var(--red);
  outline-offset: 2px;
}
```

`:focus-visible` rather than `:focus`, so a mouse click does not leave it behind. Nothing
in the file sets `outline: none` outside the one field rule, so nothing fights it.

**Reduced motion — already respected.** A global switch at the top of the responsive
block covers `*`, `*::before`, `*::after` with `animation-duration: 0.01ms`,
`animation-iteration-count: 1`, `transition-duration: 0.01ms`, `scroll-behavior: auto`.
Two narrower blocks follow for `.btn-nav` and `.app-sidebar`, which set `transform: none`
and `transition: none` — a stronger statement than zeroing the duration, so I left both.

**Phone width — already handled, verified by reading.** The two wide grids collapse to one
column at `max-width: 1100px`: `.hero` (`minmax(0, 1.2fr) minmax(300px, 0.8fr)`) and
`.grid` (`minmax(0, 1.62fr) minmax(320px, 1fr)`, the frame of every workspace page). Tables
become cards at `max-width: 720px` with `td::before { content: attr(data-label) }`, which
`test/mobile.test.ts` enforces. The sidebar becomes an overlay at `max-width: 900px`.
`body` carries `overflow-x: hidden` and `.mono, .doc-body code { overflow-wrap: anywhere }`
stops a hex address pushing the page sideways. No fixed width above 360px survives
anywhere in the file. I read this rather than measured it — see §7.

**Contrast — three real failures, fixed.** Ratios computed against `--paper` (#f6f3ec):

| | before | after | where |
| --- | --- | --- | --- |
| `--amber` as badge text | **2.66** | 4.80 | `.badge.p-reveal`, `.badge.p-award` — live on `/audit/[id]` and the trust tiers |
| paper on `--amber` | **2.66** | 6.28 (ink) | `.ds-pill.paused` and its dot, live on `/` when the site is paused |
| `--green` as text | **3.93** | ≥4.8 | `.badge.p-awarded` (live on `/evidence`), `.ds-pill.live`, `.doc-status.good`, `.gv.ok` |
| `--muted` | **4.22** | 4.54 | `.hint` 12.5px, `.tagline` 10.5px, `.hero-note`, `.muted`, `.meta` |
| `--red` | **4.34** | 4.58 | 26 text sites, including `.warn-text` and `.badge.p-noaward` |

`--muted` went #7c7362 → #776e5e and `--red` #d92d2d → #d22c2c: 4% and 3% darker, the
smallest step that clears 4.5:1, and no perceptible change to the palette. Rather than
darken the two accents by the 26% and 8% they would need — which *would* be a visible
change to the identity — I added `--green-ink: #0b6847` and `--amber-ink: #8a5f0b` and
pointed the five small-text sites at them, and gave the paused pill ink text on amber instead of paper. The bright accents stay on dots, bars, fills
and rules, where nothing has to be read off them, so the page keeps its colour.

Already fine, for the record: `--ink` on paper 16.69, `.hero-sub` #4e463a 8.38,
`.doc-body` #453d31 9.64, `--blue` 6.12, `--red-deep` 6.05.

## 6. components/: split by who can see it

`components/v2` was the second attempt at a workspace and the first is gone, so the name
told a reader nothing. What actually divides these files is the session:

```
components/
  site/            unauthenticated — / /evidence /docs /audit/[id] /qualify
    Header.tsx  Footer.tsx  MemoVerifier.tsx  ProveQualification.tsx
    landing/     HeroRFQ.tsx  TrustBoundary.tsx  WhereThisFits.tsx
  workspace/       only under /app/[org], behind a Clerk session
    AppFrame.tsx  ChainTenderLinks.tsx  NewRequestForm.tsx  OrgSwitcher.tsx
    PublishToArc.tsx  RequestActions.tsx  Standing.tsx
```

Made, not just proposed. The grep that decided it: every `components/v2/*` import comes
from `app/app/[org]/*` **except** `ProveQualification`, imported by the public
`app/qualify/page.tsx` — it had been filed with the workspace and moved across. Every
`Header`/`Footer`/`MemoVerifier`/`landing/*` import comes from a public route. Routing is
untouched; `app/app/[org]/…` is unchanged. 13 import sites rewritten, one stale path in a
`lib/v2/tenant.ts` comment updated. `components/` itself still exists, which
`test/mobile.test.ts` requires.

`site` rather than `public`, because `apps/web/public/` is Next's static directory and
two things called public in one app is one too many.

**`lib/v2` keeps its name, and should not.** It holds 21 modules that *both* surfaces
import — `/evidence` reads `lib/v2/badgeEvidence` and `lib/v2/arcEvidence`, `/qualify`
reads `lib/v2/qualification` — so "workspace" would be as misleading there as "v2" is.
The honest fix is to flatten `lib/v2/*` into `lib/*` and drop the directory: 21 files
across 81 import sites, mechanical, fully covered by `tsc` and the suite. I left it
because the brief scoped the structural ask to `components/`, and it deserves its own
commit rather than being buried in this one.

The six `docs/*.md` that name `components/v2/...` are dated reports of finished work
(`publish-flow-report.md`, `app-shell-report.md`, `copilot-report.md`,
`directory-profile-report.md`, `v2_saas_refactor_plan.md`, `workplan.md`). I left them
alone rather than rewrite the record.

## 7. Every command, with its output

Baselines, before any change:

```
$ cd apps/web && npx vitest run
 Test Files  45 passed (45)
      Tests  382 passed (382)
$ npx tsc --noEmit
TSC CLEAN
$ cd ../.. && pnpm test
 Tasks:    8 successful, 8 total
```

After all four commits:

```
$ cd apps/web && npx tsc --noEmit
TSC CLEAN
$ npx vitest run
 Test Files  45 passed (45)
      Tests  382 passed (382)
$ cd ../.. && pnpm test
 Tasks:    8 successful, 8 total
```

382 / 45 files and 8 / 8 held at every step. `test/ui.test.ts` and `test/mobile.test.ts`
were not edited and not weakened; `git diff 5269752..HEAD -- apps/web/test` is empty.
The base rule still reads, unchanged:

```css
button {
  cursor: pointer;
}
```

Scoping facts:

```
$ git ls-files web | wc -l
       0
$ cat pnpm-workspace.yaml
packages:
  - "apps/*"
  - "packages/*"
  - "scripts/*"
$ grep -rl 'lj-step\|mcp2-tool\|btn-orb' --exclude-dir=node_modules --exclude-dir=.next .
apps/web/app/styles/ledger.css
web/src/App.tsx
web/src/styles.css
$ git grep -c 'class=' -- '*.md' '*.html'
docs/workplan.md:1
```

The pass and its verification:

```
$ node prune.mjs
 filesScanned: 414, linesBefore: 6766, linesAfter: 2509,
 selectorPartsRemoved: 653, classNamesRemoved: 392,
 keyframesRemoved: [ljfade ljpulse ljorb ljdot ljspin ljwait ljstep ailine minipill-in],
 commentsRemoved: 78
$ node verify.mjs
original selector-part keys: 1053  pruned: 393
lost: 660  changed-body: 0  newly appeared: 0
lost WITHOUT a dead class (would be a bug): 20   (all keyframe steps)
declarations: 4037 -> 1432
```

The result parses, and the dev server is serving it:

```
$ node -e '…postcss.parse(ledger.css)…'
parses clean, rules: 365
$ curl -s http://localhost:3111/ | grep -oE '/_next/static/[^"]*\.css'
/_next/static/chunks/apps_web_app_0wl_t-j._.css
$ curl -s http://localhost:3111/_next/static/chunks/apps_web_app_0wl_t-j._.css | wc -l
    2642
$ for n in lj-step mcp2-tool btn-orb drawer-backdrop chip print-sheet p-awarded; …
.lj-step 0   .mcp2-tool 0   .btn-orb 0   .drawer-backdrop 0
.chip 7      .print-sheet 3  .p-awarded 1
```

Public routes, after every commit:

```
/        -> 200
/evidence-> 200
/docs    -> 200
/qualify -> 200
/audit/1 -> 200
/audit   -> 404     (only /audit/[id] exists; not a regression)
```

`biome check apps/web` processes zero files here, so there is no biome pass to claim for
the web app and I am not claiming one. `next build` was not run: a dev server on 3111
owns `.next`.

## 8. What I could not verify

- **Nothing was looked at.** I have no way to render a page in this environment. Every
  visual claim here is read off the CSS and the HTML, not seen. In particular the
  masthead chip change in §3 and the five contrast changes in §5 are unreviewed by eye.
- **Every `/app/*` route.** They need a Clerk session, so the entire workspace — inbox,
  request detail, analysis, publish, audit, directory, profile, agents, settings — was
  never loaded. The ~140 classes those pages use were verified by reading their JSX, not
  by seeing them render. The workspace is where most of the removed rules used to live,
  so it is also where an error would hide.
- **Print.** `test/ui.test.ts` asserts the rules' text; I did not print anything, and the
  `.no-print` rule I kept has nothing to hide because nothing applies it.
- **The 36 residual classes in §1.** I have shown that no `className` in the repository
  applies them and where their one mention lives, but I did not prove each is dead and
  did not remove them.
- **The invisible failure mode stands.** A rule removed in error fails no test and the
  page simply loses its styling. The verification in §1 proves the *transform* is
  faithful — that nothing I meant to keep was damaged or dropped. It cannot prove that
  the live set was complete. Its completeness rests on the two greps above showing no
  class is assembled from a fragment, and on the whole-token scan of every file that can
  put a class on an element.
