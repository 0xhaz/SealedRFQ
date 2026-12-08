import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The quality envelope on the surface: that it loads, that the seal is claimed honestly, and that
 * attaching a proposal cannot succeed without sealing it.
 *
 * THE DEFECT THIS WORK CLOSED WAS A FALSE CLAIM IN A COMMENT. `attachProposalAction` said the
 * proposal "is sealed until sub-project 2's named unseal" while `documents_owner_or_buyer` admitted
 * `app.owns_request(request_id)` — so the buyer could read every bidder's proposal from the moment
 * it was uploaded, during the bidding window, before any reveal. The policy was correct for what
 * 0002 wrote it for; a sealed bid's proposal inherited it by sharing a table.
 *
 * `packages/db/test/qualityEnvelope.test.ts` TESTS THE SEAL ITSELF, against a real Postgres, because
 * the seal IS the policy and a mock passes with it deleted. This file is about the surface: that the
 * write path registers the envelope, and that no copy here overstates what the seal is.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const BID_ACTIONS = "app/app/[org]/requests/[id]/bid/actions.ts";
/*
 * The refusals left `actions.ts` because it is `"use server"`, and such a module may export only
 * async functions — Next treats any other export as the module having NO exports, which is how a
 * build error survived a clean `tsc`. The action still reaches `registerProposal` and still returns
 * `NOT_SEALED_SAY`; the sentence itself is now declared next door.
 */
const BID_SAYS = "app/app/[org]/requests/[id]/bid/says.ts";
const ENVELOPE_ACTIONS = "app/app/[org]/requests/[id]/opening/envelopeActions.ts";
const ENVELOPE_CONTROLS = "components/workspace/EnvelopeControls.tsx";
const OPENING_PAGE = "app/app/[org]/requests/[id]/opening/page.tsx";

describe("the envelope surface loads", () => {
  it("imports the controls and the actions", async () => {
    const c = await import("../components/workspace/EnvelopeControls");
    expect(typeof c.OpenEnvelopes).toBe("function");
    expect(typeof c.LockScoring).toBe("function");
    const a = await import("../app/app/[org]/requests/[id]/opening/envelopeActions");
    expect(typeof a.openEnvelopesAction).toBe("function");
    expect(typeof a.lockScoringAction).toBe("function");
  });
});

describe("attaching a proposal seals it", () => {
  /**
   * THE REFUSAL IS THE POINT. Returning the hash without registering would hand the bidder a hash
   * they could commit to while leaving the document unsealed and readable by the buyer during the
   * bidding window — the precise leak the envelope exists to close. Nothing is lost by refusing but
   * an upload.
   */
  it("registers the document as an envelope and fails the attachment if it cannot", () => {
    const src = read(BID_ACTIONS);
    expect(src).toContain("registerProposal");
    // The registration is inside the attach action, not deferred to commit: the proposal must be
    // final before the commitment binds its hash, so a later registration could register a document
    // the bidder had since swapped.
    const attach = src.slice(src.indexOf("export async function attachProposalAction"));
    expect(attach).toContain("registerProposal");
    expect(attach).toContain("NOT_SEALED_SAY");
    // And the sentence says what is at stake rather than "something went wrong".
    expect(read(BID_SAYS)).toMatch(/readable by the buyer before bidding closes/);
  });

  it("no longer claims the seal exists in the future tense", () => {
    // The comment used to promise a seal that was not there. It now says which migration added it
    // and what the policy did before.
    const src = read(BID_ACTIONS);
    expect(src).toMatch(/0042/);
    expect(src).toMatch(/documents_owner_or_buyer/);
  });
});

describe("the seal is described as what it is", () => {
  /**
   * ROW-LEVEL SECURITY, NOT CRYPTOGRAPHY, and every surface that mentions it says so. This is the
   * same honesty the rest of the system keeps about its RLS claims, and it matters more here than
   * anywhere: a bidder deciding whether to put a commercially sensitive document into this system is
   * entitled to know that the operator can read it.
   */
  it("says row-level security and does not imply encryption", () => {
    for (const f of [ENVELOPE_CONTROLS, ENVELOPE_ACTIONS, OPENING_PAGE]) {
      const prose = read(f).replace(/\n\s*\*\s?/g, " ");
      expect(prose, f).toMatch(/row-level security/i);
      expect(prose, f).toMatch(/database access|operates this workspace/i);
    }
  });

  /**
   * THE LOCK PREVENTS NOTHING AND THE COPY HAS TO SAY SO. Bidders reveal when they choose, so no
   * interval is guaranteed price-free and no lock could stop a score being written after a price was
   * visible. Claiming prevention would be the one overstatement that makes the whole evidence
   * argument worthless.
   */
  it("describes the scoring lock as evidence rather than a gate", () => {
    const prose = read(ENVELOPE_CONTROLS).replace(/\n\s*\*\s?/g, " ");
    expect(prose).toMatch(/prevents nothing/i);
    expect(prose).toMatch(/checkable/i);
  });

  it("says the tamper-evidence is the chain's and not this application's", () => {
    // The strongest property in the arrangement is free: `revealBid` binds `proposalHash`, so the
    // document released at unseal is provably the one submitted. The seal is what the application
    // adds; the evidence was already there.
    // ALL whitespace collapsed here, not just comment prefixes: this sentence is JSX text, which
    // the formatter wraps wherever the line runs out, so any phrase longer than a few words is
    // split at a point nothing semantic chose.
    const prose = read(OPENING_PAGE).replace(/\s+/g, " ");
    expect(prose).toMatch(/bound into the bid's commitment on chain/);
  });
});

describe("opening the envelopes is a ceremony, not a toggle", () => {
  it("is administrator-checked and ownership-checked", () => {
    const src = read(ENVELOPE_ACTIONS);
    expect(src).toContain('has({ role: "org:admin" })');
    expect(src).toContain("request.org_id !== tenant.orgId");
  });

  it("is selective, with the unsealed set named per act", () => {
    // A control that opened every envelope at once would make the selectivity decorative — and the
    // case it serves is a staged process, where a selection stage precedes the quality assessment.
    expect(read(ENVELOPE_CONTROLS)).toContain("unseal: chosen");
    expect(read(ENVELOPE_ACTIONS)).toContain("unseal: string[]");
  });

  it("shows the minutes and offers the lock only while it is unset", () => {
    const src = read(OPENING_PAGE);
    expect(src).toContain("openingsFor");
    expect(src).toContain("o.scoresLockedAt === null && (");
  });

  it("says a late bid has no row here, and why", () => {
    // A record that silently has no late-bid case looks like an omission. It is a consequence of
    // `_requirePhase(r, Phase.Bidding)`: a late submission is refused and never arrives.
    const prose = read(OPENING_PAGE).replace(/\n\s*\*\s?/g, " ");
    expect(prose).toMatch(/Late bids have no row here/);
  });
});
