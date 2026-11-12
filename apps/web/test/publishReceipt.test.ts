/**
 * The RFQ id comes out of the transaction's own receipt, exactly, or not at all.
 *
 * Two properties are load-bearing and a wrong edit would lose either silently:
 *
 *   - **Exactness.** A uint256 id above 2^53 must survive as itself. `packages/db/test/chainTenders.test.ts`
 *     shows two distinct ids collapsing onto one double; a link recorded against the wrong tender is
 *     worse than a missing one, because the audit surface presents it as fact.
 *   - **Provenance.** The id is the one in *this* transaction's log, from *this* registry, for
 *     *this* buyer. A counter read afterwards would answer with whatever the last create left
 *     behind, which is what two buyers in one block or a reorg produce.
 *
 * No chain: the logs are encoded here with the same ABI the parser decodes with.
 */
import { RFQRegistryAbi } from "@sealedrfq/shared";
import { describe, expect, it } from "vitest";
import {
  type Hex,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  toHex,
  zeroHash,
} from "viem";
import { RfqIdUnreadable, rfqIdFromReceipt } from "../lib/v2/publishReceipt";

const REGISTRY = "0x1111111111111111111111111111111111111111" as const;
const OTHER_CONTRACT = "0x2222222222222222222222222222222222222222" as const;
const BUYER = "0x54812efcB8633224EdC32a268A7D580E0aBfB9Ae" as const;
const OTHER_BUYER = "0x000000000000000000000000000000000000dEaD" as const;

/** An RFQCreated log as the registry emits it, built from the ABI rather than by hand. */
function rfqCreated(opts: { rfqId: bigint; buyer?: string; address?: string }) {
  const topics = encodeEventTopics({
    abi: RFQRegistryAbi,
    eventName: "RFQCreated",
    args: {
      rfqId: opts.rfqId,
      buyer: (opts.buyer ?? BUYER) as `0x${string}`,
      category: toHex("rfq", { size: 32 }),
    },
  });
  const data = encodeAbiParameters(
    [
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint64" },
      { type: "uint64" },
      { type: "uint64" },
      { type: "bytes32" },
      { type: "bool" },
      { type: "string" },
    ],
    [5_000_000n, 250_000n, 100_000n, 1n, 2n, 3n, zeroHash, false, ""],
  );
  return { address: opts.address ?? REGISTRY, topics: topics as Hex[], data };
}

/** Any other event from the same contract, to prove the filter is on the event and not the address. */
const unrelatedLog = {
  address: REGISTRY,
  topics: [keccak256(toHex("SomethingElse(uint256)"))] as Hex[],
  data: "0x" as Hex,
};

const receipt = (logs: ReturnType<typeof rfqCreated>[] | unknown[]) =>
  ({ status: "success", logs } as Parameters<typeof rfqIdFromReceipt>[0]);

describe("the id read from the receipt", () => {
  it("is the id in the log", () => {
    expect(rfqIdFromReceipt(receipt([rfqCreated({ rfqId: 7n })]), REGISTRY, BUYER)).toBe(7n);
  });

  it("survives a value no double can hold", () => {
    // The same pair packages/db/test/chainTenders.test.ts uses: two distinct ids, one double.
    const a = (1n << 255n) + 12345n;
    const b = a - 1n;
    expect(rfqIdFromReceipt(receipt([rfqCreated({ rfqId: a })]), REGISTRY, BUYER)).toBe(a);
    expect(rfqIdFromReceipt(receipt([rfqCreated({ rfqId: b })]), REGISTRY, BUYER)).toBe(b);
    expect(Number(a)).toBe(Number(b));
  });

  it("ignores the same event from another contract in the same transaction", () => {
    // The shape a reorg or a batching wallet produces, and the one a counter read cannot tell apart.
    const logs = [
      rfqCreated({ rfqId: 99n, address: OTHER_CONTRACT }),
      rfqCreated({ rfqId: 7n }),
    ];
    expect(rfqIdFromReceipt(receipt(logs), REGISTRY, BUYER)).toBe(7n);
  });

  it("ignores a creation by another buyer", () => {
    const logs = [rfqCreated({ rfqId: 42n, buyer: OTHER_BUYER }), rfqCreated({ rfqId: 7n })];
    expect(rfqIdFromReceipt(receipt(logs), REGISTRY, BUYER)).toBe(7n);
  });

  it("ignores logs this ABI cannot decode", () => {
    expect(rfqIdFromReceipt(receipt([unrelatedLog, rfqCreated({ rfqId: 7n })]), REGISTRY, BUYER)).toBe(7n);
  });

  it("matches the registry address whatever its casing", () => {
    expect(
      rfqIdFromReceipt(receipt([rfqCreated({ rfqId: 7n })]), REGISTRY.toUpperCase() as typeof REGISTRY, BUYER),
    ).toBe(7n);
  });
});

describe("when it cannot be read, nothing is guessed", () => {
  it("throws on a reverted transaction", () => {
    expect(() =>
      rfqIdFromReceipt(
        { status: "reverted", logs: [rfqCreated({ rfqId: 7n })] },
        REGISTRY,
        BUYER,
      ),
    ).toThrow(RfqIdUnreadable);
  });

  it("throws when no RFQCreated for this buyer is present", () => {
    expect(() => rfqIdFromReceipt(receipt([unrelatedLog]), REGISTRY, BUYER)).toThrow(
      /no RFQCreated event/,
    );
    expect(() =>
      rfqIdFromReceipt(receipt([rfqCreated({ rfqId: 7n, buyer: OTHER_BUYER })]), REGISTRY, BUYER),
    ).toThrow(RfqIdUnreadable);
  });

  it("throws rather than picking one when two creations match", () => {
    const logs = [rfqCreated({ rfqId: 7n }), rfqCreated({ rfqId: 8n })];
    expect(() => rfqIdFromReceipt(receipt(logs), REGISTRY, BUYER)).toThrow(/ambiguous/);
  });
});
