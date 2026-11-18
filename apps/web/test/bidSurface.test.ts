import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type SavedBid, downloadBid } from "../lib/bidStore";
import { CHAIN_ID } from "../lib/chain";
import {
  BID_AUTHORITY_LAPSED,
  BID_BAND_MISS,
  BID_NOT_NOMINATED,
  type BidSigner,
  bidAuthority,
} from "../lib/v2/bidAuthority";
import {
  BIDDER_UNDECIDED,
  COMMIT_STEPS,
  type CommitProgress,
  DELIVERY_REFUSALS,
  DISCARD_SEAL_SAY,
  DOWNLOAD_FAILED_SAY,
  EXISTING_SEAL_SAY,
  PRICE_REFUSALS,
  REASONS_WITHOUT_BIDDER,
  RECORD_UNREACHABLE_SAY,
  SEAL_COMMITTED_SAY,
  SEAL_MISMATCH_SAY,
  SECRET_DISMISSED,
  type SignerRowFacts,
  type TenderFacts,
  authorityBeforePrice,
  bidSignersFrom,
  bidderFactsFrom,
  bidderPermits,
  bindingRecordable,
  commitFunctionFor,
  deriveSecretOrRefusal,
  eligibilityForBidder,
  eligibilityWithoutBidder,
  mayOfferTransaction,
  nextCommitStep,
  readDeliverySeconds,
  readPriceUnits,
  sealMatches,
  serverNow,
  termsHashOf,
} from "../lib/v2/bidCommit";
import {
  REFUSE_NOT_PARTICIPANT,
  REFUSE_OWNER,
  REFUSE_PROPOSAL_MISSING,
  REFUSE_WALLET_UNCHECKED,
  REFUSE_WALLET_UNLINKED,
  WARN_SAFE_SECRET,
} from "../lib/v2/bidEligibility";
import { buildSavedBid } from "../lib/v2/bidSecret";
import { declaredSay, sentencesIn } from "./sentenceRoster";

/**
 * The bid surface: the order a commitment is reached in, and the three source files that offer it.
 *
 * HALF OF THIS FILE IS A TRIPWIRE OVER SOURCE TEXT, like `test/publicTenderSurface.test.ts`, and for
 * the reason its own header gives: there is no jsdom and no React Testing Library in this suite, so
 * a server component cannot be rendered here and a client component cannot be clicked. The response
 * to that is NOT to assert over text what could be decided in a function — it is to move the
 * decidable part into one (`lib/v2/bidCommit.ts`) and test that directly, leaving the text checks
 * for the one property only the text can carry: that the surface asks the function rather than
 * restating it.
 *
 * WHAT THE DECIDABLE PART IS, and why it is worth a module. The order below is the only sequence in
 * this product that can cost a supplier money with no recovery path:
 *
 *   1. accept the terms
 *   2. compute the commitment
 *   3. save the bid locally
 *   4. download the reveal file
 *   5. send the transaction
 *   6. record what the bid answered
 *
 * A commitment that reaches the chain before its salt is safely held is unrevealable, and an
 * unrevealable bid forfeits its deposit to the buyer — `RFQRegistry` has no path that returns it.
 * So step 4 is a GATE and not a warning: a warning is something a supplier clicks past at the exact
 * moment they are most impatient. `mayOfferTransaction` is the gate, and the test below named for it
 * is the one that must never be relaxed.
 *
 * Step 6 is after the transaction on purpose. If it fails, the bid exists with no record of what it
 * answered, which is `describeBinding`'s `absent` — a state sub-project 1 already built a sentence
 * for. Recording first would instead leave bindings for bids that were never placed, and there is
 * no path in `bid_bindings` to withdraw one.
 */

const PAGE = "app/app/[org]/requests/[id]/bid/page.tsx";
const COMMIT = "components/workspace/CommitBid.tsx";
const REQUEST_PAGE = "app/app/[org]/requests/[id]/page.tsx";
const ACTIONS = "app/app/[org]/requests/[id]/bid/actions.ts";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/**
 * Source with its comments removed, because every rule below is one these files discuss at length
 * and a check over the raw text would be counting how often the right thing was *said*. Copied from
 * `publicTenderSurface.test.ts`, whose own note explains the three forms and the guard that keeps
 * the `//` in a url from being read as a line comment.
 */
function code(path: string): string {
  return read(path)
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:])\/\/.*$/gm, "$1");
}

/**
 * `send()`'s body alone, bounded at the next declaration.
 *
 * Bounded because an unbounded `slice(indexOf("async function send()"))` runs to the end of the
 * file, so every later use of a name anywhere in the JSX stands in for `send()` asking anything —
 * which is how a re-assertion check passes while `send()` asserts nothing.
 */
function sendBody(src: string): string {
  const from = src.indexOf("async function send()");
  const to = src.indexOf("async function allow()", from);
  expect([from > -1, to > from]).toEqual([true, true]);
  return src.slice(from, to);
}

const live = (over: Partial<BidSigner> = {}): BidSigner => ({
  scope: "bid",
  minAmount: "10",
  maxAmount: "1000",
  currency: "USDC",
  address: "0x00000000000000000000000000000000000000b1",
  revokedAt: null,
  expiresAt: null,
  ...over,
});

const BIDDER = "0x00000000000000000000000000000000000000b1" as const;
const NOW = new Date("2026-11-18T12:00:00Z");

const progress = (over: Partial<CommitProgress> = {}): CommitProgress => ({
  termsAccepted: false,
  commitment: null,
  savedLocally: false,
  fileDownloaded: false,
  ...over,
});

describe("the order a sealed commitment is reached in", () => {
  it("walks terms, commitment, save, download, transaction and stops at the first one undone", () => {
    const steps: string[] = [];
    let p = progress();
    steps.push(nextCommitStep("sealed", p));
    p = { ...p, termsAccepted: true };
    steps.push(nextCommitStep("sealed", p));
    p = { ...p, commitment: `0x${"ab".repeat(32)}` };
    steps.push(nextCommitStep("sealed", p));
    p = { ...p, savedLocally: true };
    steps.push(nextCommitStep("sealed", p));
    p = { ...p, fileDownloaded: true };
    steps.push(nextCommitStep("sealed", p));
    expect(steps).toEqual([
      "accept-the-terms",
      "compute-the-commitment",
      "save-the-bid",
      "download-the-file",
      "send-the-transaction",
    ]);
  });

  it("names every step it can return, so a step cannot be added without a sentence", () => {
    for (const step of COMMIT_STEPS) {
      expect(typeof step.say).toBe("string");
      expect(step.say.length).toBeGreaterThan(20);
    }
    expect(COMMIT_STEPS.map((s) => s.step)).toEqual([
      "accept-the-terms",
      "compute-the-commitment",
      "save-the-bid",
      "download-the-file",
      "send-the-transaction",
    ]);
  });

  /**
   * REVIEW FOCUS 2, AND THE MOST IMPORTANT ASSERTION IN THIS FILE. A warning is something to click
   * past; this is a gate. Everything else about a bid can be fixed afterwards — a price is a new
   * bid, a proposal is a new attachment — and a commitment whose salt was never written down
   * cannot: the bid sits on chain, the deposit is held, and no function in the registry gives it
   * back.
   */
  it("does not offer the commit transaction until the reveal file has been downloaded", () => {
    const ready = progress({
      termsAccepted: true,
      commitment: `0x${"ab".repeat(32)}`,
      savedLocally: true,
    });
    expect(mayOfferTransaction("sealed", ready)).toBe(false);
    expect(nextCommitStep("sealed", ready)).toBe("download-the-file");
    expect(mayOfferTransaction("sealed", { ...ready, fileDownloaded: true })).toBe(true);
  });

  it("offers nothing before the terms are accepted, however much else is done", () => {
    const everythingButTerms = progress({
      commitment: `0x${"ab".repeat(32)}`,
      savedLocally: true,
      fileDownloaded: true,
    });
    expect(mayOfferTransaction("sealed", everythingButTerms)).toBe(false);
    expect(nextCommitStep("sealed", everythingButTerms)).toBe("accept-the-terms");
  });

  /**
   * An open bid has no salt, so it has nothing to lose and nothing to gate on. The file and the
   * local record are the sealed path's second and third recovery of a secret; where there is no
   * secret they would be theatre, and a gate nobody can fail teaches a supplier to click through
   * the one that matters.
   */
  it("asks an open bid for the terms and nothing else, because it has no secret to lose", () => {
    const accepted = progress({ termsAccepted: true });
    expect(nextCommitStep("open", accepted)).toBe("send-the-transaction");
    expect(mayOfferTransaction("open", accepted)).toBe(true);
    expect(mayOfferTransaction("open", progress())).toBe(false);
  });
});

/**
 * THE PREIMAGE A COMMITMENT WAS SEALED FOR, which is the one thing the order above does not pin.
 *
 * `seal()` bakes the bidder's address, the price and the delivery time into the commitment, and
 * `revealBid` recomputes that preimage over `msg.sender`. So a bid sealed by one account and
 * committed from another reverts with `CommitmentMismatch` for ever, and no function in
 * `RFQRegistry` returns the deposit of a bid that was never revealed. The same hole swallows a price
 * typed after the seal. Walking all five steps therefore proves nothing on its own: the figures the
 * commitment hides have to still be the figures on screen.
 */
describe("the bid a commitment was actually sealed for", () => {
  const SEALED_BY = "0x00000000000000000000000000000000000000b1" as const;
  const PROPOSAL = `0x${"cd".repeat(32)}` as const;
  const REGISTRY = "0x00000000000000000000000000000000000000c1" as const;

  /**
   * Built by `buildSavedBid`, so `commitHash` is really the hash of the fields beside it. A
   * hand-written hash would make the registry comparison — which can only be made by recomputing
   * the preimage, because `SavedBid` does not store the registry — vacuously false.
   */
  const sealedBid = (over: Partial<SavedBid> = {}): SavedBid => ({
    ...buildSavedBid({
      registry: REGISTRY,
      chainId: 5042002,
      rfqId: 7,
      bidder: SEALED_BY,
      price: 12_500_000n,
      deliverySeconds: 1_209_600,
      proposalHash: PROPOSAL,
      secret: { salt: `0x${"11".repeat(32)}`, derivedBy: null, saltSource: "random" },
      now: 0,
    }),
    ...over,
  });

  const onScreen = (over: Partial<Parameters<typeof sealMatches>[1]> = {}) => ({
    registry: REGISTRY as `0x${string}`,
    chainId: 5042002,
    rfqId: 7,
    bidder: SEALED_BY as string,
    priceUnits: 12_500_000n,
    deliverySeconds: 1_209_600,
    proposalHash: PROPOSAL as `0x${string}`,
    ...over,
  });

  it("matches a commitment against the very figures it was sealed with", () => {
    expect(sealMatches(sealedBid(), onScreen())).toBe(true);
  });

  /**
   * THE CRITICAL ONE. The wallet's active account is switched between sealing and committing. Every
   * one of the five steps is still done, so the gate is open and the button is live — and the
   * commitment on its way to the chain belongs to an address that is not sending it.
   */
  it("refuses a commitment sealed by one account and committed from another", () => {
    expect(
      sealMatches(sealedBid(), onScreen({ bidder: "0x00000000000000000000000000000000000000c9" })),
    ).toBe(false);
  });

  it("refuses a commitment sealed at a price the bidder has since retyped", () => {
    expect(sealMatches(sealedBid(), onScreen({ priceUnits: 13_000_000n }))).toBe(false);
  });

  it("refuses a commitment sealed for a different delivery time", () => {
    expect(sealMatches(sealedBid(), onScreen({ deliverySeconds: 864_000 }))).toBe(false);
  });

  it("refuses a commitment sealed against a different proposal document", () => {
    expect(sealMatches(sealedBid(), onScreen({ proposalHash: `0x${"ee".repeat(32)}` }))).toBe(
      false,
    );
  });

  /** No saved bid is not "nothing to compare": it is a sealed bid with no commitment. */
  it("treats no saved bid as no match at all", () => {
    expect(sealMatches(null, onScreen())).toBe(false);
  });

  /**
   * The spelling the WALLET hands over, against the spelling the record holds. The other direction
   * is not a case question: the recompute below feeds `saved.bidder` to viem, which refuses
   * anything that is not a well-formed address, and that refusal is the fail-closed one the salt
   * test covers.
   */
  it("compares the address and the proposal hash by value and not by spelling", () => {
    expect(sealMatches(sealedBid(), onScreen({ bidder: SEALED_BY.toUpperCase() }))).toBe(true);
    expect(
      sealMatches(sealedBid(), onScreen({ proposalHash: PROPOSAL.toUpperCase() as `0x${string}` })),
    ).toBe(true);
  });

  /**
   * And it compares the price in the representation `buildSavedBid` really stores, not in whichever
   * one this test happened to write out. A comparison against the wrong representation would be
   * false for every bid ever sealed, which is a gate nobody could open.
   */
  it("compares the price in the representation buildSavedBid stores", () => {
    expect(sealMatches(sealedBid(), onScreen())).toBe(true);
    expect(sealMatches(sealedBid(), onScreen({ priceUnits: 12_500_001n }))).toBe(false);
  });

  /**
   * ALL SEVEN FIELDS OF THE PREIMAGE, not the four that can differ by typing. `computeCommitment`
   * binds the registry, the chain and the RFQ id as well, and the helper reads as "the preimage
   * invariant" — so it compares the preimage. The registry is the one field `SavedBid` does not
   * store, so it is compared the only way it can be: by recomputing the commitment from the record
   * and checking the hash. That is also what makes a tampered record fail.
   */
  it("refuses a commitment sealed against another registry", () => {
    expect(
      sealMatches(
        sealedBid(),
        onScreen({ registry: "0x00000000000000000000000000000000000000c2" }),
      ),
    ).toBe(false);
  });

  it("refuses a commitment sealed on another chain or for another tender", () => {
    expect(sealMatches(sealedBid(), onScreen({ chainId: 5042 }))).toBe(false);
    expect(sealMatches(sealedBid(), onScreen({ rfqId: 8 }))).toBe(false);
  });

  it("refuses a record whose commitment is not the hash of the record beside it", () => {
    expect(sealMatches(sealedBid({ commitHash: `0x${"22".repeat(32)}` }), onScreen())).toBe(false);
  });

  it("refuses a record with a salt no preimage could be computed from, rather than throwing", () => {
    expect(sealMatches(sealedBid({ salt: "0xnot-a-salt" as `0x${string}` }), onScreen())).toBe(
      false,
    );
    // A stored price that is not a number cannot reach the recompute at all: the comparison above
    // refuses it first, because no bigint stringifies to it. Asserted so the claim is on the
    // record rather than in a comment.
    expect(sealMatches(sealedBid({ price: "twelve and a half" }), onScreen())).toBe(false);
  });

  it("says, in its own sentence, what a mismatched seal costs", () => {
    expect(SEAL_MISMATCH_SAY).toBe(
      "This sealed bid was computed for a different address, price or delivery time from the one on screen now. It is not sent, because a commitment can only be revealed by the address that sealed it and with the figures it was sealed for — anything else forfeits the deposit with no way to recover it. Seal the bid again from the wallet and the figures you mean to bid with.",
    );
  });
});

/**
 * THE NOMINATION ROWS, AS THE SERVER HANDS THEM TO THE BROWSER.
 *
 * `bidAuthority` reads one liveness field, and two different facts in the database can end a
 * nomination: the nomination's own revocation and the revocation of the wallet link it hangs off.
 * Folding the second into the first is the only thing stopping a nomination whose wallet was
 * un-linked from counting as live, and it is a one-line `??` that no test held after the surface
 * was revised.
 */
describe("the nomination rows the server hands the browser", () => {
  const row = (over: Partial<SignerRowFacts> = {}): SignerRowFacts => ({
    approval_scope: "bid",
    min_amount: "10",
    max_amount: "1000",
    currency: "USDC",
    address: BIDDER,
    chain_namespace: "eip155",
    chain_id: CHAIN_ID,
    created_at: "2026-01-01T00:00:00Z",
    revoked_at: null,
    link_revoked_at: null,
    ...over,
  });

  const verdict = (rows: SignerRowFacts[]) =>
    bidAuthority({
      nominated: bidSignersFrom(rows),
      bidder: BIDDER,
      priceUnits: 100_000_000n,
      currency: "USDC",
      now: NOW,
    });

  /**
   * G4. And the action must CALL it. Re-inlining the mapping there would leave every test above
   * green while the two folds stopped happening on the shipped path — which is the embryo of
   * exactly the defect F7 was.
   */
  it("is what the server action maps its rows with, rather than a second copy of the folds", () => {
    const src = code(ACTIONS);
    expect(src).toContain("bidSignersFrom(signers)");
    // No second mapping beside it: the row columns must not be read in the action at all.
    for (const column of [
      "s.revoked_at",
      "s.link_revoked_at",
      "s.approval_scope",
      "s.min_amount",
    ]) {
      expect([column, src.includes(column)]).toEqual([column, false]);
    }
  });

  it("carries a live nomination's band, currency, scope and address through unchanged", () => {
    expect(bidSignersFrom([row()])).toEqual([
      {
        scope: "bid",
        minAmount: "10",
        maxAmount: "1000",
        currency: "USDC",
        address: BIDDER,
        revokedAt: null,
        expiresAt: null,
      },
    ]);
    expect(verdict([row()])).toEqual({ may: true });
  });

  /** The fold. The nomination was never revoked; the wallet it hangs off was. */
  it("ends a nomination whose wallet link was revoked, even though the nomination was not", () => {
    const unlinked = row({ revoked_at: null, link_revoked_at: "2026-02-01T00:00:00Z" });
    expect(bidSignersFrom([unlinked])[0]?.revokedAt).toBe("2026-02-01T00:00:00Z");
    expect(verdict([unlinked])).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
  });

  it("keeps the nomination's own revocation when both dates are set", () => {
    const both = row({
      revoked_at: "2026-01-15T00:00:00Z",
      link_revoked_at: "2026-02-01T00:00:00Z",
    });
    expect(bidSignersFrom([both])[0]?.revokedAt).toBe("2026-01-15T00:00:00Z");
  });

  it("carries the expiry through, so liveness stays bidAuthority's to decide", () => {
    expect(bidSignersFrom([row({ expires_at: "2026-03-01T00:00:00Z" })])[0]?.expiresAt).toBe(
      "2026-03-01T00:00:00Z",
    );
  });

  /**
   * A nomination hangs off ONE wallet link, and a wallet link names a chain. A nomination attached
   * to a link on another chain has never been in force for a bid on this one — and it must not
   * simply vanish either, because a sole nomination that vanishes reads as "nobody ever opted in"
   * and reopens a company that deliberately restricted who may commit. So it folds in as ended.
   */
  it("does not let a nomination on another chain's link authorise a bid here", () => {
    const elsewhere = row({ chain_id: CHAIN_ID + 1 });
    expect(bidSignersFrom([elsewhere])[0]?.revokedAt).not.toBe(null);
    expect(verdict([elsewhere])).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
    const otherNamespace = row({ chain_namespace: "concordium" });
    expect(verdict([otherNamespace])).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
  });

  it("keeps every row, so a lapsed sole nomination never reads as nobody opted in", () => {
    expect(
      bidSignersFrom([
        row({ link_revoked_at: "2026-02-01T00:00:00Z" }),
        row({ chain_id: CHAIN_ID + 1 }),
      ]),
    ).toHaveLength(2);
  });
});

/**
 * THE CLOCK THE NOMINATION'S EXPIRY IS READ AGAINST. The server's instant is the source and the
 * device is a stopwatch, which is right — but a stopwatch has to be started when the server
 * answered, not when the page was opened. A bidder who reads the terms for ten minutes before
 * connecting a wallet otherwise runs a clock ten minutes fast, and near a deadline that reads a
 * live nomination as lapsed.
 */
describe("the clock a nomination's expiry is read against", () => {
  it("offsets the server's instant by the time since the server answered", () => {
    const answeredAt = 1_000_000;
    const nowMs = Date.parse("2026-11-18T12:00:00Z");
    expect(serverNow({ nowMs, answeredAt }, answeredAt + 5_000).getTime()).toBe(nowMs + 5_000);
  });

  it("does not add the time a bidder spent reading before the wallet was connected", () => {
    const mountedAt = 1_000_000;
    const answeredAt = mountedAt + 600_000; // ten minutes reading the terms, then connect
    const nowMs = Date.parse("2026-11-18T12:00:00Z");
    expect(serverNow({ nowMs, answeredAt }, answeredAt + 1_000).getTime()).toBe(nowMs + 1_000);
  });

  it("never runs backwards when the device's clock is set back mid-bid", () => {
    const answeredAt = 1_000_000;
    const nowMs = Date.parse("2026-11-18T12:00:00Z");
    expect(serverNow({ nowMs, answeredAt }, answeredAt - 90_000).getTime()).toBe(nowMs);
  });

  it("falls back to the device's own clock while no server answer exists", () => {
    expect(serverNow(null, 1_234_567).getTime()).toBe(1_234_567);
  });
});

/**
 * THE DOWNLOAD THE GATE RESTS ON. `mayOfferTransaction` will not offer the transaction until
 * `downloadBid` has run — so what `downloadBid` does when nothing lands on disk is the whole
 * guarantee. A detached anchor is ignored outright by some browsers, and revoking the object URL on
 * the next synchronous line can abort a transfer that had started. Either way the old code reported
 * success, and the gate opened with no file anywhere.
 */
describe("the download the gate rests on", () => {
  const bid = (): SavedBid => ({
    chainId: 5042002,
    rfqId: 7,
    bidder: "0x00000000000000000000000000000000000000b1",
    price: "12500000",
    deliverySeconds: 1_209_600,
    proposalHash: `0x${"cd".repeat(32)}`,
    salt: `0x${"11".repeat(32)}`,
    derivedBy: null,
    saltSource: "random",
    commitHash: `0x${"22".repeat(32)}`,
    savedAt: 0,
  });

  function fakeDom() {
    const events: string[] = [];
    const attached = new Set<unknown>();
    const anchor = {
      href: "",
      download: "",
      style: {} as Record<string, string>,
      click() {
        events.push(attached.has(anchor) ? "clicked in the document" : "clicked detached");
      },
      remove() {
        attached.delete(anchor);
        events.push("removed");
      },
    };
    return {
      events,
      anchor,
      document: {
        createElement: () => anchor,
        body: {
          appendChild: (node: unknown) => {
            attached.add(node);
            events.push("appended");
            return node;
          },
        },
      },
      url: {
        createObjectURL: () => "blob:fake",
        revokeObjectURL: () => events.push("revoked"),
      },
    };
  }

  function withDom<T>(dom: ReturnType<typeof fakeDom>, body: () => T): T {
    const g = globalThis as unknown as Record<string, unknown>;
    const before = { document: g.document, URL: g.URL };
    g.document = dom.document;
    g.URL = dom.url;
    try {
      return body();
    } finally {
      g.document = before.document;
      g.URL = before.URL;
    }
  }

  it("puts the anchor in the document before clicking it", () => {
    const dom = fakeDom();
    vi.useFakeTimers();
    try {
      withDom(dom, () => downloadBid(bid()));
      expect(dom.events).toContain("clicked in the document");
      expect(dom.events).not.toContain("clicked detached");
      expect(dom.events.indexOf("appended")).toBeLessThan(
        dom.events.indexOf("clicked in the document"),
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not revoke the object url on the line after the click", () => {
    const dom = fakeDom();
    vi.useFakeTimers();
    try {
      withDom(dom, () => downloadBid(bid()));
      expect(dom.events).not.toContain("revoked");
      withDom(dom, () => vi.runAllTimers());
      expect(dom.events).toContain("revoked");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("throws rather than reporting a download that did not happen", () => {
    const dom = fakeDom();
    dom.anchor.click = () => {
      throw new Error("the browser refused the download");
    };
    vi.useFakeTimers();
    try {
      expect(() => withDom(dom, () => downloadBid(bid()))).toThrow(
        "the browser refused the download",
      );
      // And it does not leave its anchor behind in the page on the way out.
      expect(dom.events).toContain("removed");
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("says, in its own sentence, that the gate stays shut on a failed download", () => {
    expect(DOWNLOAD_FAILED_SAY).toBe(
      "The reveal file was not downloaded, so the transaction is still not offered. Your browser may have blocked it: allow downloads from this site, or try another browser, and download the file before committing. Nothing has been sent and nothing has been spent.",
    );
  });
});

describe("the price a bid authority is checked against", () => {
  /** Review Focus 3. Millionths, the scale `bidAuthority` scales its bands to, which is USDC's. */
  it("reads a price into millionths, the scale bidAuthority's bands use", () => {
    expect(readPriceUnits("1")).toEqual({ units: 1_000_000n });
    expect(readPriceUnits("12.5")).toEqual({ units: 12_500_000n });
    expect(readPriceUnits("0.000001")).toEqual({ units: 1n });
  });

  it("agrees with bidAuthority about what a band covers", () => {
    const read = readPriceUnits("12.5");
    expect(read).toEqual({ units: 12_500_000n });
    const priceUnits = (read as { units: bigint }).units;
    const covered = bidAuthority({
      nominated: [live({ minAmount: "12", maxAmount: "13" })],
      bidder: BIDDER,
      priceUnits,
      currency: "USDC",
      now: NOW,
    });
    expect(covered).toEqual({ may: true });
    const missed = bidAuthority({
      nominated: [live({ minAmount: "0", maxAmount: "1" })],
      bidder: BIDDER,
      priceUnits,
      currency: "USDC",
      now: NOW,
    });
    expect(missed).toEqual({ may: false, say: BID_BAND_MISS });
  });

  it("refuses a price it cannot read, each refusal its own sentence", () => {
    const unreadable = { refused: "unreadable", say: PRICE_REFUSALS.unreadable };
    expect(readPriceUnits("")).toEqual(unreadable);
    expect(readPriceUnits("-1")).toEqual(unreadable);
    expect(readPriceUnits("1.2345678")).toEqual(unreadable);
    expect(readPriceUnits("0")).toEqual({ refused: "zero", say: PRICE_REFUSALS.zero });
    expect(PRICE_REFUSALS.unreadable).toBe(
      "That is not a price in USDC. Write it as a number with up to six decimal places, such as 12.5.",
    );
    expect(PRICE_REFUSALS.zero).toBe(
      "A bid of nothing is not a bid, and the contract refuses a zero price.",
    );
  });

  it("reads a delivery time in days against the tender's own window", () => {
    expect(readDeliverySeconds("2", 86_400 * 7)).toEqual({ seconds: 172_800 });
    expect(readDeliverySeconds("8", 86_400 * 7)).toEqual({
      refused: "tooLong",
      say: DELIVERY_REFUSALS.tooLong,
    });
    const unreadable = { refused: "unreadable", say: DELIVERY_REFUSALS.unreadable };
    expect(readDeliverySeconds("0", 86_400 * 7)).toEqual(unreadable);
    expect(readDeliverySeconds("x", 86_400 * 7)).toEqual(unreadable);
    expect(DELIVERY_REFUSALS.unreadable).toBe(
      "That is not a number of days to deliver in. Write a whole number of days, such as 14.",
    );
    expect(DELIVERY_REFUSALS.tooLong).toBe(
      "That is longer than the delivery window this tender was created with, and the contract refuses a bid that exceeds it.",
    );
  });
});

/**
 * REVIEW FOCUS 1, which cost a review round on Task 1 and is a fail-open when it is got wrong.
 *
 * `bidAuthority` is given EVERY nomination row — revoked and expired included — because three
 * states have to be told apart and only the rows can tell them apart: never nominated (any member
 * may commit), nominated but nothing live (refused, because opting in was a decision and a lapse is
 * not a withdrawal of it), and live (the band check). A caller that filters lapsed rows out hands
 * it an empty list, which reads as "nobody ever opted in", and a company that deliberately
 * restricted who may commit silently reopens.
 */
describe("the authority a page can decide before a price is typed", () => {
  it("lets any member commit for a company that never nominated anyone", () => {
    expect(
      authorityBeforePrice({ nominated: [], bidder: BIDDER, currency: "USDC", now: NOW }),
    ).toEqual({
      may: true,
    });
  });

  it("refuses a company whose only nomination has lapsed, and says which", () => {
    const expired = live({ expiresAt: "2026-01-01T00:00:00Z" });
    expect(
      authorityBeforePrice({ nominated: [expired], bidder: BIDDER, currency: "USDC", now: NOW }),
    ).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
    const revoked = live({ revokedAt: "2026-01-01T00:00:00Z" });
    expect(
      authorityBeforePrice({ nominated: [revoked], bidder: BIDDER, currency: "USDC", now: NOW }),
    ).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
  });

  it("refuses a wallet nobody nominated, which needs no price", () => {
    expect(
      authorityBeforePrice({
        nominated: [live({ address: "0x00000000000000000000000000000000000000c9" })],
        bidder: BIDDER,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: BID_NOT_NOMINATED });
  });

  /**
   * The band and the currency are NOT decided here, and the deferral is the point: the page has no
   * price yet, and refusing on a band before a price was typed would refuse a bid the nomination
   * covers. The commit surface asks `bidAuthority` again with the typed price, which is where
   * `BID_BAND_MISS` and `BID_CURRENCY_MISS` are reached.
   */
  it("defers the band to the commit, where the price exists", () => {
    expect(
      authorityBeforePrice({
        nominated: [live({ minAmount: "500", maxAmount: "1000" })],
        bidder: BIDDER,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: true });
  });
});

/**
 * THE DECISION IS SPLIT ON "DOES THIS NEED THE BIDDER'S ADDRESS?", AND THIS IS THE PROOF OF THE
 * SPLIT. Four of `bidEligibility`'s facts are about the address that will commit, hold the seat and
 * pay the deposit — and that address is the one the bidder CONNECTS in the browser, not any
 * `wallet_links` row belonging to whoever is signed in. The server decides the other eight; the
 * server then answers questions ABOUT one named address; the client puts the two together.
 */
describe("the half of the decision a server can reach without a wallet", () => {
  const facts = (over: Partial<TenderFacts> = {}): TenderFacts => ({
    isOwner: false,
    isParticipant: true,
    phase: "Bidding",
    bidMode: "sealed",
    acknowledgedOrdinal: 1,
    latestOrdinal: 1,
    requiresProposal: false,
    hasProposal: false,
    ...over,
  });

  it("decides the owner, the participation, the phase, the pack and the proposal", () => {
    expect(eligibilityWithoutBidder(facts({ isOwner: true }))).toEqual({
      can: false,
      because: "owner",
      say: REFUSE_OWNER,
    });
    expect(eligibilityWithoutBidder(facts({ isParticipant: false }))).toEqual({
      can: false,
      because: "not-participant",
      say: REFUSE_NOT_PARTICIPANT,
    });
    expect(eligibilityWithoutBidder(facts({ requiresProposal: true, hasProposal: false }))).toEqual(
      {
        can: false,
        because: "proposal-missing",
        say: REFUSE_PROPOSAL_MISSING,
      },
    );
  });

  /**
   * The pack and the proposal are reached, which is why `BIDDER_UNDECIDED` is permissive rather than
   * fail-closed. `bidEligibility` refuses `bidderWalletKind: "unknown"` BEFORE those two gates, so a
   * fail-closed placeholder would make this page unable to show a supplier the two refusals they can
   * actually act on.
   */
  it("reaches the pack gate, which sits after the wallet gates it is standing in for", () => {
    expect(eligibilityWithoutBidder(facts({ acknowledgedOrdinal: null }))).toEqual({
      can: false,
      because: "pack-unacknowledged",
      say: "You have not acknowledged the tender's latest documents. Read and acknowledge them, then bid.",
    });
    expect(BIDDER_UNDECIDED.bidderWalletKind).not.toBe("unknown");
    expect(BIDDER_UNDECIDED.bidderWalletKind).not.toBe("unlinked");
  });

  it("never returns a refusal that is about the bidder's wallet", () => {
    // Exhaustive over the bidder-independent facts: every refusal reachable without an address is
    // one of the six, and none of the six is a wallet, a seat, a qualification or an authority.
    const seen = new Set<string>();
    for (const isOwner of [true, false]) {
      for (const isParticipant of [true, false]) {
        for (const phase of ["Bidding", "Reveal"] as const) {
          for (const ack of [null, 1, 2, 3]) {
            for (const latest of [null, 2]) {
              for (const requiresProposal of [true, false]) {
                for (const hasProposal of [true, false]) {
                  const v = eligibilityWithoutBidder(
                    facts({
                      isOwner,
                      isParticipant,
                      phase,
                      acknowledgedOrdinal: ack,
                      latestOrdinal: latest,
                      requiresProposal,
                      hasProposal,
                    }),
                  );
                  if (!v.can) seen.add(v.because);
                }
              }
            }
          }
        }
      }
    }
    expect([...seen].sort()).toEqual([...REASONS_WITHOUT_BIDDER].sort());
    for (const bidderReason of [
      "not-qualified",
      "seat-held-by-colleague",
      "wallet-unlinked",
      "wallet-unchecked",
      "authority",
    ]) {
      expect([bidderReason, seen.has(bidderReason)]).toEqual([bidderReason, false]);
    }
  });

  /**
   * And the server half cannot authorise anything on its own, which is the fail-closed half of the
   * split. `can: true` from `eligibilityWithoutBidder` means only that nothing an address could not
   * lift stands in the way; until the wallet has been asked about there is no verdict, and no
   * verdict is a refusal.
   */
  it("treats no verdict about the wallet as a refusal and not as a pass", () => {
    expect(eligibilityWithoutBidder(facts())).toEqual({ can: true, warnings: [] });
    expect(bidderPermits(null)).toBe(false);
    expect(bidderPermits({ can: false, because: "wallet-unlinked", say: "x" })).toBe(false);
    expect(bidderPermits({ can: true, warnings: [] })).toBe(true);
  });
});

describe("what the server says about the wallet the bidder connected", () => {
  const facts: TenderFacts = {
    isOwner: false,
    isParticipant: true,
    phase: "Bidding",
    bidMode: "sealed",
    acknowledgedOrdinal: 1,
    latestOrdinal: 1,
    requiresProposal: false,
    hasProposal: false,
  };

  /** The address the bidder connected is not one this company linked. Still refused. */
  it("refuses a bidder address the acting organisation holds no live link for", () => {
    const bidder = bidderFactsFrom({
      kind: "unlinked",
      qualified: true,
      authority: { may: true },
    });
    expect(bidder.seatHolder).toBe("unclaimed");
    expect(eligibilityForBidder(facts, bidder)).toEqual({
      can: false,
      because: "wallet-unlinked",
      say: REFUSE_WALLET_UNLINKED,
    });
    expect(REFUSE_WALLET_UNLINKED).toBe(
      "The wallet you are bidding from is not linked to your company. Link it in your company's wallet settings, then bid.",
    );
  });

  it("says we could not check, rather than that the wallet is not linked, when the read failed", () => {
    const bidder = bidderFactsFrom({ kind: "unknown", qualified: true, authority: { may: true } });
    expect(eligibilityForBidder(facts, bidder)).toEqual({
      can: false,
      because: "wallet-unchecked",
      say: REFUSE_WALLET_UNCHECKED,
    });
  });

  /**
   * THE CASE THAT USED TO BE IMPOSSIBLE ADVICE. The company's bidding wallet is a Safe a colleague
   * linked. `app.org_live_wallet_kind` answers for a live link held by ANY member of the acting
   * organisation, so it comes back `"contract"` — and the bid is accepted, with the Safe secret
   * warning rather than a refusal. The surface this replaced picked the address from the acting
   * user's own rows, so every colleague resolved to "unlinked" and was told to link a wallet 0011's
   * global unique index forbids them to link.
   */
  it("accepts a company Safe a colleague linked, and warns rather than refusing", () => {
    const bidder = bidderFactsFrom({
      kind: "contract",
      qualified: true,
      authority: { may: true },
    });
    expect(bidder.seatHolder).toBe("this-wallet");
    expect(eligibilityForBidder(facts, bidder)).toEqual({
      can: true,
      warnings: [WARN_SAFE_SECRET],
    });
  });

  it("accepts an ordinary linked wallet with nothing to warn about", () => {
    const bidder = bidderFactsFrom({ kind: "eoa", qualified: true, authority: { may: true } });
    expect(bidder.seatHolder).toBe("this-wallet");
    expect(eligibilityForBidder(facts, bidder)).toEqual({ can: true, warnings: [] });
  });

  it("carries the qualification and the authority through untouched", () => {
    expect(
      eligibilityForBidder(
        facts,
        bidderFactsFrom({ kind: "eoa", qualified: false, authority: { may: true } }),
      ).can,
    ).toBe(false);
    const refused = eligibilityForBidder(
      facts,
      bidderFactsFrom({ kind: "eoa", qualified: true, authority: { may: false, say: "nope" } }),
    );
    expect(refused).toEqual({ can: false, because: "authority", say: "nope" });
  });
});

describe("the secret, when the bidder dismisses the wallet prompt", () => {
  /**
   * REVIEW FOCUS 4. `deriveSecret` does not catch the `sign` it was handed: a wallet that refuses
   * throws, and `bidSecret.ts` deliberately leaves that to the surface. Dismissing a wallet prompt
   * is the most ordinary thing a person does on this page and must not arrive as an unhandled
   * rejection.
   */
  it("reports a dismissed prompt as a refusal rather than throwing", async () => {
    const out = await deriveSecretOrRefusal({
      kind: "eoa",
      registry: "0x00000000000000000000000000000000000000c1",
      chainId: 5042002,
      rfqId: 7,
      bidder: BIDDER,
      signer: BIDDER,
      sign: async () => {
        throw new Error("User rejected the request.");
      },
    });
    expect(out).toEqual({ refused: "dismissed", say: SECRET_DISMISSED });
    expect(SECRET_DISMISSED).toBe(
      "You dismissed the signature in your wallet, so no secret was derived and nothing was sent. Nothing has been committed and you can try again.",
    );
  });

  it("passes a real signature through to bidSecret unchanged", async () => {
    const out = await deriveSecretOrRefusal({
      kind: "eoa",
      registry: "0x00000000000000000000000000000000000000c1",
      chainId: 5042002,
      rfqId: 7,
      bidder: BIDDER,
      signer: BIDDER,
      sign: async () => `0x${"11".repeat(65)}`,
    });
    // Not a valid signature, so bidSecret's own forgery refusal answers — which is the proof that
    // the wrapper did not swallow or re-decide anything.
    expect(out).toEqual({
      refused: "forged",
      say: "That signature does not come from the address named as the signer.",
    });
  });
});

describe("what the binding records, and what it refuses to record", () => {
  it("hashes the terms the bidder accepted into a 32-byte value", () => {
    const hash = termsHashOf("1. Scope. …");
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(termsHashOf("1. Scope. …")).toBe(hash);
    expect(termsHashOf("1. Scope. ..")).not.toBe(hash);
  });

  it("records a root the tender published, including a superseded one", () => {
    const current = `0x${"11".repeat(32)}` as const;
    const old = `0x${"22".repeat(32)}` as const;
    const terms = termsHashOf("terms");
    expect(
      bindingRecordable({
        presentedRoot: old,
        publishedRoots: [old, current],
        presentedTermsHash: terms,
        expectedTermsHash: terms,
      }),
    ).toEqual({ ok: true });
  });

  it("refuses a root no version of this tender ever published", () => {
    const terms = termsHashOf("terms");
    expect(
      bindingRecordable({
        presentedRoot: `0x${"99".repeat(32)}`,
        publishedRoots: [`0x${"11".repeat(32)}`],
        presentedTermsHash: terms,
        expectedTermsHash: terms,
      }),
    ).toEqual({
      ok: false,
      say: "That is not a document version this tender has published, so what the bid answered was not recorded.",
    });
  });

  it("refuses terms that are not the terms this tender states", () => {
    const root = `0x${"11".repeat(32)}` as const;
    expect(
      bindingRecordable({
        presentedRoot: root,
        publishedRoots: [root],
        presentedTermsHash: termsHashOf("terms a bidder made up"),
        expectedTermsHash: termsHashOf("the terms this tender states"),
      }),
    ).toEqual({
      ok: false,
      say: "The terms this tender states are not the ones accepted, so what the bid answered was not recorded. Reload the bid page, read the terms as they stand now and accept those.",
    });
  });

  it("compares a root and a hash by value and not by spelling", () => {
    const root = `0x${"AB".repeat(32)}`;
    const terms = termsHashOf("terms");
    expect(
      bindingRecordable({
        presentedRoot: root as `0x${string}`,
        publishedRoots: [`0x${"ab".repeat(32)}`],
        presentedTermsHash: terms.toUpperCase() as `0x${string}`,
        expectedTermsHash: terms,
      }),
    ).toEqual({ ok: true });
  });
});

describe("which commit function the deposit goes through", () => {
  it("signs a permit for an ordinary wallet, so the deposit is one transaction", () => {
    expect(commitFunctionFor({ mode: "sealed", kind: "eoa" })).toEqual({
      functionName: "commitBidWithPermit",
      permit: true,
    });
  });

  it("does not ask a Safe for a permit signature, because it cannot give one", () => {
    expect(commitFunctionFor({ mode: "sealed", kind: "contract" })).toEqual({
      functionName: "commitBid",
      permit: false,
    });
  });

  it("places an open bid through placeOpenBid, with no permit either way", () => {
    expect(commitFunctionFor({ mode: "open", kind: "eoa" })).toEqual({
      functionName: "placeOpenBid",
      permit: false,
    });
    expect(commitFunctionFor({ mode: "open", kind: "contract" })).toEqual({
      functionName: "placeOpenBid",
      permit: false,
    });
  });
});

describe("the bid page asks the functions rather than restating them", () => {
  it("strips comments, so the checks below count code and not prose", () => {
    expect(read(PAGE)).toContain("bidEligibility");
    expect(code(PAGE)).toContain("eligibilityWithoutBidder");
    expect(code(COMMIT)).toContain("mayOfferTransaction");
    // `bidderAccountType` is the one reader of `app.org_live_wallet_kind`, which answers about one
    // named address and never enumerates an organisation's wallets.
    expect(code(ACTIONS)).toContain("bidderAccountType(");
  });

  it("renders the eligibility sentence rather than building its own", () => {
    const src = code(PAGE);
    expect(src).toContain("eligibilityWithoutBidder(");
    expect(src).toContain("{verdict.say}");
    // And the client renders the other half's sentence, which is the same rule twice.
    expect(code(COMMIT)).toContain("{bidderVerdict.say}");
    // Not one of eligibility's own sentences is written here. A page that reworded a refusal would
    // leave `bidEligibility`'s tests proving a sentence nobody is shown.
    for (const sentence of [
      "cannot bid on its own tender",
      "has not registered to take part",
      "no longer in its bidding phase",
      "has not yet proved the qualification",
      "held by a colleague's wallet",
      "not linked to your company",
      "could not check which wallet",
      "acknowledged the tender's latest documents",
      "does not match the tender's published versions",
      "asks for a proposal document",
    ]) {
      expect([sentence, src.includes(sentence)]).toEqual([sentence, false]);
    }
  });

  /**
   * The nomination rows are read by the action and not by the page, because the verdict they feed is
   * about the CONNECTED address and the page has none. Review Focus 1 travels with them: whichever
   * file reads `listSigners` is the file that must not pre-filter it.
   */
  it("hands bidAuthority every nomination row and a clock it did not read itself", () => {
    const src = code(ACTIONS);
    expect(src).toContain("listSigners(");
    expect(src).toContain("authorityBeforePrice(");
    expect(src).toContain("nowMs: now.getTime()");
    // No pre-filter of the rows on the way in, in any of its spellings.
    for (const prefilter of [/revokedAt === null/, /revoked_at === null/, /\.filter\(/]) {
      expect([String(prefilter), prefilter.test(src)]).toEqual([String(prefilter), false]);
    }
    // And the page does not reach for them at all, nor for any wallet of the signed-in user: an
    // address chosen on the server is the defect this split exists to remove.
    for (const serverSideBidder of [
      /listSigners/,
      /listMemberWallets/,
      /bidderAccountType/,
      /bidderQualified/,
      /wallet_links/,
    ]) {
      expect([String(serverSideBidder), serverSideBidder.test(code(PAGE))]).toEqual([
        String(serverSideBidder),
        false,
      ]);
    }
  });

  /**
   * The address comes from the wallet and the server answers about it. Held as the shape of the
   * call: `bidderFactsAction` takes an address as an argument, the client passes the connected one,
   * and `orgLiveWalletKind` is asked about that one named address rather than enumerating any.
   */
  it("asks the server about the connected address rather than letting it choose one", () => {
    expect(code(ACTIONS)).toContain("export async function bidderFactsAction(");
    expect(code(ACTIONS)).toMatch(/requestId: string,\s+address: string,/);
    expect(code(COMMIT)).toContain("askAboutWallet(address)");
    expect(code(COMMIT)).toContain("bidder: address");
    expect(code(PAGE)).toContain("bidderFactsAction.bind(null, request.id)");
  });

  it("binds the proposal action's tender id from the route and never from the form", () => {
    const src = code(PAGE);
    expect(src).toContain("attachProposalAction.bind(null, request.id)");
    expect(code(ACTIONS)).not.toContain('form.get("requestId")');
  });
});

describe("the commit surface keeps the order it cannot afford to lose", () => {
  it("does not offer the transaction except behind mayOfferTransaction", () => {
    const src = code(COMMIT);
    expect(src).toContain("mayOfferTransaction(");
    // In the gate's OWN expression, and not merely somewhere in the file: `send()` re-asserts the
    // same call, so a check for the name anywhere would survive the gate being opened.
    const gate = src.slice(src.indexOf("const canSend ="), src.indexOf("async function seal("));
    expect(gate).toContain("mayOfferTransaction(mode, progress)");
    expect(gate).toContain("bidderPermits(bidderVerdict)");
    expect(gate).toContain("sealIsForThisBid");
    // And behind a verdict about the connected wallet, where `null` is a refusal.
    expect(src).toContain("bidderPermits(bidderVerdict)");
    expect(src.indexOf("bidderPermits(bidderVerdict)")).toBeLessThan(src.indexOf("void send("));
    // The gate's own input. A component holding its own boolean would pass the line above and gate
    // on something `nextCommitStep` never saw.
    expect(src).toContain("fileDownloaded");
    expect(src).toContain("downloadBid(");
    // The gate is read before the button that sends, and the button is disabled without it.
    expect(src.indexOf("mayOfferTransaction(")).toBeLessThan(src.indexOf("void send("));
    expect(src).toMatch(/disabled=\{[^}]*!canSend/);
  });

  it("saves the bid and offers the file before the transaction exists", () => {
    const src = code(COMMIT);
    expect(src.indexOf("saveBid(")).toBeLessThan(src.indexOf("writeContractAsync("));
    expect(src.indexOf("downloadBid(")).toBeLessThan(src.indexOf("writeContractAsync("));
  });

  it("records what the bid answered after the transaction, and retries only the record", () => {
    const src = code(COMMIT);
    expect(src.indexOf("waitForTransactionReceipt(")).toBeLessThan(
      src.indexOf("recordBidBindingAction("),
    );
    // The retry sends no transaction: it calls the recording again and nothing else.
    expect(src).toContain("void record(");
    expect(src).toContain("unrecorded");
  });

  it("catches a dismissed wallet prompt instead of letting it reject", () => {
    expect(code(COMMIT)).toContain("deriveSecretOrRefusal(");
  });

  /**
   * F1, AT THE SHIPPED CALL SITE. `sealMatches` is only an invariant if the surface asks it in both
   * places: a disabled button is a rendering decision, and `send()` is the call that spends the
   * deposit. One without the other is a cleanup, which is what the defect was.
   */
  it("pins the commitment to its preimage in the gate and again in send", () => {
    const src = code(COMMIT);
    expect(src).toContain("sealMatches(");
    // In the gate's own expression. `sealIsForThisBid` also appears in the JSX that explains a
    // mismatch, so a check for the name anywhere in the file would survive the gate losing it.
    const gate = src.slice(src.indexOf("const canSend ="), src.indexOf("async function seal("));
    expect(gate).toContain("sealIsForThisBid &&");
    // Re-asserted inside send, after the gate and before anything is written to the chain. The
    // slice is BOUNDED at the next declaration: unbounded it ran to EOF, where any later use of
    // `sealMatches` in the JSX would have stood in for send() asking anything at all.
    const send = sendBody(src);
    expect(send).toContain("!sealMatches(saved, {");
    expect(send.indexOf("!sealMatches(saved, {")).toBeLessThan(send.indexOf("writeContractAsync("));
    // And the gate itself is re-asserted there too: send() is reachable from the retry paths.
    expect(send).toContain("mayOfferTransaction(mode, progress)");
  });

  /**
   * G1 (Critical). `writeContractAsync` with no `account` submits from the connector's ACTIVE
   * account at submit time, not from the address the bid was sealed for. Switching the wallet's
   * account while the confirmation dialog is open therefore sends the commitment under a different
   * `msg.sender` — F1's exact loss, in the one window `send()`'s guards and `ask()`'s clearing
   * cannot reach.
   *
   * Counted, not sought. A `toContain("account: address")` is satisfied by the first of four calls
   * and says nothing about the other three, so what is forbidden here is A WRITE WITH NO PINNED
   * ACCOUNT — which a fifth write added later inherits.
   */
  it("pins every chain write to the address the bid was sealed for", () => {
    const src = code(COMMIT);
    const calls = src.split("writeContractAsync({").slice(1);
    // Four today: placeOpenBid, commitBid, commitBidWithPermit and the approval.
    expect(calls.length).toBeGreaterThanOrEqual(4);
    const unpinned = calls
      .map((c) => c.slice(0, c.indexOf("});")))
      .filter((c) => !c.includes("account: address"))
      .map((c) => /functionName: "([^"]+)"/.exec(c)?.[1] ?? "a write with no functionName");
    expect(unpinned).toEqual([]);
  });

  /** F1's third part: a seal belonging to another account is not left on screen as if it were live. */
  it("drops the seal and the download when the connected account changes", () => {
    const src = code(COMMIT);
    const ask = src.slice(src.indexOf("const ask = useCallback"), src.indexOf("useEffect(() => {"));
    expect(ask).toContain("setSaved(null)");
    expect(ask).toContain("setFileDownloaded(false)");
    // And two fast account switches cannot land out of order: the answer to a request that has
    // been replaced is dropped rather than displayed beside a different address.
    expect(ask).toContain("if (token !== askToken.current) return;");
  });

  /** F2. The figures the commitment hides cannot be edited behind it. */
  it("freezes the price and the delivery once a commitment exists, and shows what was sealed", () => {
    const src = code(COMMIT);
    expect(src).toMatch(/id="price"[\s\S]{0,400}disabled=\{saved !== null\}/);
    expect(src).toMatch(/id="days"[\s\S]{0,400}disabled=\{saved !== null\}/);
    // The sealed figures are shown beside the hash, so the bid on screen is the bid that was sealed.
    expect(src).toContain("Sealed at");
    expect(src).toContain("saved.deliverySeconds");
  });

  /**
   * F3. `record()` runs AFTER the try that sends the transaction, so nothing it can throw renders
   * "Nothing was committed." over a deposit that has already been taken.
   */
  it("records what the bid answered outside the catch that reports nothing was committed", () => {
    const src = code(COMMIT);
    expect(sendBody(src)).toMatch(/\}\s*catch \(e\) \{[\s\S]*?\n\s*\}\n\s*await record\(txHash\);/);
    // And the recording's own failure is its own, caught where it happens — asserted on the USE,
    // inside `record()`, because the import at the top of the file satisfies the name alone.
    const record = src.slice(
      src.indexOf("async function record(txHash: Hex)"),
      src.indexOf('if (stage === "done"'),
    );
    expect(record).toContain("setMessage(RECORD_UNREACHABLE_SAY);");
  });

  /**
   * F7. The routing lived in `commitFunctionFor`, with a test, while the component branched inline
   * — so a change to the real branch left the suite green while a Safe was asked for a permit
   * signature it cannot produce.
   */
  it("routes the deposit through commitFunctionFor rather than branching on the wallet again", () => {
    const src = code(COMMIT);
    expect(src).toContain("commitFunctionFor({ mode, kind })");
    expect(src).toContain('route.functionName === "placeOpenBid"');
    expect(src).toContain('route.functionName === "commitBid"');
    // The permit is signed only where the route says one is part of the call.
    expect(src).toContain("route.permit");
    expect(src.indexOf("commitFunctionFor({ mode, kind })")).toBeLessThan(
      src.indexOf("signUsdcPermit("),
    );
  });

  /** F8. The server's instant, carried forward from when the server answered. */
  it("starts the clock when the wallet answer landed and not when the page was opened", () => {
    const src = code(COMMIT);
    expect(src).toContain("serverNow(");
    expect(src).toContain("setAnsweredAt(Date.now())");
    expect(src).not.toContain("Date.now() - mountedAt");
  });

  /**
   * F9. A download that did not happen leaves the gate shut.
   *
   * REPOINTED BY TASK 7, which merged the receipt into this file and so gave the three places that
   * write it one body to share. The rule is unchanged and so is the mutation that proves it; what
   * moved is where the `try` lives. The gate is now opened from the ANSWER that body returns rather
   * than from having called it, which is the same statement with the sentence in one place.
   */
  it("keeps the gate shut when the download throws", () => {
    const src = code(COMMIT);
    const write = src.slice(
      src.indexOf("function writeReceipt("),
      src.indexOf("async function send()"),
    );
    // The registry is PINNED and not merely present. R9 covers the field being dropped; a receipt
    // naming the WRONG contract is worse than one naming none, because the commitment then cannot
    // be recomputed and the file looks complete while being useless. `registry: USDC_ADDRESS` would
    // pass a check for the call alone, and USDC_ADDRESS is imported in this component already.
    expect(write).toContain("downloadBid(bidReceipt({ bid, registry, ...answered }))");
    expect(write).toContain("catch");
    expect(write).toContain("return DOWNLOAD_FAILED_SAY;");
    expect(write.indexOf("catch")).toBeLessThan(write.indexOf("return DOWNLOAD_FAILED_SAY;"));
    // And the gate is opened from that answer, never from the call having been made.
    const take = src.slice(src.indexOf("function take()"), src.indexOf("function takeExisting()"));
    expect(take).toContain("writeReceipt(saved");
    expect(take).toContain("setFileDownloaded(failed === null)");
    expect(take).not.toContain("setFileDownloaded(true)");
    // AND IT SAYS WHY. The only thing the gate's caller says is the sentence the write reported, so
    // a blocked download cannot leave the commit button disabled with nothing on screen explaining
    // it — which is a bidder stuck, with a readable price and no way to learn what is wrong. The
    // whole call and not the name: `setMessage(undefined)` would satisfy a check for `setMessage(`.
    expect(take.match(/setMessage\([^)]*\)/g)).toEqual(["setMessage(failed ?? undefined)"]);
  });

  /**
   * TASK 7. The gate's download is the merged artifact, and it is offered again afterwards.
   *
   * The one way the receipt could silently break Task 5 is by writing the file somewhere other
   * than where the gate is watching, so the gate's own function is the one checked here.
   */
  it("downloads the receipt at the gate, and offers the same bytes again after the commit", () => {
    const src = code(COMMIT);
    const take = src.slice(src.indexOf("function take()"), src.indexOf("function takeExisting()"));
    expect(take).toContain("writeReceipt(saved, { manifestRoot, termsHash })");
    // The earlier visit's record states neither, because a pack amended since would put a root in
    // the file that the bid never priced.
    const existing = src.slice(
      src.indexOf("function takeExisting()"),
      src.indexOf("function takeAgain()"),
    );
    expect(existing).toContain("manifestRoot: null, termsHash: null");
    // The re-offer: the same builder over the same record, and its failure in its own slot so a
    // blocked download cannot erase the reason the bid was not recorded.
    const again = src.slice(
      src.indexOf("function takeAgain()"),
      src.indexOf("function discardSeal()"),
    );
    expect(again).toContain("writeReceipt(saved, { manifestRoot, termsHash })");
    expect(again).toContain("setReoffered(");
    expect(again).not.toContain("setMessage(");
    expect(src).toContain("{SAME_FILE_AGAIN_SAY}");
    expect(src).toContain("{fileAgain()}");
  });

  /** F10. Sealing again over a live commitment destroys one of its two recoveries. */
  it("reads the bid this browser already holds before offering to seal another", () => {
    const src = code(COMMIT);
    // The whole call, not the name: "downloadBid(" contains "loadBid(", so the short form is
    // satisfied by the download this component has called all along.
    expect(src).toContain("loadBid(chainId, rfqId, address)");
    // The use and not the name: the import at the top of the file satisfies the name on its own.
    expect(src).toContain("{EXISTING_SEAL_SAY}");
    expect(EXISTING_SEAL_SAY).toBe(
      "This browser already holds a sealed bid for this tender from this wallet. If it was committed, that commitment is the live one and the file you downloaded for it is its recovery. Sealing again replaces this browser's copy with a new secret, which leaves the committed bid recoverable only from the file you already have — so download that file, or be sure the bid was never committed, before you seal again.",
    );
  });

  /**
   * G2. F2's frozen inputs told the bidder to "seal again to bid a different price", and sealing
   * again re-sealed the same frozen figures: `setSaved(null)` existed in exactly one place, inside
   * `ask()`, so the only escapes were a reload or switching the wallet's account away and back.
   * The instruction on screen could not be followed.
   */
  it("offers a way out of a seal at the wrong price, and takes it away once the bid is on chain", () => {
    const src = code(COMMIT);
    expect(src).toContain("{DISCARD_SEAL_SAY}");
    const discard = src.slice(
      src.indexOf("function discardSeal()"),
      src.indexOf("async function send()"),
    );
    expect(discard).toContain("setSaved(null)");
    expect(discard).toContain("setFileDownloaded(false)");
    // NOT ONCE THE BID IS COMMITTED. `saved` is then the local record of a live commitment and one
    // of its two recoveries, and clearing it is the harm F10 exists to prevent. Guarded in the
    // function and not only in the render, for the reason F1's invariant is: a button that is not
    // drawn is a rendering decision.
    // NOR ONCE IT HAS BEEN SENT, which is a weaker and earlier fact than committed. `committed` is
    // set from a successful receipt, so a commitment mined while the receipt wait throws left the
    // panel saying "Nothing was committed." over a live bid with the discard button drawn above it.
    // Discard then, re-seal, and `saveBid` overwrites this browser's copy of the live commitment's
    // secret, leaving the downloaded file as its only recovery.
    expect(discard).toContain("if (committed || sent) return;");
    expect(src).toMatch(/committed === undefined && sent === undefined[\s\S]{0,600}DISCARD_SEAL_SAY/);
    expect(src).toContain("{SEAL_COMMITTED_SAY}");
    // And the hash is held before the receipt is waited for, because that is what makes `sent` true
    // in the window the guard exists for.
    const body = sendBody(src);
    expect(body.indexOf("setSent(txHash)")).toBeGreaterThan(-1);
    expect(body.indexOf("setSent(txHash)")).toBeLessThan(body.indexOf("waitForTransactionReceipt"));
    // And the hint names the control rather than the seal buttons, which could not do it.
    expect(src).not.toContain("seal again to bid a different price");
    expect(DISCARD_SEAL_SAY).toBe(
      "Discarding this seal lets the price and the delivery be typed and sealed again, and closes the download gate until the new file has been taken. It sends nothing, spends nothing and does not reach the chain: a commitment already sent cannot be withdrawn. It does not delete this browser's stored copy of the old secret either — sealing again is what replaces that — so if a commitment was sent, keep its reveal file and do not seal again.",
    );
    expect(SEAL_COMMITTED_SAY).toBe(
      "This commitment has been sent, so the seal can no longer be discarded. The record of it in this browser and the reveal file you downloaded are the only two things that can reveal this bid, and a sealed bid that is never revealed forfeits its deposit.",
    );
  });
});

/**
 * F-1. "NOTHING WAS COMMITTED." OVER A COMMITMENT THAT MAY BE LIVE.
 *
 * `setSent` is called BEFORE the receipt is waited for, precisely because a commitment may exist
 * from that moment on. The receipt read failing then landed in the same catch as a transaction that
 * reverted, so the panel asserted that nothing was committed while the component was holding the
 * hash — and the only live controls were the seal buttons, which replace this browser's copy of the
 * secret for what may be a live commitment. A bidder who read that sentence and stopped forfeited
 * the deposit at the reveal deadline.
 *
 * There was no test here to see it: `test/bidSurface.test.ts` asserted the discard control and the
 * `setSent` ordering, and nothing asserted the sentence.
 */
describe("the transaction this page lost track of", () => {
  it("never says nothing was committed while it is holding a transaction hash", () => {
    const src = code(COMMIT);
    // The denial is gated on there being NO hash, which is the only state it is true of.
    expect(src).toContain('{stage === "failed" && sent === undefined && (');
    expect(src).toContain("<b>Nothing was committed.</b>");
    const denial = src.slice(
      src.indexOf('{stage === "failed" && sent === undefined && ('),
      src.indexOf("<b>Nothing was committed.</b>"),
    );
    // Nothing between the guard and the sentence re-opens it for a state that has a hash.
    expect(denial).not.toContain("sent !== undefined");
  });

  it("holds a receipt it could not read apart from a transaction that reverted", () => {
    const src = code(COMMIT);
    const send = sendBody(src);
    // The receipt read is its own try, so its failure is its own state and not the catch that
    // reports a transaction failing. Both halves: the state it reaches, and the fact that the only
    // thing the outer catch can still see after a hash exists is an UNSUCCESSFUL receipt.
    expect(send).toContain('setStage("unconfirmed");');
    expect(send.indexOf("setSent(txHash);")).toBeLessThan(send.indexOf('setStage("unconfirmed");'));
    expect(send.indexOf('setStage("unconfirmed");')).toBeLessThan(
      send.indexOf('throw new Error("the transaction reverted")'),
    );
    // And the two states say different things, neither claiming the other's outcome.
    // Each branched on `sealed` since N-2, so the names are asserted through the branch.
    expect(src).toContain("COMMIT_UNCONFIRMED_SAY : OPEN_UNCONFIRMED_SAY}");
    expect(src).toContain("COMMIT_REVERTED_SAY : OPEN_REVERTED_SAY}");
  });

  it("offers the chain and the file, and not the seal, to a bidder whose fate is unknown", () => {
    const src = code(COMMIT);
    const panel = src.slice(
      src.indexOf('if (stage === "unconfirmed") {'),
      src.indexOf("return (\n    <div className=\"grid\">"),
    );
    // The hash is RENDERED, which is the fact the old state held and never showed.
    expect(panel).toContain('<span className="mono-sm">{sent}</span>');
    // The question, and the file. `recheck` ends in `record`, which is the retry the old state had
    // no path to at all.
    expect(panel).toContain("void recheck(sent)");
    expect(panel).toContain("{RECHECK_SENDS_NOTHING_SAY}");
    expect(panel).toContain("{fileAgain()}");
    // And NOT the seal, which is the control that could cost the deposit here.
    expect(panel).not.toContain('seal("random")');
    expect(panel).not.toContain('seal("signature")');
    // It is an early return, so the main render's seal buttons are not reachable in this state.
    expect(src.indexOf('if (stage === "unconfirmed") {')).toBeLessThan(
      src.indexOf('seal("random")'),
    );
  });

  /**
   * N-1. `describeTxError` PUT THE F-1 DEFECT BACK ONTO THE F-1 PANEL.
   *
   * A viem receipt timeout, an HTTP transport failure and a 429 all three come back from it as
   * "Could not reach an Arc node, so nothing was submitted" — asserted two lines under the sentence
   * saying the deposit may be live, and phrased as a conclusion with an instruction. Every network
   * branch of that helper ends in a claim about submission, and submission is the one thing this
   * state knows happened: the wallet returned a hash.
   */
  it("describes a receipt it could not read without claiming anything about submission", () => {
    const src = code(COMMIT);
    const owner = src.slice(
      src.indexOf("function receiptUnreadable("),
      src.indexOf("async function recheck("),
    );
    expect(owner).toContain("setMessage(RECEIPT_UNREADABLE_SAY)");
    expect(owner).not.toContain("describeTxError");
    // Both places that meet an unreadable receipt go through that one owner, so neither can reach
    // the helper directly and the sentence has one home.
    const send = sendBody(src);
    const unreadable = send.slice(
      send.indexOf("} catch (e) {"),
      send.indexOf('setStage("unconfirmed");'),
    );
    expect(unreadable).toContain("receiptUnreadable(e);");
    expect(unreadable).not.toContain("describeTxError");
    const recheck = src.slice(
      src.indexOf("async function recheck(txHash: Hex)"),
      src.indexOf("async function allow()"),
    );
    expect(recheck).toContain("receiptUnreadable(e);");
    expect(recheck).not.toContain("describeTxError");
    // And the sentence makes no claim either way about what the transaction did.
    const say = declaredSay(src, "RECEIPT_UNREADABLE_SAY");
    for (const claim of ["nothing was submitted", "nothing was sent", "was not submitted"]) {
      expect(say).not.toContain(claim);
    }
  });

  /**
   * N-2. BOTH OF THESE STATES ARE REACHABLE VIA `placeOpenBid`, where there is no commitment, no
   * salt, no file and no reveal — `SealedBid.placeOpenBid` sets `revealed = true` — and no seal
   * control anywhere, because the seal block is `{sealed && …}` and `fileAgain()` returns null. The
   * sealed wording therefore named a control that does not exist and stated something false. Every
   * neighbouring panel branches on `sealed`; these did not.
   */
  it("says what is true of an open bid, which has no secret and nothing to reveal", () => {
    const src = code(COMMIT);
    expect(src).toContain("{sealed ? COMMIT_UNCONFIRMED_SAY : OPEN_UNCONFIRMED_SAY}");
    expect(src).toContain("{sealed ? COMMIT_REVERTED_SAY : OPEN_REVERTED_SAY}");
    // The open wording claims no forfeiture and names no sealing, because neither exists for a bid
    // whose price went on chain in the clear and which the registry already counts as revealed.
    for (const name of ["OPEN_UNCONFIRMED_SAY", "OPEN_REVERTED_SAY"]) {
      const say = declaredSay(src, name);
      expect(say).not.toContain("forfeit");
      expect(say).not.toContain("sealing");
      expect(say).not.toContain("commitment");
    }
    // And the sealed wording still carries both, so the branch cannot be collapsed onto the open
    // sentence and left green.
    expect(declaredSay(src, "COMMIT_UNCONFIRMED_SAY")).toContain("forfeits that deposit");
    expect(declaredSay(src, "COMMIT_REVERTED_SAY")).toContain("the secret this browser holds");
  });

  /**
   * N-4. `SEAL_COMMITTED_SAY` says a sealed bid that is never revealed forfeits its deposit. It
   * stood on the same screen as the reverted sentence's "nothing was committed… the deposit was not
   * taken": two sentences disagreeing about whether a deposit exists.
   */
  it("warns about an unrevealed deposit only where a commitment was confirmed", () => {
    const src = code(COMMIT);
    const open = "committed !== undefined ? (";
    expect(src).toContain(open);
    const guard = src.slice(src.indexOf(open) + open.length, src.indexOf("{SEAL_COMMITTED_SAY}"));
    // Nothing between that guard and the sentence, so no other branch can reach it.
    expect(guard).not.toContain("?");
    expect(guard).not.toContain(" : ");
    expect(guard.length).toBeLessThan(80);
  });

  it("reaches the recording through the answer and not beside the question", () => {
    const src = code(COMMIT);
    const recheck = src.slice(
      src.indexOf("async function recheck(txHash: Hex)"),
      src.indexOf("async function allow()"),
    );
    // On success it goes on to the recording the lost path never reached.
    expect(recheck).toContain("setCommitted({ txHash });");
    expect(recheck).toContain("await record(txHash);");
    expect(recheck.indexOf("setCommitted({ txHash });")).toBeLessThan(
      recheck.indexOf("await record(txHash);"),
    );
    // `bid_bindings` has no path to withdraw a row, so no binding is written for a transaction
    // nobody has established the fate of: the panel offers no bare record at all.
    const panel = src.slice(
      src.indexOf('if (stage === "unconfirmed") {'),
      src.indexOf("return (\n    <div className=\"grid\">"),
    );
    expect(panel).not.toContain("void record(");
  });
});

describe("the server's own refusals, where a driver's words are not the bidder's", () => {
  /**
   * F4. `asBidBindingError` deliberately rethrows what it does not recognise — a dropped
   * connection, a statement timeout — so `e.message` put raw driver text on a bidder's screen and
   * made this layer's own sentence unreachable.
   */
  it("shows the layer's own sentence unless the database said something it meant for a reader", () => {
    const src = code(ACTIONS);
    expect(src).toContain("e instanceof BidBindingError");
    expect(src).toContain("BINDING_NOT_STORED_SAY");
    expect(src).not.toMatch(/say: e instanceof Error \? e\.message/);
  });

  /**
   * F5. The platform fee is part of the terms the bidder accepts and part of `terms_hash`, and
   * `getPlatformFeeBps` answers 0 on a failed read. A tender whose fee could not be read is a
   * tender whose terms are not known, which is a refusal and not a zero.
   */
  it("refuses the tender when the platform fee cannot be read, rather than calling it zero", () => {
    const src = code("lib/v2/bidTender.ts");
    expect(src).not.toContain("getPlatformFeeBps(");
    // Inside `readBidTender`'s own try, between it and the refusal that try answers with.
    const body = src.slice(src.indexOf("export async function readBidTender"));
    const guarded = body.slice(body.indexOf("try {"), body.indexOf("TENDER_UNREADABLE_SAY"));
    expect(guarded).toContain('functionName: "platformFeeBP"');
  });

  it("says, in its own sentence, that the recording could not be reached", () => {
    expect(RECORD_UNREACHABLE_SAY).toBe(
      "What your bid answered could not be sent to this workspace at all, so only the commitment on chain says the bid exists. The bid itself is unaffected and the deposit has been taken; this can be retried, and it sends no transaction.",
    );
  });

  /**
   * The Safe panel's own sentence, held to the literal it is written out as here, because it is the
   * Safe bidder's whole account of what they are holding. It used to end "the file you download is
   * the only thing that can reveal it", which is the same overstatement `WARN_SAFE_SECRET` was
   * corrected for: this browser's record can reveal it too, right up until the browser is gone.
   * Saying otherwise invites a bidder to test the claim by losing the file.
   */
  it("tells a Safe bidder what the browser's copy is worth, without overstating the file's", () => {
    // Read out of the declaration, not searched for: `toContain` here was satisfied by anything
    // APPENDED to this sentence, which is how the five sentences below were found unguarded.
    expect(declaredSay(code(COMMIT), "SAFE_CANNOT_SIGN_SAY")).toBe(
      writtenSay("SAFE_CANNOT_SIGN_SAY"),
    );
  });
});

/**
 * The commit surface's own fixed sentences, written out.
 *
 * FOUR OF THESE WERE EXPORTED AND ASSERTED BY NOTHING. Task 6's reviewer found four sentences on
 * the reveal surface asserted by no test; fixing that turned up the same gap here, and Task 6 was
 * told not to touch this file. It is a drift lock and not a correctness check — an equally wrong
 * sentence written into both places would pass it — and it is still worth having, because
 * `SAFE_CANNOT_SIGN_SAY` has already been rewritten once on this branch for saying something false.
 *
 * Asserted against the source text and not against an import, because this is a client component
 * that pulls in wagmi and React and cannot be imported into this suite. Each is checked where it is
 * USED as well as where it is written, so a sentence nobody shows cannot pass.
 *
 * AND READ OUT OF THE DECLARATION RATHER THAN SEARCHED FOR IN THE FILE. `toContain` on the sentence
 * is satisfied by an APPENDED clause, because the original stays a substring of the longer one —
 * five rewording mutations landed against exactly that and came back green. `declaredSay` is the
 * branch's one reader for that, in `test/sentenceRoster.ts` beside the roster shape.
 */
/**
 * EVERY SENTENCE THIS COMPONENT EXPORTS, PAIRED WITH THE LITERAL IT IS WRITTEN OUT AS.
 *
 * Pairs and not two lists. A bare list of names next to literals held elsewhere asserts "the
 * declared set equals a hand-maintained list of names", which is not the same claim as "every
 * sentence has a literal somewhere" — the two can drift apart, and a name could be deleted from one
 * and survive in the other. `test/bidReveal.test.ts` carries pairs for this reason; so does this.
 *
 * The literal is written out HERE, exactly once, and each sentence's own test below reads its
 * declaration off disk and compares it against this row — so a test still fails on its own, by
 * name, and the thing it compares against is a literal somebody typed out rather than the file
 * agreeing with itself.
 */
const COMMIT_SAYS: ReadonlyArray<readonly [string, string]> = [
  [
    "SAFE_CANNOT_SIGN_SAY",
    "A company Safe cannot derive this secret: its signature is assembled from its owners' and is not the same twice, so the same message would not give the same secret twice. This bid takes a random secret instead. This browser holds a copy of it, but that copy dies with the browser — the file you download is the only one that outlives this device, so keep it as your company's own copy.",
  ],
  [
    "NO_PACK_TO_RECORD_SAY",
    "This tender has published no document pack, so there is no version for the bid to be recorded against. The commitment on chain is the whole of the bid.",
  ],
  [
    "ALLOWANCE_FIRST_SAY",
    "This path cannot use a permit signature, so the deposit needs an allowance first: that is two transactions, an approval and then the bid.",
  ],
  [
    "CONNECT_TO_BID_SAY",
    "Connect the wallet you are bidding from. The seat on this tender and the deposit belong to the address that commits, so what may be bid is decided about that address and not about your sign-in.",
  ],
  [
    "CHECKING_WALLET_SAY",
    "Checking what your company has recorded about this wallet, and whether it may commit a bid.",
  ],
  [
    "SAME_FILE_AGAIN_SAY",
    "The same file, byte for byte: this writes out the receipt you downloaded before committing, from the record this browser still holds. It sends no transaction and spends nothing.",
  ],
  [
    "COMMIT_UNCONFIRMED_SAY",
    "Your wallet submitted this transaction and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it. If it landed, the deposit has been taken and the commitment is live, and a sealed bid that is never revealed forfeits that deposit to the buyer. If it did not, nothing has been committed and nothing has been spent. Either way this browser's copy of the secret and the file you downloaded are what can reveal the bid, and sealing this bid again would replace that copy.",
  ],
  [
    "COMMIT_REVERTED_SAY",
    "The transaction was mined and reverted, so nothing was committed: the registry holds no commitment from this bid and the deposit was not taken. The gas it cost is spent. Your seal is unchanged and the secret this browser holds is still the secret for it.",
  ],
  [
    "RECHECK_SENDS_NOTHING_SAY",
    "Reading the chain again sends no transaction and spends nothing: it asks the registry what became of the hash above. If it landed, this also writes down which document version you priced and which terms you accepted.",
  ],
  [
    "RECORD_SENDS_NOTHING_SAY",
    "This sends no transaction and spends nothing: it only writes down what the bid answered.",
  ],
  [
    "OPEN_UNCONFIRMED_SAY",
    "Your wallet submitted this transaction and returned its hash, so that transaction exists — what failed is this page reading its receipt. Until the chain is asked again this page cannot say what became of it. If it landed, the deposit has been taken and your price and delivery time are on the registry in the clear, where the buyer can already see them. If it did not, nothing has been placed and nothing has been spent. An open bid keeps no secret and needs no reveal, so there is nothing to lose here but the answer.",
  ],
  [
    "OPEN_REVERTED_SAY",
    "The transaction was mined and reverted, so nothing was placed: the registry holds no bid from this address and the deposit was not taken. The gas it cost is spent. An open bid keeps no secret, so the price and the delivery time above are the whole of what placing it again needs.",
  ],
  [
    "RECEIPT_UNREADABLE_SAY",
    "What failed is reading this transaction's receipt — a timeout, a dropped connection, or a node that would not answer. That is a statement about this page's reading and not about the transaction: it was already submitted and its hash is above. Reading the chain again is what settles what became of it.",
  ],
];

/** The literal one named sentence is written out as, or a failure naming the row that is missing. */
const writtenSay = (name: string): string => {
  const row = COMMIT_SAYS.find(([n]) => n === name);
  expect(row, `no written-out literal for ${name}`).toBeDefined();
  return (row as readonly [string, string])[1];
};

describe("the sentences the commit surface writes down and shows", () => {
  /**
   * AND THE LIST IS THE WHOLE LIST, which is the part that keeps this closed. Four of this file's
   * sentences reached a bidder's screen with no test anywhere, and the answer to that is not six
   * more assertions — six assertions do not notice a seventh sentence. `test/bidReveal.test.ts`
   * added the same count for the same reason, after five of its own lost theirs.
   */
  it("holds a written-out literal for every sentence this surface exports", () => {
    // The universe is read with the BRANCH'S ONE roster shape, imported rather than written again
    // here. The first version of this test wrote its own `([A-Z0-9_]+_SAY) =$`, which is the
    // one-line-blind form that the commit before this task had just replaced in the reveal test for
    // exactly that reason: a sentence declared on one line matched nothing and was invisible.
    const src = code(COMMIT);
    expect([...sentencesIn(read(COMMIT))].sort()).toEqual(
      COMMIT_SAYS.map(([name]) => name).sort(),
    );
    // AND THE COMPARISON IS LOOP-DRIVEN, which is what makes the test's own title true. Matching the
    // declared NAMES against a hand-maintained list says nothing about any literal: a seventh
    // sentence could be added here with a row and a wrong literal and this stayed green, because the
    // only comparisons lived in the six hand-written tests below. `test/bidReveal.test.ts` escapes
    // that by looping, so this loops.
    for (const [name, written] of COMMIT_SAYS) {
      expect(declaredSay(src, name), name).toBe(written);
    }
  });

  it("says, in its own sentence, that there is no published pack to record the bid against", () => {
    const src = code(COMMIT);
    expect(declaredSay(src, "NO_PACK_TO_RECORD_SAY")).toBe(writtenSay("NO_PACK_TO_RECORD_SAY"));
    expect(src).toContain("setMessage(NO_PACK_TO_RECORD_SAY)");
  });

  it("says, in its own sentence, that a path with no permit needs an allowance first", () => {
    const src = code(COMMIT);
    expect(declaredSay(src, "ALLOWANCE_FIRST_SAY")).toBe(writtenSay("ALLOWANCE_FIRST_SAY"));
    // Shown from the same routing the transaction takes, so the notice and the call cannot disagree.
    expect(src).toContain("{ALLOWANCE_FIRST_SAY}");
    expect(src).toContain("!route.permit &&");
  });

  it("says, in its own sentence, that the bidding wallet and not the sign-in decides", () => {
    const src = code(COMMIT);
    expect(declaredSay(src, "CONNECT_TO_BID_SAY")).toBe(writtenSay("CONNECT_TO_BID_SAY"));
    expect(src).toContain("{CONNECT_TO_BID_SAY}");
  });

  it("says, in its own sentence, what it is doing while the wallet is being checked", () => {
    const src = code(COMMIT);
    expect(declaredSay(src, "CHECKING_WALLET_SAY")).toBe(writtenSay("CHECKING_WALLET_SAY"));
    expect(src).toContain("{CHECKING_WALLET_SAY}");
  });

  /**
   * TASK 7. The re-offer's own sentence. It claims two things that must both stay true: that the
   * bytes are the same ones, which `bidReceipt` being a pure function of the record is what makes
   * true, and that nothing is sent, which is why it may be drawn beside a live commitment at all.
   */
  it("says, in its own sentence, that the file offered after the commit is the same file", () => {
    const src = code(COMMIT);
    expect(declaredSay(src, "SAME_FILE_AGAIN_SAY")).toBe(writtenSay("SAME_FILE_AGAIN_SAY"));
    expect(src).toContain("{SAME_FILE_AGAIN_SAY}");
  });
});

describe("the request page offers the bid", () => {
  it("offers the link on the request page to a participant and not to the owner", () => {
    const src = code(REQUEST_PAGE);
    expect(src).toContain("/bid`");
    const guard = src.slice(0, src.indexOf("/bid`"));
    // The last condition opened before the link is the participant's, not the owner's.
    expect(guard).toMatch(/\{!isOwner && chainLinks\.length > 0 && \(/);
    expect(guard).not.toMatch(/\{canPublish && [^}]*\/bid/);
  });
});
