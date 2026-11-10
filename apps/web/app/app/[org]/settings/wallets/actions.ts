"use server";

import { CHAIN_ID, chain, rpcUrls } from "@/lib/chain";
import { parseNominationForm } from "@/lib/v2/signerForm";
import { type Tenant, sessionTenant } from "@/lib/v2/tenant";
import { linkMessage, verifyAndLink } from "@/lib/v2/walletLink";
import { auth } from "@clerk/nextjs/server";
import { linkWallet } from "@sealedrfq/db/identity";
import {
  SignerError,
  issueWalletChallenge,
  nominateSigner,
  revokeSigner,
  revokeWalletLink,
} from "@sealedrfq/db/signers";
import { revalidatePath } from "next/cache";
import { createPublicClient, fallback, http, isAddress } from "viem";

/**
 * Administrator-only, and says so itself. The page hides controls from a member, which is a
 * convenience; this check and, beneath it, the policies of migration 0016 are what refuse.
 */
async function requireAdmin(): Promise<Tenant> {
  const tenant = await sessionTenant();
  if (!tenant) throw new SignerError("you are not signed in to an organization");
  const { has } = await auth();
  if (!has({ role: "org:admin" })) {
    throw new SignerError("only an organisation administrator can do that");
  }
  return tenant;
}

export type WalletResult = { ok: true; note?: string } | { ok: false; error: string };

const fail = (e: unknown): WalletResult => ({
  ok: false,
  error: e instanceof SignerError ? e.message : "something went wrong",
});
const refresh = (seg: string) => revalidatePath(`/app/${seg}/settings/wallets`);

export type ChallengeResult =
  | { ok: true; nonce: string; message: string; expiresAt: string }
  | { ok: false; error: string };

/**
 * Issue the text to sign. The server picks the nonce and builds the whole message, so what the
 * wallet is asked to sign is not something the browser chose.
 */
export async function requestLinkChallengeAction(address: string): Promise<ChallengeResult> {
  try {
    const { userId, orgId } = await requireAdmin();
    if (!isAddress(address)) return { ok: false, error: "that is not an EVM address" };
    const { nonce, expiresAt } = await issueWalletChallenge(userId, address.toLowerCase());
    return {
      ok: true,
      nonce,
      expiresAt: expiresAt.toISOString(),
      message: linkMessage({ address, chainId: CHAIN_ID, userId, orgId, nonce }),
    };
  } catch (e) {
    return { ok: false, error: e instanceof SignerError ? e.message : "something went wrong" };
  }
}

export async function linkWalletAction(
  address: string,
  nonce: string,
  signature: string,
): Promise<WalletResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const client = createPublicClient({ chain, transport: fallback(rpcUrls.map((u) => http(u))) });
    const out = await verifyAndLink(
      { client: client as never, chainId: CHAIN_ID, link: linkWallet },
      { userId, orgId, address, nonce, signature },
    );
    switch (out.status) {
      case "linked":
        refresh(orgSegment);
        return {
          ok: true,
          note:
            out.accountType === "contract"
              ? "Linked as a smart-contract account (EIP-1271 answered yes)."
              : "Linked as an externally owned account (signature recovered to this address).",
        };
      case "unreachable":
        return {
          ok: false,
          error:
            "The Arc node could not be reached, so nothing was checked and nothing was linked. This is not a verdict on your signature. Try again in a moment.",
        };
      case "invalid":
        return { ok: false, error: `Not linked: ${out.reason}.` };
      case "challenge":
        return { ok: false, error: `Not linked: ${out.reason}. Start again to get a new challenge.` };
    }
  } catch (e) {
    return fail(e);
  }
}

export async function unlinkWalletAction(linkId: string): Promise<WalletResult> {
  try {
    const { userId, orgSegment } = await requireAdmin();
    const n = await revokeWalletLink(userId, linkId);
    if (n === 0) return { ok: false, error: "nothing was revoked: only you can unlink your own wallet" };
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function nominateSignerAction(form: FormData): Promise<WalletResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const parsed = parseNominationForm(form);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    await nominateSigner(userId, orgId, parsed.value);
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function revokeSignerAction(signerId: string): Promise<WalletResult> {
  try {
    const { userId, orgId, orgSegment } = await requireAdmin();
    const n = await revokeSigner(userId, orgId, signerId);
    if (n === 0) return { ok: false, error: "nothing was revoked: already revoked, or not this organisation's" };
    refresh(orgSegment);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}
