/**
 * Presenting a recorded request → RFQ link, and the one rule for it: a hash is only ever rendered
 * next to the network it was recorded on.
 *
 * `lib/v2/auditEvidence.ts` makes the same point about this deployment's fixed hashes and gives the
 * reason — this repo has shipped testnet hashes behind a mainnet explorer once. A recorded link
 * carries its own `chainId`, so there is no need to guess: a row from a chain this build has no
 * explorer for shows its hash as text rather than as a link to the wrong chain's explorer.
 */
import { arcMainnet, arcTest } from "@sealedrfq/shared";
import type { ChainTender } from "@sealedrfq/db/chainTenders";

export type TenderExplorer = {
  label: string;
  txUrl: (hash: string) => string;
  addressUrl: (address: string) => string;
};

const EXPLORERS: Record<number, TenderExplorer> = {};
for (const c of [arcTest, arcMainnet]) {
  const base = c.blockExplorers.default.url;
  EXPLORERS[c.id] = {
    label: `${c.name} (${c.id})`,
    txUrl: (hash) => `${base}/tx/${hash}`,
    addressUrl: (address) => `${base}/address/${address}`,
  };
}

/**
 * The explorer for the chain a link was recorded against, or null.
 *
 * Null for an eip155 chain with no explorer here — a local anvil run, most obviously, whose hashes
 * resolve nowhere — and for any non-eip155 namespace, since those hashes are not EVM transaction
 * hashes at all.
 */
export function tenderExplorer(link: {
  chainNamespace: string;
  chainId: number;
}): TenderExplorer | null {
  if (link.chainNamespace !== "eip155") return null;
  return EXPLORERS[link.chainId] ?? null;
}

/** "Arc testnet (5042002)", or a bare CAIP-2 id when the chain is one we have no name for. */
export const chainLabel = (link: { chainNamespace: string; chainId: number }) =>
  tenderExplorer(link)?.label ?? `${link.chainNamespace}:${link.chainId}`;

/**
 * What a recorded link does and does not claim, in one sentence per case.
 *
 * `tenderId` is the qualification period the tender gates on; it equals the RFQ id on this
 * deployment, because `QualifiedRFQRegistryV2` scopes a qualification to the tender it was obtained
 * for and uses the RFQ id as that scope. Null means the tender takes bids from any address that is
 * invited, with no Concordium check — which is a real and publishable choice, so it is stated
 * rather than hidden.
 */
export function describeGate(link: Pick<ChainTender, "tenderId" | "rfqId">): string {
  if (link.tenderId === null) {
    return "No Concordium check: any invited address may bid. Qualification was not required for this tender.";
  }
  if (link.tenderId === link.rfqId) {
    return "Only bidders holding an unexpired Concordium qualification for this tender may bid, re-checked when the award moves money.";
  }
  return `Gated on qualification period ${link.tenderId}, which is not this tender's own id — recorded that way, and not something this page will explain away.`;
}

/** Groups links by the request they belong to, for an index that lists many requests. */
export function byRequest(links: ChainTender[]): Map<string, ChainTender[]> {
  const out = new Map<string, ChainTender[]>();
  for (const link of links) {
    const held = out.get(link.requestId);
    if (held) held.push(link);
    else out.set(link.requestId, [link]);
  }
  return out;
}
