import { describe, expect, it } from "vitest";
import {
  type DeliveryFacts,
  ENGAGEMENT_STATUSES,
  type EngagementStatus,
  deliveryPlan,
} from "../lib/v2/deliveryPlan";

/**
 * The delivery surface's judgment, tested where it is cheap.
 *
 * WHY THIS FILE IS WORTH ITS LENGTH, AND MORE SO THAN THE OPENING'S. Reaching one of these states
 * on a real chain means an award, a funded milestone, a submission, and then waiting out a transit
 * and an inspection window — and some of them are only reachable by NOT acting for the length of a
 * window, which no fixture can hurry. "A rejection whose dispute window has closed" costs an award,
 * a delivery, a rejection and then an acceptance window of real time; here it is a literal.
 *
 * THE STATE IS THREE THINGS READ TOGETHER and that is what these tests exist to pin. The
 * engagement's own status answers almost nothing on its own: `Active` covers awaiting delivery,
 * delivered and waiting on the buyer, and a delivery window that closed with nothing in it. Those
 * three offer disjoint controls, to opposite parties, and the contract tells them apart by
 * `submittedAt` and the clock rather than by any enum.
 *
 * TWO AUDIENCES, ASSERTED AS TWO. A control offered to the wrong party is a transaction that
 * reverts; a sentence written for the wrong party is worse, because it reads as true.
 */

const NOW = 1_800_000_000;
const DAY = 86_400;

const BASE: DeliveryFacts = {
  status: "Active",
  jobStatus: "Funded",
  milestoneCount: 3,
  currentMilestone: 0,
  deliveryDeadline: NOW + DAY,
  submittedAt: 0,
  receivedAt: 0,
  releasesAt: 0,
  disputeDeadline: 0,
  jobExpiresAt: NOW + 10 * DAY,
  transitWindow: 0,
  chainNow: NOW,
  side: "buyer",
  hasCredit: false,
};

const facts = (over: Partial<DeliveryFacts> = {}): DeliveryFacts => ({ ...BASE, ...over });

/** The same state from each side, which is how every claim about audience is checked here. */
const bothSides = (over: Partial<DeliveryFacts> = {}) => ({
  buyer: deliveryPlan(facts({ ...over, side: "buyer" })),
  supplier: deliveryPlan(facts({ ...over, side: "supplier" })),
});

/** Delivered, with the inspection clock set the way the contract would have set it. */
const delivered = (over: Partial<DeliveryFacts> = {}): Partial<DeliveryFacts> => ({
  submittedAt: NOW - DAY,
  releasesAt: NOW + DAY,
  ...over,
});

describe("deliveryPlan: every status answers, to both parties", () => {
  it("gives every status a heading and a sentence for each side", () => {
    for (const status of ENGAGEMENT_STATUSES) {
      for (const side of ["buyer", "supplier"] as const) {
        const plan = deliveryPlan(facts({ status, side }));
        expect(plan.heading, `${status}/${side}`).toBeTruthy();
        expect(plan.say.length, `${status}/${side}`).toBeGreaterThan(40);
      }
    }
  });

  it("shows and offers nothing at all when no engagement exists", () => {
    // Not "an empty engagement" but "no engagement": `getEngagement` answers a zeroed struct for a
    // tender that was never awarded, and every figure in it would read as a real zero.
    const plan = deliveryPlan(facts({ status: "None" }));
    expect(plan.shows).toEqual([]);
    expect(plan.offers).toEqual([]);
  });

  it("offers nothing either side can send once the arbiter holds it", () => {
    const { buyer, supplier } = bothSides({ status: "Disputed", ...delivered() });
    expect(buyer.offers).toEqual([]);
    expect(supplier.offers).toEqual([]);
  });

  it("offers nothing on an engagement that has already settled", () => {
    for (const status of ["Completed", "Resolved", "Abandoned"] as EngagementStatus[]) {
      const { buyer, supplier } = bothSides({ status });
      expect(buyer.offers, status).toEqual([]);
      expect(supplier.offers, status).toEqual([]);
    }
  });
});

describe("Active is four states, not one", () => {
  it("asks the supplier to deliver and offers the buyer only more time", () => {
    const { buyer, supplier } = bothSides();
    expect(supplier.offers).toEqual(["submit"]);
    expect(buyer.offers).toEqual(["extend-delivery"]);
  });

  it("offers no review of a milestone nobody has delivered", () => {
    // `acceptMilestone` and `rejectMilestone` both revert `WrongJobStatus` while `submittedAt` is
    // zero, so offering them here is offering a transaction that cannot succeed.
    const { buyer } = bothSides();
    expect(buyer.offers).not.toContain("accept");
    expect(buyer.offers).not.toContain("reject");
    expect(buyer.offers).not.toContain("auto-release");
  });

  it("shows no deliverable until something has been delivered", () => {
    expect(deliveryPlan(facts()).shows).not.toContain("deliverable");
    expect(deliveryPlan(facts(delivered())).shows).toContain("deliverable");
  });

  /**
   * THE WINDOW CLOSED WITH NOTHING IN IT, which the contract treats differently from every other
   * expiry: `settleExpired` rejects the funded job the moment the DELIVERY deadline passes, without
   * waiting for the job's own expiry, because in that gap the supplier cannot submit and the buyer
   * cannot review for want of a submission — a stretch of time in which nothing was permitted at
   * all. So the settlement is offered here and the extension is not: `extendDelivery` reverts
   * `DeliveryWindowClosed` past the deadline, and an extension granted afterwards would be
   * reopening a forfeiture rather than preventing one.
   */
  it("offers the settlement, and no extension, once the delivery window has closed empty", () => {
    const { buyer, supplier } = bothSides({ chainNow: NOW + 2 * DAY });
    expect(buyer.offers).toEqual(["settle-expired"]);
    expect(supplier.offers).toEqual(["settle-expired"]);
    expect(buyer.offers).not.toContain("extend-delivery");
    expect(supplier.offers).not.toContain("submit");
  });

  it("offers the buyer the review once a delivery is in, and the supplier nothing yet", () => {
    const { buyer, supplier } = bothSides(delivered());
    expect(buyer.offers).toContain("accept");
    expect(buyer.offers).toContain("reject");
    // The supplier has delivered and the buyer's window is still running: there is nothing for
    // them to send, and the page says what they are waiting for rather than offering a button.
    expect(supplier.offers).toEqual([]);
  });

  it("lets anyone release the payment once the inspection window has run", () => {
    const { buyer, supplier } = bothSides(delivered({ releasesAt: NOW - 1 }));
    expect(supplier.offers).toEqual(["auto-release"]);
    expect(buyer.offers).toContain("auto-release");
    // And the buyer's own decision is still offered: accepting records a decision where the
    // release records only their silence.
    expect(buyer.offers).toContain("accept");
  });

  it("also offers the settlement on a delivered job that outlived its own expiry", () => {
    // ERC-8183 expires nothing on a timer — a job sits `Funded` past `expiredAt` until somebody
    // transacts — so this is read from the clock as well as from the status.
    const { supplier } = bothSides(
      delivered({ releasesAt: NOW + DAY, jobExpiresAt: NOW - 1, chainNow: NOW }),
    );
    expect(supplier.offers).toContain("settle-expired");
    const byStatus = bothSides(delivered({ jobStatus: "Expired", jobExpiresAt: 0 }));
    expect(byStatus.supplier.offers).toContain("settle-expired");
  });
});

describe("confirming receipt is offered only where it is not merely a delay", () => {
  /**
   * A JUDGMENT, NOT A TRANSCRIPTION, and the one place this plan is deliberately narrower than the
   * contract. `confirmReceipt` is permitted whenever nothing has been acknowledged yet. But
   * `_releasesAt` runs the inspection clock from `receivedAt` when it is set and from
   * `submittedAt + transitWindow` when it is not — so with a zero transit window, pressing it moves
   * the clock from the submission to a later moment and does nothing else. Offering a buyer a
   * button whose sole effect in that configuration is to postpone the supplier's payment, under a
   * label that reads as a courtesy, is the kind of control the plan exists to refuse.
   */
  it("is offered when something is actually in transit", () => {
    const { buyer } = bothSides(delivered({ transitWindow: 3 * DAY }));
    expect(buyer.offers).toContain("confirm-receipt");
  });

  it("is withheld when there is no transit allowance to shorten", () => {
    const { buyer } = bothSides(delivered({ transitWindow: 0 }));
    expect(buyer.offers).not.toContain("confirm-receipt");
  });

  it("is withheld once receipt has already been acknowledged", () => {
    // `confirmReceipt` reverts `AlreadyReceived` on a second call.
    const { buyer } = bothSides(
      delivered({ transitWindow: 3 * DAY, receivedAt: NOW - 3600, releasesAt: NOW + DAY }),
    );
    expect(buyer.offers).not.toContain("confirm-receipt");
  });

  it("is never offered to the supplier", () => {
    const { supplier } = bothSides(delivered({ transitWindow: 3 * DAY }));
    expect(supplier.offers).not.toContain("confirm-receipt");
  });
});

describe("a rejection, and the window that is the supplier's whole remedy", () => {
  const rejected = (over: Partial<DeliveryFacts> = {}) =>
    bothSides({
      status: "Rejected",
      ...delivered(),
      disputeDeadline: NOW + DAY,
      ...over,
    });

  it("lets only the supplier contest it, and only inside the window", () => {
    const { buyer, supplier } = rejected();
    expect(supplier.offers).toEqual(["raise-dispute"]);
    // `raiseDispute` reverts `NotSupplier` for anybody else, the buyer included.
    expect(buyer.offers).toEqual([]);
  });

  it("becomes a permissionless finalisation once the window has closed", () => {
    const { buyer, supplier } = rejected({ disputeDeadline: NOW - 1 });
    expect(buyer.offers).toEqual(["finalize-rejection"]);
    // Offered to the supplier too, and that is not a mistake: `finalizeRejection` takes it from
    // anyone, and sending it cannot make the supplier worse off than the window closing already
    // did. A control that pretended otherwise would misdescribe who depends on whom here.
    expect(supplier.offers).toEqual(["finalize-rejection"]);
  });

  it("never offers the dispute after the window, nor the finalisation before it", () => {
    expect(rejected().supplier.offers).not.toContain("finalize-rejection");
    expect(rejected({ disputeDeadline: NOW - 1 }).supplier.offers).not.toContain("raise-dispute");
  });

  it("tells the two parties different things about the same rejection", () => {
    const { buyer, supplier } = rejected();
    expect(buyer.say).not.toEqual(supplier.say);
    // The supplier is told the window is theirs alone; the buyer is told what happens if it lapses.
    expect(supplier.say).toContain("only you");
    expect(buyer.say).toContain("escalate");
  });
});

describe("a credit is withdrawable in every state, and only by its owner's side", () => {
  /**
   * WHY THIS IS APPENDED RATHER THAN BRANCHED. `PullPayments` never force-sends: everything decided
   * is credited and its owner withdraws it, so that a recipient the settlement token refuses cannot
   * brick a milestone for everybody else. The consequence is that money already decided can sit
   * unclaimed while the engagement is still running — an accepted milestone's payment, during the
   * next milestone — so a surface that only offered the withdrawal at the end would show a paid
   * milestone as unpaid.
   */
  it("offers the withdrawal in every status but None", () => {
    for (const status of ENGAGEMENT_STATUSES) {
      const plan = deliveryPlan(facts({ status, hasCredit: true, ...delivered() }));
      if (status === "None") {
        expect(plan.offers, status).toEqual([]);
      } else {
        expect(plan.offers, status).toContain("withdraw");
      }
    }
  });

  it("does not offer it to a side the adapter holds nothing for", () => {
    for (const status of ENGAGEMENT_STATUSES) {
      expect(
        deliveryPlan(facts({ status, hasCredit: false, ...delivered() })).offers,
        status,
      ).not.toContain("withdraw");
    }
  });

  it("shows what is credited in every status but None", () => {
    expect(deliveryPlan(facts({ status: "None" })).shows).not.toContain("credits");
    for (const status of ENGAGEMENT_STATUSES.filter((s) => s !== "None")) {
      expect(deliveryPlan(facts({ status })).shows, status).toContain("credits");
    }
  });
});

describe("the sentences carry the facts a reader would act on wrongly without them", () => {
  it("tells the supplier what a missed deadline costs them", () => {
    const { supplier } = bothSides();
    expect(supplier.say).toContain("performance stake");
  });

  it("tells the buyer that silence does not withhold the payment", () => {
    const { buyer } = bothSides(delivered());
    expect(buyer.say).toContain("silence");
  });

  it("says an abandoned stake is capped by the buyer's actual loss, to both parties", () => {
    // The whole substance of `_abandon`: the security offsets a real loss and the surplus returns.
    // A supplier who believed the stake was simply forfeit would price every bid as though it were.
    const { buyer, supplier } = bothSides({ status: "Abandoned" });
    expect(buyer.say).toMatch(/re-procur/);
    expect(supplier.say).toMatch(/re-procur/);
  });

  it("names the milestone it is talking about, one-based", () => {
    expect(deliveryPlan(facts({ currentMilestone: 1, milestoneCount: 3 })).heading).toContain(
      "Milestone 2 of 3",
    );
  });
});
