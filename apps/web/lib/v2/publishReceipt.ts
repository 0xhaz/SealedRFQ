/**
 * Which RFQ a transaction created, taken from the transaction's own receipt.
 *
 * Never from `rfqCount()`. That counter is read in a different call from the one that incremented
 * it, so two buyers posting in the same block, a reorg, or simply a second create landing between
 * the write and the read all give the same wrong answer: a link recorded against somebody else's
 * tender. Nothing downstream could detect that, and the audit surface presents a recorded link as
 * fact. The receipt is the only reading that cannot drift, because the log and the id were produced
 * by the same execution.
 *
 * The id stays a bigint throughout. `rfqId` is a uint256 and two distinct ids collapse onto one
 * double past 2^53 — `packages/db/test/chainTenders.test.ts` demonstrates exactly that — so there
 * is no `Number` anywhere on this path, including in the error messages.
 */
import { RFQRegistryAbi } from "@sealedrfq/shared";
import { type Address, type Hex, decodeEventLog } from "viem";

export class RfqIdUnreadable extends Error {}

/** Only what is needed, so a test can build one without a chain. */
export type ReceiptLike = {
  status: "success" | "reverted";
  logs: readonly { address: string; topics: readonly Hex[] | Hex[]; data: Hex }[];
};

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The RFQ id in this receipt, or a throw explaining why there is none.
 *
 * Scoped to the registry that was called and to the buyer who called it, so a log emitted by
 * another contract in the same transaction — or a `RFQCreated` for a different buyer, which this
 * path cannot produce but a batching wallet could — is not mistaken for ours. More than one
 * matching log is an error rather than a choice: picking the first would be a guess, and a guess is
 * what this function exists to avoid.
 */
export function rfqIdFromReceipt(
  receipt: ReceiptLike,
  registry: Address,
  buyer: Address,
): bigint {
  if (receipt.status !== "success") {
    throw new RfqIdUnreadable("the transaction reverted, so no RFQ was created");
  }

  const found: bigint[] = [];
  for (const log of receipt.logs) {
    if (!sameAddress(log.address, registry)) continue;
    let decoded: { eventName: string; args: unknown };
    try {
      decoded = decodeEventLog({
        abi: RFQRegistryAbi,
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
      });
    } catch {
      // A log this ABI cannot read is simply not the one we are looking for.
      continue;
    }
    if (decoded.eventName !== "RFQCreated") continue;
    const args = decoded.args as { rfqId?: bigint; buyer?: Address };
    if (args.rfqId === undefined || args.buyer === undefined) continue;
    if (!sameAddress(args.buyer, buyer)) continue;
    found.push(args.rfqId);
  }

  if (found.length === 0) {
    throw new RfqIdUnreadable(
      "the transaction succeeded but carries no RFQCreated event for this buyer from that registry",
    );
  }
  if (found.length > 1) {
    throw new RfqIdUnreadable(
      `the transaction created ${found.length} RFQs (${found.join(", ")}), so which one belongs to this request is ambiguous`,
    );
  }
  return found[0];
}
