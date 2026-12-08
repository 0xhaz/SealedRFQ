import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The opening surface: that it loads, and that the writes it introduced live where they claim to.
 *
 * TWO KINDS OF CHECK, AND THEY ARE NOT INTERCHANGEABLE.
 *
 * The first half IMPORTS the modules. This codebase does not render pages in tests, and these are
 * server components reading a chain — but importing them still exercises the whole graph, which is
 * where the failures of a new surface actually are: a server-only module pulled into a `"use
 * client"` file, a circular import, a module that throws while evaluating. `tsc` does not catch any
 * of those, and the first person to find them would otherwise be whoever opened the page.
 *
 * The second half is a TRIPWIRE OVER SOURCE TEXT, the device `test/bidSurface.test.ts` and
 * `test/publicTenderSurface.test.ts` already use here. It is not testing behaviour; it is pinning a
 * structural claim that a later edit could quietly break while every behavioural test still passed.
 * The claim worth pinning is the one this work exists to establish: `award`, `closeNoAward`,
 * `settleDeposit` and `cancelRFQ` are reachable from the application, from exactly one component,
 * and the surface that offers them is the buyer's own.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const AWARD_CONTROLS = "components/workspace/AwardControls.tsx";
const OPENING_PAGE = "app/app/[org]/requests/[id]/opening/page.tsx";
const OPENING_ACTIONS = "app/app/[org]/requests/[id]/opening/actions.ts";
const REQUEST_PAGE = "app/app/[org]/requests/[id]/page.tsx";
/**
 * The shared send-and-check-the-receipt module. It began inside `AwardControls.tsx`; the engagement
 * surface needed the same nine times over, and two copies would have been two places where a
 * reverted receipt could come to be read as a success with only one of them under test. The
 * assertions that used to name `AwardControls.tsx` now name this, which is where the behaviour went.
 */
const TX_SEND = "components/workspace/txSend.tsx";

describe("the opening surface loads", () => {
  it("imports the page, with its client controls and its action", async () => {
    const page = await import("../app/app/[org]/requests/[id]/opening/page");
    expect(typeof page.default).toBe("function");
  });

  it("imports the four write controls", async () => {
    const m = await import("../components/workspace/AwardControls");
    expect(typeof m.AwardTender).toBe("function");
    expect(typeof m.CloseNoAward).toBe("function");
    expect(typeof m.SettleDeposits).toBe("function");
    expect(typeof m.CancelTender).toBe("function");
  });

  it("leaves the buyer's request page importable after being wired to the live phase", async () => {
    const page = await import("../app/app/[org]/requests/[id]/page");
    expect(typeof page.default).toBe("function");
  });
});

describe("the post-award writes have one home", () => {
  /**
   * BEFORE THIS COMPONENT THE APPLICATION COULD NOT AWARD ANYTHING. The complete set of registry
   * writes reachable from the web app was `createRFQWithPermit`, `requireConcordium`, `commitBid`,
   * `commitBidWithPermit`, `placeOpenBid` and `revealBid` — so three of the six phases a tender
   * passes through had no surface at all, and the only way to award, close or settle one was a
   * script or a block explorer. These assertions are what keeps that from silently becoming true
   * again, and what keeps a second copy of these transactions from appearing somewhere else.
   */
  const writes = ["award", "closeNoAward", "settleDeposit", "cancelRFQ"] as const;
  const sources = [
    AWARD_CONTROLS,
    OPENING_PAGE,
    REQUEST_PAGE,
    TX_SEND,
    "components/workspace/DeliveryControls.tsx",
    "components/workspace/CommitBid.tsx",
    "components/workspace/RevealBid.tsx",
    "components/workspace/PublishToArc.tsx",
  ];

  for (const fn of writes) {
    it(`sends ${fn} from ${AWARD_CONTROLS} and nowhere else`, () => {
      const senders = sources.filter((f) => read(f).includes(`functionName: "${fn}"`));
      expect(senders).toEqual([AWARD_CONTROLS]);
    });
  }

  it("awaits each receipt and refuses to read a reverted one as success", () => {
    const src = read(TX_SEND);
    expect(src).toContain("waitForTransactionReceipt");
    // The defect this pins: `writeContractAsync` resolving means the WALLET accepted the
    // transaction. A reverted transaction resolves with a hash and `status: "reverted"`, and a
    // surface that treated the hash as success would tell a buyer their tender was awarded when the
    // registry threw. The fixture hit exactly this against `settleDeposit` and `WrongPhase`.
    expect(src).toContain('receipt.status === "reverted"');
  });

  it("does not let the award or the withdrawal be sent from an account that is not the buyer", () => {
    // Not enforcement — the registry enforces it — but the difference between a refusal a reader
    // can act on and a transaction that reverts after they have paid for it. `cancelRFQ` needs it
    // more than `award` does: the award also accepts an AWARDER, and the cancellation accepts
    // nobody but the buyer.
    const src = read(AWARD_CONTROLS);
    expect(src.match(/wrongAccount\(address, buyer\)/g)).toHaveLength(2);
    // And the comparison itself is case-insensitive, wherever it now lives: a wallet may hand back
    // either spelling and EIP-55 checksumming is not what a contract compares.
    expect(read(TX_SEND)).toContain("connected.toLowerCase() === expected.toLowerCase()");
  });
});

describe("the opening is the buyer's own surface", () => {
  /**
   * ABSENT RATHER THAN REFUSED, which is `getRequest`'s own rule (0026) applied to a page: a
   * supplier reaching this URL must not be able to tell a tender whose bids are worth hiding from a
   * request id that resolves to nothing. The opened prices of a rival's bids are the single most
   * valuable thing in this system to a bidder.
   */
  it("answers notFound for a request this organisation does not own", () => {
    const src = read(OPENING_PAGE);
    expect(src).toContain("request.org_id !== orgId");
    expect(src).toContain("notFound()");
    // And never an authorisation message, which would itself confirm the tender exists.
    expect(src).not.toMatch(/not authoris|not authoriz|permission denied/i);
  });

  it("checks both the administrator role and ownership before asking for an evaluation", () => {
    const src = read(OPENING_ACTIONS);
    expect(src).toContain('has({ role: "org:admin" })');
    expect(src).toContain("request.org_id !== tenant.orgId");
  });

  /**
   * THE RFQ NUMBER IS NOT THE CALLER'S TO CHOOSE. An RFQ number is public — anybody reading the
   * chain has it — so an action that took one would let any caller pick which tender the EVALUATOR
   * key anchors a recommendation on. It takes the workspace's request id, which row-level security
   * resolves, and reads the number from `chain_tenders`.
   */
  it("takes a request id and resolves the RFQ number itself", () => {
    const src = read(OPENING_ACTIONS);
    expect(src).toContain("evaluateTender(requestId: string)");
    expect(src).toContain("chainTendersForRequest");
  });
});

describe("a bid is joined to what it was priced against", () => {
  /**
   * 0039's REASON, PINNED. `bid_bindings.commit_tx` has one sender and that sender is the address
   * the registry recorded the bid under, so the join runs on the chain and this schema still holds
   * no reverse address-to-company index — `orgWallet.ts`'s rule, which exists so that nobody can
   * enumerate a rival's wallets.
   */
  it("resolves the binding's own transaction rather than looking a company up by address", () => {
    const src = read("lib/v2/opening.ts");
    expect(src).toContain("getTransactionReceipt");
    // All three claims checked, and each travelling as itself: a transaction that could not be
    // read, one sent to another contract, and one that reverted are three different findings.
    expect(src).toContain("sentToRegistry");
    expect(src).toContain('receipt.status === "success"');
    expect(src).toContain("b.bidder && b.sentToRegistry && b.succeeded");
    // And no reverse lookup crept in to do the same job through the database.
    expect(src).not.toContain("orgLiveWalletKind");
  });

  /**
   * AN EMPTY REGISTER IS NOT A FINDING ABOUT A BIDDER, which is the same defect this surface
   * already had to fix once in the bindings panel. `bid_bindings_at_opening` returns no rows until
   * the PACK's closing date has passed, which can lag the tender's on-chain bid deadline — so in
   * the reveal window every bid can be unrecorded for a reason that is about the clock.
   */
  it("prints a dash rather than 'not recorded' when the register holds nothing at all", () => {
    expect(read(OPENING_PAGE)).toContain("o.bindings.length === 0 ? (");
  });
});

describe("the live phase reaches the request page", () => {
  /**
   * THE GAP THIS CLOSES. `requests.status` is draft/open/closed/converted/cancelled; the six phases
   * a buyer talks about are derived from `block.timestamp` and exist in no column. Until this, the
   * phase appeared on exactly one page in the product — the supplier's bid page — so a buyer
   * looking at a tender awarded last week saw "open".
   */
  it("reads the phase and renders it as a badge", () => {
    const src = read(REQUEST_PAGE);
    expect(src).toContain("readTenderPhase");
    expect(src).toContain("p-${tender.phase.toLowerCase()}");
  });

  it("offers the opening to the owner and the phase sentence to a supplier", () => {
    const src = read(REQUEST_PAGE);
    expect(src).toContain("phaseSays(tender, true)");
    expect(src).toContain("phaseSays(tender, false)");
  });
});
