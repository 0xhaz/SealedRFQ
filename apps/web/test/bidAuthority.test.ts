import { describe, expect, it } from "vitest";
import { bidAuthority } from "../lib/v2/bidAuthority";

const ME = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
// Prices are in millionths of a unit: 1_000_000n is 1.000000.
const U = (n: number) => BigInt(n) * 1_000_000n;
const NOW = new Date("2026-11-18T12:00:00.000Z");
const band = (min: string, max: string, currency = "USDC", address = ME) => ({
  scope: "bid",
  minAmount: min,
  maxAmount: max,
  currency,
  address,
  revokedAt: null as string | null,
  expiresAt: null as string | null,
});

// The sentences are written out here, not imported: an imported constant only proves the module
// agrees with itself.
const NOT_NOMINATED =
  "This company has nominated who may commit a bid, and the wallet you are bidding from is not one of them, so this application will not commit the bid. Ask an administrator to nominate it.";
const LAPSED =
  "This company chose to restrict who may commit a bid, but none of its nominations is in force now (each has been revoked or has expired), so this application will not commit the bid. Ask an administrator to nominate a signer again.";
const BAND_MISS =
  "Your nomination to commit a bid does not cover this price, so this application will not commit the bid. Ask an administrator to widen your band.";
const CURRENCY_MISS =
  "Your nomination to commit a bid is in a different currency from this price, so this application will not commit the bid. Amounts in different currencies are never compared.";

describe("bidAuthority", () => {
  it("lets any member bid when the company has nominated no bid signer", () => {
    expect(
      bidAuthority({
        nominated: [],
        bidder: ME,
        priceUnits: U(5),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({
      may: true,
    });
  });

  it("refuses a bidder who is not a nominated signer once one exists", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "1000", "USDC", OTHER)],
        bidder: ME,
        priceUnits: U(5),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: NOT_NOMINATED });
  });

  it("matches the address without regard to letter case", () => {
    expect(
      bidAuthority({
        nominated: [
          band("0", "10", "USDC", ME.toUpperCase().replace("0X", "0x")),
        ],
        bidder: ME,
        priceUnits: U(5),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: true });
  });

  it("refuses a nominated signer whose band does not cover the price", () => {
    const nominated = [band("10", "100")];
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: U(101),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({
      may: false,
      say: BAND_MISS,
    });
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: U(9),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({
      may: false,
      say: BAND_MISS,
    });
  });

  it("admits a nominated signer at both ends of their band", () => {
    const nominated = [band("10", "100.5")];
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: U(10),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({
      may: true,
    });
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: 100_500_000n,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: true });
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: 100_500_001n,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: BAND_MISS });
  });

  it("refuses a band in another currency rather than comparing the numbers", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "1000", "EUR")],
        bidder: ME,
        priceUnits: U(1000),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: CURRENCY_MISS });
  });

  it("admits when a second nomination in the right currency covers the price", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "1000", "EUR"), band("0", "10", "USDC")],
        bidder: ME,
        priceUnits: U(10),
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: true });
  });

  it("does not round: a price one millionth over the max is refused", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "0.000001")],
        bidder: ME,
        priceUnits: 2n,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: BAND_MISS });
  });

  it("is exact beyond what a float can hold", () => {
    const max = 9007199254740993n * 1_000_000n; // 2^53 + 1 whole units
    const nominated = [band("0", "9007199254740993")];
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: max,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({
      may: true,
    });
    expect(
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: max + 1n,
        currency: "USDC",
        now: NOW,
      }),
    ).toEqual({ may: false, say: BAND_MISS });
  });

  const ask = (nominated: ReturnType<typeof band>[], price = 5) =>
    bidAuthority({
      nominated,
      bidder: ME,
      priceUnits: U(price),
      currency: "USDC",
      now: NOW,
    });

  it("refuses when the sole nomination has been revoked, rather than reading it as no nomination", () => {
    expect(
      ask([{ ...band("0", "10"), revokedAt: "2026-01-01T00:00:00Z" }]),
    ).toEqual({
      may: false,
      say: LAPSED,
    });
  });

  it("refuses when the sole nomination has expired", () => {
    expect(
      ask([{ ...band("0", "10"), expiresAt: "2026-11-18T11:59:59.999Z" }]),
    ).toEqual({
      may: false,
      say: LAPSED,
    });
  });

  it("treats a nomination expiring exactly at now as expired", () => {
    expect(ask([{ ...band("0", "10"), expiresAt: NOW.toISOString() }])).toEqual(
      {
        may: false,
        say: LAPSED,
      },
    );
    expect(
      ask([{ ...band("0", "10"), expiresAt: "2026-11-18T12:00:00.001Z" }]),
    ).toEqual({
      may: true,
    });
  });

  it("still admits a live signer alongside a revoked one", () => {
    const revoked = {
      ...band("0", "10", "USDC", OTHER),
      revokedAt: "2026-01-01T00:00:00Z",
    };
    expect(ask([revoked, band("0", "10")])).toEqual({ may: true });
    expect(ask([revoked, band("0", "10", "USDC", OTHER)])).toEqual({
      may: false,
      say: NOT_NOMINATED,
    });
  });

  it("does not count award or payment nominations as having opted in to bid control", () => {
    expect(
      ask([{ ...band("0", "1", "USDC", OTHER), scope: "payment" }]),
    ).toEqual({ may: true });
    expect(ask([{ ...band("0", "1", "USDC", OTHER), scope: "award" }])).toEqual(
      { may: true },
    );
  });

  it("does not let an award band authorise a bid", () => {
    expect(
      ask([
        { ...band("0", "100"), scope: "award" },
        band("0", "1", "USDC", OTHER),
      ]),
    ).toEqual({
      may: false,
      say: NOT_NOMINATED,
    });
  });

  it("compares currency without regard to case, never across different currencies", () => {
    expect(ask([band("0", "10", "usdc")])).toEqual({ may: true });
    expect(ask([band("0", "10", "eur")])).toEqual({
      may: false,
      say: CURRENCY_MISS,
    });
  });

  it("treats an unreadable expiry as lapsed", () => {
    expect(ask([{ ...band("0", "10"), expiresAt: "not a date" }])).toEqual({
      may: false,
      say: LAPSED,
    });
  });

  it("refuses on a malformed band instead of admitting", () => {
    expect(ask([band("abc", "10")])).toEqual({ may: false, say: BAND_MISS });
    expect(ask([band("0", "1e3")])).toEqual({ may: false, say: BAND_MISS });
  });

  it("gives each refusal its own sentence", () => {
    const sentences = [NOT_NOMINATED, BAND_MISS, CURRENCY_MISS, LAPSED];
    expect(new Set(sentences).size).toBe(4);
    const ask = (nominated: ReturnType<typeof band>[], price: number) =>
      bidAuthority({
        nominated,
        bidder: ME,
        priceUnits: U(price),
        currency: "USDC",
        now: NOW,
      });
    const got = [
      ask([band("0", "9", "USDC", OTHER)], 1),
      ask([band("0", "9")], 99),
      ask([band("0", "9", "EUR")], 1),
      ask([{ ...band("0", "9"), revokedAt: "2026-01-01T00:00:00Z" }], 1),
    ].map((r) => (r.may ? "" : r.say));
    expect(got).toEqual(sentences);
  });
});
