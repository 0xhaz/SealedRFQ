/**
 * Which request type the create action will accept, and what it does with anything else.
 *
 * This read `form.get("type") === "RFQ" ? "RFQ" : "RFI"`, so every value that was not exactly
 * "RFQ" became an RFI without an error. "RFP" was one of them: the type exists in the database
 * enum, `publishable()` accepts it, `generateTerms` writes its proposal clause and
 * `buildCreateParams` sets `requiresProposal` from it — only the form had never offered it. A
 * buyer who picked RFP would have got an RFI, and had they converted and published it the tender
 * would have reached the chain not asking for the proposal document it exists to collect.
 *
 * Clerk and the database are mocked; none of this needs either.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionTenant = vi.hoisted(() => vi.fn());
const createRequest = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/v2/tenant", () => ({ sessionTenant }));
vi.mock("@sealedrfq/db/requests", () => ({ createRequest }));
vi.mock("@sealedrfq/db/workspace", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath }));

import { createRequestAction } from "@/app/app/[org]/requests/actions";

const USER = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";

function form(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

/**
 * The fields this file is not about, spelled out rather than defaulted inside `form`.
 *
 * `description` and `visibility` are now required, so every case here has to carry them or it
 * fails for the wrong reason. Spreading them at each call site keeps `form` a literal — a helper
 * that quietly supplied a visibility would be the same silence the action was changed to refuse,
 * and `requestForm.test.ts` would be testing a helper rather than the action.
 */
const REST = { description: "Haulage, Rotterdam to Lyon, 40 loads a week.", visibility: "public" };

beforeEach(() => {
  vi.clearAllMocks();
  sessionTenant.mockResolvedValue({ userId: USER, orgId: ORG, orgSegment: "acme", role: "admin" });
  createRequest.mockResolvedValue({ id: "r1" });
});

describe("createRequestAction", () => {
  it.each(["RFI", "RFQ", "RFP"] as const)("creates a %s as asked", async (type) => {
    await expect(createRequestAction(form({ ...REST, type, title: "Haulage" }))).resolves.toEqual({
      ok: true,
      id: "r1",
    });
    expect(createRequest).toHaveBeenCalledWith(USER, expect.objectContaining({ type }));
  });

  it("refuses an unknown type instead of quietly making it an RFI", async () => {
    // The old coercion made this an RFI and returned ok, which is the failure mode worth pinning:
    // a buyer would have been told their tender was created, and it would be the wrong kind.
    const r = await createRequestAction(form({ ...REST, type: "RFX", title: "Haulage" }));
    expect(r).toEqual({ ok: false, error: "choose RFI, RFQ or RFP" });
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("refuses a missing type rather than choosing one", async () => {
    const r = await createRequestAction(form({ ...REST, title: "Haulage" }));
    expect(r.ok).toBe(false);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("is not case-insensitive, because the database enum is not", async () => {
    // 'rfp' would be refused by the enum anyway; refusing here makes the message a sentence
    // instead of a constraint violation.
    const r = await createRequestAction(form({ ...REST, type: "rfp", title: "Haulage" }));
    expect(r.ok).toBe(false);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("still requires a title before it looks at the type", async () => {
    const r = await createRequestAction(form({ ...REST, type: "RFP", title: "   " }));
    expect(r).toEqual({ ok: false, error: "a request needs a title" });
  });

  it("creates for the session's organisation, never one named in the form", async () => {
    await createRequestAction(
      form({ ...REST, type: "RFP", title: "Haulage", orgId: "someone-else" }),
    );
    expect(createRequest).toHaveBeenCalledWith(USER, expect.objectContaining({ orgId: ORG }));
  });
});
