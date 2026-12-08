import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { milestoneGross } from "../lib/v2/delivery";

/**
 * The delivery surface: that it loads, that its writes live where they claim to, and that the one
 * piece of money arithmetic on it agrees with the contract.
 *
 * THREE KINDS OF CHECK, AND THEY ARE NOT INTERCHANGEABLE.
 *
 * IMPORTS. This codebase does not render pages in tests, and these are server components reading
 * three contracts — but importing them exercises the whole graph, which is where a new surface's
 * failures actually are: a server-only module pulled into a `"use client"` file, a circular import,
 * a module that throws while evaluating. `tsc` catches none of those.
 *
 * TRIPWIRES OVER SOURCE TEXT, the device `test/bidSurface.test.ts` and `test/openingSurface.test.ts`
 * already use here. Not behaviour: a structural claim a later edit could quietly break while every
 * behavioural test still passed. The claim worth pinning is the one this work establishes — the
 * nine transactions of an engagement are reachable from the application, from exactly one component,
 * and the supplier's submission goes to the escrow job rather than to the adapter.
 *
 * ARITHMETIC. `milestoneGross` is a replication of `_fundCurrent`, and a replication can drift.
 */

const web = join(__dirname, "..");
const read = (p: string) => readFileSync(join(web, p), "utf8");

const DELIVERY_CONTROLS = "components/workspace/DeliveryControls.tsx";
const DELIVERY_PAGE = "app/app/[org]/requests/[id]/delivery/page.tsx";
const REQUEST_PAGE = "app/app/[org]/requests/[id]/page.tsx";

describe("the delivery surface loads", () => {
  it("imports the page", async () => {
    const page = await import("../app/app/[org]/requests/[id]/delivery/page");
    expect(typeof page.default).toBe("function");
  });

  it("imports every write control", async () => {
    const m = await import("../components/workspace/DeliveryControls");
    for (const name of [
      "SubmitDelivery",
      "ConfirmReceipt",
      "ReviewMilestone",
      "ExtendDelivery",
      "Permissionless",
      "RaiseDispute",
      "WithdrawCredit",
    ]) {
      expect(typeof m[name as keyof typeof m], name).toBe("function");
    }
  });

  it("imports the server read", async () => {
    const m = await import("../lib/v2/delivery");
    expect(typeof m.readDelivery).toBe("function");
    // Every refusal is its own sentence, because they send a reader to different places: no tender,
    // another network, a registry with no adapter, a chain that would not answer.
    for (const say of [m.NO_TENDER_SAY, m.OTHER_CHAIN_SAY, m.NO_ADAPTER_SAY, m.UNREADABLE_SAY]) {
      expect(say.length).toBeGreaterThan(60);
    }
    expect(
      new Set([m.NO_TENDER_SAY, m.OTHER_CHAIN_SAY, m.NO_ADAPTER_SAY, m.UNREADABLE_SAY]).size,
    ).toBe(4);
  });
});

describe("the engagement's writes have one home", () => {
  /**
   * BEFORE THIS COMPONENT THE APPLICATION STOPPED AT THE AWARD. `getEngagement` and `getJob` had no
   * caller anywhere in the web app, so a tender became invisible at the exact moment its money
   * started to move, and a supplier who had delivered could only be paid through a block explorer.
   * These assertions are what keeps that from silently becoming true again.
   */
  const writes = [
    "submit",
    "confirmReceipt",
    "acceptMilestone",
    "rejectMilestone",
    "extendDelivery",
    "withdraw",
    "raiseDispute",
  ] as const;
  const sources = [
    DELIVERY_CONTROLS,
    DELIVERY_PAGE,
    REQUEST_PAGE,
    "components/workspace/AwardControls.tsx",
    "components/workspace/txSend.tsx",
    "components/workspace/CommitBid.tsx",
    "components/workspace/RevealBid.tsx",
    "components/workspace/PublishToArc.tsx",
  ];

  for (const fn of writes) {
    it(`sends ${fn} from ${DELIVERY_CONTROLS} and nowhere else`, () => {
      const senders = sources.filter((f) => read(f).includes(`functionName: "${fn}"`));
      expect(senders).toEqual([DELIVERY_CONTROLS]);
    });
  }

  /**
   * THE THREE PERMISSIONLESS SETTLEMENTS ARE ONE COMPONENT PARAMETERISED BY ITS FUNCTION, so they
   * are pinned differently: the union in the control is what stops a fourth function name being
   * passed in from a page, and the page is where the three are named. A `functionName:` tripwire
   * would find nothing here and the absence would read as "these are not sent anywhere".
   */
  it("constrains the permissionless settlements to the three the adapter has", () => {
    const src = read(DELIVERY_CONTROLS);
    expect(src).toContain('action: "autoRelease" | "settleExpired" | "finalizeRejection"');
    expect(src).toContain("functionName: action");
    const page = read(DELIVERY_PAGE);
    for (const action of ["autoRelease", "settleExpired", "finalizeRejection"]) {
      expect(page, action).toContain(`action="${action}"`);
    }
  });

  /**
   * THE SUPPLIER'S SUBMISSION GOES TO A DIFFERENT CONTRACT FROM EVERYTHING ELSE HERE, and that is
   * not an inconsistency to tidy away: the milestone's money sits in an ERC-8183 job, and the
   * adapter is that job's client, evaluator and hook. Sending `submit` to the adapter would revert,
   * and the one transaction a supplier has on this surface would be the one that did not work.
   */
  it("submits the delivery to the escrow job and not to the adapter", () => {
    const src = read(DELIVERY_CONTROLS);
    const submit = src.slice(src.indexOf('functionName: "submit"') - 400);
    expect(submit).toContain("address: acp");
    expect(submit).toContain("abi: AgenticCommerceAbi");
  });

  /**
   * HASHED IN THE BROWSER AND UPLOADED NOWHERE. The contract holds 32 bytes and never the
   * deliverable, and the UI has to make that true rather than merely say it — a file picker that
   * posted the bytes somewhere first would turn a commitment scheme into a document store with a
   * hash on top.
   */
  it("hashes the deliverable locally and sends no file anywhere", () => {
    const src = read(DELIVERY_CONTROLS);
    expect(src).toContain("keccak256(bytes)");
    expect(src).toContain("file.arrayBuffer()");
    expect(src).not.toMatch(/fetch\(|FormData|new XMLHttpRequest/);
  });

  it("names the account each party-only control needs instead of offering a reverting one", () => {
    const src = read(DELIVERY_CONTROLS);
    // The buyer's three and the supplier's two, each refusing in words that name both addresses.
    expect(src.match(/wrongAccount\(address, buyer\)/g)).toHaveLength(3);
    expect(src.match(/wrongAccount\(address, supplier\)/g)).toHaveLength(2);
  });
});

describe("the delivery page is open to both parties", () => {
  /**
   * AND THAT IS FORCED BY THE SCHEMA RATHER THAN CHOSEN. The engagement names a wallet; resolving a
   * wallet to a company would need the reverse lookup `orgWallet.ts` refuses to hold, so the
   * workspace cannot tell which participating organisation is the supplier. The gate is therefore
   * participation in the request — `getRequest`'s own answer — and the division of labour is that
   * the organisation decides what is offered while the connected wallet decides what the contract
   * will accept.
   *
   * Nothing on the page is a new disclosure: the winner, the price, both stakes and the
   * next-cheapest revealed bid are public views on the registry. The opened prices of losing bids
   * are on the opening page, which `openingSurface.test.ts` pins as the buyer's alone.
   */
  it("does not restrict itself to the owning organisation", () => {
    const src = read(DELIVERY_PAGE);
    expect(src).toContain("if (!request) notFound()");
    // The opening page's ownership gate, deliberately absent here.
    expect(src).not.toContain("request.org_id !== orgId) notFound()");
    // The side is derived from ownership and used to choose what is offered and said.
    expect(src).toContain('request.org_id === orgId ? "buyer" : "supplier"');
  });

  /**
   * TWO CONTROLS DEPEND ON THE ESCROW JOB AND ARE WITHHELD WITHOUT IT. The supplier submits
   * against the job itself, so there is nothing to submit to; and `extendDelivery` is capped at the
   * job's expiry less a transit and an inspection window, so without it there is no cap — and the
   * control's own "no room to extend" sentence would blame a job expiry nobody had read, which is
   * the failure mode a null that is quietly treated as a zero always has.
   */
  it("withholds the submission and the extension when the escrow job could not be read", () => {
    const src = read(DELIVERY_PAGE);
    expect(src).toContain('offers("submit") && d.job');
    expect(src).toContain('offers("extend-delivery") && d.job');
  });

  it("is offered from the request page to both sides, once the tender is awarded", () => {
    const src = read(REQUEST_PAGE);
    expect(src).toContain('tender?.phase === "Awarded"');
    expect(src).toContain("/delivery");
  });
});

describe("milestoneGross agrees with the contract's own arithmetic", () => {
  /**
   * THE LAST MILESTONE TAKES THE REMAINDER, which is not a rounding nicety. `_fundCurrent` computes
   * `price - allocated` for the final milestone precisely so that integer division across the
   * schedule cannot leave dust escrowed forever or overspend the price by a unit. A page rendering
   * `price * bps / 10000` for every row would disagree with the chain on the last one — the row a
   * supplier checks hardest, because it is the one still owed.
   */
  const sum = (price: bigint, bps: number[]) =>
    bps.reduce((a, _, i) => a + milestoneGross(price, bps, i), 0n);

  it("divides a clean schedule exactly", () => {
    const bps = [5000, 5000];
    expect(milestoneGross(1_000_000n, bps, 0)).toBe(500_000n);
    expect(milestoneGross(1_000_000n, bps, 1)).toBe(500_000n);
  });

  it("gives the remainder to the last milestone rather than losing it", () => {
    // Three thirds of 1 USDC: 333300 each by the percentage, and 1_000_000 - 666_600 = 333_400 for
    // the last. The naive computation would give 333_400 as 333_400 too here, so the case that
    // matters is the sum below.
    const bps = [3333, 3333, 3334];
    expect(milestoneGross(1_000_000n, bps, 0)).toBe(333_300n);
    expect(milestoneGross(1_000_000n, bps, 2)).toBe(333_400n);
  });

  it("sums to the price exactly, for every schedule that would otherwise lose a unit", () => {
    for (const [price, bps] of [
      [1_000_001n, [5000, 5000]],
      [1n, [3333, 3333, 3334]],
      [999_999n, [1000, 2000, 3000, 4000]],
      [7n, [1111, 1111, 1111, 1111, 1111, 1111, 1111, 1111, 1112]],
      [500_000n, [10_000]],
    ] as const) {
      expect(sum(price, [...bps]), `${price} / ${bps.join(",")}`).toBe(price);
    }
  });

  it("answers zero for an engagement with no schedule rather than dividing by nothing", () => {
    expect(milestoneGross(1_000_000n, [], 0)).toBe(0n);
  });
});
