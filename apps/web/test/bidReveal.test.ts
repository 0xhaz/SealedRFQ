import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type SavedBid, computeCommitment, saltFromSignature, saltMessage } from "../lib/bidStore";
import type { BidEligibility, Reason } from "../lib/v2/bidEligibility";
import {
  ALREADY_REVEALED_SAY,
  type CommitmentRead,
  DERIVED_REJECTED_SAY,
  FILE_NAMES_SUBJECT_SAY,
  FILE_REJECTED_SAY,
  NO_COMMITMENT_SAY,
  RECORD_REJECTED_SAY,
  REVEAL_UNREADABLE_SAY,
  ASK_FOR_THE_FILE_SAY,
  CONNECT_TO_LOOK_SAY,
  CONNECT_TO_REVEAL_SAY,
  DERIVER_NOT_CONNECTED_SAY,
  DROP_FILE_SAY,
  EARLIER_ATTEMPT_SAY,
  FILE_NOT_JSON_SAY,
  NOTHING_REVEALED_SAY,
  NO_FILE_CHOSEN_SAY,
  READING_COMMITMENT_SAY,
  READY_SAY,
  REVEAL_SURFACE_SAY,
  SIGN_AGAIN_SAY,
  WRONG_CHAIN_SAY,
  NOT_THE_BIDDER_SAY,
  REVEAL_REVERTED_SAY,
  REVEAL_SENT_SAY,
  REVEAL_UNCONFIRMED_SAY,
  REVERT_NOT_A_FILE_PROBLEM_SAY,
  type DeriveOffer,
  type HeldAttempts,
  type RevealAttempt,
  CONTROL_PHRASES,
  DATUM_PHRASES,
  GAS_ALREADY_SPENT_SAY,
  SENTENCE_CLAIMS,
  type RevealDatum,
  type RevealFacts,
  type RevealLedger,
  type RevealLedgers,
  type RevealPanel,
  type RevealPlan,
  type RevealControl,
  type RevealSecret,
  type RevealSubject,
  type RevealTarget,
  type SenderVerdict,
  anyGasSpent,
  anySent,
  anyUnaccounted,
  attemptForSubject,
  attemptOwnsThePanel,
  attemptSayings,
  NO_ATTEMPTS,
  NO_LEDGERS,
  emptyLedger,
  heldFor,
  latestHash,
  ledgerFor,
  mayRederive,
  mayRevealFrom,
  noteConfirmed,
  noteReverted,
  noteSent,
  noteSettled,
  noteUnaccounted,
  readRevealFile,
  recordForSubject,
  rederive,
  revealFigures,
  revealHash,
  revealOffered,
  revealPanel,
  revealPlan,
  revealSubject,
  revealTarget,
  revealable,
  settleAttempt,
  storeAttempt,
  storeLedger,
  walletBusy,
} from "../lib/v2/bidReveal";
import { buildSavedBid } from "../lib/v2/bidSecret";
import { formatUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/**
 * The reveal surface: the half of a sealed bid that runs days later, and the only half where being
 * nearly right costs the whole deposit.
 *
 * WHAT MAKES THIS DIFFERENT FROM THE COMMIT SURFACE. At commit time every fact is in front of the
 * bidder: they typed the price, the wallet is connected, the file was downloaded a second ago. At
 * reveal time none of that is given. The browser may be a different browser, the colleague may be a
 * different colleague, and the secret may have to be reconstructed from a signature or a file. The
 * one thing that is still certainly true is the 32-byte `commitHash` the registry holds — so that
 * hash is the oracle every candidate is judged against, and nothing here is admitted on the
 * strength of where it came from.
 *
 * THE FOUR WAYS A REVEAL IS LOST, and the assertion that holds each:
 *   - the wrong secret is sent ......... `revealable`, recomputing against the chain's hash
 *   - the wrong account sends it ....... `mayRevealFrom`, because `revealBid` hashes `msg.sender`
 *   - nothing is sent at all ........... the fallbacks, which name what failed and offer the next
 *   - the bidder is told to stop ....... the subject, and the dead end a wrong file used to create
 * `RFQRegistry` has no function that returns the deposit of a bid that was never revealed, so the
 * last two are as expensive as the first two.
 *
 * As in `test/bidSurface.test.ts`, there is no jsdom and no React Testing Library in this suite, so
 * the decidable part lives in `lib/v2/bidReveal.ts` and is tested directly; the checks over source
 * text carry only the properties the text can carry — that the surface ASKS those functions, WHAT
 * it asks them with, and where its own sentences are rendered. Review found the first of those
 * three on its own was not enough: the component fed `revealPlan` a commitment and nothing said
 * which one.
 *
 * Every refusal is asserted as the literal sentence written out, because an imported constant only
 * ever proves that the module agrees with itself.
 *
 * HOW A SOURCE-TEXT ASSERTION IS WRITTEN HERE, and why it is written that way. An assertion pinned
 * to a MECHANISM ratifies whatever that mechanism currently does, including a mistake made in the
 * same commit — which is exactly what happened on this surface: the gate was changed to
 * `sent === undefined`, the test asserted `toContain("sent === undefined")`, and the pair of them
 * then held a defect in place through a full review. That is the mirror image of a green mutation
 * and worse, because it reads as protection.
 *
 * So a source-text assertion in this file names the RULE and the value that carries it, and is
 * accompanied by a behavioural assertion about where that value comes from. `toContain` on an
 * expression fragment, alone, is a ratchet. The gate's own test is the worked example: it asserts
 * that the panel is derived from the chain's answer, that the answer is `getBid().revealed` turned
 * into "nothing to open", and — in the cross product below — that no state offers a control the
 * state cannot support. Breaking any of those means breaking a statement about the chain.
 *
 * The component's own sentences are asserted against its source text rather than imported, because
 * importing a `"use client"` module into a suite with no jsdom buys nothing and risks the
 * collection — and after this round there are no sentences in the component to assert anyway:
 * `revealPanel` owns every one, so "is this sentence shown in this state?" is a behavioural
 * question now rather than a grep.
 */

const REVEAL = "components/workspace/RevealBid.tsx";
const PAGE = "app/app/[org]/requests/[id]/bid/page.tsx";
/**
 * EVERY SENTENCE THE MODULE EXPORTS, read off disk rather than from an import.
 *
 * Two tests ask the module what sentences exist — the claims roster and the written-out literals —
 * and both are only as wide as this pattern. It was `([A-Z_]+_SAY) =$` until a reviewer measured
 * what that cannot see: a ONE-LINE declaration (`export const X_SAY = "…";`) matched nothing, so
 * such a sentence was invisible to the classification check and to the literal-and-reword
 * machinery, and had been since the machinery was written. A sentence no test knows about is the
 * failure both tests exist to prevent, so the pattern lives here once and the test below is the
 * rule rather than the pattern: narrow it back and the two forms stop being equivalent.
 *
 * `\b` instead of ` =` is what admits the one-line form without admitting `X_SAYING`.
 */
const sentenceRoster = () => /^export const ([A-Z_0-9]+_SAY)\b/gm;

describe("the roster that tells the sentence tests what exists", () => {
  it("sees a sentence declared on one line as well as one declared over two", () => {
    const fixture = [
      'export const OVER_TWO_SAY =',
      '  "A sentence whose value is on the next line.";',
      'export const ON_ONE_SAY = "A sentence whose value is on the same line.";',
      'export const WITH_DIGITS_2_SAY =',
      '  "A name carrying a digit.";',
    ].join("\n");
    expect([...fixture.matchAll(sentenceRoster())].map((m) => m[1])).toEqual([
      "OVER_TWO_SAY",
      "ON_ONE_SAY",
      "WITH_DIGITS_2_SAY",
    ]);
  });

  it("does not mistake a longer name that merely starts the same way", () => {
    const fixture = 'export const NOT_A_SAYING = "Not one of them.";';
    expect([...fixture.matchAll(sentenceRoster())].map((m) => m[1])).toEqual([]);
  });
});

const COMMIT = "components/workspace/CommitBid.tsx";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/**
 * Source with its comments removed, so the checks below count code and not prose. Same three forms
 * as `publicTenderSurface.test.ts` and `bidSurface.test.ts`, including the guard that stops the
 * `//` in a url being read as a line comment.
 */
function code(path: string): string {
  return read(path)
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:])\/\/.*$/gm, "$1");
}

/**
 * `reveal()`'s body alone, bounded at the next declaration — the same bounding `sendBody` uses on
 * the commit surface and for the same reason: unbounded, every later mention of a name anywhere in
 * the JSX stands in for `reveal()` asking anything.
 */
function revealBody(src: string): string {
  const from = src.indexOf("async function reveal()");
  const to = src.indexOf("async function derive()", from);
  expect([from > -1, to > from]).toEqual([true, true]);
  return src.slice(from, to);
}

const REGISTRY = "0x00000000000000000000000000000000000000c1" as const;
const BIDDER = "0x00000000000000000000000000000000000000b1" as const;
const DERIVER = "0x00000000000000000000000000000000000000d1" as const;
const ANOTHER = "0x00000000000000000000000000000000000000a9" as const;
const PROPOSAL = `0x${"cd".repeat(32)}` as const;
const TENDER_CHAIN = 5042002;
const RFQ = 7;

/** The salt the bid was actually sealed with, and two that were not. */
const SEALED_SALT = `0x${"11".repeat(32)}` as const;
const STALE_SALT = `0x${"22".repeat(32)}` as const;
const NEARLY_SALT = `0x${"11".repeat(31)}12` as const;

/**
 * The record and the file as the browser really writes them: through `buildSavedBid`, so the
 * `commitHash` beside the fields is the honest hash of those fields. That is what makes the fifth
 * brief test mean anything — a file that is internally consistent and still not this tender's bid.
 */
const sealed = (
  secret: {
    salt?: `0x${string}`;
    saltSource?: SavedBid["saltSource"];
    derivedBy?: `0x${string}` | null;
    bidder?: `0x${string}`;
  } = {},
): SavedBid =>
  buildSavedBid({
    registry: REGISTRY,
    chainId: TENDER_CHAIN,
    rfqId: RFQ,
    bidder: secret.bidder ?? BIDDER,
    price: 12_500_000n,
    deliverySeconds: 1_209_600,
    proposalHash: PROPOSAL,
    secret: {
      salt: secret.salt ?? SEALED_SALT,
      derivedBy: "derivedBy" in secret ? (secret.derivedBy ?? null) : DERIVER,
      saltSource: secret.saltSource ?? "signature",
    },
    now: 0,
  });

/** The hash the registry holds for this bid: computed from the fields it was sealed with. */
const COMMITTED = computeCommitment({
  registry: REGISTRY,
  chainId: TENDER_CHAIN,
  rfqId: RFQ,
  bidder: BIDDER,
  price: 12_500_000n,
  deliverySeconds: 1_209_600,
  proposalHash: PROPOSAL,
  salt: SEALED_SALT,
});

const plan = (candidates: {
  record?: RevealSecret | null;
  derived?: RevealSecret | null;
  file?: RevealSecret | null;
}) =>
  revealPlan({
    registry: REGISTRY,
    commitHash: COMMITTED,
    candidates: {
      record: candidates.record ?? null,
      derived: candidates.derived ?? null,
      file: candidates.file ?? null,
    },
  });

const sources = (p: ReturnType<typeof plan>) => p.rejected.map((r) => r.source);

/**
 * THE FIVE THE BRIEF ASKED FOR, in its own words. Each one is a way a bid that was placed, paid for
 * and sealed correctly can still end up unrevealed.
 */
describe("the secret a reveal is built from", () => {
  it("re-derives the secret and checks it against the on-chain commitment before revealing", () => {
    // The record in this browser holds a salt that is not the one the commitment hides — a record
    // from a re-seal, a hand-edited file loaded back, a browser restored from a backup. Its own
    // `commitHash` is perfectly consistent with its own fields, and it is still not this bid.
    const stale = sealed({ salt: STALE_SALT });
    expect(revealable(stale, { registry: REGISTRY, commitHash: COMMITTED })).toBe(false);

    // A salt re-derived from the deriver's signature is admitted — and admitted ONLY because
    // recomputing the commitment from it gives the hash the chain holds.
    const derived: RevealSecret = { ...stale, salt: SEALED_SALT };
    const good = plan({ record: stale, derived });
    expect(good.use).toEqual({ source: "signature", secret: derived });
    expect(sources(good)).toEqual(["record"]);
    expect(good.next).toBe(null);

    // And a re-derivation that is one byte out is REFUSED rather than shown as probably fine. This
    // is the case RFC 6979 does not guarantee away: `saltFromSignature` is only as repeatable as
    // the signature, and a wallet that signs differently produces a secret like this one.
    const nearly = plan({ record: stale, derived: { ...stale, salt: NEARLY_SALT } });
    expect(nearly.use).toBe(null);
    expect(sources(nearly)).toEqual(["record", "signature"]);
    expect(nearly.rejected[1]?.say).toBe(
      "The secret re-derived from that signature does not open the commitment the chain holds. Signing the same message is only repeatable while the wallet signs the same way, which is not something the standard guarantees, so the signature is not used.",
    );
  });

  it("falls back to the uploaded file when the re-derived secret does not match", () => {
    const stale = sealed({ salt: STALE_SALT });
    const file: RevealSecret = { ...stale, salt: SEALED_SALT };
    const after = plan({ record: stale, derived: { ...stale, salt: NEARLY_SALT }, file });
    expect(after.use).toEqual({ source: "file", secret: file });
    // Both earlier sources are named, in the order they were tried, each with its own sentence.
    expect(sources(after)).toEqual(["record", "signature"]);
    expect(after.rejected[0]?.say).toBe(
      "This browser's own record of the bid does not open the commitment the chain holds: its recomputed commitment is a different hash. The record is not used, because a reveal computed from it would revert and could not be sent again.",
    );
    // And with no file uploaded yet, the file is what is asked for next rather than a dead end.
    const waiting = plan({ record: stale, derived: { ...stale, salt: NEARLY_SALT } });
    expect(waiting.use).toBe(null);
    expect(waiting.next).toBe("file");
  });

  it("names the address that derived the secret, so the right colleague signs", () => {
    const stale = sealed({ salt: STALE_SALT });
    // `derivedBy` is a recorded fact — the address recovered from the signature that was actually
    // produced — which is why this can be answered at all months later.
    expect(mayRederive(stale, DERIVER)).toEqual({ may: true, derivedBy: DERIVER });
    expect(mayRederive(stale, DERIVER.toUpperCase())).toEqual({ may: true, derivedBy: DERIVER });

    // A wallet that is not the deriver is TOLD so. Offering it a signature would cost a wallet
    // prompt to produce a different secret, which the recompute would then refuse.
    expect(mayRederive(stale, BIDDER)).toEqual({
      may: false,
      because: "other-wallet",
      say: "The secret for this bid was derived from the signature of the address shown above, and only that address can produce it again. The wallet connected now would sign the same message into a different secret, which would not open the commitment, so no signature is offered. Two recoveries are left: that address signing from its own wallet, or the file — upload the reveal file this application made you download when the bid was sealed.",
    });
    expect(mayRederive(stale, null).may).toBe(false);

    // A record that names a source but no signer cannot name a colleague either, so it offers the
    // file instead of a signature nobody is identified for — and the plan does not quietly admit
    // one on its behalf.
    const nameless: RevealSecret = { ...stale, derivedBy: null };
    expect(mayRederive(nameless, DERIVER)).toEqual({
      may: false,
      because: "no-signature-recovery",
    });
    expect(plan({ record: nameless, derived: { ...nameless, salt: SEALED_SALT } }).use).toBe(null);

    // And the surface shows the address, because a refusal that will not say which wallet is
    // needed is a refusal nobody can act on.
    expect(code(REVEAL)).toContain("derivedBy");
  });

  it("offers only the file for a bid whose secret was random", () => {
    // A Safe's secret is random: `CommitBid` refuses a Safe the signature path outright and seals
    // it with random bytes. `saltSource` is the recorded fact that says so.
    const random = sealed({ salt: STALE_SALT, saltSource: "random", derivedBy: null });
    const only = plan({ record: random });
    expect(only.use).toBe(null);
    expect(only.next).toBe("file");
    expect(sources(only)).toEqual(["record"]);

    // Even handed a derived candidate that WOULD open the commitment, a random-salt bid is not
    // offered the signature path: nothing can re-derive that salt, so the candidate is not a
    // re-derivation of it and admitting one would be a recovery nobody could perform.
    const forced = plan({ record: random, derived: { ...random, salt: SEALED_SALT } });
    expect(forced.use).toBe(null);
    expect(sources(forced)).toEqual(["record"]);
    expect(forced.next).toBe("file");

    expect(mayRederive(random, BIDDER)).toEqual({
      may: false,
      because: "no-signature-recovery",
    });

    /**
     * AND A RECORD MAY CONTRADICT ITSELF, which is what makes the recorded SOURCE and not the
     * presence of an address the thing that decides. `loadBid` returns whatever this browser's
     * storage holds and does not check `saltSource` against `derivedBy`, so a record saying the
     * salt was random while naming an address is reachable — hand-edited, or half-written by an
     * interrupted save. Random means no signature reproduces it whatever is written beside it.
     *
     * These two assertions are the only evidence holding the `saltSource` term in BOTH gates. Fix
     * round 1 deleted them with a comment that described this case as an uploaded file's (which it
     * is not: a file never becomes the record), and the harness immediately reported both mutations
     * green. The case is real; it was the sentence above it that was wrong.
     */
    const contradictory: RevealSecret = { ...random, derivedBy: DERIVER };
    expect(mayRederive(contradictory, DERIVER)).toEqual({
      may: false,
      because: "no-signature-recovery",
    });
    expect(
      plan({ record: contradictory, derived: { ...contradictory, salt: SEALED_SALT } }).use,
    ).toBe(null);
  });

  it("refuses a file whose commitment does not match the chain, rather than sending a doomed reveal", () => {
    // A file for a DIFFERENT bid, written by this application and internally honest: its own
    // `commitHash` really is the hash of the fields beside it. A layer that trusted the file's own
    // hash would admit it; the chain's hash is the only authority, so it is refused.
    const other = sealed({ salt: STALE_SALT });
    const parsed = readRevealFile(JSON.stringify(other));
    expect(parsed).toEqual({ ok: true, secret: expect.anything() });
    if (!parsed.ok) throw new Error("the file did not parse");
    expect(
      computeCommitment({
        registry: REGISTRY,
        chainId: other.chainId,
        rfqId: other.rfqId,
        bidder: other.bidder,
        price: BigInt(other.price),
        deliverySeconds: other.deliverySeconds,
        proposalHash: other.proposalHash,
        salt: other.salt,
      }),
    ).toBe(other.commitHash);

    const doomed = plan({ file: parsed.secret });
    expect(doomed.use).toBe(null);
    expect(doomed.rejected).toEqual([
      {
        source: "file",
        say: "That reveal file does not open the commitment the chain holds for this bid: recomputing the commitment from the file's own figures gives a different hash. It is refused rather than sent, because a reveal against the wrong commitment reverts, costs the gas and leaves the deposit forfeit. A file that opens this bid is this tender's file for this bidding address, unedited.",
      },
    ]);
    // Another file may still be tried: the refusal is about this file and not about the bid.
    expect(doomed.next).toBe("file");
  });
});

/**
 * THE SIGNATURE ITSELF, composed where it can be tested.
 *
 * The first draft left this composition — which arrangement, which signer, which scope, and that
 * only the salt is replaced — inside the component. Review applied three mutations to it at once
 * (`kind: "eoa"` forced, the signer swapped for the bidder, and the salt not replaced at all) and
 * the suite stayed 36/36 green with `tsc` clean. That is the brief's headline test's own subject
 * with no evidence under it, so it is a function now and `sign` is injected the way `deriveSecret`
 * injects it.
 */
describe("the signature a re-derivation actually asks for", () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const BIDDING = wallet.address;

  /** The record as the commit surface writes it for an ordinary wallet: it signed for itself. */
  const record = (): RevealSecret => {
    const bid = sealed({ salt: STALE_SALT, bidder: BIDDING, derivedBy: BIDDING });
    return {
      chainId: bid.chainId,
      rfqId: bid.rfqId,
      bidder: bid.bidder,
      price: bid.price,
      deliverySeconds: bid.deliverySeconds,
      proposalHash: bid.proposalHash,
      salt: bid.salt,
      derivedBy: bid.derivedBy,
      saltSource: bid.saltSource,
    };
  };

  const granted = { may: true as const, derivedBy: BIDDING };

  it("signs the message this bid's own scope, and replaces only the salt", async () => {
    const seen: string[] = [];
    const out = await rederive({
      record: record(),
      offer: granted,
      registry: REGISTRY,
      sign: (m) => {
        seen.push(m);
        return wallet.signMessage({ message: m });
      },
    });

    // The message is the one `saltMessage` writes for THIS bid — this chain, this registry, this
    // tender, this bidder. A signature over any other scope derives a different salt.
    expect(seen).toEqual([
      saltMessage({ registry: REGISTRY, chainId: TENDER_CHAIN, rfqId: RFQ, bidder: BIDDING }),
    ]);

    expect(out.ok).toBe(true);
    if (!out.ok) throw new Error("the re-derivation refused");
    const expected = saltFromSignature(await wallet.signMessage({ message: seen[0] as string }));
    expect(out.candidate.salt).toBe(expected);
    // ONLY the salt. The price, the delivery time and the proposal hash are the record's own, so a
    // re-derivation cannot quietly reveal a different bid than the one that was sealed.
    expect(out.candidate).toEqual({ ...record(), salt: expected });
  });

  /**
   * AND THE CANDIDATE IS BUILT, NOT SPREAD. A record straight out of `localStorage` is a `SavedBid`
   * and carries a `commitHash` and a `savedAt`; `RevealSecret` has no field for either, but a
   * spread would carry them at runtime anyway. The type cannot say that, so this does: the
   * candidate has exactly the nine fields the preimage is computed from.
   */
  it("builds the candidate from the record's fields rather than spreading what storage held", async () => {
    const fromStorage = sealed({ salt: STALE_SALT, bidder: BIDDING, derivedBy: BIDDING });
    expect(Object.keys(fromStorage)).toContain("commitHash");
    const out = await rederive({
      record: fromStorage,
      offer: granted,
      registry: REGISTRY,
      sign: (m) => wallet.signMessage({ message: m }),
    });
    if (!out.ok) throw new Error("the re-derivation refused");
    expect(Object.keys(out.candidate).sort()).toEqual([
      "bidder",
      "chainId",
      "deliverySeconds",
      "derivedBy",
      "price",
      "proposalHash",
      "rfqId",
      "salt",
      "saltSource",
    ]);
  });

  it("produces a candidate that opens the commitment, and is admitted only by that", async () => {
    const sign = (m: string) => wallet.signMessage({ message: m });
    const out = await rederive({ record: record(), offer: granted, registry: REGISTRY, sign });
    if (!out.ok) throw new Error("the re-derivation refused");

    // The commitment the registry would hold for a bid sealed with the re-derived salt.
    const onChain = computeCommitment({
      registry: REGISTRY,
      chainId: TENDER_CHAIN,
      rfqId: RFQ,
      bidder: BIDDING,
      price: 12_500_000n,
      deliverySeconds: 1_209_600,
      proposalHash: PROPOSAL,
      salt: out.candidate.salt,
    });
    expect(revealable(out.candidate, { registry: REGISTRY, commitHash: onChain })).toBe(true);
    expect(
      revealPlan({
        registry: REGISTRY,
        commitHash: onChain,
        candidates: { record: record(), derived: out.candidate, file: null },
      }).use,
    ).toEqual({ source: "signature", secret: out.candidate });

    // Against any other commitment it is refused, which is the rule and not a side effect.
    expect(revealable(out.candidate, { registry: REGISTRY, commitHash: COMMITTED })).toBe(false);
  });

  /**
   * A record claiming a separate deriver is not a record this application wrote: `CommitBid` only
   * ever calls `deriveSecret` with the signer equal to the bidder, and refuses a Safe the signature
   * path entirely. So the arrangement asked for is the bidder signing for itself, and a record that
   * says otherwise is refused in `bidSecret`'s own words rather than being handed an arrangement
   * here that would make the mismatch pass.
   */
  it("refuses a record whose named deriver is not the bidding address", async () => {
    const out = await rederive({
      record: { ...record(), derivedBy: stranger.address },
      offer: { may: true, derivedBy: stranger.address },
      registry: REGISTRY,
      sign: (m) => stranger.signMessage({ message: m }),
    });
    expect(out).toEqual({
      ok: false,
      say: "An ordinary bidding wallet derives its own secret, so the signature must come from the bidding wallet and not from another address.",
    });
  });

  it("refuses a signature that did not come from the address the record names", async () => {
    const out = await rederive({
      record: record(),
      offer: granted,
      registry: REGISTRY,
      // The offer names the bidding wallet; somebody else's key signs.
      sign: (m) => stranger.signMessage({ message: m }),
    });
    expect(out).toEqual({
      ok: false,
      say: "That signature does not come from the address named as the signer.",
    });
  });

  it("reports a wallet prompt the bidder dismissed as a refusal rather than throwing", async () => {
    const out = await rederive({
      record: record(),
      offer: granted,
      registry: REGISTRY,
      sign: () => Promise.reject(new Error("User rejected the request.")),
    });
    expect(out).toEqual({
      ok: false,
      say: "You dismissed the signature in your wallet, so no secret was derived and nothing was sent. Nothing has been committed and you can try again.",
    });
  });
});

/**
 * THE ORDER, WRITTEN OUT. The record costs the bidder nothing, the signature costs them a prompt
 * and the right colleague, the file costs them finding it. Reordering would send a bidder hunting
 * for a file their own browser could already have opened the bid with.
 */
describe("the order the three recoveries are tried in", () => {
  it("tries the record, then a re-derivation, then the file", () => {
    const stale = sealed({ salt: STALE_SALT });
    const everything = plan({
      record: stale,
      derived: { ...stale, salt: NEARLY_SALT },
      file: { ...stale, salt: `0x${"33".repeat(32)}` },
    });
    expect(sources(everything)).toEqual(["record", "signature", "file"]);
    expect(everything.use).toBe(null);
  });

  it("uses this browser's own record when it opens the commitment, and tries nothing else", () => {
    const record = sealed();
    const straight = plan({ record, derived: { ...record, salt: NEARLY_SALT }, file: record });
    expect(straight.use).toEqual({ source: "record", secret: record });
    expect(straight.rejected).toEqual([]);
    expect(straight.next).toBe(null);
  });

  it("asks for the file alone when this browser holds no record to re-derive from", () => {
    const empty = plan({});
    expect(empty.use).toBe(null);
    expect(empty.next).toBe("file");
    expect(empty.rejected).toEqual([]);
    // A signature re-derives the salt and nothing else; the price, the delivery time and the
    // proposal hash come from the record beside it, so with no record there is nothing to complete.
    expect(mayRederive(null, DERIVER)).toEqual({ may: false, because: "no-signature-recovery" });
  });

  /**
   * AND A FILE CANNOT OPEN THE SIGNATURE PATH, which is the real version of a claim the first draft
   * made about the wrong argument. `revealPlan`'s `mayDerive` and `mayRederive` read the RECORD
   * only, so a file crafted with `saltSource: "signature"` and a `derivedBy` reaches no decision at
   * all — those two fields of a FILE are inert, and that is why tolerating them when they are
   * missing is safe in both directions.
   */
  it("reaches no signature decision from an uploaded file, whatever the file claims", () => {
    const crafted: RevealSecret = {
      ...sealed({ salt: STALE_SALT }),
      saltSource: "signature",
      derivedBy: DERIVER,
    };
    const fromFile = plan({ file: crafted, derived: { ...crafted, salt: SEALED_SALT } });
    // The file is tried as a candidate and refused on the recompute; the derived candidate beside
    // it is never considered, because no record admitted a signature recovery.
    expect(sources(fromFile)).toEqual(["file"]);
    expect(fromFile.use).toBe(null);
    expect(fromFile.next).toBe("file");
  });
});

/**
 * THE CHAIN IS THE ORACLE. Three different things can come back from `getBid`, and folding any two
 * of them together is how a bidder with a live sealed bid is told they never placed one.
 */
describe("what the chain says there is to reveal", () => {
  const answered = (over: Partial<Extract<CommitmentRead, { ok: true }>> = {}): CommitmentRead => ({
    ok: true,
    commitHash: COMMITTED,
    revealed: false,
    ...over,
  });

  it("offers the reveal when the chain holds an unrevealed commitment", () => {
    expect(revealTarget(answered())).toEqual({ reveal: true, commitHash: COMMITTED });
  });

  it("offers nothing and says the chain would not answer, rather than proceeding", () => {
    expect(revealTarget({ ok: false })).toEqual({
      reveal: false,
      say: "The commitment this tender holds for your bid could not be read from the chain just now, so no reveal is offered. The commitment is the only thing that can tell you whether a secret is the right one, and a reveal sent without it would be a transaction nobody could check. Try again in a moment.",
    });
    // And an unreadable chain is not the same statement as an empty one. A bidder told their bid
    // does not exist stops looking for their reveal file.
    expect(REVEAL_UNREADABLE_SAY).not.toBe(NO_COMMITMENT_SAY);
  });

  it("says there is nothing to reveal when the commitment is empty", () => {
    expect(revealTarget(answered({ commitHash: `0x${"00".repeat(32)}` }))).toEqual({
      reveal: false,
      say: "This tender holds no sealed bid from this address, so there is nothing here to reveal. A commitment belongs to the address that sent it, so a bid sealed from another wallet can only be opened from that wallet, and which account is connected here is something your own wallet decides.",
    });
  });

  it("treats an already-revealed bid as done, and offers no second reveal", () => {
    expect(revealTarget(answered({ revealed: true }))).toEqual({
      reveal: false,
      say: "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal.",
    });
    expect(ALREADY_REVEALED_SAY).not.toBe(NO_COMMITMENT_SAY);
  });
});

/**
 * WHOSE BID IS BEING OPENED, which review found was decidable by an uploaded file — untrusted
 * input. A file naming a stranger made `getBid` read the stranger's bid, and a bidder with a
 * deposit to recover could be shown "already revealed, nothing further is needed" about it. Nothing
 * could be stolen that way; a bidder who believes it loses the deposit to the deadline anyway.
 */
describe("the address whose commitment is read", () => {
  it("lets this browser's own record outrank an uploaded file, always", () => {
    // `ownRecord` is the CONNECTED wallet's record, loaded for an address the wallet supplies. The
    // first version took "the record", which the component loaded for the subject this function
    // had just answered — a cycle, in which a file naming an address the browser held a record for
    // kept deciding the panel after the file was removed.
    const record = sealed();
    const strangersFile: RevealSecret = { ...sealed({ bidder: ANOTHER }) };
    expect(revealSubject({ ownRecord: record, file: strangersFile }, DERIVER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
    // The connected wallet does not displace the record either: for a Safe's bid the person at the
    // keyboard may be an owner, and reading about the owner reports a live bid as absent.
    expect(revealSubject({ ownRecord: record, file: null }, DERIVER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
  });

  it("lets a file name the bid only when this browser holds no record, and says that it did", () => {
    const fromFile = sealed({ bidder: ANOTHER });
    expect(revealSubject({ ownRecord: null, file: fromFile }, DERIVER)).toEqual({
      subject: ANOTHER,
      from: "file",
    });
    // `from` is the whole reason this returns a reason: the surface has to say whose bid it is
    // reading, because the bidder has no other way to notice the file is the wrong one. Which the
    // enumeration is what guarantees — in every state, not in the one branch somebody checked.
    expect(
      revealPanel({
        connected: BIDDER,
        wrongChain: false,
        target: null,
        plan: null,
        sender: null,
        deriver: { may: false, because: "no-signature-recovery" },
        attempt: { phase: "none" },
        ledger: null,
        fileLoaded: true,
        subjectFrom: "file",
      }).says.map((x) => x.say),
    ).toContain(FILE_NAMES_SUBJECT_SAY);
  });

  it("falls back to the connected wallet, and to nobody at all", () => {
    expect(revealSubject({ ownRecord: null, file: null }, DERIVER)).toEqual({
      subject: DERIVER,
      from: "connected",
    });
    expect(revealSubject({ ownRecord: null, file: null }, null)).toEqual({
      subject: null,
      from: "nobody",
    });
  });

  it("says, in its own sentence, that the file chose the bid being read", () => {
    expect(read("lib/v2/bidReveal.ts")).toContain(
      "The bid being read is the one named inside the reveal file you uploaded, and not the wallet connected now — this browser holds no record of a bid from that wallet. If the file is not this company's bid for this tender, remove it: everything on this panel is about the address the file names.",
    );
  });

  /**
   * And the record kept is the record FOR that subject. The subject is derived from the record while
   * the record is loaded for the subject, so a hand-edited record whose bidder disagrees with its
   * storage key would oscillate between two addresses on every render.
   */
  it("keeps only a record that really belongs to the address it was loaded for", () => {
    const record = sealed();
    expect(recordForSubject(record, BIDDER)).toBe(record);
    expect(recordForSubject(record, BIDDER.toUpperCase() as `0x${string}`)).toBe(record);
    expect(recordForSubject(record, ANOTHER)).toBe(null);
    expect(recordForSubject(null, BIDDER)).toBe(null);
    expect(recordForSubject(record, null)).toBe(null);
  });
});

/**
 * WHO SENDS IT. `revealBid` recomputes the preimage over `msg.sender`, so this is not a nicety: a
 * reveal sent from the wrong account reverts with `CommitmentMismatch` and no path in the registry
 * returns the deposit of a bid that was never revealed.
 */
describe("the account the reveal is sent from", () => {
  it("sends from the address the bid was committed from and refuses every other", () => {
    const record = sealed();
    expect(mayRevealFrom(record, BIDDER)).toEqual({ may: true, bidder: BIDDER });
    expect(mayRevealFrom(record, BIDDER.toUpperCase())).toEqual({ may: true, bidder: BIDDER });
    expect(mayRevealFrom(record, ANOTHER)).toEqual({
      may: false,
      say: "The wallet connected now is not the address this bid was committed from, so the reveal is not offered. The registry recomputes the commitment over whichever account sends it, so a reveal sent from here would revert with a commitment mismatch, cost the gas and leave the bid unrevealed. The reveal has to be sent from the bidding address shown above, and which account is active is something your own wallet decides — for a bid placed by a company Safe, that is the Safe itself and not an owner's own wallet.",
    });
    expect(mayRevealFrom(record, null)).toEqual({
      may: false,
      say: "This page holds no verdict on whether the account connected now may send this reveal, so it is not offered. The registry recomputes the commitment over the account that sends the reveal, so it can only come from the address that sealed the bid, and which wallet is connected is something your wallet decides rather than this panel.",
    });
  });

  /**
   * THE DERIVER IS NOT THE SENDER. This is the case the whole surface turns on: the wallet that can
   * produce the secret and the account that must send the transaction are two addresses, and a
   * surface that conflated them would send a Safe's reveal from an owner's wallet.
   */
  it("does not let the address that derived the secret send a bid it did not commit", () => {
    const record = sealed();
    expect(mayRederive(record, DERIVER).may).toBe(true);
    expect(mayRevealFrom(record, DERIVER).may).toBe(false);
  });
});

/**
 * THE FILE. It is a serialised `SavedBid`, the same artifact `downloadBid` writes, and its shape is
 * going to grow — the receipt and the reveal file are deliberately one download. So the parser takes
 * the fields the preimage needs and ignores the rest.
 */
describe("the reveal file this browser reads back", () => {
  it("reads the file this application writes", () => {
    const bid = sealed();
    const parsed = readRevealFile(JSON.stringify(bid, null, 2));
    expect(parsed).toEqual({
      ok: true,
      secret: {
        chainId: TENDER_CHAIN,
        rfqId: RFQ,
        bidder: BIDDER,
        price: "12500000",
        deliverySeconds: 1_209_600,
        proposalHash: PROPOSAL,
        salt: SEALED_SALT,
        derivedBy: DERIVER,
        saltSource: "signature",
      },
    });
    // And the parsed secret opens the commitment, which is the only claim that matters.
    expect(
      revealable((parsed as { ok: true; secret: RevealSecret }).secret, {
        registry: REGISTRY,
        commitHash: COMMITTED,
      }),
    ).toBe(true);
  });

  /**
   * THE TOLERANCE THAT KEEPS A DEPOSIT. A field added to the artifact later — a manifest root, a
   * warning in words — must not make every file written after it unreadable. An exact-shape check
   * would do exactly that, to the live reveal file of a bidder whose deposit depends on it.
   */
  it("ignores fields it does not know, so a later addition to the artifact still reads", () => {
    const bid = sealed();
    const grown = JSON.stringify({
      ...bid,
      manifestRoot: `0x${"ab".repeat(32)}`,
      warning: "Keep this file. Without it this bid cannot be revealed.",
      schema: 2,
    });
    const parsed = readRevealFile(grown);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.secret.salt).toBe(SEALED_SALT);
  });

  it("asks for nothing that only exists after the commitment was sent", () => {
    const bid = sealed();
    // The file is written BEFORE the transaction, which is the whole point of the commit gate, so
    // there is no transaction hash in it and requiring one would refuse every real file.
    const { commitHash, savedAt, ...withoutLaterFacts } = bid;
    expect(readRevealFile(JSON.stringify(withoutLaterFacts)).ok).toBe(true);
    expect([commitHash, savedAt]).toHaveLength(2);
  });

  it("does not read the file's own commitment, because the file is not the authority on itself", () => {
    const bid = sealed({ salt: STALE_SALT });
    // A file carrying the commitment of the bid that IS on chain, over fields that are not that
    // bid's, is refused: the hash it carries is never consulted.
    const parsed = readRevealFile(JSON.stringify({ ...bid, commitHash: COMMITTED }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("the file did not parse");
    expect(revealable(parsed.secret, { registry: REGISTRY, commitHash: COMMITTED })).toBe(false);
    // Structurally, not by care: the parsed shape has no commitment field to read.
    expect(Object.keys(parsed.secret)).not.toContain("commitHash");
  });

  it("treats a file that predates saltSource as random rather than refusing it", () => {
    const bid = sealed();
    const { saltSource, derivedBy, ...older } = bid;
    const parsed = readRevealFile(JSON.stringify(older));
    expect(parsed.ok).toBe(true);
    // Safe in both directions because those two fields of a FILE are inert — nothing reads them —
    // which the test above about the signature path proves on the path the component takes.
    expect(parsed.ok && parsed.secret.saltSource).toBe("random");
    expect(parsed.ok && parsed.secret.derivedBy).toBe(null);
    expect([saltSource, derivedBy]).toHaveLength(2);
  });

  it("says, in its own sentence, that no file was chosen at all", () => {
    expect(readRevealFile(null)).toEqual({
      ok: false,
      say: "No file was read, so nothing was checked. The reveal file this application downloaded when the bid was sealed is the one that would have been.",
    });
  });

  it("refuses something that is not the reveal file at all", () => {
    for (const text of ["", "not json", "[]", '"a string"', "null"]) {
      expect(readRevealFile(text)).toEqual({
        ok: false,
        say: "That file is not the reveal file: its contents are not JSON at all. The reveal file is the one this application downloaded when the bid was sealed, named sealedrfq-bid-<tender>-<address>.json.",
      });
    }
  });

  /**
   * Fail closed on a field the preimage needs, and name it. Every one of these would otherwise
   * build a preimage out of `undefined` and produce a hash that matches nothing — a refusal on the
   * next screen instead of this one, which is the same answer with less to act on.
   */
  it("refuses a file missing or malformed in any field the commitment is computed from", () => {
    const bid = sealed();
    const broken = (over: Record<string, unknown>) =>
      readRevealFile(JSON.stringify({ ...bid, ...over }));
    for (const [field, over] of [
      ["chain id", { chainId: "5042002" }],
      ["chain id", { chainId: undefined }],
      ["tender number", { rfqId: -1 }],
      ["bidding address", { bidder: "0xnot-an-address" }],
      ["price", { price: 12_500_000 }],
      ["price", { price: "twelve and a half" }],
      ["delivery time", { deliverySeconds: 1.5 }],
      ["proposal hash", { proposalHash: `0x${"cd".repeat(16)}` }],
      ["secret", { salt: undefined }],
      ["secret", { salt: `0x${"zz".repeat(32)}` }],
      ["kind of secret", { saltSource: "signatur" }],
      ["address that derived the secret", { derivedBy: "0xabc" }],
    ] as const) {
      expect([field, broken(over)]).toEqual([
        field,
        {
          ok: false,
          say: `That reveal file is missing the ${field} the commitment is computed from, or holds it in a form this cannot read, so it is refused rather than used to build a reveal that would revert. Use the file this application downloaded when the bid was sealed, unedited.`,
        },
      ]);
    }
  });

  /**
   * THE PRICE IS THE ONE FIELD WHERE TOLERANCE WOULD BE THE BUG. A price in millionths of a USDC
   * passes 2^53 well inside `uint128`, and `JSON.parse` would round a number that large silently —
   * giving a preimage that recomputes to a hash nothing matches, with no sign of why.
   */
  it("refuses a price written as a number, which JSON could already have rounded", () => {
    const bid = sealed();
    // The string form, which is what `buildSavedBid` writes and what survives a price past 2^53.
    const asText = readRevealFile(JSON.stringify({ ...bid, price: "123456789012345678901" }));
    expect(asText.ok).toBe(true);
    expect(asText.ok && asText.secret.price).toBe("123456789012345678901");

    // The same figure as a JSON number. `JSON.parse` has already rounded it by the time anything
    // here could look, so there is nothing to recover and the file is refused.
    const asNumber = JSON.stringify(bid).replace(
      '"price":"12500000"',
      '"price":123456789012345678901',
    );
    expect(asNumber).toContain("123456789012345678901");
    expect(readRevealFile(asNumber).ok).toBe(false);
  });
});

/** A candidate no preimage can be computed from fails the check rather than taking the page down. */
describe("a candidate viem cannot even encode", () => {
  it("fails the check instead of throwing out of the surface offering it", () => {
    const bid = sealed();
    expect(
      revealable(
        { ...bid, salt: "0xnot-a-salt" as `0x${string}` },
        { registry: REGISTRY, commitHash: COMMITTED },
      ),
    ).toBe(false);
    expect(
      revealable({ ...bid, price: "twelve" }, { registry: REGISTRY, commitHash: COMMITTED }),
    ).toBe(false);
    expect(revealable(bid, { registry: REGISTRY, commitHash: "0xnope" as `0x${string}` })).toBe(
      false,
    );
  });
});

/**
 * WHAT THE BIDDER IS TOLD THEY ARE ABOUT TO REVEAL. The one line whose job is to let them check it
 * against what they bid, so it is exact: the first draft rounded the delivery to whole days, which
 * reads "0 days" for eight hours and "2 days" for thirty-six.
 */
describe("the figures a candidate would open the bid at", () => {
  it("states the price and the delivery time exactly", () => {
    expect(revealFigures(sealed())).toBe("12.5 USDC · 14 days to deliver");
    // Exact to the millionth, which is the scale the preimage itself uses. A price shown rounded
    // on the line whose purpose is comparison is a line that cannot do its job.
    expect(revealFigures({ ...sealed(), price: "1" })).toBe("0.000001 USDC · 14 days to deliver");
    expect(revealFigures({ ...sealed(), price: "12500001" })).toBe(
      "12.500001 USDC · 14 days to deliver",
    );
    // And the delivery time is not rounded to whole days either.
    expect(revealFigures({ ...sealed(), deliverySeconds: 30_000 })).toBe(
      "12.5 USDC · 30000 seconds to deliver",
    );
  });

  /**
   * THE SAME FORMAT THE COMMIT SURFACE USES, because these two strings meet on the one line whose
   * entire purpose is letting a bidder check that the reveal matches what they sealed. `CommitBid`
   * writes `formatUnits(v, 6)` + " USDC"; a second implementation of that printed `12.500000` here
   * against `12.5` there, which is the same number in two spellings on a comparison line.
   */
  it("prints a price the way the commit surface prints it, from the same library function", () => {
    expect(revealFigures(sealed()).startsWith(`${formatUnits(12_500_000n, 6)} USDC`)).toBe(true);
    expect(read("lib/v2/bidReveal.ts")).toContain("formatUnits(BigInt(secret.price), 6)");
  });

  it("says a stored price it cannot read is unreadable rather than throwing", () => {
    expect(revealFigures({ ...sealed(), price: "twelve" })).toBe(
      "twelve (unreadable) · 14 days to deliver",
    );
  });
});

/**
 * WHICH SURFACE THE PHASE OFFERS, asked of `bidEligibility`'s VERDICT and not of the phase alone —
 * which is what keeps that function's order intact. A buyer's own tender and a company that never
 * registered are refused before the phase is looked at, so neither reaches a reveal.
 */
describe("the reveal standing in for the commit surface", () => {
  const refused = (because: Reason): BidEligibility => ({
    can: false,
    because,
    say: "whatever that refusal says",
  });

  it("offers the reveal when the only thing refusing the bid is the phase", () => {
    expect(revealOffered(refused("phase"), { phase: "Reveal", bidMode: "sealed" })).toBe(true);
  });

  it("offers no reveal to a buyer on its own tender or a company that never registered", () => {
    for (const because of ["owner", "not-participant"] as Reason[]) {
      expect([
        because,
        revealOffered(refused(because), { phase: "Reveal", bidMode: "sealed" }),
      ]).toEqual([because, false]);
    }
  });

  it("offers no reveal in a phase that is not the reveal phase, and none while bidding is open", () => {
    expect(revealOffered(refused("phase"), { phase: "Award", bidMode: "sealed" })).toBe(false);
    expect(revealOffered(refused("phase"), { phase: "Cancelled", bidMode: "sealed" })).toBe(false);
    expect(revealOffered({ can: true, warnings: [] }, { phase: "Reveal", bidMode: "sealed" })).toBe(
      false,
    );
  });

  it("offers no reveal for an open bid, which carried its price in the clear", () => {
    expect(revealOffered(refused("phase"), { phase: "Reveal", bidMode: "open" })).toBe(false);
  });
});

/**
 * ============================================================================================
 * THE STATE SPACE, AND THE INVARIANTS THAT MUST HOLD IN EVERY CELL OF IT
 * ============================================================================================
 *
 * Three rounds of review found the same defect three times on this surface, each introduced by the
 * previous round's fix: a sentence or a control gated on a PROXY for the state instead of on the
 * state. A proxy is right for the cell its author was looking at and wrong for the next cell
 * somebody reaches — and with no jsdom, nothing in this suite could see the difference, so each one
 * took a reviewer reading JSX scope to find.
 *
 * `revealPanel` answers, for one state, what is shown, what is offered and what is said. That makes
 * the whole space enumerable, so this file stops checking cells and checks the space: the cross
 * product below walks every combination of the eight attempt phases, five chain answers (including
 * not-yet-read), four plans, three sender verdicts, three deriver verdicts, an uploaded file or
 * none, all four subject provenances, both networks, a connected wallet or none, and an outstanding
 * ledger of six, and asserts the properties that must hold in all of them. THE COUNT IS NOT
 * WRITTEN HERE. It is asserted twice below — once against the product of the dimensions and once
 * against a number written out — because a comment with a number in it is the kind of claim that
 * goes stale and gets repeated, which is what happened to the two that used to be in this file:
 * they said 276,480 against an asserted 345,600 for a round, having been correct before three
 * refusal shapes were added to the phases. Round 3 was corrected on exactly this, so the prose now
 * points at the assertion instead of restating it.
 *
 * WHAT THIS BUYS, stated so nobody has to take it on faith: a reachable state in which a control is
 * missing or a sentence is false is now a FAILING TEST rather than a reading. And a state nobody
 * wrote a sentence for is a COMPILER error, because `attemptSayings` switches exhaustively over the
 * attempt and assigns the leftover to `never`.
 */
describe("the reveal surface's state space", () => {
  const SEALED: CommitmentRead = { ok: true, commitHash: COMMITTED, revealed: false };
  const REVEALED: CommitmentRead = { ok: true, commitHash: COMMITTED, revealed: true };
  const EMPTY: CommitmentRead = { ok: true, commitHash: `0x${"00".repeat(32)}`, revealed: false };

  const TX = `0x${"ef".repeat(32)}` as const;
  const WALLET_SAID = "You rejected the request in your wallet.";

  /**
   * A refusal carries words from one of two places, and the model has to be able to express BOTH or
   * it cannot catch a regression that mixes them up. Review found the chain's own refusal arriving
   * here and printing twice; the cross product modelled this field as wallet words only, which is
   * why the duplicate passed every invariant. One entry below is deliberately a CHAIN sentence, so
   * the duplicate-sentence invariant can see that shape of mistake.
   */
  const ATTEMPTS: ReadonlyArray<RevealAttempt> = [
    { phase: "none" },
    { phase: "signing" },
    { phase: "sending" },
    { phase: "refused", by: "wallet", say: WALLET_SAID },
    { phase: "refused", by: "file", say: FILE_NOT_JSON_SAY },
    { phase: "refused", by: "wallet", say: REVEAL_UNREADABLE_SAY },
    { phase: "unconfirmed", tx: TX },
    { phase: "unaccounted", tx: TX },
    { phase: "reverted", tx: TX },
    { phase: "confirmed", tx: TX },
  ];

  const TARGETS: ReadonlyArray<RevealTarget | null> = [
    null,
    revealTarget({ ok: false }),
    revealTarget(EMPTY),
    revealTarget(REVEALED),
    revealTarget(SEALED),
  ];

  const matched = sealed();
  const unmatched = sealed({ salt: STALE_SALT });
  const PLANS: ReadonlyArray<RevealPlan | null> = [
    null,
    { use: { source: "record", secret: matched }, rejected: [], next: null },
    { use: null, rejected: [{ source: "record", say: RECORD_REJECTED_SAY }], next: "signature" },
    { use: null, rejected: [], next: "file" },
  ];

  const SENDERS: ReadonlyArray<SenderVerdict | null> = [
    null,
    { may: true, bidder: BIDDER },
    { may: false, say: NOT_THE_BIDDER_SAY },
  ];

  const DERIVERS: ReadonlyArray<DeriveOffer> = [
    { may: true, derivedBy: DERIVER },
    { may: false, because: "no-signature-recovery" },
    { may: false, because: "other-wallet", say: DERIVER_NOT_CONNECTED_SAY },
  ];

  const FROMS: ReadonlyArray<RevealSubject["from"]> = ["record", "file", "connected", "nobody"];

  /**
   * The ledgers: one per distinct combination of the facts the sentences read off it — nothing at
   * all, a hash sent, a hash unaccounted for, a hash that reverted (gas spent), and one that
   * landed. `null` is "no subject, so no facts about one".
   */
  const LEDGERS: ReadonlyArray<RevealLedger | null> = [
    null,
    emptyLedger(BIDDER),
    noteSent(emptyLedger(BIDDER), TX),
    noteUnaccounted(emptyLedger(BIDDER), TX),
    noteReverted(emptyLedger(BIDDER), TX),
    noteConfirmed(emptyLedger(BIDDER), TX),
  ];

  /** Every state, as the component can actually assemble one. */
  function* everyState(): Generator<RevealFacts> {
    for (const attempt of ATTEMPTS)
      for (const target of TARGETS)
        for (const plan of PLANS)
          for (const sender of SENDERS)
            for (const deriver of DERIVERS)
              for (const fileLoaded of [false, true])
                for (const subjectFrom of FROMS)
                  for (const wrongChain of [false, true])
                    for (const connected of [null, BIDDER] as const)
                      for (const ledger of LEDGERS)
                        yield {
                          connected,
                          wrongChain,
                          target,
                          plan,
                          sender,
                          deriver,
                          attempt,
                          ledger,
                          fileLoaded,
                          subjectFrom,
                        };
  }

  const states = [...everyState()];
  /**
   * The panels, computed ONCE. Nine invariants over a space this size is millions of calls if each
   * test recomputes, and `expect` per state is slower still — so the panels are memoised and each
   * invariant collects its violations and asserts once. A failing invariant then names every state
   * that breaks it rather than the first, which is more useful as well as faster.
   */
  const panels = states.map((f) => revealPanel(f));
  const where = (f: RevealFacts) =>
    `${f.attempt.phase}/${f.target === null ? "unread" : f.target.reveal}/${f.connected === null ? "no-wallet" : "connected"}/use=${f.plan?.use !== undefined && f.plan?.use !== null}/file=${f.fileLoaded}/from=${f.subjectFrom}/ledger=${f.ledger === null ? "none" : f.ledger.sent.length}`;

  it("covers a state space worth calling one, and answers for every state in it", () => {
    // The exact size, so shrinking the space is a failing test rather than a quiet loss of cover.
    expect(states.length).toBe(
      ATTEMPTS.length *
        TARGETS.length *
        PLANS.length *
        SENDERS.length *
        DERIVERS.length *
        FROMS.length *
        2 * // an uploaded file, or none
        2 * // the right network, or the wrong one
        2 * // a connected wallet, or none
        LEDGERS.length,
    );
    expect(states.length).toBe(345_600);
    // EVERY STATE SAYS SOMETHING. A state that shows controls and no words is the shape of defect
    // that made "try the next recovery below" appear with no recovery below it.
    const silent: string[] = [];
    const malformed: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const panel = panels[i] as RevealPanel;
      if (panel.says.length === 0) silent.push(where(states[i] as RevealFacts));
      for (const saying of panel.says) {
        if (saying.say.length <= 20 || (saying.tone !== "note" && saying.tone !== "warn")) {
          malformed.push(`${where(states[i] as RevealFacts)}: ${saying.say.slice(0, 30)}`);
        }
      }
    }
    expect(silent).toEqual([]);
    expect(malformed).toEqual([]);
  });

  /**
   * NO CONTROL IS OFFERED WHERE IT CANNOT WORK. Round 2 re-offered the file upload after a revert,
   * and `revealPlan` returns on the record first — so in the one sub-case the brief named, the
   * re-offered control could never produce the candidate it was asking for. A control that cannot
   * work is worse than an absent one, because the bidder spends the reveal window on it.
   */
  it("never offers a control that cannot work in the state that offers it", () => {
    const bad: string[] = [];
    const fail = (f: RevealFacts, why: string) => bad.push(`${where(f)}: ${why}`);
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      const { offers } = panels[i] as RevealPanel;
      const sealedNow = f.target !== null && f.target.reveal;
      const use = f.plan?.use ?? null;
      if (offers.includes("send-the-reveal")) {
        // Only for a commitment the chain still calls sealed, a candidate that opened it, and an
        // account the registry will accept.
        if (!sealedNow) fail(f, "send-the-reveal with no sealed commitment");
        if (use === null) fail(f, "send-the-reveal with no matched candidate");
        if (f.sender?.may !== true) fail(f, "send-the-reveal with no permitted sender");
        if (f.wrongChain) fail(f, "send-the-reveal on the wrong network");
      }
      if (offers.includes("upload-a-file")) {
        // Only where nothing has opened the commitment: with a candidate already matching, another
        // file cannot become the one used, because the plan returns on the earlier source.
        if (use !== null) fail(f, "upload-a-file beside a matched candidate");
        if (!sealedNow) fail(f, "upload-a-file with no sealed commitment");
      }
      if (offers.includes("sign-the-secret-again")) {
        if (!f.deriver.may) fail(f, "sign-the-secret-again where the deriver may not");
        if (f.plan?.next !== "signature") fail(f, "sign-the-secret-again off the signature path");
      }
      if (offers.includes("remove-the-file") && !f.fileLoaded) fail(f, "remove-the-file with none");
      if (offers.includes("connect-a-wallet") && f.connected !== null) {
        fail(f, "connect-a-wallet with one connected");
      }
      if (offers.includes("switch-the-chain") && !f.wrongChain) fail(f, "switch on the right chain");
      // And nothing at all is offered to a wallet that is not connected except connecting one.
      if (f.connected === null && offers.some((o: RevealControl) => o !== "connect-a-wallet")) {
        fail(f, `offered ${offers.join(",")} with no wallet`);
      }
    }
    expect(bad).toEqual([]);
  });

  /**
   * NO SENTENCE DENIES A CONTROL THE SAME STATE OFFERS, AND NONE NAMES ONE THAT IS ABSENT.
   *
   * THE PROPERTY THE FIRST VERSION OF THIS SPACE DID NOT HAVE, and the one the brief is right that no
   * amount of cell-fixing would have produced. Round 1 told a bidder to try the next recovery while
   * disabling the control that would: it instructed an action it forbade. Review then found the
   * mirror image — the panel asked for the reveal file and, beneath the upload, explained that the
   * upload was not offered. That state passed every invariant here, because none of them related a
   * sentence that mentions a control to whether the control is present.
   *
   * `SENTENCE_CLAIMS` declares the relation and this asserts it in every state. Three more
   * instances review found by hand are covered by the same assertion rather than by three fixes.
   */
  it("never says a thing about a control the state does not match", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const panel = panels[i] as RevealPanel;
      const said = new Set(panel.says.map((x) => x.say));
      const offered = new Set(panel.offers);
      const shown = new Set(panel.shows);
      for (const claim of SENTENCE_CLAIMS) {
        if (!said.has(claim.say)) continue;
        const at = `${where(states[i] as RevealFacts)} :: "${claim.say.slice(0, 44)}…"`;
        // The sentence tells the bidder to use it, so the state has to have it.
        for (const control of claim.requires ?? []) {
          if (!offered.has(control)) bad.push(`${at} names ${control}, which is not offered`);
        }
        // The sentence explains why it is absent, so it had better be absent.
        for (const control of claim.denies ?? []) {
          if (offered.has(control)) bad.push(`${at} denies ${control}, which IS offered`);
        }
        // AND THE ROWS IT POINTS AT, which is F1's class one dimension over: review probed a state
        // in this very space where a sentence said "the hash is above" and no transaction row was
        // rendered, and it passed every invariant because nothing related a sentence to `shows`.
        for (const datum of claim.shows ?? []) {
          if (!shown.has(datum)) bad.push(`${at} points at ${datum}, which is not shown`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  /**
   * AND THE SAME QUESTION ASKED EXHAUSTIVELY RATHER THAN PER CLAIM.
   *
   * The declared relation says what a sentence claims; this says what is TRUE of every sentence
   * over the whole space — which of the four data it is always shown beside, and which it is never
   * shown beside. Review ran this enumeration against `offers` by hand and found no contradiction
   * beyond the declared ones; it did not run it against `shows`, which is where the probe had found
   * one. Written out, so a sentence that starts appearing without the row it talks about moves a
   * cell in this table rather than passing quietly, and so a reviewer can read what each sentence
   * is really printed beside instead of taking the declarations' word for it.
   */
  it("shows the same rows beside the same sentence in every state that prints it", () => {
    const DATA: ReadonlyArray<RevealDatum> = [
      "the-bid",
      "the-commitment",
      "the-candidate",
      "the-transaction",
    ];
    /** say -> the data shown in EVERY state that says it, and the data shown in NONE of them. */
    const seen = new Map<string, { always: Set<RevealDatum>; ever: Set<RevealDatum> }>();
    for (let i = 0; i < states.length; i++) {
      const panel = panels[i] as RevealPanel;
      for (const saying of panel.says) {
        const at = seen.get(saying.say) ?? { always: new Set(DATA), ever: new Set<RevealDatum>() };
        for (const datum of DATA) {
          if (panel.shows.includes(datum)) at.ever.add(datum);
          else at.always.delete(datum);
        }
        seen.set(saying.say, at);
      }
    }
    const BY_NAME: ReadonlyArray<readonly [string, string]> = [
      ["ALREADY_REVEALED_SAY", ALREADY_REVEALED_SAY],
      ["ASK_FOR_THE_FILE_SAY", ASK_FOR_THE_FILE_SAY],
      ["CONNECT_TO_LOOK_SAY", CONNECT_TO_LOOK_SAY],
      ["CONNECT_TO_REVEAL_SAY", CONNECT_TO_REVEAL_SAY],
      ["DERIVER_NOT_CONNECTED_SAY", DERIVER_NOT_CONNECTED_SAY],
      ["EARLIER_ATTEMPT_SAY", EARLIER_ATTEMPT_SAY],
      ["FILE_NAMES_SUBJECT_SAY", FILE_NAMES_SUBJECT_SAY],
      ["FILE_NOT_JSON_SAY", FILE_NOT_JSON_SAY],
      ["GAS_ALREADY_SPENT_SAY", GAS_ALREADY_SPENT_SAY],
      ["NOTHING_REVEALED_SAY", NOTHING_REVEALED_SAY],
      ["NOT_THE_BIDDER_SAY", NOT_THE_BIDDER_SAY],
      ["NO_COMMITMENT_SAY", NO_COMMITMENT_SAY],
      ["READING_COMMITMENT_SAY", READING_COMMITMENT_SAY],
      ["READY_SAY", READY_SAY],
      ["RECORD_REJECTED_SAY", RECORD_REJECTED_SAY],
      ["REVEAL_REVERTED_SAY", REVEAL_REVERTED_SAY],
      ["REVEAL_SENT_SAY", REVEAL_SENT_SAY],
      ["REVEAL_UNCONFIRMED_SAY", REVEAL_UNCONFIRMED_SAY],
      ["REVEAL_UNREADABLE_SAY", REVEAL_UNREADABLE_SAY],
      ["REVERT_NOT_A_FILE_PROBLEM_SAY", REVERT_NOT_A_FILE_PROBLEM_SAY],
      ["SIGN_AGAIN_SAY", SIGN_AGAIN_SAY],
      ["WRONG_CHAIN_SAY", WRONG_CHAIN_SAY],
      ["the wallet's own words", WALLET_SAID],
    ];
    const table = [...seen.entries()]
      .map(([say, at]) => [
        BY_NAME.find(([, text]) => text === say)?.[0] ?? `UNKNOWN: ${say.slice(0, 40)}`,
        DATA.filter((d) => at.always.has(d)),
        DATA.filter((d) => !at.ever.has(d)),
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(table).toEqual([
      ["ALREADY_REVEALED_SAY", ["the-bid"], ["the-commitment", "the-candidate"]],
      ["ASK_FOR_THE_FILE_SAY", ["the-bid", "the-commitment"], ["the-candidate"]],
      ["CONNECT_TO_LOOK_SAY", [], ["the-commitment", "the-candidate"]],
      ["CONNECT_TO_REVEAL_SAY", ["the-bid", "the-commitment", "the-candidate"], []],
      ["DERIVER_NOT_CONNECTED_SAY", ["the-bid", "the-commitment"], ["the-candidate"]],
      ["EARLIER_ATTEMPT_SAY", ["the-transaction"], []],
      ["FILE_NAMES_SUBJECT_SAY", ["the-bid"], []],
      ["FILE_NOT_JSON_SAY", [], []],
      ["GAS_ALREADY_SPENT_SAY", ["the-transaction"], []],
      ["NO_COMMITMENT_SAY", ["the-bid"], ["the-commitment", "the-candidate"]],
      ["NOT_THE_BIDDER_SAY", ["the-bid", "the-commitment", "the-candidate"], []],
      ["NOTHING_REVEALED_SAY", [], ["the-transaction"]],
      ["READING_COMMITMENT_SAY", ["the-bid"], ["the-commitment", "the-candidate"]],
      ["READY_SAY", ["the-bid", "the-commitment", "the-candidate"], []],
      ["RECORD_REJECTED_SAY", ["the-bid", "the-commitment"], ["the-candidate"]],
      ["REVEAL_REVERTED_SAY", ["the-transaction"], []],
      ["REVEAL_SENT_SAY", ["the-transaction"], ["the-bid", "the-commitment", "the-candidate"]],
      ["REVEAL_UNCONFIRMED_SAY", ["the-bid", "the-transaction"], ["the-commitment", "the-candidate"]],
      ["REVEAL_UNREADABLE_SAY", [], []],
      ["REVERT_NOT_A_FILE_PROBLEM_SAY", ["the-bid", "the-commitment", "the-candidate", "the-transaction"], []],
      ["SIGN_AGAIN_SAY", ["the-bid", "the-commitment"], ["the-candidate"]],
      ["the wallet's own words", [], []],
      ["WRONG_CHAIN_SAY", ["the-bid", "the-commitment"], ["the-candidate"]],
    ]);
    // Every sentence the table claims to have measured, measured: a sentence this test does not
    // know is a sentence that reached the panel without anybody writing down what it is shown with.
    expect(table.filter(([name]) => String(name).startsWith("UNKNOWN"))).toEqual([]);
  });

  /**
   * AND THE TABLE IS NOT EMPTY, WHICH IS THE INVARIANT'S OWN VACUITY PROBLEM.
   *
   * Review emptied `SENTENCE_CLAIMS` and every one of the states still passed the invariant that
   * exists for it: a declaration that can be deleted without consequence is a green mutation one
   * level up. So the table is checked two ways — its contents written out, and completeness against
   * the phrases by which a sentence names a control, over the sentences the panel actually emits.
   * Adding a sentence that says "upload the…" without a claim is then a failing test.
   */
  it("relates every sentence that names a control to that control", () => {
    // The table, by the constant each entry is about and what it claims. Identified by constant
    // rather than by a text slice: two of them begin with the same words, and the literals are all
    // written out in their own test anyway.
    const BY_NAME: ReadonlyArray<readonly [string, string]> = [
      ["CONNECT_TO_LOOK_SAY", CONNECT_TO_LOOK_SAY],
      ["WRONG_CHAIN_SAY", WRONG_CHAIN_SAY],
      ["SIGN_AGAIN_SAY", SIGN_AGAIN_SAY],
      ["ASK_FOR_THE_FILE_SAY", ASK_FOR_THE_FILE_SAY],
      ["DERIVER_NOT_CONNECTED_SAY", DERIVER_NOT_CONNECTED_SAY],
      ["FILE_NAMES_SUBJECT_SAY", FILE_NAMES_SUBJECT_SAY],
      ["READY_SAY", READY_SAY],
      ["REVERT_NOT_A_FILE_PROBLEM_SAY", REVERT_NOT_A_FILE_PROBLEM_SAY],
      ["NOT_THE_BIDDER_SAY", NOT_THE_BIDDER_SAY],
      ["REVEAL_UNCONFIRMED_SAY", REVEAL_UNCONFIRMED_SAY],
      ["EARLIER_ATTEMPT_SAY", EARLIER_ATTEMPT_SAY],
      ["GAS_ALREADY_SPENT_SAY", GAS_ALREADY_SPENT_SAY],
      ["REVEAL_UNREADABLE_SAY", REVEAL_UNREADABLE_SAY],
      ["NO_COMMITMENT_SAY", NO_COMMITMENT_SAY],
      ["ALREADY_REVEALED_SAY", ALREADY_REVEALED_SAY],
      ["RECORD_REJECTED_SAY", RECORD_REJECTED_SAY],
      ["DERIVED_REJECTED_SAY", DERIVED_REJECTED_SAY],
      ["FILE_REJECTED_SAY", FILE_REJECTED_SAY],
      ["CONNECT_TO_REVEAL_SAY", CONNECT_TO_REVEAL_SAY],
      ["NO_FILE_CHOSEN_SAY", NO_FILE_CHOSEN_SAY],
      ["FILE_NOT_JSON_SAY", FILE_NOT_JSON_SAY],
      ["READING_COMMITMENT_SAY", READING_COMMITMENT_SAY],
      ["REVEAL_SENT_SAY", REVEAL_SENT_SAY],
      ["NOTHING_REVEALED_SAY", NOTHING_REVEALED_SAY],
      ["REVEAL_REVERTED_SAY", REVEAL_REVERTED_SAY],
    ];
    const nameOf = (say: string) =>
      BY_NAME.find(([, text]) => text === say)?.[0] ?? "a sentence this test does not know";
    expect(
      SENTENCE_CLAIMS.map((c) => [nameOf(c.say), c.requires ?? null, c.denies ?? null, c.shows ?? null]),
    ).toEqual([
      ["CONNECT_TO_LOOK_SAY", ["connect-a-wallet"], null, null],
      ["WRONG_CHAIN_SAY", ["switch-the-chain"], null, null],
      ["SIGN_AGAIN_SAY", ["sign-the-secret-again"], null, ["the-bid"]],
      ["ASK_FOR_THE_FILE_SAY", ["upload-a-file"], null, null],
      ["DERIVER_NOT_CONNECTED_SAY", ["upload-a-file"], null, ["the-bid"]],
      ["FILE_NAMES_SUBJECT_SAY", ["remove-the-file"], null, null],
      ["READY_SAY", ["send-the-reveal"], null, ["the-candidate"]],
      ["REVERT_NOT_A_FILE_PROBLEM_SAY", ["read-the-chain-again"], ["upload-a-file"], null],
      ["NOT_THE_BIDDER_SAY", null, null, ["the-bid"]],
      ["REVEAL_UNCONFIRMED_SAY", null, null, ["the-transaction"]],
      ["EARLIER_ATTEMPT_SAY", null, null, ["the-transaction"]],
      ["GAS_ALREADY_SPENT_SAY", null, null, ["the-transaction"]],
      // AND THE SENTENCES THAT CLAIM NOTHING, AS ROWS THAT SAY SO. Thirteen of them, each a
      // classification somebody made rather than a sentence nobody had looked at — which is why
      // they are written out here and not derived: an entry added to the module lands in this diff
      // as a legible row a human approves, "claims nothing" included.
      ["REVEAL_UNREADABLE_SAY", null, null, null],
      ["NO_COMMITMENT_SAY", null, null, null],
      ["ALREADY_REVEALED_SAY", null, ["send-the-reveal"], null],
      ["RECORD_REJECTED_SAY", null, null, null],
      ["DERIVED_REJECTED_SAY", null, null, null],
      ["FILE_REJECTED_SAY", null, null, null],
      ["CONNECT_TO_REVEAL_SAY", null, ["send-the-reveal"], null],
      ["NO_FILE_CHOSEN_SAY", null, null, null],
      ["FILE_NOT_JSON_SAY", null, null, null],
      ["READING_COMMITMENT_SAY", null, null, null],
      ["REVEAL_SENT_SAY", null, null, null],
      ["NOTHING_REVEALED_SAY", null, null, null],
      ["REVEAL_REVERTED_SAY", null, null, null],
    ]);

    // COMPLETENESS. Every sentence the panel can emit which names a control must carry a claim
    // about it — collected from the panels themselves rather than from a list of constants, so it
    // is the sentences that really reach a screen that are checked.
    const emitted = new Set<string>();
    for (const panel of panels) {
      for (const saying of (panel as RevealPanel).says) emitted.add(saying.say);
    }
    const claimed = new Map(SENTENCE_CLAIMS.map((c) => [c.say, c]));
    const undeclared: string[] = [];
    for (const say of emitted) {
      for (const { control, phrases } of CONTROL_PHRASES) {
        if (!phrases.some((phrase: string) => say.includes(phrase))) continue;
        const claim = claimed.get(say);
        const names = [...(claim?.requires ?? []), ...(claim?.denies ?? [])];
        if (!names.includes(control)) {
          undeclared.push(`"${say.slice(0, 44)}…" names ${control} and declares nothing about it`);
        }
      }
      // And the same for the rows a sentence points at, which is the half the table was missing.
      for (const { datum, phrases } of DATUM_PHRASES) {
        if (!phrases.some((phrase: string) => say.includes(phrase))) continue;
        if (!(claimed.get(say)?.shows ?? []).includes(datum)) {
          undeclared.push(`"${say.slice(0, 44)}…" points at ${datum} and declares nothing about it`);
        }
      }
    }
    expect(undeclared).toEqual([]);

    /**
     * AND EVERY PHRASE MATCHES A SENTENCE, WHICH IS THE DIRECTION THE CHECK WAS MISSING.
     *
     * Pinned only by cardinality, the phrases could be neutered while the count held: review
     * replaced the four that detect the one control this surface's defect was about with typos,
     * kept six entries and ten phrases, and the suite stayed green. Composed with a control-naming
     * sentence phrased outside the list — green on its own too — that defeats the whole property in
     * two edits. A phrase that matches nothing is dead evidence, so it is a failing test, and that
     * is true of a phrase that was never right and of one a reword made stale.
     *
     * It also found three live ones: `"the upload is"` and `"Removing the file"` matched no emitted
     * sentence (the first was reworded away a round ago, the second is a control's own label and
     * never enters `says`), and `"or upload"` stopped matching when the sentence carrying it was
     * reworded in this round.
     */
    const dead: string[] = [];
    for (const { control, phrases } of CONTROL_PHRASES) {
      for (const phrase of phrases) {
        if (![...emitted].some((say) => say.includes(phrase))) {
          dead.push(`${control}: "${phrase}" matches no sentence this panel emits`);
        }
      }
    }
    for (const { datum, phrases } of DATUM_PHRASES) {
      for (const phrase of phrases) {
        if (![...emitted].some((say) => say.includes(phrase))) {
          dead.push(`${datum}: "${phrase}" matches no sentence this panel emits`);
        }
      }
    }
    expect(dead).toEqual([]);

    // EVERY CONTROL HAS A PHRASE, so the list cannot be short by a whole control the way it was
    // short of `read-the-chain-again` — the one control a sentence named with nothing watching.
    const CONTROLS: ReadonlyArray<RevealControl> = [
      "connect-a-wallet",
      "switch-the-chain",
      "read-the-chain-again",
      "sign-the-secret-again",
      "upload-a-file",
      "remove-the-file",
      "send-the-reveal",
    ];
    expect(CONTROL_PHRASES.map((c) => c.control).sort()).toEqual([...CONTROLS].sort());
    // And the phrases themselves are not an empty list either.
    expect(CONTROL_PHRASES.flatMap((c) => c.phrases).length).toBeGreaterThanOrEqual(7);
    expect(DATUM_PHRASES.flatMap((c) => c.phrases).length).toBeGreaterThanOrEqual(4);
  });

  /**
   * AND EVERY SENTENCE IS CLASSIFIED, WHICH IS THE DIRECTION NO PHRASE LIST CAN COVER.
   *
   * The phrase list sees the wordings somebody thought of, and nothing inside a phrase-list
   * property can tell you the list is short: review composed a new sentence that named the upload
   * in words the list did not hold, and the claims property stayed green. Nor can a declaration
   * that is optional be trusted — "a sentence not listed claims nothing" recorded nothing about
   * which sentences had been looked at.
   *
   * So the question is asked of SENTENCES rather than of phrases, in both directions:
   *
   *   1. every sentence the panels emit is a key of `SENTENCE_CLAIMS` — the direction that sees an
   *      inline string literal or a non-exported constant, which reading the exports cannot;
   *   2. every exported `*_SAY` has an entry, so a new sentence fails this test until its author
   *      classifies it, whatever words it uses and whichever branch pushes it;
   *   3. and the two sentences that are not panel sentences at all are WRITTEN OUT here, with the
   *      assertion that nothing in that bucket is ever emitted — otherwise the bucket would be the
   *      cheapest way to silence a panel sentence.
   *
   * The residual, stated rather than left to be found: an entry that declares nothing when the
   * sentence does name a control. No test can stop that. What narrows it is that the entry is
   * visible in the diff as a row (the written-out table above), that the honest entry is what the
   * column headers ask for, and that an honest control claim is then checked in all 345,600 states
   * — which is how `NO_COMMITMENT_SAY`'s "connect that wallet", in states with no connect control,
   * was finally caught after five rounds of a phrase list that could not see it.
   */
  it("classifies every sentence it can show, and parks none of them outside the panel", () => {
    // Every exported sentence by name, and the universe read off disk rather than from this list,
    // so a sentence added to the module is red here before anybody chooses what it claims.
    const NAMED: ReadonlyArray<readonly [string, string]> = [
      ["REVEAL_UNREADABLE_SAY", REVEAL_UNREADABLE_SAY],
      ["NO_COMMITMENT_SAY", NO_COMMITMENT_SAY],
      ["ALREADY_REVEALED_SAY", ALREADY_REVEALED_SAY],
      ["RECORD_REJECTED_SAY", RECORD_REJECTED_SAY],
      ["DERIVED_REJECTED_SAY", DERIVED_REJECTED_SAY],
      ["FILE_REJECTED_SAY", FILE_REJECTED_SAY],
      ["DERIVER_NOT_CONNECTED_SAY", DERIVER_NOT_CONNECTED_SAY],
      ["CONNECT_TO_REVEAL_SAY", CONNECT_TO_REVEAL_SAY],
      ["NOT_THE_BIDDER_SAY", NOT_THE_BIDDER_SAY],
      ["FILE_NAMES_SUBJECT_SAY", FILE_NAMES_SUBJECT_SAY],
      ["DROP_FILE_SAY", DROP_FILE_SAY],
      ["NO_FILE_CHOSEN_SAY", NO_FILE_CHOSEN_SAY],
      ["FILE_NOT_JSON_SAY", FILE_NOT_JSON_SAY],
      ["CONNECT_TO_LOOK_SAY", CONNECT_TO_LOOK_SAY],
      ["READING_COMMITMENT_SAY", READING_COMMITMENT_SAY],
      ["WRONG_CHAIN_SAY", WRONG_CHAIN_SAY],
      ["SIGN_AGAIN_SAY", SIGN_AGAIN_SAY],
      ["REVEAL_SENT_SAY", REVEAL_SENT_SAY],
      ["REVEAL_UNCONFIRMED_SAY", REVEAL_UNCONFIRMED_SAY],
      ["EARLIER_ATTEMPT_SAY", EARLIER_ATTEMPT_SAY],
      ["REVEAL_SURFACE_SAY", REVEAL_SURFACE_SAY],
      ["READY_SAY", READY_SAY],
      ["ASK_FOR_THE_FILE_SAY", ASK_FOR_THE_FILE_SAY],
      ["NOTHING_REVEALED_SAY", NOTHING_REVEALED_SAY],
      ["GAS_ALREADY_SPENT_SAY", GAS_ALREADY_SPENT_SAY],
      ["REVEAL_REVERTED_SAY", REVEAL_REVERTED_SAY],
      ["REVERT_NOT_A_FILE_PROBLEM_SAY", REVERT_NOT_A_FILE_PROBLEM_SAY],
    ];
    const declared = readFileSync(join(process.cwd(), "lib/v2/bidReveal.ts"), "utf8");
    const exported = [...declared.matchAll(sentenceRoster())].map((m) => m[1]);
    expect(NAMED.map(([name]) => name).sort()).toEqual([...exported].sort());
    // And no row is about a sentence that is not one of them, so the list cannot be padded.
    const nameOf = new Map(NAMED.map(([name, say]) => [say, name] as const));
    expect(
      SENTENCE_CLAIMS.map((c) => nameOf.get(c.say) ?? `UNKNOWN: ${c.say.slice(0, 40)}`).filter((n) =>
        n.startsWith("UNKNOWN"),
      ),
    ).toEqual([]);

    /**
     * THE TWO THAT ARE NOT PANEL SENTENCES, written out: the label under the "Remove the uploaded
     * file" button, and the header this surface opens with. Neither is chosen by a state, so
     * neither can claim anything about one — and that is asserted below rather than asserted here.
     */
    const NOT_PANEL_SENTENCES = ["DROP_FILE_SAY", "REVEAL_SURFACE_SAY"];

    const emitted = new Set<string>();
    for (const panel of panels) {
      for (const saying of (panel as RevealPanel).says) emitted.add(saying.say);
    }
    const classified = new Set(SENTENCE_CLAIMS.map((c) => c.say));

    // 1. EVERY EXPORTED SENTENCE IS CLASSIFIED, or is written out above as not being a panel
    //    sentence. A "claims nothing" entry is a classification; no entry at all is not.
    expect(NAMED.filter(([, say]) => !classified.has(say)).map(([name]) => name)).toEqual(
      NOT_PANEL_SENTENCES,
    );

    // 2. AND THE BUCKET CANNOT PARK A PANEL SENTENCE. If one of those two ever reaches a state's
    //    `says`, it is a panel sentence and needs an entry like everything else.
    expect(
      NAMED.filter(([name, say]) => NOT_PANEL_SENTENCES.includes(name) && emitted.has(say)).map(
        ([name]) => name,
      ),
    ).toEqual([]);

    // 3. AND EVERYTHING THAT REACHES A SCREEN IS CLASSIFIED, which is the direction that sees a
    //    sentence pushed into `says` as an inline literal. The wallet's own words are the one
    //    exception, because they are the wallet's and not this module's: `describeTxError` writes
    //    them, no state chooses them, and nothing can declare what they claim.
    const fromTheWallet = [WALLET_SAID];
    expect(
      [...emitted]
        .filter((say) => !classified.has(say) && !fromTheWallet.includes(say))
        .map((say) => `unclassified: "${say.slice(0, 48)}…"`),
    ).toEqual([]);
  });

  /**
   * AND THE SENTENCES THAT NAME A CONTROL ARE EMITTED WHERE THE CONTROL IS DECIDED.
   *
   * `attemptSayings` cannot see the offers — it is handed a phase and a ledger — so a sentence of
   * its that named a control would be a claim made by a function with no way to keep it. That is
   * exactly how the mirror-image defect arrived: `REVERT_NOT_A_FILE_PROBLEM_SAY` was appended to
   * every `reverted` state from there, including the ones that go on to offer the upload.
   */
  it("never lets a sentence about a control come from the function that cannot see them", () => {
    // CONTROL claims, and not every claim. A sentence from here may point at the transaction row,
    // because the hash that row shows is computed from this function's own two arguments and
    // nothing else — `revealHash(attempt, ledger)`. The OFFERS are the thing it cannot see, so a
    // claim about those is the claim it has no way to keep.
    const named = new Set(
      SENTENCE_CLAIMS.filter((c) => c.requires !== undefined || c.denies !== undefined).map(
        (c) => c.say,
      ),
    );
    for (const attempt of ATTEMPTS) {
      for (const ledger of LEDGERS) {
        for (const saying of attemptSayings(attempt, ledger)) {
          expect([attempt.phase, saying.say.slice(0, 40), named.has(saying.say)]).toEqual([
            attempt.phase,
            saying.say.slice(0, 40),
            false,
          ]);
        }
      }
    }
  });

  /** A sentence printed twice is a bug, and one of them had a duplicate React key to prove it. */
  it("never says the same sentence twice in one state", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const said = (panels[i] as RevealPanel).says.map((x) => x.say);
      if (said.length !== new Set(said).size) bad.push(where(states[i] as RevealFacts));
    }
    expect(bad).toEqual([]);
  });

  /**
   * THE FILE ESCAPE, IN EVERY STATE THAT COULD BE ABOUT THE WRONG BID. An uploaded file can name the
   * subject, so any state reached with one loaded might be describing somebody else's bid — and the
   * states that offer nothing were exactly the ones that used to hide the control that undoes it.
   * The two exceptions are the states about a transaction this page itself sent.
   */
  it("keeps an uploaded file removable from every state that could be about the wrong bid", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      const settled = f.attempt.phase === "confirmed" || f.attempt.phase === "unconfirmed";
      const expected = f.fileLoaded && !settled && f.connected !== null;
      if ((panels[i] as RevealPanel).offers.includes("remove-the-file") !== expected) {
        bad.push(`${where(f)}: expected remove-the-file ${expected}`);
      }
    }
    expect(bad).toEqual([]);
  });

  /** And a bidder is never left with the chain's last word and no way to ask for a newer one. */
  it("offers a way to ask the chain again in every state where its answer is what decides", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      if (f.connected === null || f.attempt.phase === "confirmed" || f.target === null) continue;
      if (!(panels[i] as RevealPanel).offers.includes("read-the-chain-again")) bad.push(where(f));
    }
    expect(bad).toEqual([]);
  });

  /**
   * THE TWO SENTENCES THAT WERE GATED ON PROXIES, now stated as properties of the state.
   *
   * "Nothing was revealed" was gated on `sent === undefined` and "an earlier attempt is unaccounted
   * for" on `sent !== undefined` — the same proxy, read both ways, and the second printed over a
   * revert whose fate was perfectly well known.
   */
  it("says nothing was revealed only where no transaction exists at all", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      if (!(panels[i] as RevealPanel).says.some((x) => x.say === NOTHING_REVEALED_SAY)) continue;
      // Not merely "none outstanding" — NONE AT ALL. A revert leaves a transaction and spent gas,
      // and reading a field a revert never set is what printed this over both.
      if (anySent(f.ledger)) bad.push(`${where(f)}: said over a transaction that exists`);
      if (anyGasSpent(f.ledger)) bad.push(`${where(f)}: said over spent gas`);
      // And only of a WALLET's refusal: a reveal file that would not parse is not a statement
      // about a transaction at all, so pairing it with one answers a question nobody asked.
      if (f.attempt.phase !== "refused") {
        bad.push(`${where(f)}: said outside a refusal`);
      } else if (f.attempt.by !== "wallet") {
        bad.push(`${where(f)}: said about a ${f.attempt.by} refusal, not a wallet's`);
      }
    }
    expect(bad).toEqual([]);
  });

  /**
   * AND THE GAS, BOTH WAYS. `reverted` was the one durable fact nothing on the surface read: it
   * suppressed "nothing was spent" through `anySent`, a superset of it, so no sentence ever
   * actually said that gas had gone once the activity moved on. Asserted in both directions,
   * because a sentence about money is as wrong when it is missing as when it is false.
   */
  it("says gas was spent exactly where a receipt was mined and nothing else says so", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      const said = (panels[i] as RevealPanel).says.some((x) => x.say === GAS_ALREADY_SPENT_SAY);
      // A mined receipt and nothing less: a hash the wallet returned has cost nothing yet.
      const mined = anyGasSpent(f.ledger);
      // The two phases whose own sentence accounts for the cost say it instead of this.
      const ownWords = f.attempt.phase === "reverted" || f.attempt.phase === "confirmed";
      // And a chain that says the bid is revealed supersedes everything this page believed about
      // its own transaction, which is the one place the sentence is dropped rather than printed —
      // only once there is a wallet, because with none the panel answers before it reads the chain.
      // only where the chain's answer is reached at all: a phase that answers the panel on its own
      // and a panel with no wallet both return above the branch that reads it.
      const superseded =
        attemptOwnsThePanel(f.attempt, f.connected) === null &&
        f.connected !== null &&
        f.target !== null &&
        !f.target.reveal &&
        f.target.say === ALREADY_REVEALED_SAY;
      const should = mined && !ownWords && !superseded;
      if (said !== should) bad.push(`${where(f)}: said=${said} but gas spent=${mined}`);
    }
    expect(bad).toEqual([]);
  });

  it("warns about an attempt of unknown fate only where one is actually outstanding", () => {
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const f = states[i] as RevealFacts;
      if (!(panels[i] as RevealPanel).says.some((x) => x.say === EARLIER_ATTEMPT_SAY)) continue;
      // Only where a hash's fate really is unestablished — including beside a later revert, where
      // both facts hold at once and a surface that says only one is wrong about the other.
      if (!anyUnaccounted(f.ledger) && f.attempt.phase !== "unaccounted") {
        bad.push(`${where(f)}: warned with nothing outstanding`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("never prints two sentences that contradict each other about the same transaction", () => {
    const incompatible: ReadonlyArray<readonly [string, string, string]> = [
      [REVEAL_REVERTED_SAY, ALREADY_REVEALED_SAY, "still sealed / already revealed"],
      [NOTHING_REVEALED_SAY, EARLIER_ATTEMPT_SAY, "no transaction / one outstanding"],
      [REVEAL_SENT_SAY, REVEAL_REVERTED_SAY, "revealed / still sealed"],
      [NOTHING_REVEALED_SAY, REVEAL_UNCONFIRMED_SAY, "no transaction / one submitted"],
      [REVEAL_SENT_SAY, EARLIER_ATTEMPT_SAY, "revealed / fate unknown"],
      [REVEAL_SENT_SAY, ASK_FOR_THE_FILE_SAY, "revealed / still needs a secret"],
      [ALREADY_REVEALED_SAY, EARLIER_ATTEMPT_SAY, "already revealed / fate unknown"],
      [ALREADY_REVEALED_SAY, READY_SAY, "already revealed / ready to reveal"],
      [NOTHING_REVEALED_SAY, GAS_ALREADY_SPENT_SAY, "nothing spent / gas spent"],
    ];
    const bad: string[] = [];
    for (let i = 0; i < states.length; i++) {
      const said = new Set((panels[i] as RevealPanel).says.map((x) => x.say));
      for (const [a, b, label] of incompatible) {
        if (said.has(a) && said.has(b)) bad.push(`${where(states[i] as RevealFacts)}: ${label}`);
      }
    }
    expect(bad).toEqual([]);
  });

  /** The chain's word is the last word, so what this page believed about its own attempt yields. */
  it("drops what it believed about its own transaction once the chain says the bid is revealed", () => {
    for (const attempt of ATTEMPTS) {
      if (attempt.phase === "confirmed" || attempt.phase === "unconfirmed") continue;
      const said = revealPanel({
        connected: BIDDER,
        wrongChain: false,
        target: revealTarget(REVEALED),
        plan: null,
        sender: null,
        deriver: { may: false, because: "no-signature-recovery" },
        attempt,
        ledger: noteUnaccounted(emptyLedger(BIDDER), TX),
        fileLoaded: false,
        subjectFrom: "record",
      }).says.map((x) => x.say);
      expect([attempt.phase, said]).toEqual([attempt.phase, [ALREADY_REVEALED_SAY]]);
    }
  });

  /** But a chain that would not answer settles nothing, so the wallet's own words survive it. */
  it("keeps the wallet's refusal when the chain is the thing that could not be read", () => {
    const said = revealPanel({
      connected: BIDDER,
      wrongChain: false,
      target: revealTarget({ ok: false }),
      plan: null,
      sender: null,
      deriver: { may: false, because: "no-signature-recovery" },
      attempt: { phase: "refused", by: "wallet", say: WALLET_SAID },
      ledger: null,
      fileLoaded: false,
      subjectFrom: "record",
    }).says.map((x) => x.say);
    expect(said).toEqual([NOTHING_REVEALED_SAY, WALLET_SAID, REVEAL_UNREADABLE_SAY]);
  });
});

/**
 * THE FOUR STATES THAT COST THREE ROUNDS, written out one at a time, because the cross product
 * above proves the invariants and these prove the words.
 */
describe("the four states that cost three rounds of review", () => {
  const TX = `0x${"ef".repeat(32)}` as const;
  const base = (over: Partial<RevealFacts>): RevealFacts => ({
    connected: BIDDER,
    wrongChain: false,
    target: revealTarget({ ok: true, commitHash: COMMITTED, revealed: false }),
    plan: { use: { source: "record", secret: sealed() }, rejected: [], next: null },
    sender: { may: true, bidder: BIDDER },
    deriver: { may: false, because: "no-signature-recovery" },
    attempt: { phase: "none" },
    ledger: null,
    fileLoaded: false,
    subjectFrom: "record",
    ...over,
  });

  /**
   * THE FIFTH STATE, AND THE ROUND IT COST: A FRESH PAGE.
   *
   * These four sentences were all unreachable through the component, because the activity was keyed
   * to the existence of a ledger and no ledger exists until a hash comes back. Review had to
   * compose the library functions by hand to find that; this composes them the same way and keeps
   * it — the subject a connected wallet gives, the one writer of the activity, the keyed activity,
   * the keyed facts, the panel. Everything here is a state the bidder reaches BEFORE any
   * transaction exists, which is every bidder's first reveal.
   */
  it("says what happened on a fresh page, before any transaction exists", () => {
    const fresh = (next: RevealAttempt) => {
      const subject = BIDDER;
      // The component's own sequence: `heldFor` and the store's write on the way in, the two
      // keyings on the way out.
      const attempt = attemptForSubject(storeAttempt(NO_ATTEMPTS, heldFor(subject, next)), subject);
      const ledger = ledgerFor(NO_LEDGERS, subject);
      return { attempt, busy: walletBusy(attempt), panel: revealPanel(base({ attempt, ledger })) };
    };
    // 1. THE MONEY. A wallet prompt is open, so every control the panel offers is unclickable —
    //    the value `disabled={busy}` reads, which was false through every first prompt.
    expect(fresh({ phase: "sending" }).busy).toBe(true);
    expect(fresh({ phase: "signing" }).busy).toBe(true);
    expect(fresh({ phase: "none" }).busy).toBe(false);
    // 2. A wallet that refuses the first reveal is reported, and reported as nothing having been
    //    sent, which on a fresh page is exactly true.
    const refused = fresh({ phase: "refused", by: "wallet", say: "You rejected the request." });
    expect(refused.panel.says.map((x) => x.say)).toEqual([
      NOTHING_REVEALED_SAY,
      "You rejected the request.",
      READY_SAY,
    ]);
    // 3. And a reveal file that will not parse says so, rather than leaving the ready sentence up.
    for (const say of [FILE_NOT_JSON_SAY, NO_FILE_CHOSEN_SAY]) {
      const bad = fresh({ phase: "refused", by: "file", say });
      expect([say.slice(0, 24), bad.panel.says.map((x) => x.say)]).toEqual([
        say.slice(0, 24),
        [say, READY_SAY],
      ]);
    }
  });

  /** ROUND 1'S DEFECT. A reveal that was sent reported that nothing was revealed. */
  it("never says nothing was revealed over a transaction that exists", () => {
    const unconfirmed = revealPanel(base({ attempt: { phase: "unconfirmed", tx: TX }, ledger: noteUnaccounted(emptyLedger(BIDDER), TX) }));
    expect(unconfirmed.says.map((x) => x.say)).toEqual([REVEAL_UNCONFIRMED_SAY]);
    // Including the state the round-2 review found: a retry whose wallet refuses, with an earlier
    // hash still outstanding. The refusal is shown; the false sentence is not.
    const retryRefused = revealPanel(
      base({
        attempt: { phase: "refused", by: "wallet", say: "You rejected the request." },
        ledger: noteUnaccounted(emptyLedger(BIDDER), TX),
      }),
    );
    expect(retryRefused.says.map((x) => x.say)).toEqual([
      EARLIER_ATTEMPT_SAY,
      "You rejected the request.",
      READY_SAY,
    ]);
    expect(retryRefused.says.map((x) => x.say)).not.toContain(NOTHING_REVEALED_SAY);
  });

  /** ROUND 2'S DEFECT. The button latched off while the chain still reported the bid sealed. */
  it("offers the reveal again after a failed attempt, because the chain still says sealed", () => {
    for (const attempt of [
      { phase: "refused", by: "wallet", say: "You rejected the request." },
      { phase: "unaccounted", tx: TX },
      { phase: "reverted", tx: TX },
    ] as RevealAttempt[]) {
      const panel = revealPanel(base({ attempt, ledger: attempt.phase === "refused" ? null : noteUnaccounted(emptyLedger(BIDDER), TX) }));
      expect([attempt.phase, panel.offers.includes("send-the-reveal")]).toEqual([
        attempt.phase,
        true,
      ]);
      expect([attempt.phase, panel.offers.includes("read-the-chain-again")]).toEqual([
        attempt.phase,
        true,
      ]);
    }
    // And not when the chain says it is done, which is the only authority that closes it.
    expect(
      revealPanel(
        base({ target: revealTarget({ ok: true, commitHash: COMMITTED, revealed: true }) }),
      ).offers,
    ).toEqual(["read-the-chain-again"]);
  });

  /** ROUND 3'S FIRST DEFECT. "An earlier attempt is unaccounted for" over a known fate. */
  it("does not call a reverted transaction's fate unknown", () => {
    const panel = revealPanel(base({ attempt: { phase: "reverted", tx: TX } }));
    const said = panel.says.map((x) => x.say);
    expect(said).toEqual([REVEAL_REVERTED_SAY, REVERT_NOT_A_FILE_PROBLEM_SAY, READY_SAY]);
    expect(said).not.toContain(EARLIER_ATTEMPT_SAY);
    // The sentence itself no longer blames the secret, which it cannot be: a candidate only reaches
    // the transaction by opening the chain's own commitment.
    expect(REVEAL_REVERTED_SAY).toBe(
      "The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent. The secret was not the problem: the figures sent recomputed to exactly the commitment this tender holds, which is the only reason they were offered at all. What the registry refuses over now is the account that sent it, the reveal window having closed, or this bid having already been revealed — by an earlier attempt from this page, most likely. Only what the registry holds now says which.",
    );
    // And it does not ask for a file it could not use, but says why rather than going quiet.
    expect(panel.offers).not.toContain("upload-a-file");
    expect(said).toContain(REVERT_NOT_A_FILE_PROBLEM_SAY);
    expect(REVERT_NOT_A_FILE_PROBLEM_SAY).toBe(
      "Another reveal file will not help while this one still opens the commitment, so none is asked for: the secret that was sent already matched this tender's commitment, and every other file either matches that same commitment or is refused by the same check. Read the chain again instead: what the registry holds now is the only thing that says which of the three reasons it refused over.",
    );
  });

  /** ROUND 3'S SECOND DEFECT. Dropping the file threw away the connected wallet's own record. */
  it("keeps the connected wallet's own record when an uploaded file is removed", () => {
    const own = sealed();
    // `dropFile` clears the file and nothing else; the subject then falls back to the connected
    // wallet, which is the record this function was keyed on all along.
    expect(revealSubject({ ownRecord: own, file: null }, BIDDER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
    // And a file naming another address never displaces it in the first place.
    expect(revealSubject({ ownRecord: own, file: sealed({ bidder: ANOTHER }) }, BIDDER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
    // With no record of its own, a file names the subject — and removing it goes straight back to
    // the connected wallet, because nothing else was ever consulted.
    expect(revealSubject({ ownRecord: null, file: sealed({ bidder: ANOTHER }) }, BIDDER)).toEqual({
      subject: ANOTHER,
      from: "file",
    });
    expect(revealSubject({ ownRecord: null, file: null }, BIDDER)).toEqual({
      subject: BIDDER,
      from: "connected",
    });
    expect(DROP_FILE_SAY).toBe(
      "Removing the file puts this panel back to the bid your own browser and your connected wallet point at. It sends nothing, keeps this browser's own record of your bid, and deletes nothing from your disk.",
    );
  });
});

/** What a fresh chain answer settles, which is the whole job of "read the chain again". */
describe("what asking the chain again settles", () => {
  const TX = `0x${"ef".repeat(32)}` as const;
  const unconfirmed: RevealAttempt = { phase: "unconfirmed", tx: TX };

  it("turns an unread receipt into a confirmed reveal when the chain says revealed", () => {
    expect(settleAttempt(unconfirmed, { ok: true, commitHash: COMMITTED, revealed: true })).toEqual({
      phase: "confirmed",
      tx: TX,
    });
  });

  it("turns it into an outstanding hash when the chain still says sealed", () => {
    expect(settleAttempt(unconfirmed, { ok: true, commitHash: COMMITTED, revealed: false })).toEqual(
      { phase: "unaccounted", tx: TX },
    );
  });

  it("settles nothing when the chain would not answer, rather than guessing either way", () => {
    expect(settleAttempt(unconfirmed, { ok: false })).toEqual(unconfirmed);
    expect(settleAttempt(unconfirmed, null)).toEqual(unconfirmed);
  });

  it("leaves every other phase alone, because there is nothing outstanding to settle", () => {
    for (const attempt of [
      { phase: "none" },
      { phase: "refused", by: "wallet", say: "no" },
      { phase: "reverted", tx: TX },
      { phase: "confirmed", tx: TX },
    ] as RevealAttempt[]) {
      expect(settleAttempt(attempt, { ok: true, commitHash: COMMITTED, revealed: true })).toEqual(
        attempt,
      );
    }
  });

  it("names the one reason an offered control is not clickable, and nothing else", () => {
    expect(walletBusy({ phase: "signing" })).toBe(true);
    expect(walletBusy({ phase: "sending" })).toBe(true);
    for (const attempt of [
      { phase: "none" },
      { phase: "refused", by: "wallet", say: "no" },
      { phase: "unconfirmed", tx: TX },
      { phase: "unaccounted", tx: TX },
      { phase: "reverted", tx: TX },
      { phase: "confirmed", tx: TX },
    ] as RevealAttempt[]) {
      expect([attempt.phase, walletBusy(attempt)]).toEqual([attempt.phase, false]);
    }
  });
});

/**
 * THE SURFACE RENDERS THE ANSWER. What is left for source text is only what source text can carry:
 * that the component asks, what it asks with, and that it renders every sentence it is given rather
 * than choosing among them. The sentences and the controls themselves are properties of
 * `revealPanel` now, proved above, which is why this section is a third of its former size.
 */
describe("the reveal surface renders the enumeration rather than restating it", () => {
  it("strips comments, so the checks below count code and not prose", () => {
    expect(read(REVEAL)).toContain("revealBid");
    expect(code(REVEAL)).toContain("revealPanel(");
    expect(code(PAGE)).toContain("revealOffered(");
  });

  it("decides nothing itself: every layer's answer is asked for and none is restated", () => {
    const src = code(REVEAL);
    for (const asked of [
      "revealTarget(",
      "revealPlan(",
      "mayRevealFrom(",
      "mayRederive(",
      "revealSubject(",
      "recordForSubject(",
      "rederive(",
      "revealFigures(",
      "revealPanel(",
      "settleAttempt(",
      "walletBusy(",
      "readRevealFile(",
    ]) {
      expect([asked, src.includes(asked)]).toEqual([asked, true]);
    }
    // The file goes through the parser and nowhere else.
    expect(src).not.toContain("JSON.parse");
    // NOT ONE SENTENCE IS WRITTEN HERE. Every one belongs to the decision layer, so a state with
    // the wrong words is a failing test above rather than a reading of this file.
    for (const fragment of [
      "could not be read from the chain just now",
      "has already been revealed",
      "does not open the commitment",
      "is not the address this bid was committed from",
      "Nothing was revealed",
      "was mined and reverted",
      "does not know what became of it",
      "never established what became of it",
    ]) {
      expect([fragment, src.includes(fragment)]).toEqual([fragment, false]);
    }
  });

  /**
   * AND IT RENDERS ALL OF THEM. A component that picked one of `says` would be choosing again, and
   * the choice would be invisible to everything above.
   */
  it("renders every sentence the enumeration gives it, and chooses none", () => {
    const src = code(REVEAL);
    expect(src).toContain("panel.says.map(");
    expect(src).toContain("{saying.say}");
    // Controls likewise: a control not offered is not drawn, and the component reads `offers`.
    expect(src).toContain("panel.offers.includes(control)");
    for (const control of [
      "connect-a-wallet",
      "switch-the-chain",
      "read-the-chain-again",
      "sign-the-secret-again",
      "upload-a-file",
      "remove-the-file",
      "send-the-reveal",
    ]) {
      expect([control, src.includes(`offers("${control}")`)]).toEqual([control, true]);
    }
    // And the data rows come from `shows`, so a state cannot display a figure it has no business
    // displaying — the confirmed panel used to be a separate hand-written return for that reason.
    expect(src).toContain("panel.shows.includes(datum)");
    for (const datum of ["the-bid", "the-commitment", "the-candidate", "the-transaction"]) {
      expect([datum, src.includes(`shows("${datum}")`)]).toEqual([datum, true]);
    }
  });

  /**
   * THE ORACLE AT THE WIRING. `revealPlan` judges candidates against the hash it is given, so the
   * hash it is given is the whole rule — and that mutation was measured green once.
   */
  it("feeds revealPlan the chain's commitment and never a candidate's own", () => {
    const src = code(REVEAL);
    const call = src.slice(src.indexOf("revealPlan({"), src.indexOf("const use ="));
    expect(call.length).toBeGreaterThan(0);
    expect(call).toContain("commitHash: sealedCommitment,");
    expect(src).toContain(
      "const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;",
    );
    expect(src).not.toMatch(/\brecord\??\.commitHash/);
    expect(src).not.toMatch(/\bfile\??\.commitHash/);
    expect(src).not.toMatch(/\buse\.secret\.commitHash/);
  });

  it("reads getBid about the subject rather than about whichever wallet is connected", () => {
    const src = code(REVEAL);
    const call = src.slice(
      src.indexOf('functionName: "getBid"'),
      src.indexOf("const read: CommitmentRead"),
    );
    expect(call.length).toBeGreaterThan(0);
    expect(call).toContain("args: [BigInt(rfqId), subject]");
    expect(call).not.toContain("address");
  });

  /**
   * AND THE RECORDS ARE KEYED ON ADDRESSES THE WALLET AND THE FILE SUPPLY, NEVER ON THE SUBJECT
   * THEY PRODUCE. That cycle is what let a removed file keep deciding the panel, and what made the
   * patch for it throw the connected wallet's own record away.
   */
  it("loads this browser's record for the connected wallet, not for the subject it derived", () => {
    const src = code(REVEAL);
    const effect = src.slice(src.indexOf("useEffect(() => {"), src.indexOf("const look ="));
    expect(effect).toContain("recordForSubject(loadBid(chainId, rfqId, address), address)");
    expect(effect).not.toContain("rfqId, subject)");
    expect(effect).toContain("setDerived(null)");
    // The dependency list is what reloads it when the file is removed, which is the whole of
    // DROP_FILE_SAY's promise.
    expect(effect).toContain("}, [address, file, chainId, rfqId]);");
    // And `dropFile` clears the file and nothing else.
    const drop = src.slice(src.indexOf("function dropFile()"), src.indexOf("const tx ="));
    expect(drop).toContain("setFile(null)");
    expect(drop).not.toContain("setOwnRecord");
    expect(drop).not.toContain("setNamedRecord");
  });

  /**
   * THE RULE THIS TEST IS ABOUT, because the version of it that stood here asserted a mechanism
   * and ratified a mistake made in the same commit.
   *
   * The rule is two statements. What reaches the panel is the facts for THIS bid and the activity
   * started FOR this bid — carried by `bidLedger` and `attempt`, and by nothing else. And the thing
   * each is keyed to is a subject: the subject the facts are about, and the subject the activity was
   * started for. The previous version keyed the activity to the EXISTENCE OF A LEDGER instead, and
   * asserted that line verbatim — so a wallet prompt open before any hash had come back belonged to
   * no bid, `busy` was false through it, and a second reveal could be sent over the first.
   */
  it("keys the transaction facts and the activity to the bid being opened", () => {
    const src = code(REVEAL);
    // The behavioural tests prove `ledgerFor` and `attemptForSubject` key correctly; only the text
    // can say the component asks them. Review's mutation of this wiring was measured green.
    expect(src).toContain("const bidLedger = ledgerFor(ledgers, subject);");
    expect(src).toContain("const attempt = attemptForSubject(held, subject);");
    // The activity is recorded against a subject when it is SET, which is what makes the keying a
    // statement about the activity rather than about some other state that happens to exist. One
    // writer, so no call site can set an activity that belongs to nobody.
    // AND IT GOES IN BESIDE THE OTHER BIDS' ACTIVITIES, through the store's own write and a
    // FUNCTIONAL update: the thing an activity is written over is the store as it is when the
    // write runs, and not the store the render that started it captured. A stale capture is how
    // the ledger half of this same defect reduced what was known about a bid.
    expect(src).toContain("setHeld((all) => storeAttempt(all, heldFor(subject, next)));");
    expect(src.split("setHeld(").length - 1).toBe(1);
    // And facts are stored through the one writer that stores them beside the other bids'.
    expect(src).toContain("const noteLedger = (ledger: RevealLedger) => setLedgers((all) => storeLedger(all, ledger));");
    expect(src.split("setLedgers(").length - 1).toBe(1);
    // Nothing below reads the unkeyed state directly: the raw store and the raw activity exist only
    // to be keyed, so a use of either is a fact about one bid shown on another bid's panel.
    const keyed = "const attempt = attemptForSubject(held, subject);";
    const after = src.slice(src.indexOf(keyed) + keyed.length);
    expect(after).not.toMatch(/\bheld\b/);
    expect(after).not.toMatch(/\bledgers\b/);
    expect(after).toContain("ledger: bidLedger,");
    expect(after).toContain("attempt,");

    // THE BEHAVIOURAL HALF, in this test and not only elsewhere, because a `toContain` on an
    // expression is a ratchet without it: these are the two functions the lines above name, and
    // this is what they answer.
    const HASH = `0x${"ef".repeat(32)}` as const;
    const stored = storeLedger(NO_LEDGERS, noteReverted(emptyLedger(BIDDER), HASH));
    expect(anyGasSpent(ledgerFor(stored, BIDDER))).toBe(true);
    expect(anyGasSpent(ledgerFor(stored, ANOTHER))).toBe(false);
    // Storing the other bid's facts leaves the first bid's alone, which one slot could not do.
    const both = storeLedger(stored, noteSent(emptyLedger(ANOTHER), HASH));
    expect(anyGasSpent(ledgerFor(both, BIDDER))).toBe(true);
    expect(latestHash(ledgerFor(both, BIDDER))).toBe(HASH);
    // And the activity: kept for its own bid before any hash exists, dropped for another's.
    const prompt = storeAttempt(NO_ATTEMPTS, heldFor(BIDDER, { phase: "sending" }));
    expect(attemptForSubject(prompt, BIDDER)).toEqual({ phase: "sending" });
    expect(walletBusy(attemptForSubject(prompt, BIDDER))).toBe(true);
    expect(attemptForSubject(prompt, ANOTHER)).toEqual({ phase: "none" });
    // And starting an activity for the other bid leaves the first bid's wallet prompt open, which
    // one slot could not do either: `busy` false there was a second reveal for one bid.
    const second = storeAttempt(prompt, heldFor(ANOTHER, { phase: "none" }));
    expect(walletBusy(attemptForSubject(second, BIDDER))).toBe(true);
  });

  it("re-asserts the sender, and re-asks the chain, inside the call that sends the reveal", () => {
    const src = code(REVEAL);
    const body = revealBody(src);
    expect(body).toContain("mayRevealFrom(");
    expect(body.indexOf("mayRevealFrom(")).toBeLessThan(body.indexOf("writeContractAsync("));
    // THE GATE'S CLAIM IS A CLAIM ABOUT THE CHAIN, and the answer it was reached with may be
    // minutes old — so the chain is asked again before the transaction, not only before the button.
    expect(body).toContain("revealTarget((await look()) ?? { ok: false })");
    expect(body.indexOf("await look()")).toBeLessThan(body.indexOf("writeContractAsync("));
  });

  /**
   * G1 AGAIN. `writeContractAsync` with no `account` submits from the connector's ACTIVE account at
   * submit time, and `revealBid` hashes `msg.sender`. Counted and not sought.
   */
  it("pins the reveal to the address the commitment names, not to whichever is active", () => {
    const src = code(REVEAL);
    const calls = src.split("writeContractAsync({").slice(1);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const unpinned = calls
      .map((c) => c.slice(0, c.indexOf("});")))
      .filter((c) => !/account: \w+\.bidder/.test(c))
      .map((c) => /functionName: "([^"]+)"/.exec(c)?.[1] ?? "a write with no functionName");
    expect(unpinned).toEqual([]);
    expect(src).not.toContain("account: address");
  });

  /**
   * THE WRITE AND THE WAIT IN SEPARATE CATCHES, which is what makes `refused` mean "no transaction
   * of this attempt exists" — the fact `attemptSayings` decides the round-1 sentence from. One
   * catch over both is what made a dropped receipt indistinguishable from a wallet that refused.
   */
  it("tells a wallet that refused apart from a receipt it could not read", () => {
    const src = code(REVEAL);
    const body = revealBody(src);
    // `refused` is set from the write's own catch, before any receipt is waited for.
    // THE CHAIN'S ANSWER REACHES THE PANEL THROUGH `target` AND ONLY THROUGH IT. A failed
    // pre-flight read was recorded as a wallet refusal carrying the chain's own sentence, which
    // printed it twice. `onlyOnce` now makes the duplicate impossible, so what is left to assert is
    // the attribution: these are the wallet's words, and `fresh.say` is not the wallet's.
    expect(body).toContain("const fresh = revealTarget(");
    expect(body).not.toContain("say: fresh.say");
    expect(body).toMatch(/if \(!fresh\.reveal\) \{[\s\S]{0,400}setAttempt\(\{ phase: "none" \}\)/);
    const walletRefused = 'setAttempt({ phase: "refused", by: "wallet", say: describeTxError(e) })';
    expect(body.indexOf(walletRefused)).toBeGreaterThan(body.indexOf("writeContractAsync({"));
    expect(body.indexOf(walletRefused)).toBeLessThan(body.indexOf("waitForTransactionReceipt("));
    // THE G7 GUARANTEE: the hash is held the moment the wallet returns it, BEFORE the receipt is
    // waited for. Round 1 established it, round 3's rewrite dropped it with its comment and its
    // mutation, and during the wait no hash was on screen. It is the ledger's first write now.
    expect(body).toContain("noteSent(");
    expect(body.indexOf("noteSent(")).toBeGreaterThan(body.indexOf("writeContractAsync({"));
    expect(body.indexOf("noteSent(")).toBeLessThan(body.indexOf("waitForTransactionReceipt("));
    // And each outcome records its own durable fact, after the wait, as facts separate from the
    // activity that produced them.
    expect(body).toContain('setAttempt({ phase: "unconfirmed", tx: txHash })');
    expect(body).toContain("noteUnaccounted(sentLedger, txHash)");
    expect(body).toContain("noteConfirmed(sentLedger, txHash)");
    expect(body).toContain("noteReverted(sentLedger, txHash)");
    for (const note of ["noteUnaccounted(", "noteConfirmed(", "noteReverted("]) {
      expect([note, body.indexOf(note) > body.indexOf("waitForTransactionReceipt(")]).toEqual([
        note,
        true,
      ]);
    }
  });

  /**
   * THE THREE DECISIONS THAT HAD NO EVIDENCE. `recheck()` is the ONLY thing that settles an
   * unaccounted hash; `dropFile`'s reset is the only thing closing the shortest on-screen path to
   * the sentence/control defect; and nothing asserted that any control is disabled while a wallet
   * prompt is open, because `!busy` used to sit inside the mutated gate and the rewrite moved it
   * out of one.
   */
  it("wires the chain re-read to the transition that settles an unaccounted hash", () => {
    const src = code(REVEAL);
    const body = src.slice(src.indexOf("async function recheck()"), src.indexOf("async function reveal()"));
    expect(body.length).toBeGreaterThan(0);
    expect(body).toContain("settleAttempt(attempt, await look())");
    expect(body).toContain("setAttempt(settled)");
    // AND IT IS RECORDED, not only displayed: a re-read that finds the bid landed is the strongest
    // fact this page can hold, and it used to be written to the activity alone — the half that is
    // explicitly not durable, so the next change of activity dropped it.
    expect(body).toContain("noteLedger(noteSettled(bidLedger, settled))");
    // And the control the panel offers is the one wired to it.
    expect(src).toContain("void recheck()");
  });

  it("clears the activity when an uploaded file is removed, so its words go with it", () => {
    const src = code(REVEAL);
    const drop = src.slice(src.indexOf("function dropFile()"), src.indexOf("const tx ="));
    expect(drop).toContain("setFile(null)");
    expect(drop).toContain('setAttempt({ phase: "none" })');
    // The ledger is NOT cleared: a transaction that was sent for this bid was still sent, whatever
    // the panel is about now, and `ledgerFor` is what keys it to a subject.
    expect(drop).not.toContain("noteLedger");
    expect(drop).not.toContain("setLedgers");
  });

  it("disables every control it offers while a wallet prompt is open", () => {
    const src = code(REVEAL);
    expect(src).toContain("const busy = walletBusy(attempt)");
    // Counted, not sought, so a control added later inherits the rule — the same shape as the
    // pinned-account check, for the same reason.
    const controls = [...src.matchAll(/<(button|input)\b([\s\S]*?)>/g)].map((m) => ({
      tag: m[1],
      attrs: m[2] ?? "",
    }));
    expect(controls.length).toBeGreaterThanOrEqual(7);
    const undisabled = controls
      .filter((c) => !c.attrs.includes("disabled={busy}"))
      .map((c) => `${c.tag}: ${c.attrs.replace(/\s+/g, " ").slice(0, 60)}`);
    expect(undisabled).toEqual([]);
  });

  it("treats a chain read that failed as an answer of its own, not as an empty commitment", () => {
    const src = code(REVEAL);
    expect(src).toContain("setChainBid({ ok: false })");
    expect(src).toContain("revealTarget(");
  });

  /** The page renders what was decided, as its own header comment requires of it. */
  it("renders the reveal from the page's verdict and writes no refusal of its own", () => {
    const src = code(PAGE);
    expect(src).toContain("<RevealBid");
    const block = src.slice(src.indexOf("if (!verdict.can)"));
    expect(block.indexOf("revealOffered(")).toBeGreaterThan(-1);
    expect(block.indexOf("revealOffered(")).toBeLessThan(block.indexOf("{verdict.say}"));
    for (const sentence of [
      "already been revealed",
      "no sealed bid from this address",
      "could not be read from the chain just now",
    ]) {
      expect([sentence, src.includes(sentence)]).toEqual([sentence, false]);
    }
  });
});

/**
 * EVERY SENTENCE THIS SURFACE CAN SHOW, WRITTEN OUT.
 *
 * This is the project's oldest standing rule — a refusal is asserted as the literal, because an
 * imported constant only ever proves that the module agrees with itself — and the state-space
 * rewrite traded it for identity comparison without saying so. Review found eleven of twenty-six
 * sentences with no literal anywhere, five of which HAD one before the rewrite and two of those
 * reworded in the same diff. The consequence it named: `REVEAL_UNCONFIRMED_SAY` could be reworded
 * back to "Do not send it again" — the sentence round 2 removed as actively harmful — with all 132
 * mutations green.
 *
 * Identity is right for the invariants above: they ask whether THIS sentence appeared in THIS
 * state, and spelling is not that question. It is not a substitute for the literal, and the two
 * answer different things. Every constant is here, and the harness has one reword mutation each.
 */
describe("every sentence this surface can show", () => {
  it("writes out every sentence this surface can show", () => {
    const sentences: ReadonlyArray<readonly [string, string]> = [
    [REVEAL_UNREADABLE_SAY, "The commitment this tender holds for your bid could not be read from the chain just now, so no reveal is offered. The commitment is the only thing that can tell you whether a secret is the right one, and a reveal sent without it would be a transaction nobody could check. Try again in a moment."],
    [NO_COMMITMENT_SAY, "This tender holds no sealed bid from this address, so there is nothing here to reveal. A commitment belongs to the address that sent it, so a bid sealed from another wallet can only be opened from that wallet, and which account is connected here is something your own wallet decides."],
    [ALREADY_REVEALED_SAY, "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal."],
    [RECORD_REJECTED_SAY, "This browser's own record of the bid does not open the commitment the chain holds: its recomputed commitment is a different hash. The record is not used, because a reveal computed from it would revert and could not be sent again."],
    [DERIVED_REJECTED_SAY, "The secret re-derived from that signature does not open the commitment the chain holds. Signing the same message is only repeatable while the wallet signs the same way, which is not something the standard guarantees, so the signature is not used."],
    [FILE_REJECTED_SAY, "That reveal file does not open the commitment the chain holds for this bid: recomputing the commitment from the file's own figures gives a different hash. It is refused rather than sent, because a reveal against the wrong commitment reverts, costs the gas and leaves the deposit forfeit. A file that opens this bid is this tender's file for this bidding address, unedited."],
    [DERIVER_NOT_CONNECTED_SAY, "The secret for this bid was derived from the signature of the address shown above, and only that address can produce it again. The wallet connected now would sign the same message into a different secret, which would not open the commitment, so no signature is offered. Two recoveries are left: that address signing from its own wallet, or the file — upload the reveal file this application made you download when the bid was sealed."],
    [CONNECT_TO_REVEAL_SAY, "This page holds no verdict on whether the account connected now may send this reveal, so it is not offered. The registry recomputes the commitment over the account that sends the reveal, so it can only come from the address that sealed the bid, and which wallet is connected is something your wallet decides rather than this panel."],
    [NOT_THE_BIDDER_SAY, "The wallet connected now is not the address this bid was committed from, so the reveal is not offered. The registry recomputes the commitment over whichever account sends it, so a reveal sent from here would revert with a commitment mismatch, cost the gas and leave the bid unrevealed. The reveal has to be sent from the bidding address shown above, and which account is active is something your own wallet decides — for a bid placed by a company Safe, that is the Safe itself and not an owner's own wallet."],
    [FILE_NAMES_SUBJECT_SAY, "The bid being read is the one named inside the reveal file you uploaded, and not the wallet connected now — this browser holds no record of a bid from that wallet. If the file is not this company's bid for this tender, remove it: everything on this panel is about the address the file names."],
    [DROP_FILE_SAY, "Removing the file puts this panel back to the bid your own browser and your connected wallet point at. It sends nothing, keeps this browser's own record of your bid, and deletes nothing from your disk."],
    [NO_FILE_CHOSEN_SAY, "No file was read, so nothing was checked. The reveal file this application downloaded when the bid was sealed is the one that would have been."],
    [FILE_NOT_JSON_SAY, "That file is not the reveal file: its contents are not JSON at all. The reveal file is the one this application downloaded when the bid was sealed, named sealedrfq-bid-<tender>-<address>.json."],
    [CONNECT_TO_LOOK_SAY, "Connect a wallet to open a sealed bid. Which bid there is to open, and which account may open it, are both facts about an address rather than about your sign-in."],
    [READING_COMMITMENT_SAY, "Reading the commitment this tender holds for your bid, which is what every candidate secret is checked against."],
    [WRONG_CHAIN_SAY, "Your wallet is on a different network from the tender. Switch it before revealing: a reveal sent on another network reaches no registry at all, and this one's reveal window keeps running."],
    [SIGN_AGAIN_SAY, "The secret for this bid was derived from a wallet signature, so it can be produced again by signing the same message from the address named above. The signature is checked against the commitment before anything is offered."],
    [REVEAL_SENT_SAY, "Revealed. The registry now holds your price and your delivery time, and they are compared against the other revealed bids at award. Keep the reveal file until the tender is awarded and your deposit is settled."],
    [REVEAL_UNCONFIRMED_SAY, "Your wallet submitted the reveal and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it: if it landed, this bid is already revealed and nothing further is needed, and if it did not, the bid is still sealed and can still be revealed. The hash is above."],
    [EARLIER_ATTEMPT_SAY, "A reveal was submitted from this page earlier and this page never established what became of it; its hash is above. If it landed, this bid is already revealed and nothing further is needed. If it did not, the bid is still sealed: a second reveal that arrives after a first one reverts and costs only its gas, which is cheaper than a reveal window that closes."],
    [REVEAL_SURFACE_SAY, "A sealed bid is opened by re-supplying the exact secret it was sealed with. Every candidate secret is checked by recomputing the commitment and comparing it against the one this tender holds on chain, so nothing is sent on the strength of where it came from."],
    [READY_SAY, "The secret below opens the commitment this tender holds, and the wallet connected is the address the commitment names, so the reveal is offered. Check the price and the delivery time against what you sealed before you send it: the reveal opens the bid at those figures and they cannot be changed afterwards."],
    [ASK_FOR_THE_FILE_SAY, "Nothing this browser holds opens the commitment this tender holds, so the reveal file is what is needed: upload the JSON file this application made you download when you sealed the bid. It is read in this browser, its commitment is recomputed here, and it never leaves the page."],
    [NOTHING_REVEALED_SAY, "Nothing was revealed: no reveal transaction has been submitted from this page for this bid, so the bid is exactly as it was and nothing has been spent on it."],
    [GAS_ALREADY_SPENT_SAY, "Gas has already been spent on this bid: a reveal transaction sent from this page was mined, so that cost is gone whether or not it opened the bid. Its hash is above, and it stays a fact about this bid however this panel changes afterwards."],
    [REVEAL_REVERTED_SAY, "The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent. The secret was not the problem: the figures sent recomputed to exactly the commitment this tender holds, which is the only reason they were offered at all. What the registry refuses over now is the account that sent it, the reveal window having closed, or this bid having already been revealed — by an earlier attempt from this page, most likely. Only what the registry holds now says which."],
    [REVERT_NOT_A_FILE_PROBLEM_SAY, "Another reveal file will not help while this one still opens the commitment, so none is asked for: the secret that was sent already matched this tender's commitment, and every other file either matches that same commitment or is refused by the same check. Read the chain again instead: what the registry holds now is the only thing that says which of the three reasons it refused over."],
    ];
    for (const [actual, written] of sentences) {
      expect(actual).toBe(written);
    }
    // And the list is the whole list: a sentence added to the module without a literal here is a
    // sentence nothing holds, which is how five of them lost theirs.
    const declared = readFileSync(join(process.cwd(), "lib/v2/bidReveal.ts"), "utf8");
    const exported = [...declared.matchAll(sentenceRoster())].map((m) => m[1]);
    expect(exported.length).toBe(sentences.length);
  });
});

/**
 * ============================================================================================
 * THE TRANSITIONS — and why they are a ledger rather than a table
 * ============================================================================================
 *
 * `revealPanel` is exhaustive over states and blind to how a state was reached, which is where the
 * remaining false sentences lived. The mechanism each time was that the current activity was
 * replaced WHOLESALE and a fact established by the activity it replaced went with it: "nothing was
 * spent" printed over a revert's gas, and the hash the wallet had returned left the screen while
 * its receipt was being waited for.
 *
 * I did not build a transition table. A table of (state, event) → state would not have caught
 * either, because neither transition went anywhere unexpected — both FORGOT. What the sentences
 * read are four durable facts, and the property that makes them safe is MONOTONICITY: nothing that
 * became true may stop being true. That is one assertion over every write, and it does not grow as
 * the square of the phases.
 */
describe("the facts a change of state may not drop", () => {
  const TX = `0x${"ef".repeat(32)}` as const;
  const TX2 = `0x${"ab".repeat(32)}` as const;
  /** Addresses are compared case-insensitively here for the reason the module compares them so. */
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const LEDGERS: ReadonlyArray<RevealLedger> = [
    emptyLedger(BIDDER),
    noteSent(emptyLedger(BIDDER), TX),
    noteUnaccounted(emptyLedger(BIDDER), TX),
    noteReverted(emptyLedger(BIDDER), TX),
    noteConfirmed(emptyLedger(BIDDER), TX),
    noteReverted(noteUnaccounted(emptyLedger(BIDDER), TX), TX2),
  ];
  const WRITES: ReadonlyArray<[string, (l: RevealLedger, tx: `0x${string}`) => RevealLedger]> = [
    ["noteSent", noteSent],
    ["noteUnaccounted", noteUnaccounted],
    ["noteReverted", noteReverted],
    ["noteConfirmed", noteConfirmed],
  ];

  /**
   * THE WHOLE PROPERTY, IN ONE TEST. Every write, against every ledger, with a new hash and with
   * one already there: nothing that was true stops being true, and a hash never leaves `sent`.
   */
  it("never drops a fact: every write appends and none removes", () => {
    for (const [name, write] of WRITES) {
      for (const before of LEDGERS) {
        for (const tx of [TX, TX2] as const) {
          const after = write(before, tx);
          const where = `${name} over ${JSON.stringify(before)} with ${tx.slice(0, 6)}`;
          // Every hash that was sent is still sent, and the new one is too.
          for (const h of before.sent) {
            expect([where, h, after.sent.includes(h)]).toEqual([where, h, true]);
          }
          expect([where, after.sent.includes(tx)]).toEqual([where, true]);
          // Every revert is still a revert: gas that was spent stays spent.
          for (const h of before.reverted) {
            expect([where, h, after.reverted.includes(h)]).toEqual([where, h, true]);
          }
          // AND THE WRITE RECORDS ITS OWN FACT. Monotonicity alone passes a write that preserves
          // everything and adds nothing, which is a `noteReverted` that forgets the revert.
          if (name === "noteReverted") {
            expect([where, after.reverted.includes(tx)]).toEqual([where, true]);
          }
          if (name === "noteUnaccounted") {
            expect([where, after.unaccounted.includes(tx)]).toEqual([where, true]);
          }
          if (name === "noteConfirmed") {
            expect([where, after.confirmed]).toEqual([where, before.confirmed ?? tx]);
          }
          // A landed reveal is never unlanded.
          if (before.confirmed !== null) {
            expect([where, after.confirmed]).toEqual([where, before.confirmed]);
          }
          // The subject never changes under a write: facts are about one bid.
          expect([where, after.subject]).toEqual([where, before.subject]);
          // And the derived answers only ever go from false to true.
          for (const [label, fn] of [
            ["anySent", anySent],
            ["anyGasSpent", anyGasSpent],
          ] as const) {
            if (fn(before)) expect([where, label, fn(after)]).toEqual([where, label, true]);
          }
        }
      }
    }
  });

  /**
   * THE ONE EXCEPTION, AND IT IS NOT A DROP. A landed reveal answers "what became of it" for every
   * outstanding hash, so `noteConfirmed` settles them — the hashes stay in `sent`, because they
   * were sent. Nothing else clears `unaccounted`, which is what makes the warning survive the
   * refusal that used to erase it.
   */
  it("settles outstanding hashes only when one has landed, and keeps them in the record", () => {
    const outstanding = noteUnaccounted(emptyLedger(BIDDER), TX);
    expect(anyUnaccounted(outstanding)).toBe(true);
    const landed = noteConfirmed(outstanding, TX2);
    expect(anyUnaccounted(landed)).toBe(false);
    expect(landed.sent).toContain(TX);
    expect(landed.sent).toContain(TX2);
    // Every other write leaves it outstanding.
    for (const write of [noteSent, noteReverted]) {
      expect([write.name, anyUnaccounted(write(outstanding, TX2))]).toEqual([write.name, true]);
    }
  });

  /** A hash is recorded once, however many times the same outcome is noted. */
  it("records a hash once, so a retried note does not double it", () => {
    const once = noteSent(emptyLedger(BIDDER), TX);
    expect(noteSent(once, TX).sent).toEqual([TX]);
    expect(noteSent(once, TX.toUpperCase() as `0x${string}`).sent).toEqual([TX]);
  });

  /**
   * THE DEFECT, EXACTLY. A revert, then declining the retry in the wallet. The old version read a
   * nullable hash that a revert never set, so `refused` printed "nothing was revealed and nothing
   * was spent" over spent gas and dropped the reverted hash from the panel.
   */
  it("does not say nothing was spent after a revert", () => {
    const afterRevert = noteReverted(emptyLedger(BIDDER), TX);
    expect(anyGasSpent(afterRevert)).toBe(true);
    const said = attemptSayings({ phase: "refused", by: "wallet", say: "You rejected the request." }, afterRevert)
      .map((x) => x.say);
    expect(said).not.toContain(NOTHING_REVEALED_SAY);
    // AND IT SAYS WHAT WAS SPENT, which the false sentence's removal left unsaid. `reverted` was
    // the one durable fact nothing on the surface read: the suppression worked through `anySent`,
    // a superset, so a bidder who reverted and then did anything else lost the only notice that
    // gas had gone — `REVEAL_REVERTED_SAY` belongs to the activity and the activity had moved on.
    expect(said).toEqual([GAS_ALREADY_SPENT_SAY, "You rejected the request."]);
    // And the hash is still on the panel, because the hash still exists.
    expect(latestHash(afterRevert)).toBe(TX);
    const panel = revealPanel({
      connected: BIDDER,
      wrongChain: false,
      target: revealTarget({ ok: true, commitHash: COMMITTED, revealed: false }),
      plan: { use: { source: "record", secret: sealed() }, rejected: [], next: null },
      sender: { may: true, bidder: BIDDER },
      deriver: { may: false, because: "no-signature-recovery" },
      attempt: { phase: "refused", by: "wallet", say: "You rejected the request." },
      ledger: afterRevert,
      fileLoaded: false,
      subjectFrom: "record",
    });
    expect(panel.shows).toContain("the-transaction");
    expect(panel.says.map((x) => x.say)).not.toContain(NOTHING_REVEALED_SAY);
  });

  /** And where no transaction exists at all, it is still said — the sentence is not merely gone. */
  it("still says nothing was revealed where no transaction exists", () => {
    const said = attemptSayings(
      { phase: "refused", by: "wallet", say: "You rejected the request." },
      emptyLedger(BIDDER),
    ).map((x) => x.say);
    expect(said).toEqual([NOTHING_REVEALED_SAY, "You rejected the request."]);
    expect(attemptSayings({ phase: "refused", by: "wallet", say: "no" }, null).map((x) => x.say)).toContain(
      NOTHING_REVEALED_SAY,
    );
  });

  /**
   * AND THE FACTS ARE ABOUT ONE BID. A pending reveal of a Safe's commitment is not a fact about an
   * owner's, and carrying it across a change of subject is the same class of mistake in the other
   * direction.
   */
  it("does not carry one bid's transaction facts onto another's panel", () => {
    const held = storeLedger(NO_LEDGERS, noteReverted(emptyLedger(BIDDER), TX));
    expect(ledgerFor(held, BIDDER)).toEqual(noteReverted(emptyLedger(BIDDER), TX));
    expect(ledgerFor(held, BIDDER.toUpperCase() as `0x${string}`)).toEqual(
      noteReverted(emptyLedger(BIDDER), TX),
    );
    expect(ledgerFor(held, ANOTHER)).toEqual(emptyLedger(ANOTHER));
    expect(ledgerFor(held, null)).toBe(null);
  });

  /**
   * AND THE ACTIVITY IS KEYED TO THE BID IT WAS STARTED FOR, WHICH IS THE RULE AND NOT THE
   * MECHANISM.
   *
   * The previous version took the LEDGER as the evidence of which bid an activity belonged to, and
   * read "no ledger yet" as "another bid" — so an activity started before any hash came back was
   * discarded. Review measured the consequences: `walletBusy` false while the first wallet prompt
   * was open, so a second reveal could be sent over the first; a wallet that refused the first
   * reveal saying nothing at all; `NOTHING_REVEALED_SAY` unprintable by the component in any state.
   * The test that was here asserted that defect (`attemptForSubject({phase:"sending"}, null,
   * BIDDER)` is `{phase:"none"}`), which is why correcting the code was a failing test.
   *
   * So the rule is stated on its own terms: an activity survives exactly while the panel is about
   * the bid it was started for, and whether a transaction has been sent for that bid is a different
   * question that this one does not ask.
   */
  it("keeps an activity for the bid it was started for, whether or not a hash has come back", () => {
    // THE DEFECT, DIRECTLY: no transaction has been sent for this bid, and the open prompt is still
    // an open prompt. Every phase, because the wipe applied to all of them.
    const PHASES: ReadonlyArray<RevealAttempt> = [
      { phase: "signing" },
      { phase: "sending" },
      { phase: "refused", by: "wallet", say: "You rejected the request." },
      { phase: "refused", by: "file", say: FILE_NOT_JSON_SAY },
    ];
    for (const phase of PHASES) {
      const fresh = storeAttempt(NO_ATTEMPTS, heldFor(BIDDER, phase));
      expect([phase.phase, attemptForSubject(fresh, BIDDER)]).toEqual([phase.phase, phase]);
      // And `busy` is the value that was inert: a prompt open on a fresh page is a prompt open.
      expect([phase.phase, walletBusy(attemptForSubject(fresh, BIDDER))]).toEqual([
        phase.phase,
        phase.phase === "signing" || phase.phase === "sending",
      ]);
    }
    // It is the SUBJECT that ends an activity, and nothing else.
    const sending = storeAttempt(NO_ATTEMPTS, heldFor(BIDDER, { phase: "sending" }));
    expect(attemptForSubject(sending, BIDDER.toUpperCase() as `0x${string}`)).toEqual({
      phase: "sending",
    });
    expect(attemptForSubject(sending, ANOTHER)).toEqual({ phase: "none" });
    expect(attemptForSubject(sending, null)).toEqual({ phase: "none" });
    // No activity at all is no activity, which is not the same statement as "another bid's".
    expect(attemptForSubject(NO_ATTEMPTS, BIDDER)).toEqual({ phase: "none" });
    // And an activity cannot be held against no bid, so there is nothing to mis-key.
    expect(heldFor(null, { phase: "sending" })).toBe(null);
    expect(heldFor(BIDDER, { phase: "sending" })).toEqual({
      subject: BIDDER,
      attempt: { phase: "sending" },
    });
  });

  /**
   * AND THE FACTS SURVIVE A CHANGE OF SUBJECT, WHICH KEYING ALONE DID NOT GIVE THEM, AND A STALE
   * CAPTURE, WHICH THE STORE ALONE DID NOT GIVE THEM EITHER.
   *
   * Monotonicity over the writes is the right property and it stops at the write: it says nothing
   * about the store the writes go into, and while that store was one slot a send for a second bid
   * REPLACED the first bid's facts. "Keyed to one bid" refused to show another bid's facts and
   * destroyed them in the same move. This is the same property one level out.
   *
   * AND THE VERSION OF THIS PROPERTY THAT STOOD HERE RATIFIED THE DEFECT IT SHOULD HAVE FORBIDDEN,
   * which is this task's fourth instance of evidence pinning a mechanism and blessing a mistake
   * made with it. It asserted `toEqual({ ...shape, subject })` — exact equality on the bid being
   * stored — and skipped that bid in its own loop with `if (same(other, subject)) continue;`, so it
   * quantified over OTHER bids only. Nothing forbade reducing what was known about the same bid,
   * and every write in the component builds its ledger from a value a render captured, so a write
   * that landed after another one dropped a hash: two sends for one bid lost the first, and a chain
   * re-read storing a ledger rendered before a revert left `anyGasSpent` false and printed "nothing
   * has been spent on it" over spent gas. So the exemption is gone and the equality is a "⊇": a
   * store of facts for ANY bid, the one being stored included, cannot reduce what is known.
   */
  it("never reduces what is known about one bid by storing facts for another", () => {
    const SUBJECTS = [BIDDER, ANOTHER, DERIVER] as const;
    const facts = (l: RevealLedger | null) => ({
      sent: l?.sent ?? [],
      unaccounted: l?.unaccounted ?? [],
      reverted: l?.reverted ?? [],
      confirmed: l?.confirmed ?? null,
      anySent: anySent(l),
      anyGasSpent: anyGasSpent(l),
      anyUnaccounted: anyUnaccounted(l),
      latestHash: latestHash(l),
    });
    /**
     * What "⊇" means, fact by fact, with the one exception the writes themselves have: a landing is
     * the answer to "what became of it", so it SETTLES an outstanding hash rather than dropping it
     * (`noteConfirmed`, and the test above that pins it). Everything else that was true stays true.
     */
    const dropped = (
      where: string,
      was: ReturnType<typeof facts>,
      now: ReturnType<typeof facts>,
    ) => {
      const lost: string[] = [];
      const h6 = (h: string) => h.slice(0, 6);
      for (const h of was.sent) {
        if (!now.sent.includes(h)) lost.push(`${where}: sent ${h6(h)} is gone`);
      }
      for (const h of was.reverted) {
        if (!now.reverted.includes(h)) lost.push(`${where}: reverted ${h6(h)} is gone`);
      }
      if (now.confirmed === null) {
        for (const h of was.unaccounted) {
          if (!now.unaccounted.includes(h)) lost.push(`${where}: unaccounted ${h6(h)} is gone`);
        }
        if (was.anyUnaccounted && !now.anyUnaccounted) lost.push(`${where}: anyUnaccounted false`);
      }
      if (was.confirmed !== null && now.confirmed !== was.confirmed) {
        lost.push(`${where}: the landing ${h6(was.confirmed)} changed`);
      }
      if (was.anySent && !now.anySent) lost.push(`${where}: anySent went false`);
      if (was.anyGasSpent && !now.anyGasSpent) lost.push(`${where}: anyGasSpent went false`);
      if (was.latestHash !== null && now.latestHash === null) lost.push(`${where}: no hash left`);
      return lost;
    };
    // Every store of every ledger shape, over every store built from the ledger shapes above.
    const stores: RevealLedgers[] = [NO_LEDGERS];
    for (const subject of SUBJECTS) {
      for (const shape of LEDGERS) {
        stores.push(storeLedger(NO_LEDGERS, { ...shape, subject }));
        stores.push(
          storeLedger(storeLedger(NO_LEDGERS, { ...shape, subject }), {
            ...noteReverted(emptyLedger(ANOTHER), TX2),
          }),
        );
      }
    }
    const lost: string[] = [];
    for (const before of stores) {
      for (const subject of SUBJECTS) {
        for (const shape of LEDGERS) {
          const after = storeLedger(before, { ...shape, subject });
          const where = `store for ${subject} over ${JSON.stringify(before)}`;
          for (const other of SUBJECTS) {
            // NOTHING KNOWN ABOUT ANY BID IS ANY LESS KNOWN AFTERWARDS — including the bid the
            // facts are about, which is the clause that used to be exempted here.
            lost.push(
              ...dropped(
                `${where} :: ${other}`,
                facts(ledgerFor(before, other)),
                facts(ledgerFor(after, other)),
              ),
            );
            // And for another bid nothing is added either: a store is about one bid.
            if (same(other, subject)) continue;
            expect([where, other, facts(ledgerFor(after, other))]).toEqual([
              where,
              other,
              facts(ledgerFor(before, other)),
            ]);
          }
          // And the facts just stored are known about the bid they are about, which is the other
          // half of "⊇": the incoming facts as well as the ones already held.
          lost.push(
            ...dropped(`${where} :: incoming`, facts({ ...shape, subject }), facts(ledgerFor(after, subject))),
          );
          // One entry per bid: a second store for the same bid merges into it rather than
          // accumulating entries, which is what makes `ledgerFor` unambiguous.
          expect([where, after.filter((l) => same(l.subject, subject)).length]).toEqual([where, 1]);
        }
      }
    }
    expect(lost).toEqual([]);
  });

  /**
   * THE TWO SEQUENCES THAT PROPERTY WAS MEASURED ON, composed as the component composes them: a
   * write built on a ledger a render captured, landing after another write for the same bid.
   */
  it("keeps the facts a write built on a stale render capture would have dropped", () => {
    // TWO SENDS FOR ONE BID. Both renders read the same (empty) ledger; both hashes are facts.
    const snap1 = ledgerFor(NO_LEDGERS, BIDDER) as RevealLedger;
    const snap2 = ledgerFor(NO_LEDGERS, BIDDER) as RevealLedger;
    let stored = storeLedger(NO_LEDGERS, noteSent(snap1, TX));
    stored = storeLedger(stored, noteSent(snap2, TX2));
    expect(ledgerFor(stored, BIDDER)?.sent).toEqual([TX, TX2]);

    // AND THE CHAIN RE-READ THAT RESOLVES AFTER A REVERT. `recheck()` stores
    // `noteSettled(bidLedger, settled)`, built from the ledger its render captured — which is the
    // ledger from BEFORE the revert. Replacing with it printed "nothing has been spent on it" over
    // spent gas, which is the sentence this whole task is about.
    const rendered = ledgerFor(NO_LEDGERS, BIDDER) as RevealLedger;
    let after: RevealLedgers = storeLedger(NO_LEDGERS, noteReverted(rendered, TX));
    expect(anyGasSpent(ledgerFor(after, BIDDER))).toBe(true);
    after = storeLedger(after, noteSettled(rendered, { phase: "unaccounted", tx: TX2 }));
    const back = ledgerFor(after, BIDDER);
    expect(anyGasSpent(back)).toBe(true);
    expect(anySent(back)).toBe(true);
    expect(latestHash(back)).not.toBe(null);
    expect(back?.reverted).toEqual([TX]);
    // So the panel says what was spent rather than that nothing was.
    const said = attemptSayings({ phase: "none" }, back).map((x) => x.say);
    expect(said).toContain(GAS_ALREADY_SPENT_SAY);
    expect(said).not.toContain(NOTHING_REVEALED_SAY);
  });

  /**
   * AND THE ACTIVITY IS HELD THE SAME WAY, WHICH IS THE SAME DEFECT ONE OBJECT OVER.
   *
   * The ruling above — keyed to one bid is necessary and not sufficient — was applied to the facts
   * and not to the activity, which stayed a single slot. Measured: an activity started for bid B
   * destroyed a live wallet prompt held for bid A, so `walletBusy` went false for A while its
   * prompt was open, A's panel offered the send with the hint "ready", and A SECOND REVEAL COULD BE
   * SENT for one bid — a reverting transaction and its gas, with no path that returns the deposit.
   * So this is the property above, one object over: storing an activity for one bid cannot end an
   * activity held for another.
   */
  it("never ends an activity held for one bid by starting one for another", () => {
    const SUBJECTS = [BIDDER, ANOTHER, DERIVER] as const;
    const PHASES: ReadonlyArray<RevealAttempt> = [
      { phase: "none" },
      { phase: "signing" },
      { phase: "sending" },
      { phase: "refused", by: "wallet", say: "You rejected the request." },
      { phase: "unconfirmed", tx: TX },
      { phase: "reverted", tx: TX },
      { phase: "confirmed", tx: TX },
    ];
    const stores: HeldAttempts[] = [NO_ATTEMPTS];
    for (const subject of SUBJECTS) {
      for (const phase of PHASES) {
        const one = storeAttempt(NO_ATTEMPTS, heldFor(subject, phase));
        stores.push(one);
        stores.push(storeAttempt(one, heldFor(ANOTHER, { phase: "signing" })));
      }
    }
    for (const before of stores) {
      for (const subject of SUBJECTS) {
        for (const phase of PHASES) {
          const after = storeAttempt(before, heldFor(subject, phase));
          const where = `activity for ${subject} over ${JSON.stringify(before)}`;
          for (const other of SUBJECTS) {
            if (same(other, subject)) continue;
            // Another bid's activity is exactly what it was, open wallet prompt included.
            expect([where, other, attemptForSubject(after, other)]).toEqual([
              where,
              other,
              attemptForSubject(before, other),
            ]);
            expect([where, other, walletBusy(attemptForSubject(after, other))]).toEqual([
              where,
              other,
              walletBusy(attemptForSubject(before, other)),
            ]);
          }
          // And this bid's activity is the one just started for it: an activity, unlike a fact, IS
          // replaced wholesale, and every fact a replaced one established is in the ledger.
          expect([where, attemptForSubject(after, subject)]).toEqual([where, phase]);
          expect([where, after.filter((h) => same(h.subject, subject)).length]).toEqual([where, 1]);
        }
      }
    }
    // THE MEASURED CONSEQUENCE, DIRECTLY: a wallet prompt open for one bid, any activity at all on
    // another bid's panel, and the prompt is still open — so `busy` is still true and the send is
    // still disabled for the bid whose prompt it is.
    const prompt = storeAttempt(NO_ATTEMPTS, heldFor(BIDDER, { phase: "sending" }));
    const moved = storeAttempt(prompt, heldFor(ANOTHER, { phase: "none" }));
    expect(walletBusy(attemptForSubject(moved, BIDDER))).toBe(true);
    expect(walletBusy(attemptForSubject(moved, ANOTHER))).toBe(false);
    // An activity held against no bid is about no bid, so it displaces nothing.
    expect(storeAttempt(prompt, heldFor(null, { phase: "none" }))).toEqual(prompt);
  });

  /**
   * THE SEQUENCE REVIEW MEASURED, composed exactly as the component composes it. Revert on one bid,
   * send for another, come back: the panel used to say "nothing has been submitted from this page
   * for this bid … nothing has been spent on it" over spent gas and a reverted hash, with every
   * assertion green, because nothing modelled the store.
   */
  it("still knows gas was spent on the first bid after a second bid is sent for", () => {
    let stored: RevealLedgers = NO_LEDGERS;
    // The first bid's reveal reverts.
    stored = storeLedger(stored, noteReverted(ledgerFor(stored, BIDDER) ?? emptyLedger(BIDDER), TX));
    expect(anyGasSpent(ledgerFor(stored, BIDDER))).toBe(true);
    // The bidder switches wallet and sends a reveal for the other bid in the same tender.
    stored = storeLedger(stored, noteSent(ledgerFor(stored, ANOTHER) ?? emptyLedger(ANOTHER), TX2));
    // And switches back.
    const back = ledgerFor(stored, BIDDER);
    expect(anyGasSpent(back)).toBe(true);
    expect(latestHash(back)).toBe(TX);
    expect(back?.reverted).toEqual([TX]);
    // So the panel cannot say nothing was spent, and it says what was.
    const said = attemptSayings(
      { phase: "refused", by: "wallet", say: "You rejected the request." },
      back,
    ).map((x) => x.say);
    expect(said).toEqual([GAS_ALREADY_SPENT_SAY, "You rejected the request."]);
  });

  /**
   * AND A CHAIN RE-READ RECORDS WHAT IT SETTLED. The strongest fact this page can hold arrives
   * through the one control built for it, and recording it only in the activity put it in the half
   * that is explicitly not durable.
   */
  it("records what asking the chain again settled, and not only what it displays", () => {
    const outstanding = noteUnaccounted(emptyLedger(BIDDER), TX);
    expect(noteSettled(outstanding, { phase: "confirmed", tx: TX }).confirmed).toBe(TX);
    expect(anyUnaccounted(noteSettled(outstanding, { phase: "confirmed", tx: TX }))).toBe(false);
    expect(noteSettled(emptyLedger(BIDDER), { phase: "unaccounted", tx: TX }).unaccounted).toEqual([
      TX,
    ]);
    // A chain that would not answer settles nothing, so nothing is written.
    for (const unsettled of [
      { phase: "unconfirmed", tx: TX },
      { phase: "none" },
      { phase: "reverted", tx: TX },
    ] as const) {
      expect([unsettled.phase, noteSettled(outstanding, unsettled)]).toEqual([
        unsettled.phase,
        outstanding,
      ]);
    }
  });

  /**
   * THE SECOND `never`, on the half it was missing. `attemptSayings` forced a new phase to declare
   * what it SAYS; nothing forced it to declare what it OFFERS, so a ninth phase compiled with no
   * controls at all. Both halves are exhaustive now.
   */
  it("forces a new phase to declare its controls and not only its words", () => {
    const owned: ReadonlyArray<[RevealAttempt["phase"], ReadonlyArray<string> | null]> = [
      ["confirmed", []],
      ["unconfirmed", ["read-the-chain-again"]],
      ["none", null],
      ["signing", null],
      ["sending", null],
      ["refused", null],
      ["unaccounted", null],
      ["reverted", null],
    ];
    for (const [phase, expected] of owned) {
      const attempt = (
        phase === "refused"
          ? { phase, by: "wallet" as const, say: "no" }
          : phase === "none" || phase === "signing" || phase === "sending"
            ? { phase }
            : { phase, tx: TX }
      ) as RevealAttempt;
      expect([phase, attemptOwnsThePanel(attempt, BIDDER)]).toEqual([phase, expected]);
    }
    // Every phase in the union is in that list, so a ninth one has to be added here as well.
    expect(owned.length).toBe(8);
    // With no wallet, the chain cannot be asked about anybody, so connecting one comes first.
    expect(attemptOwnsThePanel({ phase: "unconfirmed", tx: TX }, null)).toEqual([
      "connect-a-wallet",
    ]);
  });
});
