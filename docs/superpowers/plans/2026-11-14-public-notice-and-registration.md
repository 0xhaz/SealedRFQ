# Public Notice and Registration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A supplier can read what a tender asks for without an account, and register their company to get the documents.

**Architecture:** Three migrations move the line between public and registered. A request gains the `description` the V1 form had and `bd1f801` deleted, which becomes the public notice. A supplier may insert their own `request_invitations` row on an open published tender, which makes `app.invited_to_request` true and unlocks everything already built behind it. The pack's documents and clarification register leave the public read set and are served through the existing tenant path.

**Tech Stack:** PostgreSQL with row-level security, Next.js App Router, Clerk organizations, TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-11-14-supplier-participation-design.md`

**Branch:** builds on `tender-document-pack` (33 commits, unmerged, tests green).

## Scope note

The spec spans three subsystems. This plan is the first:

| Plan | Subsystem | Depends on |
|---|---|---|
| **1 — this plan** | Access model and registration (schema, data layer, the notice) | — |
| 2 | Qualifier v2 — org-scoped nullifier, `reassign`, commit-freeze, redeploy | — |
| 3 | Supplier surfaces — board, gated pack page, acknowledgement, clarification input, bid form | 1 and 2 |

Plans 1 and 2 are independent and can run in either order. Plan 3 needs both.

**Deliberately not in any of the three yet:** the addendum `summary` guardrail (spec decision 9). Its
shape is spec open question 3 — a warning at the point of writing, or a structural addendum with
prose as an optional extra — and it should not become a task until that is answered.

## Global Constraints

- **Column-level grants only, never table-wide.** `0002`'s blanket grant covered only the tables existing then; `0008`, `0017`, `0023`–`0027` establish the rule. A column added later must be unreadable until granted deliberately.
- **Policies use `app.active_org()`, never `app.member_orgs()`** (`0007`).
- **Every `SECURITY DEFINER` function is pinned** with `SET search_path = pg_catalog, pg_temp` and qualifies its tables as `public.*`. `0019` exists because four unpinned ones were exploitable by a temp-table shadow, proven live.
- **Migrations are append-only.** Never edit `0021`–`0027`; `migrate.sh`'s ledger is filename-only with no checksum. Next free number is `0028`.
- **Apply each migration to both `sealedrfq_test` and `sealedrfq`**, then verify the schemas match.
- **One suite run at a time**; never `vitest --root` from the repo root — it resolves paths against `process.cwd()` and fabricates failures.
- **`biome.json` ignores `web/**`**, so the project lint gate does not lint `apps/web`. Measure your own files from inside `apps/web` and say which means you used.
- **No ternary-with-fallback when parsing a form.** This repo shipped `form.get("type") === "RFQ" ? "RFQ" : "RFI"`, which silently turned every RFP into an RFI.
- **Wrappers use `className="panel-body"`**, never an inline `style={{ padding: … }}`; classes must exist in `apps/web/app/styles/ledger.css`.
- **Every refusal rule gets a mutation proof**: delete the rule, show the named test failing, restore it, paste both outputs. A mutated run that still refuses proves nothing — the proof is a run where the forbidden thing **succeeds**.

Baselines: `packages/db` 453 passed / 19 files; `apps/web` 583 passed / 53 files; root `pnpm test` 8/8 turbo tasks; `tsc --noEmit` clean.

## Review Focus

1. **A supplier registers twice on the same tender.** Expected: idempotent, not an error — a double-click must not produce a failure a supplier has to interpret. Task 2.
2. **A supplier registers on an invite-only tender.** Expected: refused. The whole point of the choice is that an invited tender admits only who the buyer named. Task 2.
3. **A supplier registers on a tender whose pack is unpublished.** Expected: refused — there is nothing to participate in yet. Task 2.
4. **The buying organisation registers on its own tender.** Expected: refused. A buyer in its own participant list corrupts the notification scope and the bidder count. Task 2.
5. **A description carrying markup is rendered on the public page.** Expected: escaped, not interpreted. It is buyer-authored free text on an unauthenticated page. Task 4.

---

### Task 1: The form asks what it stopped asking

**Files:**
- Create: `packages/db/migrations/0028_request_description.sql`
- Modify: `packages/db/src/requests.ts`
- Modify: `apps/web/app/app/[org]/requests/actions.ts`
- Modify: `apps/web/app/app/[org]/requests/new/page.tsx`
- Test: `packages/db/test/requests.test.ts`, `apps/web/test/requestForm.test.ts` (create)

**Interfaces:**
- Produces: `createRequest(userId, { orgId, type, title, description, inviteOnly })` — `description: string`, required, 1–4000 characters after `btrim`; `inviteOnly: boolean`, **required, no default**.

Two fields, one cause: both existed on the V1 form (`description` as *"Scope / Problem statement"*, `inviteOnly` as *"visibility: public | invited"*) and both went in `bd1f801`. `createRequest` already accepts `inviteOnly?` and defaults it to `true`; **no caller has ever passed it**, which is why every request in the database is invite-only. Making it required at the signature is what stops that recurring.

- [ ] **Step 1: Write the failing tests**

```ts
it("stores the description a buyer typed", async () => {
  const r = await createRequest(BUYER, { orgId: ORG, type: "RFQ", title: "Scanners", description: "200 USB-C barcode scanners, delivered to Rotterdam.", inviteOnly: false });
  expect((await getRequest(BUYER, ORG, r.id))?.description).toBe("200 USB-C barcode scanners, delivered to Rotterdam.");
});
it("refuses a request with no description", async () => {
  await expect(createRequest(BUYER, { orgId: ORG, type: "RFQ", title: "Scanners", description: "   ", inviteOnly: false })).rejects.toThrow();
});
it("records an open tender as open", async () => {
  const r = await createRequest(BUYER, { orgId: ORG, type: "RFQ", title: "Open", description: "Anyone may bid.", inviteOnly: false });
  expect((await getRequest(BUYER, ORG, r.id))?.invite_only).toBe(false);
});
it("refuses a form that did not choose a visibility, rather than guessing", async () => {
  // The silent default is why every request in this database is invite-only.
  expect(await createRequestAction(formWithout("visibility"))).toMatchObject({ ok: false });
});
```

- [ ] **Step 2: Run to verify they fail.** `cd packages/db && npx vitest run test/requests.test.ts`

- [ ] **Step 3: Write `0028_request_description.sql`.** Add `description text NOT NULL DEFAULT ''` with a CHECK of `length(btrim(description)) BETWEEN 1 AND 4000`, then drop the default. Grant `SELECT` and `INSERT` on the column, and `UPDATE` only if `requests` already grants column-level updates — check before assuming. The existing rows are the two seeded tenders and one draft; give them a description in the migration rather than leaving the CHECK unsatisfiable, and say in a comment what you wrote and why.

- [ ] **Step 4: Apply to both databases and verify they match.**

- [ ] **Step 5: Implement.** `createRequest` takes and validates both fields, with `inviteOnly` required rather than defaulted. `createRequestAction` reads both from the form and **refuses rather than defaults** when either is absent — no ternary with a fallback. The new-request page gains a `<textarea name="description">` labelled **Scope** for RFQ/RFI and **Problem statement** for RFP, and a required `visibility` radio pair: **Open — any registered company may bid** / **Invited — only suppliers you name**. The panel beside the form explains what each choice means for who can see the documents, because this is the moment a buyer decides whether their requirement is public.

- [ ] **Step 6: Run both suites.** Expected PASS; report new counts.

- [ ] **Step 7: Mutation-prove both refusals.** Delete the description check in `createRequest`, show `refuses a request with no description` failing with the insert **succeeding**, restore. Then restore `inviteOnly`'s `?? true` default, show `refuses a form that did not choose a visibility` failing with a request **created as invite-only**, restore. Paste all four outputs.

- [ ] **Step 8: Commit**

```bash
git add packages/db/migrations/0028_request_description.sql packages/db/src/requests.ts packages/db/test/requests.test.ts "apps/web/app/app/[org]/requests/actions.ts" "apps/web/app/app/[org]/requests/new/page.tsx" apps/web/test/requestForm.test.ts
git commit -m "Ask for the scope and the visibility the form stopped asking for"
```

---

### Task 2: A supplier registers their company on an open tender

**Files:**
- Create: `packages/db/migrations/0029_self_registration.sql`
- Create: `packages/db/src/participation.ts`
- Modify: `packages/db/package.json`
- Test: `packages/db/test/participation.test.ts`

**Interfaces:**
- Consumes: `app.invited_to_request(uuid)`, `app.pack_is_public(uuid)` (both from `0026`).
- Produces: `registerInterest(userId, orgId, requestId): Promise<{ registered: boolean }>` — `registered: false` when the row already existed.

- [ ] **Step 1: Write the failing tests**

```ts
it("registers a supplier on an open published tender", async () => {
  expect(await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN)).toEqual({ registered: true });
});
it("is idempotent, because a second click is not an error", async () => {
  await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
  expect(await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN)).toEqual({ registered: false });
});
it("refuses an invite-only tender", async () => {
  await expect(registerInterest(SUPPLIER, SUPPLIER_ORG, SHUT)).rejects.toThrow();
});
it("refuses a tender whose pack is not published", async () => {
  await expect(registerInterest(SUPPLIER, SUPPLIER_ORG, DRAFT)).rejects.toThrow();
});
it("refuses the buying organisation on its own tender", async () => {
  await expect(registerInterest(BUYER, ORG, OPEN)).rejects.toThrow();
});
it("makes the supplier invited, which is what unlocks everything else", async () => {
  await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
  expect(await clarificationsFor(SUPPLIER, SUPPLIER_ORG, OPEN)).toBeDefined();
});
it("records that the supplier arrived rather than being chosen", async () => {
  await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
  const [row] = await admin.query("SELECT source FROM request_invitations WHERE request_id = $1 AND org_id = $2", [OPEN, SUPPLIER_ORG]);
  expect(row.source).toBe("self");
});
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Write `0029_self_registration.sql`.** Add `source text NOT NULL DEFAULT 'buyer'` to `request_invitations` with a CHECK of `source IN ('buyer','self')`, granted column-level. Add an INSERT policy — name it `invitations_supplier_registers` — admitting a row where `org_id = app.active_org()`, `source = 'self'`, `app.pack_is_public(request_id)`, and **not** `app.owns_request(request_id)`. The existing `invitations_buyer_write` is untouched; a reviewer must be able to read either without reasoning about the other.

- [ ] **Step 4: Apply to both databases and verify they match.**

- [ ] **Step 5: Implement `registerInterest`** in `packages/db/src/participation.ts`, inside `withTenant`, using `ON CONFLICT DO NOTHING` and returning `{ registered: rowCount === 1 }`. Export it from `package.json` as `@sealedrfq/db/participation`.

- [ ] **Step 6: Run** — `cd packages/db && npx vitest run`. Expected PASS.

- [ ] **Step 7: Mutation-prove each refusal separately.** Drop the `pack_is_public` term, the `NOT owns_request` term and the `org_id = app.active_org()` term in turn; show the named test failing with the **insert landing**; restore each; paste both outputs. If one still refuses because another term catches it, say so and remove both at once.

- [ ] **Step 8: Commit**

```bash
git add packages/db/migrations/0029_self_registration.sql packages/db/src/participation.ts packages/db/test/participation.test.ts packages/db/package.json
git commit -m "Let a supplier put their own name on an open tender"
```

---

### Task 3: The pack moves behind registration

**Files:**
- Create: `packages/db/migrations/0030_gate_the_pack.sql`
- Modify: `packages/db/src/publicPack.ts`
- Modify: `apps/web/app/tender/[request]/page.tsx`
- Modify: `apps/web/app/tender/[request]/download/[document]/route.ts`
- Test: `packages/db/test/publicPack.test.ts`, `apps/web/test/publicTenderSurface.test.ts`

**Interfaces:**
- Consumes: `registerInterest` (Task 2).
- Produces: `publicTender`, `publicPackVersions`, `publicAddenda` remain. `publicPackDocuments`, `publicClarifications` and `publicPackDocumentBytes` are **removed**; the registered path uses the existing `effectivePackDocuments`, `clarificationsFor` and `packDocumentBytes`.

- [ ] **Step 1: Write the failing tests**

```ts
it("serves no document to a reader with no account", async () => {
  expect(await sessionless("SELECT count(*) FROM pack_documents WHERE request_id = $1", [OPEN])).toBe(0);
});
it("serves no clarification to a reader with no account", async () => {
  expect(await sessionless("SELECT count(*) FROM clarifications WHERE request_id = $1", [OPEN])).toBe(0);
});
it("still serves the notice, the versions and the addenda", async () => {
  expect(await publicTender(OPEN)).not.toBeNull();
  expect((await publicPackVersions(OPEN)).length).toBeGreaterThan(0);
  expect((await publicAddenda(OPEN)).length).toBeGreaterThan(0);
});
it("serves the documents to a supplier who registered", async () => {
  await registerInterest(SUPPLIER, SUPPLIER_ORG, OPEN);
  expect((await effectivePackDocuments(SUPPLIER, SUPPLIER_ORG, OPEN)).length).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Write `0030_gate_the_pack.sql`.** `DROP POLICY pack_documents_public_pack ON pack_documents` and `DROP POLICY clarifications_public_pack ON clarifications`. Leave `addenda_public_pack` and `pack_versions_public_pack` in place — the notice must still show that a requirement moved, which is the staleness argument in the spec. Say that in a comment, because the asymmetry invites a later reader to "finish the job".

- [ ] **Step 4: Apply to both databases and verify they match.**

- [ ] **Step 5: Implement.** Delete the three superseded accessors from `publicPack.ts`. The download route requires a session and uses `packDocumentBytes` through `withTenant`; with no session it redirects to the notice rather than 404ing, because the tender exists and the reader simply is not a participant yet. The public page shows the notice, the versions, the addenda, and a register call-to-action in place of the document list.

- [ ] **Step 6: Run both suites.** Expected PASS; report new counts.

- [ ] **Step 7: Mutation-prove the gate.** Re-create `pack_documents_public_pack`; show `serves no document to a reader with no account` failing with **rows returned**; drop it again; paste both.

- [ ] **Step 8: Note what this retires.** In the commit message and in your report, name the code that now has no caller: `anon_token`, `tokenCookiePath`, the `HEAD` handler, and the robots rules. **Do not delete them in this task** — they are a separate decision and deleting them here would mix a behaviour change with a cleanup.

- [ ] **Step 9: Commit**

```bash
git add packages/db/migrations/0030_gate_the_pack.sql packages/db/src/publicPack.ts packages/db/test/publicPack.test.ts "apps/web/app/tender/[request]" apps/web/test/publicTenderSurface.test.ts
git commit -m "Put the documents behind registration, and leave the notice open"
```

---

### Task 4: The notice page

**Files:**
- Modify: `packages/db/src/publicPack.ts` (`PublicTender`, `app.public_tender`)
- Create: `packages/db/migrations/0031_public_tender_description.sql`
- Modify: `apps/web/app/tender/[request]/page.tsx`
- Test: `packages/db/test/publicPack.test.ts`, `apps/web/test/publicTenderSurface.test.ts`

**Interfaces:**
- Consumes: `description` (Task 1), the gated page (Task 3).
- Produces: `PublicTender` gains `description: string`.

- [ ] **Step 1: Write the failing tests**

```ts
it("carries the description a stranger needs to decide", async () => {
  expect((await publicTender(OPEN))?.description).toContain("barcode scanners");
});
it("returns exactly these columns, and no others", async () => {
  expect(Object.keys((await publicTender(OPEN)) ?? {}).sort()).toEqual(["description", "id", "status", "title", "type"]);
});
it("escapes markup in a description rather than rendering it", async () => {
  // Buyer-authored free text on an unauthenticated page.
  expect(renderedNotice("<img src=x onerror=alert(1)>")).not.toContain("onerror=");
});
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Write `0031_public_tender_description.sql`.** `CREATE OR REPLACE FUNCTION app.public_tender` returning the column list above. It is `SECURITY DEFINER` and must keep `SET search_path = pg_catalog, pg_temp` and its `public.*` qualification. The existing four-column test in `publicPack.test.ts` asserts the exact result shape and **will fail until updated** — that is the tripwire working, not a break.

- [ ] **Step 4: Apply to both databases and verify they match.**

- [ ] **Step 5: Implement.** `PublicTender` gains `description`. The page renders it above the version history, in a `.panel-body` wrapper, with the register call-to-action beneath.

- [ ] **Step 6: Run both suites.** Expected PASS; report new counts.

- [ ] **Step 7: Mutation-prove the column list.** Add `org_id` to the function's result; show `returns exactly these columns, and no others` failing; restore; paste both.

- [ ] **Step 8: Commit**

```bash
git add packages/db/migrations/0031_public_tender_description.sql packages/db/src/publicPack.ts packages/db/test/publicPack.test.ts "apps/web/app/tender/[request]/page.tsx" apps/web/test/publicTenderSurface.test.ts
git commit -m "Show a stranger what the tender asks for"
```
