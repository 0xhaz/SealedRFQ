/**
 * The two fields the new-request form stopped asking for, and what the action does when either is
 * missing.
 *
 * Both were on the V1 form — `description` as "Scope / Problem statement", `visibility` as a
 * public|invited radio pair — and both were deleted with the rest of that surface in bd1f801. The
 * consequence was not symmetric, and that is why these two sit in one file:
 *
 *   * `description` had nowhere to go. The column did not exist, so the notice had nothing to say
 *     and the public tender page could not be written at all.
 *   * `visibility` had somewhere to go and nobody put anything there. `requests.invite_only`
 *     existed, defaulted `true`, and `createRequest` took `inviteOnly?: boolean` with `?? true` —
 *     so every request in this database is invite-only, `app.pack_is_public` is false for all of
 *     them, and the public page shows nothing. Nothing failed. Nothing was logged. A buyer who
 *     meant to advertise a tender was told it had been created, and it had: privately.
 *
 * So the rule under test is that the action **refuses rather than defaults**. A fallback here is
 * not a convenience, it is the defect: 0027 freezes the open/invited choice once the pack is
 * published, which makes a guess unrecoverable rather than merely wrong.
 *
 * Clerk and the database are mocked; none of this needs either.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionTenant = vi.hoisted(() => vi.fn());
const createRequest = vi.hoisted(() => vi.fn());
const convertToTender = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/v2/tenant", () => ({ sessionTenant }));
vi.mock("@sealedrfq/db/requests", () => ({ createRequest, convertToTender }));
vi.mock("@sealedrfq/db/workspace", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath }));

import { convertAction, createRequestAction } from "@/app/app/[org]/requests/actions";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";

const COMPLETE = {
  type: "RFQ",
  title: "Scanners",
  description: "200 USB-C barcode scanners, delivered to Rotterdam.",
  visibility: "public",
};

/** A submission with one field left out, which is what a form that lost a field actually sends. */
function formWithout(missing: keyof typeof COMPLETE): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(COMPLETE)) if (k !== missing) f.append(k, v);
  return f;
}

function form(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionTenant.mockResolvedValue({ userId: USER, orgId: ORG, orgSegment: "acme", role: "admin" });
  createRequest.mockResolvedValue({ id: "r1" });
  convertToTender.mockResolvedValue({ tender: { id: "t1" }, rfi: { id: "rfi1" } });
});

describe("the scope a request now carries", () => {
  it("passes the description through to the database", async () => {
    await expect(createRequestAction(form(COMPLETE))).resolves.toEqual({ ok: true, id: "r1" });
    expect(createRequest).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({
        description: "200 USB-C barcode scanners, delivered to Rotterdam.",
      }),
    );
  });

  it("refuses a form with no description", async () => {
    const r = await createRequestAction(formWithout("description"));
    expect(r.ok).toBe(false);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("refuses an all-whitespace scope, which is what an untouched textarea submits", async () => {
    const r = await createRequestAction(form({ ...COMPLETE, description: "   \n  " }));
    expect(r.ok).toBe(false);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("asks an RFP for a problem statement, in the words the form used", async () => {
    // The field is one column; the label and the refusal both follow the type, because an RFP asks
    // suppliers to propose a solution and a buyer told to write a "scope" writes the answer.
    const r = await createRequestAction(form({ ...COMPLETE, type: "RFP", description: " " }));
    expect(r).toEqual({ ok: false, error: "a request needs a problem statement" });
  });
});

describe("the visibility a buyer must choose", () => {
  it("refuses a form that did not choose a visibility, rather than guessing", async () => {
    // The silent default is why every request in this database is invite-only.
    expect(await createRequestAction(formWithout("visibility"))).toMatchObject({ ok: false });
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("creates an open tender as open", async () => {
    await createRequestAction(form({ ...COMPLETE, visibility: "public" }));
    expect(createRequest).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ inviteOnly: false }),
    );
  });

  it("creates an invited tender as invite-only", async () => {
    await createRequestAction(form({ ...COMPLETE, visibility: "invited" }));
    expect(createRequest).toHaveBeenCalledWith(USER, expect.objectContaining({ inviteOnly: true }));
  });

  it("refuses a visibility it does not recognise instead of falling back to invited", async () => {
    // The V1 vocabulary is public|invited and nothing else. Anything else arriving here means the
    // form and the action disagree, and the safe-looking fallback — invited — is the one that
    // quietly unpublishes a tender the buyer meant to advertise.
    const r = await createRequestAction(form({ ...COMPLETE, visibility: "PUBLIC" }));
    expect(r.ok).toBe(false);
    expect(createRequest).not.toHaveBeenCalled();
  });
});

describe("the scope a converted tender states for itself", () => {
  const RFI = "33333333-3333-4333-8333-333333333333";

  it("passes the scope the buyer wrote for the tender", async () => {
    await expect(
      convertAction(RFI, "Scanners, tendered", "200 USB-C scanners, Rotterdam."),
    ).resolves.toEqual({ ok: true, id: "t1" });
    expect(convertToTender).toHaveBeenCalledWith(
      USER,
      ORG,
      expect.objectContaining({ description: "200 USB-C scanners, Rotterdam." }),
    );
  });

  it("refuses a conversion with no title rather than heading the notice 'Untitled tender'", async () => {
    /*
     * This read `title.trim() || "Untitled tender"`. Same defect as the RFP-to-RFI ternary: a value
     * nobody chose, written with no error, on a field with no UPDATE path anywhere in the product —
     * so it would head the public notice through publication and onto the chain.
     *
     * The call assertion comes first on purpose: if this regresses, the failure names the title it
     * invented rather than only reporting that it succeeded.
     */
    const r = await convertAction(RFI, "   ", "200 USB-C scanners, Rotterdam.");
    expect(convertToTender).not.toHaveBeenCalled();
    expect(r).toEqual({ ok: false, error: "a tender needs a title" });
  });

  it("refuses a conversion with no scope rather than reusing the RFI's", async () => {
    /*
     * Inheriting was the first implementation. It cannot be corrected afterwards — the only
     * `UPDATE requests` statements in the product are `SET status`, so a request's description is
     * permanent once written — and the two scopes are different texts anyway: the RFI asks what is
     * possible, the tender asks for a price on what the answers showed is.
     */
    const r = await convertAction(RFI, "Scanners, tendered", "   ");
    expect(r).toEqual({
      ok: false,
      error: "a tender needs a scope; say what suppliers will price",
    });
    expect(convertToTender).not.toHaveBeenCalled();
  });
});
