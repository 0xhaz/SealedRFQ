/**
 * Who may commit a bid for a company, by its own delegated-authority record.
 *
 * OPT-IN, NOT REQUIRED. `organization_signers` holds no rows until an administrator nominates
 * someone, so a hard requirement would block every organisation from bidding on day one: a control
 * nobody has configured is a closed door, not a safeguard. While no `bid` signer is nominated any
 * member may commit; once one is, only a nominated signer whose band covers the price may.
 *
 * THIS IS ADVISORY. The chain authorises by address, so whoever operates the bidding wallet can
 * commit regardless of what the table says. What this buys is an internal control over the
 * application's own path to a commitment, and an audit trail of which nomination a commitment relied
 * on. The refusals therefore say this application refused, never that the bid is impossible.
 *
 * AMOUNTS ARE INTEGERS. Bands are decimal strings (migration 0016 stores them so, because a float
 * would round an amount) and are scaled here to millionths, the finest scale that CHECK admits.
 * `priceUnits` is in the same scale. Amounts in different currencies are NEVER compared: 1000 EUR is
 * not 1000 USDC, and treating them as equal would admit a bid nobody authorised.
 */

export type BidSigner = { minAmount: string; maxAmount: string; currency: string; address: string };

export type BidAuthority = { may: true } | { may: false; say: string };

export const BID_NOT_NOMINATED =
  "This company has nominated who may commit a bid, and the wallet you are bidding from is not one of them, so this application will not commit the bid. Ask an administrator to nominate it.";
export const BID_BAND_MISS =
  "Your nomination to commit a bid does not cover this price, so this application will not commit the bid. Ask an administrator to widen your band.";
export const BID_CURRENCY_MISS =
  "Your nomination to commit a bid is in a different currency from this price, so this application will not commit the bid. Amounts in different currencies are never compared.";

const SCALE = 6;

/** "12.5" -> 12_500_000n. Null for anything the database CHECK would not have admitted. */
function toUnits(decimal: string): bigint | null {
  const m = /^([0-9]{1,20})(?:\.([0-9]{1,6}))?$/.exec(decimal);
  if (!m) return null;
  return BigInt(m[1]! + (m[2] ?? "").padEnd(SCALE, "0"));
}

export function bidAuthority(input: {
  nominated: ReadonlyArray<BidSigner>;
  bidder: string;
  priceUnits: bigint;
  currency: string;
}): BidAuthority {
  if (input.nominated.length === 0) return { may: true };

  const mine = input.nominated.filter(
    (s) => s.address.toLowerCase() === input.bidder.toLowerCase(),
  );
  if (mine.length === 0) return { may: false, say: BID_NOT_NOMINATED };

  const sameCurrency = mine.filter((s) => s.currency === input.currency);
  if (sameCurrency.length === 0) return { may: false, say: BID_CURRENCY_MISS };

  const covered = sameCurrency.some((s) => {
    const min = toUnits(s.minAmount);
    const max = toUnits(s.maxAmount);
    return min !== null && max !== null && input.priceUnits >= min && input.priceUnits <= max;
  });
  return covered ? { may: true } : { may: false, say: BID_BAND_MISS };
}
