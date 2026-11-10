/**
 * Run the Concordium badge checks for an agent a supplier registers, live, every time.
 *
 * This deliberately does not reuse `badgeEvidence.ts`, which caches. That cache is right for a
 * public dashboard that is looked at far more often than it changes. Here the two callers are a
 * person who has just typed an agent id into a registration form and a person who has just pressed
 * "verify again". Serving either a result from five minutes ago would answer a question they did
 * not ask, and the point of re-verifying is that the answer is about now. The database row, with
 * its `verification_checked_at`, is the record of when; this function is the act.
 *
 * The SDK import is deferred for the reason badgeEvidence.ts gives: it brings wasm, and this must
 * not be paid by every server component that merely imports the module.
 */
import type { BadgeEvidence } from "@sealedrfq/concordium/verifyAgent";
import { agentRegistration } from "./agentRegistration";

const NODES: Record<string, string> = {
  testnet: "grpc.testnet.concordium.com",
  mainnet: "grpc.mainnet.concordium.software",
};

/**
 * The network agents are verified against. Follows the deployment's own registration when there is
 * one, because the platform's registry addresses are per network and an agent id means nothing
 * without one; `CCD_NETWORK` overrides it, and testnet is the default.
 */
export function badgeNetwork(): "testnet" | "mainnet" {
  const n = process.env.CCD_NETWORK ?? agentRegistration?.network ?? "testnet";
  return n === "mainnet" ? "mainnet" : "testnet";
}

export async function verifyBadgeNow(agentId: string): Promise<BadgeEvidence> {
  const network = badgeNetwork();
  const [{ verifyAgentBadge }, { ConcordiumGRPCNodeClient, credentials }] = await Promise.all([
    import("@sealedrfq/concordium/verifyAgent"),
    import("@concordium/web-sdk/nodejs"),
  ]);
  const host = process.env.CCD_GRPC_HOST ?? NODES[network] ?? NODES.testnet;
  const port = Number(process.env.CCD_GRPC_PORT ?? 20000);
  const client = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl());
  return verifyAgentBadge({ client, agentId: BigInt(agentId), network });
}
