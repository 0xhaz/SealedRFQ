/**
 * The on-chain evidence this deployment can point at today, and the one rule for linking to it:
 * a hash is only ever rendered next to the network it was recorded on.
 *
 * Arc links are built from the Arc *testnet* definition, not from `lib/chain.ts`'s `explorerTx`.
 * That helper follows whichever chain the build targets, which is right for live actions and wrong
 * here: these hashes were recorded on 5042002, so a build pointed anywhere else must not resolve
 * them against its own explorer. This repo has already shipped testnet hashes behind a mainnet
 * explorer once.
 *
 * Nothing here is attributed to a particular organisation or request. The workspace schema holds
 * no link from a request to an RFQ number or from an organisation to a wallet's qualification, so
 * the honest scope of this list is "what this deployment has on chain", and the pages say so.
 */
import { arcTest } from "@sealedrfq/shared";
import v2 from "../deployments/5042002-v2.json";
import { agentRegistration } from "./agentRegistration";

export const ARC_NETWORK = { id: arcTest.id, name: "Arc testnet" } as const;
export const CONCORDIUM_NETWORK = { name: "Concordium testnet" } as const;

const ARC_EXPLORER = arcTest.blockExplorers.default.url;
/*
 * CCDExplorer's testnet lives at `ccdexplorer.io/testnet`, NOT at `testnet.ccdexplorer.io`.
 *
 * The subdomain stopped resolving, so every Concordium link this application served — the agent
 * account, the registry instance, the registration transaction — landed on a browser error. The
 * evidence page's whole argument is "do not take our word for it, go and look", and the links
 * that carry it were dead while the page itself was perfectly healthy: nothing here could tell,
 * because an outbound link's fate is not something the server that prints it ever learns.
 */
const CCD_EXPLORER = "https://ccdexplorer.io/testnet";

export const arcTxUrl = (hash: string) => `${ARC_EXPLORER}/tx/${hash}`;
export const arcAddressUrl = (address: string) => `${ARC_EXPLORER}/address/${address}`;
export const ccdTxUrl = (hash: string) => `${CCD_EXPLORER}/transaction/${hash}`;
export const ccdAccountUrl = (address: string) => `${CCD_EXPLORER}/account/${address}`;
export const ccdInstanceUrl = (index: string) => `${CCD_EXPLORER}/instance/${index.replace(".", "/")}`;

/** "Arc testnet (5042002)": the label every Arc hash on these pages carries. */
export const arcLabel = `${ARC_NETWORK.name} (${ARC_NETWORK.id})`;

export type EvidenceLink = { label: string; network: string; href: string; value: string };

/**
 * The first qualification recorded from a real Concordium identity, as `docs/g3-evidence.md` and
 * the deployment note describe it. Epoch 6535 is the Concordium epoch the proof's certificate was
 * issued in; it is recorded here rather than read, because reading it needs the agent service.
 */
export const QUALIFICATION = {
  tx: "0x9e92083efb15e497b0a1e58ef00eb0ddcf038f5b25dfb7704aa9a228fbf2c390",
  bidder: "0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae",
  tenderId: 1,
  concordiumEpoch: 6535,
} as const;

export const RFQ_ONE = {
  id: 1,
  createTx: "0x65299ea3f93c7d400bd3049f8e1505189a5aea1b27e22dadccffee5f793e0149",
  requireConcordiumTx: "0xfc134ee01ba43c8e3912432de4397b256323a1288c8a6282a4090540519f03a0",
  registry: v2.QualifiedRFQRegistryV2,
} as const;

export function arcEvidenceLinks(): EvidenceLink[] {
  return [
    { label: "Qualification recorded", tx: QUALIFICATION.tx },
    { label: "RFQ 1 created", tx: RFQ_ONE.createTx },
    { label: "RFQ 1 gated to Concordium-qualified bidders", tx: RFQ_ONE.requireConcordiumTx },
    { label: "Committee registered for period " + v2.committee.period, tx: v2.committee.tx },
  ].map(({ label, tx }) => ({ label, network: arcLabel, href: arcTxUrl(tx), value: tx }));
}

export function concordiumEvidenceLinks(): EvidenceLink[] {
  if (!agentRegistration) return [];
  const t = agentRegistration.transactions;
  const rows = [
    ["Signing key bound (CIS-8)", t.keyBinding],
    ["Agent 1 registered (CIS-8004)", t.register],
    ["Agent card hash anchored", t.anchorHash],
  ] as const;
  return rows.flatMap(([label, value]) =>
    value ? [{ label, network: CONCORDIUM_NETWORK.name, href: ccdTxUrl(value), value }] : [],
  );
}

/**
 * RFQ numbers are small positive integers on chain. Anything else is refused before it becomes a
 * URL, so the check form cannot be used to send a visitor somewhere other than `/audit/<n>`.
 */
export function parseRfqNumber(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[1-9]\d{0,8}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}
