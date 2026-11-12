/**
 * What the publish flow refuses before a wallet is ever opened, and the two arithmetic mistakes
 * that would be expensive rather than annoying: a budget read as ether, and a uint256 read as a
 * number.
 *
 * None of this needs a chain. The policy floors, the V1 qualifier's address and chain time are all
 * arguments, which is what makes them testable — the same shape `packages/concordium/src/verifyAgent.ts`
 * uses for its client.
 */
import { describe, expect, it } from "vitest";
import { STANDARD_RUBRIC, hashScoringRubric } from "@sealedrfq/shared";
import { hashText } from "@/lib/docHash";
import { parseEther } from "viem";
import { toLocalInput } from "../lib/deadlines";
import {
  type PublishForm,
  type PublishRequest,
  buildCreateParams,
  parseUsdc,
  publishable,
  requestCommitment,
} from "../lib/v2/publishParams";

const NOW = 1_800_000_000;

const request: PublishRequest = {
  id: "11111111-1111-1111-1111-111111111111",
  title: "Ten pallets of copier paper",
  type: "RFQ",
  status: "open",
  inviteOnly: true,
};

const form = (over: Partial<PublishForm> = {}): PublishForm => ({
  budget: "5",
  deadlines: {
    bid: toLocalInput(NOW + 3600),
    reveal: toLocalInput(NOW + 7200),
    award: toLocalInput(NOW + 10_800),
  },
  deliveryWindowSeconds: 86_400,
  acceptanceWindowSeconds: 3600,
  invitees: "0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae",
  concordiumGate: true,
  publishPublicly: false,
  ...over,
});

const build = (over: Partial<PublishForm> = {}, extra?: Partial<Parameters<typeof buildCreateParams>[0]>) =>
  buildCreateParams({
    request,
    form: form(over),
    policy: { minBuyerStakeBps: 500, minDepositBps: 200 },
    v1Qualifier: null,
    chainNow: NOW,
    ...extra,
  });

describe("USDC is six decimals, and never ether", () => {
  it("reads a plain figure as 6-decimal integer USDC", () => {
    expect(parseUsdc("5")).toBe(5_000_000n);
    expect(parseUsdc("0.000001")).toBe(1n);
    expect(parseUsdc("1234.5")).toBe(1_234_500_000n);
  });

  it("is a million times smaller than the same figure read as ether", () => {
    // The bug this guards: parseEther("5") escrows 5e18 units of a 6-decimal token.
    expect(parseEther("5") / (parseUsdc("5") as bigint)).toBe(1_000_000_000_000n);
  });

  it("refuses a seventh decimal rather than silently dropping it", () => {
    expect(parseUsdc("1.0000001")).toBeNull();
  });

  it("refuses zero, a negative, exponent notation and a uint128 overflow", () => {
    expect(parseUsdc("0")).toBeNull();
    expect(parseUsdc("-1")).toBeNull();
    expect(parseUsdc("1e6")).toBeNull();
    expect(parseUsdc("1".repeat(40))).toBeNull();
  });
});

describe("which requests are published at all", () => {
  it("refuses an RFI, whose answers bound nobody", () => {
    expect(publishable({ ...request, type: "RFI" })).toMatch(/binds nobody/);
  });

  it("refuses a draft, a closed and a converted request", () => {
    for (const status of ["draft", "closed", "converted", "cancelled"]) {
      expect(publishable({ ...request, status })).toMatch(/Only an open request/);
    }
  });

  it("accepts an open RFQ and an open RFP", () => {
    expect(publishable(request)).toBeNull();
    expect(publishable({ ...request, type: "RFP" })).toBeNull();
  });
});

describe("the escrow a buyer is asked to sign for", () => {
  it("is the budget plus the stake the policy floor implies, in integer USDC", () => {
    const built = build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.budget).toBe(5_000_000n);
    // 500 bps of 5 USDC.
    expect(built.plan.stake).toBe(250_000n);
    expect(built.plan.escrow).toBe(5_250_000n);
    expect(built.plan.params.buyerStakeBps).toBe(500);
    // 200 bps of 5 USDC, the policy's deposit floor as a share of the budget.
    expect(built.plan.deposit).toBe(100_000n);
    expect(built.plan.params.depositAmount).toBe(100_000n);
  });

  it("never offers a zero deposit, which the contract refuses outright", () => {
    const built = buildCreateParams({
      request,
      form: form({ budget: "0.000001" }),
      // A floor that rounds away on a one-unit budget.
      policy: { minBuyerStakeBps: 500, minDepositBps: 200 },
      v1Qualifier: null,
      chainNow: NOW,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.deposit).toBe(1n);
  });

  it("refuses a policy whose stake floor the registry would reject", () => {
    const built = buildCreateParams({
      request,
      form: form(),
      policy: { minBuyerStakeBps: 6000, minDepositBps: 200 },
      v1Qualifier: null,
      chainNow: NOW,
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/above 50%/);
  });
});

describe("the two gates, each only where it works", () => {
  it("leaves the V1 flag off when the deployment has no V1 qualifier", () => {
    const built = build({ concordiumGate: true });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    // Asking for it without the hook reverts the creation with QualifierNotSet.
    expect(built.plan.params.requiresQualification).toBe(false);
    // V2's gate is the second transaction, and the plan says one follows.
    expect(built.plan.gate).toBe(true);
  });

  it("sets the V1 flag as well when a V1 qualifier is configured", () => {
    const built = build({ concordiumGate: true }, { v1Qualifier: "0x00000000000000000000000000000000000000aa" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.requiresQualification).toBe(true);
  });

  it("asks for neither when the buyer did not", () => {
    const built = build({ concordiumGate: false }, { v1Qualifier: "0x00000000000000000000000000000000000000aa" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.requiresQualification).toBe(false);
    expect(built.plan.gate).toBe(false);
  });

  it("treats the zero address as no qualifier, not as one", () => {
    const built = build({}, { v1Qualifier: "0x0000000000000000000000000000000000000000" });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.requiresQualification).toBe(false);
  });
});

describe("invitations, which are a different list from the workspace's", () => {
  it("de-duplicates and lowercases, and reports an invite-only tender", () => {
    const built = build({
      invitees: "0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae\n0x54812EFCB8633224EDC32A268A7D580E0ABFB9AE, 0x000000000000000000000000000000000000dEaD",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.invitees).toEqual([
      "0x54812efcb8633224edc32a268a7d580e0abfb9ae",
      "0x000000000000000000000000000000000000dead",
    ]);
    expect(built.plan.isPublic).toBe(false);
  });

  it("will not quietly publish an invite-only request as a public tender", () => {
    const built = build({ invitees: "" });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/any address may bid on/);
  });

  it("publishes it publicly when that is confirmed, and says so in the plan", () => {
    const built = build({ invitees: "", publishPublicly: true });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.invitees).toEqual([]);
    expect(built.plan.isPublic).toBe(true);
  });

  it("quotes back a token that is not an address rather than dropping it", () => {
    const built = build({ invitees: "0xdead acme-ltd" });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toContain("acme-ltd");
  });

  it("refuses more invitees than the contract takes at creation", () => {
    const many = Array.from(
      { length: 51 },
      (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`,
    ).join("\n");
    const built = build({ invitees: many });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/at most 50/);
  });
});

describe("deadlines and windows, checked against chain time", () => {
  it("refuses a bidding deadline already past on chain", () => {
    const built = build({
      deadlines: {
        bid: toLocalInput(NOW - 60),
        reveal: toLocalInput(NOW + 7200),
        award: toLocalInput(NOW + 10_800),
      },
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/must close in the future/);
  });

  it("refuses an out-of-order timetable", () => {
    const built = build({
      deadlines: {
        bid: toLocalInput(NOW + 7200),
        reveal: toLocalInput(NOW + 3600),
        award: toLocalInput(NOW + 10_800),
      },
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/after bidding/);
  });

  it("refuses windows below the contract's floors", () => {
    expect(build({ deliveryWindowSeconds: 299 }).ok).toBe(false);
    expect(build({ acceptanceWindowSeconds: 59 }).ok).toBe(false);
  });

  it("passes the deadlines through as unix seconds in the contract's order", () => {
    const built = build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const p = built.plan.params;
    expect(p.bidDeadline).toBe(BigInt(NOW + 3600));
    expect(p.revealDeadline).toBe(BigInt(NOW + 7200));
    expect(p.awardDeadline).toBe(BigInt(NOW + 10_800));
    expect(p.bidDeadline < p.revealDeadline && p.revealDeadline < p.awardDeadline).toBe(true);
  });
});

describe("what the on-chain record is made to commit to", () => {
  it("names this request, so two requests never share a metadata hash", () => {
    const a = build();
    const b = buildCreateParams({
      request: { ...request, id: "22222222-2222-2222-2222-222222222222" },
      form: form(),
      policy: { minBuyerStakeBps: 500, minDepositBps: 200 },
      v1Qualifier: null,
      chainNow: NOW,
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.plan.params.metadataHash).not.toBe(b.plan.params.metadataHash);
    expect(requestCommitment(request.id, request.title)).toContain(request.id);
  });

  it("asks for a proposal document only for an RFP", () => {
    expect(build().ok && (build() as { plan: { params: { requiresProposal: boolean } } }).plan.params.requiresProposal).toBe(false);
    const rfp = buildCreateParams({
      request: { ...request, type: "RFP" },
      form: form(),
      policy: { minBuyerStakeBps: 500, minDepositBps: 200 },
      v1Qualifier: null,
      chainNow: NOW,
    });
    expect(rfp.ok).toBe(true);
    if (!rfp.ok) return;
    expect(rfp.plan.params.requiresProposal).toBe(true);
  });

  it("publishes sealed, with milestones summing to 100%", () => {
    const built = build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.bidMode).toBe(0);
    expect(built.plan.params.milestoneBps.reduce((a, b) => a + b, 0)).toBe(10_000);
  });
});

/**
 * The hash a tender commits to has to be the one the evaluator checks against.
 *
 * This is the whole award path in one assertion. The evaluator hashes the criteria it scored with
 * and compares against the tender's `rubricHash`; when they differ it reports `verified: false`,
 * recommends nobody, and `RFQRegistry.award` then reverts on the missing attestation. The publish
 * flow used to commit `hashText("sealedrfq.rubric.absent.v1\n" + requestId)`, which nothing could
 * ever reproduce, so every tender this application published was unawardable from the moment it
 * was created — bid on, revealed, and then stuck with no exit but `closeNoAward`.
 */
describe("the rubric a published tender commits to", () => {
  it("is the hash of the criteria the scorer actually applies", () => {
    const r = build({ budget: "3" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.params.rubricHash).toBe(hashScoringRubric(STANDARD_RUBRIC));
  });

  it("is not a placeholder nothing can reproduce", () => {
    const r = build({ budget: "3" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The old value, named by its shape: any hash of a per-request string is unreproducible by a
    // scorer that holds only the criteria.
    expect(r.plan.params.rubricHash).not.toBe(hashText(`sealedrfq.rubric.absent.v1\n${request.id}`));
  });

  it("does not depend on which request it came from", () => {
    // Two tenders scored against the same criteria must carry the same commitment; a hash that
    // varied per request is exactly what made verification impossible.
    const a = build({ budget: "3" });
    const b = build({ budget: "3" }, {
      request: { ...request, id: "99999999-9999-4999-8999-999999999999" },
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.plan.params.rubricHash).toBe(a.plan.params.rubricHash);
  });

  it("totals 100, or the weights do not mean what they say", () => {
    const { price, delivery, quality } = STANDARD_RUBRIC;
    expect(price + delivery + quality).toBe(100);
  });
});
