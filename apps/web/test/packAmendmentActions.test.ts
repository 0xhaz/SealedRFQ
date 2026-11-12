/**
 * Who may amend a published pack and run its register, and what those actions take from a caller.
 *
 * These three actions are the reason this file exists rather than being a nicety. **No pack write
 * policy carries an administrator term.** Verified against the live catalog:
 * `addenda_owner_write` is `org_id = app.active_org() AND app.owns_request(request_id)` and
 * `clarifications_owner_answers` is `published_at IS NULL AND app.owns_request(request_id)`. So an
 * ordinary member of the buying organisation satisfies every policy on every write below, and the
 * `administrator()` gate in `actions.ts` is not defence in depth — for administrator rights it is
 * the only depth there is. A test that only checked the happy path would pass for a build in which
 * any member could extend a live tender's deadline or disclose the buyer's answers to every bidder.
 *
 * Hiding the control is not the refusal: the page is `requireOrgAdmin`-gated, and a server action
 * is a POST endpoint reachable by anyone who can send one. That is the distinction
 * `test/tenant.test.ts` keeps, and these tests call the actions directly for the same reason.
 *
 * Clerk and the database are mocked. Nothing here needs either.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const sessionTenant = vi.hoisted(() => vi.fn());
const issueAddendum = vi.hoisted(() => vi.fn());
const answerClarification = vi.hoisted(() => vi.fn());
const publishClarifications = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());

const FakePackError = vi.hoisted(() => class PackError extends Error {});

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@/lib/v2/tenant", () => ({ sessionTenant }));
vi.mock("@sealedrfq/db/packs", () => ({
  PackError: FakePackError,
  issueAddendum,
  addPackDocument: vi.fn(),
  publishPack: vi.fn(),
}));
vi.mock("@sealedrfq/db/packClarifications", () => ({ answerClarification, publishClarifications }));
vi.mock("next/cache", () => ({ revalidatePath }));

import {
  answerClarificationAction,
  issueAddendumAction,
  publishClarificationsAction,
} from "@/app/app/[org]/requests/[id]/pack/actions";

const REQUEST = "11111111-1111-1111-1111-111111111111";
const CLARIFICATION = "22222222-2222-2222-2222-222222222222";

/** The form an honest control posts, so a test can change one field and leave the rest alone. */
function addendumForm(over: Record<string, string> = {}): FormData {
  const f = new FormData();
  f.set("requestId", REQUEST);
  f.set("summary", "Clause 4.2 of the specification is replaced.");
  f.set("tier", "material");
  for (const [k, v] of Object.entries(over)) f.set(k, v);
  return f;
}

function answerForm(over: Record<string, string> = {}): FormData {
  const f = new FormData();
  f.set("requestId", REQUEST);
  f.set("id", CLARIFICATION);
  f.set("answer", "Collection is from the north gate.");
  for (const [k, v] of Object.entries(over)) f.set(k, v);
  return f;
}

function discloseForm(over: Record<string, string> = {}): FormData {
  const f = new FormData();
  f.set("requestId", REQUEST);
  f.set("acknowledge", "on");
  for (const [k, v] of Object.entries(over)) f.set(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionTenant.mockResolvedValue({
    userId: "user-row",
    orgId: "org-row",
    orgSegment: "acme",
    role: "admin",
  });
  authMock.mockResolvedValue({ has: () => true });
  issueAddendum.mockResolvedValue({ number: 1, ordinal: 2, manifestRoot: `0x${"ab".repeat(32)}` });
  answerClarification.mockResolvedValue(undefined);
  publishClarifications.mockResolvedValue({ published: 3 });
});

describe("who may issue an addendum", () => {
  it("refuses a session with no active organization", async () => {
    sessionTenant.mockResolvedValue(null);
    expect(await issueAddendumAction(addendumForm())).toEqual({
      ok: false,
      error: "you are not signed in to an organization",
    });
    expect(issueAddendum).not.toHaveBeenCalled();
  });

  it("refuses an ordinary member, whom no write policy would refuse", async () => {
    authMock.mockResolvedValue({ has: () => false });
    const r = await issueAddendumAction(addendumForm());
    expect(r).toEqual({
      ok: false,
      error: "only an organisation administrator can change a tender's pack",
    });
    expect(issueAddendum).not.toHaveBeenCalled();
  });
});

describe("who may answer a question and disclose the register", () => {
  it("refuses a member from writing an answer", async () => {
    authMock.mockResolvedValue({ has: () => false });
    const r = await answerClarificationAction(answerForm());
    expect(r.ok).toBe(false);
    expect(answerClarification).not.toHaveBeenCalled();
  });

  it("refuses a member from disclosing the register", async () => {
    authMock.mockResolvedValue({ has: () => false });
    const r = await publishClarificationsAction(discloseForm());
    expect(r.ok).toBe(false);
    expect(publishClarifications).not.toHaveBeenCalled();
  });

  it("refuses a session with no active organization on both", async () => {
    sessionTenant.mockResolvedValue(null);
    expect((await answerClarificationAction(answerForm())).ok).toBe(false);
    expect((await publishClarificationsAction(discloseForm())).ok).toBe(false);
    expect(answerClarification).not.toHaveBeenCalled();
    expect(publishClarifications).not.toHaveBeenCalled();
  });

  it("refuses a disclosure that was not acknowledged", async () => {
    const r = await publishClarificationsAction(discloseForm({ acknowledge: "" }));
    expect(r.ok).toBe(false);
    expect(publishClarifications).not.toHaveBeenCalled();
  });

  it("writes an answer under the session's organization, never a posted one", async () => {
    const f = answerForm();
    // Not fields the control posts; a crafted call would send them anyway.
    f.set("orgId", "someone-elses-org");
    f.set("userId", "someone-else");
    expect(await answerClarificationAction(f)).toEqual({ ok: true });
    expect(answerClarification).toHaveBeenCalledWith("user-row", "org-row", {
      id: CLARIFICATION,
      answer: "Collection is from the north gate.",
    });
  });

  it("reports the count a disclosure actually made, including zero", async () => {
    publishClarifications.mockResolvedValue({ published: 0 });
    expect(await publishClarificationsAction(discloseForm())).toEqual({ ok: true, published: 0 });
  });
});

describe("what an addendum takes from its caller, and what it does not", () => {
  it("passes the declared tier through verbatim rather than defaulting it", async () => {
    // Both of these are refusals in `issueAddendum`, and the point of this test is that they reach
    // it to be refused. A local default would turn either one into a material change to a live
    // tender — the RFP bug's exact shape, which `packForm.ts` records.
    for (const tier of ["fundamental", "clarification", "not-a-tier"]) {
      issueAddendum.mockClear();
      await issueAddendumAction(addendumForm({ tier }));
      expect(issueAddendum.mock.calls[0][2].tier).toBe(tier);
    }
  });

  it("never sends a rubric hash, so the previous version's is carried forward", async () => {
    const f = addendumForm();
    f.set("rubricHash", `0x${"cd".repeat(32)}`);
    await issueAddendumAction(f);
    expect(issueAddendum.mock.calls[0][2].rubricHash).toBeUndefined();
  });

  it("sends no deadline when the field is empty, so the published one is kept", async () => {
    await issueAddendumAction(addendumForm({ deadlineAt: "" }));
    expect(issueAddendum.mock.calls[0][2].deadlineAt).toBeUndefined();
  });

  it("sends the deadline as the instant the browser converted, and refuses a past one", async () => {
    const future = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
    await issueAddendumAction(addendumForm({ deadlineAt: future }));
    expect(issueAddendum.mock.calls[0][2].deadlineAt).toEqual(new Date(future));

    issueAddendum.mockClear();
    const r = await issueAddendumAction(addendumForm({ deadlineAt: "2020-01-01T00:00:00Z" }));
    expect(r.ok).toBe(false);
    expect(issueAddendum).not.toHaveBeenCalled();
  });

  it("carries no document when no file was chosen", async () => {
    await issueAddendumAction(addendumForm());
    expect(issueAddendum.mock.calls[0][2].documents).toEqual([]);
  });

  it("carries no document for an untouched file input, which posts an empty File", async () => {
    const f = addendumForm();
    f.set("file", new File([], ""));
    await issueAddendumAction(f);
    expect(issueAddendum.mock.calls[0][2].documents).toEqual([]);
  });

  it("carries the chosen file with the chosen kind", async () => {
    const f = addendumForm({ kind: "returnable" });
    f.set("file", new File([new Uint8Array([1, 2, 3])], "pricing.xlsx"));
    await issueAddendumAction(f);
    const [document] = issueAddendum.mock.calls[0][2].documents;
    expect(document.kind).toBe("returnable");
    expect(document.filename).toBe("pricing.xlsx");
    expect(document.bytes).toEqual(Buffer.from([1, 2, 3]));
  });

  it("acts for the session's organization, never a posted one", async () => {
    const f = addendumForm();
    f.set("orgId", "someone-elses-org");
    await issueAddendumAction(f);
    const [userId, orgId] = issueAddendum.mock.calls[0];
    expect(userId).toBe("user-row");
    expect(orgId).toBe("org-row");
  });

  it("reports what the addendum minted, so the number is not guessed from the ordinal", async () => {
    issueAddendum.mockResolvedValue({
      number: 3,
      ordinal: 4,
      manifestRoot: `0x${"ef".repeat(32)}`,
    });
    const r = await issueAddendumAction(addendumForm());
    expect(r).toEqual({
      ok: true,
      issued: { number: 3, ordinal: 4, manifestRoot: `0x${"ef".repeat(32)}` },
    });
  });

  it("shows a PackError's own sentence and hides anything else", async () => {
    issueAddendum.mockRejectedValue(new FakePackError("this pack is not published"));
    expect(await issueAddendumAction(addendumForm())).toEqual({
      ok: false,
      error: "this pack is not published",
    });

    issueAddendum.mockRejectedValue(new Error("connection terminated unexpectedly"));
    expect(await issueAddendumAction(addendumForm())).toEqual({
      ok: false,
      error: "we could not issue that addendum",
    });
  });
});
