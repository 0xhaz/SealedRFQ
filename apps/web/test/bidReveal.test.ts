import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type SavedBid, computeCommitment, saltFromSignature, saltMessage } from "../lib/bidStore";
import type { BidEligibility, Reason } from "../lib/v2/bidEligibility";
import {
  ALREADY_REVEALED_SAY,
  type CommitmentRead,
  DERIVED_REJECTED_SAY,
  FILE_REJECTED_SAY,
  NO_COMMITMENT_SAY,
  RECORD_REJECTED_SAY,
  REVEAL_UNREADABLE_SAY,
  type RevealSecret,
  fileStillOffered,
  mayRederive,
  mayRevealFrom,
  readRevealFile,
  recordForSubject,
  rederive,
  revealFigures,
  revealOffered,
  revealPlan,
  revealSubject,
  revealTarget,
  revealable,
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
 * ever proves that the module agrees with itself. The component's own sentences are asserted
 * against its source text rather than imported, because importing a `"use client"` module into a
 * suite with no jsdom buys nothing and risks the collection.
 */

const REVEAL = "components/workspace/RevealBid.tsx";
const PAGE = "app/app/[org]/requests/[id]/bid/page.tsx";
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
      "The secret re-derived from that signature does not open the commitment the chain holds. Signing the same message is only repeatable while the wallet signs the same way, which is not something the standard guarantees, so the signature is not used. Upload the reveal file you downloaded when you sealed the bid.",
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
      "This browser's own record of the bid does not open the commitment the chain holds: its recomputed commitment is a different hash. The record is not used, because a reveal computed from it would revert and could not be sent again. Another recovery is offered below.",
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
      say: "The secret for this bid was derived from the signature of the address shown above, and only that address can produce it again. The wallet connected now would sign the same message into a different secret, which would not open the commitment, so no signature is offered. Connect that address, or upload the reveal file.",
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
        say: "That reveal file does not open the commitment the chain holds for this bid: recomputing the commitment from the file's own figures gives a different hash. It is refused rather than sent, because a reveal against the wrong commitment reverts, costs the gas and leaves the deposit forfeit. Check that the file is this tender's file and this wallet's bid.",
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
      say: "This tender holds no sealed bid from this address, so there is nothing here to reveal. If the bid was committed from a different wallet, connect that wallet: the commitment belongs to the address that sent it.",
    });
  });

  it("treats an already-revealed bid as done, and offers no second reveal", () => {
    expect(revealTarget(answered({ revealed: true }))).toEqual({
      reveal: false,
      say: "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed and nothing is offered: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal.",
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
    const record = sealed();
    const strangersFile: RevealSecret = { ...sealed({ bidder: ANOTHER }) };
    expect(revealSubject({ record, file: strangersFile }, DERIVER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
    // The connected wallet does not displace the record either: for a Safe's bid the person at the
    // keyboard may be an owner, and reading about the owner reports a live bid as absent.
    expect(revealSubject({ record, file: null }, DERIVER)).toEqual({
      subject: BIDDER,
      from: "record",
    });
  });

  it("lets a file name the bid only when this browser holds no record, and says that it did", () => {
    const fromFile = sealed({ bidder: ANOTHER });
    expect(revealSubject({ record: null, file: fromFile }, DERIVER)).toEqual({
      subject: ANOTHER,
      from: "file",
    });
    // `from` is the whole reason this returns a reason: the surface has to say whose bid it is
    // reading, because the bidder has no other way to notice the file is the wrong one.
    expect(code(REVEAL)).toContain('subjectOf.from === "file"');
  });

  it("falls back to the connected wallet, and to nobody at all", () => {
    expect(revealSubject({ record: null, file: null }, DERIVER)).toEqual({
      subject: DERIVER,
      from: "connected",
    });
    expect(revealSubject({ record: null, file: null }, null)).toEqual({
      subject: null,
      from: "nobody",
    });
  });

  it("says, in its own sentence, that the file chose the bid being read", () => {
    expect(read(REVEAL)).toContain("{FILE_NAMES_SUBJECT_SAY}");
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
      say: "The wallet connected now is not the address this bid was committed from, so the reveal is not offered. The registry recomputes the commitment over whichever account sends it, so a reveal sent from here would revert with a commitment mismatch, cost the gas and leave the bid unrevealed. Connect the bidding address shown above — for a bid placed by a company Safe, that is the Safe itself and not an owner's own wallet.",
    });
    expect(mayRevealFrom(record, null)).toEqual({
      may: false,
      say: "Connect the wallet that committed this bid. The registry recomputes the commitment over the account that sends the reveal, so the reveal can only come from the address that sealed it.",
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
      say: "No file was read, so nothing was checked. Choose the JSON file this application downloaded when the bid was sealed.",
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
 * THE SURFACE ASKS THE FUNCTIONS — AND WHAT IT ASKS THEM WITH. Everything above is behaviour; these
 * are the only checks that can carry the properties a function cannot. Review proved that asserting
 * only that a function is CALLED is not enough: `commitHash: record?.commitHash ?? target.commitHash`
 * replaced the oracle with the thing being judged and left the suite green.
 */
describe("the reveal surface asks the functions rather than restating them", () => {
  it("strips comments, so the checks below count code and not prose", () => {
    expect(read(REVEAL)).toContain("revealBid");
    expect(code(REVEAL)).toContain("revealPlan(");
    expect(code(PAGE)).toContain("revealOffered(");
  });

  it("decides nothing itself: the chain read, the plan, the sender and the file are all asked", () => {
    const src = code(REVEAL);
    expect(src).toContain("revealTarget(");
    expect(src).toContain("revealPlan(");
    expect(src).toContain("mayRevealFrom(");
    expect(src).toContain("mayRederive(");
    expect(src).toContain("revealSubject(");
    expect(src).toContain("recordForSubject(");
    expect(src).toContain("rederive(");
    expect(src).toContain("revealFigures(");
    // The file goes through the parser and nowhere else: a `JSON.parse` here would be a second,
    // untested reading of the one artifact a lost deposit depends on.
    expect(src).toContain("readRevealFile(");
    expect(src).not.toContain("JSON.parse");
    // And none of this layer's sentences are rewritten in the component.
    for (const sentence of [
      "could not be read from the chain just now, so no reveal",
      "has already been revealed",
      "does not open the commitment",
      "is not the address this bid was committed from",
    ]) {
      expect([sentence, src.includes(sentence)]).toEqual([sentence, false]);
    }
  });

  /**
   * THE ORACLE, AT THE WIRING. `revealPlan` judges candidates against the hash it is given, so the
   * hash it is given is the whole rule. A record is in scope at that line and is a `SavedBid`, so
   * substituting its own `commitHash` type-checks — and that mutation was measured green.
   */
  it("feeds revealPlan the chain's commitment and never a candidate's own", () => {
    const src = code(REVEAL);
    const call = src.slice(src.indexOf("revealPlan({"), src.indexOf("const use ="));
    expect(call.length).toBeGreaterThan(0);
    // `sealedCommitment` is the chain's own hash, and only while the chain still calls it sealed —
    // the one value that is both the thing candidates are judged against and the authority on
    // whether judging them is still worth anything.
    expect(call).toContain("commitHash: sealedCommitment,");
    expect(src).toContain(
      "const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;",
    );
    // Nowhere in the component is a commitment read off a record or a file. Those hashes are claims
    // the artifacts make about themselves; the chain's is the authority.
    expect(src).not.toMatch(/\brecord\??\.commitHash/);
    expect(src).not.toMatch(/\bfile\??\.commitHash/);
    expect(src).not.toMatch(/\buse\.secret\.commitHash/);
  });

  /**
   * AND THE CHAIN IS ASKED ABOUT THE SUBJECT. `(address ?? subject)` was measured green too, and it
   * is the mechanism behind the whole subject finding: ask about the connected wallet and a Safe's
   * live bid reads as absent.
   */
  it("reads getBid about the subject rather than about whichever wallet is connected", () => {
    const src = code(REVEAL);
    const call = src.slice(
      src.indexOf('functionName: "getBid"'),
      src.indexOf("setChainBid({ ok: true"),
    );
    expect(call.length).toBeGreaterThan(0);
    expect(call).toContain("args: [BigInt(rfqId), subject]");
    expect(call).not.toContain("address");
  });

  /**
   * THE GATE. A reveal is offered only behind a candidate that opened the chain's commitment AND a
   * connected account that may send it. The two are separate conditions because they fail
   * separately: the right secret from the wrong wallet is as doomed as the wrong secret.
   */
  it("offers the transaction only behind a matched candidate and the bidding account", () => {
    const src = code(REVEAL);
    const gate = src.slice(src.indexOf("const canReveal ="), src.indexOf("async function reveal("));
    expect(gate.length).toBeGreaterThan(0);
    // `use` is `revealPlan`'s matched candidate and `sender` is `mayRevealFrom`'s verdict. Both
    // are named in the gate's OWN expression, not merely somewhere in the file: `reveal()`
    // re-asserts the sender, so a check for the name anywhere would survive the gate losing it.
    expect(gate).toContain("use !== null");
    expect(gate).toContain("sender?.may === true");
    expect(src).toContain("const use = plan?.use");
    expect(src).toContain("mayRevealFrom(use.secret");
    expect(src).toMatch(/disabled=\{[^}]*!canReveal/);
  });

  /**
   * AND IT IS THE CHAIN THAT SAYS WHETHER A REVEAL IS STILL WORTH SENDING — not a count of what
   * this tab has already tried.
   *
   * Round 1 ended the gate with `sent === undefined` and this test asserted that mechanism, which
   * locked in a defect: a receipt that came back reverted leaves the bid sealed and tells the
   * bidder to try the next recovery, and a submission this page could not confirm may never have
   * landed — both left a live unrevealed commitment behind a dead button, with the test holding the
   * button shut. So the assertion is pointed at the RULE: `revealTarget` turns `getBid().revealed`
   * into "nothing to open", `sealedCommitment` is that answer, and the gate asks it. Breaking this
   * now means breaking a statement about the chain.
   */
  it("asks the chain whether the bid is still sealed, and not whether this tab has tried before", () => {
    const src = code(REVEAL);
    const gate = src.slice(src.indexOf("const canReveal ="), src.indexOf("async function reveal("));
    expect(gate).toContain("sealedCommitment !== null");
    // The chain's answer and nothing else. A term about what this browser has sent would reinstate
    // the latch, so the gate may not mention it at all.
    expect(gate).not.toContain("sent");
    // And `sealedCommitment` IS the chain's answer: null the moment `getBid` reports `revealed`.
    expect(src).toContain(
      "const sealedCommitment = target !== null && target.reveal ? target.commitHash : null;",
    );
    expect(revealTarget({ ok: true, commitHash: COMMITTED, revealed: true })).toEqual({
      reveal: false,
      say: "This bid has already been revealed, and the registry has its price and delivery time. Nothing further is needed and nothing is offered: a second reveal would only revert, and the deposit is settled with the award rather than with the reveal.",
    });
    // A bidder whose earlier attempt is unaccounted for is told so AND allowed to try again, which
    // is both true statements at once. The round-1 requirement is the other half of the same note.
    expect(src).toContain("{EARLIER_ATTEMPT_SAY}");
    expect(read(REVEAL)).toContain(
      "A reveal was already submitted from this page and this page does not know what became of it. The chain still reports this bid as sealed, so it is still revealable and the button below is live: if the earlier transaction lands first this one reverts and costs only its gas, which is cheaper than a reveal window that closes. Reload if you would rather read the chain fresh.",
    );
  });

  /**
   * AND RE-ASSERTED IN THE CALL. A disabled button is a rendering decision; this is the call that
   * spends the gas and decides whether the deposit comes back.
   */
  it("re-asserts the sender inside the call that sends the reveal", () => {
    const src = code(REVEAL);
    const body = revealBody(src);
    expect(body).toContain("mayRevealFrom(");
    expect(body.indexOf("mayRevealFrom(")).toBeLessThan(body.indexOf("writeContractAsync("));
  });

  /**
   * G1 AGAIN, ON THE REVEAL. `writeContractAsync` with no `account` submits from the connector's
   * ACTIVE account at submit time, and `revealBid` hashes `msg.sender` — so an account switched
   * while the confirmation dialog is open sends a reveal that cannot match. Counted and not sought,
   * so a second write added later inherits the rule.
   *
   * And the pinned value is the address the candidate was CHECKED against, carried out of
   * `mayRevealFrom`, not a fresh read of the live connection.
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
   * G7's SHAPE, INHERITED THIS TIME. `3348574` fixed exactly this on the commit surface one phase
   * earlier: the hash is held when the WALLET returns it, not when the chain confirms it, because a
   * reveal mined while the receipt wait throws otherwise left the panel saying nothing happened over
   * a transaction that exists. The commit surface's own assertion is mirrored, and the false
   * sentence is made unprintable once a hash exists.
   */
  it("holds the hash before the receipt is waited for, and never says nothing was revealed over one", () => {
    const src = code(REVEAL);
    const body = revealBody(src);
    expect(body.indexOf("setSent(txHash)")).toBeGreaterThan(-1);
    expect(body.indexOf("setSent(txHash)")).toBeLessThan(body.indexOf("waitForTransactionReceipt"));
    // The write and the wait are in SEPARATE try blocks: one catch over both is what made a dropped
    // receipt indistinguishable from a wallet that refused.
    expect(body).toMatch(/catch[\s\S]{0,400}setStage\("failed"\)[\s\S]{0,400}setSent\(txHash\)/);
    expect(src).toContain('stage === "failed" && sent === undefined');
    expect(src).toContain('setStage("unconfirmed")');
    // The same rule on the commit surface, so this is a mirror and not a second invention.
    expect(code(COMMIT)).toContain("setSent(txHash)");
    expect(read(REVEAL)).toContain(
      "Your wallet submitted the reveal and returned its hash, so the transaction exists — what failed is this page reading its receipt. Check the chain below before doing anything else: if it landed, the panel will say the bid is already revealed and nothing further is needed. If it did not land the reveal is offered again, because a commitment the chain still reports as sealed is still revealable, and a second transaction that arrives after the first costs only its gas.",
    );
    expect(src).toContain("{REVEAL_UNCONFIRMED_SAY}");
  });

  /**
   * THREE OUTCOMES AND THREE STATEMENTS. A receipt that cannot be READ and a receipt that came back
   * REVERTED are different facts: the first leaves a transaction whose fate is unknown, the second
   * leaves a bid that is definitely still sealed with the gas definitely spent. Folding them into
   * one sentence is the same class of lie finding 2 was about, so each has its own branch, its own
   * sentence and its own place on screen.
   */
  it("tells a reverted receipt apart from one it could not read, and from a success", () => {
    const src = code(REVEAL);
    const body = revealBody(src);
    // The revert is decided from the receipt's own status, after the wait and separately from it.
    expect(body).toContain('if (status !== "success") {');
    expect(body).toContain("setMessage(REVEAL_REVERTED_SAY)");
    expect(body.indexOf("setMessage(REVEAL_UNCONFIRMED_SAY)")).toBeLessThan(
      body.indexOf("setMessage(REVEAL_REVERTED_SAY)"),
    );
    // Three terminal states, three different things said.
    for (const stage of ['setStage("done")', 'setStage("unconfirmed")', 'setStage("failed")']) {
      expect([stage, body.includes(stage)]).toEqual([stage, true]);
    }
    expect(read(REVEAL)).toContain(
      "The reveal transaction was mined and reverted, so the bid is still sealed and the gas is spent. The registry recomputes the commitment from the price, the delivery time, the proposal hash and the secret, over the account that sent it — so a revert here means one of those is not what the commitment hides. Try the next recovery below before the reveal window closes.",
    );
    expect(read(REVEAL)).toContain(
      "Revealed. The registry now holds your price and your delivery time, and they are compared against the other revealed bids at award. Keep the reveal file until the tender is awarded and your deposit is settled.",
    );
    // AND BOTH ARE RENDERED. Round 1's report claimed every render site was asserted; for these two
    // it was not, which is worse than the gap because it stops the next person looking.
    expect(src).toContain("{REVEAL_SENT_SAY}");
    expect(src).toContain("{message}");
  });

  /**
   * AND A BIDDER TOLD TO TRY THE NEXT RECOVERY CAN SEE ONE. The upload used to render only while
   * nothing had opened the commitment — so a reverted attempt whose candidate still matched locally
   * printed "try the next recovery below" with no recovery below it and a dead button above it.
   */
  it("puts the file back on offer after an attempt fails, so the advice can be followed", () => {
    expect(fileStillOffered({ matched: false, failed: false })).toBe(true);
    expect(fileStillOffered({ matched: true, failed: false })).toBe(false);
    expect(fileStillOffered({ matched: true, failed: true })).toBe(true);
    expect(fileStillOffered({ matched: false, failed: true })).toBe(true);
    expect(code(REVEAL)).toContain(
      'fileStillOffered({ matched: use !== null, failed: stage === "failed" })',
    );
  });

  /**
   * NO BRANCH IS A DEAD END. Every `reveal: false` answer hides the file input, and an uploaded file
   * is one of the things that can put the wrong bid in front of those sentences — so the control
   * that removes it is rendered BEFORE the branch, which is the only way it survives all of them.
   */
  it("keeps an uploaded file removable from every branch, including the ones that offer nothing", () => {
    const src = code(REVEAL);
    expect(src).toContain("function dropFile()");
    const branch = src.indexOf("target === null ?");
    expect(branch).toBeGreaterThan(-1);
    expect(src.indexOf("onClick={dropFile}")).toBeGreaterThan(-1);
    expect(src.indexOf("onClick={dropFile}")).toBeLessThan(branch);
    expect(src.indexOf("{FILE_NAMES_SUBJECT_SAY}")).toBeLessThan(branch);
    expect(read(REVEAL)).toContain(
      "Removing the file puts this panel back to the bid your own browser and your connected wallet point at. It sends nothing and deletes nothing from your disk.",
    );
    // AND IT REALLY DOES PUT IT BACK. The subject falls back record → file → connected and the
    // record is loaded FOR the subject, so a file naming an address this browser happens to hold a
    // record for left that record deciding the subject after the file was gone — a reload-only
    // state, which is the shape of defect this control exists to prevent.
    const drop = src.slice(src.indexOf("function dropFile()"), src.indexOf("if (stage === "));
    expect(drop).toContain("setFile(null)");
    expect(drop).toContain("setRecord(null)");
    expect(drop).toContain("setDerived(null)");
  });

  /** A stale re-derivation must not be judged against a different bid's commitment. */
  it("drops a re-derived secret when the bid being opened changes", () => {
    const src = code(REVEAL);
    const effect = src.slice(src.indexOf("useEffect(() => {"), src.indexOf("const look ="));
    expect(effect).toContain("recordForSubject(");
    expect(effect).toContain("setDerived(null)");
  });

  it("treats a chain read that failed as an answer of its own, not as an empty commitment", () => {
    const src = code(REVEAL);
    expect(src).toContain("{ ok: false }");
    expect(src).toContain("revealTarget(");
  });

  /** The notices this surface writes for itself, asserted as the sentences they are. */
  it("says what it is doing while it has nothing to offer yet", () => {
    expect(read(REVEAL)).toContain(
      "Connect a wallet to open a sealed bid. Which bid there is to open, and which account may open it, are both facts about an address rather than about your sign-in.",
    );
    expect(read(REVEAL)).toContain(
      "Reading the commitment this tender holds for your bid, which is what every candidate secret is checked against.",
    );
    const src = code(REVEAL);
    expect(src).toContain("{CONNECT_TO_LOOK_SAY}");
    // Rendered where there is nothing else to show yet, which is the only place it means anything.
    expect(src).toMatch(/target === null \?[\s\S]{0,120}\{READING_COMMITMENT_SAY\}/);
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
