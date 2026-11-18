import { type SavedBid, computeCommitment } from "@/lib/bidStore";
import { CHAIN_ID } from "@/lib/chain";
import {
  BID_BAND_MISS,
  BID_CURRENCY_MISS,
  type BidAuthority,
  type BidSigner,
  bidAuthority,
} from "@/lib/v2/bidAuthority";
import {
  type BidContext,
  type BidEligibility,
  type Reason,
  bidEligibility,
} from "@/lib/v2/bidEligibility";
import { type DerivedSecret, type SecretRefusal, deriveSecret } from "@/lib/v2/bidSecret";
import type { BidderAccountType } from "@/lib/v2/qualification";
import { type Hex, keccak256, toHex } from "viem";

/**
 * The order a bid commitment is reached in, and the two or three figures that order turns on.
 *
 * WHY THIS IS A MODULE AND NOT CONDITIONS IN A COMPONENT. There is no jsdom in this suite, so a
 * rule that lives inside `CommitBid.tsx` can only ever be asserted as source text — and the one
 * rule here that can cost a supplier money has to be asserted as behaviour. Everything decidable
 * about the order is therefore a function, and the component's job is to ask.
 *
 * THE ORDER, AND WHAT GOES WRONG IF IT IS REARRANGED:
 *
 *   1. accept the terms          — a condition of bidding, not of reading; no reader sees it
 *   2. compute the commitment    — needs the price, the delivery time, the proposal hash, the salt
 *   3. save the bid locally      — the first of the two recoveries of the salt
 *   4. download the reveal file  — the second, and the only one that survives this browser
 *   5. send the transaction      — the deposit leaves the wallet here, irreversibly
 *   6. record what it answered   — the manifest root and the terms hash, AFTER the transaction
 *
 * Step 4 BEFORE step 5 is the whole point of this file. A sealed bid can only be revealed by
 * re-supplying its exact salt; `RFQRegistry` forfeits the deposit of a bid that is committed and
 * never revealed, and there is no function anywhere in the contract that returns it. So a
 * commitment that reaches the chain while its salt exists only in a browser tab is the one sequence
 * in this product with no recovery path at all. `mayOfferTransaction` is a GATE: the transaction is
 * not offered, not merely warned about, until `downloadBid` has actually run. A warning is
 * something a supplier clicks past, and they click past it at exactly the moment they are most
 * impatient.
 *
 * Step 6 AFTER step 5 was ruled on, and the reasoning is worth keeping because the order looks
 * backwards. If the transaction lands and the recording then fails, the bid exists with no record
 * of what it answered — which is `describeBinding`'s `absent`, a defined state with an honest
 * sentence already built for it in sub-project 1. Recording first would instead leave bindings for
 * bids that were never placed, and `bid_bindings` has no UPDATE and no DELETE path to withdraw one.
 * A retry is safe because the primary key makes a second attempt a refusal rather than a second
 * row.
 *
 * AN OPEN BID HAS NO SECRET, so steps 2 to 4 do not exist for it: `placeOpenBid` carries the price
 * in the clear. Showing a salt, a file and a gate there would be theatre, and a gate nobody can
 * fail is how a supplier learns to click through the one that matters.
 */

/** Sealed or open, as `lib/rfq.ts` decodes `RFQParams.bidMode`. */
export type BidMode = "open" | "sealed";

export type CommitStep =
  | "accept-the-terms"
  | "compute-the-commitment"
  | "save-the-bid"
  | "download-the-file"
  | "send-the-transaction";

/**
 * What the bidder has actually done, as facts rather than as a stage number.
 *
 * Facts and not a stage because a stage is a thing a component can set, and the one that matters —
 * the file having been downloaded — must be derived from the act rather than asserted alongside it.
 * `commitment` is the value itself and not a boolean for the same reason: a bid cannot be saved or
 * downloaded without one, so the presence of the hash is the evidence that step 2 happened.
 */
export type CommitProgress = {
  termsAccepted: boolean;
  commitment: Hex | null;
  savedLocally: boolean;
  fileDownloaded: boolean;
};

/**
 * Every step, in order, with the sentence shown while it is the outstanding one.
 *
 * In one place so a step cannot be added without a sentence, and so the component renders these
 * rather than composing its own — the same rule `bidEligibility`'s refusals follow.
 */
export const COMMIT_STEPS: ReadonlyArray<{ step: CommitStep; say: string }> = [
  {
    step: "accept-the-terms",
    say: "Read the terms this tender is bid under and accept them. They restate what the escrow contract does, and accepting is a condition of bidding rather than of reading.",
  },
  {
    step: "compute-the-commitment",
    say: "Enter your price and your delivery time. The commitment is computed in this browser and is the only thing that reaches the chain until you reveal.",
  },
  {
    step: "save-the-bid",
    say: "Keep the bid in this browser, so this device can reveal it later.",
  },
  {
    step: "download-the-file",
    say: "Download the reveal file before the transaction is offered. A sealed bid can only be revealed with its exact secret, and a bid that is never revealed forfeits its deposit — so this is a gate and not a reminder.",
  },
  {
    step: "send-the-transaction",
    say: "Send the commitment and post the deposit. Your wallet signs, and this cannot be undone.",
  },
];

/** The outstanding step: the first one in the list above that is not done. */
export function nextCommitStep(mode: BidMode, p: CommitProgress): CommitStep {
  if (!p.termsAccepted) return "accept-the-terms";
  // An open bid carries its price in the clear, so there is no commitment, no local record and no
  // file between the terms and the transaction.
  if (mode === "open") return "send-the-transaction";
  if (p.commitment === null) return "compute-the-commitment";
  if (!p.savedLocally) return "save-the-bid";
  if (!p.fileDownloaded) return "download-the-file";
  return "send-the-transaction";
}

/**
 * Whether the transaction may be offered at all.
 *
 * Derived from `nextCommitStep` and not written as its own list of conditions, so the gate and the
 * sentence shown beside it cannot disagree: if this says no, the step it names is the reason.
 */
export function mayOfferTransaction(mode: BidMode, p: CommitProgress): boolean {
  return nextCommitStep(mode, p) === "send-the-transaction";
}

/**
 * THE COMMITMENT IS PINNED TO THE BID IT WAS SEALED FOR, AND THIS IS WHERE THAT IS DECIDED.
 *
 * `buildSavedBid` bakes the bidder's address, the price and the delivery time into the commitment,
 * and `RFQRegistry.revealBid` recomputes that same preimage over `msg.sender`. So a commitment
 * sealed by one account and sent from another reverts with `CommitmentMismatch` for ever, and there
 * is no function in the registry that returns the deposit of a bid that was never revealed. A price
 * retyped after the seal does the same thing more quietly: the commitment still hides the figure it
 * was sealed at, the reveal opens at that figure, and nothing on screen said so.
 *
 * WHY IT IS A FUNCTION AND NOT A CLEANUP. The obvious repair is to clear the saved bid whenever the
 * connected account changes, and that repair is also done — but a cleanup is one missed `setState`
 * away from not happening, and what it misses costs the whole deposit. This is the same kind of rule
 * as `mayOfferTransaction`: a decision stated once, where a suite with no jsdom can test it, and
 * asked by the surface both to disable the button and again inside the call that spends the deposit.
 *
 * A null `saved` is false and never "nothing to compare": the only way to reach here without one is
 * a sealed bid whose commitment was never computed, which must not transact.
 */
export function sealMatches(
  saved: SavedBid | null,
  now: {
    registry: Hex;
    chainId: number;
    rfqId: number;
    bidder: string;
    priceUnits: bigint;
    deliverySeconds: number;
    proposalHash: Hex;
  },
): boolean {
  if (saved === null) return false;
  // Lowercased on both sides, for the reason `saltMessage` lowercases: a checksummed address and
  // its lowercase spelling are one address, and the commitment binds the value.
  if (saved.bidder.toLowerCase() !== now.bidder.toLowerCase()) return false;
  // The representation `buildSavedBid` stores — JSON has no bigint — so this compares the figure
  // the preimage actually used rather than two spellings of it.
  if (saved.price !== now.priceUnits.toString()) return false;
  if (saved.deliverySeconds !== now.deliverySeconds) return false;
  if (saved.proposalHash.toLowerCase() !== now.proposalHash.toLowerCase()) return false;
  if (saved.chainId !== now.chainId) return false;
  if (saved.rfqId !== now.rfqId) return false;
  // THE SEVENTH FIELD, AND THE ONLY ONE `SavedBid` DOES NOT STORE. The registry is in the preimage
  // and not in the record, so the only way to compare it is to recompute the commitment from the
  // record and check the hash.
  //
  // RECOMPUTED ENTIRELY FROM THE RECORD, with `now` contributing only the registry. That is not
  // tidiness: taking any field from `now` makes the comparison of that field above redundant, and a
  // redundant comparison is one nothing can detect the loss of. The mutation harness proved it —
  // with the price taken from `now.priceUnits`, deleting the price comparison left the suite green.
  //
  // It also refuses a record whose `commitHash` is not the hash of the fields beside it, which is
  // the case F10's read from storage has just made reachable: `loadBid`'s key covers the chain,
  // the tender and the bidder, and nothing else about the record was ever checked.
  try {
    const recomputed = computeCommitment({
      registry: now.registry,
      chainId: saved.chainId,
      rfqId: saved.rfqId,
      bidder: saved.bidder,
      price: BigInt(saved.price),
      deliverySeconds: saved.deliverySeconds,
      proposalHash: saved.proposalHash,
      salt: saved.salt,
    });
    return recomputed.toLowerCase() === saved.commitHash.toLowerCase();
  } catch {
    // A record this cannot even compute a preimage from — a salt that is not 32 bytes, an address
    // viem will not encode — is not a record that may transact. A price that is not a number cannot
    // reach here: the comparison above refuses it, because no bigint stringifies to it.
    return false;
  }
}

export const SEAL_MISMATCH_SAY =
  "This sealed bid was computed for a different address, price or delivery time from the one on screen now. It is not sent, because a commitment can only be revealed by the address that sealed it and with the figures it was sealed for — anything else forfeits the deposit with no way to recover it. Seal the bid again from the wallet and the figures you mean to bid with.";

/**
 * The way out of a seal at the wrong price, and the reason it closes.
 *
 * F2 froze the price and the delivery behind a commitment, which is right — the commitment hides
 * the figures it was sealed at and the reveal opens at them. But it left the bidder nowhere to go:
 * sealing again re-sealed the same frozen figures, and the only state that cleared `saved` was an
 * account switch. So there is a control, and it says what it discards.
 *
 * AND IT CLOSES ONCE THE COMMITMENT HAS BEEN SENT — sent, not confirmed. After the transaction the
 * record in the browser is one of the two things that can reveal the bid, and discarding it is
 * precisely the harm F10 exists to prevent. The surface withdraws the control and says why rather
 * than leaving a button that would quietly cost a deposit.
 *
 * Sent rather than confirmed because a receipt is a later fact than a transaction: a commitment
 * mined while the receipt wait fails is live whatever this client believes, so the control closes
 * when the wallet returns the hash and not when the chain confirms it.
 */
export const DISCARD_SEAL_SAY =
  "Discarding this seal lets the price and the delivery be typed and sealed again, and closes the download gate until the new file has been taken. It sends nothing, spends nothing and does not reach the chain: a commitment already sent cannot be withdrawn. It does not delete this browser's stored copy of the old secret either — sealing again is what replaces that — so if a commitment was sent, keep its reveal file and do not seal again.";

export const SEAL_COMMITTED_SAY =
  "This commitment has been sent, so the seal can no longer be discarded. The record of it in this browser and the reveal file you downloaded are the only two things that can reveal this bid, and a sealed bid that is never revealed forfeits its deposit.";

export const DOWNLOAD_FAILED_SAY =
  "The reveal file was not downloaded, so the transaction is still not offered. Your browser may have blocked it: allow downloads from this site, or try another browser, and download the file before committing. Nothing has been sent and nothing has been spent.";

export const EXISTING_SEAL_SAY =
  "This browser already holds a sealed bid for this tender from this wallet. If it was committed, that commitment is the live one and the file you downloaded for it is its recovery. Sealing again replaces this browser's copy with a new secret, which leaves the committed bid recoverable only from the file you already have — so download that file, or be sure the bid was never committed, before you seal again.";

export const RECORD_UNREACHABLE_SAY =
  "What your bid answered could not be sent to this workspace at all, so only the commitment on chain says the bid exists. The bid itself is unaffected and the deposit has been taken; this can be retried, and it sends no transaction.";

/**
 * The server's own instant, carried forward by however long the DEVICE says has passed since the
 * server answered.
 *
 * The server's clock is the source and the device's is a stopwatch, the way `PublishToArc` treats
 * chain time: a machine days behind would otherwise read an expired nomination as live. But a
 * stopwatch has to be started when the server answered — the surface used to start it when the page
 * mounted, which is EARLIER, so a bidder who read the terms for ten minutes before connecting a
 * wallet ran a clock ten minutes fast and near a deadline read a live nomination as lapsed.
 *
 * `Math.max(0, …)` because a device clock set backwards mid-bid must not wind the server's instant
 * back behind what the server said; the safe direction for an expiry is not-yet-expired.
 */
export function serverNow(
  answer: { nowMs: number; answeredAt: number } | null,
  clientNow: number,
): Date {
  if (answer === null) return new Date(clientNow);
  return new Date(answer.nowMs + Math.max(0, clientNow - answer.answeredAt));
}

/**
 * The columns of a `listSigners` row this mapping reads, structurally, so a test can build one
 * without a database and without widening what this module imports.
 */
export type SignerRowFacts = {
  approval_scope: string;
  min_amount: string;
  max_amount: string;
  currency: string;
  address: string;
  chain_namespace: string;
  chain_id: number;
  created_at: string;
  expires_at?: string | null;
  revoked_at: string | null;
  link_revoked_at: string | null;
};

/**
 * `listSigners`'s rows as `bidAuthority` reads them, with the two facts the rows carry and its
 * input does not folded into the one field it has for them.
 *
 * TWO DATES END A NOMINATION AND `bidAuthority` READS ONE. An administrator revokes the nomination
 * (`organization_signers.revoked_at`); the wallet's owner revokes the LINK the nomination hangs off
 * (`wallet_links.revoked_at`, selected as `link_revoked_at`), and `app.wallet_nominable` only
 * enforces liveness at the moment of nomination. Either one ends it, so either one has to arrive as
 * `revokedAt`. That fold was a bare `??` in a server action with no test on it at all: v1's mutation
 * covered it and the revision retired that mutation, so this is the fold's own home now.
 *
 * A LINK NAMES A CHAIN, AND A NOMINATION ON ANOTHER CHAIN'S LINK HAS NEVER BEEN IN FORCE HERE.
 * It is folded in as ended rather than dropped, which is the whole of Review Focus 1 applied to a
 * second field: a sole nomination that vanishes arrives as an empty list, reads as "nobody ever
 * opted in", and reopens a company that deliberately restricted who may commit. So it ends from the
 * instant it was created — which is true of it, and refuses rather than reopens. The chain compared
 * against is this build's, which is also the tender's: `readBidTender` refuses a tender recorded on
 * any other network before a caller can reach this.
 *
 * NOTHING IS FILTERED. Which rows count — the scope, the liveness, the band — is `bidAuthority`'s
 * decision, stated once where it is tested. This only translates columns into fields.
 */
export function bidSignersFrom(rows: ReadonlyArray<SignerRowFacts>): BidSigner[] {
  return rows.map((r) => {
    const ended = r.revoked_at ?? r.link_revoked_at;
    const onThisChain = r.chain_namespace === "eip155" && r.chain_id === CHAIN_ID;
    return {
      scope: r.approval_scope,
      minAmount: r.min_amount,
      maxAmount: r.max_amount,
      currency: r.currency,
      address: r.address,
      revokedAt: onThisChain ? ended : (ended ?? r.created_at),
      expiresAt: r.expires_at ?? null,
    };
  });
}

/** Millionths, the scale `bidAuthority` scales its bands to, and the scale USDC itself uses. */
const SCALE = 6;

export const PRICE_REFUSALS = {
  unreadable:
    "That is not a price in USDC. Write it as a number with up to six decimal places, such as 12.5.",
  zero: "A bid of nothing is not a bid, and the contract refuses a zero price.",
} as const;

export type PriceRead = { units: bigint } | { refused: keyof typeof PRICE_REFUSALS; say: string };

/**
 * A typed price, in millionths of a USDC.
 *
 * THE SCALE IS THE WHOLE FUNCTION. `bidAuthority` scales its bands to millionths because that is
 * the finest scale migration 0016's CHECK admits, and `priceUnits` has to arrive in the same one: a
 * caller that passed whole USDC would compare 12 against a band of 12000000 and refuse every bid a
 * nomination covers, and a caller that passed wei would authorise anything. USDC's own six decimals
 * make the contract's `price` argument and `bidAuthority`'s `priceUnits` the same integer, which is
 * why one value serves both and nothing here rescales between them.
 *
 * The pattern is deliberately the same as `bidAuthority`'s own `toUnits`: anything a band could not
 * have been written as is not a price this can compare against one.
 */
export function readPriceUnits(text: string): PriceRead {
  const m = /^([0-9]{1,20})(?:\.([0-9]{1,6}))?$/.exec(text.trim());
  if (!m) return { refused: "unreadable", say: PRICE_REFUSALS.unreadable };
  const units = BigInt((m[1] ?? "0") + (m[2] ?? "").padEnd(SCALE, "0"));
  // `ZeroPrice` is one of the registry's own errors, so this refusal is in front of a revert.
  if (units === 0n) return { refused: "zero", say: PRICE_REFUSALS.zero };
  return { units };
}

export const DELIVERY_REFUSALS = {
  unreadable:
    "That is not a number of days to deliver in. Write a whole number of days, such as 14.",
  tooLong:
    "That is longer than the delivery window this tender was created with, and the contract refuses a bid that exceeds it.",
} as const;

export type DeliveryRead =
  | { seconds: number }
  | { refused: keyof typeof DELIVERY_REFUSALS; say: string };

/**
 * A delivery time in whole days, as seconds, bounded by the window the tender was created with.
 *
 * In days because that is how a supplier thinks about delivery and `generateTerms` already states
 * the window in words for the same reason. Bounded here because `RFQRegistry` reverts with
 * `DeliveryExceedsWindow`, and a revert after the wallet prompt costs gas to learn something this
 * page already knew.
 */
export function readDeliverySeconds(days: string, windowSeconds: number): DeliveryRead {
  const n = Number(days.trim());
  if (!/^[0-9]{1,5}$/.test(days.trim()) || !Number.isInteger(n) || n < 1) {
    return { refused: "unreadable", say: DELIVERY_REFUSALS.unreadable };
  }
  const seconds = n * 86_400;
  if (seconds > windowSeconds) return { refused: "tooLong", say: DELIVERY_REFUSALS.tooLong };
  return { seconds };
}

/**
 * The half of `bidAuthority` that can be decided before a price has been typed.
 *
 * WHY THIS EXISTS AT ALL. `bidEligibility` takes an authority verdict, and the page calls it before
 * the bidder has entered anything. Two of `bidAuthority`'s four refusals do not depend on a price —
 * nobody was ever nominated, and nothing nominated is still in force — and those two belong on the
 * page, because they are things only an administrator can lift and a supplier should not type a
 * price before being told. The band and the currency do depend on it, so they are DEFERRED to the
 * commit, which asks `bidAuthority` again with the typed price.
 *
 * IT IS A CALL AND NOT A REIMPLEMENTATION. Liveness — `revokedAt`, `expiresAt`, an injected `now`,
 * an unreadable expiry treated as lapsed — is stated once, in `bidAuthority`, and asking it with a
 * zero price is how this function gets that answer without writing a second copy of it that is free
 * to drift. The two deferred sentences are recognised by identity against the module's own
 * constants rather than by text.
 *
 * EVERY ROW GOES IN, revoked and expired included, which is the caller's obligation and not this
 * function's choice: with the lapsed rows filtered out, "nominated but nothing live" arrives as an
 * empty list and reads as "nobody ever opted in", so a company that deliberately restricted who may
 * commit silently reopens. That was a fail-open found in review once already.
 */
export function authorityBeforePrice(input: {
  nominated: ReadonlyArray<BidSigner>;
  bidder: string;
  currency: string;
  now: Date;
}): BidAuthority {
  const verdict = bidAuthority({
    nominated: input.nominated,
    bidder: input.bidder,
    // Zero, because the price does not exist yet. A zero price reaches the band check and misses
    // any band with a floor, which is exactly the answer deferred below.
    priceUnits: 0n,
    currency: input.currency,
    now: input.now,
  });
  if (verdict.may) return verdict;
  const deferred = DEFERRED_TO_COMMIT.has(verdict.say);
  return deferred ? { may: true } : verdict;
}

/**
 * The two refusals that are about the price and therefore not the page's to make. Imported values,
 * so renaming a sentence in `bidAuthority` cannot leave this matching nothing.
 */
const DEFERRED_TO_COMMIT: ReadonlySet<string> = new Set([BID_BAND_MISS, BID_CURRENCY_MISS]);

/**
 * A wallet prompt the bidder dismissed, which is an ordinary event and not an error.
 *
 * `deriveSecret` hands the signing to its caller and does not catch it: a wallet that refuses
 * throws, and `bidSecret.ts` leaves that to the surface on purpose, because what to do about it is
 * a question about the surface. So the surface catches it here, in a function that can be tested,
 * rather than in a component that cannot.
 */
export const SECRET_DISMISSED =
  "You dismissed the signature in your wallet, so no secret was derived and nothing was sent. Nothing has been committed and you can try again.";

export type CommitSecret = DerivedSecret | SecretRefusal | { refused: "dismissed"; say: string };

export async function deriveSecretOrRefusal(
  args: Parameters<typeof deriveSecret>[0],
): Promise<CommitSecret> {
  try {
    return await deriveSecret(args);
  } catch (e) {
    // Logged and not shown: which wallet error it was is for us, and the bidder's situation is the
    // same either way — nothing was signed, nothing was sent.
    console.error("the bid secret was not signed", e);
    return { refused: "dismissed", say: SECRET_DISMISSED };
  }
}

/** The hash of the terms the bidder accepted, as `bid_bindings.terms_hash` stores it. */
export function termsHashOf(terms: string): Hex {
  return keccak256(toHex(terms));
}

export const BINDING_REFUSALS = {
  unknownRoot:
    "That is not a document version this tender has published, so what the bid answered was not recorded.",
  wrongTerms:
    "The terms this tender states are not the ones accepted, so what the bid answered was not recorded. Reload the bid page, read the terms as they stand now and accept those.",
} as const;

/**
 * Whether a binding a browser presents may be written down.
 *
 * The browser supplies the root because the root it presents is the version its bid actually
 * priced — the same reason `PublishToArc` sends the root its transaction committed rather than
 * letting the server read the current one. An addendum may have landed while the form was open, and
 * a stale root is a legitimate fact about the bid; re-reading it on the server would overwrite that
 * fact with a convenient one.
 *
 * So the server checks rather than recomputes: the root must be one this tender really published,
 * any version of it, and the terms hash must be the hash of the terms this tender states. Without
 * the first, a browser could record a root the buyer never issued and `describeBinding` would call
 * the bid `unknown` for good. Without the second, a bidder could record having accepted terms
 * nobody wrote.
 *
 * Compared case-insensitively because a hash upper-cased in transport is the same hash;
 * `recordBidBinding` lower-cases what it stores for the same reason.
 */
export function bindingRecordable(input: {
  presentedRoot: Hex;
  publishedRoots: ReadonlyArray<Hex>;
  presentedTermsHash: Hex;
  expectedTermsHash: Hex;
}): { ok: true } | { ok: false; say: string } {
  const root = input.presentedRoot.toLowerCase();
  if (!input.publishedRoots.some((r) => r.toLowerCase() === root)) {
    return { ok: false, say: BINDING_REFUSALS.unknownRoot };
  }
  if (input.presentedTermsHash.toLowerCase() !== input.expectedTermsHash.toLowerCase()) {
    return { ok: false, say: BINDING_REFUSALS.wrongTerms };
  }
  return { ok: true };
}

/**
 * Which registry function places this bid, and whether a permit signature is part of it.
 *
 * ONE TRANSACTION WHERE THAT IS POSSIBLE. `commitBidWithPermit` takes the deposit on the strength
 * of an ERC-2612 signature, so posting a sealed bid is a single on-chain action instead of an
 * approve followed by a commit. A Safe cannot produce that signature — it answers EIP-1271 and its
 * signature is assembled from its owners', which is the same property that stops it deriving its
 * own salt — so a contract bidder takes `commitBid` and an allowance it set beforehand. Asking a
 * Safe for a permit would offer a signature it cannot give.
 *
 * `placeOpenBid` has no permit form in the ABI at all, so an open bid is always an allowance
 * followed by a placement, whatever the wallet is.
 */
export function commitFunctionFor(input: { mode: BidMode; kind: "eoa" | "contract" }): {
  functionName: "commitBidWithPermit" | "commitBid" | "placeOpenBid";
  permit: boolean;
} {
  if (input.mode === "open") return { functionName: "placeOpenBid", permit: false };
  if (input.kind === "contract") return { functionName: "commitBid", permit: false };
  return { functionName: "commitBidWithPermit", permit: true };
}

/**
 * THE DECISION IS SPLIT, AND THE LINE IT IS SPLIT ON IS "DOES THIS NEED THE BIDDER'S ADDRESS?".
 *
 * `bidEligibility` is a pure function of twelve facts, and four of them are about an address the
 * server does not have and was never going to have: the wallet kind, who holds the seat, whether
 * that wallet is qualified, and whether it is nominated to commit. The address that will commit,
 * hold the seat and pay the deposit is the one the bidder CONNECTS in the browser. It is not any
 * row in `wallet_links` belonging to whoever happens to be signed in.
 *
 * This file used to pick the address server-side from the acting user's own links. That was wrong in
 * a way worth recording, because the fix that suggests itself is worse than the bug: a member cannot
 * read a colleague's `wallet_links` row, so a company whose bidding wallet is the Safe its finance
 * director linked resolved to "unclaimed" for everybody else, and they were told to link a wallet
 * that 0011's global unique index forbids them to link — advice nobody could follow. The obvious
 * repair is an organisation-scoped reader that lists the addresses; `app.org_live_wallet_kind`
 * (0036) exists precisely to avoid that, answering one bit about one NAMED address so a colleague's
 * wallet list stays invisible. Enumerating would widen exactly the disclosure that function was
 * built to prevent.
 *
 * So the address comes from the wallet, and the server answers ABOUT it:
 *
 *   page (server)   → `eligibilityWithoutBidder`, from facts no address is needed for
 *   wallet (client) → the connected address
 *   action (server) → `orgLiveWalletKind` and the qualifier, about that one address
 *   client          → `eligibilityForBidder`, which is the whole decision
 *
 * THE SERVER HALF CANNOT AUTHORISE ANYTHING, and that is held by `bidderPermits` rather than by
 * care: a `can: true` from `eligibilityWithoutBidder` means only that nothing an address could not
 * lift stands in the way. Until the client half has answered, there is no verdict, and no verdict is
 * a refusal.
 */
export type TenderFacts = Omit<
  BidContext,
  "qualified" | "seatHolder" | "bidderWalletKind" | "authority"
>;

export type BidderFacts = Pick<
  BidContext,
  "qualified" | "seatHolder" | "bidderWalletKind" | "authority"
>;

/**
 * The bidder-dependent facts as the server half must assume them: permissive, and therefore not an
 * answer.
 *
 * Permissive and NOT fail-closed, which looks like the wrong choice and is not. The one value that
 * means "not checked" is `bidderWalletKind: "unknown"`, and `bidEligibility` refuses it at a point
 * BEFORE the pack and the proposal gates — so using it here would make the page unable to reach
 * `pack-unacknowledged` or `proposal-missing`, the two refusals that are bidder-independent, that a
 * supplier can act on, and that this page exists to show them. The fail-closed half is therefore
 * `bidderPermits` and not these values: nothing offers a transaction on the strength of a verdict
 * reached with them.
 */
export const BIDDER_UNDECIDED: BidderFacts = {
  qualified: true,
  seatHolder: "unclaimed",
  bidderWalletKind: "eoa",
  authority: { may: true },
};

/** The reasons the server half can return. Every one of them is about the tender or the company. */
export const REASONS_WITHOUT_BIDDER: ReadonlyArray<Reason> = [
  "owner",
  "not-participant",
  "phase",
  "pack-unacknowledged",
  "pack-unreadable",
  "proposal-missing",
];

/** Everything decidable before a wallet is connected. Never an authorisation; see `bidderPermits`. */
export function eligibilityWithoutBidder(facts: TenderFacts): BidEligibility {
  return bidEligibility({ ...facts, ...BIDDER_UNDECIDED });
}

/** The whole decision, once the connected address has been asked about. */
export function eligibilityForBidder(facts: TenderFacts, bidder: BidderFacts): BidEligibility {
  return bidEligibility({ ...facts, ...bidder });
}

/**
 * Whether the bidder half has actually answered yes.
 *
 * `null` is "no wallet has been asked about yet" and it is a refusal, not a pass. This is the one
 * line that stops the server half's permissive assumptions reaching a transaction, so it is a
 * function with a test rather than an optional chain buried in a boolean expression.
 */
export function bidderPermits(verdict: BidEligibility | null): boolean {
  return verdict?.can === true;
}

/**
 * The four bidder-dependent facts, assembled from what the server can honestly say about ONE
 * connected address.
 *
 * `seatHolder` IS DERIVED FROM THE WALLET LINK, and the `"colleague"` state is not reachable from
 * here. Saying which colleague holds a seat needs a list of the organisation's addresses, and 0036
 * answers about one named address so that list does not exist. What is lost is a better sentence;
 * what is kept is the disclosure property. In its place a bidder who connects a wallet their company
 * has not linked gets `REFUSE_WALLET_UNLINKED`, which is advice they can follow — and the case that
 * used to be impossible advice, a colleague's company Safe, now answers `"this-wallet"` because
 * `orgLiveWalletKind` reports a live link held by ANY member of the acting organisation.
 */
export function bidderFactsFrom(input: {
  kind: BidderAccountType;
  qualified: boolean;
  authority: BidAuthority;
}): BidderFacts {
  const linked = input.kind === "eoa" || input.kind === "contract";
  return {
    qualified: input.qualified,
    seatHolder: linked ? "this-wallet" : "unclaimed",
    bidderWalletKind: input.kind,
    authority: input.authority,
  };
}
