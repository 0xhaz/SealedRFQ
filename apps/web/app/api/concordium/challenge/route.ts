import { QUALIFICATION_DESCRIPTION, QUALIFICATION_STATEMENT, purposeFor } from "@/lib/v2/qualification";
import { newChallenge } from "@sealedrfq/concordium";
import { PostgresChallengeStore } from "@sealedrfq/db";
import { listMemberWallets } from "@sealedrfq/db/signers";
import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { optionalTenant } from "@/lib/v2/tenant";

export const dynamic = "force-dynamic";

const store = new PostgresChallengeStore();

/*
 * This route's own two refusals, and they are deliberately not the verify route's words for the
 * same two facts. Nothing is layered here — these are two endpoints, not two gates on one — but a
 * shared sentence would let a test of one pass against the other, and both are asserted as
 * literals in `test/qualificationBinding.test.ts`.
 */
const NOT_SIGNED_IN =
  "sign in before asking for a challenge: a proof is made on behalf of a company, and which company that is comes from your session";
const NO_ACTIVE_ORGANISATION =
  "no organisation is active on this session, so a proof answering this challenge could not be recorded for any company; register your company or switch to it first";
const SESSION_UNREADABLE =
  "your session could not be read, so no challenge was issued; that is ours to fix rather than yours, and nothing you hold has been used";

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
 * It also answers what kind of account the bidder address is, for the same reason: a warning that
 * arrives with the result arrives after the seat is claimed, which makes it a notification.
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

  const bidderAccountType = await accountTypeOf(tenant, bidder);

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
    bidderAccountType,
  });
}

/**
 * What kind of account the bidder address is, as this organisation's own wallet links record it.
 *
 * Four answers and each is a different fact, which is why none of them is `null`: `"eoa"` and
 * `"contract"` are what the link says, `"unlinked"` means this organisation has no live link for
 * that address — so nothing is known about it and nothing should be claimed — and `"unknown"` means
 * the lookup itself failed. A failed lookup is reported as a failed lookup rather than folded into
 * `"unlinked"`, which would be a statement about the address that nobody made.
 *
 * Addresses are compared lowercased: a checksummed and a plain spelling of one address are one
 * address, and `wallet_links` is not guaranteed to hold the same casing the caller typed.
 *
 * `listMemberWallets` reads through row-level security, so an administrator sees colleagues' links
 * and anybody else sees only their own. A member asking about a colleague's linked Safe therefore
 * gets `"unlinked"`, which is correct for this purpose: it says only that we are not going to
 * warn, never that the address is an ordinary key.
 */
async function accountTypeOf(
  tenant: { userId: string; orgId: string },
  bidder: string,
): Promise<"eoa" | "contract" | "unlinked" | "unknown"> {
  try {
    const wallets = await listMemberWallets(tenant.userId, tenant.orgId);
    const link = wallets.find((w) => w.address.toLowerCase() === bidder.toLowerCase());
    return link ? link.account_type : "unlinked";
  } catch (e) {
    // Not fatal: the challenge is this route's job and a missing warning must not stop a proof.
    console.error("could not resolve the bidder's account type", e);
    return "unknown";
  }
}
