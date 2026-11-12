#!/usr/bin/env node
/**
 * Register the Concordium committee for the current reward period in the Arc epoch registry.
 *
 * The registry is fail-closed: it refuses a certificate from a period it has no committee for,
 * so this has to run before any qualification works and again every reward period — once a day,
 * since a period is 24 one-hour epochs. A registry that has fallen behind refuses everything,
 * which is the intended failure and still needs someone to notice.
 *
 * The committee is asserted rather than proven, because Concordium exposes no state proof for it.
 * What makes that tolerable is that the assertion is public and falsifiable: anyone can read the
 * same committee off a Concordium node and check the hash registered here against it. That is a
 * weaker claim than a proof and is described as one.
 *
 * Three states have to stay apart here, and conflating any two of them is how this goes wrong:
 * the registry is current; the registry is behind and can be fixed now; and the registry is
 * behind because Concordium has not entered the period yet, so there is nothing to read. The last
 * of those happens at every reward period boundary, lasts minutes, needs nobody, and an earlier
 * version of this script exited non-zero on it with a message about clocks disagreeing.
 *
 * A node that cannot be reached is a fourth answer and not a verdict on the registry.
 * `classifyTransition` holds that decision, pure and unit-tested, so the cases that cannot be
 * arranged against a live chain are still covered.
 *
 * Usage:
 *   node scripts/concordium/update-committee.mjs [--dry-run]
 *   node scripts/concordium/update-committee.mjs --check [--json]
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { classifyTransition } from "@sealedrfq/concordium";
import { fetchFinalityProof, readFinalizedEpoch } from "@sealedrfq/concordium/finality";
import { http, createPublicClient, createWalletClient, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ROOT = resolve(import.meta.dirname, "../..");
const dryRun = process.argv.includes("--dry-run");
/** Report whether the registry is current and exit non-zero if not. Needs no signing key. */
const checkOnly = process.argv.includes("--check");
/** Machine-readable, so a dashboard consumes the state rather than parsing a sentence. */
const jsonOut = process.argv.includes("--json");

function die(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

// Locally, read the env file so nothing lands in shell history. In CI there is no file and the
// values come from the environment already, so a missing file is normal rather than an error.
// Overridable through CCD_ENV_FILE rather than a flag: Node has its own `--env-file` and would
// consume the argument before this script ever saw it, failing with a message about a file this
// script never asked for.
const ENV_FILE = process.env.CCD_ENV_FILE
  ? resolve(process.env.CCD_ENV_FILE)
  : resolve(ROOT, ".env.testnet");
try {
  for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    const value = t.slice(eq + 1).trim();
    if (value && process.env[key] === undefined) process.env[key] = value;
  }
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}

const REGISTRY = process.env.V2_EPOCH_REGISTRY;
const RPC = process.env.ARC_TESTNET_RPC_URL;
const PK = process.env.ADMIN_PK;
if (!REGISTRY || !RPC) die("V2_EPOCH_REGISTRY and ARC_TESTNET_RPC_URL must be set");
const REWARD_PERIOD_EPOCHS = BigInt(process.env.CCD_REWARD_PERIOD_EPOCHS ?? 24);
// A dry run sends nothing, so it has no business demanding a signing key. It did, which meant the
// one mode safe to run anywhere was the one mode that needed the secret.
if (!PK && !checkOnly && !dryRun) {
  die("ADMIN_PK must be set, or pass --check or --dry-run to report without updating");
}

const ABI = parseAbi([
  "function currentPeriod() view returns (uint64)",
  "function currentEpoch() view returns (uint64)",
  "function periodsBehind() view returns (uint64)",
  "function latestPeriod() view returns (uint64)",
  // The gate the contract actually applies. `periodsBehind` is a gap, and a gap of zero does not
  // imply the gate is open: register a period ahead of the clock while the clock's own is missing
  // and `periodsBehind` reads 0 while every qualification is refused.
  "function isFresh() view returns (bool)",
  "function proposeCommittee(uint64 period, bytes32 membersHash, uint128 totalStake)",
  "function committees(uint64 period) view returns (bytes32 membersHash, uint128 totalStake, uint64 registeredAt, bool present)",
]);

const arc = {
  id: Number(process.env.ARC_CHAIN_ID ?? 5042002),
  name: "arc-testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 6 },
  rpcUrls: { default: { http: [RPC] } },
};
const publicClient = createPublicClient({ chain: arc, transport: http(RPC) });
const account = PK ? privateKeyToAccount(PK.startsWith("0x") ? PK : `0x${PK}`) : undefined;
const wallet = account
  ? createWalletClient({ account, chain: arc, transport: http(RPC) })
  : undefined;

const ccd = new ConcordiumGRPCNodeClient(
  process.env.CCD_GRPC_HOST ?? "grpc.testnet.concordium.com",
  Number(process.env.CCD_GRPC_PORT ?? 20000),
  credentials.createSsl(),
);

const read = (functionName) =>
  publicClient.readContract({ address: REGISTRY, abi: ABI, functionName });

const [period, epoch, behind, latestPeriod, fresh] = await Promise.all([
  read("currentPeriod"),
  read("currentEpoch"),
  read("periodsBehind"),
  read("latestPeriod"),
  read("isFresh"),
]);

// Asked of the node, not assumed, so a boundary can be told apart from a neglected registry.
const concordium = await readFinalizedEpoch(ccd);
const state = classifyTransition(
  { currentEpoch: epoch, currentPeriod: period, latestPeriod, currentPeriodPresent: fresh },
  concordium,
  { rewardPeriodEpochs: REWARD_PERIOD_EPOCHS },
);

if (jsonOut) {
  // For a dashboard, which needs the distinction rather than a paragraph about it.
  console.log(
    JSON.stringify(
      {
        registry: REGISTRY,
        arcEpoch: String(epoch),
        arcPeriod: String(period),
        latestPeriod: String(latestPeriod),
        concordiumEpoch: concordium.reachable ? String(concordium.finalizedEpoch) : null,
        concordiumUnreachable: concordium.reachable ? null : concordium.reason,
        ...state,
        periodsBehind: String(state.periodsBehind),
        epochsBehind: state.epochsBehind === undefined ? null : String(state.epochsBehind),
        epochsAhead: state.epochsAhead === undefined ? null : String(state.epochsAhead),
        registrablePeriod:
          state.registrablePeriod === undefined ? null : String(state.registrablePeriod),
      },
      null,
      2,
    ),
  );
} else {
  console.log(`\nregistry        ${REGISTRY}`);
  console.log(`updater         ${account?.address ?? "(none: reporting only)"}`);
  console.log(`arc epoch/period  ${epoch} / ${period}`);
  console.log(
    `ccd epoch         ${concordium.reachable ? concordium.finalizedEpoch : `unreachable (${concordium.reason})`}`,
  );
  console.log(`latest registered ${latestPeriod}, periods behind ${behind}`);
  console.log(`gate              ${state.gateOpen ? "open" : "SHUT — qualification is refused"}`);
  console.log(`\n[${state.severity}] ${state.state}: ${state.summary}\n`);
}

if (checkOnly) {
  // Exit on the gate, not on the gap: `periodsBehind` can read zero while the gate is shut. The
  // message above says which of the five states it is, so a boundary blip is distinguishable in a
  // log from a registry nobody has updated for a day, even though both are fail-closed and both
  // exit non-zero.
  process.exit(state.gateOpen ? 0 : 1);
}

if (state.state === "clock-disagreement") {
  die(
    `${state.summary}.\n  Registering a committee against the wrong period makes it unusable, silently.`,
  );
}

if (state.state === "unreachable") {
  die(`Concordium could not be reached, so there is no committee to read: ${concordium.reason}`);
}

if (state.severity === "wait" && state.state !== "unreachable") {
  // Not a failure, in either direction. Either the committee for this period does not exist yet
  // anywhere, or it exists under a period the registry's clock has not reached; the next
  // scheduled run finds it. Exiting non-zero here would have trained everyone to ignore a red job
  // at every reward period boundary, which costs more than it buys.
  console.log("  nothing to register yet; the next run will pick it up.\n");
  process.exit(0);
}

// The committee comes from a real finalized block, so what is registered is what actually signs.
const proof = await fetchFinalityProof(ccd, { rewardPeriodEpochs: REWARD_PERIOD_EPOCHS });
console.log(`\ncommittee from block ${proof.blockHash}`);
console.log(`  epoch ${proof.epoch}, ${proof.signedStakeBps} bps of stake signed`);
console.log(`  membersHash ${proof.membersHash}`);
console.log(`  totalStake  ${proof.totalStake}`);

// The registry's clock, not Concordium's: they are derived from the same era genesis, but a
// drifting Arc timestamp would otherwise register a committee against the wrong period.
// Derived inside `fetchFinalityProof` from the certificate's own epoch, rather than a second time
// here: two derivations of the same number is how one of them ends up wrong.
if (proof.period !== period) {
  die(
    `the certificate is from period ${proof.period} but the registry says ${period}.\n  The classification above said ${state.state}; this is a second, later disagreement.\n  Registering a committee against the wrong period makes it unusable, silently.`,
  );
}

const existing = await publicClient.readContract({
  address: REGISTRY,
  abi: ABI,
  functionName: "committees",
  args: [period],
});
if (existing[0] === proof.membersHash) {
  console.log(`\nperiod ${period} already registered with this committee; nothing to do\n`);
  process.exit(0);
}
if (existing[0] !== "0x0000000000000000000000000000000000000000000000000000000000000000") {
  die(
    `period ${period} already holds a different committee (${existing[0]}).\n  Two committees for one period means one of them is wrong; investigate before overwriting.`,
  );
}

if (dryRun) {
  console.log("\n  --dry-run: nothing sent.\n");
  process.exit(0);
}

const hash = await wallet.writeContract({
  address: REGISTRY,
  abi: ABI,
  functionName: "proposeCommittee",
  args: [period, proof.membersHash, proof.totalStake],
});
console.log(`\nproposeCommittee ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") die(`the transaction reverted: ${hash}`);

const after = await publicClient.readContract({
  address: REGISTRY,
  abi: ABI,
  functionName: "committees",
  args: [period],
});
console.log(
  after[0] === proof.membersHash
    ? `\nperiod ${period} registered\n`
    : `\nproposal recorded but not yet confirmed: ${after[0]} (more confirmations required)\n`,
);
