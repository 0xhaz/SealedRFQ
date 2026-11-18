import { describe, expect, it } from "vitest";
import { PHASES } from "../lib/rfq";
import { type BidContext, bidEligibility } from "../lib/v2/bidEligibility";

// Sentences are written out, not imported: an imported constant only proves the module agrees with itself.
const S = {
  owner: "This is your own company's tender, and a buyer cannot bid on its own tender.",
  participant:
    "Your company has not registered to take part in this tender. Register first, then come back to bid.",
  phase: "This tender is no longer in its bidding phase, so it is not accepting bids.",
  qualified:
    "Your company has not yet proved the qualification this tender asks for. Prove it, then come back to bid.",
  seat: "Your company's one seat on this tender is held by a colleague's wallet. Bid from that wallet, because a second wallet cannot take the seat.",
  unlinked:
    "The wallet you are bidding from is not linked to your company. Link it in your company's wallet settings, then bid.",
  unchecked:
    "We could not check which wallet your company has linked, so we have not let the bid go ahead. Try again in a moment.",
  unack:
    "You have not acknowledged the tender's latest documents. Read and acknowledge them, then bid.",
  unreadable:
    "The document version you acknowledged does not match the tender's published versions, so we cannot tell what your bid would answer. Acknowledge the documents again.",
  proposal:
    "This tender asks for a proposal document and none is attached to your bid. Attach your proposal, then bid.",
  authority: "Ask an administrator to widen your band.",
};
const W = {
  stale:
    "You acknowledged an earlier version of the tender documents, and a newer one has been published. You may still bid, but the buyer will see that it was priced against the earlier version and decide what that means.",
  safe: "Your bidding wallet is a company Safe, and a Safe cannot reproduce the secret that seals this bid. Nothing else can either: the secret for a Safe is random, so the only copies of it are this browser's own record and the file you download — and the browser's copy dies with the browser, so the file is the only copy that outlives this device. Keep it where your company can still reach it after the person who bid has gone, because without it this bid cannot be revealed and the deposit is lost.",
};

const ok: BidContext = {
  isOwner: false,
  isParticipant: true,
  phase: "Bidding",
  bidMode: "sealed",
  acknowledgedOrdinal: 2,
  latestOrdinal: 2,
  qualified: true,
  seatHolder: "this-wallet",
  bidderWalletKind: "eoa",
  requiresProposal: false,
  hasProposal: false,
  authority: { may: true },
};
const with_ = (o: Partial<BidContext>): BidContext => ({ ...ok, ...o });
const refusal = (o: Partial<BidContext>) => {
  const r = bidEligibility(with_(o));
  if (r.can) throw new Error("expected a refusal");
  return r;
};

describe("bidEligibility", () => {
  it("allows a fully eligible bidder with no warnings", () => {
    expect(bidEligibility(ok)).toEqual({ can: true, warnings: [] });
  });

  it("refuses the buyer's own organisation, because a buyer cannot bid on itself", () => {
    expect(refusal({ isOwner: true })).toEqual({ can: false, because: "owner", say: S.owner });
  });
  it("refuses an organisation that is not a participant", () => {
    expect(refusal({ isParticipant: false })).toEqual({
      can: false,
      because: "not-participant",
      say: S.participant,
    });
  });
  it("refuses once bidding has closed, naming the phase rather than the clock", () => {
    expect(refusal({ phase: "Reveal" })).toEqual({ can: false, because: "phase", say: S.phase });
  });
  it("accepts only the Bidding phase: every other phase refuses with the phase sentence", () => {
    for (const phase of PHASES) {
      if (phase === "Bidding") expect(bidEligibility(with_({ phase })).can).toBe(true);
      else expect(refusal({ phase })).toEqual({ can: false, because: "phase", say: S.phase });
    }
  });
  it("puts an impossible acknowledgement ahead of a missing proposal", () => {
    // Order is deliberate: see the comment in bidEligibility.ts.
    expect(
      refusal({ acknowledgedOrdinal: 5, latestOrdinal: 2, requiresProposal: true, hasProposal: false })
        .because,
    ).toBe("pack-unreadable");
  });
  it("refuses an unqualified organisation", () => {
    expect(refusal({ qualified: false })).toEqual({
      can: false,
      because: "not-qualified",
      say: S.qualified,
    });
  });
  it("refuses when the seat is held by a colleague's wallet, naming the seat and not a chain error", () => {
    expect(refusal({ seatHolder: "colleague" })).toEqual({
      can: false,
      because: "seat-held-by-colleague",
      say: S.seat,
    });
  });
  it("refuses an unlinked wallet, and a wallet that could not be checked, with different words", () => {
    expect(refusal({ bidderWalletKind: "unlinked" }).say).toBe(S.unlinked);
    expect(refusal({ bidderWalletKind: "unknown" }).say).toBe(S.unchecked);
  });
  it("refuses an RFP with no proposal attached, naming the document", () => {
    expect(refusal({ requiresProposal: true, hasProposal: false })).toEqual({
      can: false,
      because: "proposal-missing",
      say: S.proposal,
    });
    expect(bidEligibility(with_({ requiresProposal: true, hasProposal: true })).can).toBe(true);
    expect(bidEligibility(with_({ requiresProposal: false, hasProposal: false })).can).toBe(true);
  });
  it("refuses an unacknowledged latest pack version", () => {
    expect(refusal({ acknowledgedOrdinal: null })).toEqual({
      can: false,
      because: "pack-unacknowledged",
      say: S.unack,
    });
  });
  it("lets a tender with no pack through, since there is nothing to acknowledge", () => {
    expect(bidEligibility(with_({ latestOrdinal: null, acknowledgedOrdinal: null }))).toEqual({
      can: true,
      warnings: [],
    });
  });
  it("refuses an acknowledgement newer than anything published, because it answers nothing we know", () => {
    expect(refusal({ acknowledgedOrdinal: 5, latestOrdinal: 2 })).toEqual({
      can: false,
      because: "pack-unreadable",
      say: S.unreadable,
    });
  });
  it("WARNS rather than refuses when the acknowledged version is superseded", () => {
    // Review Focus 3: a stale bid is the buyer's decision at opening, not ours to refuse.
    expect(bidEligibility(with_({ acknowledgedOrdinal: 1, latestOrdinal: 2 }))).toEqual({
      can: true,
      warnings: [W.stale],
    });
  });
  it("refuses with the authority's own sentence, passed through unchanged", () => {
    expect(refusal({ authority: { may: false, say: S.authority } })).toEqual({
      can: false,
      because: "authority",
      say: S.authority,
    });
  });
  it("WARNS that a Safe's secret cannot be regenerated, and does not refuse", () => {
    expect(bidEligibility(with_({ bidderWalletKind: "contract" }))).toEqual({
      can: true,
      warnings: [W.safe],
    });
  });
  it("requires no salt machinery at all in open bid mode", () => {
    expect(bidEligibility(with_({ bidMode: "open", bidderWalletKind: "contract" }))).toEqual({
      can: true,
      warnings: [],
    });
  });
  it("carries both warnings together when both apply", () => {
    expect(
      bidEligibility(with_({ acknowledgedOrdinal: 1, bidderWalletKind: "contract" })),
    ).toEqual({ can: true, warnings: [W.stale, W.safe] });
  });

  it("orders refusals: owner, participant, phase, then what a supplier can fix before authority", () => {
    const all = {
      isOwner: true,
      isParticipant: false,
      phase: "Reveal" as const,
      qualified: false,
      seatHolder: "colleague" as const,
      bidderWalletKind: "unlinked" as const,
      acknowledgedOrdinal: null,
      requiresProposal: true,
      authority: { may: false as const, say: S.authority },
    };
    expect(refusal(all).because).toBe("owner");
    expect(refusal({ ...all, isOwner: false }).because).toBe("not-participant");
    expect(refusal({ ...all, isOwner: false, isParticipant: true }).because).toBe("phase");
    const fixable = { ...all, isOwner: false, isParticipant: true, phase: "Bidding" as const };
    expect(refusal(fixable).because).toBe("not-qualified");
    expect(refusal({ ...fixable, qualified: true }).because).toBe("seat-held-by-colleague");
    expect(refusal({ ...fixable, qualified: true, seatHolder: "this-wallet" }).because).toBe(
      "wallet-unlinked",
    );
    const w = { ...fixable, qualified: true, seatHolder: "this-wallet" as const, bidderWalletKind: "eoa" as const };
    expect(refusal(w).because).toBe("pack-unacknowledged");
    expect(refusal({ ...w, acknowledgedOrdinal: 2 }).because).toBe("proposal-missing");
    expect(refusal({ ...w, acknowledgedOrdinal: 2, requiresProposal: false }).because).toBe(
      "authority",
    );
  });

  it("gives every refusal and every warning its own distinct sentence", () => {
    const all = [...Object.values(S), ...Object.values(W)];
    expect(new Set(all).size).toBe(all.length);
  });
});
