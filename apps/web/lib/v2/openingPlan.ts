/**
 * What a buyer's opening view shows, offers, and says — decided from the state and nothing else.
 *
 * THE SAME DISCIPLINE AS `revealPanel` IN `bidReveal.ts`, AND FOR THE SAME REASON. Three rounds of
 * review on the reveal surface found one defect three times: a control offered, or a sentence
 * shown, on a PROXY for the state rather than on the state. Enumerating it means a phase with no
 * sentence is a compiler error and a control offered where it cannot work is a failing test, rather
 * than something a reader has to reconstruct from JSX scope.
 *
 * THE PHASE IS NOT THE STATUS, and this file exists largely to hold that apart. `phase()` is
 * derived from `block.timestamp`; `status` is stored. A tender past its award deadline REPORTS
 * NoAward while its stored status is still Open — and `settleDeposit` reads the status, so until
 * somebody calls `closeNoAward` every deposit stays `Held` and every settle reverts `WrongPhase`.
 * A surface that offered "settle the deposits" on the phase alone would offer a transaction that
 * cannot succeed, and would tell a buyer their money had moved when it had not. `statusOpen` is
 * therefore an input here, not a detail of the read.
 *
 * NOTHING HERE TOUCHES THE CHAIN, A SESSION OR A DATABASE. It takes figures and returns a plan, so
 * the states that matter — the ones that take twenty-five minutes of real testnet time to reach —
 * are reachable in a unit test in microseconds.
 */
import type { Phase } from "@/lib/rfq";

/** A section of the opening view. A section not listed is not rendered. */
export type OpeningShow =
  /** The three deadlines and which window we are in. */
  | "timetable"
  /** How many sealed commitments exist, when their contents cannot be read. */
  | "sealed-count"
  /** The opened bids: price, delivery, proposal, and whether each is awardable. */
  | "revealed-bids"
  /** The agent's evaluation: scores, red flags, rationale, and whom it recommends. */
  | "recommendation"
  /** The award that happened: winner, price, the evaluation hash it was made against. */
  | "outcome"
  /** Why no award is possible, or was not made. */
  | "no-award-reason"
  /** Each bid's deposit and where it went. */
  | "deposits"
  /** Which version of the document pack, and which terms, each company priced against. */
  | "bindings"
  /**
   * The quality envelopes: which bidders registered a proposal, whether it has been opened, and the
   * minutes of each opening.
   *
   * SHOWN WHEREVER `bindings` IS, AND FOR THE SAME REASON. Both come from a read gated on the pack's
   * own closing date having passed, so before then the panel would report "no envelope registered"
   * as a finding about the bidders when it is a statement about the clock. They are two panels
   * rather than one because they answer different questions — what a bid was priced against, and
   * what it promised — and only one of them is sealed.
   */
  | "envelopes";

/** A control the opening view offers. A control not listed is not rendered at all. */
export type OpeningOffer =
  /** Ask the agent to score the revealed bids and anchor its recommendation. */
  | "evaluate"
  /** Send `award` from the buyer's own wallet. */
  | "award"
  /** `closeNoAward`: permissionless, and the step that releases the escrow and unlocks settling. */
  | "close-no-award"
  /** `settleDeposit` per bidder: permissionless once the tender is Awarded or NoAward. */
  | "settle-deposits"
  /** `cancelRFQ`: the buyer's own withdrawal, while nothing has been sealed. */
  | "cancel-tender";

export type OpeningFacts = {
  phase: Phase;
  /** The STORED status, which is what `settleDeposit` and `closeNoAward` actually read. */
  statusOpen: boolean;
  commitCount: number;
  revealCount: number;
  /** `ProcurementPolicy.minRevealedBids`, or null when the policy could not be read. */
  minRevealedBids: number | null;
  /** Bids whose deposit still reads `Held`. */
  depositsHeld: number;
  /** Whether an evaluation exists that `award` could be sent against. */
  recommendation: "none" | "no-winner" | "winner";
};

export type OpeningPlan = {
  shows: ReadonlyArray<OpeningShow>;
  offers: ReadonlyArray<OpeningOffer>;
  /** What state this tender is in, in the buyer's own terms. */
  heading: string;
  /** What that means and what happens next. Always a sentence; never empty. */
  say: string;
};

/**
 * Whether the tender is unawardable on the contract's own test: the reveal window has closed with
 * fewer reveals than policy requires.
 *
 * `null` for an unreadable policy, and `null` is not `false`. The contract will still refuse the
 * award, so claiming "awardable" would be worse than declining to say — and a page that tells a
 * buyer their tender is fine when the registry is about to revert has lied about the one figure
 * that decides it.
 */
export function unawardable(
  f: Pick<OpeningFacts, "revealCount" | "minRevealedBids">,
): boolean | null {
  if (f.minRevealedBids === null) return null;
  return f.revealCount < f.minRevealedBids;
}

/**
 * Whether `cancelRFQ` would be accepted: the STORED status is Open and nothing has been committed.
 *
 * `RFQRegistry.cancelRFQ` tests `status != Status.Open || commitCount != 0` and reverts
 * `CannotCancel`. It does not look at the phase at all, which is why this takes neither — a tender
 * whose award deadline has passed still reports phase NoAward with status Open, and the registry
 * would accept a cancellation there.
 *
 * WHERE THE PLAN OFFERS IT IS A NARROWER QUESTION THAN WHERE THE CONTRACT ACCEPTS IT, and the plan
 * answers the narrower one: only in Bidding and Reveal. Past the reveal deadline with no bids the
 * tender is already unawardable, so `closeNoAward` is available and permissionless, and it releases
 * exactly the same money. Offering both there would be two buttons with one financial outcome and
 * two different public records, in a state where one of them is plainly the right record — the
 * tender went to market and attracted nothing, which is `closeNoAward`, not a withdrawal. In
 * Bidding and Reveal there is no other instrument: `closeNoAward` is refused until the reveal
 * deadline passes, so without this the buyer's escrow sits locked with nothing to wait for.
 */
export function cancellable(f: Pick<OpeningFacts, "statusOpen" | "commitCount">): boolean {
  return f.statusOpen && f.commitCount === 0;
}

/** Plural that reads as English at one, which every count on this surface can be. */
const bids = (n: number) => (n === 1 ? "1 bid" : `${n} bids`);

export function openingPlan(f: OpeningFacts): OpeningPlan {
  switch (f.phase) {
    case "None":
      return {
        shows: [],
        offers: [],
        heading: "No tender under that number",
        say:
          "The registry holds no tender at the number this workspace recorded for this request. " +
          "That is a statement about the registry and not about the request: nothing was opened, " +
          "so there is nothing to open.",
      };

    case "Bidding":
      // NO BINDINGS PANEL WHILE BIDDING IS OPEN, and this is a correctness fix rather than a
      // tidying. `app.bid_bindings_at_opening` returns no rows at all until the pack's own closing
      // date has passed — deliberately, so that "still open" cannot become a readable signal — so a
      // panel rendered here would report "no bid recorded which documents it answered" as a finding
      // about the bidders when it is a statement about the time.
      return {
        shows: ["timetable", "sealed-count"],
        offers: cancellable(f) ? ["cancel-tender"] : [],
        heading: "Bidding is open",
        say:
          `${bids(f.commitCount)} ${f.commitCount === 1 ? "has" : "have"} been sealed so far. ` +
          "A sealed bid can be counted and not read — not by you, not by this page, and not by " +
          "anyone operating it. The prices exist only in the bidders' own browsers until the " +
          "reveal window, which is the whole of the integrity claim this tender makes." +
          (cancellable(f)
            ? " Nothing has been sealed yet, so you can still withdraw the tender and take your " +
              "budget and stake back in the same transaction. The registry refuses that from the " +
              "moment a first bid is sealed, because a sealed bid is a cost somebody has already " +
              "paid to be here."
            : ""),
      };

    case "Reveal":
      return {
        shows: ["timetable", "sealed-count", "revealed-bids", "bindings", "envelopes"],
        offers: cancellable(f) ? ["cancel-tender"] : [],
        heading: "Bidding has closed; bids are being opened",
        say: cancellable(f)
          ? // NO BIDS AT ALL, which is a different state from "some sealed, none opened yet" and
            // the only one in this window with anything to do. `closeNoAward` is still refused —
            // it wants the reveal deadline past — so withdrawing is the only way to get the
            // escrow back before then, and a buyer who is not told that simply waits.
            "Bidding closed and nothing was sealed, so there is nothing to open and nothing to " +
            "award. You can withdraw the tender now and have your budget and stake returned in " +
            "the same transaction, rather than waiting for the award deadline so that it can be " +
            "closed with no award instead."
          : `${bids(f.commitCount)} ${f.commitCount === 1 ? "was" : "were"} sealed and ` +
            `${f.revealCount} of ${f.commitCount} ${f.revealCount === 1 ? "has" : "have"} been opened. ` +
            "No further bid can be placed. A bid that is never opened forfeits its deposit to " +
            "you, which is the cost of sealing a price and then walking away from it — so a " +
            "bidder who does not appear here has not simply withdrawn.",
      };

    case "Award": {
      const shows: OpeningShow[] = [
        "timetable",
        "revealed-bids",
        "recommendation",
        "bindings",
        "envelopes",
      ];
      const offers: OpeningOffer[] = [];
      const blocked = unawardable(f);

      // ORDER MATTERS AND IS NOT COSMETIC. An unawardable tender is offered the close and not the
      // award, because `ProcurementPolicy.checkAward` would refuse the award — and a buyer who
      // signs a refused transaction pays gas to learn what this sentence could have told them.
      if (blocked === true) {
        offers.push("close-no-award");
        return {
          shows: [...shows, "no-award-reason"],
          offers,
          heading: "No award is possible on this tender",
          say:
            `Policy requires ${f.minRevealedBids} opened bids and ${f.revealCount} ` +
            `${f.revealCount === 1 ? "was" : "were"} opened, so the registry will refuse an award ` +
            "whoever sends it. Closing the tender releases your budget and your stake, and is what " +
            "lets each deposit be settled — a refund to a bidder who opened their bid, a forfeit " +
            "to you from one who did not.",
        };
      }

      if (f.recommendation === "none") offers.push("evaluate");
      if (f.recommendation === "winner") offers.push("award");

      return {
        shows,
        offers,
        heading: "The decision is yours",
        say:
          f.recommendation === "none"
            ? `${bids(f.revealCount)} ${f.revealCount === 1 ? "is" : "are"} open and nothing has ` +
              "been evaluated yet. The registry will not accept an award until a recommendation " +
              "has been anchored against the winner you name, so an evaluation is a precondition " +
              "and not advice you may skip. It recommends; it cannot award."
            : f.recommendation === "no-winner"
              ? "There is an evaluation, and nothing here can be awarded against it: either it " +
                "recommends awarding nobody, or it names a winner without an anchored hash to " +
                "award against. `award` takes that hash and the registry refuses the transaction " +
                "unless a recommendation is anchored under exactly it, so the way to a different " +
                "outcome is another evaluation and not another button. The recommendation never " +
                "bound you; the anchor is what the contract requires."
              : `${bids(f.revealCount)} ${f.revealCount === 1 ? "is" : "are"} open and the ` +
                "evaluation recommends a winner. Awarding sends the price, your stake and the " +
                "winner's deposit into the escrow and returns your unspent budget. It is signed " +
                "from your own wallet, because the recommendation is the machine's and the award " +
                "is yours." +
                (blocked === null
                  ? " The policy's minimum number of opened bids could not be read just now, so " +
                    "whether the registry will accept this award is not confirmed here."
                  : ""),
      };
    }

    case "Awarded":
      return {
        shows: ["outcome", "revealed-bids", "deposits", "bindings", "envelopes"],
        offers: f.depositsHeld > 0 ? ["settle-deposits"] : [],
        heading: "Awarded",
        say:
          f.depositsHeld > 0
            ? `The award is made and the escrow has started. ${bids(f.depositsHeld)} ` +
              `${f.depositsHeld === 1 ? "still has" : "still have"} a deposit the registry is ` +
              "holding: settling refunds each bidder who opened their bid and forfeits to you the " +
              "deposit of any who did not. Anyone may send it; nobody is paid until somebody does."
            : "The award is made, the escrow has started, and every deposit has been settled. " +
              "The winner's rolled over into their performance stake at the award itself, which " +
              "is why it is not listed as refunded.",
      };

    case "NoAward":
      // THE FORK THIS WHOLE FILE EXISTS FOR. Both arms report phase NoAward. In the first the
      // chain has not been told, so no money has moved and every deposit still reads `Held`.
      return f.statusOpen
        ? {
            shows: [
              "timetable",
              "no-award-reason",
              "revealed-bids",
              "deposits",
              "bindings",
              "envelopes",
            ],
            offers: ["close-no-award"],
            heading: "No award can be made, and the tender is still open on chain",
            say:
              "The award deadline has passed, so no award is possible — but the registry's stored " +
              "status is still Open, and that status is what the money reads. Your budget and " +
              "stake are still escrowed, every deposit still reads as held, and settling any of " +
              "them would be refused. Closing the tender is permissionless: anyone can send it, " +
              "and until somebody does nothing is returned to anybody.",
          }
        : {
            shows: ["no-award-reason", "revealed-bids", "deposits", "bindings", "envelopes"],
            offers: f.depositsHeld > 0 ? ["settle-deposits"] : [],
            heading: "Closed with no award",
            say:
              f.depositsHeld > 0
                ? "The tender is closed and your budget and stake have been returned. " +
                  `${bids(f.depositsHeld)} ${f.depositsHeld === 1 ? "has" : "have"} a deposit ` +
                  "still held: a bidder who opened their bid is refunded, and one who sealed a " +
                  "price and never opened it forfeits to you."
                : "The tender is closed, your budget and stake have been returned, and every " +
                  "deposit has been settled. Nothing on this tender is still held.",
          };

    case "Cancelled":
      return {
        shows: ["timetable"],
        offers: [],
        heading: "Withdrawn",
        say:
          "You withdrew this tender before any bid was sealed, and your budget and stake went " +
          "back to you in the same transaction. The registry only permits that while the " +
          "commitment count is zero, so nobody had placed a bid that this cancelled.",
      };
  }
}
