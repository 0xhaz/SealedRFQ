import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
/**
 * The other half of x402: an agent that pays.
 *
 * The server side only proves we can *ask* for money. This is a buying agent that actually settles
 * one — the thing worth showing, because it is the whole premise of agentic commerce: software
 * paying software for a service, with no API key, no account and no human in the loop.
 *
 * Circle's batching is not pay-as-you-go. USDC is deposited into the Gateway Wallet once, and each
 * call afterwards is an off-chain signature against that balance, which is what makes a five-cent
 * price viable. So the flow is deposit once, then pay many times:
 *
 *   node dist/tools/x402-buyer.js balances
 *   node dist/tools/x402-buyer.js deposit 1
 *   node dist/tools/x402-buyer.js pay 1
 *   node dist/tools/x402-buyer.js withdraw 0.5
 */
import { GatewayClient } from "@circle-fin/x402-batching/client";
import { type Hex, formatUnits } from "viem";

const CHAINS: Record<number, "arc" | "arcTestnet"> = { 5042: "arc", 5042002: "arcTestnet" };

const chainId = Number(process.env.ARC_CHAIN_ID ?? 5042002);
/**
 * Which agent to pay. `AGENT_URL`, not `AGENT` — the latter is what the walkthrough exports for
 * `curl`, and getting them confused silently aims this at localhost instead of failing.
 */
const agentUrl = (
  process.env.AGENT_URL ?? (process.env.AGENT ? `${process.env.AGENT}` : "http://127.0.0.1:4020")
).replace(/\/$/, "");
// A dedicated key is allowed so the payer need not be the buyer persona, but the buyer is the
// honest default: it is the party that wants an RFQ scored.
const privateKey = (process.env.X402_BUYER_PK ?? process.env.BUYER_PK) as Hex | undefined;

function usage(msg: string): never {
  console.error(
    `${msg}\n\nusage: x402-buyer <balances | deposit <usdc> | pay <rfqId> | withdraw <usdc>>`,
  );
  process.exit(1);
}

const chain = CHAINS[chainId];
if (!chain)
  usage(`ARC_CHAIN_ID ${chainId} is not an Arc network; Circle's Gateway cannot settle it.`);
if (!privateKey) usage("set BUYER_PK (or X402_BUYER_PK) to the wallet that should pay.");

const gateway = new GatewayClient({
  chain,
  privateKey,
  ...(process.env.ARC_RPC_URL ? { rpcUrl: process.env.ARC_RPC_URL } : {}),
});

async function balances() {
  const b = await gateway.getBalances();
  console.log(`payer      ${gateway.address} on ${chain}`);
  console.log(`wallet     ${b.wallet.formatted} USDC`);
  console.log(
    `gateway    ${b.gateway.formattedAvailable} USDC available of ${b.gateway.formattedTotal} total`,
  );
  // Printed here because `balances` never calls the agent — it reads the chain and the Gateway —
  // so a wrong or unset URL looks perfectly healthy until `pay` fails with `fetch failed`.
  console.log(
    `agent      ${agentUrl}${process.env.AGENT_URL ? "" : "  (default — AGENT_URL unset)"}`,
  );
  if (b.gateway.available === 0n) {
    console.log("\nnothing deposited yet, so a paid call would be refused: run `deposit 1` first.");
  }
}

async function deposit(amount: string) {
  console.log(`depositing ${amount} USDC into the Gateway Wallet (approve + deposit)...`);
  const r = await gateway.deposit(amount);
  if (r.approvalTxHash) console.log(`  approval  ${r.approvalTxHash}`);
  console.log(`  deposit   ${r.depositTxHash}`);
  await balances();
}

async function pay(rfqId: string) {
  const url = `${agentUrl}/rfqs/${rfqId}/evaluate`;

  // Probe first, so a failure to pay stays distinguishable from the endpoint simply being free.
  // Not with the SDK's supports(), which issues a bare GET: a method-scoped resource answers that
  // with 404 and the SDK reports "does not require payment" when it plainly does. Probe with the
  // verb the paid call will use.
  const probe = await fetch(url, { method: "POST" });
  if (probe.status !== 402) {
    console.log(`${url} is not asking for payment (x402 disabled on the agent?)`);
    console.log(`HTTP ${probe.status}`, (await probe.text()).slice(0, 400));
    return;
  }
  const header = probe.headers.get("PAYMENT-REQUIRED");
  let terms: unknown = null;
  if (header) {
    const parsed = JSON.parse(Buffer.from(header, "base64").toString());
    terms = parsed.accepts?.[0] ?? parsed;
    console.log(`terms: ${JSON.stringify(terms)}`);
  }

  const before = await gateway.getBalances();
  const { data, amount } = await gateway.pay(url, { method: "POST" });
  const after = await gateway.getBalances();

  // `amount` comes back in atomic units; printing it raw reads as "paid 50000 USDC".
  console.log(`\npaid ${formatUnits(BigInt(amount as string | number | bigint), 6)} USDC`);
  console.log(
    `gateway balance ${before.gateway.formattedAvailable} -> ${after.gateway.formattedAvailable}`,
  );
  console.log(`\nresponse:\n${JSON.stringify(data, null, 2).slice(0, 1200)}`);

  /*
   * Write what just happened, so the evidence pack does not have to be hand-typed from a terminal.
   *
   * This cannot join `evidence-<chain>.json`, whose whole promise is one explorer link per step:
   * the Gateway batches settlement off-chain and hands back no transaction hash, so there is no
   * link to give. Recording it separately keeps that promise intact and is honest about which
   * half of the rail is on-chain — the paywall and the payment are real, the settlement is
   * Circle's to publish, not ours.
   */
  const memo = (data as { memo?: { inputsHash?: string; rubricHash?: string } } | null)?.memo;
  const record = {
    chainId,
    resource: url,
    terms,
    paidAtomic: String(amount),
    paid: formatUnits(BigInt(amount as string | number | bigint), 6),
    gatewayBefore: before.gateway.formattedAvailable,
    gatewayAfter: after.gateway.formattedAvailable,
    payer: gateway.address,
    at: new Date().toISOString(),
    settlement: "Circle Gateway, batched off-chain — no transaction hash is returned to the payer",
    memoInputsHash: memo?.inputsHash ?? null,
    memoRubricHash: memo?.rubricHash ?? null,
  };
  const out = new URL(`../../../../contracts/deployments/x402-${chainId}.json`, import.meta.url);
  await writeFile(out, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`\nwrote ${fileURLToPath(out)}`);
}

async function withdraw(amount: string) {
  // Withdrawing costs a fee on top of the amount, so asking for the whole balance fails with
  // "insufficient balance" naming a figure larger than what is there. Say so rather than letting
  // the Gateway error look like a bug.
  const { gateway: g } = await gateway.getBalances();
  const asked = Number(amount);
  if (Number.isFinite(asked) && asked >= Number(g.formattedAvailable)) {
    console.log(
      `note: ${g.formattedAvailable} USDC is available and a withdrawal costs a fee on top, so ask for slightly less.`,
    );
  }

  const r = await gateway.withdraw(amount);
  // The result carries BigInt fields, which JSON.stringify throws on — it did, after the
  // withdrawal had already gone through, which made a success look like a failure.
  console.log(`withdrew ${r.formattedAmount} USDC to ${r.recipient} (${r.mintTxHash})`);
  await balances();
}

const [cmd, arg] = process.argv.slice(2);
const run = async () => {
  switch (cmd) {
    case "balances":
      return balances();
    case "deposit":
      return arg ? deposit(arg) : usage("deposit needs an amount, e.g. `deposit 1`");
    case "pay":
      return arg ? pay(arg) : usage("pay needs an RFQ id, e.g. `pay 1`");
    case "withdraw":
      return arg ? withdraw(arg) : usage("withdraw needs an amount");
    default:
      return usage(cmd ? `unknown command: ${cmd}` : "no command given");
  }
};

run().catch((e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`\nfailed: ${msg}`);
  // `fetch failed` names nothing, and the commonest cause by far is an agent URL that was never
  // set — which leaves this pointed at a localhost port with nothing behind it.
  if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    console.error(`  while calling ${agentUrl}`);
    if (!process.env.AGENT_URL) {
      console.error("  AGENT_URL is not set, so that is a default rather than a choice.");
      console.error("  export AGENT_URL=https://<your-agent-host>");
    }
  }
  process.exit(1);
});
