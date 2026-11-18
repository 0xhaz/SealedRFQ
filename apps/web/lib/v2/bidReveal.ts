import { type SavedBid, computeCommitment } from "@/lib/bidStore";
import type { Phase } from "@/lib/rfq";
import { deriveSecretOrRefusal } from "@/lib/v2/bidCommit";
import type { BidEligibility } from "@/lib/v2/bidEligibility";
import { type Hex, formatUnits } from "viem";

/**
 * Opening a sealed bid, with the chain as the only oracle.
 *
 * THE REVEAL RUNS DAYS AFTER THE COMMIT, which is the whole reason this file is careful. By the
 * time it runs the browser may be a different browser, the colleague may be a different colleague,
 * and the only thing that is certainly still true is what the registry recorded. `revealBid`
 * recomputes the commitment preimage over `msg.sender` and reverts with `CommitmentMismatch` on any
 * difference, and `RFQRegistry` has no path at all that returns the deposit of a bid that was never
 * revealed. So a reveal that is sent and reverts is not a retry: it is the deadline passing while
 * the bidder watches, and the deposit going to the buyer.
 *
 * THREE CANDIDATE SECRETS, TRIED IN ONE ORDER, EACH ADMITTED ONLY BY THE RECOMPUTE:
 *
 *   1. this browser's own record   — free, and right whenever the bid was sealed on this device
 *   2. a re-derived signature      — only when the record says a signature produced the salt
 *   3. the downloaded reveal file  — the one recovery that outlives the browser
 *
 * ORIGIN EARNS A CANDIDATE NOTHING. Every one of the three is checked by recomputing the commitment
 * from its own fields and comparing the hash against the `commitHash` the registry holds. That is
 * not belt and braces over a deterministic derivation: RFC 6979 determinism is not guaranteed by
 * the spec, `saltFromSignature` is only as repeatable as the signature, and a wallet may change how
 * it signs between the commit and the reveal. A re-derived salt that is nearly right is a doomed
 * transaction, so a candidate that does not recompute to the chain's hash is REJECTED by name and
 * the next source is offered instead of being shown as probably fine.
 *
 * THE CHAIN IS THE ORACLE, SO A FAILED READ IS NOT A REASON TO PROCEED. A reveal sent against a
 * commitment nobody could read is a transaction with nothing to check it against, so an unreadable
 * `getBid` offers nothing and says the chain would not answer — the shape `readBidTender` uses for
 * a tender it could not read. For the same reason an already-revealed bid is not an error to
 * recover from: `getBid` reports it, and the answer is that the reveal landed, not a second attempt
 * that can only revert with `AlreadyRevealed`.
 *
 * WHO HAS WHICH RECOVERY, AS THE COMMIT SURFACE ACTUALLY WROTE IT. An ordinary wallet has both: it
 * signed for itself, so `saltSource` is `"signature"` and `derivedBy` is the bidder, and the
 * signature can be given again. **A company Safe has the file alone.** `CommitBid` refuses the
 * signature path outright for a Safe and seals it with a random salt, so a Safe's record is always
 * `saltSource: "random"`, `derivedBy: null` — which is the spec amendment "a Safe gets the file
 * alone", and it is what `revealPlan` reads off the record rather than inferring from a wallet
 * lookup that could answer differently months later.
 *
 * The first draft of this file said instead that a Safe's salt is signed by an owner's ordinary
 * wallet and called that "most of this surface". `bidSecret.ts`'s header still describes that
 * arrangement, and its `deriveSecret` still implements it, but nothing on the commit surface ever
 * reaches it. Documented-but-dead is how this file got written wrong, so the picture above is the
 * shipped one and the dead branch that followed from the wrong picture has been removed.
 *
 * THE SENDER IS THE BIDDER, AND THAT IS STILL TWO ADDRESSES IN ONE CASE. For a Safe's bid the
 * person at the keyboard may be connected as an owner; `revealBid` hashes `msg.sender`, so the only
 * account that can send is the one the commitment names, and `mayRevealFrom` refuses every other
 * rather than letting a wallet submit from whatever is active.
 *
 * WHY EVERY DECISION HERE IS A FUNCTION. There is no jsdom in this suite, so a rule inside
 * `RevealBid.tsx` could only ever be asserted as source text, and every rule above is one that
 * costs a deposit when it is lost. The component's job is to ask.
 *
 * Named for the thing and not for the plan step that asked for it: the plan is scratch.
 */

/**
 * A candidate secret, in the shape the preimage needs AND WITH NO `commitHash` FIELD AT ALL.
 *
 * The omission is the point. A `SavedBid` carries a `commitHash`, and in a file that hash is the
 * file's claim about itself: a hand-edited or mistaken file can hold a hash that is the honest hash
 * of the fields beside it and still not be the commitment this tender holds. The only authority is
 * `getBid().commitHash`, so this type gives the layer below nothing else to read — a check against
 * the candidate's own hash is not a mistake that can be made here, rather than one that must be
 * remembered. `SavedBid` is assignable to it, so this browser's record needs no conversion; where a
 * candidate is BUILT here it is built field by field, so no stale hash rides along at runtime
 * either.
 */
export type RevealSecret = {
  chainId: number;
  rfqId: number;
  bidder: Hex;
  /** 6-decimal USDC units as a decimal string, the representation `buildSavedBid` stores. */
  price: string;
  deliverySeconds: number;
  proposalHash: Hex;
  salt: Hex;
  /** The address whose signature produced the salt, or null when the salt was random. */
  derivedBy: Hex | null;
  saltSource: SavedBid["saltSource"];
};

/** Which of the three recoveries a candidate came from. */
export type RevealSource = "record" | "signature" | "file";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const REVEAL_UNREADABLE_SAY =
  "The commitment this tender holds for your bid could not be read from the chain just now, so no reveal is offered. The commitment is the only thing that can tell you whether a secret is the right one, and a reveal sent without it would be a transaction nobody could check. Try again in a moment.";
export const NO_COMMITMENT_SAY =
  "This tender holds no sealed bid from this address, so there is nothing here to reveal. A commitment belongs to the address that sent it, so a bid sealed from another wallet can only be opened from that wallet, and which account is connected here is something your own wallet decides.";
export const ALREADY_REVEALED_SAY =
  "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal.";

export type CommitmentRead = { ok: true; commitHash: Hex; revealed: boolean } | { ok: false };

export type RevealTarget = { reveal: true; commitHash: Hex } | { reveal: false; say: string };

const ZERO_COMMITMENT = /^0x0{64}$/i;

/**
 * Whether there is a commitment to open at all, from what the chain answered.
 *
 * Three refusals and three sentences, because they send the bidder to three different places: wait
 * and try again, connect the wallet that committed, or do nothing because it is already done. A
 * read that failed is NOT folded into "no commitment": one says the chain would not answer and the
 * other says the chain answered that there is nothing, and telling a bidder with a live sealed bid
 * that they never placed one is how a deposit is abandoned on purpose.
 *
 * All three answer `reveal: false`, which hides the file input — so the surface that renders these
 * has to keep an UPLOADED FILE CLEARABLE from here, because the file is one of the things that can
 * put the wrong subject in front of these sentences. See `revealSubject`.
 */
export function revealTarget(read: CommitmentRead): RevealTarget {
  if (!read.ok) return { reveal: false, say: REVEAL_UNREADABLE_SAY };
  if (ZERO_COMMITMENT.test(read.commitHash)) return { reveal: false, say: NO_COMMITMENT_SAY };
  if (read.revealed) return { reveal: false, say: ALREADY_REVEALED_SAY };
  return { reveal: true, commitHash: read.commitHash };
}

/**
 * Whether this candidate secret opens the commitment the chain holds.
 *
 * ONE COMPARISON, AGAINST THE CHAIN. `sealMatches` in `lib/v2/bidCommit.ts` answers a different
 * question — whether a record matches the figures on a form — and does it with six field
 * comparisons plus a recompute, because there a form supplies the fields and the record must agree
 * with them. Here there is no form: the candidate supplies every field of the preimage except the
 * registry, and the one authority is a 32-byte hash the registry already holds. Comparing the
 * candidate's chain id or tender id against the caller's as well would be redundant — both are IN
 * the preimage, so a candidate from another chain or another tender hashes to something else and
 * fails here — and this project has already had one redundant comparison that nothing could detect
 * the loss of.
 *
 * Nothing about the candidate's origin is consulted, which is the rule the whole file exists for.
 */
export function revealable(
  secret: RevealSecret,
  chain: { registry: Hex; commitHash: Hex },
): boolean {
  try {
    const recomputed = computeCommitment({
      registry: chain.registry,
      chainId: secret.chainId,
      rfqId: secret.rfqId,
      bidder: secret.bidder,
      price: BigInt(secret.price),
      deliverySeconds: secret.deliverySeconds,
      proposalHash: secret.proposalHash,
      salt: secret.salt,
    });
    return same(recomputed, chain.commitHash);
  } catch {
    // A candidate no preimage can be computed from — a salt that is not 32 bytes, a price that is
    // not a number, an address viem will not encode — is not a candidate that may be revealed. It
    // fails here rather than throwing out of the surface that was offering it.
    return false;
  }
}

export const RECORD_REJECTED_SAY =
  "This browser's own record of the bid does not open the commitment the chain holds: its recomputed commitment is a different hash. The record is not used, because a reveal computed from it would revert and could not be sent again.";
export const DERIVED_REJECTED_SAY =
  "The secret re-derived from that signature does not open the commitment the chain holds. Signing the same message is only repeatable while the wallet signs the same way, which is not something the standard guarantees, so the signature is not used.";
export const FILE_REJECTED_SAY =
  "That reveal file does not open the commitment the chain holds for this bid: recomputing the commitment from the file's own figures gives a different hash. It is refused rather than sent, because a reveal against the wrong commitment reverts, costs the gas and leaves the deposit forfeit. A file that opens this bid is this tender's file for this bidding address, unedited.";

export type RevealCandidates = {
  /** This browser's record for the tender and the bidder, or null if it holds none. */
  record: RevealSecret | null;
  /** The record with a salt re-derived in this session, or null if none has been derived. */
  derived: RevealSecret | null;
  /** A parsed reveal file, or null if none has been uploaded. */
  file: RevealSecret | null;
};

export type RevealPlan = {
  /** The one candidate that opened the chain's commitment, or null if none has yet. */
  use: { source: RevealSource; secret: RevealSecret } | null;
  /** Every source tried and refused, in the order they were tried, each with its own sentence. */
  rejected: ReadonlyArray<{ source: RevealSource; say: string }>;
  /** The next recovery to offer, or null once one has opened the commitment. */
  next: RevealSource | null;
};

/**
 * The three recoveries in the one order, with the recompute as the only admission.
 *
 * THE ORDER IS CHEAPEST-AND-MOST-LIKELY FIRST, and it is also least-disruptive first: the record
 * costs the bidder nothing, the signature costs them a wallet prompt and the right colleague, and
 * the file costs them finding it. A rejected candidate is named rather than hidden, because "your
 * saved record is wrong, upload the file" is a sentence a bidder can act on and a silent fallback
 * is not.
 *
 * RE-DERIVATION IS OFFERED ONLY WHERE THE RECORD SAYS A SIGNATURE MADE THE SALT, and only where it
 * names the address that signed. `saltSource` is a recorded fact and not a guess: a Safe is sealed
 * with a random salt, so a Safe's record says `"random"` and offering it a re-derivation would
 * offer a recovery nobody can perform. The two conditions are equivalent for every record this
 * application has ever written — `derivedBy` and `saltSource` landed in the same commit, and a
 * signature always names its signer — so what distinguishes them is a HAND-EDITED record that says
 * one and shows the other. The recorded source wins there, which is the whole point of recording it.
 *
 * It also needs the record's OTHER fields. A signature re-derives the salt alone; the price, the
 * delivery time and the proposal hash come from the record beside it, so with no record there is
 * nothing for a signature to complete and the file is the only thing offered.
 *
 * ONLY THE RECORD IS CONSULTED FOR THAT, never the file. The file's own `saltSource` and
 * `derivedBy` reach no decision anywhere in this module, which is what makes them inert — see
 * `readRevealFile`.
 */
export function revealPlan(input: {
  registry: Hex;
  commitHash: Hex;
  candidates: RevealCandidates;
}): RevealPlan {
  const chain = { registry: input.registry, commitHash: input.commitHash };
  const rejected: { source: RevealSource; say: string }[] = [];
  const { record, derived, file } = input.candidates;

  if (record !== null) {
    if (revealable(record, chain)) {
      return { use: { source: "record", secret: record }, rejected: [], next: null };
    }
    rejected.push({ source: "record", say: RECORD_REJECTED_SAY });
  }

  const mayDerive =
    record !== null && record.saltSource === "signature" && record.derivedBy !== null;
  if (mayDerive && derived !== null) {
    if (revealable(derived, chain)) {
      return { use: { source: "signature", secret: derived }, rejected, next: null };
    }
    rejected.push({ source: "signature", say: DERIVED_REJECTED_SAY });
  }

  if (file !== null) {
    if (revealable(file, chain)) {
      return { use: { source: "file", secret: file }, rejected, next: null };
    }
    rejected.push({ source: "file", say: FILE_REJECTED_SAY });
  }

  // A signature that has not been tried yet is the next thing to offer; otherwise the file, which
  // is always a legitimate recovery here — the commit gate in `lib/v2/bidCommit.ts` means no
  // commitment was ever sent without the file having been downloaded first, so asking for it is
  // ordinary rather than a last resort.
  return { use: null, rejected, next: mayDerive && derived === null ? "signature" : "file" };
}

export const DERIVER_NOT_CONNECTED_SAY =
  "The secret for this bid was derived from the signature of the address shown above, and only that address can produce it again. The wallet connected now would sign the same message into a different secret, which would not open the commitment, so no signature is offered. Two recoveries are left: that address signing from its own wallet, or the file — upload the reveal file this application made you download when the bid was sealed.";

/**
 * Whether this connected wallet may be asked to re-derive the secret, and which address must.
 *
 * `derivedBy` IS WHY THIS CAN BE ANSWERED AT ALL. `bidSecret.ts` records it as a fact — the address
 * recovered from the signature that was actually produced — rather than assuming the bidder signed,
 * precisely so that months later this surface can name the wallet that is needed. The answer is a
 * refusal and not a dimmed button: a wallet that is not `derivedBy` signing the same message
 * produces a different secret, which recomputes to a different commitment, which would be refused
 * on the next screen having cost the bidder a wallet prompt and some confidence.
 *
 * ONE OF THE TWO REFUSALS HAS A SENTENCE AND THE OTHER DOES NOT, and that is deliberate.
 * `no-signature-recovery` — no record, a random salt, or a record naming nobody — is not something
 * a bidder is ever told HERE: `revealPlan` answers `next: "file"` in exactly those states and the
 * surface asks for the file, which is the right outcome and already has its own words. The first
 * draft gave that case two named sentences; review established that neither could ever render, so
 * they are gone rather than left looking like refusals somebody reads.
 */
export type DeriveOffer =
  | { may: true; derivedBy: Hex }
  | { may: false; because: "no-signature-recovery" }
  | { may: false; because: "other-wallet"; say: string };

export function mayRederive(record: RevealSecret | null, connected: string | null): DeriveOffer {
  if (record === null) return { may: false, because: "no-signature-recovery" };
  // The recorded SOURCE decides, not the presence of an address beside it. A file may name a
  // deriver and still say the salt was random — it is a file, and anyone can write one — and random
  // means no signature reproduces it whatever address is written down.
  if (record.saltSource !== "signature") return { may: false, because: "no-signature-recovery" };
  if (record.derivedBy === null) return { may: false, because: "no-signature-recovery" };
  if (connected === null || !same(connected, record.derivedBy)) {
    return { may: false, because: "other-wallet", say: DERIVER_NOT_CONNECTED_SAY };
  }
  return { may: true, derivedBy: record.derivedBy };
}

export type Rederived = { ok: true; candidate: RevealSecret } | { ok: false; say: string };

/**
 * Sign the message again and build the candidate it produces — nothing more.
 *
 * IT TAKES THE GRANTED OFFER AS A PARAMETER, so it cannot be asked about a bid that has no
 * signature recovery: the type makes `mayRederive` a precondition rather than a thing the caller
 * should remember to check. `sign` is injected the way `deriveSecret` injects it, which is what
 * makes the whole composition testable in a suite with no wallet and no jsdom. The first draft left
 * this composition inside the component, where three mutations at once — the wrong arrangement, the
 * wrong signer, and not replacing the salt at all — left the suite green.
 *
 * THE ARRANGEMENT IS `"eoa"`, and that is a statement about what the commit surface writes rather
 * than a shortcut. `CommitBid` only ever calls `deriveSecret` with `signer` equal to `bidder`, and
 * refuses the signature path outright for a Safe — so every record with `saltSource: "signature"`
 * has `derivedBy === bidder`. A record that says otherwise is not a record this application wrote,
 * and `deriveSecret` refuses it in its own words (`otherSigned`) rather than being handed a
 * `"contract"` arrangement here to make the mismatch pass. That refusal is tested below.
 *
 * ONLY THE SALT CHANGES. The candidate is built field by field rather than spread from the record,
 * so the price, the delivery time and the proposal hash are the record's own and no `commitHash`
 * rides along at runtime — a reveal re-derived against a different bid's figures is precisely the
 * doomed transaction `revealable` exists to refuse, and there is no reason to construct one.
 */
export async function rederive(args: {
  record: RevealSecret;
  offer: Extract<DeriveOffer, { may: true }>;
  registry: Hex;
  sign: (message: string) => Promise<Hex>;
}): Promise<Rederived> {
  const { record, offer } = args;
  const again = await deriveSecretOrRefusal({
    kind: "eoa",
    registry: args.registry,
    // The record's own scope, because that is what the message was signed over at commit time.
    chainId: record.chainId,
    rfqId: record.rfqId,
    bidder: record.bidder,
    signer: offer.derivedBy,
    sign: args.sign,
  });
  if ("refused" in again) return { ok: false, say: again.say };
  return {
    ok: true,
    candidate: {
      chainId: record.chainId,
      rfqId: record.rfqId,
      bidder: record.bidder,
      price: record.price,
      deliverySeconds: record.deliverySeconds,
      proposalHash: record.proposalHash,
      salt: again.salt,
      derivedBy: record.derivedBy,
      saltSource: record.saltSource,
    },
  };
}

export const CONNECT_TO_REVEAL_SAY =
  "This page holds no verdict on whether the account connected now may send this reveal, so it is not offered. The registry recomputes the commitment over the account that sends the reveal, so it can only come from the address that sealed the bid, and which wallet is connected is something your wallet decides rather than this panel.";
export const NOT_THE_BIDDER_SAY =
  "The wallet connected now is not the address this bid was committed from, so the reveal is not offered. The registry recomputes the commitment over whichever account sends it, so a reveal sent from here would revert with a commitment mismatch, cost the gas and leave the bid unrevealed. The reveal has to be sent from the bidding address shown above, and which account is active is something your own wallet decides — for a bid placed by a company Safe, that is the Safe itself and not an owner's own wallet.";

export type SenderVerdict = { may: true; bidder: Hex } | { may: false; say: string };

/**
 * Whether the connected account may SEND this reveal, which is a different question from who may
 * derive its secret.
 *
 * For a Safe's bid the person at the keyboard may well be connected as an owner. `revealBid` hashes
 * `msg.sender` into the preimage, so there is exactly one account that can send and it is the one
 * the commitment names.
 *
 * A function and not a disabled button, because a disabled button is a rendering decision and this
 * is the condition on the call that spends the gas and decides whether a deposit comes back.
 */
export function mayRevealFrom(secret: RevealSecret, connected: string | null): SenderVerdict {
  if (connected === null) return { may: false, say: CONNECT_TO_REVEAL_SAY };
  if (!same(connected, secret.bidder)) return { may: false, say: NOT_THE_BIDDER_SAY };
  return { may: true, bidder: secret.bidder };
}

export const FILE_NAMES_SUBJECT_SAY =
  "The bid being read is the one named inside the reveal file you uploaded, and not the wallet connected now — this browser holds no record of a bid from that wallet. If the file is not this company's bid for this tender, remove it: everything on this panel is about the address the file names.";

/**
 * What removing the file does, which the control is only entitled to say because `revealSubject` is
 * keyed on the connected wallet. While the subject was derived from "the record", this sentence was
 * a promise the control could not keep.
 */
export const DROP_FILE_SAY =
  "Removing the file puts this panel back to the bid your own browser and your connected wallet point at. It sends nothing, keeps this browser's own record of your bid, and deletes nothing from your disk.";

export type RevealSubject =
  | { subject: Hex; from: "record" | "file" | "connected" }
  | { subject: null; from: "nobody" };

/**
 * The address whose bid the chain is asked about, and WHY it is that address.
 *
 * THE BIDDER'S OWN RECORD OUTRANKS AN UPLOADED FILE, ALWAYS. A file is untrusted input, and review
 * found what happens when it chooses the subject: upload a file naming a stranger and `getBid` is
 * read for the stranger, so a bidder with a deposit to recover can be shown "This bid has already
 * been revealed… Nothing further is needed" about somebody else's bid, with the file input hidden.
 * Nothing could be stolen that way (the chain hashes `msg.sender`, the file reaches no signature,
 * and `getBid` is public) but a bidder who believes it stops, and the deadline takes the deposit.
 *
 * So the record wins. A file may still NAME the subject when this browser holds no record, because
 * that is the lost-browser case the whole surface exists for — but then `from` says so, the surface
 * says whose bid it is reading, and the file stays removable. That is why this returns a reason and
 * not just an address.
 *
 * THE RECORD IT TAKES IS THE ONE FOR THE **CONNECTED WALLET**, and that is the whole of the fix for
 * the second defect this surface had. The first version took "the record", which the component
 * loaded for whatever subject this function had just answered — a cycle. Upload a file naming an
 * address this browser happens to hold a record for and that record then decided the subject, so
 * removing the file changed nothing and the panel stayed on the other bid until a reload. The round
 * that patched it cleared the record instead, which threw away the connected wallet's own record
 * with no path back, because the effect that reloads it was keyed on the subject that had not
 * changed.
 *
 * Keyed on the connected wallet there is no cycle to break: `ownRecord` depends on an address the
 * wallet supplies, the subject depends on `ownRecord` and the file, and the file is removable. The
 * record for a subject a FILE named is then loaded separately and is a candidate only — it cannot
 * decide the subject, which is the rule stated at the top.
 */
export function revealSubject(
  candidates: { ownRecord: RevealSecret | null; file: RevealSecret | null },
  connected: Hex | null,
): RevealSubject {
  if (candidates.ownRecord !== null) return { subject: candidates.ownRecord.bidder, from: "record" };
  if (candidates.file !== null) return { subject: candidates.file.bidder, from: "file" };
  if (connected !== null) return { subject: connected, from: "connected" };
  return { subject: null, from: "nobody" };
}

/**
 * The record this browser holds FOR THIS SUBJECT, and nothing else.
 *
 * `loadBid` keys storage by the bidder, so for every record this application writes the key and the
 * record's own `bidder` agree. A hand-edited record where they disagree would otherwise oscillate:
 * the subject is derived from the record while the record is loaded for the subject, so each render
 * would flip between two addresses. It is refused instead, which costs a hand-edited record its
 * shortcut and leaves the file — a legitimate recovery — untouched.
 */
export function recordForSubject(loaded: SavedBid | null, subject: Hex | null): SavedBid | null {
  if (loaded === null || subject === null) return null;
  return same(loaded.bidder, subject) ? loaded : null;
}

/**
 * The figures a candidate would open the bid at, for the line that says what is about to be sent.
 *
 * `formatUnits`, NOT A SECOND IMPLEMENTATION OF IT. The first draft hand-rolled the six-decimal
 * split and printed `12.500000 USDC` where the commit surface's own `usdc()` — `formatUnits(v, 6)`
 * — prints `12.5 USDC`. Those two strings are the same number, and they appeared on the two lines
 * whose entire purpose is letting a bidder check that the reveal matches what they sealed. One
 * format, from the library function both surfaces had already imported.
 */
export function revealFigures(secret: RevealSecret): string {
  let price: string;
  try {
    // 6 decimals, USDC's own scale and the scale the preimage uses.
    price = `${formatUnits(BigInt(secret.price), 6)} USDC`;
  } catch {
    // The record comes out of this browser's own storage, where a truncated value is possible and
    // must not take down the line that explains what is about to be revealed.
    price = `${secret.price} (unreadable)`;
  }
  // EXACT, not rounded to whole days. The first draft used `Math.round(seconds / 86_400)`, which
  // reads "0 days" for eight hours and "2 days" for thirty-six — on the one line whose job is to
  // let a bidder check that what is about to be revealed is what they bid.
  const delivery =
    secret.deliverySeconds % 86_400 === 0
      ? `${secret.deliverySeconds / 86_400} days to deliver`
      : `${secret.deliverySeconds} seconds to deliver`;
  return `${price} · ${delivery}`;
}

export const NO_FILE_CHOSEN_SAY =
  "No file was read, so nothing was checked. The reveal file this application downloaded when the bid was sealed is the one that would have been.";
export const FILE_NOT_JSON_SAY =
  "That file is not the reveal file: its contents are not JSON at all. The reveal file is the one this application downloaded when the bid was sealed, named sealedrfq-bid-<tender>-<address>.json.";
export const fileFieldSay = (field: string) =>
  `That reveal file is missing the ${field} the commitment is computed from, or holds it in a form this cannot read, so it is refused rather than used to build a reveal that would revert. Use the file this application downloaded when the bid was sealed, unedited.`;

export type RevealFileRead = { ok: true; secret: RevealSecret } | { ok: false; say: string };

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL_UNITS = /^[0-9]{1,39}$/;

const whole = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * The downloaded reveal file, read into a candidate secret. A null text is "no file was chosen",
 * which is a refusal with its own sentence rather than a silent return — it lives here, where it
 * can be tested, instead of in the component where it could not be.
 *
 * IT TAKES THE FIELDS IT NEEDS AND TOLERATES THE REST. The file is a serialised `SavedBid` and that
 * shape is going to GROW — the receipt and the reveal file are deliberately one artifact, so the
 * manifest root and a plain warning are being added to it. A strict exact-shape check would
 * therefore refuse every file written after that change, including the live reveal file of a bidder
 * whose deposit depends on it. So an unexpected field is ignored and a MISSING or MALFORMED one is
 * refused: a fresh object is built from the named fields, which makes tolerance the default rather
 * than a thing to remember.
 *
 * AND IT DOES NOT NEED ANYTHING THAT ONLY EXISTS AFTER THE COMMIT. There is no transaction hash in
 * the file and there never will be: the gate in `lib/v2/bidCommit.ts` writes the file BEFORE the
 * transaction exists, which is the whole point of the gate. `savedAt` is the moment of sealing and
 * is not read here at all.
 *
 * THE FILE'S OWN `commitHash` IS NOT READ EITHER, and `RevealSecret` has no field for it. It is the
 * file's claim about itself; the chain's is the authority, and `revealable` recomputes.
 *
 * `saltSource` AND `derivedBy` ARE CARRIED BUT INERT, which is why a file without them is read as
 * random rather than refused. Nothing consults a FILE's copy of either: `mayRederive` and
 * `revealPlan`'s own `mayDerive` read the localStorage record and only the record, so a crafted
 * `saltSource: "signature"` with a `derivedBy` in a file reaches no decision and can provoke no
 * wallet prompt. They are parsed because the panel displays what the record says, and validated
 * when present because a value that is there and unreadable is a corrupt file. That inertness — and
 * not "random is the safer reading" — is why the degradation is safe in both directions.
 *
 * THE PRICE MUST BE A STRING, which is the one field where tolerance would be a bug. `buildSavedBid`
 * writes it as a decimal string because JSON has no bigint, and a price in millionths of a USDC
 * passes 2^53 well inside `uint128` — so a JSON number would be parsed as a double and silently
 * rounded, giving a preimage that recomputes to a hash nothing matches. It is refused instead.
 */
export function readRevealFile(text: string | null): RevealFileRead {
  if (text === null) return { ok: false, say: NO_FILE_CHOSEN_SAY };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, say: FILE_NOT_JSON_SAY };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, say: FILE_NOT_JSON_SAY };
  }
  const f = body as Record<string, unknown>;

  if (!whole(f.chainId)) return { ok: false, say: fileFieldSay("chain id") };
  if (!whole(f.rfqId)) return { ok: false, say: fileFieldSay("tender number") };
  if (typeof f.bidder !== "string" || !HEX_ADDRESS.test(f.bidder)) {
    return { ok: false, say: fileFieldSay("bidding address") };
  }
  if (typeof f.price !== "string" || !DECIMAL_UNITS.test(f.price)) {
    return { ok: false, say: fileFieldSay("price") };
  }
  if (!whole(f.deliverySeconds)) return { ok: false, say: fileFieldSay("delivery time") };
  if (typeof f.proposalHash !== "string" || !HEX_32.test(f.proposalHash)) {
    return { ok: false, say: fileFieldSay("proposal hash") };
  }
  if (typeof f.salt !== "string" || !HEX_32.test(f.salt)) {
    return { ok: false, say: fileFieldSay("secret") };
  }
  let saltSource: SavedBid["saltSource"] = "random";
  if (f.saltSource !== undefined && f.saltSource !== null) {
    if (f.saltSource !== "signature" && f.saltSource !== "random") {
      return { ok: false, say: fileFieldSay("kind of secret") };
    }
    saltSource = f.saltSource;
  }
  let derivedBy: Hex | null = null;
  if (f.derivedBy !== undefined && f.derivedBy !== null) {
    if (typeof f.derivedBy !== "string" || !HEX_ADDRESS.test(f.derivedBy)) {
      return { ok: false, say: fileFieldSay("address that derived the secret") };
    }
    derivedBy = f.derivedBy as Hex;
  }

  return {
    ok: true,
    secret: {
      chainId: f.chainId as number,
      rfqId: f.rfqId as number,
      bidder: f.bidder as Hex,
      price: f.price,
      deliverySeconds: f.deliverySeconds as number,
      proposalHash: f.proposalHash as Hex,
      salt: f.salt as Hex,
      derivedBy,
      saltSource,
    },
  };
}

/**
 * Whether the reveal surface stands in for the commit surface on this tender.
 *
 * ASKED OF THE VERDICT AND NOT OF THE PHASE ALONE, which is what keeps `bidEligibility`'s ORDER
 * intact. A buyer's own tender and a company that never registered are refused BEFORE the phase is
 * looked at, so neither can reach this and neither is shown a reveal they have no bid in. Only a
 * refusal whose single cause is the phase is a refusal the reveal phase answers.
 *
 * An open bid is excluded because it has no secret: `placeOpenBid` carried the price in the clear
 * and there is nothing left to open.
 */
export function revealOffered(
  verdict: BidEligibility,
  facts: { phase: Phase; bidMode: "open" | "sealed" },
): boolean {
  if (verdict.can) return false;
  if (verdict.because !== "phase") return false;
  if (facts.bidMode !== "sealed") return false;
  return facts.phase === "Reveal";
}

/**
 * ============================================================================================
 * THE STATE SPACE, ENUMERATED — and why this exists instead of more conditions in the component.
 * ============================================================================================
 *
 * Three rounds of review on this surface found the same shape of defect three times, each one
 * introduced by the previous round's fix:
 *
 *   - a reveal that was sent reported "Nothing was revealed", because the sentence was gated on a
 *     receipt rather than on whether a transaction existed;
 *   - the button latched off after any attempt, because the gate was keyed on `sent` rather than on
 *     what the chain said;
 *   - "an earlier attempt is unaccounted for" printed above "was mined and reverted", because it
 *     was gated on `sent !== undefined`, which is true of both outcomes.
 *
 * Every one of those is the same mistake: a sentence or a control gated on a PROXY for the state
 * instead of on the state. A proxy is right for the cell the author was looking at and wrong for
 * the next cell somebody reaches, and nothing in a suite with no jsdom can see the difference —
 * which is why each one needed a reviewer reading JSX scope to find.
 *
 * So the states are written out here, once, and what is TRUE, what is OFFERED and what is SAID are
 * derived from them. `attemptSayings` switches exhaustively over the attempt, so a new phase is a
 * compiler error rather than a cell nobody filled in. The component renders the answer: it chooses
 * no sentence, hides no control and gates nothing on a proxy, which is the same division
 * `bidEligibility` and `nextCommitStep` already use on the commit half of this feature.
 *
 * THE TWO FACTS THAT WERE ONE. "A transaction was sent" and "this page does not know what became of
 * it" are different, and the second is the one the warning is about. They are separate inputs here
 * (`attempt`, `ledger`) with a comment on each, because conflating them was the third defect — and
 * the ledger is append-only, which is what stops the second from being dropped by the first.
 *
 * WHAT IS NOT DECIDED HERE: whether an offered control is clickable AT THIS INSTANT. That is one
 * uniform statement about an open wallet prompt, `walletBusy`, applied to every offered control by
 * the renderer. Offering a control is a statement about the state; disabling it for a second while
 * the wallet is open is not a state.
 */

/**
 * How far a reveal transaction has got, as the chain and the wallet have reported it.
 *
 * `refused` carries the wallet's own words because `describeTxError` writes them and they are what
 * the bidder must read; everything else in this union is a fact, not a sentence.
 */
export type RevealAttempt =
  | { phase: "none" }
  /** A wallet prompt for the SECRET is open. */
  | { phase: "signing" }
  /** A wallet prompt for the TRANSACTION is open. */
  | { phase: "sending" }
  /**
   * Something refused, and no transaction of this attempt exists. `by` is which thing refused,
   * because it decides whether "nothing was revealed" is worth saying: a wallet that declined a
   * transaction is exactly that statement, and a reveal file that would not parse is not about a
   * transaction at all. Review found the chain's own refusals arriving here too, printing one
   * sentence twice; the chain's answer reaches the panel through `target` and only through it.
   */
  | { phase: "refused"; by: "wallet" | "file"; say: string }
  /** A hash came back and its receipt could not be read; the chain has not been re-asked yet. */
  | { phase: "unconfirmed"; tx: Hex }
  /** The same, after the chain was re-asked and still reported the bid as sealed. */
  | { phase: "unaccounted"; tx: Hex }
  /** A receipt came back and it reverted. The bid is still sealed and the gas is spent. */
  | { phase: "reverted"; tx: Hex }
  /** A receipt came back successful. The strongest fact this page can hold. */
  | { phase: "confirmed"; tx: Hex };

/**
 * ============================================================================================
 * THE LEDGER — the facts about transactions that a change of state may not drop.
 * ============================================================================================
 *
 * `revealPanel` is exhaustive over STATES and blind to how a state was reached, which is the second
 * completeness property this surface was missing and the one that cost it a false sentence three
 * rounds running. The mechanism each time was the same: the current activity was replaced WHOLESALE
 * — `setAttempt({ phase: "refused", … })` — and a fact established by the activity it replaced went
 * with it. So "nothing was spent" printed over a revert's gas, and the hash the wallet had returned
 * vanished from the screen while its receipt was being waited for.
 *
 * WHY THIS IS A LEDGER AND NOT A TRANSITION TABLE. The brief asked for the transitions to be
 * enumerated; a table of (state, event) → state is one way, and it is the wrong one here, because
 * what goes wrong is not that a transition goes somewhere unexpected — it is that a transition
 * FORGETS. A table of every pair would have to be read to see that, and it grows as the square of
 * the phases. What the sentences actually need is four durable facts, and the property that makes
 * them safe is MONOTONICITY: a hash the wallet returned, a hash whose fate was never established, a
 * hash that reverted, and the hash that landed. None of them can stop being true, so none of them
 * may leave. Every write here appends, nothing removes, and that is one assertion over every write
 * rather than one per pair.
 *
 * KEYED TO ONE BID, because the facts are about one bid. A `sending` for the Safe's commitment is
 * not a fact about an owner's, and carrying it across a change of subject is the same class of
 * mistake in the other direction.
 *
 * AND STORED PER BID, WHICH IS WHERE MONOTONICITY NEARLY FAILED. Keying is necessary and not
 * sufficient: while one ledger was held in one slot, a write for a second bid REPLACED the first
 * bid's facts, and returning to the first bid printed "nothing has been spent on it" over spent gas
 * and a reverted hash. Append-only writes prevent a fact being dropped BY A WRITE and say nothing
 * about the store the writes go into, so the store is `RevealLedgers` — one ledger per subject —
 * and the property over it is that storing facts for one bid cannot reduce what is known about
 * another. The keying then refuses to SHOW another bid's facts without destroying them.
 *
 * WHAT EACH FACT ANSWERS, and nothing else does:
 *   `sent`        does a transaction exist at all? ("nothing was revealed" is false if one does)
 *   `unaccounted` is a fate unknown? (NOT the same question as "does a transaction exist")
 *   `reverted`    was gas spent? ("nothing was spent" is false if any did)
 *   `confirmed`   did one land?
 */
export type RevealLedger = {
  /** The bid these facts are about. Facts about another bid are not these facts. */
  subject: Hex;
  /** Every hash the wallet returned, oldest first. Held from the moment it is returned. */
  sent: ReadonlyArray<Hex>;
  /** Hashes whose fate this page never established. */
  unaccounted: ReadonlyArray<Hex>;
  /** Hashes whose receipt came back reverted: gas spent, bid still sealed. */
  reverted: ReadonlyArray<Hex>;
  /** The hash whose receipt came back successful, if one did. */
  confirmed: Hex | null;
};

export function emptyLedger(subject: Hex): RevealLedger {
  return { subject, sent: [], unaccounted: [], reverted: [], confirmed: null };
}

/**
 * THE FACTS FOR EVERY BID THIS PAGE HAS SENT FOR, which is what a single slot could not be.
 *
 * One entry per subject, and a subject appears at most once. A bidder who opens a second bid in the
 * same tender — a Safe's beside an owner's — makes the page hold two sets of facts at once, and the
 * first set is not evidence about the second nor rubbish to be overwritten by it.
 */
export type RevealLedgers = ReadonlyArray<RevealLedger>;

/** No transaction has been sent for any bid from this page yet. */
export const NO_LEDGERS: RevealLedgers = [];

/**
 * The ledger for THIS bid, or a fresh one. A ledger for another subject is not evidence about this
 * one, and silently reusing it is how a Safe's pending reveal would appear on an owner's panel.
 */
export function ledgerFor(held: RevealLedgers, subject: Hex | null): RevealLedger | null {
  if (subject === null) return null;
  return held.find((ledger) => same(ledger.subject, subject)) ?? emptyLedger(subject);
}

/**
 * Facts for one bid, stored BESIDE what is known about every other rather than over it.
 *
 * ONE STORE SHAPE, USED TWICE: here for the facts, and at `storeAttempt` for the activity. The two
 * are deliberately the same function in outline — find this subject's entry, write beside every
 * other subject's, never over one — because what they close is ONE defect in two objects. The
 * ruling this store already carries is that KEYED TO ONE BID IS NECESSARY AND NOT SUFFICIENT:
 * keying refuses to show another bid's facts and a single slot destroys them in the same move. The
 * activity holder was the one object that ruling had not been applied to, and it cost more than
 * this one did — `storeAttempt` has the measurement. A reader should find one pattern here, twice,
 * and not two patterns.
 *
 * AND THIS WRITE MERGES, which is the one place the two differ, for the reason this half exists:
 * the ledger's contents are DURABLE FACTS and the activity's are not. Every write in the component
 * builds its ledger from the value the render that started it captured, so a store that replaced
 * the subject's entry wholesale could REDUCE what is known about the bid it is about. Measured: two
 * sends for one bid dropped a hash, and a chain re-read that resolved after a revert stored the
 * ledger it had been rendered with, leaving `anyGasSpent` false and `latestHash` null — so the
 * panel printed "nothing has been spent on it" over spent gas, which is the sentence three rounds
 * of this task were spent on. Append-only per write was never enough on its own: the store has to
 * be append-only too, so that storing facts cannot reduce what is known about ANY bid, the one
 * being stored included.
 */
export function storeLedger(held: RevealLedgers, ledger: RevealLedger): RevealLedgers {
  const prior = held.find((other) => same(other.subject, ledger.subject)) ?? null;
  const merged = prior === null ? ledger : mergeLedger(prior, ledger);
  return [...held.filter((other) => !same(other.subject, ledger.subject)), merged];
}

/**
 * Two sets of facts about one bid, as the incoming facts REPLAYED over the ones already held.
 *
 * Written as the writes themselves rather than as a second statement of what they do: the union of
 * the hashes, the first landing being the one that revealed the bid, and a landing settling what
 * was outstanding all come from `noteSent`, `noteUnaccounted`, `noteReverted` and `noteConfirmed`,
 * so the merge cannot drift from the rules the monotonicity property already holds them to. A
 * second spelling of "union the four fields" could, and `noteConfirmed`'s exception is exactly the
 * sort of thing it would get wrong.
 */
function mergeLedger(prior: RevealLedger, incoming: RevealLedger): RevealLedger {
  let merged = prior;
  for (const tx of incoming.sent) merged = noteSent(merged, tx);
  for (const tx of incoming.unaccounted) merged = noteUnaccounted(merged, tx);
  for (const tx of incoming.reverted) merged = noteReverted(merged, tx);
  const landed = prior.confirmed ?? incoming.confirmed;
  if (landed !== null) merged = noteConfirmed(merged, landed);
  return { ...merged, subject: incoming.subject };
}

/**
 * THE CURRENT ACTIVITY, AND THE BID IT WAS STARTED FOR, held together.
 *
 * A wallet prompt open for one bid is not an open prompt for another, so the activity is keyed to a
 * subject like the facts are. What it is keyed to is the subject the activity itself was STARTED
 * for, recorded here when it starts — not the existence of a ledger, which was the previous
 * version's proxy for it. That proxy read "no transaction has been sent for this bid yet" as "this
 * activity belongs to another bid", so until the first hash came back the whole activity was
 * discarded: `walletBusy` was false while the first wallet prompt was open and every control stayed
 * clickable, a wallet that refused the first reveal said nothing at all, and `NOTHING_REVEALED_SAY`
 * could not be printed by the component in any state.
 *
 * AND HELD PER BID, WHICH IS THE RULING APPLIED TO THE ONE OBJECT IT HAD BEEN LEFT OFF. "Keyed to
 * one bid is necessary and not sufficient" was the ruling about the facts, and this was the object
 * nobody applied it to: while the activity sat in a single slot, an activity started for bid B
 * DESTROYED a live wallet prompt held for bid A. Measured for A: `walletBusy` false while its
 * prompt was open, `send-the-reveal` offered, the hint "ready", and a panel saying everything was
 * in order — so `disabled={busy}` was inert and A SECOND REVEAL COULD BE SENT for one bid, which is
 * a reverting transaction and its gas with no path that returns the deposit. Reached by switching
 * the wallet's account while A's prompt is open and then acting on the second bid's panel: the
 * review that found this said the file picker alone would do it, and a later measurement showed it
 * would not, because a send is started from a state where a candidate matches and `revealPanel`
 * returns before the upload is offered. The defect was real and its reachability was narrower than
 * first written. So the activity is stored per subject too, in
 * `storeLedger`'s shape: one reader, one writer, and a write that cannot displace another subject's
 * entry. What is keyed, and what the keying is to, do not change; the storage does.
 */
export type HeldAttempt = { subject: Hex; attempt: RevealAttempt };

/**
 * THE ACTIVITY FOR EVERY BID THIS PAGE HAS STARTED ONE FOR, which is what a single slot could not
 * be — `RevealLedgers` one object over, and for the same reason.
 *
 * One entry per subject, and a subject appears at most once. A wallet prompt open for one bid and
 * an activity on another bid's panel are two activities, and the first is not rubbish to be
 * overwritten by the second.
 */
export type HeldAttempts = ReadonlyArray<HeldAttempt>;

/** No activity has been started for any bid on this page yet. */
export const NO_ATTEMPTS: HeldAttempts = [];

/**
 * Start holding an activity against the bid it is for. There is no subject to hold it against when
 * there is no bid, and no activity can be about one either.
 */
export function heldFor(subject: Hex | null, attempt: RevealAttempt): HeldAttempt | null {
  return subject === null ? null : { subject, attempt };
}

/**
 * The activity for THIS bid: the one held against it, if one was started for it.
 *
 * `ledgerFor`'s shape, one object over. An activity held for another subject is not this bid's
 * activity, and no activity at all is not the same statement as "another bid's".
 */
export function attemptForSubject(held: HeldAttempts, subject: Hex | null): RevealAttempt {
  if (subject === null) return { phase: "none" };
  return held.find((one) => same(one.subject, subject))?.attempt ?? { phase: "none" };
}

/**
 * An activity for one bid, stored BESIDE every other bid's rather than over it. `storeLedger`'s
 * one write, one object over — see its comment for why these are one shape.
 *
 * It does not merge, and that is the difference between the two objects rather than an oversight:
 * an activity IS replaced wholesale when the next one starts, which is what an activity is, and
 * every fact a replaced one established lives in the ledger. What it may not do is replace an
 * activity held for a DIFFERENT bid. An activity that is held against no bid displaces nothing,
 * because there is no bid it could be about.
 */
export function storeAttempt(held: HeldAttempts, started: HeldAttempt | null): HeldAttempts {
  if (started === null) return held;
  return [...held.filter((other) => !same(other.subject, started.subject)), started];
}

const withHash = (hashes: ReadonlyArray<Hex>, tx: Hex): ReadonlyArray<Hex> =>
  hashes.some((h) => same(h, tx)) ? hashes : [...hashes, tx];

/** The wallet returned a hash. Recorded BEFORE the receipt is waited for — that is the whole rule. */
export function noteSent(ledger: RevealLedger, tx: Hex): RevealLedger {
  return { ...ledger, sent: withHash(ledger.sent, tx) };
}

/** A receipt that could not be read. The hash stays in `sent` as well: both facts are true. */
export function noteUnaccounted(ledger: RevealLedger, tx: Hex): RevealLedger {
  return {
    ...ledger,
    sent: withHash(ledger.sent, tx),
    unaccounted: withHash(ledger.unaccounted, tx),
  };
}

/** A receipt that reverted: gas spent, bid still sealed. */
export function noteReverted(ledger: RevealLedger, tx: Hex): RevealLedger {
  return { ...ledger, sent: withHash(ledger.sent, tx), reverted: withHash(ledger.reverted, tx) };
}

/**
 * A receipt that landed. It also settles any hash that was outstanding, because a revealed bid is
 * the answer to "what became of it" — but the hash is not removed from `sent`, because it was sent.
 */
export function noteConfirmed(ledger: RevealLedger, tx: Hex): RevealLedger {
  return {
    ...ledger,
    sent: withHash(ledger.sent, tx),
    unaccounted: [],
    // THE FIRST ONE TO LAND IS THE ONE THAT REVEALED THE BID, and a later note does not replace it.
    // The monotonicity test found this: written as `confirmed: tx` it overwrote an earlier landing,
    // which is unreachable today — the registry refuses a second reveal — and is still a fact being
    // dropped by a write whose whole contract is that it does not drop facts.
    confirmed: ledger.confirmed ?? tx,
  };
}

/** Whether any transaction exists for this bid at all. */
export function anySent(ledger: RevealLedger | null): boolean {
  return ledger !== null && ledger.sent.length > 0;
}

/** Whether gas has been spent on this bid: a reverted receipt, or a landed one. */
export function anyGasSpent(ledger: RevealLedger | null): boolean {
  return ledger !== null && (ledger.reverted.length > 0 || ledger.confirmed !== null);
}

/** Whether a hash's fate was never established. NOT the same question as `anySent`. */
export function anyUnaccounted(ledger: RevealLedger | null): boolean {
  return ledger !== null && ledger.unaccounted.length > 0;
}

/** The furthest-along hash this page holds for this bid, for the row that shows it. */
export function latestHash(ledger: RevealLedger | null): Hex | null {
  if (ledger === null) return null;
  return ledger.confirmed ?? ledger.sent[ledger.sent.length - 1] ?? null;
}

/**
 * THE HASH THIS STATE HAS TO SHOW, as one answer, because two sentences say "the hash is above"
 * and that is a claim about a row somebody has to render.
 *
 * The durable fact first, and the activity's own hash as the fallback: a phase that carries a `tx`
 * is a phase in which a transaction exists, whatever the ledger was handed. The panel's `shows` and
 * the row the component renders both come from here, so neither can claim a hash the other has not
 * got — which is the shape of mistake `SENTENCE_CLAIMS` now covers for `shows` as well as `offers`.
 */
export function revealHash(attempt: RevealAttempt, ledger: RevealLedger | null): Hex | null {
  return latestHash(ledger) ?? ("tx" in attempt ? attempt.tx : null);
}

/**
 * What a fresh chain answer settles about a transaction whose receipt could not be read.
 *
 * This is the transition the "read the chain again" control exists for, and it is a decision rather
 * than a refresh: a chain that now reports the bid revealed says the submission landed, a chain that
 * still reports it sealed says the hash is UNACCOUNTED FOR rather than merely unread — which is
 * what lets the reveal be offered again honestly — and a chain that would not answer settles
 * nothing at all and must not be allowed to look like either.
 */
export function settleAttempt(attempt: RevealAttempt, read: CommitmentRead | null): RevealAttempt {
  if (attempt.phase !== "unconfirmed") return attempt;
  if (read === null || !read.ok) return attempt;
  return read.revealed
    ? { phase: "confirmed", tx: attempt.tx }
    : { phase: "unaccounted", tx: attempt.tx };
}

/**
 * WHAT THAT FRESH ANSWER RECORDS DURABLY, which `settleAttempt` alone did not.
 *
 * A chain re-read that discovers the bid landed is the strongest fact this page can hold, and it
 * arrives through the one control built for it — so recording it only in the activity put it in the
 * half that is explicitly not durable, and the next change of activity would have dropped it. An
 * answer that still reports the bid sealed says the hash is unaccounted for rather than merely
 * unread, which is a durable fact too; an answer that settled nothing writes nothing.
 */
export function noteSettled(ledger: RevealLedger, settled: RevealAttempt): RevealLedger {
  if (settled.phase === "confirmed") return noteConfirmed(ledger, settled.tx);
  if (settled.phase === "unaccounted") return noteUnaccounted(ledger, settled.tx);
  return ledger;
}

/** Whether a wallet prompt is open, which is the one reason an offered control is not clickable. */
export function walletBusy(attempt: RevealAttempt): boolean {
  return attempt.phase === "signing" || attempt.phase === "sending";
}

export type RevealControl =
  | "connect-a-wallet"
  | "switch-the-chain"
  | "read-the-chain-again"
  | "sign-the-secret-again"
  | "upload-a-file"
  | "remove-the-file"
  | "send-the-reveal";

/** The data a state shows. Figures and addresses are data; `says` holds the sentences. */
export type RevealDatum = "the-bid" | "the-commitment" | "the-candidate" | "the-transaction";

export type RevealSaying = { tone: "note" | "warn"; say: string };

export type RevealPanel = {
  /** A short label for the heading, which is itself a thing said. */
  hint: string;
  /** Every sentence, in order, each once. See `onlyOnce`. */
  says: ReadonlyArray<RevealSaying>;
  offers: ReadonlyArray<RevealControl>;
  shows: ReadonlyArray<RevealDatum>;
};

/**
 * The sentences, each said once.
 *
 * BY CONSTRUCTION AND NOT BY CARE, which is the lesson of how the duplicate arrived. A failed
 * pre-flight chain read was recorded as a wallet refusal carrying the chain's own sentence, and the
 * panel then printed that sentence again from `target` — three sayings, two unique, with a
 * duplicate React key to match. The component no longer does that, and it is also no longer the
 * only thing standing between a duplicate and the screen: this layer owns what is said, so it owns
 * saying it once, whatever it is handed.
 */
function onlyOnce(says: ReadonlyArray<RevealSaying>): ReadonlyArray<RevealSaying> {
  const seen = new Set<string>();
  return says.filter((saying) => {
    if (seen.has(saying.say)) return false;
    seen.add(saying.say);
    return true;
  });
}

export const CONNECT_TO_LOOK_SAY =
  "Connect a wallet to open a sealed bid. Which bid there is to open, and which account may open it, are both facts about an address rather than about your sign-in.";
export const READING_COMMITMENT_SAY =
  "Reading the commitment this tender holds for your bid, which is what every candidate secret is checked against.";
export const WRONG_CHAIN_SAY =
  "Your wallet is on a different network from the tender. Switch it before revealing: a reveal sent on another network reaches no registry at all, and this one's reveal window keeps running.";
export const SIGN_AGAIN_SAY =
  "The secret for this bid was derived from a wallet signature, so it can be produced again by signing the same message from the address named above. The signature is checked against the commitment before anything is offered.";
export const REVEAL_SENT_SAY =
  "Revealed. The registry now holds your price and your delivery time, and they are compared against the other revealed bids at award. Keep the reveal file until the tender is awarded and your deposit is settled.";
export const REVEAL_UNCONFIRMED_SAY =
  "Your wallet submitted the reveal and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it: if it landed, this bid is already revealed and nothing further is needed, and if it did not, the bid is still sealed and can still be revealed. The hash is above.";
export const EARLIER_ATTEMPT_SAY =
  "A reveal was submitted from this page earlier and this page never established what became of it; its hash is above. If it landed, this bid is already revealed and nothing further is needed. If it did not, the bid is still sealed: a second reveal that arrives after a first one reverts and costs only its gas, which is cheaper than a reveal window that closes.";
export const REVEAL_SURFACE_SAY =
  "A sealed bid is opened by re-supplying the exact secret it was sealed with. Every candidate secret is checked by recomputing the commitment and comparing it against the one this tender holds on chain, so nothing is sent on the strength of where it came from.";
export const READY_SAY =
  "The secret below opens the commitment this tender holds, and the wallet connected is the address the commitment names, so the reveal is offered. Check the price and the delivery time against what you sealed before you send it: the reveal opens the bid at those figures and they cannot be changed afterwards.";
export const ASK_FOR_THE_FILE_SAY =
  "Nothing this browser holds opens the commitment this tender holds, so the reveal file is what is needed: upload the JSON file this application made you download when you sealed the bid. It is read in this browser, its commitment is recomputed here, and it never leaves the page.";
export const NOTHING_REVEALED_SAY =
  "Nothing was revealed: no reveal transaction has been submitted from this page for this bid, so the bid is exactly as it was and nothing has been spent on it.";

/**
 * THE SENTENCE THAT READS THE ONE DURABLE FACT NOTHING WAS READING.
 *
 * Of the four facts, `reverted` was the one no sentence asked about: it suppressed
 * `NOTHING_REVEALED_SAY` through `anySent`, which is a superset of it, so the surface never
 * actually said that gas had gone. A bidder who reverted and then did anything else — declined a
 * retry, uploaded a file, opened another bid and came back — lost the only notice that it had
 * happened, because `REVEAL_REVERTED_SAY` belongs to the activity and the activity had moved on.
 *
 * It states the cost and not the outcome, because the ledger holds both a reverted hash and a
 * landed one and this sentence is true of either. Which of them it was is `REVEAL_REVERTED_SAY`'s
 * and `REVEAL_SENT_SAY`'s to say, and those two phases say it instead of this.
 */
export const GAS_ALREADY_SPENT_SAY =
  "Gas has already been spent on this bid: a reveal transaction sent from this page was mined, so that cost is gone whether or not it opened the bid. Its hash is above, and it stays a fact about this bid however this panel changes afterwards.";

/**
 * The reverted sentence, and the reason it does not blame the secret.
 *
 * A CANDIDATE ONLY EVER REACHES THE TRANSACTION BY OPENING THE CHAIN'S OWN COMMITMENT — that is
 * what `revealable` is for. So the figures that were sent recomputed to exactly the hash the
 * registry holds, and a revert therefore CANNOT mean the secret was wrong. The first draft said "a
 * revert here means one of those is not what the commitment hides", which sent a bidder with a
 * deposit at stake looking for a better secret they do not have and could not use.
 *
 * What is left is the account it was sent from, the reveal window having closed, and the bid having
 * already been revealed — most likely by an earlier attempt from this page. All three are answered
 * by asking the chain again, which is the control this state offers.
 *
 * AND IT NO LONGER ASSERTS THAT THE WINDOW IS OPEN. The sentence used to end "and the reveal window
 * is still running while this is read", which is FALSE in the most plausible instance of the very
 * cause it lists two clauses earlier: `revealOffered` gates this surface on `facts.phase ===
 * "Reveal"` read at render, so the window closing while the page is open is exactly how a reveal
 * reverts for that reason, and the sentence then told the bidder the opposite of what had happened.
 * The clause was residue of an instruction that moved to a sentence emitted only in the branch that
 * offers the control it names; nothing needs it, and a sentence this surface prints over spent gas
 * is the last place to carry a presupposition it cannot check.
 */
export const REVEAL_REVERTED_SAY =
  "The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent. The secret was not the problem: the figures sent recomputed to exactly the commitment this tender holds, which is the only reason they were offered at all. What the registry refuses over now is the account that sent it, the reveal window having closed, or this bid having already been revealed — by an earlier attempt from this page, most likely. Only what the registry holds now says which.";
export const REVERT_NOT_A_FILE_PROBLEM_SAY =
  "Another reveal file will not help while this one still opens the commitment, so none is asked for: the secret that was sent already matched this tender's commitment, and every other file either matches that same commitment or is refused by the same check. Read the chain again instead: what the registry holds now is the only thing that says which of the three reasons it refused over.";

/**
 * Everything the panel is derived from. Each field is one layer's answer, so nothing here is a
 * restatement: `target` is `revealTarget`'s, `plan` is `revealPlan`'s, `sender` is
 * `mayRevealFrom`'s, `deriver` is `mayRederive`'s.
 */
export type RevealFacts = {
  connected: Hex | null;
  wrongChain: boolean;
  /** `revealTarget`'s answer, or null while the chain has not answered yet at all. */
  target: RevealTarget | null;
  /** `revealPlan`'s answer, or null when there is no sealed commitment to plan against. */
  plan: RevealPlan | null;
  /** `mayRevealFrom`'s verdict for the matched candidate, or null when none matched. */
  sender: SenderVerdict | null;
  deriver: DeriveOffer;
  attempt: RevealAttempt;
  /**
   * The durable facts about transactions for THIS bid, or null when there is no subject.
   *
   * SEPARATE FROM `attempt` BECAUSE THEY OUTLIVE IT. `attempt` is the current activity and is
   * replaced wholesale; the ledger is append-only. "A transaction exists", "its fate is unknown"
   * and "gas was spent" are three different questions, and reading any of them off `attempt` is
   * what printed "nothing was spent" over a revert's gas.
   */
  ledger: RevealLedger | null;
  fileLoaded: boolean;
  subjectFrom: RevealSubject["from"];
};

/**
 * WHAT EACH SENTENCE CLAIMS ABOUT THE CONTROLS, declared, so a state cannot say one thing and offer
 * another.
 *
 * THE DEFECT THIS EXISTS FOR, because it is round 1's in mirror image. Round 1 told a bidder to try
 * the next recovery while disabling the control that would: it INSTRUCTED an action it forbade.
 * Review then found the reverse — the panel asked for the reveal file and, beneath the upload,
 * explained that the upload was not offered. That state is one of the many the cross product walks
 * and it passed every invariant, because no invariant related a sentence that mentions a control to
 * whether the control is there. (No count here: the only honest place for the size of that space is
 * the assertion in the test that computes it, and a copy of it in prose went stale twice.)
 *
 * SO THE RELATION IS DECLARED AND NOT INFERRED. A sentence that tells the bidder to use a control
 * `requires` it; one that explains a control's absence `denies` it; the test asserts both in every
 * state. A sentence not listed here claims nothing about any control, and that is a claim too: the
 * test also asserts that `attemptSayings` — which cannot see the offers — emits only unlisted
 * sentences. The control-naming ones are emitted by `revealPanel`, beside the decision they name.
 *
 * AND EVERY SENTENCE IS IN HERE, INCLUDING THE ONES THAT CLAIM NOTHING, which is the half that made
 * the whole table detectable. "A sentence not listed claims nothing" was true of the table and
 * invisible to the suite: nothing recorded which sentences had been looked at, so a sentence that
 * named a control in wording nobody had listed was silent, and a phrase list can never tell you it
 * is short. The test asserts this table's keys against the exported `*_SAY` constants it reads off
 * disk, with an explicit written-out bucket for the two sentences that are not panel sentences at
 * all (a button's label and the surface's header) which it also asserts is disjoint from everything
 * the panels emit — and, from the other end, that every sentence the panels DO emit is a key here,
 * which is the direction that can see an inline string literal. A new sentence is therefore a
 * failing test until its author classifies it, whatever words it uses; an entry declaring nothing
 * is a classification somebody made, and it lands in the diff as a row to approve.
 *
 * Three sentences were reworded rather than listed, for the reason that choice is available at all:
 * they are emitted in states that cannot offer what they named. The rejected-candidate sentences
 * appear even when a later candidate matched and the upload is gone; `REVEAL_UNCONFIRMED_SAY` and
 * `EARLIER_ATTEMPT_SAY` appear with no wallet connected. A sentence may name a control only if
 * every state that emits it offers that control — otherwise it states the fact and the control
 * carries its own label.
 */
export const SENTENCE_CLAIMS: ReadonlyArray<{
  say: string;
  requires?: ReadonlyArray<RevealControl>;
  denies?: ReadonlyArray<RevealControl>;
  /**
   * AND WHAT IT CLAIMS IS ON THE PANEL, because a sentence can point at a row as easily as at a
   * button. Review probed a state inside the enumeration where a sentence said "the hash is above"
   * and no transaction row was rendered: F1's class, one dimension over. "Shows" is the same
   * relation against `shows` rather than `offers`, declared the same way and asserted in every
   * state by the same invariant.
   */
  shows?: ReadonlyArray<RevealDatum>;
}> = [
  { say: CONNECT_TO_LOOK_SAY, requires: ["connect-a-wallet"] },
  { say: WRONG_CHAIN_SAY, requires: ["switch-the-chain"] },
  { say: SIGN_AGAIN_SAY, requires: ["sign-the-secret-again"], shows: ["the-bid"] },
  { say: ASK_FOR_THE_FILE_SAY, requires: ["upload-a-file"] },
  { say: DERIVER_NOT_CONNECTED_SAY, requires: ["upload-a-file"], shows: ["the-bid"] },
  { say: FILE_NAMES_SUBJECT_SAY, requires: ["remove-the-file"] },
  { say: READY_SAY, requires: ["send-the-reveal"], shows: ["the-candidate"] },
  {
    say: REVERT_NOT_A_FILE_PROBLEM_SAY,
    requires: ["read-the-chain-again"],
    denies: ["upload-a-file"],
  },
  { say: NOT_THE_BIDDER_SAY, shows: ["the-bid"] },
  { say: REVEAL_UNCONFIRMED_SAY, shows: ["the-transaction"] },
  { say: EARLIER_ATTEMPT_SAY, shows: ["the-transaction"] },
  { say: GAS_ALREADY_SPENT_SAY, shows: ["the-transaction"] },
  // AND THE REST OF THE SENTENCES, CLASSIFIED — which for most of them is "claims nothing".
  //
  // Two of them do claim something and had nobody watching: both explain why no second reveal is
  // offered, and both are emitted only where it is not. The others instruct nothing and point at no
  // row, and saying so here is what makes them looked-at rather than unlisted. The ones that reach
  // the panel through `attempt.say` could not hold a claim about a control in any case — the
  // function that emits them cannot see the offers, which is its own assertion.
  { say: REVEAL_UNREADABLE_SAY },
  { say: NO_COMMITMENT_SAY },
  { say: ALREADY_REVEALED_SAY, denies: ["send-the-reveal"] },
  { say: RECORD_REJECTED_SAY },
  { say: DERIVED_REJECTED_SAY },
  { say: FILE_REJECTED_SAY },
  { say: CONNECT_TO_REVEAL_SAY, denies: ["send-the-reveal"] },
  { say: NO_FILE_CHOSEN_SAY },
  { say: FILE_NOT_JSON_SAY },
  { say: READING_COMMITMENT_SAY },
  { say: REVEAL_SENT_SAY },
  { say: NOTHING_REVEALED_SAY },
  { say: REVEAL_REVERTED_SAY },
];

/**
 * THE PHRASES BY WHICH A SENTENCE NAMES A CONTROL, so the claims table cannot be quietly emptied.
 *
 * `SENTENCE_CLAIMS` is only as strong as its contents, and review's mutation proved it: emptying
 * the table left every state passing the invariant it exists for. A declaration that can be deleted
 * without consequence is the vacuity problem one level up from a green mutation.
 *
 * So the table has a completeness check as well as a correctness one. Any sentence the panel can
 * emit which contains one of these phrases must carry a claim about that control — which makes both
 * emptying the table and adding a control-naming sentence without a claim a failing test.
 *
 * AND THE CHECK RUNS BOTH WAYS, which is the half it was missing. Pinned only by cardinality, the
 * phrases could be replaced with typos while the count held: review did exactly that, kept six
 * entries and ten phrases, and the suite stayed green — a phrase that matches nothing is invisible
 * to a one-directional check, and composing that with a sentence phrased outside the list defeated
 * the whole property in two edits that were each green alone. So every phrase here must match at
 * least one sentence the panel actually emits. A phrase that matches nothing is dead evidence and
 * fails, whether it was never right or stopped being right when a sentence was reworded.
 *
 * WHAT A PHRASE LIST STILL CANNOT DO, said plainly rather than left to be rediscovered: it sees the
 * wordings somebody thought of. A sentence that names a control in words nobody listed is still
 * invisible, and no assertion inside this property can tell you the list is short — only reading
 * the sentences can. The bidirectional check narrows that to "short", from "short or neutered".
 */
export const CONTROL_PHRASES: ReadonlyArray<{ control: RevealControl; phrases: ReadonlyArray<string> }> =
  [
    { control: "upload-a-file", phrases: ["upload the", "none is asked for"] },
    { control: "remove-the-file", phrases: ["remove it"] },
    // THE IMPERATIVE AND NOT A LABEL. "Connect a wallet" is this control's own wording and saw only
    // itself; three sentences in the tree told a bidder to connect an address in states with no
    // connect control, and the list could not see any of them. The capital was justified here as
    // "every sentence that describes the wallet says 'connected', and only an instruction says
    // 'Connect '" — and that second half was WRONG. `NO_COMMITMENT_SAY` ended "connect that wallet",
    // lowercase, in states reached only with a wallet already connected and this control absent, and
    // the list never saw it: a sixth instance of the class, found by declaring the sentence honestly
    // rather than by a phrase. That sentence states the fact now. The phrase stays capitalised,
    // because the lowercase word appears in sentences that only describe the connection — and the
    // detector that actually covers this is `SENTENCE_CLAIMS` being complete over the exported
    // sentences, which is a question asked of every sentence rather than a search for the wordings
    // somebody thought to list.
    { control: "connect-a-wallet", phrases: ["Connect "] },
    { control: "switch-the-chain", phrases: ["Switch it before"] },
    { control: "sign-the-secret-again", phrases: ["by signing the same message"] },
    { control: "send-the-reveal", phrases: ["so the reveal is offered"] },
    { control: "read-the-chain-again", phrases: ["Read the chain again"] },
  ];

/**
 * AND THE SAME, FOR THE ROWS A SENTENCE POINTS AT. The relation `SENTENCE_CLAIMS` declares against
 * `shows` needs its own completeness check, for the reason the control one does: a declaration is
 * only as strong as its contents, and nothing inside it can say it is short.
 *
 * Three of the four data have a phrasing in the tree; `the-commitment` has none, because no
 * sentence points at the commitment row — they all name the commitment as the thing a candidate is
 * checked against rather than as something on the panel. An empty entry would be a dead phrase, so
 * there is no entry, and that is the limit named in `CONTROL_PHRASES` above rather than a hole
 * being hidden.
 */
export const DATUM_PHRASES: ReadonlyArray<{ datum: RevealDatum; phrases: ReadonlyArray<string> }> = [
  { datum: "the-transaction", phrases: ["hash is above"] },
  { datum: "the-bid", phrases: ["address shown above", "address named above"] },
  { datum: "the-candidate", phrases: ["the price and the delivery time"] },
];

/**
 * What each attempt phase says. Exhaustive: an added phase is a compiler error here, which is the
 * property that makes "a state nobody wrote a sentence for" impossible rather than unlikely.
 *
 * IT IS HANDED THE LEDGER AND NOT A NULLABLE HASH, which is what stops it lying about a state it
 * cannot see the history of. "Nothing was revealed" is a claim about whether a transaction exists
 * at all, and a `refused` that follows a revert is a state where one does — the previous version
 * read a field a revert never set, and printed it over spent gas.
 *
 * An unaccounted hash is named ALONGSIDE this phase's own sentence rather than instead of it,
 * because both facts can hold at once — an earlier submission of unknown fate and a later attempt
 * that reverted — and a surface that says only one of them is wrong about the other.
 *
 * Nothing here names a control: this function cannot see the offers. See `SENTENCE_CLAIMS`.
 */
export function attemptSayings(
  attempt: RevealAttempt,
  ledger: RevealLedger | null,
): ReadonlyArray<RevealSaying> {
  const earlier: RevealSaying[] =
    !anyUnaccounted(ledger) || attempt.phase === "unaccounted"
      ? []
      : [{ tone: "warn", say: EARLIER_ATTEMPT_SAY }];
  /**
   * And the gas, which is the fact the activity cannot carry. Not in the two phases whose own
   * sentence already accounts for the cost — a revert says the gas is spent and a landing says the
   * bid is revealed — so this is what is left: every state the bidder reaches AFTER one of those.
   */
  const spent: RevealSaying[] =
    !anyGasSpent(ledger) || attempt.phase === "reverted" || attempt.phase === "confirmed"
      ? []
      : [{ tone: "warn", say: GAS_ALREADY_SPENT_SAY }];
  switch (attempt.phase) {
    case "none":
    case "signing":
    case "sending":
      return [...earlier, ...spent];
    case "refused":
      // "Nothing was revealed" is true only where NO transaction exists for this bid — not merely
      // where none is outstanding. A revert leaves one, and it leaves spent gas with it. And it is
      // only worth saying about a WALLET's refusal: a file that would not parse is not a statement
      // about a transaction, so pairing it with one was answering a question nobody asked.
      return anySent(ledger) || attempt.by === "file"
        ? [...earlier, ...spent, { tone: "warn", say: attempt.say }]
        : [{ tone: "warn", say: NOTHING_REVEALED_SAY }, { tone: "warn", say: attempt.say }];
    case "unconfirmed":
      return [...spent, { tone: "warn", say: REVEAL_UNCONFIRMED_SAY }];
    case "unaccounted":
      return [...spent, { tone: "warn", say: EARLIER_ATTEMPT_SAY }];
    case "reverted":
      return [...earlier, { tone: "warn", say: REVEAL_REVERTED_SAY }];
    case "confirmed":
      return [{ tone: "note", say: REVEAL_SENT_SAY }];
    default: {
      const unhandled: never = attempt;
      throw new Error(`unhandled reveal attempt phase: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Whether a phase answers the panel on its own — before the chain and the candidates are consulted
 * — and what it offers when it does.
 *
 * THE SECOND `never`, AND THE HALF IT WAS MISSING. `attemptSayings` forced a new phase to declare
 * what it SAYS; nothing forced it to declare what it OFFERS, so a ninth phase compiled with no
 * controls at all and no error. Review found exactly one `never` for that reason. This is the same
 * mechanism applied to the other half.
 *
 * `confirmed` offers nothing because there is nothing left to do. `unconfirmed` offers the chain,
 * because asking it is the only thing that settles the hash — unless no wallet is connected, in
 * which case the chain cannot be asked about anybody and connecting one comes first.
 */
export function attemptOwnsThePanel(
  attempt: RevealAttempt,
  connected: Hex | null,
): ReadonlyArray<RevealControl> | null {
  switch (attempt.phase) {
    case "confirmed":
      return [];
    case "unconfirmed":
      return connected === null ? ["connect-a-wallet"] : ["read-the-chain-again"];
    case "none":
    case "signing":
    case "sending":
    case "refused":
    case "unaccounted":
    case "reverted":
      // The chain's answer and the candidates decide these, which is further down `revealPanel`.
      return null;
    default: {
      const unhandled: never = attempt;
      throw new Error(`unhandled reveal attempt phase: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * The whole surface, as one answer: what this state shows, offers and says.
 *
 * THE ORDER OF THE BRANCHES IS THE ORDER OF AUTHORITY. A successful receipt is a later and stronger
 * fact than any chain read this page is holding, so it wins. A hash whose receipt could not be read
 * comes next, because the only sensible next act is asking the chain. Then the wallet, then the
 * chain's answer, and only inside a sealed commitment do the candidates matter.
 *
 * THE FILE IS REMOVABLE FROM EVERY STATE THAT COULD BE ABOUT THE WRONG BID. An uploaded file can
 * name the subject, so any state reached while one is loaded might be describing somebody else's
 * bid — including the states that offer nothing and used to hide the control that would undo it.
 * The two exceptions are the two states that are about a transaction this page itself sent, where
 * the subject is settled by the fact that it sent one.
 */
export function revealPanel(f: RevealFacts): RevealPanel {
  const says = [...attemptSayings(f.attempt, f.ledger)];
  const offers: RevealControl[] = [];
  const shows: RevealDatum[] = [];
  const hasTx = revealHash(f.attempt, f.ledger) !== null;

  /**
   * The phases that answer on their own, and what they offer — decided by a switch that is
   * exhaustive over the phase, so a ninth one has to declare its controls and not only its words.
   */
  const owned = attemptOwnsThePanel(f.attempt, f.connected);
  if (owned !== null) {
    const settled: RevealSaying[] = [...says];
    if (owned.includes("connect-a-wallet")) {
      settled.push({ tone: "note", say: CONNECT_TO_LOOK_SAY });
    }
    return {
      hint: f.attempt.phase === "confirmed" ? "revealed" : "submitted, not confirmed here",
      says: onlyOnce(settled),
      offers: owned,
      shows: f.attempt.phase === "confirmed" ? ["the-transaction"] : ["the-bid", "the-transaction"],
    };
  }

  /**
   * The file escape, and the sentence that explains why the panel is about the file's bid.
   *
   * THE SENTENCE IS EMITTED ONLY WHERE THE CONTROL IS, which is `SENTENCE_CLAIMS`' rule rather than
   * a judgement: it ends "remove it", and review found it printing with no remove control in the
   * states where no wallet is connected. A sentence may name a control only where the control is.
   */
  const escape = (into: RevealSaying[]) => {
    if (!f.fileLoaded) return;
    offers.push("remove-the-file");
    if (f.subjectFrom === "file") into.unshift({ tone: "warn", say: FILE_NAMES_SUBJECT_SAY });
  };

  if (f.connected === null) {
    return {
      hint: "no wallet",
      says: onlyOnce([...says, { tone: "note", say: CONNECT_TO_LOOK_SAY }]),
      offers: ["connect-a-wallet"],
      shows: hasTx ? ["the-transaction"] : [],
    };
  }
  if (f.target === null) {
    escape(says);
    says.push({ tone: "note", say: READING_COMMITMENT_SAY });
    return {
      hint: "reading the chain",
      says: onlyOnce(says),
      offers,
      shows: hasTx ? ["the-bid", "the-transaction"] : ["the-bid"],
    };
  }
  if (!f.target.reveal) {
    // WHEN THE CHAIN SAYS THE BID IS REVEALED IT SUPERSEDES WHATEVER THIS PAGE BELIEVED ABOUT ITS
    // OWN TRANSACTION. "The bid is still sealed" and "this page never established what became of
    // it" are both answered the moment that is true, so those sentences are dropped rather than
    // printed beneath one that settles them. The other two refusals (the chain would not answer,
    // there is no commitment here) settle nothing, so the attempt keeps its words there: a wallet's
    // refusal is still what the bidder needs to read.
    //
    // Compared against this module's own constant by identity, the way `authorityBeforePrice`
    // recognises its deferred refusals, so renaming a sentence cannot leave this matching nothing.
    const superseded = f.target.say === ALREADY_REVEALED_SAY;
    const said = superseded ? [] : says;
    offers.push("read-the-chain-again");
    // The same escape as every other branch, and `escape` takes the array because THIS branch is
    // the one that replaces it. The round that wrote the two lines out again here left a verbatim
    // duplicate of a logic block, where a divergence in the sentence would have gone unnoticed.
    escape(said);
    said.push({ tone: "warn", say: f.target.say });
    return {
      hint: "nothing to open",
      says: onlyOnce(said),
      offers,
      shows: hasTx ? ["the-bid", "the-transaction"] : ["the-bid"],
    };
  }

  // The chain says there is a sealed commitment, so from here the candidates decide.
  shows.push("the-bid", "the-commitment");
  if (hasTx) shows.push("the-transaction");
  for (const rejected of f.plan?.rejected ?? []) {
    says.push({ tone: "warn", say: rejected.say });
  }

  // Offered from here down, and BEFORE the wrong-network branch: reading `getBid` goes through this
  // build's own client with an explicit chain id, so it does not need the wallet to be on the right
  // network — and a bidder on the wrong network still needs to be able to ask what the chain says.
  offers.push("read-the-chain-again");

  if (f.wrongChain) {
    says.push({ tone: "warn", say: WRONG_CHAIN_SAY });
    offers.push("switch-the-chain");
    escape(says);
    return { hint: "wrong network", says: onlyOnce(says), offers, shows };
  }

  const use = f.plan?.use ?? null;
  if (use !== null) {
    shows.push("the-candidate");
    // A REVERT IS NOT A REASON TO ASK FOR ANOTHER FILE, and this is the only place that can say so,
    // because it is the only place that knows a candidate still matches. A candidate reaches the
    // transaction only by opening the chain's own commitment, so a revert cannot mean the secret was
    // wrong — and while this one still opens it, no other file could become the one used.
    if (f.attempt.phase === "reverted") {
      says.push({ tone: "note", say: REVERT_NOT_A_FILE_PROBLEM_SAY });
    }
    if (f.sender?.may === true) {
      // EVERY STATE SAYS SOMETHING, this one included. A state with controls and no words is the
      // shape that printed "try the next recovery below" with no recovery below it, so the state
      // where everything is in order says that it is, and what to check before sending.
      says.push({ tone: "note", say: READY_SAY });
      offers.push("send-the-reveal");
      escape(says);
      return {
        hint: f.attempt.phase === "reverted" ? "reverted" : "ready",
        says: onlyOnce(says),
        offers,
        shows,
      };
    }
    // No verdict about the sender is a refusal and not a pass, the way `bidderPermits` treats a
    // missing eligibility verdict — and it is a refusal with the words for it rather than a state
    // that offers nothing and explains nothing.
    says.push({ tone: "warn", say: f.sender === null ? CONNECT_TO_REVEAL_SAY : f.sender.say });
    escape(says);
    return { hint: "not the bidding account", says: onlyOnce(says), offers, shows };
  }

  // Nothing has opened the commitment yet, so what is offered is the next recovery. The upload is
  // offered here in every phase, the reverted one included: with no candidate matching, another
  // file is the recovery, and the sentence that explains its absence is not emitted.
  if (f.plan?.next === "signature") {
    if (f.deriver.may) {
      says.push({ tone: "note", say: SIGN_AGAIN_SAY });
      offers.push("sign-the-secret-again");
    } else if ("say" in f.deriver) {
      says.push({ tone: "warn", say: f.deriver.say });
    }
  }
  says.push({ tone: "note", say: ASK_FOR_THE_FILE_SAY });
  offers.push("upload-a-file");
  escape(says);
  return { hint: "no secret yet", says: onlyOnce(says), offers, shows };
}
