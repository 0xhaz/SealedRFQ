import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
  PRICE_REFUSALS,
  REASONS_WITHOUT_BIDDER,
  SECRET_DISMISSED,
  type TenderFacts,
  type SignerRowFacts,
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

  it("collapses lapsed into never-nominated if the lapsed row is filtered out first", () => {
    // Not a property of the code: a demonstration of why the rows are passed whole. The caller that
    // pre-filters gets the wrong one of these two answers and nothing tells it so.
    const expired = live({ expiresAt: "2026-01-01T00:00:00Z" });
    const whole = authorityBeforePrice({
      nominated: [expired],
      bidder: BIDDER,
      currency: "USDC",
      now: NOW,
    });
    const prefiltered = authorityBeforePrice({
      nominated: [expired].filter((s) => !s.expiresAt),
      bidder: BIDDER,
      currency: "USDC",
      now: NOW,
    });
    expect(whole).toEqual({ may: false, say: BID_AUTHORITY_LAPSED });
    expect(prefiltered).toEqual({ may: true });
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

  it("shows an open bid no secret machinery at all", () => {
    const src = code(COMMIT);
    // Every piece of the sealed path is reached only when the mode is sealed.
    expect(src).toContain('sealed = mode === "sealed"');
    expect(src).toMatch(/sealed && /);
  });

  it("catches a dismissed wallet prompt instead of letting it reject", () => {
    expect(code(COMMIT)).toContain("deriveSecretOrRefusal(");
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
