/**
 * What the recording action refuses, and what it refuses to take from its caller.
 *
 * Publishing commits money, so the control is on a `requireOrgAdmin` page — and that is not the
 * refusal. Hiding a control is not access control, which is the distinction `test/tenant.test.ts`
 * exists to keep, so the check tested here is the one that stops a crafted call: a member's call is
 * refused, and the chain, the registry and the organisation are this build's and this session's
 * rather than anything the caller said they were.
 *
 * Clerk and the database are mocked. Nothing here needs either, or a chain.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
const sessionTenant = vi.hoisted(() => vi.fn());
const recordChainTender = vi.hoisted(() => vi.fn());
const packVersions = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());

const FakeChainTenderError = vi.hoisted(() => class ChainTenderError extends Error {});

vi.mock("@clerk/nextjs/server", () => ({ auth: authMock }));
vi.mock("@/lib/v2/tenant", () => ({ sessionTenant }));
vi.mock("@sealedrfq/db/chainTenders", () => ({
  recordChainTender,
  ChainTenderError: FakeChainTenderError,
}));
vi.mock("@sealedrfq/db/packs", () => ({ packVersions }));
vi.mock("next/cache", () => ({ revalidatePath }));

import { recordPublishedRfqAction } from "@/app/app/[org]/requests/[id]/publishActions";
import { CHAIN_ID } from "@/lib/chain";
import v2 from "@/lib/deployments/5042002-v2.json";

const ROOT = `0x${"cd".repeat(32)}`;

const input = {
  requestId: "11111111-1111-1111-1111-111111111111",
  rfqId: "7",
  tenderId: "7",
  txHash: `0x${"ab".repeat(32)}`,
  manifestRoot: ROOT,
};

/** One published version, as `packVersions` returns them. */
const version = (ordinal: number, manifestRoot: string) => ({
  ordinal,
  manifestRoot,
  deadlineAt: new Date(0),
  rubricHash: `0x${"11".repeat(32)}`,
  publishedAt: new Date(0),
});

beforeEach(() => {
  vi.clearAllMocks();
  sessionTenant.mockResolvedValue({
    userId: "user-row",
    orgId: "org-row",
    orgSegment: "acme",
    role: "admin",
  });
  authMock.mockResolvedValue({ has: () => true });
  recordChainTender.mockResolvedValue(undefined);
  // By default the version the tender committed to is still the current one.
  packVersions.mockResolvedValue([version(1, ROOT)]);
});

describe("who may record a link", () => {
  it("refuses a session with no active organization", async () => {
    sessionTenant.mockResolvedValue(null);
    expect(await recordPublishedRfqAction(input)).toEqual({
      ok: false,
      error: "you are not signed in to an organization",
    });
    expect(recordChainTender).not.toHaveBeenCalled();
  });

  it("refuses an ordinary member, who could reach this without the page", async () => {
    authMock.mockResolvedValue({ has: () => false });
    const r = await recordPublishedRfqAction(input);
    expect(r.ok).toBe(false);
    expect(recordChainTender).not.toHaveBeenCalled();
  });
});

describe("what is taken from the caller, and what is not", () => {
  it("records the id as a bigint against this build's chain and registry", async () => {
    expect(await recordPublishedRfqAction(input)).toEqual({ ok: true });
    expect(recordChainTender).toHaveBeenCalledWith("user-row", "org-row", {
      requestId: input.requestId,
      chainNamespace: "eip155",
      chainId: CHAIN_ID,
      registry: v2.QualifiedRFQRegistryV2,
      rfqId: 7n,
      tenderId: 7n,
      txHash: input.txHash,
    });
  });

  it("ignores a registry or chain the caller tries to supply", async () => {
    await recordPublishedRfqAction({
      ...input,
      // Not part of RecordInput; a crafted call would send it anyway.
      ...({ registry: "0x000000000000000000000000000000000000beef", chainId: 1 } as object),
    });
    const [, , link] = recordChainTender.mock.calls[0];
    expect(link.registry).toBe(v2.QualifiedRFQRegistryV2);
    expect(link.chainId).toBe(CHAIN_ID);
  });

  it("keeps a uint256 id exact rather than rounding it through a double", async () => {
    const huge = (1n << 255n) + 12345n;
    await recordPublishedRfqAction({ ...input, rfqId: huge.toString(), tenderId: huge.toString() });
    const [, , link] = recordChainTender.mock.calls[0];
    expect(link.rfqId).toBe(huge);
    expect(link.tenderId).toBe(huge);
  });

  it("records no qualification period for an ungated tender", async () => {
    await recordPublishedRfqAction({ ...input, tenderId: null });
    const [, , link] = recordChainTender.mock.calls[0];
    expect(link.tenderId).toBeNull();
  });
});

describe("malformed input is refused before the database sees it", () => {
  it("refuses an id that is not digits, including a decimal or a hex id", async () => {
    for (const rfqId of ["", "7.0", "0x7", "-1", "7e3", " 7"]) {
      expect((await recordPublishedRfqAction({ ...input, rfqId })).ok).toBe(false);
    }
    expect(recordChainTender).not.toHaveBeenCalled();
  });

  it("refuses something that is not a transaction hash", async () => {
    expect((await recordPublishedRfqAction({ ...input, txHash: "0xabc" })).ok).toBe(false);
    expect(recordChainTender).not.toHaveBeenCalled();
  });

  it("refuses something that is not a manifest root", async () => {
    for (const manifestRoot of ["", "0x", ROOT.slice(0, -2), `${ROOT}cd`, "not a root"]) {
      expect((await recordPublishedRfqAction({ ...input, manifestRoot })).ok).toBe(false);
    }
    expect(recordChainTender).not.toHaveBeenCalled();
  });
});

/**
 * The version race, which nothing else in the product would ever notice.
 *
 * `issueAddendum` mints a new version while the publish form sits open, so a tender can escrow
 * money against a superseded root. The transaction has landed by the time this runs, so this does
 * not prevent it — it makes it known, which is the difference between a wrong permanent statement
 * and a wrong permanent statement nobody can discover. `describeBinding` compares a bid against
 * `pack_versions` and never against the chain, and `chain_tenders` has no column for the root.
 */
describe("whether the tender committed to the version that is current now", () => {
  it("says nothing when the committed root is still the current version's", async () => {
    expect(await recordPublishedRfqAction(input)).toEqual({ ok: true });
  });

  it("reports a stale commitment, and still reports success", async () => {
    const newer = `0x${"ef".repeat(32)}`;
    packVersions.mockResolvedValue([version(1, ROOT), version(2, newer)]);
    const r = await recordPublishedRfqAction(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Not an error: the money has moved and the link is written. There is nothing to retry.
    expect(recordChainTender).toHaveBeenCalled();
    // Named first, so a run with the check removed reads as "reported clean" rather than as a
    // type error about what `toContain` was handed.
    expect(r.staleCommitment).toBeDefined();
    expect(r.staleCommitment).toContain("version 2");
    expect(r.staleCommitment).toContain(newer);
  });

  it("compares the highest ordinal, not the last row handed back", async () => {
    const newer = `0x${"ef".repeat(32)}`;
    packVersions.mockResolvedValue([version(2, newer), version(1, ROOT)]);
    const r = await recordPublishedRfqAction(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.staleCommitment).toContain("version 2");
  });

  it("does not care how the two roots were cased", async () => {
    packVersions.mockResolvedValue([version(1, ROOT.toUpperCase().replace("0X", "0x"))]);
    const r = await recordPublishedRfqAction(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.staleCommitment).toBeUndefined();
  });

  it("says so rather than staying silent when no version is readable at all", async () => {
    packVersions.mockResolvedValue([]);
    const r = await recordPublishedRfqAction(input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.staleCommitment).toMatch(/could not be read back/);
    // And it does not claim a mismatch, because none was established.
    expect(r.staleCommitment).not.toMatch(/superseded|is now the current one/);
  });

  /**
   * The check runs after the write, so a failure in the check must not be reported as a failure of
   * the write. It was: the comparison sat inside the action's own `try`, so a read that threw after
   * `recordChainTender` had succeeded returned `{ ok: false, "we could not record the link" }` —
   * about a link that was recorded. The client then showed "Published, but not recorded" and a
   * "Record it now" button whose retry hits the unique constraint and refuses. A check that exists
   * to prevent a false statement must not be able to produce one.
   */
  it("does not turn a recorded link into a recording failure when the check itself fails", async () => {
    packVersions.mockRejectedValue(new Error("connection terminated unexpectedly"));
    const r = await recordPublishedRfqAction(input);
    expect(recordChainTender).toHaveBeenCalled();
    // The write happened, so the answer is `ok: true`. Anything else sends the buyer to a button
    // that cannot help them.
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.staleCommitment).toBeDefined();
    expect(r.staleCommitment).toMatch(/could not be read back/);
    // Our failure, not described to the caller.
    expect(r.staleCommitment).not.toContain("connection terminated");
  });

  it("still revalidates the pages when the check fails", async () => {
    packVersions.mockRejectedValue(new Error("down"));
    await recordPublishedRfqAction(input);
    expect(revalidatePath.mock.calls.map(([x]) => x)).toContain("/app/acme/audit");
  });
});

describe("what the caller is told when the write fails", () => {
  it("passes on a ChainTenderError, which is a sentence about this request", async () => {
    recordChainTender.mockRejectedValue(
      new FakeChainTenderError("this request or RFQ is already recorded on that registry"),
    );
    expect(await recordPublishedRfqAction(input)).toEqual({
      ok: false,
      error: "this request or RFQ is already recorded on that registry",
    });
  });

  it("does not describe anything else, and never reports success for a write that did not happen", async () => {
    recordChainTender.mockRejectedValue(new Error("connection terminated unexpectedly"));
    const r = await recordPublishedRfqAction(input);
    expect(r).toEqual({ ok: false, error: "we could not record the link" });
  });

  it("revalidates the request and both audit surfaces once it is recorded", async () => {
    await recordPublishedRfqAction(input);
    const paths = revalidatePath.mock.calls.map(([p]) => p);
    expect(paths).toContain(`/app/acme/requests/${input.requestId}`);
    expect(paths).toContain("/app/acme/audit");
    expect(paths).toContain(`/app/acme/audit/${input.requestId}`);
  });
});
