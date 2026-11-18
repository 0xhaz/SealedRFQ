/**
 * Everything that can stop a company placing a bid, decided in one pure function.
 *
 * It is a function and not conditions in JSX because a decision buried in a component cannot be
 * tested. No database, no network, no clock: the caller gathers the facts and this judges them.
 *
 * REFUSAL VERSUS WARNING. A refusal is a thing this application will not do. A warning is a thing
 * the supplier should know and may proceed past. Two cases are warnings on purpose, and turning
 * either into a refusal is the defect to look for:
 * - A superseded pack version. Whether a bid priced against an earlier version is acceptable is the
 *   buyer's judgement at opening; refusing it would take that judgement from the party it belongs to.
 * - A Safe bidder's secret that cannot be regenerated. Refusing would refuse the custody
 *   arrangement this project recommends.
 *
 * NOT DECIDED HERE, because they belong to the bid surface and not to a verdict on the supplier:
 * accepting the terms (recorded in `bid_bindings` beside the manifest root, and gated at commit),
 * deposit and permit readiness (settled at commit, which is where `commitBidWithPermit` is chosen
 * over `commitBid`), and the gate that the secret's file has actually been downloaded before the
 * transaction is offered (`downloadBid` in `lib/bidStore.ts`). A `can: true` here is not "nothing
 * can stop this bid".
 *
 * Deliberately named by the thing rather than by a plan task number: the plan that produced this
 * file is scratch and will be deleted, and a comment pointing at "Task 5" would then point nowhere.
 *
 * ORDER: owner, participant, phase, then the gates a supplier can act on (qualification, seat,
 * wallet, pack, proposal), and last the one only an administrator can lift (signing authority). The
 * earliest, cheapest and most explanatory refusal wins, and one a supplier can fix is never hidden
 * behind one they cannot.
 */
import type { Phase } from "@/lib/rfq";
import type { BidAuthority } from "@/lib/v2/bidAuthority";
import type { BidderAccountType } from "@/lib/v2/qualification";

export type Reason =
  | "owner"
  | "not-participant"
  | "phase"
  | "not-qualified"
  | "seat-held-by-colleague"
  | "wallet-unlinked"
  | "wallet-unchecked"
  | "pack-unacknowledged"
  | "pack-unreadable"
  | "proposal-missing"
  | "authority";

export type BidContext = {
  isOwner: boolean;
  isParticipant: boolean;
  /** The on-chain phase by name. Only "Bidding" accepts a bid. */
  phase: Phase;
  bidMode: "open" | "sealed";
  /** Pack ordinal this organisation acknowledged, or null if it has acknowledged none. */
  acknowledgedOrdinal: number | null;
  /** Newest published pack ordinal, or null if the tender has no pack. */
  latestOrdinal: number | null;
  qualified: boolean;
  /** Whose wallet holds the organisation's one seat: this bidding wallet, a colleague's, or nobody's yet. */
  seatHolder: "this-wallet" | "colleague" | "unclaimed";
  bidderWalletKind: BidderAccountType;
  requiresProposal: boolean;
  hasProposal: boolean;
  /**
   * bidAuthority's result, already computed from EVERY nomination row (revoked and expired
   * included). Carrying the verdict and not the rows means no caller here can pre-filter them.
   * A price fed to bidAuthority is in millionths of a unit.
   */
  authority: BidAuthority;
};

export type BidEligibility =
  | { can: true; warnings: ReadonlyArray<string> }
  | { can: false; because: Reason; say: string };

export const REFUSE_OWNER =
  "This is your own company's tender, and a buyer cannot bid on its own tender.";
export const REFUSE_NOT_PARTICIPANT =
  "Your company has not registered to take part in this tender. Register first, then come back to bid.";
export const REFUSE_PHASE =
  "This tender is no longer in its bidding phase, so it is not accepting bids.";
export const REFUSE_NOT_QUALIFIED =
  "Your company has not yet proved the qualification this tender asks for. Prove it, then come back to bid.";
export const REFUSE_SEAT_COLLEAGUE =
  "Your company's one seat on this tender is held by a colleague's wallet. Bid from that wallet, because a second wallet cannot take the seat.";
export const REFUSE_WALLET_UNLINKED =
  "The wallet you are bidding from is not linked to your company. Link it in your company's wallet settings, then bid.";
export const REFUSE_WALLET_UNCHECKED =
  "We could not check which wallet your company has linked, so we have not let the bid go ahead. Try again in a moment.";
export const REFUSE_PACK_UNACKNOWLEDGED =
  "You have not acknowledged the tender's latest documents. Read and acknowledge them, then bid.";
export const REFUSE_PACK_UNREADABLE =
  "The document version you acknowledged does not match the tender's published versions, so we cannot tell what your bid would answer. Acknowledge the documents again.";
export const REFUSE_PROPOSAL_MISSING =
  "This tender asks for a proposal document and none is attached to your bid. Attach your proposal, then bid.";
// The authority refusal's wording is bidAuthority's own: `say` is passed through unchanged.

export const WARN_PACK_SUPERSEDED =
  "You acknowledged an earlier version of the tender documents, and a newer one has been published. You may still bid, but the buyer will see that it was priced against the earlier version and decide what that means.";
export const WARN_SAFE_SECRET =
  "Your bidding wallet is a company Safe, and a Safe cannot reproduce the secret that seals this bid. Nothing else can either: the secret for a Safe is random, so the only copies of it are this browser's own record and the file you download — and the browser's copy dies with the browser, so the file is the only copy that outlives this device. Keep it where your company can still reach it after the person who bid has gone, because without it this bid cannot be revealed and the deposit is lost.";

const refuse = (because: Reason, say: string): BidEligibility => ({ can: false, because, say });

export function bidEligibility(c: BidContext): BidEligibility {
  if (c.isOwner) return refuse("owner", REFUSE_OWNER);
  if (!c.isParticipant) return refuse("not-participant", REFUSE_NOT_PARTICIPANT);
  if (c.phase !== "Bidding") return refuse("phase", REFUSE_PHASE);

  if (!c.qualified) return refuse("not-qualified", REFUSE_NOT_QUALIFIED);
  if (c.seatHolder === "colleague") return refuse("seat-held-by-colleague", REFUSE_SEAT_COLLEAGUE);
  if (c.bidderWalletKind === "unlinked") return refuse("wallet-unlinked", REFUSE_WALLET_UNLINKED);
  if (c.bidderWalletKind === "unknown") return refuse("wallet-unchecked", REFUSE_WALLET_UNCHECKED);

  const warnings: string[] = [];

  // No pack at all means nothing to acknowledge. With one, the supplier must have acknowledged some version.
  if (c.latestOrdinal !== null) {
    if (c.acknowledgedOrdinal === null) {
      return refuse("pack-unacknowledged", REFUSE_PACK_UNACKNOWLEDGED);
    }
    // pack-unreadable is checked BEFORE the proposal gate, deliberately. An acknowledgement newer
    // than anything published means the record of what the supplier is bidding against is
    // inconsistent, and a proposal is written against that document set, so asking for one first
    // would send the supplier to attach a document and then refuse them for something else. Both
    // are theirs to act on (re-acknowledge), which is why this does not break the
    // "fixable never hides behind unfixable" rule; it just puts the broader problem first.
    // describeBinding is deliberately NOT used here. It compares the manifest root a bid recorded
    // at commit against the published versions, which is the buyer's opening view. At eligibility
    // time there is no bid and so no presented root; this is a plain ordinal comparison.
    if (c.acknowledgedOrdinal > c.latestOrdinal) {
      return refuse("pack-unreadable", REFUSE_PACK_UNREADABLE);
    }
    if (c.acknowledgedOrdinal < c.latestOrdinal) warnings.push(WARN_PACK_SUPERSEDED);
  }

  if (c.requiresProposal && !c.hasProposal) {
    return refuse("proposal-missing", REFUSE_PROPOSAL_MISSING);
  }

  if (!c.authority.may) return refuse("authority", c.authority.say);

  // The secret only exists in a sealed bid; an open bid has no salt machinery to warn about.
  if (c.bidMode === "sealed" && c.bidderWalletKind === "contract") warnings.push(WARN_SAFE_SECRET);

  return { can: true, warnings };
}
