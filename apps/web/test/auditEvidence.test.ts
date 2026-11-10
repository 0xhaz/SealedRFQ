import { describe, expect, it } from "vitest";
import { agentRegistration } from "@/lib/v2/agentRegistration";
import {
  QUALIFICATION,
  arcEvidenceLinks,
  arcLabel,
  arcTxUrl,
  ccdTxUrl,
  concordiumEvidenceLinks,
  parseRfqNumber,
} from "@/lib/v2/auditEvidence";

describe("audit evidence links", () => {
  it("names the Arc network on every Arc link and uses the testnet explorer", () => {
    expect(arcLabel).toBe("Arc testnet (5042002)");
    for (const l of arcEvidenceLinks()) {
      expect(l.network).toBe(arcLabel);
      expect(l.href).toContain("testnet");
      expect(l.value).toMatch(/^0x[0-9a-f]{64}$/);
      expect(l.href.endsWith(l.value)).toBe(true);
    }
  });

  it("includes the real first qualification", () => {
    expect(arcEvidenceLinks().map((l) => l.value)).toContain(QUALIFICATION.tx);
    expect(QUALIFICATION.concordiumEpoch).toBe(6535);
  });

  it("sends Concordium hashes to the testnet explorer, not Arc's", () => {
    expect(ccdTxUrl("ab")).toBe("https://testnet.ccdexplorer.io/testnet/transaction/ab");
    expect(arcTxUrl("0x1")).not.toContain("ccdexplorer");
    for (const l of concordiumEvidenceLinks()) expect(l.network).toBe("Concordium testnet");
  });

  it("anchors the recorded card hash for agent 1", () => {
    expect(agentRegistration?.agentId).toBe(1);
    expect(agentRegistration?.cardHash).toBe(
      "dc12f239397f6af32010bdc2f26b31e154958240809afd9c74874418f4162e12",
    );
    expect(concordiumEvidenceLinks().length).toBeGreaterThan(0);
  });
});

describe("parseRfqNumber", () => {
  it("accepts plain positive integers", () => {
    expect(parseRfqNumber("1")).toBe(1);
    expect(parseRfqNumber(" 42 ")).toBe(42);
  });
  it("refuses anything that could change the path", () => {
    for (const bad of ["", "0", "-1", "1/../x", "1.5", "0x1", "../1", "1234567890", null, undefined])
      expect(parseRfqNumber(bad)).toBeNull();
  });
});
