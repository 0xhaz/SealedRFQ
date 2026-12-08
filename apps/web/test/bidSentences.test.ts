import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { declaredSay, sentencesIn } from "./sentenceRoster";

/**
 * EVERY SENTENCE THE BID SURFACE'S THREE REMAINING FILES SHOW A BIDDER, WRITTEN OUT.
 *
 * WHY THIS FILE EXISTS. A whole-branch scan found eighteen bidder-facing sentences with no
 * written-out literal anywhere, sixteen of them not even named by a test. All three files were
 * already in the mutation harness's `FILES`, so a rewording mutation over any of them came back
 * GREEN — the first catalogued way this project's evidence lies, eighteen times over.
 *
 * AND THESE ARE NOT MARGINAL SENTENCES. They are what a bidder reads when the chain will not answer
 * in the middle of a bid (`bidTender.ts`'s four), when the session dies between the transaction and
 * the record (`actions.ts`'s seven `BINDING_*`), when the wallet cannot be checked at all
 * (`actions.ts`'s six `FACTS_*`), and when a tender's number cannot be held exactly by the record
 * this browser keeps (`page.tsx`'s one). The worst moments the surface has, and the drift lock on
 * all of them was nothing.
 *
 * TWO CLAIMS PER FILE, BOTH LOOP-DRIVEN:
 *
 *   1. the declared set is exactly the set this table holds — so a sentence added to one of these
 *      modules is red here before anybody has to remember to come and write it out;
 *   2. every row's literal is the string the module actually declares.
 *
 * The universe is read with `sentencesIn`, the branch's one roster shape, rather than a fourth
 * regex; the literals with `declaredSay`, the branch's one reader. Neither is written again here.
 *
 * `actions.ts`'s SEVEN PROPOSAL-ATTACH SENTENCES are in this table too, although they were not among
 * the eighteen: `test/bidProposal.test.ts` already writes their literals out, behaviourally, by
 * asserting what the action RETURNS. That is a different and better claim and it stays where it is.
 * They are here so claim 1 can be total — an exemption list is a thing that gets padded — and the
 * duplication is seven strings of data, not a second copy of a decision.
 *
 * WHAT THIS IS NOT. It is a drift lock, not a correctness check: an equally wrong sentence written
 * into both the module and this table would pass. There is no jsdom in this suite and these are
 * server modules; nothing here renders anything or reaches a database or a chain.
 */

const TENDER = "lib/v2/bidTender.ts";
/*
 * THE SENTENCES MOVED OUT OF `actions.ts` AND THIS FOLLOWS THEM. That module is `"use server"`, and
 * such a module may export ONLY async functions — Next does not reject the offending export
 * narrowly, it treats the module as having no exports at all, so importing an action from it failed
 * with "the module has no exports" while `tsc` stayed clean. The refusals now live in `says.ts`,
 * which is a plain module, and this test reads that file instead. What it asserts is unchanged: one
 * written-out literal per sentence the bidder can be shown.
 */
const ACTIONS = "app/app/[org]/requests/[id]/bid/says.ts";
const BID_PAGE = "app/app/[org]/requests/[id]/bid/page.tsx";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

/** `[file, [name, literal][]]`. The literal is written out here and nowhere else in this file. */
const SAYS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  [
    TENDER,
    [
      [
        "NO_CHAIN_TENDER_SAY",
        "This request has not been published as an on-chain tender, or the workspace holds no record of which one it became, so there is nothing here to bid into yet.",
      ],
      [
        "OTHER_CHAIN_SAY",
        "The tender recorded for this request is on a different network from the one this build talks to, so its bidding cannot be offered here.",
      ],
      [
        "TENDER_UNREADABLE_SAY",
        "The tender's own state could not be read from the chain just now, so no bid is offered. Those figures decide what the contract will accept and are not guessed at. Try again in a moment.",
      ],
      [
        "QUALIFICATION_UNREADABLE_SAY",
        "Whether your wallet is qualified for this tender could not be read from the chain just now, so no bid is offered. That is a statement about this check and not about your qualification.",
      ],
    ],
  ],
  [
    ACTIONS,
    [
      // The proposal-attach seven. Asserted behaviourally in `test/bidProposal.test.ts` as well;
      // here so the completeness claim above can be total rather than carry an exemption list.
      ["SIGNED_OUT_SAY", "sign in before attaching a proposal to a bid"],
      [
        "NO_ORGANISATION_SAY",
        "choose the organisation you are bidding for before attaching a proposal",
      ],
      [
        "SESSION_UNREADABLE_SAY",
        "your session could not be read just now, so the proposal was not attached; try again shortly",
      ],
      [
        "BAD_REQUEST_ID_SAY",
        "this page passed a tender id that is not a valid id, so the proposal was not attached; this is a fault in the page, not in your file",
      ],
      ["NO_FILE_SAY", "choose the proposal file to attach to this bid"],
      [
        "EMPTY_FILE_SAY",
        "that proposal file is empty, and a bid cannot commit to a document with nothing in it",
      ],
      ["NOT_STORED_SAY", "the proposal could not be stored, so nothing was attached; try again"],
      /*
       * THE SEAL IS PART OF ATTACHING, so its failure is its own sentence rather than a reuse of
       * "could not be stored". The two send a bidder to different places: one is a storage fault to
       * retry, the other says the document exists and is NOT sealed, which is the one state in which
       * handing back a committable hash would leak the proposal to the buyer during bidding.
       */
      [
        "NOT_SEALED_SAY",
        "the proposal was stored but could not be sealed, so it was not attached: an unsealed proposal would be readable by the buyer before bidding closes, which is the one thing attaching it must not do",
      ],
      // The seven a bidder reads when the session dies between the transaction and the record. Every
      // one of them has to leave the bid itself unquestioned: the deposit has already been taken.
      [
        "BINDING_SIGNED_OUT_SAY",
        "sign in before recording what your bid answered; the bid itself is on chain and unaffected",
      ],
      [
        "BINDING_NO_ORGANISATION_SAY",
        "choose the organisation you bid for before recording what your bid answered; the bid itself is on chain and unaffected",
      ],
      [
        "BINDING_SESSION_UNREADABLE_SAY",
        "your session could not be read just now, so what your bid answered was not recorded; the bid itself is on chain and unaffected, and this can be retried",
      ],
      [
        "BINDING_BAD_REQUEST_ID_SAY",
        "this page passed a tender id that is not a valid id, so what your bid answered was not recorded; this is a fault in the page, not in your bid",
      ],
      [
        "BINDING_NO_TENDER_SAY",
        "that tender is not one you can record a bid against, so what your bid answered was not recorded",
      ],
      [
        "BINDING_NO_PACK_SAY",
        "this tender has published no document pack, so there is no version for a bid to have been priced against",
      ],
      [
        "BINDING_NOT_STORED_SAY",
        "what your bid answered could not be written down, so only the commitment on chain says the bid exists; this can be retried",
      ],
      // And the six a bidder reads when their wallet could not be checked at all, so no bid is
      // offered: each says what was not done rather than what is true of the wallet.
      [
        "FACTS_SIGNED_OUT_SAY",
        "sign in before bidding; which company a bid is placed for is read from your session rather than from anything this page sends",
      ],
      [
        "FACTS_NO_ORGANISATION_SAY",
        "choose the organisation you are bidding for before connecting a wallet to bid with",
      ],
      [
        "FACTS_SESSION_UNREADABLE_SAY",
        "your session could not be read just now, so your wallet was not checked and no bid is offered; try again shortly",
      ],
      [
        "FACTS_BAD_REQUEST_ID_SAY",
        "this page passed a tender id that is not a valid id, so your wallet was not checked; this is a fault in the page, not in your wallet",
      ],
      [
        "FACTS_BAD_ADDRESS_SAY",
        "that is not an address a bid can be placed from (an EVM address is 0x followed by 40 hex characters)",
      ],
      [
        "FACTS_NO_TENDER_SAY",
        "that tender is not one you can bid on, so your wallet was not checked against it",
      ],
    ],
  ],
  [
    BID_PAGE,
    [
      [
        "RFQ_ID_TOO_LARGE_SAY",
        "This tender's number is too large for this browser's bid record to hold exactly, so no bid is offered rather than one saved against a different number.",
      ],
    ],
  ],
];

describe("the sentences the rest of the bid surface shows a bidder", () => {
  for (const [file, rows] of SAYS) {
    it(`holds a written-out literal for every sentence ${file} exports`, () => {
      const src = read(file);
      expect([...sentencesIn(src)].sort()).toEqual(rows.map(([name]) => name).sort());
      for (const [name, written] of rows) {
        expect(declaredSay(src, name), name).toBe(written);
      }
    });
  }

  /**
   * The count, written out, so that moving a sentence from one of these files into another does not
   * quietly shrink what this suite watches. Nineteen had no literal anywhere; seven already had one
   * in `test/bidProposal.test.ts`; twenty-six is the whole of what these three files declare.
   */
  it("watches all twenty-six of them, and knows how many that is", () => {
    expect(SAYS.flatMap(([, rows]) => rows).length).toBe(26);
    expect(SAYS.map(([file, rows]) => [file, rows.length])).toEqual([
      [TENDER, 4],
      [ACTIONS, 21],
      [BID_PAGE, 1],
    ]);
  });
});
