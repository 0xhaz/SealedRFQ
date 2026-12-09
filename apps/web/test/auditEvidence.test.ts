import { describe, expect, it } from "vitest";
import { agentRegistration } from "@/lib/v2/agentRegistration";
import {
  QUALIFICATION,
  arcEvidenceLinks,
  arcLabel,
  arcTxUrl,
  ccdAccountUrl,
  ccdInstanceUrl,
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
    expect(ccdTxUrl("ab")).toBe("https://ccdexplorer.io/testnet/transaction/ab");
    expect(arcTxUrl("0x1")).not.toContain("ccdexplorer");
    for (const l of concordiumEvidenceLinks()) expect(l.network).toBe("Concordium testnet");
  });

  /**
   * The host, pinned, because the old one stopped resolving and this suite asserted it.
   *
   * CCDExplorer serves testnet at `ccdexplorer.io/testnet`. It used to answer on
   * `testnet.ccdexplorer.io` as well, and when that subdomain went away every Concordium link on
   * the evidence page became a browser error — on the one page whose entire argument is that a
   * reader should go and check for themselves rather than believe us.
   *
   * The test above was the reason it survived: it asserted the whole URL, so it encoded the dead
   * host as the expected answer and went green for as long as the string did not change. A test
   * can only fail over something it is looking at, and nothing here was looking at whether the
   * link resolved. So this one is about the SHAPE a working link has — no network subdomain, the
   * network in the path — which is the part that was wrong and the part a copy of the old URL
   * would reintroduce.
   *
   * What neither can check is reachability. An outbound link's fate is not something the server
   * that prints it ever learns, so if CCDExplorer moves again this will not notice. Open one
   * before a demo.
   */
  it("uses the explorer host that resolves, with the network in the path", () => {
    for (const url of [ccdTxUrl("ab"), ccdAccountUrl("3abc"), ccdInstanceUrl("12940.0")]) {
      expect(url.startsWith("https://ccdexplorer.io/testnet/"), url).toBe(true);
      // The specific mistake: a per-network subdomain, which no longer has DNS.
      expect(url, url).not.toContain("testnet.ccdexplorer.io");
    }
    // A contract instance is `<index>/<subindex>` in the path, not the dotted form.
    expect(ccdInstanceUrl("12940.0")).toBe("https://ccdexplorer.io/testnet/instance/12940/0");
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
