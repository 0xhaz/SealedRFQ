/**
 * A recorded link is only ever shown against the network it was recorded on, and it is shown
 * stating exactly what it claims.
 *
 * `lib/v2/auditEvidence.ts` records why: this repo has shipped testnet hashes behind a mainnet
 * explorer once. The links here carry their own chain id, so the failure mode is not a stale
 * constant but a row from a chain this build cannot resolve — which must render as text, not as a
 * link to whichever explorer happens to be configured.
 */
import type { ChainTender } from "@sealedrfq/db/chainTenders";
import { describe, expect, it } from "vitest";
import { byRequest, chainLabel, describeGate, tenderExplorer } from "../lib/v2/publishLinks";

const link = (over: Partial<ChainTender> = {}): ChainTender => ({
  id: "row-1",
  requestId: "11111111-1111-1111-1111-111111111111",
  chainNamespace: "eip155",
  chainId: 5042002,
  registry: "0x1111111111111111111111111111111111111111",
  rfqId: 7n,
  tenderId: 7n,
  txHash: `0x${"ab".repeat(32)}`,
  recordedAt: new Date("2026-11-12T00:00:00Z"),
  ...over,
});

describe("which explorer a hash is rendered against", () => {
  it("resolves an Arc testnet link on Arc testnet", () => {
    const e = tenderExplorer(link());
    expect(e?.label).toBe("Arc Testnet (5042002)");
    expect(e?.txUrl("0xabc")).toContain("/tx/0xabc");
  });

  it("gives no explorer for a chain this build has none for, rather than the wrong one", () => {
    expect(tenderExplorer(link({ chainId: 31337 }))).toBeNull();
    expect(chainLabel(link({ chainId: 31337 }))).toBe("eip155:31337");
  });

  it("gives no explorer for a non-EVM namespace, whose hashes are not EVM hashes", () => {
    expect(tenderExplorer(link({ chainNamespace: "concordium", chainId: 0 }))).toBeNull();
    expect(chainLabel(link({ chainNamespace: "concordium", chainId: 0 }))).toBe("concordium:0");
  });

  it("keeps mainnet and testnet apart", () => {
    expect(tenderExplorer(link({ chainId: 5042 }))?.txUrl("0xabc")).not.toBe(
      tenderExplorer(link())?.txUrl("0xabc"),
    );
  });
});

describe("what a link says about the gate", () => {
  it("states the Concordium requirement when the tender gates on its own id", () => {
    expect(describeGate(link())).toMatch(/unexpired Concordium qualification/);
  });

  it("states plainly that an ungated tender is ungated", () => {
    expect(describeGate(link({ tenderId: null }))).toMatch(/No Concordium check/);
  });

  it("does not explain away a period that is not the tender's own id", () => {
    expect(describeGate(link({ rfqId: 7n, tenderId: 9n }))).toContain("9");
  });
});

describe("grouping links for an index", () => {
  it("keeps every link for a request, in the order given", () => {
    const grouped = byRequest([
      link({ id: "a", rfqId: 7n }),
      link({ id: "b", rfqId: 8n }),
      link({ id: "c", requestId: "other", rfqId: 9n }),
    ]);
    expect(grouped.get("11111111-1111-1111-1111-111111111111")?.map((l) => l.rfqId)).toEqual([
      7n,
      8n,
    ]);
    expect(grouped.get("other")?.length).toBe(1);
  });

  it("keeps two ids distinct that would collide as numbers", () => {
    const a = (1n << 255n) + 12345n;
    const b = a - 1n;
    const grouped = byRequest([link({ id: "a", rfqId: a }), link({ id: "b", rfqId: b })]);
    const ids = grouped.get("11111111-1111-1111-1111-111111111111")?.map((l) => l.rfqId.toString());
    expect(new Set(ids).size).toBe(2);
  });
});
