import { QUALIFICATION_DESCRIPTION, QUALIFICATION_STATEMENT, purposeFor } from "@/lib/v2/qualification";
import { newChallenge } from "@sealedrfq/concordium";
import { PostgresChallengeStore } from "@sealedrfq/db";
import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { bidderAccountType } from "@/lib/v2/bidderWallet";
import { optionalTenant } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

const store = new PostgresChallengeStore();

/*
 * This route's own refusals, and they are deliberately not the verify route's words for the same
 * facts. Nothing is layered here — these are two endpoints, not two gates on one — but a shared
 * sentence would let a test of one pass against the other, and each is asserted as a literal in
 * `test/qualificationBinding.test.ts`.
 */
const NOT_SIGNED_IN =
  "sign in before asking for a challenge: a proof is made on behalf of a company, and which company that is comes from your session";
const NO_ACTIVE_ORGANISATION =
  "no organisation is active on this session, so a proof answering this challenge could not be recorded for any company; register your company or switch to it first";
const SESSION_UNREADABLE =
  "your session could not be read, so no challenge was issued; that is ours to fix rather than yours, and nothing you hold has been used";
/*
 * THE TWO REFUSALS THAT STOP A COMPANY BURNING ITS OWN SEAT, and the reason this route refuses
 * rather than warns.
 *
 * The qualifier records `claimedBy[tenderId][nullifier] = bidder`, and the nullifier's subject is
 * now the organisation, so it is the same value for every attempt that company makes on that
 * tender. A checksum-valid typo in `bidder` therefore parks the company's only seat on an address
 * nobody holds: `revoke` deletes the qualification and leaves `claimedBy` set, so the seat cannot
 * be freed by the supplier, by a rival, or by an operator holding `QUALIFIER_ROLE`. One typo, one
 * tender lost, permanently — which is exactly the kind of loss a warning is wrong for, because a
 * warning can be clicked through and this cannot be undone afterwards.
 *
 * The bidder must therefore be a live `wallet_links` row of the acting organisation. That also
 * agrees with sub-project 1's custody decision, where the bidding wallet is a company-owned Safe.
 *
 * OF THE ORGANISATION, AND IT IS WORTH SAYING WHAT THAT COST BEFORE IT WAS TRUE. The check asked
 * `listMemberWallets`, which row-level security scopes to the asker's own links for anybody who is
 * not an administrator, while the live-address index is global — so one person holds the link for
 * the company Safe and this refusal fired for all of their colleagues, telling them to link a
 * wallet the index forbids them to link. `bidderAccountType` now asks 0036's organisation-wide
 * scalar, and the sentence below says what the code checks and gives advice that can be taken.
 *
 * TWO SENTENCES, BECAUSE THEY ARE TWO FACTS. `"unlinked"` is a fact about the address. `"unknown"`
 * is a fact about us: the lookup failed, so we know nothing about the address at all. Both fail
 * closed, and they must not share wording — telling a supplier their wallet is not linked when the
 * truth is that we could not check sends them to re-link a wallet that was linked all along, and
 * sends nobody to look at our database.
 */
const BIDDER_NOT_LINKED =
  "that address is not a live wallet link of your organisation — nobody there has linked it, neither you nor a colleague — so no challenge was issued for it: a tender's seat is recorded against the address that claims it and can never be moved off it. Link that wallet from your own account and ask again; if linking is refused because the address is already linked to another account, that account has to revoke its link first, because only one live link exists per address";
const BIDDER_LINK_UNCHECKED =
  "that address could not be checked against your organisation's wallet links, so no challenge was issued; this is not us saying that address is unlinked — we could not check at all — and it is ours to fix rather than yours";

/**
 * Ask for something to prove.
 *
 * The server issues the challenge because a proof whose challenge the holder chose shows only
 * that they once held a credential, not that they are here now answering this tender. The
 * statement goes back with it so the wallet and the verifier are working from the same question,
 * and so the supplier can read what they are about to approve.
 *
 * SIGNED IN, WITH AN ACTIVE ORGANISATION, because this is the first step of an act whose result is
 * recorded against a company. The verify route refuses the same two states and is the enforcement;
 * refusing here as well is what keeps a supplier from being sent to their wallet for a proof that
 * could never be recorded — the wallet prompt is the expensive, irreversible step, and spending it
 * before saying "register your company" is the wrong order to learn that in.
 *
 * AND WITH THE BIDDER ADDRESS LINKED TO THAT ORGANISATION, for a reason that is not about tidiness:
 * a seat claimed for the wrong address can never be freed, by anybody, so this is the last moment
 * at which the mistake is still recoverable. An unlinked address is refused here rather than warned
 * about. A linked one is answered with its kind, so the Safe-versus-personal-wallet warning arrives
 * before the wallet prompt rather than beside the result, where it would be a notification.
 */
export async function POST(request: Request) {
  let tenderId: unknown;
  let bidder: unknown;
  try {
    ({ tenderId, bidder } = await request.json());
  } catch {
    return NextResponse.json({ error: "expected a JSON body" }, { status: 400 });
  }
  if (typeof tenderId !== "number" || !Number.isInteger(tenderId) || tenderId < 1) {
    return NextResponse.json({ error: "tenderId must be a positive integer" }, { status: 400 });
  }

  // Strict, so a checksum typo is refused here rather than bound into a purpose nobody can use.
  if (typeof bidder !== "string" || !isAddress(bidder)) {
    return NextResponse.json({ error: "bidder must be an EVM address" }, { status: 400 });
  }

  // Resolved before the challenge is minted, so the response is assembled from facts gathered
  // before anything was spent. `optionalTenant()` returns null rather than redirecting — a redirect
  // thrown in a route is swallowed — and never raises on a clone with no Clerk keys.
  const { tenant, signedIn, readable } = await optionalTenant();
  if (!tenant) {
    // A read that failed is ours, not the caller's: fail closed, but with its own sentence and a
    // 503, so nobody is told to sign in while they already are.
    if (!readable) {
      return NextResponse.json(
        { ok: false, reason: "session_unreadable", detail: SESSION_UNREADABLE },
        { status: 503 },
      );
    }
    // Two facts, two next steps.
    return NextResponse.json(
      signedIn
        ? { ok: false, reason: "no_active_organisation", detail: NO_ACTIVE_ORGANISATION }
        : { ok: false, reason: "not_signed_in", detail: NOT_SIGNED_IN },
      { status: 400 },
    );
  }

  /*
   * The address, before the challenge is minted: a supplier must not be sent to a wallet prompt for
   * a proof that could never be recorded, and the prompt is the expensive, irreversible-feeling
   * step. The verify route asks again, because a link can be revoked in the window between the two
   * and that is where the claim actually happens.
   */
  const accountType = await bidderAccountType(tenant, bidder);
  if (accountType === "unlinked") {
    return NextResponse.json(
      { ok: false, reason: "bidder_not_linked", detail: BIDDER_NOT_LINKED },
      { status: 400 },
    );
  }
  if (accountType === "unknown") {
    // Ours, not theirs: a 503 and its own sentence, and no challenge, because a seat claimed for an
    // address we could not check is the same irreversible loss as one claimed for a typo.
    return NextResponse.json(
      { ok: false, reason: "bidder_link_unchecked", detail: BIDDER_LINK_UNCHECKED },
      { status: 503 },
    );
  }

  const challenge = newChallenge(purposeFor(tenderId, bidder));
  try {
    await store.issue(challenge);
  } catch {
    // The reason is for our logs. A caller learns only that it did not work.
    return NextResponse.json({ error: "could not issue a challenge" }, { status: 503 });
  }
  return NextResponse.json({
    challenge: challenge.challenge,
    expiresAt: new Date(challenge.expiresAt).toISOString(),
    statement: QUALIFICATION_STATEMENT,
    description: QUALIFICATION_DESCRIPTION,
    // Only `"eoa"` or `"contract"` can reach here; the other two were refused above.
    bidderAccountType: accountType,
  });
}
