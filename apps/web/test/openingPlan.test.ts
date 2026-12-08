import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import type { Phase } from "../lib/rfq";
import {
  type OpenedBid,
  type TenderState,
  depositsHeld,
  phaseSays,
  recommendationOf,
} from "../lib/v2/opening";
import { type OpeningFacts, cancellable, openingPlan, unawardable } from "../lib/v2/openingPlan";

/**
 * The opening surface's judgment, tested where it is cheap.
 *
 * WHY THIS FILE IS WORTH ITS LENGTH. Every state it asserts costs real money and real time to
 * reach on chain: the fixture that produced one tender in each phase took about twenty-five minutes
 * of Arc's own clock and some 4.3 USDC, and the phases cannot be warped — `arcEvidence.ts` pins the
 * V2 contracts to testnet, so the one chain whose clock could be moved cannot drive these surfaces
 * at all. A regression in this logic would therefore be found by a person noticing a wrong sentence
 * on a tender that will not come back. Here each state is a dictionary literal.
 *
 * WHAT IS ASSERTED IS THE DECISION AND NOT THE PROSE. The tests check which sections appear and
 * which controls are offered, plus the few sentences that carry a fact a reader would act on
 * wrongly if it were missing. Asserting whole paragraphs would make this file a copy of the other
 * one, and a test that must be edited whenever the wording improves teaches an author to edit the
 * test rather than to think.
 */

const BASE: OpeningFacts = {
  phase: "Award",
  statusOpen: true,
  commitCount: 2,
  revealCount: 2,
  minRevealedBids: 2,
  depositsHeld: 0,
  recommendation: "none",
};

const facts = (over: Partial<OpeningFacts> = {}): OpeningFacts => ({ ...BASE, ...over });

const ALL_PHASES: Phase[] = [
  "None",
  "Bidding",
  "Reveal",
  "Award",
  "Awarded",
  "NoAward",
  "Cancelled",
];

describe("openingPlan: every phase answers", () => {
  it("gives every phase a heading and a sentence", () => {
    for (const phase of ALL_PHASES) {
      const plan = openingPlan(facts({ phase }));
      expect(plan.heading, phase).toBeTruthy();
      expect(plan.say.length, phase).toBeGreaterThan(40);
    }
  });

  it("offers no control in a phase where none can succeed", () => {
    // BASE has two sealed commitments, which is what makes this vacuously true of Bidding and
    // Reveal: with bids in, there is nothing to award yet, nothing closable and nothing to settle,
    // and the registry refuses a cancellation. The zero-commitment case is the next describe block
    // and is the one state in these two phases with anything to do.
    for (const phase of ["None", "Bidding", "Reveal", "Cancelled"] as Phase[]) {
      expect(openingPlan(facts({ phase })).offers, phase).toEqual([]);
    }
  });

  it("never offers a sealed-bid reading before bidding closes", () => {
    expect(openingPlan(facts({ phase: "Bidding" })).shows).not.toContain("revealed-bids");
    expect(openingPlan(facts({ phase: "Reveal" })).shows).toContain("revealed-bids");
  });

  /**
   * `app.bid_bindings_at_opening` returns NO ROWS until the pack's own closing date has passed —
   * deliberately, so that "this tender is still open" cannot become a readable signal to somebody
   * holding a uuid. A bindings panel rendered during Bidding would therefore print "no bid recorded
   * which documents it answered", which reads as a finding about the bidders and is a statement
   * about the clock.
   */
  it("shows no bindings panel while bidding is open, where the register answers nothing", () => {
    expect(openingPlan(facts({ phase: "Bidding" })).shows).not.toContain("bindings");
    expect(openingPlan(facts({ phase: "Reveal" })).shows).toContain("bindings");
  });
});

describe("openingPlan: the Award phase", () => {
  it("asks for an evaluation when there is none, and does not offer the award", () => {
    const plan = openingPlan(facts({ recommendation: "none" }));
    expect(plan.offers).toEqual(["evaluate"]);
    expect(plan.shows).toContain("recommendation");
  });

  it("offers the award once a recommendation names a winner", () => {
    expect(openingPlan(facts({ recommendation: "winner" })).offers).toEqual(["award"]);
  });

  it("offers neither when the evaluation recommends nobody", () => {
    // Re-evaluating is not the remedy and neither is awarding: `award` needs an anchored hash
    // naming a winner, and this evaluation does not provide one. Offering "evaluate" here would
    // invite a buyer to spend the agent's gas re-deriving the same answer.
    expect(openingPlan(facts({ recommendation: "no-winner" })).offers).toEqual([]);
  });

  /**
   * THE REGRESSION THIS TEST EXISTS FOR. An Award-phase tender with too few reveals is unawardable
   * — `ProcurementPolicy.checkAward` refuses it — so a surface that offered the award on the phase
   * alone would sell a buyer a transaction that reverts and costs them gas to learn it.
   */
  it("offers the close and not the award when too few bids were opened", () => {
    const plan = openingPlan(
      facts({ revealCount: 1, minRevealedBids: 2, recommendation: "winner" }),
    );
    expect(plan.offers).toEqual(["close-no-award"]);
    expect(plan.offers).not.toContain("award");
    expect(plan.shows).toContain("no-award-reason");
    expect(plan.say).toContain("2 opened bids");
  });

  it("says so, rather than claiming awardable, when the policy could not be read", () => {
    const plan = openingPlan(facts({ minRevealedBids: null, recommendation: "winner" }));
    // The award is still offered — the buyer is the buyer and the registry is the authority — but
    // the page does not assert that it will be accepted.
    expect(plan.offers).toEqual(["award"]);
    expect(plan.say).toContain("could not be read");
  });
});

describe("openingPlan: NoAward is two states, not one", () => {
  /**
   * THE DEFECT THIS WHOLE MODULE WAS WRITTEN AROUND, and the one the seeded fixture actually hit.
   * `phase()` is derived from `block.timestamp`; `settleDeposit` reads the STORED status. A tender
   * past its award deadline reports NoAward while its status is still Open, and in that state every
   * settle reverts `WrongPhase` and every deposit reads `Held`. The fixture's deposits all appeared
   * to have gone nowhere until `closeNoAward` was called first.
   */
  it("offers the close, and not the settle, while the stored status is still Open", () => {
    const plan = openingPlan(facts({ phase: "NoAward", statusOpen: true, depositsHeld: 3 }));
    expect(plan.offers).toEqual(["close-no-award"]);
    expect(plan.offers).not.toContain("settle-deposits");
    expect(plan.say).toContain("still Open");
  });

  it("offers the settle once the tender is actually closed", () => {
    const plan = openingPlan(facts({ phase: "NoAward", statusOpen: false, depositsHeld: 3 }));
    expect(plan.offers).toEqual(["settle-deposits"]);
  });

  it("offers nothing once every deposit has settled", () => {
    const plan = openingPlan(facts({ phase: "NoAward", statusOpen: false, depositsHeld: 0 }));
    expect(plan.offers).toEqual([]);
    expect(plan.say).toContain("every");
  });
});

describe("openingPlan: Awarded", () => {
  it("offers the settle only while a deposit is still held", () => {
    expect(
      openingPlan(facts({ phase: "Awarded", statusOpen: false, depositsHeld: 2 })).offers,
    ).toEqual(["settle-deposits"]);
    expect(
      openingPlan(facts({ phase: "Awarded", statusOpen: false, depositsHeld: 0 })).offers,
    ).toEqual([]);
  });

  it("explains why the winner's deposit is not listed as refunded", () => {
    const plan = openingPlan(facts({ phase: "Awarded", statusOpen: false, depositsHeld: 0 }));
    expect(plan.say).toContain("performance stake");
  });
});

describe("unawardable", () => {
  it("is null for an unreadable policy, which is not false", () => {
    expect(unawardable({ revealCount: 0, minRevealedBids: null })).toBeNull();
  });

  it("compares the count with the floor", () => {
    expect(unawardable({ revealCount: 1, minRevealedBids: 2 })).toBe(true);
    expect(unawardable({ revealCount: 2, minRevealedBids: 2 })).toBe(false);
    expect(unawardable({ revealCount: 3, minRevealedBids: 2 })).toBe(false);
  });
});

describe("recommendationOf", () => {
  const HASH = `0x${"ab".repeat(32)}` as Hex;
  const WINNER = `0x${"cd".repeat(10)}` as Hex;

  it("reports none when nothing has been evaluated", () => {
    expect(recommendationOf({ evaluation: { evaluated: false } })).toBe("none");
  });

  it("reports no-winner when the evaluation recommends nobody", () => {
    expect(recommendationOf({ evaluation: { evaluated: true, winner: null } })).toBe("no-winner");
  });

  /**
   * A WINNER WITH NO ANCHOR IS NOT AWARDABLE. `award` passes the evaluation hash and the registry
   * reverts `EvaluationNotAttested` unless an AWARD_RECOMMENDATION is anchored under exactly it, so
   * calling this "winner" would put a button on the page that fails every time it is pressed.
   */
  it("reports no-winner when a winner is named without an anchored hash", () => {
    expect(recommendationOf({ evaluation: { evaluated: true, winner: WINNER } })).toBe("no-winner");
  });

  it("reports winner only with both the winner and the hash", () => {
    expect(
      recommendationOf({ evaluation: { evaluated: true, winner: WINNER, payloadHash: HASH } }),
    ).toBe("winner");
  });
});

describe("depositsHeld", () => {
  const bid = (deposit: OpenedBid["deposit"]): OpenedBid => ({
    bidder: `0x${"11".repeat(20)}` as Hex,
    revealed: true,
    commitHash: `0x${"00".repeat(32)}` as Hex,
    price: 1n,
    deliverySeconds: 0,
    proposalHash: `0x${"00".repeat(32)}` as Hex,
    deposit,
    arrived: "committed",
    binding: null,
  });

  it("counts only the deposits the registry is still holding", () => {
    expect(
      depositsHeld([
        bid("Held"),
        bid("Refunded"),
        bid("Held"),
        bid("RolledOver"),
        bid("Forfeited"),
      ]),
    ).toBe(2);
    expect(depositsHeld([])).toBe(0);
  });
});

describe("phaseSays", () => {
  const state = (phase: Phase, statusOpen = true): TenderState => ({
    rfqId: 4n,
    phase,
    statusOpen,
    bidDeadline: 1,
    revealDeadline: 2,
    awardDeadline: 3,
    chainNow: 4,
  });

  it("gives both audiences a sentence in every phase", () => {
    for (const phase of ALL_PHASES) {
      for (const owner of [true, false]) {
        const say = phaseSays(state(phase), owner);
        expect(say.length, `${phase}/${owner}`).toBeGreaterThan(40);
      }
    }
  });

  /**
   * THE TWO AUDIENCES ARE NOT THE SAME AUDIENCE. The Reveal window is a wait for a buyer and a
   * deadline with a forfeit behind it for a bidder, and one sentence cannot carry both — a supplier
   * shown the buyer's "bidders are opening their bids" has been told nothing about the deposit they
   * are about to lose.
   */
  it("warns the supplier about the forfeit in the reveal window, and does not tell the buyer to act", () => {
    expect(phaseSays(state("Reveal"), false)).toContain("forfeit");
    expect(phaseSays(state("Reveal"), true)).not.toContain("forfeit");
  });

  it("tells a losing bidder their deposit is refundable once awarded", () => {
    expect(phaseSays(state("Awarded", false), false)).toContain("refundable");
  });

  /** The same fork `openingPlan` makes, said in one sentence for a panel rather than a page. */
  it("distinguishes NoAward-with-status-Open from a closed tender, for either audience", () => {
    for (const owner of [true, false]) {
      expect(phaseSays(state("NoAward", true), owner)).toContain("still held");
      expect(phaseSays(state("NoAward", false), owner)).toContain("Closed with no award");
    }
  });

  it("says nothing about the request when the registry holds no tender", () => {
    expect(phaseSays(state("None"), true)).toContain("not about this request");
  });
});

describe("cancelRFQ: withdrawing a tender nobody has bid on", () => {
  /**
   * THE CONTRACT'S TEST, WHICH IS NOT A PHASE TEST. `cancelRFQ` reverts `CannotCancel` unless
   * `status == Open && commitCount == 0`, and looks at the phase not at all. `cancellable` is
   * therefore about the stored status and the count, and the plan decides separately where to offer
   * it — a narrower question, answered in the plan's own docstring.
   */
  it("is the stored status and the commitment count and nothing else", () => {
    expect(cancellable({ statusOpen: true, commitCount: 0 })).toBe(true);
    // One sealed bid closes the window permanently: somebody has paid a deposit to be in this
    // tender, and a buyer may not make that cost retrospective by withdrawing.
    expect(cancellable({ statusOpen: true, commitCount: 1 })).toBe(false);
    // Already awarded, closed or cancelled. The registry refuses it whatever the count says.
    expect(cancellable({ statusOpen: false, commitCount: 0 })).toBe(false);
  });

  it("is offered while bidding is open and nothing has been sealed", () => {
    const plan = openingPlan(facts({ phase: "Bidding", commitCount: 0, revealCount: 0 }));
    expect(plan.offers).toEqual(["cancel-tender"]);
    // And the sentence says what shuts the window, because nothing else on the page will.
    expect(plan.say).toContain("sealed");
  });

  /**
   * THE GAP THIS FILLS, AND THE REASON IT IS NOT ONLY A BIDDING-PHASE CONTROL. `closeNoAward` wants
   * the reveal deadline past before it will do anything, so between the bid deadline and the reveal
   * deadline a tender that attracted no bids at all has no instrument: the buyer's budget and stake
   * sit escrowed with nothing to wait for. Withdrawing is the only transaction the registry will
   * accept there, and a buyer who is not told that simply waits.
   */
  it("is offered through the reveal window when the tender drew no bids", () => {
    const plan = openingPlan(facts({ phase: "Reveal", commitCount: 0, revealCount: 0 }));
    expect(plan.offers).toEqual(["cancel-tender"]);
    expect(plan.say).toContain("nothing was sealed");
  });

  it("is not offered once a bid has been sealed, in either window", () => {
    for (const phase of ["Bidding", "Reveal"] as Phase[]) {
      expect(openingPlan(facts({ phase, commitCount: 1 })).offers, phase).not.toContain(
        "cancel-tender",
      );
    }
  });

  /**
   * NOT OFFERED ALONGSIDE `closeNoAward`, which is a judgment rather than a transcription of the
   * contract — the registry would accept a cancellation in the Award phase with no commitments.
   * Past the reveal deadline the tender is already unawardable, so the close is available and
   * releases exactly the same money; two buttons with one financial outcome and two different
   * public records, in a state where one record is plainly the right one, is a worse surface. A
   * tender that went to market and attracted nothing was not withdrawn.
   */
  it("defers to the close once the tender is unawardable rather than offering both", () => {
    for (const phase of ["Award", "NoAward"] as Phase[]) {
      const plan = openingPlan(facts({ phase, commitCount: 0, revealCount: 0, statusOpen: true }));
      expect(plan.offers, phase).toContain("close-no-award");
      expect(plan.offers, phase).not.toContain("cancel-tender");
    }
  });
});
