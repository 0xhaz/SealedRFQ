import type { WalletSignatureResult } from "@sealedrfq/shared";
import { verifyWalletSignature } from "@sealedrfq/shared";
import { type Address, type Hex, type PublicClient, isAddress } from "viem";

/**
 * The text a wallet signs to be linked, and the check that it was signed.
 *
 * Rebuilt on the server at verification time from the session, never accepted from the client. If
 * the client chose the text, a signature would prove only that the key once signed something; here
 * the text names this address, this chain, this person, this organisation and a single-use nonce
 * the server issued, so a signature collected for one purpose or one person cannot be replayed for
 * another. The organisation is in the text rather than in a database column because
 * `wallet_challenges` has no such column and a link belongs to a person, not an organisation: the
 * binding is therefore enforced by the signature, not by a row.
 */
export function linkMessage(input: {
  address: string;
  chainId: number;
  userId: string;
  orgId: string;
  nonce: string;
}): string {
  return [
    "SealedRFQ wallet link",
    "Sign to link this wallet to your SealedRFQ account. This does not move funds.",
    `Address: ${input.address.toLowerCase()}`,
    `Chain: eip155:${input.chainId}`,
    `Account: ${input.userId}`,
    `Organisation: ${input.orgId}`,
    `Nonce: ${input.nonce}`,
  ].join("\n");
}

export type LinkOutcome =
  | { status: "linked"; accountType: "eoa" | "contract" }
  /** The wallet answered and the answer was no. Signing again may help. */
  | { status: "invalid"; reason: string }
  /** We could not ask. Says nothing about the signature; retrying later is the right response. */
  | { status: "unreachable" }
  /** The nonce is unknown, spent, expired or for another address. A new challenge is needed. */
  | { status: "challenge"; reason: string };

export type LinkDeps = {
  client: PublicClient;
  chainId: number;
  link: (input: {
    userId: string;
    chainNamespace: string;
    chainId: number;
    address: string;
    challengeId: string;
    accountType: "eoa" | "contract";
  }) => Promise<string>;
  verify?: (i: Parameters<typeof verifyWalletSignature>[0]) => Promise<WalletSignatureResult>;
};

/**
 * Verify, then spend the challenge and link. In that order so a wrong signature does not burn the
 * nonce, and so nothing is written unless the check said yes. Outages are kept apart from refusals
 * all the way to the page: `verifyWalletSignature` throws when the chain cannot be asked, and that
 * must not be rendered as "invalid signature".
 */
export async function verifyAndLink(
  deps: LinkDeps,
  input: { userId: string; orgId: string; address: string; nonce: string; signature: string },
): Promise<LinkOutcome> {
  if (!isAddress(input.address)) return { status: "invalid", reason: "not an EVM address" };
  if (!/^0x[0-9a-fA-F]+$/.test(input.signature)) {
    return { status: "invalid", reason: "signature is not hex" };
  }
  const verify = deps.verify ?? verifyWalletSignature;
  let result: WalletSignatureResult;
  try {
    result = await verify({
      client: deps.client,
      chainId: deps.chainId,
      address: input.address as Address,
      message: linkMessage({ ...input, chainId: deps.chainId }),
      signature: input.signature as Hex,
    });
  } catch {
    return { status: "unreachable" };
  }
  if (!result.ok) return { status: "invalid", reason: result.reason ?? "signature did not verify" };

  try {
    await deps.link({
      userId: input.userId,
      chainNamespace: "eip155",
      chainId: result.chainId,
      address: input.address,
      challengeId: input.nonce,
      accountType: result.accountType,
    });
  } catch (e) {
    const msg = (e as Error).message ?? "";
    if (/challenge is/.test(msg) || /different address/.test(msg)) {
      return { status: "challenge", reason: "that challenge is spent, expired or was not issued for this address" };
    }
    // A live link for this address already exists (unique index): not a challenge problem.
    if ((e as { code?: string }).code === "23505") {
      return { status: "invalid", reason: "this address is already linked to an account" };
    }
    throw e;
  }
  return { status: "linked", accountType: result.accountType };
}
