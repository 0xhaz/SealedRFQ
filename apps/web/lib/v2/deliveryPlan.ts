/**
 * What the delivery view shows, offers, and says — decided from the state and nothing else.
 *
 * THE SAME DISCIPLINE AS `openingPlan`, AND A HARDER CASE FOR IT. The opening has one actor and
 * seven phases. The engagement has two actors who are each other's counterparty, nine controls,
 * four permissionless transactions, and a state that is not one enum but three things read together:
 * the engagement's status, the ERC-8183 job's status, and the clock. "Can the supplier submit?" is
 * not a question the engagement status answers — Active covers awaiting delivery, delivered and
 * awaiting review, and a delivery window that closed with nothing in it, and those three states
 * offer disjoint sets of controls to opposite parties.
 *
 * SO THE STATE IS ENUMERATED HERE, WHERE IT COSTS NOTHING TO TEST. Reaching "a rejection whose
 * dispute window has closed" on a real chain means an award, a milestone, a submission, a
 * rejection, and then waiting out an acceptance window. In this module it is a literal.
 *
 * TWO AUDIENCES AND NO SHARED SENTENCE. A delivery deadline is a commitment for the supplier and a
 * protection for the buyer; a rejection is a refusal to pay for one and a loss of the payment for
 * the other. `side` picks which, so no caller composes a sentence out of a status name and hope.
 * `side` is the ORGANISATION reading the page, which decides what is offered. Whether the connected
 * WALLET may actually send it is the contract's question and the control's, not this module's.
 */

/** `ISealedRFQAdapter.EngagementStatus`, in its own order. */
export const ENGAGEMENT_STATUSES = [
  "None",
  "Active",
  "Completed",
  "Rejected",
  "Disputed",
  "Resolved",
  "Abandoned",
] as const;
export type EngagementStatus = (typeof ENGAGEMENT_STATUSES)[number];

/** `IAgenticCommerce.JobStatus`, in its own order. */
export const JOB_STATUSES = [
  "Open",
  "Funded",
  "Submitted",
  "Completed",
  "Rejected",
  "Expired",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A section of the delivery view. A section not listed is not rendered. */
export type DeliveryShow =
  /** The milestone schedule: how many, which is open, what each is worth. */
  | "milestones"
  /** Price, both stakes, retention, and what is currently held where. */
  | "money"
  /** Every deadline on the engagement, measured against the chain's clock. */
  | "clock"
  /** The deliverable hash the supplier submitted. */
  | "deliverable"
  /** How the engagement ended and who was paid what. */
  | "outcome"
  /** What each side can withdraw from the adapter right now. */
  | "credits";

/** A control the delivery view offers. A control not listed is not rendered at all. */
export type DeliveryOffer =
  /** `AgenticCommerce.submit`: the supplier delivers against the open job. */
  | "submit"
  /** `confirmReceipt`: the buyer records that the goods arrived, starting the inspection clock. */
  | "confirm-receipt"
  /** `acceptMilestone`: the buyer pays for this milestone. */
  | "accept"
  /** `rejectMilestone`: the buyer refuses, which opens the supplier's dispute window. */
  | "reject"
  /** `extendDelivery`: the buyer moves the delivery deadline out, before it closes. */
  | "extend-delivery"
  /** `autoRelease`: permissionless once the inspection window has run with no answer. */
  | "auto-release"
  /** `settleExpired`: permissionless once the delivery window or the job itself has run out. */
  | "settle-expired"
  /** `raiseDispute`: the supplier escalates a rejection to the ARBITER. */
  | "raise-dispute"
  /** `finalizeRejection`: permissionless once an unchallenged rejection's window has closed. */
  | "finalize-rejection"
  /** `withdraw`: take a credit the adapter is holding for you. */
  | "withdraw";

export type DeliveryFacts = {
  status: EngagementStatus;
  /** The current ERC-8183 job's status, or null when the job could not be read. */
  jobStatus: JobStatus | null;
  milestoneCount: number;
  /** Zero-based, as the contract stores it. Displayed one-based everywhere a person reads it. */
  currentMilestone: number;
  deliveryDeadline: number;
  /** When the supplier submitted, or 0. The contract's own test for "has anything been delivered". */
  submittedAt: number;
  /** When the buyer acknowledged arrival, or 0. */
  receivedAt: number;
  /** `_releasesAt`: when silence starts paying the supplier. Computed by the reader, not here. */
  releasesAt: number;
  /** When an unchallenged rejection can be finalised, or 0. */
  disputeDeadline: number;
  /** The job's own expiry. Past it `settleExpired` resolves whatever state the job is in. */
  jobExpiresAt: number;
  /** Zero for anything delivered as a file; non-zero when something physical is in transit. */
  transitWindow: number;
  /** The chain's own clock. Every window here is measured against it and not the server's. */
  chainNow: number;
  /** Which side of this engagement the reading ORGANISATION is on. */
  side: "buyer" | "supplier";
  /** Whether the adapter is holding a credit for this side. */
  hasCredit: boolean;
};

export type DeliveryPlan = {
  shows: ReadonlyArray<DeliveryShow>;
  offers: ReadonlyArray<DeliveryOffer>;
  heading: string;
  /** What this state means for THIS side, and what moves it on. Always a sentence; never empty. */
  say: string;
};

const buyerSide = (f: DeliveryFacts) => f.side === "buyer";

/** `Milestone 2 of 3`, one-based, because nobody counts deliveries from zero. */
function milestone(f: DeliveryFacts): string {
  return `Milestone ${f.currentMilestone + 1} of ${f.milestoneCount}`;
}

/**
 * Whether the current job has outlived its own expiry.
 *
 * READ FROM THE JOB'S STATUS AS WELL AS THE CLOCK, because ERC-8183 does not expire a job on a
 * timer — nothing changes its status until somebody transacts. So a job can be past `expiredAt` and
 * still read `Funded`, and `settleExpired` is exactly the transaction that resolves that.
 */
function jobRunOut(f: DeliveryFacts): boolean {
  return f.jobStatus === "Expired" || (f.jobExpiresAt > 0 && f.chainNow >= f.jobExpiresAt);
}

export function deliveryPlan(f: DeliveryFacts): DeliveryPlan {
  const base = corePlan(f);
  if (f.status === "None") return base;
  /*
   * A CREDIT IS WITHDRAWABLE IN EVERY STATE, so it is appended once here instead of being repeated
   * through nine branches. `PullPayments` is deliberately pull-over-push — nothing is ever
   * force-sent, so that a recipient on Arc's blocklist cannot brick a milestone — which means money
   * already decided can be sitting unclaimed while the engagement is still running. A surface that
   * only offered the withdrawal at the end would leave an accepted milestone's payment looking
   * unpaid.
   */
  return {
    ...base,
    shows: [...base.shows, "credits"],
    offers: f.hasCredit ? [...base.offers, "withdraw"] : base.offers,
  };
}

function corePlan(f: DeliveryFacts): DeliveryPlan {
  switch (f.status) {
    case "None":
      return {
        shows: [],
        offers: [],
        heading: "No engagement on this tender",
        say:
          "An engagement starts at the award and not before: the registry hands the price and both " +
          "stakes to the settlement adapter in the award transaction itself. The adapter holds " +
          "nothing under this tender's number, so either it has not been awarded, or it was " +
          "awarded through a different adapter from the one this registry now points at.",
      };

    case "Active":
      return activePlan(f);

    case "Rejected":
      // THE DISPUTE WINDOW IS THE WHOLE STATE HERE. Before it closes only the supplier can act;
      // after it closes only the permissionless finalisation can, and it pays the buyer everything
      // still escrowed. Nothing in between.
      return f.chainNow < f.disputeDeadline
        ? {
            shows: ["clock", "milestones", "money", "deliverable"],
            offers: buyerSide(f) ? [] : ["raise-dispute"],
            heading: `${milestone(f)}: rejected`,
            say: buyerSide(f)
              ? "You refused this milestone, and the refusal is recorded with the reason you gave. " +
                "The supplier can escalate it to the arbiter until the window below closes. If " +
                "they do not, anyone may finalise the rejection and everything still escrowed — " +
                "the milestone, your stake, their performance stake and the retention — comes to " +
                "you. Nothing is paid out until somebody sends that transaction."
              : "The buyer refused this milestone and gave a reason, which is on chain. You can " +
                "escalate to the arbiter until the window below closes, and only you can: the " +
                "contract will not take it from anyone else. If the window closes without a " +
                "dispute, everything still escrowed goes to the buyer, your performance stake " +
                "included.",
          }
        : {
            shows: ["clock", "milestones", "money", "deliverable"],
            offers: ["finalize-rejection"],
            heading: `${milestone(f)}: rejected, and the dispute window has closed`,
            say:
              "The rejection was not escalated in time, so the outcome is settled and only the " +
              "transaction that carries it out is outstanding. Finalising credits the buyer with " +
              "everything still escrowed on this engagement. It is permissionless — the buyer " +
              "does not depend on the supplier to send it, and the supplier cannot be made worse " +
              "off by sending it.",
          };

    case "Disputed":
      return {
        shows: ["clock", "milestones", "money", "deliverable"],
        offers: [],
        heading: `${milestone(f)}: with the arbiter`,
        say:
          "The supplier escalated the rejection, and neither side can move this on from here. The " +
          "arbiter holds the ARBITER role on the adapter and splits everything still escrowed in " +
          "one transaction, in whatever proportion they decide, with a reason recorded against " +
          "it. There is no transaction either party can send to influence that, which is the " +
          "point of it being a dispute.",
      };

    case "Completed":
      return {
        shows: ["outcome", "milestones", "money"],
        offers: [],
        heading: "Delivered and paid in full",
        say: buyerSide(f)
          ? "Every milestone was accepted. At the final acceptance the retention and the " +
            "supplier's performance stake were credited to them and your own stake came back to " +
            "you. Nothing is held against this engagement any more."
          : "Every milestone was accepted. The retention held back along the way and your " +
            "performance stake were credited to you at the final acceptance, and the buyer's " +
            "stake went back to them. Nothing is held against this engagement any more.",
      };

    case "Resolved":
      return {
        shows: ["outcome", "milestones", "money"],
        offers: [],
        heading: "Settled after a rejection",
        say:
          "This engagement ended in a refusal rather than a delivery: either the rejection was " +
          "finalised unchallenged, in which case everything escrowed went to the buyer, or the " +
          "arbiter split it. Either way the division is recorded on chain and the amounts below " +
          "are what each side was credited.",
      };

    case "Abandoned":
      return {
        shows: ["outcome", "milestones", "money"],
        offers: [],
        heading: "Abandoned: nothing was delivered in time",
        say: buyerSide(f)
          ? "The delivery window closed with nothing submitted. The money that was never earned " +
            "came back to you along with your stake, and the supplier's performance stake and " +
            "the retention on milestones you had already accepted were applied against your loss " +
            "— measured as what re-procuring would have cost above this award, from the next " +
            "cheapest opened bid. Anything over that measure went back to the supplier, because " +
            "a performance stake offsets a real loss rather than being a penalty."
          : "You did not deliver inside the window and the engagement was abandoned. Your " +
            "performance stake, and the retention held back from milestones already accepted, " +
            "were applied against what the buyer's re-procurement actually cost them above this " +
            "award. Whatever was left over was credited back to you: the stake is security " +
            "against a loss, not a forfeit.",
      };
  }
}

/**
 * The Active engagement, which is four states and not one.
 *
 * The contract's own test for each is `submittedAt`, then the clock, and this follows it exactly.
 * `submittedAt == 0` is "nothing delivered" everywhere in `SealedRFQAdapter`, and it is the reason
 * `settleExpired` abandons in one case and pays the supplier in the other.
 */
function activePlan(f: DeliveryFacts): DeliveryPlan {
  const shows: DeliveryShow[] = ["clock", "milestones", "money"];

  if (f.submittedAt === 0) {
    if (f.chainNow <= f.deliveryDeadline) {
      return {
        shows,
        // The buyer's extension is the ONLY instrument anywhere that can move a delivery deadline,
        // and it is refused the moment the deadline passes — so it is offered here and nowhere
        // else. An extension afterwards would be reopening a forfeiture, a different decision.
        offers: buyerSide(f) ? ["extend-delivery"] : ["submit"],
        heading: `${milestone(f)}: awaiting delivery`,
        say: buyerSide(f)
          ? "The milestone is funded and the supplier has until the deadline below to submit " +
            "against it. You can give them more time, and only before the deadline passes — " +
            "nothing anywhere can move it afterwards. If the window closes with nothing " +
            "submitted, anyone may settle the engagement and it is abandoned in your favour."
          : "This milestone is funded and waiting on you. Submitting records a hash of what you " +
            "delivered against the escrowed job; the contract never sees the thing itself, only " +
            "the commitment to it. If the deadline below passes with nothing submitted, the " +
            "engagement can be abandoned by anyone and your performance stake goes against the " +
            "buyer's loss.",
      };
    }
    return {
      shows,
      offers: ["settle-expired"],
      heading: `${milestone(f)}: the delivery window closed with nothing delivered`,
      say:
        "Nothing was submitted and the deadline has passed, so there is nothing left to wait " +
        "for and the contract permits no extension. Settling is permissionless and abandons the " +
        "engagement: the unearned money and the buyer's stake go back to the buyer, and the " +
        "supplier's performance stake and earned retention are applied against the buyer's " +
        "actual loss with any surplus returned. Until somebody sends it, every penny stays with " +
        "the adapter.",
    };
  }

  // Delivered. From here the questions are whether the buyer has acknowledged it, whether the
  // inspection window has run, and whether the job itself has outlived its expiry.
  shows.push("deliverable");
  const offers: DeliveryOffer[] = [];
  const windowRun = f.chainNow >= f.releasesAt;

  if (buyerSide(f)) {
    offers.push("accept", "reject");
    /*
     * CONFIRMING RECEIPT IS OFFERED ONLY WHEN SOMETHING IS ACTUALLY IN TRANSIT, and that is a
     * judgment rather than a transcription of the contract, which permits it whenever nothing has
     * been acknowledged yet. `_releasesAt` runs the inspection clock from `receivedAt` when it is
     * set and from `submittedAt + transitWindow` when it is not. With a zero transit window those
     * are the submission and a later moment, so pressing it would do one thing only: push the
     * supplier's auto-release further out. Offering a buyer a button whose sole effect in that
     * configuration is to delay a payment, under a label that reads as a courtesy, is the kind of
     * control this file exists to refuse. With a real transit window it is the instrument it was
     * built for and the buyer's own interest to use.
     */
    if (f.receivedAt === 0 && f.transitWindow > 0) offers.push("confirm-receipt");
  }
  if (windowRun) offers.push("auto-release");
  // A delivered job past its own expiry pays the supplier through `settleExpired` rather than
  // through acceptance. Both are available; they differ in who decides and in what is recorded.
  if (jobRunOut(f)) offers.push("settle-expired");

  const heading = windowRun
    ? `${milestone(f)}: delivered, and the inspection window has run`
    : f.receivedAt !== 0
      ? `${milestone(f)}: received and under inspection`
      : `${milestone(f)}: delivered, awaiting review`;

  if (buyerSide(f)) {
    return {
      shows,
      offers,
      heading,
      say:
        (f.receivedAt === 0 && f.transitWindow > 0
          ? "The supplier has submitted and you have not yet acknowledged that the goods arrived. " +
            "Confirming receipt starts your inspection window from that moment, which is in your " +
            "interest: if you never confirm, the window runs from the transit allowance instead, " +
            "as though the goods had arrived on the last day they plausibly could. "
          : "The supplier has submitted against this milestone. ") +
        (windowRun
          ? "Your inspection window has already run out, so anyone — the supplier included — can " +
            "now release the payment without you. Accepting is still yours to do and is the only " +
            "version of this that records your decision rather than your silence."
          : "Accept and the milestone is paid, less the retention held to the end. Reject and you " +
            "must give a reason, which is recorded on chain and opens a window for the supplier " +
            "to escalate to the arbiter. Say nothing past the deadline below and anyone may " +
            "release the payment anyway: silence cannot hold a supplier hostage here."),
    };
  }

  return {
    shows,
    offers,
    heading,
    say:
      "Your submission is recorded against this milestone. " +
      (windowRun
        ? "The buyer's inspection window has run out without an answer, so you can release the " +
          "payment yourself — the transaction is permissionless and needs nothing from them."
        : "The buyer can accept, or reject with a reason you may escalate to the arbiter. If they " +
          "do neither by the deadline below, you can release the payment yourself without them." +
          (f.receivedAt === 0 && f.transitWindow > 0
            ? " They have not acknowledged arrival yet; until they do, that deadline is measured " +
              "from your submission plus the transit allowance rather than from their receipt."
            : "")),
  };
}
