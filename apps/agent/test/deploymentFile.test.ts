import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readDeployment } from "../src/modules/chain/chain.service.js";

/**
 * Reading a deployment file, in either shape this repository writes.
 *
 * WHY THESE EXIST. The deployed agent spent nine weeks indexing a registry the application had
 * stopped using, answering /audit with "no decision has been anchored for this RFQ yet" for every
 * live tender while /health reported a caught-up indexer. Nothing threw, nothing logged, and the
 * page said the same words it would say about a tender that genuinely had not been scored yet.
 *
 * So the two ways to be pointed at the wrong contracts are both failures here rather than silence:
 * a file with no registry in it, and a file whose chainId disagrees with ARC_CHAIN_ID. The second
 * is checked in the constructor, which needs a chain, so it is covered by the shape tests below
 * plus the constructor's own throw; what is pinned here is that the file is read the same way
 * whichever generation wrote it.
 */
const write = (body: unknown): string => {
  const path = join(mkdtempSync(join(tmpdir(), "dep-")), "deployment.json");
  writeFileSync(path, JSON.stringify(body));
  return path;
};

const V1 = {
  chainId: 5042002,
  startBlock: 10,
  RFQRegistry: "0x0000000000000000000000000000000000000001",
  SealedRFQAdapter: "0x0000000000000000000000000000000000000002",
  AgenticCommerce: "0x0000000000000000000000000000000000000003",
  AttestationLog: "0x0000000000000000000000000000000000000004",
  ProcurementPolicy: "0x0000000000000000000000000000000000000005",
};

describe("readDeployment", () => {
  it("reads a V1 file, where every address is at the top level", () => {
    const d = readDeployment(write(V1));
    expect(d.RFQRegistry).toBe(V1.RFQRegistry);
    expect(d.AttestationLog).toBe(V1.AttestationLog);
    expect(d.startBlock).toBe(10);
  });

  it("reads a V2 file, taking the registry it deployed and the addresses it inherited", () => {
    // The shape contracts/deployments/5042002-v2.json actually has: the run names what it
    // deployed, and keeps what it did not under `reused`.
    const d = readDeployment(
      write({
        chainId: 5042002,
        startBlock: 71_668_896,
        ConcordiumQualifier: "0x00000000000000000000000000000000000000aa",
        QualifiedRFQRegistryV2: "0x00000000000000000000000000000000000000bb",
        reused: {
          ProcurementPolicy: V1.ProcurementPolicy,
          AttestationLog: V1.AttestationLog,
          SealedRFQAdapter: V1.SealedRFQAdapter,
        },
      }),
    );
    expect(d.RFQRegistry).toBe("0x00000000000000000000000000000000000000bb");
    expect(d.AttestationLog).toBe(V1.AttestationLog);
    expect(d.SealedRFQAdapter).toBe(V1.SealedRFQAdapter);
    expect(d.startBlock).toBe(71_668_896);
  });

  it("lets a top-level address override one of the same name under reused", () => {
    // An operator pinning a redeployed contract must not be silently outvoted by the file's own
    // record of what it inherited.
    const d = readDeployment(
      write({
        ...V1,
        AttestationLog: "0x00000000000000000000000000000000000000cc",
        reused: { AttestationLog: V1.AttestationLog },
      }),
    );
    expect(d.AttestationLog).toBe("0x00000000000000000000000000000000000000cc");
  });

  it("refuses a file that names no registry instead of indexing nothing", () => {
    const { RFQRegistry: _dropped, ...withoutRegistry } = V1;
    expect(() => readDeployment(write(withoutRegistry))).toThrow(/names no registry/);
  });

  it("refuses a file with no startBlock, rather than beginning the backfill at NaN", () => {
    const { startBlock: _dropped, ...withoutStart } = V1;
    expect(() => readDeployment(write(withoutStart))).toThrow(/no startBlock/);
  });

  it("reads the repository's own V2 file, which is what the deployment points at", () => {
    // The file and the reader travel together: a key renamed in one and not the other is this
    // test going red rather than a production agent indexing a contract that does not exist.
    const d = readDeployment("../../contracts/deployments/5042002-v2.json");
    expect(d.chainId).toBe(5042002);
    expect(d.RFQRegistry).toBe("0x24cedDfcBd0E63829a561fb5c701a9Dc4430FF6c");
    expect(d.AttestationLog).toBe("0xBE3b811E8c812910E8bCC662Deff9C0CB829C24a");
    expect(d.ProcurementPolicy).toBe("0xa92F54993dDBc38C35f60445A1e4c38bc7e73B9F");
    expect(d.SealedRFQAdapter).toBe("0xD63Be85613D24701678978AF208d72E38025d34c");
    expect(d.startBlock).toBeGreaterThan(0);
  });
});
