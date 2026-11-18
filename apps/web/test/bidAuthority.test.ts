import { describe, expect, it } from "vitest";
import { bidAuthority } from "../lib/v2/bidAuthority";

const ME = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
// Prices are in millionths of a unit: 1_000_000n is 1.000000.
const U = (n: number) => BigInt(n) * 1_000_000n;
const band = (min: string, max: string, currency = "USDC", address = ME) => ({
  minAmount: min,
  maxAmount: max,
  currency,
  address,
});

// The sentences are written out here, not imported: an imported constant only proves the module
// agrees with itself.
const NOT_NOMINATED =
  "This company has nominated who may commit a bid, and the wallet you are bidding from is not one of them, so this application will not commit the bid. Ask an administrator to nominate it.";
const BAND_MISS =
  "Your nomination to commit a bid does not cover this price, so this application will not commit the bid. Ask an administrator to widen your band.";
const CURRENCY_MISS =
  "Your nomination to commit a bid is in a different currency from this price, so this application will not commit the bid. Amounts in different currencies are never compared.";

describe("bidAuthority", () => {
  it("lets any member bid when the company has nominated no bid signer", () => {
    expect(bidAuthority({ nominated: [], bidder: ME, priceUnits: U(5), currency: "USDC" })).toEqual({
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
      }),
    ).toEqual({ may: false, say: NOT_NOMINATED });
  });

  it("matches the address without regard to letter case", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "10", "USDC", ME.toUpperCase().replace("0X", "0x"))],
        bidder: ME,
        priceUnits: U(5),
        currency: "USDC",
      }),
    ).toEqual({ may: true });
  });

  it("refuses a nominated signer whose band does not cover the price", () => {
    const nominated = [band("10", "100")];
    expect(bidAuthority({ nominated, bidder: ME, priceUnits: U(101), currency: "USDC" })).toEqual({
      may: false,
      say: BAND_MISS,
    });
    expect(bidAuthority({ nominated, bidder: ME, priceUnits: U(9), currency: "USDC" })).toEqual({
      may: false,
      say: BAND_MISS,
    });
  });

  it("admits a nominated signer at both ends of their band", () => {
    const nominated = [band("10", "100.5")];
    expect(bidAuthority({ nominated, bidder: ME, priceUnits: U(10), currency: "USDC" })).toEqual({
      may: true,
    });
    expect(
      bidAuthority({ nominated, bidder: ME, priceUnits: 100_500_000n, currency: "USDC" }),
    ).toEqual({ may: true });
    expect(
      bidAuthority({ nominated, bidder: ME, priceUnits: 100_500_001n, currency: "USDC" }),
    ).toEqual({ may: false, say: BAND_MISS });
  });

  it("refuses a band in another currency rather than comparing the numbers", () => {
    expect(
      bidAuthority({
        nominated: [band("0", "1000", "EUR")],
        bidder: ME,
        priceUnits: U(1000),
        currency: "USDC",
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
      }),
    ).toEqual({ may: false, say: BAND_MISS });
  });

  it("is exact beyond what a float can hold", () => {
    const max = 9007199254740993n * 1_000_000n; // 2^53 + 1 whole units
    const nominated = [band("0", "9007199254740993")];
    expect(bidAuthority({ nominated, bidder: ME, priceUnits: max, currency: "USDC" })).toEqual({
      may: true,
    });
    expect(bidAuthority({ nominated, bidder: ME, priceUnits: max + 1n, currency: "USDC" })).toEqual(
      { may: false, say: BAND_MISS },
    );
  });

  it("gives each refusal its own sentence", () => {
    const sentences = [NOT_NOMINATED, BAND_MISS, CURRENCY_MISS];
    expect(new Set(sentences).size).toBe(3);
    const got = [
      bidAuthority({ nominated: [band("0", "9", "USDC", OTHER)], bidder: ME, priceUnits: U(1), currency: "USDC" }),
      bidAuthority({ nominated: [band("0", "9")], bidder: ME, priceUnits: U(99), currency: "USDC" }),
      bidAuthority({ nominated: [band("0", "9", "EUR")], bidder: ME, priceUnits: U(1), currency: "USDC" }),
    ].map((r) => (r.may ? "" : r.say));
    expect(got).toEqual(sentences);
  });
});
