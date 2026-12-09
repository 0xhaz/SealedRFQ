import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Delivery } from "@/lib/v2/delivery";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The milestone invoice: that it exists at all, that it bills the right figures, and that it
 * refuses rather than guesses.
 *
 * WHY IT EXISTS. `packages/shared/src/invoice.ts` has built and rendered invoices since the escrow
 * landed, with its own tests, and nothing in the application called it. The landing page names the
 * invoice among the documents this system produces; no surface produced one.
 *
 * WHAT THESE MOSTLY GUARD. Not the rendering — `packages/shared/test/invoice.test.ts` owns that.
 * These cover the two decisions this route makes that the pure function cannot: which milestone
 * may be invoiced, and with which of the adapter's several retention figures. Both are easy to get
 * plausibly wrong and neither would look wrong in the output.
 *
 * THE DATE IS THE WHOLE REASON FOR THE REFUSALS. `issuedAt` is passed in so the same milestone
 * always renders the same document; the adapter keeps `submittedAt` for the open milestone only
 * and no history, so an earlier milestone's delivery date is not in contract state. A route that
 * reached for `Date.now()` there would produce an invoice that changed every time it was fetched
 * and matched no hash — which is why "it was accepted earlier" is a refusal and not a fallback.
 */

const web = join(__dirname, "..");
const ROUTE = "app/app/[org]/requests/[id]/delivery/invoice/[milestone]/route.ts";

/** A three-milestone engagement at 30/30/40 with 5% retention, milestone 2 delivered. */
const DELIVERY = {
  rfqId: 10n,
  buyer: "0x3a9a536533fb2e33E0a6F6254B88065F6351C88E",
  supplier: "0xC6FD9B17137945b0399a0e923F45056fE107851D",
  status: "Active",
  milestoneCount: 3,
  currentMilestone: 1, // zero-based, so milestone 2 as people count them
  milestoneBps: [3000, 3000, 4000],
  retentionBps: 500,
  price: 425_000n,
  // 30% of 425000 = 127500; 5% of that = 6375.
  currentRetention: 6_375n,
  retentionHeld: 12_750n,
  submittedAt: 1_796_800_000,
};

/**
 * The fixture carries only the fields this route reads, so it is cast rather than filled in.
 * `Delivery` has two dozen more — the registry and adapter addresses, both stakes, the job id,
 * the windows — and writing plausible values for all of them would make the fixture look
 * authoritative about figures no test here checks.
 */
const delivery = (over: Partial<Delivery> = {}) =>
  ({ ...DELIVERY, ...over }) as unknown as Delivery;

const requireOrg = vi.fn<typeof import("@/lib/v2/tenant").requireOrg>();
const readDelivery = vi.fn<typeof import("@/lib/v2/delivery").readDelivery>();

vi.mock("@/lib/v2/tenant", () => ({ requireOrg: (org: string) => requireOrg(org) }));
vi.mock("@/lib/v2/delivery", async (importActual) => {
  // `milestoneGross` is a replication of the contract's `_fundCurrent` and is the arithmetic under
  // test, so the real one is kept. Only the chain read is replaced.
  const actual = await importActual<typeof import("@/lib/v2/delivery")>();
  return {
    ...actual,
    readDelivery: (u: string, o: string, r: string) => readDelivery(u, o, r),
  };
});

beforeEach(() => {
  requireOrg.mockReset();
  requireOrg.mockResolvedValue({
    userId: "u",
    orgId: "o",
    orgSegment: "acme",
  } as unknown as Awaited<ReturnType<typeof import("@/lib/v2/tenant").requireOrg>>);
  readDelivery.mockReset();
  readDelivery.mockResolvedValue({ ok: true, delivery: delivery() });
});
afterEach(() => vi.restoreAllMocks());

async function get(milestone: string, org = "acme", id = "req-1") {
  const { GET } = await import("../app/app/[org]/requests/[id]/delivery/invoice/[milestone]/route");
  return GET({} as never, { params: Promise.resolve({ org, id, milestone }) });
}

describe("the milestone invoice route", () => {
  it("issues an invoice for the milestone that has been delivered", async () => {
    const res = await get("2");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("COMMERCIAL INVOICE");
    expect(body).toContain("RFQ-0010-M2");
    expect(body).toContain("2 of 3");
  });

  it("names both parties as the adapter holds them", async () => {
    // The adapter's addresses are what every control on the delivery page is checked against, so
    // the invoice has to name the same two parties the escrow does.
    const body = await (await get("2")).text();
    expect(body).toContain(DELIVERY.supplier);
    expect(body).toContain(DELIVERY.buyer);
  });

  it("bills this milestone's share and withholds this milestone's retention", async () => {
    // 30% of 0.425 is 0.1275 gross; 5% of that is 0.006375 retained; 0.121125 net payable.
    const body = await (await get("2")).text();
    expect(body).toContain("0.1275");
    expect(body).toContain("0.006375");
    expect(body).toContain("0.121125");
  });

  it("uses the retention held from THIS milestone, not the running total", async () => {
    // `retentionHeld` is every milestone's retention so far and `currentRetention` is this one's.
    // Billing the total would understate what the supplier is owed, by more at every milestone.
    const body = await (await get("2")).text();
    expect(body).not.toContain("0.01275");
  });

  it("dates the invoice from the delivery it bills for, not from now", async () => {
    const body = await (await get("2")).text();
    expect(body).toContain(new Date(DELIVERY.submittedAt * 1000).toISOString().slice(0, 10));
  });

  it("refuses a milestone that has not been delivered yet", async () => {
    const res = await get("3");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("not been delivered yet");
  });

  it("refuses an earlier milestone rather than inventing its delivery date", async () => {
    const res = await get("1");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("inventing that date");
  });

  it("refuses when the open milestone has had nothing submitted against it", async () => {
    readDelivery.mockResolvedValue({ ok: true, delivery: delivery({ submittedAt: 0 }) });
    const res = await get("2");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("not been delivered yet");
  });

  it("still issues the final milestone's invoice after the engagement completes", async () => {
    /*
     * The case every reader looks for, and the one the obvious reading says is impossible.
     * `_fundCurrent` zeroes `submittedAt` when it opens the next milestone — but final acceptance
     * never calls it, so a completed engagement keeps the last submission's timestamp and
     * `currentMilestone` stays on the last index. `retentionHeld` is zeroed at completion while
     * `currentRetention` is not, which is also why this route bills from the latter.
     */
    readDelivery.mockResolvedValue({
      ok: true,
      delivery: delivery({
        status: "Completed",
        currentMilestone: 2,
        currentRetention: 8_500n, // 40% of 0.425, 5% withheld
        retentionHeld: 0n,
        submittedAt: 1_796_900_000,
      }),
    });
    const res = await get("3");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("RFQ-0010-M3");
    expect(body).toContain("3 of 3");
    // 40% of 0.425 = 0.17 gross, less 0.0085 retained = 0.1615 net.
    expect(body).toContain("0.17");
    expect(body).toContain("0.1615");
  });

  it("refuses a milestone number this engagement does not have", async () => {
    for (const n of ["0", "4", "-1", "two", "1.5", ""]) {
      expect((await get(n)).status).toBe(404);
    }
  });

  it("passes the delivery page's own refusal through rather than inventing one", async () => {
    // The participation gate is `readDelivery`'s; this route must not be a second, looser answer
    // to the same question.
    readDelivery.mockResolvedValue({ ok: false, say: "This tender is on another chain." });
    const res = await get("2");
    expect(res.status).toBe(409);
    expect(await res.text()).toBe("This tender is on another chain.");
  });

  it("resolves the workspace before reading anything", async () => {
    await get("2");
    expect(requireOrg).toHaveBeenCalledWith("acme");
  });
});

describe("the invoice route's structure", () => {
  it("does not catch around requireOrg", () => {
    // `requireOrg` signals "sign in" and "wrong organisation" by throwing Next's redirect. A
    // try/catch around it turns a working redirect into a failure — which is exactly what broke
    // `/sign-in` in production once already.
    const src = readFileSync(join(web, ROUTE), "utf8");
    const call = src.indexOf("await requireOrg(");
    expect(call).toBeGreaterThan(-1);
    expect(src.slice(0, call)).not.toContain("try {");
  });

  it("is reachable from the delivery page", () => {
    const page = readFileSync(join(web, "app/app/[org]/requests/[id]/delivery/page.tsx"), "utf8");
    expect(page).toContain("delivery/invoice/");
  });
});
