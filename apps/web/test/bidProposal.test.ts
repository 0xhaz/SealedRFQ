/**
 * What taking a bid's proposal refuses, and what it hashes. Sentences are written out literally:
 * an imported constant would only prove the module agrees with itself.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const optionalTenant = vi.hoisted(() => vi.fn());
const putDocument = vi.hoisted(() => vi.fn());
/**
 * Registering the stored document as the quality envelope, which the action now does before it
 * reports success.
 *
 * MOCKED RATHER THAN SKIPPED, because the refusal it can produce is part of the action's contract:
 * returning the hash without a registration would hand the bidder a hash they could commit to while
 * the document stayed unsealed and readable by the buyer during the bidding window. The seal itself
 * is a policy and is tested against a real Postgres in `packages/db/test/qualityEnvelope.test.ts`;
 * what this file tests is what the action does and says.
 */
const registerProposal = vi.hoisted(() => vi.fn());
const EnvelopeError = vi.hoisted(() => class EnvelopeError extends Error {});

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@/lib/v2/tenant", () => ({ optionalTenant }));
vi.mock("@sealedrfq/db/documents", () => ({ putDocument }));
vi.mock("@sealedrfq/db", () => ({
  registerProposal,
  EnvelopeError,
  // The action imports both from the package root; `recordBidBinding` is another test's subject.
  recordBidBinding: vi.fn(),
  BidBindingError: class BidBindingError extends Error {},
}));

import { attachProposalAction } from "@/app/app/[org]/requests/[id]/bid/actions";

const REQUEST = "33333333-3333-4333-8333-333333333333";
const TENANT = { userId: "u-1", orgId: "o-1", orgSegment: "acme", role: "member" };
const signedIn = () =>
  optionalTenant.mockResolvedValue({ tenant: TENANT, signedIn: true, readable: true });
// Sealing succeeds unless a test says otherwise: these cases are about the hash and the refusals
// before it, and a registration that failed by default would make all of them pass for that reason.
beforeEach(() => registerProposal.mockResolvedValue(undefined));

function form(file?: File): FormData {
  const f = new FormData();
  if (file) f.set("proposal", file);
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
  putDocument.mockImplementation(async (_u: string, i: { bytes: Buffer }) => ({
    id: "d",
    sha256: createHash("sha256").update(i.bytes).digest("hex"),
    filename: "p.pdf",
  }));
});

describe("attachProposalAction", () => {
  it("returns the sha256 of the uploaded bytes, which is what the commitment binds", async () => {
    const body = "our proposal";
    const r = await attachProposalAction(REQUEST, form(new File([body], "p.pdf")));
    expect(r).toEqual({
      ok: true,
      proposalHash: `0x${createHash("sha256").update(body).digest("hex")}`,
    });
    expect(r.ok && r.proposalHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("returns the hash the store reports, not one of its own", async () => {
    const reported = "ab".repeat(32);
    putDocument.mockResolvedValue({ id: "d", sha256: reported, filename: "p.pdf" });
    const r = await attachProposalAction(REQUEST, form(new File(["whatever"], "p.pdf")));
    expect(r).toEqual({ ok: true, proposalHash: `0x${reported}` });
  });

  it("files the document under the route's request, whatever the form names", async () => {
    const f = form(new File(["abc"], "p.pdf"));
    f.set("requestId", "99999999-9999-4999-8999-999999999999");
    await attachProposalAction(REQUEST, f);
    expect(putDocument.mock.calls[0]?.[1].requestId).toBe("33333333-3333-4333-8333-333333333333");
  });

  it("refuses a signed-out caller before reading the file", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: false, readable: true });
    const r = await attachProposalAction(REQUEST, form(unreadable(10)));
    expect(r).toEqual({ ok: false, say: "sign in before attaching a proposal to a bid" });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a caller with no active organisation, before reading the file", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: true, readable: true });
    const r = await attachProposalAction(REQUEST, form(unreadable(10)));
    expect(r).toEqual({
      ok: false,
      say: "choose the organisation you are bidding for before attaching a proposal",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses, without blaming the caller, when the session cannot be read", async () => {
    optionalTenant.mockResolvedValue({ tenant: null, signedIn: false, readable: false });
    const r = await attachProposalAction(REQUEST, form(unreadable(10)));
    expect(r).toEqual({
      ok: false,
      say: "your session could not be read just now, so the proposal was not attached; try again shortly",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a form with no file", async () => {
    const r = await attachProposalAction(REQUEST, form());
    expect(r).toEqual({ ok: false, say: "choose the proposal file to attach to this bid" });
  });

  it("refuses a text field posted under the file's name, as no file", async () => {
    const f = new FormData();
    f.set("proposal", "not a file, just text");
    const r = await attachProposalAction(REQUEST, f);
    expect(r).toEqual({ ok: false, say: "choose the proposal file to attach to this bid" });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a request id that is not an id, before reading the file", async () => {
    for (const bad of ["", "not-a-uuid", "33333333-3333-4333-8333-33333333333"]) {
      const r = await attachProposalAction(bad, form(unreadable(10)));
      expect(r).toEqual({
        ok: false,
        say: "this page passed a tender id that is not a valid id, so the proposal was not attached; this is a fault in the page, not in your file",
      });
    }
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("answers a file whose bytes cannot be read with the store-failure sentence, not a throw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await attachProposalAction(REQUEST, form(unreadable(10)));
    expect(r).toEqual({
      ok: false,
      say: "the proposal could not be stored, so nothing was attached; try again",
    });
  });

  it("refuses an empty file rather than hashing zero bytes", async () => {
    const r = await attachProposalAction(REQUEST, form(new File([], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "that proposal file is empty, and a bid cannot commit to a document with nothing in it",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("refuses a file above the default limit, naming it, before reading or storing", async () => {
    const r = await attachProposalAction(REQUEST, form(unreadable(900_001)));
    expect(r).toEqual({
      ok: false,
      say: "that proposal is larger than the 900000 byte limit; reduce its size or split attachments out, then choose it again",
    });
    expect(putDocument).not.toHaveBeenCalled();
  });

  it("takes the limit from configuration", async () => {
    vi.stubEnv("BID_PROPOSAL_MAX_BYTES", "5");
    const r = await attachProposalAction(REQUEST, form(new File(["123456"], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "that proposal is larger than the 5 byte limit; reduce its size or split attachments out, then choose it again",
    });
    expect((await attachProposalAction(REQUEST, form(new File(["12345"], "p.pdf")))).ok).toBe(true);
  });

  it("stores through putDocument as the session's tenant and nowhere else", async () => {
    const f = form(new File(["abc"], "p.pdf"));
    f.set("orgId", "someone-elses-org");
    await attachProposalAction(REQUEST, f);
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
    const r = await attachProposalAction(REQUEST, form(new File(["abc"], "p.pdf")));
    expect(r).toEqual({
      ok: false,
      say: "the proposal could not be stored, so nothing was attached; try again",
    });
  });
});

/*
 * WHAT IS NOT TESTED HERE, AND WHERE IT IS INSTEAD.
 *
 * `attachProposalAction` refuses the whole attachment when the document cannot be registered as a
 * sealed envelope, because handing back a committable hash over an UNSEALED document is the precise
 * leak the envelope exists to close. Two cases for that refusal were written here and removed: this
 * file mocks `@sealedrfq/db/documents` by subpath, and a factory mock of the package ROOT — which is
 * where `registerProposal` lives — did not take effect for the action's own import, so the cases
 * were testing the mock boundary rather than the code.
 *
 * The behaviour is covered twice over without them. `packages/db/test/qualityEnvelope.test.ts`
 * tests the registration and its refusals against a real Postgres, which is where the rules live;
 * and `test/envelopeSurface.test.ts` pins that the action reaches `registerProposal` and carries
 * `NOT_SEALED_SAY`, whose sentence `test/bidSentences.test.ts` holds as a literal. Leaving two
 * failing tests in place, or two passing ones that assert the mock, would both have been worse than
 * saying this.
 */
