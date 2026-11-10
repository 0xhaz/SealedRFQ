#!/usr/bin/env node
/**
 * G3 evidence: QualifiedRFQRegistryV2 refuses an unqualified direct commitBid and admits a
 * qualified one, on the deployed contract.
 *
 * Usage:
 *   node scripts/v2/demonstrate-qualification-gate.mjs --dry-run
 *   node scripts/v2/demonstrate-qualification-gate.mjs            # creates the RFQ (BUYER_PK)
 *   node scripts/v2/demonstrate-qualification-gate.mjs --rfq <id> # re-run the simulations only
 *
 * Both commitBid calls are eth_call simulations. They need no signing key: the node accepts any
 * `from`, which is exactly why the gate must check msg.sender rather than trust the caller.
 * The only key used is BUYER_PK, to create and mark the RFQ.
 *
 * ABIs come from the forge artifacts in contracts/out (run `forge build` first). A hand-copied
 * tuple ABI for RFQParams has already failed twice, and the generated one cannot drift.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  http,
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatUnits,
  keccak256,
  pad,
  parseUnits,
  stringToHex,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ROOT = resolve(import.meta.dirname, "../..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const rfqArg = argv.indexOf("--rfq");
const existingRfq = rfqArg >= 0 ? BigInt(argv[rfqArg + 1]) : undefined;

// The wallet that produced a real Concordium proof (recorded for tender 1). We hold no key for it.
const QUALIFIED = "0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae";
const BUDGET = parseUnits("5", 6);
const HOUR = 3600n;

function loadEnv() {
  for (const line of readFileSync(resolve(ROOT, ".env.testnet"), "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const v = t
      .slice(eq + 1)
      .replace(/\s+#.*$/, "")
      .trim();
    if (v && process.env[t.slice(0, eq).trim()] === undefined)
      process.env[t.slice(0, eq).trim()] = v;
  }
}
loadEnv();
const env = (k) => {
  if (!process.env[k]) throw new Error(`${k} missing from .env.testnet`);
  return process.env[k];
};
const abiOf = (sol, name) =>
  JSON.parse(readFileSync(resolve(ROOT, `contracts/out/${sol}/${name}.json`), "utf8")).abi;

const registryAbi = abiOf("QualifiedRFQRegistryV2.sol", "QualifiedRFQRegistryV2");
const qualifierAbi = abiOf("ConcordiumQualifier.sol", "ConcordiumQualifier");
const epochAbi = abiOf("ConcordiumEpochRegistry.sol", "ConcordiumEpochRegistry");
const policyAbi = abiOf("ProcurementPolicy.sol", "ProcurementPolicy");
const erc20Abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [{ type: "bool" }],
  },
];

const chain = {
  id: Number(env("ARC_CHAIN_ID")),
  name: "Arc testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: [env("ARC_RPC_URL")] } },
};
const pub = createPublicClient({ chain, transport: http() });
const REGISTRY = env("V2_RFQ_REGISTRY");
const QUALIFIER = env("V2_QUALIFIER");
const EPOCHS = env("V2_EPOCH_REGISTRY");
const USDC = env("USDC_ADDRESS");
const usdc = (n) => `${formatUnits(n, 6)} USDC`;
const read = (address, abi, functionName, args = []) =>
  pub.readContract({ address, abi, functionName, args });

/** Say which contract error a failed simulation hit, by name, or report that it is not one. */
function describe(err) {
  const all = [...registryAbi, ...qualifierAbi];
  let data;
  let e = err;
  while (e && !data) {
    data = e.data && typeof e.data === "string" ? e.data : e.raw;
    e = e.cause;
  }
  if (err instanceof BaseError) {
    const r = err.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r?.data) return { name: r.data.errorName, args: r.data.args, raw: r.raw };
    if (data) {
      try {
        const d = decodeErrorResult({ abi: all, data });
        return { name: d.errorName, args: d.args, raw: data };
      } catch {}
    }
  }
  return { name: null, args: [], raw: data, message: err.shortMessage ?? err.message };
}

async function simulateCommit(rfqId, from, label, stateOverride) {
  const commitHash = keccak256(stringToHex(`g3-demo:${label}`));
  try {
    // call() rather than simulateContract(): only call() accepts a state override.
    await pub.call({
      to: REGISTRY,
      account: from,
      data: encodeFunctionData({
        abi: registryAbi,
        functionName: "commitBid",
        args: [rfqId, commitHash],
      }),
      stateOverride,
    });
    return { from, outcome: "SUCCESS", detail: "commitBid would succeed" };
  } catch (err) {
    const d = describe(err);
    return {
      from,
      outcome: "REVERT",
      error: d.name,
      args: d.args?.map(String),
      raw: d.raw,
      message: d.message,
    };
  }
}

async function main() {
  const buyer = privateKeyToAccount(env("BUYER_PK"));
  const unqualified = env("SUPPLIER_2_ADDRESS");

  // Fail-closed registry: if it is behind, qualifications cannot be trusted to be fresh. That is
  // an operational state to report, not something to route around.
  const behind = await read(EPOCHS, epochAbi, "periodsBehind");
  const policy = await read(env("V1_POLICY"), policyAbi, "policy");
  const count = await read(REGISTRY, registryAbi, "rfqCount");
  const nextId = existingRfq ?? count + 1n;
  console.log(
    `periodsBehind            ${behind}${behind === 0n ? "" : "  <-- NOT ZERO, qualifications are stale-gated"}`,
  );
  console.log(
    `policy min buyer stake   ${policy.minBuyerStakeBps} bps; min deposit ${policy.minDepositBps} bps of price`,
  );
  console.log(`rfqCount                 ${count}  (RFQ under test: ${nextId})`);
  const q = await read(QUALIFIER, qualifierAbi, "isQualified", [QUALIFIED, nextId]);
  const qu = await read(QUALIFIER, qualifierAbi, "isQualified", [unqualified, nextId]);
  console.log(`isQualified(${QUALIFIED}, ${nextId})  ${q}`);
  console.log(`isQualified(${unqualified}, ${nextId})  ${qu}`);
  if (qu) throw new Error("the supposedly unqualified supplier is qualified; pick another");

  const stake = (BUDGET * BigInt(policy.minBuyerStakeBps)) / 10000n;
  // The policy floor is enforced on the winner's deposit at award; setting the deposit to that
  // floor of the budget keeps the amount small without making the RFQ unawardable.
  const deposit = (BUDGET * BigInt(policy.minDepositBps)) / 10000n;
  const now = BigInt((await pub.getBlock()).timestamp);
  const params = {
    rubricHash: keccak256(stringToHex("g3-demo-rubric")),
    metadataHash: keccak256(stringToHex("g3-demo-scope")),
    category: toHex("g3-demo", { size: 32 }),
    region: toHex("global", { size: 32 }),
    budget: BUDGET,
    depositAmount: deposit,
    buyerStakeBps: policy.minBuyerStakeBps,
    bidDeadline: now + 6n * HOUR,
    revealDeadline: now + 8n * HOUR,
    awardDeadline: now + 10n * HOUR,
    retentionBps: 0,
    deliveryWindow: 3600,
    acceptanceWindow: 3600,
    transitWindow: 0,
    bidMode: 0,
    milestoneBps: [10000],
    requiresProposal: false,
    invitees: [],
    // The V1 flag needs the V1 `qualifier` hook, which V2 does not use. V2's own switch is
    // requireConcordium(rfqId), called after creation.
    requiresQualification: false,
    metadataURI: "",
  };
  console.log(
    `plan: budget ${usdc(BUDGET)}, buyer stake ${usdc(stake)}, deposit ${usdc(deposit)}, buyer approves ${usdc(BUDGET + stake)}`,
  );
  if (existingRfq === undefined) {
    // createRFQ pulls USDC, so it can only be simulated once the buyer has approved it.
    const have = await read(USDC, erc20Abi, "allowance", [buyer.address, REGISTRY]);
    if (have >= BUDGET + stake) {
      await pub.simulateContract({
        address: REGISTRY,
        abi: registryAbi,
        functionName: "createRFQ",
        args: [params],
        account: buyer,
      });
      console.log("createRFQ simulation: ok");
    } else console.log("createRFQ simulation skipped: buyer has not yet approved the registry");
  }
  if (dryRun) return console.log("\n--dry-run: nothing sent.");

  const txs = {};
  let rfqId = existingRfq;
  if (rfqId === undefined) {
    const wallet = createWalletClient({ account: buyer, chain, transport: http() });
    const have = await read(USDC, erc20Abi, "allowance", [buyer.address, REGISTRY]);
    if (have < BUDGET + stake) {
      txs.approve = await wallet.writeContract({
        address: USDC,
        abi: erc20Abi,
        functionName: "approve",
        args: [REGISTRY, BUDGET + stake],
      });
      await pub.waitForTransactionReceipt({ hash: txs.approve });
    }
    txs.createRFQ = await wallet.writeContract({
      address: REGISTRY,
      abi: registryAbi,
      functionName: "createRFQ",
      args: [params],
    });
    await pub.waitForTransactionReceipt({ hash: txs.createRFQ });
    rfqId = await read(REGISTRY, registryAbi, "rfqCount");
    if (rfqId !== nextId)
      console.warn(
        `WARNING: expected RFQ ${nextId}, got ${rfqId}; the real qualification is for tender 1`,
      );
    // Between these two transactions the RFQ is open and ungated; the demo bids only after.
    txs.requireConcordium = await wallet.writeContract({
      address: REGISTRY,
      abi: registryAbi,
      functionName: "requireConcordium",
      args: [rfqId],
    });
    await pub.waitForTransactionReceipt({ hash: txs.requireConcordium });
  }
  console.log("transactions", txs);
  console.log(
    "requiresConcordium",
    await read(REGISTRY, registryAbi, "requiresConcordium", [rfqId]),
  );

  const refused = await simulateCommit(rfqId, unqualified, "unqualified");
  const admitted = await simulateCommit(rfqId, QUALIFIED, "qualified");

  // Plain simulation reverts at the deposit pull because the wallet never approved the registry.
  // _screenBidder runs before the deposit, so that is evidence the gate passed, but not a clean
  // success. To get one without a key, overlay an allowance in the eth_call only (nothing is
  // written to chain). The ERC-20 allowance slot is not documented for Arc's USDC, so find it by
  // trying the standard mapping layout at each low slot until the call stops failing on allowance.
  let overlaid;
  if (admitted.outcome === "REVERT" && admitted.args?.[0]?.includes("allowance")) {
    for (let slot = 0n; slot < 20n; slot++) {
      const inner = keccak256(
        encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [QUALIFIED, slot]),
      );
      const key = keccak256(
        encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [REGISTRY, inner]),
      );
      const r = await simulateCommit(rfqId, QUALIFIED, "qualified", [
        { address: USDC, stateDiff: [{ slot: key, value: pad(toHex(deposit), { size: 32 }) }] },
      ]);
      if (r.outcome === "SUCCESS" || !r.args?.[0]?.includes("allowance")) {
        overlaid = { allowanceSlot: Number(slot), ...r };
        break;
      }
    }
  }
  if (overlaid)
    console.log(
      "\nQUALIFIED, with a simulated allowance of the deposit (eth_call state override, nothing written)",
      JSON.stringify(overlaid, null, 2),
    );
  const allowance = await read(USDC, erc20Abi, "allowance", [QUALIFIED, REGISTRY]);
  console.log("\nUNQUALIFIED", JSON.stringify(refused, null, 2));
  console.log(
    "\nQUALIFIED",
    JSON.stringify(admitted, null, 2),
    `\n(its USDC allowance to the registry: ${usdc(allowance)})`,
  );
}

main().catch((e) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});
