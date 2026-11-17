import type { BidderAccountType } from "@/lib/v2/qualification";
import { listMemberWallets } from "@sealedrfq/db/signers";

/**
 * What kind of account the bidder address is, as this organisation's own wallet links record it.
 *
 * ONE FUNCTION FOR BOTH ROUTES. The challenge route answers this fact to the browser so a warning
 * arrives before the wallet prompt, and the verify route asks it again because a link can be
 * revoked in between and verify is where the claim becomes irreversible. Computing it twice, two
 * ways, is how the two routes would come to disagree about whether an address is linked — and the
 * one that disagreed in the supplier's favour would be the one that burns the seat.
 *
 * Four answers and each is a different fact, which is why none of them is `null`: `"eoa"` and
 * `"contract"` are what the link says, `"unlinked"` means this organisation has no live link for
 * that address — so nothing is known about it and nothing should be claimed — and `"unknown"` means
 * the lookup itself failed. A failed lookup is reported as a failed lookup rather than folded into
 * `"unlinked"`, which would be a statement about the address that nobody made. Both of the last two
 * fail closed at the routes; they differ in what the supplier is told, and telling somebody their
 * wallet is unlinked when the truth is that we could not check sends them to re-link a wallet that
 * was linked all along.
 *
 * Addresses are compared lowercased: a checksummed and a plain spelling of one address are one
 * address, and `wallet_links` is not guaranteed to hold the same casing the caller typed.
 *
 * `listMemberWallets` reads through row-level security, so an administrator sees colleagues' links
 * and anybody else sees only their own. A member asking about a colleague's linked Safe therefore
 * gets `"unlinked"` and is refused, which is the right answer for a seat that cannot be freed: the
 * address they typed is one this session cannot show to be the company's.
 */
export async function bidderAccountType(
  tenant: { userId: string; orgId: string },
  bidder: string,
): Promise<BidderAccountType> {
  try {
    const wallets = await listMemberWallets(tenant.userId, tenant.orgId);
    const link = wallets.find((w) => w.address.toLowerCase() === bidder.toLowerCase());
    return link ? link.account_type : "unlinked";
  } catch (e) {
    // The reason is for our logs. The caller learns that we could not check, which is not the same
    // sentence as "that wallet is not linked".
    console.error("could not resolve the bidder's account type", e);
    return "unknown";
  }
}
