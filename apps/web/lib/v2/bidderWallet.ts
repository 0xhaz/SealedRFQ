import { CHAIN_ID } from "@/lib/chain";
import type { BidderAccountType } from "@/lib/v2/qualification";
import { orgLiveWalletKind } from "@sealedrfq/db";

/**
 * What kind of account the bidder address is, as the ORGANISATION's wallet links record it.
 *
 * ONE FUNCTION FOR BOTH ROUTES. The challenge route answers this fact to the browser so a warning
 * arrives before the wallet prompt, and the verify route asks it again because a link can be
 * revoked in between and verify is where the claim becomes irreversible. Computing it twice, two
 * ways, is how the two routes would come to disagree about whether an address is linked — and the
 * one that disagreed in the supplier's favour would be the one that burns the seat.
 *
 * Four answers and each is a different fact, which is why none of them is `null`: `"eoa"` and
 * `"contract"` are what the link says, `"unlinked"` means nobody at this organisation holds a live
 * link for that address — so nothing is known about it and nothing should be claimed — and
 * `"unknown"` means the lookup itself failed. A failed lookup is reported as a failed lookup rather
 * than folded into `"unlinked"`, which would be a statement about the address that nobody made.
 * Both of the last two fail closed at the routes; they differ in what the supplier is told, and
 * telling somebody their wallet is unlinked when the truth is that we could not check sends them to
 * re-link a wallet that was linked all along.
 *
 * THE ORGANISATION AND NOT THE ASKER, which is the correction this module exists for. It used to
 * call `listMemberWallets`, which has no organisation filter in its SQL and relies on row-level
 * security — and the two permissive policies on `wallet_links` OR together to
 * `user_id = app.current_user_id()` for anybody who is not an administrator. Since 0011's
 * `wallet_links_live_address` is a GLOBAL unique index on a live
 * `(chain_namespace, chain_id, lower(address))`, only one person in the cluster may hold a live
 * link for the company Safe: every one of their colleagues resolved to `"unlinked"`, both routes
 * refused them, and the copy told them to link a wallet that index forbids them to link. Since
 * sub-project 1's custody decision is that the bidding wallet should be a company-owned Safe, the
 * recommended path was the one that broke. `orgLiveWalletKind` asks 0036's `SECURITY DEFINER`
 * scalar instead, which answers for a live link held by any member of the acting organisation —
 * and answers about one named address only, so a colleague's wallet list stays invisible.
 *
 * `eip155` AND `CHAIN_ID`, because that is the only pair a link is ever created with: the linking
 * action passes `chainNamespace: "eip155"` and `CHAIN_ID` (`app/app/[org]/settings/wallets/
 * actions.ts`), and the seat is claimed on that same chain. Asking about a different chain would be
 * asking about a wallet this build does not bid from — a Safe is a per-chain deployment, so the
 * same address on another chain is not the same account. The chain pair is therefore part of the
 * question and not context: changing `NEXT_PUBLIC_ARC_CHAIN_ID` makes every wallet linked under the
 * old id stop answering here, so both routes would refuse a Safe that is still linked.
 *
 * Address casing is left to the database. 0036 folds an `eip155` address before comparing, because
 * checksum casing is a typo guard rather than an identity, and does NOT fold other namespaces,
 * where case is data. Lowercasing here would duplicate half of that rule and contradict the other.
 */
export async function bidderAccountType(
  tenant: { userId: string; orgId: string },
  bidder: string,
): Promise<BidderAccountType> {
  try {
    const kind = await orgLiveWalletKind(tenant.userId, tenant.orgId, {
      chainNamespace: "eip155",
      chainId: CHAIN_ID,
      address: bidder,
    });
    return kind ?? "unlinked";
  } catch (e) {
    // The reason is for our logs. The caller learns that we could not check, which is not the same
    // sentence as "that wallet is not linked".
    console.error("could not resolve the bidder's account type", e);
    return "unknown";
  }
}
