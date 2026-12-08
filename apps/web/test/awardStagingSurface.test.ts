import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Award staging, on the surface: that it loads, and that the award is no longer a button.
 *
 * THE CLAIM BEING PINNED. `RFQRegistry.award()` decides, binds and pays in one transaction, so on
 * chain there is no moment between "we have chosen" and "the money has moved". The chain already
 * holds the cure — `award()` refuses without an anchored AWARD_RECOMMENDATION for exactly this
 * winner — and nothing used the first half. The structural claim this work establishes is that the
 * application now walks the sequence: scenario, summaries, announcement, standstill, then the
 * transaction. A later edit could put the button back while every behavioural test still passed,
 * which is what these tripwires are for.
 *
 * THE DATABASE HOLDS THE RULES AND `packages/db/test/awardStaging.test.ts` TESTS THEM. Forward-only
 * transitions, the frozen announcement, the one-live-decision index, summaries-before-the-notice,
 * the standstill and the sign-off threshold are all enforced in Postgres against a real Postgres.
 * This file is about the surface: who may ask, and what is offered where.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const OPENING_PAGE = "app/app/[org]/requests/[id]/opening/page.tsx";
const STAGING_PANEL = "app/app/[org]/requests/[id]/opening/AwardStagingPanel.tsx";
const STAGING_ACTIONS = "app/app/[org]/requests/[id]/opening/stagingActions.ts";
const STAGING_CONTROLS = "components/workspace/AwardStaging.tsx";
const AWARD_CONTROLS = "components/workspace/AwardControls.tsx";
const REQUEST_PAGE = "app/app/[org]/requests/[id]/page.tsx";

describe("the staging surface loads", () => {
  it("imports the panel and every control", async () => {
    const panel = await import("../app/app/[org]/requests/[id]/opening/AwardStagingPanel");
    expect(typeof panel.AwardStagingPanel).toBe("function");
    const m = await import("../components/workspace/AwardStaging");
    for (const name of [
      "DeclareStandstill",
      "AddScenario",
      "SendSummary",
      "AnnounceDecision",
      "SignOff",
      "AbandonDecision",
      "RaiseObjection",
      "AnswerObjection",
    ]) {
      expect(typeof m[name as keyof typeof m], name).toBe("function");
    }
  });

  it("imports the server actions", async () => {
    const a = await import("../app/app/[org]/requests/[id]/opening/stagingActions");
    for (const name of [
      "declareStandstill",
      "createScenario",
      "sendAssessmentSummary",
      "signDecision",
      "announceDecision",
      "recordAwardSent",
      "abandonDecision",
      "objectToDecision",
      "answerObjection",
    ]) {
      expect(typeof a[name as keyof typeof a], name).toBe("function");
    }
  });
});

describe("the award is staged and not a button", () => {
  /**
   * THE REGRESSION THIS PREVENTS. Before the staging, the opening page rendered `AwardTender`
   * directly the moment an evaluation named a winner — one click from "the agent recommends" to
   * "the money has moved", which is the exact conflation sub-project 3 exists to remove. The award
   * control still exists; what changed is that only the panel that knows about the record may
   * render it.
   */
  it("renders the award control from the staging panel and from nowhere else", () => {
    const renderers = [OPENING_PAGE, STAGING_PANEL, REQUEST_PAGE].filter((f) =>
      read(f).includes("<AwardTender"),
    );
    expect(renderers).toEqual([STAGING_PANEL]);
  });

  it("gates the award on the record having nothing left to refuse", () => {
    // `blocked` carries the standstill, the unanswered objection and the sign-off threshold. A
    // control rendered without consulting it would offer a transaction the staging had refused.
    const src = read(STAGING_PANEL);
    expect(src).toContain("awardBlockedBecause");
    expect(src).toContain("blocked === null && live.winner && live.evaluationHash");
  });

  /**
   * AN AWARD THAT LANDS WITHOUT BEING WRITTEN BACK LEAVES THE RECORD STUCK AT "ANNOUNCED", which is
   * the one state a reader would take to mean the money has not moved. The hash exists only in the
   * client, for the moment between the wallet returning it and the page reloading.
   */
  it("closes the decision record against the transaction that executed it", () => {
    const src = read(AWARD_CONTROLS);
    expect(src).toContain("recordAwardSent");
    expect(src).toContain("recordTo");
    // And a failed write-back is not reported as a failed award, because the award happened.
    expect(src).toMatch(/award is on chain regardless/);
  });

  /**
   * THE ANNOUNCEMENT IS THE STEP THAT CANNOT BE TAKEN BACK, so it is withheld rather than offered
   * when there is nothing anchored to stand behind. `award()` refuses an award whose recommendation
   * is not anchored under exactly the hash it is given, so announcing without one commits the buyer
   * publicly to a decision whose execution will revert.
   */
  it("withholds the announcement when no anchoring transaction is known", () => {
    expect(read(STAGING_CONTROLS)).toContain("recommendationTx === null");
    expect(read(STAGING_PANEL)).toContain("tender.recommendation?.tx ?? null");
  });

  it("says the standstill is the application's refusal and not the chain's", () => {
    // The honesty this system keeps everywhere else, applied here: `award()` authorises on
    // msg.sender and knows nothing about a standstill, so a buyer with the key can award on day one.
    // Each of the three names the chain's own authorisation, so none of them can be read as
    // promising a control the registry enforces. Asserted per file rather than over a join: a
    // phrase that survives only because a neighbour carries it is a phrase this file is not
    // actually pinning.
    for (const f of [STAGING_CONTROLS, STAGING_PANEL, STAGING_ACTIONS]) {
      expect(read(f), f).toMatch(/hasRole\(AWARDER\)/);
      /*
       * The JSDoc continuation is unwrapped before matching — a newline and its `* ` prefix become
       * one space — because these sentences wrap mid-phrase and the claim is the words, not the
       * layout. Targeted at the comment prefix rather than all whitespace, so a multiplication in
       * code is left alone.
       */
      const prose = read(f).replace(/\n\s*\*\s?/g, " ");
      expect(prose, f).toMatch(/application's own/i);
    }
  });
});

describe("who may take which step", () => {
  it("checks the administrator role and ownership for every buyer act", () => {
    const src = read(STAGING_ACTIONS);
    expect(src).toContain('has({ role: "org:admin" })');
    expect(src).toContain("request.org_id !== tenant.orgId");
    // Every buyer-side action goes through the one helper, so the check cannot be forgotten on the
    // tenth one. Counted so that an action added without it is a failing test rather than a hole.
    expect(src.match(/await asBuyer\(requestId\)/g)).toHaveLength(8);
  });

  /**
   * OBJECTING IS A REMEDY, AND A REMEDY GATED ON A ROLE THE OBJECTOR'S OWN ORGANISATION CONTROLS IS
   * A REMEDY THE BUYER NEVER HAS TO ANSWER. The standstill exists so an unsuccessful bidder can
   * object while it is still cheap; requiring them to be an administrator of their own company
   * would make that depend on their internal admin hygiene.
   */
  it("does not require an administrator to raise an objection", () => {
    const src = read(STAGING_ACTIONS);
    // Bounded at the NEXT export, because `answerObjection` follows it and is a buyer's act — a
    // slice to the end of the file would find `asBuyer` there and fail for the wrong reason.
    const from = src.indexOf("export async function objectToDecision");
    const objecting = src.slice(from, src.indexOf("export async function", from + 10));
    expect(objecting).toContain("asParticipant");
    expect(objecting).not.toContain("asBuyer");
    // And the participant helper really is the one without the role check.
    const helper = src.slice(
      src.indexOf("async function asParticipant"),
      src.indexOf("const refresh"),
    );
    expect(helper).not.toContain("org:admin");
  });

  /**
   * THE BIDDER'S HALF IS ON THE REQUEST PAGE, because the opening page is the buyer's alone — a
   * supplier reaching it gets `notFound`, since the opened prices of a rival's bids are the most
   * valuable thing in this system to a bidder. A decision a bidder cannot read is a standstill they
   * cannot use.
   */
  it("gives a participant the announced decision on the request page", () => {
    const src = read(REQUEST_PAGE);
    expect(src).toContain("<AwardStagingPanel");
    expect(src).toContain("isOwner={false}");
    // And the opening page still refuses them outright, which `openingSurface.test.ts` also pins.
    expect(read(OPENING_PAGE)).toContain("request.org_id !== orgId");
  });

  it("invents no placeholder addresses for the half that reads none", () => {
    // The participant branch needs no registry, no rubric hash and no award deadline. Requiring
    // them would make that call site pass `"0x"` for fields nothing reads — values that look like
    // data and are not.
    expect(read(STAGING_PANEL)).toContain("tender?: {");
    expect(read(REQUEST_PAGE)).not.toMatch(/buyer: "0x" as/);
  });
});
