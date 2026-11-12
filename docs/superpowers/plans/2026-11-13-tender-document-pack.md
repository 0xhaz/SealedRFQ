# Tender Document Pack Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give a tender a versioned document pack that a bid can be bound to, with addenda as the only instrument that may change it.

**Architecture:** Two stores — a content-addressed store for published pack files and the existing encrypted store for private responses — behind one `BlobStore` interface so tests need no network. Pack documents are immutable rows; a `pack_version` snapshots which are effective together with the deadline and rubric hash; a manifest root over that snapshot is what a bid carries, turning "which version did you price?" into a string comparison.

**Tech Stack:** PostgreSQL 17 with row-level security, TypeScript, Next.js 16, vitest, viem.

**Spec:** `docs/superpowers/specs/2026-11-13-procurement-tender-architecture-design.md`

## Global Constraints

- Migrations are append-only and numbered sequentially; the next free number is **0021**. Fix a mistake with a new file, never by editing one that has run.
- Every `SECURITY DEFINER` function sets `SET search_path = pg_catalog, pg_temp` and qualifies objects as `public.*` / `app.*`. Migration 0019 demonstrates the attack that this prevents.
- New tables receive **explicit** `GRANT`s. `0002`'s blanket grant covered only the tables existing then, so a new table starts with no access at all.
- Column-level grants, not table-level: a column added later must be unreadable until granted deliberately, as `0008` and `0017` establish.
- Database tests seed and assert through the privileged `ADMIN_DATABASE_URL` pool; the application pool is used only for the actor under test. `packages/db/test/tenancy.test.ts` is the pattern.
- Tests run against `sealedrfq_test`, set in `packages/db/vitest.config.ts`. Never point them at the development database.
- Run `apps/web` tests from inside `apps/web`. `vitest --root apps/web` from the repo root resolves `process.cwd()`-relative tests wrongly and fabricates five failures.
- `biome check apps/web` processes zero files. Run `npx biome check --write packages/db packages/shared` for what you touch, and never claim a biome pass for the web app.
- `**/test/fixtures/**` is excluded from biome deliberately; a formatter once rewrote a checked-in fixture and changed its hash.
- Comments explain *why*, not *what*.
- Plain imperative commit messages in this repo's style. No `feat:` prefixes.
- Stage by explicit path. Never `git add -A`, `git add .` or `git commit -a`.
- Leave `docs/audit-surface-report.md` untracked.
- A `uint256` or any hash-shaped id crosses boundaries as a string and is parsed to `bigint`, never `Number`.

**Baselines to meet or beat, reported before and after each task:** `packages/db` 281 tests / 14 files, `packages/shared` 71 + 1 skip, `apps/web` 425 / 48, `apps/agent` 128, root `pnpm test` 8/8, `npx tsc --noEmit` clean in `apps/web`.

## Review Focus

- **A superseded document still being served after replacement.** The whole binding rests on it; if a replaced file 404s, a stale bid becomes unprovable. Task 4.
- **Two files with identical bytes in one pack.** Content-addressing deduplicates storage, but the manifest must still list both filenames or the pack loses a document. Task 2.
- **An addendum moving the deadline earlier.** Shortening a window suppliers have already planned around must be refused, not merely discouraged. Task 6.
- **A manifest root from a different tender presented with a bid.** Must read as `unknown`, never as `stale` — one is a mistake, the other is possibly fraud. Task 9.
- **Publishing a pack with no documents.** The pack is the legal object; an empty one is a tender nobody can bid against and must be refused at publication. Task 5.

---

### Task 1: Blob store behind one interface

**Files:**
- Create: `packages/db/src/blobStore.ts`
- Modify: `packages/db/src/documents.ts` (replace direct `node:fs/promises` use)
- Test: `packages/db/test/blobStore.test.ts`

**Interfaces:**
- Produces: `type BlobStore = { put(key: string, bytes: Buffer): Promise<void>; get(key: string): Promise<Buffer>; delete(key: string): Promise<void> }`, `localBlobStore(root: string): BlobStore`, `blobStore(): BlobStore` (reads `DOCUMENT_DIR`, memoised).

- [ ] **Step 1: Write the failing tests**

```ts
it("round-trips bytes under a key", async () => { ... });
it("shards by key prefix so one directory does not hold every file", async () => {
  await store.put("abcdef0123", Buffer.from("x"));
  expect(existsSync(join(root, "ab", "cd", "abcdef0123"))).toBe(true);
});
it("throws a BlobMissing for an unknown key rather than returning empty", async () => {
  await expect(store.get("deadbeef")).rejects.toThrow(/not found/i);
});
it("writes with mode 0600", async () => { ... });
```

- [ ] **Step 2: Run to verify they fail** — `cd packages/db && npx vitest run test/blobStore.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `blobStore.ts`.** Preserve the existing sharding (`key[0:2]/key[2:4]/key`) and `mode: 0o600` from `documents.ts:66,168` exactly — these are the current on-disk layout and changing either orphans every stored file.

- [ ] **Step 4: Move `documents.ts` onto it.** Encryption stays in `documents.ts`; the store sees ciphertext only. No behaviour change, so `packages/db/test/documents.test.ts` must pass untouched — if it needs editing, the refactor is wrong.

- [ ] **Step 5: Run the db suite** — `cd packages/db && npx vitest run`. Expected: 281 + the new tests, no edits to existing tests.

- [ ] **Step 6: Commit**

```bash
git add packages/db/src/blobStore.ts packages/db/src/documents.ts packages/db/test/blobStore.test.ts
git commit -m "Put document bytes behind one interface, so the backend can change"
```

---

### Task 2: The pack manifest

**Files:**
- Create: `packages/shared/src/packManifest.ts`
- Modify: `packages/shared/src/index.ts` (add the export)
- Test: `packages/shared/test/packManifest.test.ts`

**Interfaces:**
- Consumes: `hashCanonical` from `packages/shared/src/memo.ts`.
- Produces:
  - `type PackFile = { filename: string; contentSha256: string; kind: "reference" | "returnable" | "process" }`
  - `type PackManifest = { schema: "sealedrfq.pack.v1"; requestId: string; ordinal: number; deadlineAt: string; rubricHash: string; files: PackFile[] }`
  - `buildManifest(input: Omit<PackManifest, "schema">): PackManifest` — sorts `files` by `contentSha256`, then `filename`
  - `manifestRoot(m: PackManifest): Hex`
  - `type ManifestMatch = "current" | "stale" | "unknown"`
  - `matchManifest(presented: Hex, roots: { ordinal: number; root: Hex }[]): ManifestMatch`

- [ ] **Step 1: Write the failing tests**

```ts
it("sorts by content hash so file order does not change the root", () => {
  expect(manifestRoot(buildManifest({ ...base, files: [a, b] })))
    .toBe(manifestRoot(buildManifest({ ...base, files: [b, a] })));
});
it("keeps both entries when two files share bytes", () => {
  // Deduplication is a storage property. A pack that lists one filename has lost a document.
  const m = buildManifest({ ...base, files: [{ ...a, filename: "spec.pdf" }, { ...a, filename: "annex.pdf" }] });
  expect(m.files).toHaveLength(2);
  expect(m.files.map((f) => f.filename)).toEqual(["annex.pdf", "spec.pdf"]);
});
it("changes the root when the deadline changes and nothing else does", () => { ... });
it("changes the root when the rubric changes and nothing else does", () => { ... });
it("reads the newest root as current, an older one as stale, anything else as unknown", () => {
  const roots = [{ ordinal: 1, root: R1 }, { ordinal: 2, root: R2 }];
  expect(matchManifest(R2, roots)).toBe("current");
  expect(matchManifest(R1, roots)).toBe("stale");
  expect(matchManifest(OTHER, roots)).toBe("unknown");
});
```

- [ ] **Step 2: Run to verify they fail** — `cd packages/shared && npx vitest run test/packManifest.test.ts`.

- [ ] **Step 3: Implement.** `current` is the highest ordinal, not the last array element — a caller handing them in any order must get the same answer.

- [ ] **Step 4: Run** — expected PASS, and `packages/shared` at 71 + 1 skip + the new tests.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/packManifest.ts packages/shared/src/index.ts packages/shared/test/packManifest.test.ts
git commit -m "Give a pack version one identity, over its files, deadline and rubric"
```

---

### Task 3: The policy layer

**Files:**
- Create: `packages/shared/src/tenderPolicy.ts`
- Modify: `packages/shared/src/index.ts`
- Test: `packages/shared/test/tenderPolicy.test.ts`

**Interfaces:**
- Produces:
  - `type ChangeTier = "clarification" | "material" | "fundamental"` — consumed by `issueAddendum` in Task 6, which mints a version for `material` only
  - `type TenderPolicy = { id: string; minTenderDays: number | null; allowsEarlierDeadline: false; requiresExtensionOnLateAnswerDays: number | null }`
  - `PRIVATE_POLICY: TenderPolicy` — `{ id: "private", minTenderDays: null, allowsEarlierDeadline: false, requiresExtensionOnLateAnswerDays: null }`
  - `earliestLawfulDeadline(policy: TenderPolicy, dispatchedAt: Date): Date | null` — `null` when the policy sets no minimum
  - `checkDeadlineMove(policy: TenderPolicy, from: Date, to: Date): { ok: true } | { ok: false; reason: string }`

- [ ] **Step 1: Write the failing tests**

```ts
it("sets no minimum under the private policy", () => {
  expect(earliestLawfulDeadline(PRIVATE_POLICY, NOW)).toBeNull();
});
it("refuses a deadline that moves earlier, under every policy", () => {
  // Suppliers plan around a published window; shortening it is not an extension.
  const r = checkDeadlineMove(PRIVATE_POLICY, LATER, EARLIER);
  expect(r.ok).toBe(false);
  expect(r.reason).toMatch(/earlier/i);
});
it("allows a deadline that moves later", () => { ... });
it("refuses a move to the same instant, which is not a change", () => { ... });
it("applies a minimum when a policy declares one", () => {
  const regulated = { ...PRIVATE_POLICY, id: "example", minTenderDays: 30 };
  expect(earliestLawfulDeadline(regulated, NOW)).toEqual(addDays(NOW, 30));
});
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement.** The `example` policy in the test exists only to prove the shape generalises; ship no regime but `private`.

- [ ] **Step 4: Run** — expected PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/tenderPolicy.ts packages/shared/src/index.ts packages/shared/test/tenderPolicy.test.ts
git commit -m "Make the tender's timing rules a policy the core reads, not a branch in it"
```

---

### Task 4: Pack documents and versions

**Files:**
- Create: `packages/db/migrations/0021_tender_pack.sql`
- Create: `packages/db/src/packs.ts`
- Modify: `packages/db/package.json` (export `./packs`)
- Test: `packages/db/test/packs.test.ts`

**Interfaces:**
- Consumes: `withTenant`, `blobStore()` (Task 1).
- Produces:
  - `class PackError extends Error {}`
  - `addPackDocument(userId, orgId, input: { requestId: string; kind: PackFile["kind"]; filename: string; bytes: Buffer; supersedes?: string }): Promise<{ id: string; contentSha256: string }>`
  - `effectivePackDocuments(userId, orgId, requestId): Promise<Array<PackFile & { id: string }>>` — excludes any row that another row supersedes
  - `packDocumentBytes(userId, orgId, documentId): Promise<{ filename: string; bytes: Buffer }>`

**Schema** — `pack_documents` as the spec defines it, plus `pack_versions` (created empty here, written in Task 5). RLS mirrors `requests`: readable to `org_id = app.active_org() OR app.invited_to_request(request_id)`, writable to the owning organisation only. Use an **outer join** if any accessor joins `organizations`, per migration 0020's finding.

- [ ] **Step 1: Write the failing tests**

```ts
it("stores a document and returns its content hash", async () => { ... });
it("keeps serving a superseded document after it is replaced", async () => {
  // The binding rests on this: proving which version a bid answered needs the old bytes.
  const v1 = await addPackDocument(BUYER, ORG, { ...spec, filename: "spec.pdf" });
  await addPackDocument(BUYER, ORG, { ...spec, filename: "spec.pdf", supersedes: v1.id });
  await expect(packDocumentBytes(BUYER, ORG, v1.id)).resolves.toMatchObject({ filename: "spec.pdf" });
});
it("omits a superseded document from the effective set", async () => { ... });
it("shows an invited supplier the pack", async () => { ... });
it("shows an uninvited organisation nothing", async () => {
  expect(await effectivePackDocuments(STRANGER, STRANGER_ORG, REQUEST)).toEqual([]);
});
it("refuses a document for a request the caller does not own", async () => { ... });
it("asserts no fixture organisation is discoverable, or the tenancy tests prove nothing", async () => { ... });
```

- [ ] **Step 2: Run to verify they fail** — `cd packages/db && npx vitest run test/packs.test.ts`.

- [ ] **Step 3: Write `0021_tender_pack.sql` and apply it** — `DB=sealedrfq_test bash scripts/migrate.sh` then `bash scripts/migrate.sh`.

- [ ] **Step 4: Implement `packs.ts`.**

- [ ] **Step 5: Run, then mutation-test the policy** — drop the `invited_to_request` term and confirm the invited-supplier test fails; restore it.

- [ ] **Step 6: Commit**

```bash
git add packages/db/migrations/0021_tender_pack.sql packages/db/src/packs.ts packages/db/test/packs.test.ts packages/db/package.json
git commit -m "Keep every version of a pack document, because a bid is priced against one of them"
```

---

### Task 5: Publishing a pack

**Files:**
- Modify: `packages/db/src/packs.ts`
- Test: `packages/db/test/packs.test.ts`

**Interfaces:**
- Consumes: `buildManifest`, `manifestRoot` (Task 2).
- Produces:
  - `publishPack(userId, orgId, input: { requestId: string; deadlineAt: Date; rubricHash: Hex }, policy?: TenderPolicy): Promise<{ ordinal: 1; manifestRoot: Hex }>` — `policy` defaults to `PRIVATE_POLICY`
  - `packVersions(userId, orgId, requestId): Promise<Array<{ ordinal: number; manifestRoot: Hex; deadlineAt: Date; rubricHash: Hex; publishedAt: Date }>>`

- [ ] **Step 1: Write the failing tests**

```ts
it("mints ordinal 1 with a root over the effective documents", async () => { ... });
it("refuses to publish a pack with no documents", async () => {
  // The pack is the legal object; an empty one is a tender nobody can bid against.
  await expect(publishPack(BUYER, ORG, emptyRequest)).rejects.toThrow(PackError);
});
it("refuses to publish the same request twice", async () => {
  // Re-publishing is what an addendum is for; a second ordinal 1 would orphan the first root.
  await publishPack(BUYER, ORG, input);
  await expect(publishPack(BUYER, ORG, input)).rejects.toThrow(PackError);
});
it("includes the deadline and rubric in the root", async () => {
  // Two packs with identical files and different deadlines are different packs.
});
it("refuses a caller who does not own the request", async () => { ... });
it("honours a policy minimum, and imposes none under the private policy", async () => {
  // earliestLawfulDeadline is null for `private`, so this is a no-op today and the hook that
  // a regime entry uses tomorrow. A function no caller consumes is a function that rots.
  const regulated = { ...PRIVATE_POLICY, id: "example", minTenderDays: 30 };
  await expect(publishPack(BUYER, ORG, { ...input, deadlineAt: TOMORROW }, regulated))
    .rejects.toThrow(PackError);
  await expect(publishPack(BUYER, ORG, { ...input, deadlineAt: TOMORROW })).resolves.toBeTruthy();
});
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement.** Publication is one transaction: read the effective set, build the manifest, insert the version. Check `earliestLawfulDeadline(policy, now)` first and refuse below it.

- [ ] **Step 4: Run** — expected PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/db/src/packs.ts packages/db/test/packs.test.ts
git commit -m "Fix a pack at publication, so there is something to bid against"
```

---

### Task 6: Addendum as the only change instrument

**Files:**
- Modify: `packages/db/migrations/` — create `0022_pack_addenda.sql`
- Modify: `packages/db/src/packs.ts`
- Test: `packages/db/test/packs.test.ts`

**Interfaces:**
- Consumes: `checkDeadlineMove` (Task 3).
- Produces: `issueAddendum(userId, orgId, input: { requestId: string; summary: string; tier: ChangeTier; deadlineAt?: Date; rubricHash?: Hex }): Promise<{ number: number; ordinal: number; manifestRoot: Hex }>`

`tier` is an input, not a stored column — every addendum row is material by construction, because
the other two tiers do not produce one.

- [ ] **Step 1: Write the failing tests**

```ts
it("mints the next ordinal and numbers the addendum from 1", async () => { ... });
it("refuses to move the deadline earlier", async () => {
  await expect(issueAddendum(BUYER, ORG, { requestId, summary: "s", deadlineAt: EARLIER }))
    .rejects.toThrow(/earlier/i);
});
it("carries the previous deadline and rubric when the addendum does not change them", async () => { ... });
it("refuses an addendum before the pack is published", async () => { ... });
it("refuses to change a published pack by any other route", async () => {
  // The sole-instrument rule, enforced rather than documented: adding a document after
  // publication does not move the current version.
  await addPackDocument(BUYER, ORG, { ...late });
  const versions = await packVersions(BUYER, ORG, requestId);
  expect(versions).toHaveLength(1);
});
it("requires a summary, since the addendum is what tells a bidder what moved", async () => { ... });
it("refuses a fundamental change rather than minting a version for it", async () => {
  // A change that would have drawn different bidders cancels and reissues. The system cannot
  // judge that, so the buyer declares it — and declaring it must not quietly do the other thing.
  const r = issueAddendum(BUYER, ORG, { requestId, summary: "s", tier: "fundamental" });
  await expect(r).rejects.toThrow(/cancel/i);
  expect(await packVersions(BUYER, ORG, requestId)).toHaveLength(1);
});
it("refuses a clarification tier, which changes nothing and needs no version", async () => { ... });
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Write `0022_pack_addenda.sql`** — the `addenda` table per the spec, with no `tier` column.

- [ ] **Step 4: Implement `issueAddendum`.**

- [ ] **Step 5: Run, then mutation-test** — remove the deadline check and confirm the earlier-deadline test fails.

- [ ] **Step 6: Commit**

```bash
git add packages/db/migrations/0022_pack_addenda.sql packages/db/src/packs.ts packages/db/test/packs.test.ts
git commit -m "Make an addendum the only thing that can change a published pack"
```

---

### Task 7: The clarification register

**Files:**
- Create: `packages/db/migrations/0023_pack_clarifications.sql`
- Create: `packages/db/src/packClarifications.ts`
- Modify: `packages/db/package.json`
- Test: `packages/db/test/packClarifications.test.ts`

**Interfaces:**
- Produces:
  - `askClarification(userId, orgId, input: { requestId: string; question: string }): Promise<{ id: string }>`
  - `answerClarification(userId, orgId, input: { id: string; answer: string }): Promise<void>` — sets `answered_at`, leaves `published_at` null
  - `publishClarifications(userId, orgId, requestId): Promise<{ published: number }>` — discloses every answered, unpublished entry at once
  - `clarificationsFor(userId, orgId, requestId): Promise<Array<{ id: string; question: string; answer: string | null; publishedAt: Date | null }>>` — **never returns the asker**

Named `packClarifications` to avoid collision with `apps/agent/src/modules/clarifications/`, which is the on-chain RFQ thread and a different object.

- [ ] **Step 1: Write the failing tests**

```ts
it("never returns who asked, to the buyer or to anyone", async () => {
  // Routing a question to whoever can answer it must not reveal who asked.
  const rows = await clarificationsFor(BUYER, ORG, requestId);
  expect(JSON.stringify(rows)).not.toContain(SUPPLIER_ORG);
  expect(Object.keys(rows[0])).not.toContain("asked_by_org");
});
it("hides an answered but unpublished entry from suppliers", async () => { ... });
it("shows the buyer its own unpublished answers", async () => { ... });
it("discloses every answered entry at once", async () => {
  // A private reply to one bidder is an unequal advantage.
});
it("leaves an unanswered entry unpublished when publishing", async () => { ... });
it("refuses a question from an organisation that cannot see the request", async () => { ... });
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Write the migration.** `asked_by_org` is stored and withheld by **column grant**, not by the accessor omitting it — `0008` and `0017` establish that a withheld column is the only durable form of withholding.

- [ ] **Step 4: Implement.**

- [ ] **Step 5: Run, then mutation-test** — grant `SELECT (asked_by_org)` and confirm the anonymity test fails; revoke it.

- [ ] **Step 6: Commit**

```bash
git add packages/db/migrations/0023_pack_clarifications.sql packages/db/src/packClarifications.ts packages/db/test/packClarifications.test.ts packages/db/package.json
git commit -m "Answer a clarification privately and disclose it to everyone at once"
```

---

### Task 8: Acknowledgement and the download log

**Files:**
- Create: `packages/db/migrations/0024_pack_access.sql`
- Create: `packages/db/src/packAccess.ts`
- Modify: `packages/db/package.json`
- Test: `packages/db/test/packAccess.test.ts`

**Interfaces:**
- Produces:
  - `acknowledgePack(userId, orgId, input: { requestId: string; ordinal: number }): Promise<void>`
  - `acknowledgedOrdinal(userId, orgId, requestId): Promise<number | null>` — the highest acknowledged
  - `recordDownload(input: { requestId: string; packDocumentId: string; orgId?: string; anonToken?: string }): Promise<void>`
  - `downloadersFor(userId, orgId, requestId): Promise<Array<{ orgId: string | null; anonToken: string | null }>>` — the addendum notification scope

- [ ] **Step 1: Write the failing tests**

```ts
it("records an acknowledgement per version, not per request", async () => { ... });
it("returns the highest acknowledged ordinal", async () => { ... });
it("refuses an acknowledgement for a version that does not exist", async () => { ... });
it("lists an anonymous downloader by token so an addendum can still reach them", async () => { ... });
it("deduplicates a downloader who fetched three files", async () => {
  // This is a notification list, not a hit counter.
});
it("shows the download log to the buyer and to nobody else", async () => { ... });
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Write the migration.**
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** — expected PASS.
- [ ] **Step 6: Commit**

```bash
git add packages/db/migrations/0024_pack_access.sql packages/db/src/packAccess.ts packages/db/test/packAccess.test.ts packages/db/package.json
git commit -m "Know who took the documents, because that is who an addendum must reach"
```

---

### Task 9: Binding a bid to the pack it answered

**Files:**
- Create: `apps/web/lib/v2/packBinding.ts`
- Test: `apps/web/test/packBinding.test.ts`

**Interfaces:**
- Consumes: `matchManifest` (Task 2), `packVersions` (Task 5).
- Produces: `describeBinding(presented: Hex | null, versions: Array<{ ordinal: number; manifestRoot: Hex }>): { match: ManifestMatch | "absent"; heading: string; detail: string }`

- [ ] **Step 1: Write the failing tests**

```ts
it("separates a root from another tender from an older root of this one", () => {
  // One is a bidder who priced an earlier pack; the other is a bid that answers nothing here.
  expect(describeBinding(OTHER_TENDER_ROOT, versions).match).toBe("unknown");
  expect(describeBinding(V1_ROOT, versions).match).toBe("stale");
});
it("names the ordinal a stale bid was priced against", () => {
  expect(describeBinding(V1_ROOT, versions).detail).toMatch(/version 1/);
});
it("reports a bid carrying no root as absent rather than unknown", () => { ... });
it("says what a buyer may do about a stale bid, rather than rejecting it", () => {
  // Staleness is a commercial decision, not an automatic refusal.
  expect(describeBinding(V1_ROOT, versions).detail).not.toMatch(/rejected/i);
});
```

- [ ] **Step 2: Run to verify they fail** — `cd apps/web && npx vitest run test/packBinding.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expected PASS.
- [ ] **Step 5: Commit**

```bash
git add apps/web/lib/v2/packBinding.ts apps/web/test/packBinding.test.ts
git commit -m "Tell a stale bid apart from one that answers a different tender"
```

---

### Task 10: Managing and publishing a pack

**Files:**
- Create: `apps/web/app/app/[org]/requests/[id]/pack/page.tsx`
- Create: `apps/web/app/app/[org]/requests/[id]/pack/PackControls.tsx`
- Create: `apps/web/app/app/[org]/requests/[id]/pack/actions.ts`
- Modify: `apps/web/app/app/[org]/requests/[id]/page.tsx` (link to the pack)
- Create: `apps/web/lib/v2/packForm.ts`
- Test: `apps/web/test/packForm.test.ts`

**Interfaces:**
- Consumes: `addPackDocument`, `publishPack`, `effectivePackDocuments`, `packVersions`.
- Produces: `packDocumentFromForm(form)` → `{ kind; filename; bytes }`, refusing rather than coercing an unknown kind.

The page is `requireOrgAdmin`-gated and the action re-checks, matching `profileAction`. Wrappers use `className="panel-body"`, never an inline padding.

- [ ] **Step 1: Write the failing tests for `packForm.ts`** — an unknown `kind` is refused, a missing file is refused, an empty filename is refused.
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement `packForm.ts`, the action, the controls and the page.**
- [ ] **Step 4: Run** — `cd apps/web && npx vitest run`, and `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit**

```bash
git add "apps/web/app/app/[org]/requests/[id]/pack" apps/web/lib/v2/packForm.ts apps/web/test/packForm.test.ts "apps/web/app/app/[org]/requests/[id]/page.tsx"
git commit -m "Let a buyer assemble a pack and publish it"
```

---

### Task 11: Addenda, clarifications and the public pack

**Files:**
- Create: `apps/web/app/app/[org]/requests/[id]/pack/AddendumControls.tsx`
- Create: `apps/web/app/app/[org]/requests/[id]/pack/ClarificationControls.tsx`
- Create: `apps/web/app/tender/[request]/page.tsx` — the published pack, outside `/app`
- Create: `apps/web/app/tender/[request]/download/[document]/route.ts`
- Modify: `apps/web/proxy.ts` — add `/tender(.*)` to `isPublicRoute`
- Test: `apps/web/test/nav.test.ts` (extend)

**Interfaces:** consumes `issueAddendum`, `askClarification`, `answerClarification`, `publishClarifications`, `recordDownload`, `packDocumentBytes`.

The download route calls `recordDownload` before serving, with `anonToken` from a cookie when there is no session. The public page shows the current version's documents, the addendum history and the published clarifications — never an unpublished answer.

- [ ] **Step 1: Write the failing test** — `nav.test.ts` asserts every sidebar href resolves to a `page.tsx`; extend it to assert `/tender/[request]` exists and is listed in `proxy.ts`'s public routes.
- [ ] **Step 2: Run to verify it fails.**
- [ ] **Step 3: Implement the two control components, the public page and the download route.**
- [ ] **Step 4: Run** — `cd apps/web && npx vitest run`, `npx tsc --noEmit` clean. Fetch `http://localhost:3111/tender/<id>` and confirm 200 without a session.
- [ ] **Step 5: Commit**

```bash
git add "apps/web/app/app/[org]/requests/[id]/pack" apps/web/app/tender apps/web/proxy.ts apps/web/test/nav.test.ts
git commit -m "Publish the pack where a supplier can read it without an account"
```

---

### Task 12: Point the tender at its pack

**Files:**
- Modify: `apps/web/lib/v2/publishParams.ts`
- Modify: `apps/web/app/app/[org]/requests/[id]/publish/page.tsx`
- Test: `apps/web/test/publishParams.test.ts`

**Interfaces:** `buildCreateParams` gains `pack: { manifestRoot: Hex; uri: string } | null` in its input.

- [ ] **Step 1: Write the failing tests**

```ts
it("commits the pack's manifest root as the metadata hash", () => {
  expect(built.plan.params.metadataHash).toBe(PACK_ROOT);
});
it("points metadataURI at the published pack", () => {
  expect(built.plan.params.metadataURI).toMatch(/\/tender\//);
});
it("refuses to publish a tender whose request has no pack", () => {
  // A tender that commits to no documents is the defect this sub-project exists to fix.
  expect(buildCreateParams({ ...input, pack: null }).ok).toBe(false);
});
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement.** `requestCommitment` over id and title is removed; the manifest root replaces it.
- [ ] **Step 4: Run** — `cd apps/web && npx vitest run`, then root `pnpm test` for 8/8.
- [ ] **Step 5: Commit**

```bash
git add apps/web/lib/v2/publishParams.ts "apps/web/app/app/[org]/requests/[id]/publish/page.tsx" apps/web/test/publishParams.test.ts
git commit -m "Commit the tender to its pack, closing the empty metadataURI"
```
