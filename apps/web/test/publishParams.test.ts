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
  NO_PACK,
  PACK_PAGE_ORIGIN,
  type PublishForm,
  type PublishRequest,
  buildCreateParams,
  currentPackVersion,
  parseUsdc,
  publicPackUri,
  publishRefusal,
  publishable,
  siteOrigin,
} from "../lib/v2/publishParams";

/** What a pack version commits when the tender carries no rubric of its own. */
const STANDARD_RUBRIC_HASH = hashScoringRubric(STANDARD_RUBRIC);
const NOW = 1_800_000_000;

const request: PublishRequest = {
  id: "11111111-1111-1111-1111-111111111111",
  title: "Ten pallets of copier paper",
  type: "RFQ",
  status: "open",
  inviteOnly: true,
};

/**
 * The published pack's closing date, in unix seconds — the one deadline in this system.
 *
 * It is the pack's and not the form's, which is the fix these tests were rewritten for: the buyer
 * used to type a closing date here as well as on the pack page, and the one typed here is the one
 * the contract enforces. `form()` below no longer carries a `bid` field at all.
 */
const PACK_DEADLINE = NOW + 60 * 60;

/** A pack root in the shape `pack_versions` hands one back: 0x and 64 lowercase hex. */
const PACK_ROOT = `0x${"ab".repeat(32)}` as const;
const OTHER_ROOT = `0x${"cd".repeat(32)}` as const;

/** An openly-advertised request, the only kind whose pack page serves anybody. */
const openRequest: PublishRequest = { ...request, inviteOnly: false };

/**
 * An origin, passed explicitly.
 *
 * `NEXT_PUBLIC_SITE_URL` is unset under vitest exactly as it is unset in this repo's
 * `.env.local`, so `PACK_PAGE_ORIGIN` is null here — which is itself one of the two branches under
 * test. Both branches are therefore reached by passing the origin rather than by stubbing an
 * environment variable that is inlined at build time.
 */
const ORIGIN = "https://tenders.example.gov";

const form = (over: Partial<PublishForm> = {}): PublishForm => ({
  budget: "5",
  deadlines: {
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
    pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: publicPackUri(request, ORIGIN) },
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
      pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } },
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
      pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } },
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
  /**
   * THE CRITICAL FINDING, AS AN ASSERTION. The closing date on chain is the published pack's, not a
   * figure typed on the publish form.
   *
   * Before this, `bidDeadline` came from `form.deadlines.bid` while the pack committed to
   * `pack_versions.deadline_at`, and nothing compared them: a buyer could publish a pack closing on
   * the 30th and escrow a tender refusing bids after the 20th. The public pack page printed one
   * date, `RFQBase` enforced the other, and a supplier who relied on the published one paid a
   * deposit to find out. There is one value now, and this is the test that would fail if a second
   * input ever reappeared — `PublishForm` has no field it could come from.
   */
  it("takes the bidding deadline from the pack and not from the form", () => {
    const built = build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.bidDeadline).toBe(BigInt(PACK_DEADLINE));
  });

  /** Two packs with different closing dates give two tenders with different on-chain deadlines. */
  it("follows the pack when the pack's deadline differs", () => {
    const later = PACK_DEADLINE + 86_400;
    const built = build(
      { deadlines: { reveal: toLocalInput(later + 3600), award: toLocalInput(later + 7200) } },
      {
        pack: {
          manifestRoot: PACK_ROOT,
          rubricHash: STANDARD_RUBRIC_HASH,
          ordinal: 2,
          deadlineAt: later,
          address: { uri: null, absent: "invite-only" },
        },
      },
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.bidDeadline).toBe(BigInt(later));
  });

  /**
   * A pack whose closing date has already gone is refused, and the refusal names the instrument
   * that fixes it — which is an addendum on the pack page, because there is no field here.
   */
  it("refuses a pack whose closing date has already passed on chain", () => {
    const built = build(
      {},
      {
        pack: {
          manifestRoot: PACK_ROOT,
          rubricHash: STANDARD_RUBRIC_HASH,
          ordinal: 1,
          deadlineAt: NOW - 60,
          address: { uri: null, absent: "invite-only" },
        },
      },
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/already passed/);
    expect(built.error).toMatch(/addendum/);
  });

  /**
   * A closing date that is not an instant is refused rather than coerced.
   *
   * `checkDeadlines` compares against `chainNow`, and `NaN` compares false both ways — so without
   * this guard it would reach `BigInt(NaN)` and throw inside the component that is mid-publish,
   * instead of becoming a refusal the buyer can read.
   */
  it("refuses a pack deadline that is not an instant, rather than throwing", () => {
    for (const bad of [Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      const built = build(
        {},
        {
          pack: {
            manifestRoot: PACK_ROOT,
            rubricHash: STANDARD_RUBRIC_HASH,
            ordinal: 1,
            deadlineAt: bad,
            address: { uri: null, absent: "invite-only" },
          },
        },
      );
      expect(built.ok, String(bad)).toBe(false);
    }
  });

  it("refuses an out-of-order timetable against the pack's closing date", () => {
    const built = build({
      deadlines: {
        reveal: toLocalInput(PACK_DEADLINE - 600),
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
    expect(p.bidDeadline).toBe(BigInt(PACK_DEADLINE));
    expect(p.revealDeadline).toBe(BigInt(NOW + 7200));
    expect(p.awardDeadline).toBe(BigInt(NOW + 10_800));
    expect(p.bidDeadline < p.revealDeadline && p.revealDeadline < p.awardDeadline).toBe(true);
  });
});

describe("what the on-chain record is made to commit to", () => {
  it("asks for a proposal document only for an RFP", () => {
    expect(build().ok && (build() as { plan: { params: { requiresProposal: boolean } } }).plan.params.requiresProposal).toBe(false);
    const rfp = buildCreateParams({
      request: { ...request, type: "RFP" },
      form: form(),
      policy: { minBuyerStakeBps: 500, minDepositBps: 200 },
      v1Qualifier: null,
      chainNow: NOW,
      pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } },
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

/**
 * The commitment this whole sub-project exists to make.
 *
 * Before the pack existed, `metadataHash` was `hashText("sealedrfq.request.v1\n<id>\n<title>")` and
 * `metadataURI` was the empty string: a tender committed to its own name and to no documents at
 * all. Anyone could have re-typed the pack after bidding opened and nothing on chain would
 * disagree. The manifest root is a commitment with content — the effective documents, the closing
 * date and the rubric, in one hash — so a supplier can prove what it priced and a buyer can prove
 * what it published.
 */
describe("the pack a published tender commits to", () => {
  it("commits the pack's manifest root as the metadata hash", () => {
    const built = build();
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.metadataHash).toBe(PACK_ROOT);
  });

  it("carries the root through unchanged, with no second normalisation", () => {
    // `buildManifest` lowercases once and `pack_versions` stores that form; re-casing it here would
    // be a second boundary with its own opinion, and the root a supplier compares against is the
    // one the database holds.
    const built = build({}, { pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } } });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.metadataHash).toBe(PACK_ROOT);
  });

  it("gives two packs two different commitments", () => {
    const a = build({}, { pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } } });
    const b = build({}, { pack: { manifestRoot: OTHER_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: { uri: null, absent: "invite-only" } } });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.plan.params.metadataHash).not.toBe(b.plan.params.metadataHash);
  });

  it("refuses to publish a tender whose request has no pack", () => {
    // A tender that commits to no documents is the defect this sub-project exists to fix.
    const built = build({}, { pack: null });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.error).toMatch(/document pack/);
  });

  it("refuses a root that is not a 32-byte hash, rather than signing it", () => {
    for (const bad of ["", "0x", PACK_ROOT.slice(0, -2), `${PACK_ROOT}ab`, "not a hash"]) {
      const built = build({}, {
        pack: {
          manifestRoot: bad as `0x${string}`,
          rubricHash: STANDARD_RUBRIC_HASH,
          ordinal: 1,
          deadlineAt: PACK_DEADLINE,
          address: { uri: null, absent: "invite-only" },
        },
      });
      expect(built.ok).toBe(false);
    }
  });

  it("points metadataURI at the published pack", () => {
    const built = build({}, {
      pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address: publicPackUri(openRequest, ORIGIN) },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.metadataURI).toMatch(/\/tender\//);
  });

  it("publishes an absolute url, because a chain reader has no idea which host this is", () => {
    const address = publicPackUri(openRequest, ORIGIN);
    expect(address.uri).toBe(`${ORIGIN}/tender/${openRequest.id}`);
    // The whole point: a stranger reading `RFQCreated` can paste this into a browser.
    expect(new URL(address.uri as string).protocol).toMatch(/^https?:$/);
  });

  it("publishes no url for a tender whose pack page serves nobody", () => {
    /*
     * `app.pack_is_public` (migration 0026) admits a pack to a reader with no account only when the
     * request is not invite-only AND a version is published. `invite_only` defaults to true, so for
     * an invite-only tender `/tender/<id>` is a 404 for everyone — including an invited supplier
     * holding an account, because that route is gated on openness and not on invitation. A 404 is
     * also the answer that route gives for a tender that does not exist, so an on-chain url
     * resolving to one would say "no such tender" about a tender that is real and published.
     * The root is the commitment; the url is a convenience, and an unresolvable convenience is
     * worse than an honestly absent one.
     */
    expect(publicPackUri(request, ORIGIN)).toEqual({ uri: null, absent: "invite-only" });
    const built = build({ invitees: "", publishPublicly: true });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.metadataURI).toBe("");
    // And the commitment is made anyway, which is the half that is not a convenience.
    expect(built.plan.params.metadataHash).toBe(PACK_ROOT);
  });

  it("does not confuse the on-chain invite list with the workspace's", () => {
    // Publishing a workspace-invite-only request as an open on-chain tender does not make its pack
    // page serve anybody: 0026 reads `requests.invite_only`, which that tick does not change.
    expect(publicPackUri({ ...request, inviteOnly: true }, ORIGIN).uri).toBeNull();
  });
});

/**
 * An unset origin takes the same honest-silence path as an invite-only tender.
 *
 * `layout.tsx` falls back to `https://www.sealedrfq.com` for `metadataBase`, and for an Open Graph
 * origin that is the right trade — a wrong one is a bad preview card, fixed by a redeploy. This
 * field is immutable contract storage attached to escrowed money, and a build with no configured
 * origin (this repo today) would otherwise commit a url to a host where that tender does not
 * exist, which is the same false "no such tender" statement the invite-only branch exists to
 * avoid. So the variable is shared with `metadataBase` and its tolerance is not.
 */
describe("the origin a pack url is built on", () => {
  it("is whatever the guard returns, with no fallback bolted on afterwards", () => {
    /*
     * Written against the composition rather than against the ambient environment, so it holds
     * whether or not whoever runs this has the variable set — and it fails the moment a `??` is
     * added between the guard and the constant, which is the one mistake that would put a guessed
     * host back on the publish path.
     */
    expect(PACK_PAGE_ORIGIN).toBe(siteOrigin(process.env.NEXT_PUBLIC_SITE_URL));
  });

  it("is null when nothing configured one, rather than a guessed host", () => {
    expect(siteOrigin(undefined)).toBeNull();
    expect(siteOrigin("")).toBeNull();
    expect(siteOrigin("   ")).toBeNull();
  });

  it("refuses a value that is not an http origin rather than concatenating it", () => {
    for (const bad of ["sealedrfq.com", "ftp://sealedrfq.com", "javascript:alert(1)", "/tender"]) {
      expect(siteOrigin(bad)).toBeNull();
    }
  });

  it("refuses a scheme the parser would repair into something plausible", () => {
    // Both parse — the WHATWG parser is forgiving about special schemes — and both come from a
    // deployer who mistyped. `https:/x.com` becomes `https://x.com/` and `http:example.com`
    // becomes `http://example.com/`, which is a guess, and a guess in immutable storage is the one
    // thing this function exists not to make.
    expect(siteOrigin("https:/tenders.example.gov")).toBeNull();
    expect(siteOrigin("http:tenders.example.gov")).toBeNull();
    expect(siteOrigin("https:")).toBeNull();
  });

  it("refuses credentials rather than publishing them permanently", () => {
    // `href` keeps `user:secret@`, so this would put a password on a public chain for ever.
    expect(siteOrigin("https://user:secret@tenders.example.gov")).toBeNull();
    expect(siteOrigin("https://user@tenders.example.gov")).toBeNull();
  });

  it("refuses a query or a fragment, which the joined path would land inside", () => {
    // `https://x.gov?a=1` + `/tender/<id>` is `https://x.gov?a=1/tender/<id>`: the request id ends
    // up inside a query string and the path is `/`.
    expect(siteOrigin("https://tenders.example.gov?a=1")).toBeNull();
    expect(siteOrigin("https://tenders.example.gov/base?a=1")).toBeNull();
    expect(siteOrigin("https://tenders.example.gov#frag")).toBeNull();
  });

  it("refuses embedded whitespace and control characters, which the parser deletes in silence", () => {
    // `new URL("https://x.gov/a\nb")` is `https://x.gov/ab` with no complaint, so a value with a
    // stray newline would be published as a different url than the one that was configured.
    expect(siteOrigin("https://tenders.example.gov/a\nb")).toBeNull();
    expect(siteOrigin("https://tenders.example.gov/a b")).toBeNull();
    expect(siteOrigin("https://tenders.example.gov/a\tb")).toBeNull();
    expect(siteOrigin("https://tenders\u0000.example.gov")).toBeNull();
  });

  it("publishes the normalised form, not the string it was handed", () => {
    // Rebuilt from the parsed parts: host lower-cased, a default port dropped. The same
    // deployment configured two ways must not put two different urls on a chain.
    expect(siteOrigin("https://Tenders.Example.GOV")).toBe("https://tenders.example.gov");
    expect(siteOrigin("https://tenders.example.gov:443")).toBe("https://tenders.example.gov");
    expect(siteOrigin("http://tenders.example.gov:80/base/")).toBe(
      "http://tenders.example.gov/base",
    );
    // A non-default port is part of the origin and stays.
    expect(siteOrigin("https://tenders.example.gov:8443")).toBe("https://tenders.example.gov:8443");
  });

  it("takes a configured origin, and does not double the path separator", () => {
    expect(siteOrigin("https://tenders.example.gov")).toBe("https://tenders.example.gov");
    expect(siteOrigin("https://tenders.example.gov/")).toBe("https://tenders.example.gov");
    expect(siteOrigin("  https://tenders.example.gov//  ")).toBe("https://tenders.example.gov");
    // A base path is kept: dropping it would point the url at a host that serves something else.
    expect(siteOrigin("https://example.gov/procurement")).toBe("https://example.gov/procurement");
  });

  it("publishes no url when no origin is configured, and commits the root anyway", () => {
    const address = publicPackUri(openRequest, null);
    expect(address).toEqual({ uri: null, absent: "origin-unset" });
    const built = build({}, {
      request: openRequest,
      pack: { manifestRoot: PACK_ROOT, rubricHash: STANDARD_RUBRIC_HASH, ordinal: 1, deadlineAt: PACK_DEADLINE, address },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.plan.params.metadataURI).toBe("");
    expect(built.plan.params.metadataHash).toBe(PACK_ROOT);
  });

  it("names the cause, so the page never tells a buyer the wrong one", () => {
    // Two causes, one empty string on chain. A page deriving the cause from `""` would say
    // "invite-only" about a build that simply has no configured address.
    expect(publicPackUri(request, null).absent).toBe("invite-only");
    expect(publicPackUri(openRequest, null).absent).toBe("origin-unset");
    expect(publicPackUri(openRequest, ORIGIN).absent).toBeUndefined();
  });
});

/**
 * Which version a tender commits to.
 *
 * Of every rule the publish path applies, this is the one whose failure is silent and permanent: a
 * tender committing to a superseded root looks exactly like one committing to the right root, and
 * nothing in the product compares the chain against `pack_versions`. It was written inline in a
 * page, where no test could reach it, which is why it is a function.
 */
describe("the pack version a tender commits to", () => {
  it("is the highest ordinal, whatever order the rows arrive in", () => {
    const rows = [{ ordinal: 2 }, { ordinal: 5 }, { ordinal: 3 }];
    expect(currentPackVersion(rows)).toEqual({ ordinal: 5 });
    expect(currentPackVersion([...rows].reverse())).toEqual({ ordinal: 5 });
  });

  it("is not the last row, which is only the highest because of an ORDER BY elsewhere", () => {
    // `packVersions` orders by ordinal today. The commitment must not depend on a clause in
    // another package staying as it is.
    expect(currentPackVersion([{ ordinal: 9 }, { ordinal: 1 }])).toEqual({ ordinal: 9 });
  });

  it("is null for a request with no published version, which is the refusal's trigger", () => {
    expect(currentPackVersion([])).toBeNull();
  });

  it("keeps the whole row, not just the ordinal", () => {
    expect(currentPackVersion([{ ordinal: 1, manifestRoot: PACK_ROOT }])).toEqual({
      ordinal: 1,
      manifestRoot: PACK_ROOT,
    });
  });
});

/**
 * Which refusal applies, and therefore which way out the page offers.
 *
 * This was decided in three places that disagreed. The publish page asked only "is the pack
 * missing?" before rendering "assemble and publish the document pack" with a link — above a
 * control refusing because the request was an RFI, which never needs a pack and will never be
 * published at all. A reason, not just a sentence, so the page can ask whether the missing pack is
 * the operative refusal.
 */
describe("which refusal a buyer is shown", () => {
  const refuse = (over: Partial<Parameters<typeof publishRefusal>[0]> = {}) =>
    publishRefusal({ request, republishedAs: null, hasPack: true, ...over });

  it("admits a publishable request with a pack", () => {
    expect(refuse()).toBeNull();
  });

  it("names the missing pack, with the sentence buildCreateParams also uses", () => {
    expect(refuse({ hasPack: false })).toEqual({ reason: "no-pack", error: NO_PACK });
  });

  it("tells an RFI that it binds nobody, and does not send it to build a pack", () => {
    const r = refuse({ request: { ...request, type: "RFI" }, hasPack: false });
    expect(r?.reason).toBe("unpublishable");
    expect(r?.error).toMatch(/binds nobody/);
  });

  it("tells a draft it is a draft, and does not send it to build a pack", () => {
    const r = refuse({ request: { ...request, status: "draft" }, hasPack: false });
    expect(r?.reason).toBe("unpublishable");
    expect(r?.error).toMatch(/Only an open request/);
  });

  it("puts an existing tender on this registry above everything else", () => {
    const r = refuse({ republishedAs: "42", request: { ...request, type: "RFI" }, hasPack: false });
    expect(r?.reason).toBe("republished");
    expect(r?.error).toContain("RFQ 42");
  });
});
