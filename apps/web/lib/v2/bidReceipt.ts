import type { SavedBid } from "@/lib/bidStore";
import type { Hex } from "viem";

/**
 * The bidder's receipt for a sealed bid — which is the SAME ARTIFACT as the reveal file.
 *
 * ONE DOWNLOAD, NOT TWO. A supplier asked to keep two files keeps neither, and of the two the
 * reveal file is the one whose loss costs the deposit: `RFQRegistry.revealBid` recomputes the
 * preimage over `msg.sender` and there is no path that returns the deposit of a bid that was
 * committed and never revealed. So the receipt is built by adding fields BESIDE the reveal file's,
 * and the one download the gate in `lib/v2/bidCommit.ts` insists on is both.
 *
 * THEREFORE A FLAT SUPERSET, AND THAT IS NOT A STYLE CHOICE. `readRevealFile` in
 * `lib/v2/bidReveal.ts` reads nine fields off the TOP LEVEL of the parsed file — `chainId`,
 * `rfqId`, `bidder`, `price`, `deliverySeconds`, `proposalHash`, `salt`, `saltSource`, `derivedBy`
 * — ignores what it does not recognise, and refuses a file that is missing or malformed in any of
 * them. Nesting the bid under a sub-object would therefore break the reveal for every file written
 * after this change, at reveal time, with the bidder's deposit on it. The nine are carried by
 * SPREADING the record rather than re-listing it, so they cannot be renamed or retyped here by
 * accident, and a field added to `SavedBid` later arrives in the file with no edit to this module.
 *
 * `price` IS A DECIMAL STRING AND MUST STAY ONE. A price in millionths of a USDC passes 2^53 well
 * inside `uint128`, so `JSON.parse` would round a JSON number and give a preimage that recomputes
 * to a hash nothing matches. `buildSavedBid` writes it as a string; the spread keeps it one.
 *
 * WHAT IT CANNOT CARRY, AND WHY IT IS STILL EVIDENCE. The gate requires the file on disk BEFORE the
 * commit transaction exists, so at the moment this artifact is built there is no transaction hash
 * and no confirmation time. It carries the SEALING time instead. That is enough: `commitHash` is
 * the key into the chain's own `BidCommitted` record, so a bidder holding this file can find their
 * own commitment — which is why `registry` is in here too, since without the contract address the
 * commitment can be neither recomputed nor located by anyone but this application.
 *
 * IT IS A PURE FUNCTION OF THE RECORD AND THE FACTS PASSED IN. No `Date.now()`, no counter and no
 * randomness: the brief's "offer it after the commit" is a re-offer of IDENTICAL BYTES, and a
 * generated timestamp anywhere in here would make the second download disagree with the first and
 * a bidder holding two files unable to tell which one is their bid.
 */
export const RECEIPT_KEEP_SAY =
  "Keep this file. It holds the secret that opens the sealed bid recorded below, and a sealed bid that is never revealed forfeits its deposit to the buyer — nothing in the contract returns it. The browser you bid from holds a copy of that secret until its storage is cleared, and a secret whose saltSource below says signature can be derived again by signing from the address in derivedBy; a random one cannot be derived by anything. This file is the copy that survives losing the browser.";

/**
 * The two facts about WHAT THE BID ANSWERED, which only the surface that is placing the bid can
 * vouch for: the pack version the price was quoted against and the terms that were accepted.
 *
 * Both are nullable because both can drift. A record this browser kept from an earlier visit was
 * sealed against whatever was published THEN, and a pack amended since would put a root in the
 * file that the bid never priced — a false claim in the one document the bidder would hand to a
 * lawyer. Null says "this file does not state it", which is true, rather than stating the wrong
 * one. `registry` is not in here because it cannot drift: one registry per chain, and it is the
 * address the commitment was computed over whenever the bid was sealed.
 */
export type BidAnswered = {
  /** The newest published pack version's root, or null when nothing here can vouch for it. */
  manifestRoot: Hex | null;
  /** The hash of the terms accepted, or null when nothing here can vouch for it. */
  termsHash: Hex | null;
};

/**
 * The artifact. `SavedBid`'s own fields keep their names, their types and their place at the top
 * level; the five below are added beside them.
 */
export type BidReceipt = SavedBid &
  BidAnswered & {
    /** Read first, because a JSON file is read from the top. */
    keepThisFile: string;
    /** The contract the commitment was computed over, and the one that can be asked about it. */
    registry: Hex;
    /** `savedAt` as a human can read it, or null when `savedAt` is not a readable instant. */
    sealedAt: string | null;
  };

/**
 * `savedAt` rendered for a reader, or null.
 *
 * Defensive for the same reason `sealedFigures` is defensive about the price: one caller writes out
 * a record that came back out of this browser's own storage, where a hand-edited or truncated value
 * is possible. `new Date(NaN).toISOString()` throws, and a throw here would be a download that did
 * not happen — which, at the gate, is a transaction that is never offered. Both checks are needed:
 * the first refuses NaN and a fraction, the second refuses an instant outside the range `Date`
 * can represent, which is a safe integer and still not a date.
 */
function readableInstant(ms: number): string | null {
  if (!Number.isSafeInteger(ms)) return null;
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

export function bidReceipt(input: {
  bid: SavedBid;
  registry: Hex;
  manifestRoot: Hex | null;
  termsHash: Hex | null;
}): BidReceipt {
  return {
    keepThisFile: RECEIPT_KEEP_SAY,
    // The reveal file, unaltered and unrenamed. Everything else is added beside it.
    ...input.bid,
    sealedAt: readableInstant(input.bid.savedAt),
    registry: input.registry,
    manifestRoot: input.manifestRoot,
    termsHash: input.termsHash,
  };
}
