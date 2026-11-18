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
  "This tender holds no sealed bid from this address, so there is nothing here to reveal. If the bid was committed from a different wallet, connect that wallet: the commitment belongs to the address that sent it.";
export const ALREADY_REVEALED_SAY =
  "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed and nothing is offered: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal.";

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
  "This browser's own record of the bid does not open the commitment the chain holds: its recomputed commitment is a different hash. The record is not used, because a reveal computed from it would revert and could not be sent again. Another recovery is offered below.";
export const DERIVED_REJECTED_SAY =
  "The secret re-derived from that signature does not open the commitment the chain holds. Signing the same message is only repeatable while the wallet signs the same way, which is not something the standard guarantees, so the signature is not used. Upload the reveal file you downloaded when you sealed the bid.";
export const FILE_REJECTED_SAY =
  "That reveal file does not open the commitment the chain holds for this bid: recomputing the commitment from the file's own figures gives a different hash. It is refused rather than sent, because a reveal against the wrong commitment reverts, costs the gas and leaves the deposit forfeit. Check that the file is this tender's file and this wallet's bid.";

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
  "The secret for this bid was derived from the signature of the address shown above, and only that address can produce it again. The wallet connected now would sign the same message into a different secret, which would not open the commitment, so no signature is offered. Connect that address, or upload the reveal file.";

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
  "Connect the wallet that committed this bid. The registry recomputes the commitment over the account that sends the reveal, so the reveal can only come from the address that sealed it.";
export const NOT_THE_BIDDER_SAY =
  "The wallet connected now is not the address this bid was committed from, so the reveal is not offered. The registry recomputes the commitment over whichever account sends it, so a reveal sent from here would revert with a commitment mismatch, cost the gas and leave the bid unrevealed. Connect the bidding address shown above — for a bid placed by a company Safe, that is the Safe itself and not an owner's own wallet.";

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

export type RevealSubject =
  | { subject: Hex; from: "record" | "file" | "connected" }
  | { subject: null; from: "nobody" };

/**
 * The address whose bid the chain is asked about, and WHY it is that address.
 *
 * THE BIDDER'S OWN RECORD OUTRANKS AN UPLOADED FILE, ALWAYS. A file is untrusted input, and review
 * found what happens when it chooses the subject: upload a file naming a stranger and `getBid` is
 * read for the stranger, so a bidder with a deposit to recover can be shown "This bid has already
 * been revealed… Nothing further is needed" about somebody else's bid — and since every
 * `reveal: false` branch hides the file input, the only way back was a page reload. Nothing could be
 * stolen that way (the chain hashes `msg.sender`, the file reaches no signature, and `getBid` is
 * public) but a bidder who believes it stops, and the deadline takes the deposit.
 *
 * So the record wins. A file may still NAME the subject when this browser holds no record, because
 * that is the lost-browser case the whole surface exists for — but then `from` says so, the surface
 * must say whose bid it is reading, and the file must stay removable from every branch. Those two
 * obligations are why this returns a reason and not just an address.
 *
 * The connected wallet is last and is the only answer that needs no artifact at all.
 */
export function revealSubject(
  candidates: { record: RevealSecret | null; file: RevealSecret | null },
  connected: Hex | null,
): RevealSubject {
  if (candidates.record !== null) return { subject: candidates.record.bidder, from: "record" };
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

/**
 * Whether the file upload is still worth putting in front of the bidder.
 *
 * THE OBVIOUS ANSWER — "only while nothing has opened the commitment" — INSTRUCTS AN ACTION IT THEN
 * FORBIDS. A reveal whose receipt comes back reverted is told, correctly, that the bid is still
 * sealed and the next recovery should be tried; and a candidate that matched locally is still
 * matching, so with the upload hidden there is no next recovery anywhere on screen. A revert proves
 * that something about the attempt was wrong whatever the local recompute said, which is exactly
 * when another file is the thing to try.
 *
 * So it reappears after a failed attempt, and only then — a bidder with a working candidate and a
 * live button should not be sent looking for a file they do not need.
 */
export function fileStillOffered(attempt: { matched: boolean; failed: boolean }): boolean {
  return !attempt.matched || attempt.failed;
}

export const NO_FILE_CHOSEN_SAY =
  "No file was read, so nothing was checked. Choose the JSON file this application downloaded when the bid was sealed.";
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
