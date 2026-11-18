/**
 * What taking a bid's proposal refuses, and what it hashes. Sentences are written out literally:
 * an imported constant would only prove the module agrees with itself.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const optionalTenant = vi.hoisted(() => vi.fn());
const putDocument = vi.hoisted(() => vi.fn());

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@/lib/v2/tenant", () => ({ optionalTenant }));
vi.mock("@sealedrfq/db/documents", () => ({ putDocument }));

import { attachProposalAction } from "@/app/app/[org]/requests/[id]/bid/actions";

const TENANT = { userId: "u-1", orgId: "o-1", orgSegment: "acme", role: "member" };
const signedIn = () =>
  optionalTenant.mockResolvedValue({ tenant: TENANT, signedIn: true, readable: true });

function form(file?: File): FormData {
  const f = new FormData();
  if (file) f.set("proposal", file);
  f.set("requestId", "33333333-3333-4333-8333-333333333333");
  return f;
}

/** A file whose bytes cannot be read, to prove a refusal happened first. */
function unreadable(size: number): File {
  const f = new File(["x"], "p.pdf");
  Object.defineProperty(f, "size", { value: size });
  Object.defineProperty(f, "arrayBuffer", {
    value: () => {
      throw new Error("bytes were read");
    },
  });
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  signedIn();
  putDocument.mockResolvedValue({ id: "d", sha256: "x", filename: "p.pdf" });
});

describe("attachProposalAction", () => {
  it("returns the sha256 of the uploaded bytes, which is what the commitment binds", async () => {
    const body = "our proposal";
    const r = await attachProposalAction(form(new File([body], "p.pdf")));
    expect(r).toEqual({
      ok: true,
      proposalHash: `0x${createHash("sha256").update(body).digest("hex")}`,
    });
    expect(r.ok && r.proposalHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("refuses a signed-out caller before reading the file", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: false, readable: true });
    const r = await attachProposalAction(form(unreadable(10)));
    expect(r).toEqual({ ok: false, say: "sign in before attaching a proposal to a bid" });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a caller with no active organisation, before reading the file", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: true, readable: true });
    const r = await attachProposalAction(form(unreadable(10)));
    expect(r).toEqual({
      ok: false,
      say: "choose the organisation you are bidding for before attaching a proposal",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses, without blaming the caller, when the session cannot be read", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: false, readable: false });
    const r = await attachProposalAction(form(unreadable(10)));
    expect(r).toEqual({
      ok: false,
      say: "your session could not be read just now, so the proposal was not attached; try again shortly",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a form with no file", async () => {
    const r = await attachProposalAction(form());
    expect(r).toEqual({ ok: false, say: "choose the proposal file to attach to this bid" });
  });

  it("refuses an empty file rather than hashing zero bytes", async () => {
    const r = await attachProposalAction(form(new File([], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "that proposal file is empty, and a bid cannot commit to a document with nothing in it",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a file above the default limit, naming it, before reading or storing", async () => {
    const r = await attachProposalAction(form(unreadable(900_001)));
    expect(r).toEqual({
      ok: false,
      say: "that proposal is larger than the 900000 byte limit; reduce its size or split attachments out, then choose it again",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("takes the limit from configuration", async () => {
    vi.stubEnv("BID_PROPOSAL_MAX_BYTES", "5");
    const r = await attachProposalAction(form(new File(["123456"], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "that proposal is larger than the 5 byte limit; reduce its size or split attachments out, then choose it again",
    });
    expect((await attachProposalAction(form(new File(["12345"], "p.pdf")))).ok).toBe(true);
  });

  it("stores through putDocument as the session's tenant and nowhere else", async () => {
    const f = form(new File(["abc"], "p.pdf"));
    f.set("orgId", "someone-elses-org");
    await attachProposalAction(f);
    expect(putDocument).toHaveBeenCalledTimes(1);
    const [userId, input] = putDocument.mock.calls[0] ?? [];
    expect(userId).toBe("u-1");
    expect(input.orgId).toBe("o-1");
    expect(input.filename).toBe("p.pdf");
    expect(Buffer.from(input.bytes).toString()).toBe("abc");
  });

  it("says nothing was attached when the store fails, and returns no hash", async () => {
    putDocument.mockRejectedValue(new Error("could not record the document"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await attachProposalAction(form(new File(["abc"], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "the proposal could not be stored, so nothing was attached; try again",
    });
  });
});
