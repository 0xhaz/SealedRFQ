import { readFileSync } from "node:fs";
import { Injectable, Logger } from "@nestjs/common";
import {
  AgenticCommerceAbi,
  AttestationLogAbi,
  RFQRegistryAbi,
  SealedRFQAdapterAbi,
  arcMainnet,
  arcTest,
} from "@sealedrfq/shared";
import {
  http,
  type Hex,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export type Role =
  | "EVALUATOR"
  | "AWARDER"
  | "VERIFIER"
  | "ATTESTOR"
  | "ARBITER"
  | "ADMIN"
  | "CCD_QUALIFIER";

type Deployment = {
  chainId: number;
  startBlock: number;
  RFQRegistry: Hex;
  SealedRFQAdapter: Hex;
  AgenticCommerce: Hex;
  AttestationLog: Hex;
  ProcurementPolicy: Hex;
};

/**
 * Read a deployment file in either shape this repository writes.
 *
 * A V1 file names every contract at the top level. A V2 file names only the contracts that run
 * was responsible for — `QualifiedRFQRegistryV2` and the two Concordium ones — and keeps the
 * addresses it inherited under `reused`, so that the file says what was deployed rather than
 * restating a deployment it did not make.
 *
 * Flattening it here, rather than writing a third file that merges the two, is the point: a merged
 * file is a second copy of five addresses, and the failure it invites is the quiet one where the
 * copy is a redeploy behind. The agent then indexes a contract nobody is using any more and
 * reports a clean, caught-up, empty history — which is exactly how a nine-week-old agent went
 * unnoticed. `reused` loses to a top-level key, so an explicit override still wins.
 */
export function readDeployment(path: string): Deployment {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const reused = (raw.reused ?? {}) as Record<string, unknown>;
  const flat = { ...reused, ...raw } as Record<string, unknown>;
  const registry = (flat.RFQRegistry ?? flat.QualifiedRFQRegistryV2) as Hex | undefined;
  if (!registry) {
    throw new Error(
      `${path} names no registry: expected RFQRegistry or QualifiedRFQRegistryV2. A file without one would index nothing and look healthy doing it.`,
    );
  }
  if (typeof flat.startBlock !== "number") {
    // Without it the indexer starts from the cursor or from `undefined`, and a backfill that
    // begins at block NaN fails in a way that reads as an RPC problem.
    throw new Error(`${path} has no startBlock, so the indexer has nowhere to begin`);
  }
  return { ...(flat as unknown as Deployment), RFQRegistry: registry };
}

/**
 * One viem client for reads, one wallet per role for writes. Each agent role holds its own key so
 * a leaked evaluator key can score and attest but can never award or move escrow.
 */
@Injectable()
export class ChainService {
  private readonly log = new Logger(ChainService.name);
  readonly chainId = Number(process.env.ARC_CHAIN_ID ?? 5042002);
  readonly chain = this.chainId === arcMainnet.id ? arcMainnet : arcTest;
  readonly deployment: Deployment;
  /** Explicitly typed: pnpm keeps several viem copies, so inferred client types are not portable. */
  readonly publicClient: PublicClient;

  constructor() {
    const path = process.env.DEPLOYMENT_JSON ?? `../../contracts/deployments/${this.chainId}.json`;
    this.deployment = readDeployment(path);
    const rpc = process.env.ARC_RPC_URL ?? this.chain.rpcUrls.default.http[0];
    this.publicClient = createPublicClient({
      chain: this.chain,
      transport: http(rpc),
    }) as PublicClient;
    /*
     * The chain id is said out loud beside the registry because the two can disagree and the
     * symptom is silence. An agent pointed at one chain's contracts while the application runs on
     * another answers every question correctly — about tenders nobody is looking at — and its
     * health check reports a caught-up indexer the whole time.
     */
    if (this.deployment.chainId !== this.chainId) {
      throw new Error(
        `ARC_CHAIN_ID is ${this.chainId} and ${path} is for chain ${this.deployment.chainId}: one of the two is wrong, and guessing which would index the wrong chain quietly`,
      );
    }
    this.log.log(
      `chain ${this.chainId} · registry ${this.deployment.RFQRegistry} · from block ${this.deployment.startBlock}`,
    );
  }

  get registry() {
    return { address: this.deployment.RFQRegistry, abi: RFQRegistryAbi } as const;
  }
  get adapter() {
    return { address: this.deployment.SealedRFQAdapter, abi: SealedRFQAdapterAbi } as const;
  }
  get attestationLog() {
    return { address: this.deployment.AttestationLog, abi: AttestationLogAbi } as const;
  }
  get acp() {
    return { address: this.deployment.AgenticCommerce, abi: AgenticCommerceAbi } as const;
  }

  hasKey(role: Role) {
    return Boolean(process.env[`${role}_PK`]);
  }

  /** Wallet client for a role. Throws rather than silently falling back to another key. */
  wallet(role: Role): WalletClient {
    const pk = process.env[`${role}_PK`];
    if (!pk) throw new Error(`${role}_PK is not set: this agent cannot act as ${role}`);
    const rpc = process.env.ARC_RPC_URL ?? this.chain.rpcUrls.default.http[0];
    return createWalletClient({
      account: privateKeyToAccount(pk as Hex),
      chain: this.chain,
      transport: http(rpc),
    });
  }

  address(role: Role) {
    const pk = process.env[`${role}_PK`];
    return pk ? privateKeyToAccount(pk as Hex).address : null;
  }

  /**
   * Send a write as `role`. Callers pass only what the call is; the chain and the signing account
   * come from the role's own wallet, so a call can never be sent from the wrong key by accident.
   *
   * Arc finality is deterministic: one confirmation is final, so never count confirmations.
   */
  async send(
    role: Role,
    request: {
      address: Hex;
      abi: readonly unknown[];
      functionName: string;
      args?: readonly unknown[];
    },
  ) {
    const wallet = this.wallet(role);
    const hash = await wallet.writeContract({
      ...request,
      chain: this.chain,
      account: wallet.account ?? null,
    } as never);
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${role} tx reverted: ${hash}`);
    return hash;
  }
}
