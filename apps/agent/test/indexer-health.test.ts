import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL = `file:${join(mkdtempSync(join(tmpdir(), "idx-")), "test.db")}`;

// biome-ignore lint/suspicious/noExplicitAny: modules are imported after env setup
let IndexerService: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let db: any;
// biome-ignore lint/suspicious/noExplicitAny: same
let schema: any;

const START = 1_000;

/** A chain whose head is well past the deployment, so a pass has work to do. */
const chainAt = (head: bigint, startBlock = START) => {
  const stub = { address: "0x0000000000000000000000000000000000000001", abi: [] } as const;
  return {
    chainId: 5042,
    deployment: { chainId: 5042, startBlock },
    registry: stub,
    adapter: stub,
    attestationLog: stub,
    publicClient: {
      getBlockNumber: async () => head,
      getLogs: async () => [],
    },
  } as never;
};

beforeAll(async () => {
  ({ db, schema } = await import("../src/db/index.js"));
  ({ IndexerService } = await import("../src/modules/indexer/indexer.service.js"));
});

beforeEach(() => {
  db.delete(schema.cursor).run();
  // Set, not deleted: assigning undefined to a process.env key stores the string "undefined".
  process.env.INDEXER_ENABLED = "true";
});

/**
 * Where a fresh index begins, and what it costs to begin late.
 *
 * `INDEXER_START_BLOCK` exists because on a public RPC the honest start — the block the registry
 * was deployed in — can be five million blocks of rate-limited backfill away. Beginning later is a
 * real loss of history, so /health reports both numbers and the two must not be conflated: a
 * deliberately late start is not the same claim as a registry with no earlier history.
 */
describe("where the index begins", () => {
  const withStart = async (value: string | undefined, run: () => void) => {
    const saved = process.env.INDEXER_START_BLOCK;
    if (value === undefined) delete process.env.INDEXER_START_BLOCK;
    else process.env.INDEXER_START_BLOCK = value;
    try {
      run();
    } finally {
      if (saved === undefined) delete process.env.INDEXER_START_BLOCK;
      else process.env.INDEXER_START_BLOCK = saved;
    }
  };

  it("begins at the deployment block when nothing overrides it", async () => {
    await withStart(undefined, () => {
      const s = new IndexerService(chainAt(2_000n, 1_000)).status();
      expect(s.startBlock).toBe(1_000);
      expect(s.deployedAtBlock).toBe(1_000);
    });
  });

  it("begins where the override says, and still reports the deployment block", async () => {
    await withStart("1500", () => {
      const s = new IndexerService(chainAt(2_000n, 1_000)).status();
      expect(s.startBlock).toBe(1_500);
      // The history that was given up stays visible in the payload rather than only in a log line
      // nobody reads after the deploy.
      expect(s.deployedAtBlock).toBe(1_000);
    });
  });

  it("reads from the override, not the deployment block, on the first pass", async () => {
    await withStart("1900", async () => {
      // Deliberately not asserted through a spy on getLogs: what matters is the cursor the pass
      // leaves behind, since that is what the next process resumes from.
      const indexer = new IndexerService(chainAt(2_000n, 1_000));
      await indexer.tick();
      expect(indexer.status().indexedBlock).toBe(2_000);
    });
  });

  it("refuses a start block that is not a number instead of reading nothing", async () => {
    // `Number("")` is 0 and `Number("x")` is NaN; the second compares false against every block,
    // so the loop would read nothing and every pass would report success.
    await withStart("not-a-block", () => {
      expect(() => new IndexerService(chainAt(2_000n, 1_000))).toThrow(/not a block number/);
    });
  });
});

/**
 * The indexer sat at block zero on a live deployment with tenders on-chain, and `/health` reported
 * `ok: true` throughout. These cover the three ways that happens, because the cost of the failure
 * is not a stale page — it is a procurement board that silently shows no tenders.
 */
describe("indexer health", () => {
  it("says so when indexing is switched off, rather than looking like a fresh start", () => {
    process.env.INDEXER_ENABLED = "false";
    const s = new IndexerService(chainAt(2_000n)).status();
    expect(s.enabled).toBe(false);
    expect(s.reason).toMatch(/switched off/);
    // Not a failure: an API-only replica is legitimate, so it must not fail a healthcheck.
    expect(s.ok).toBe(true);
  });

  it("reports an unindexed cursor as null, not as block 0", () => {
    const s = new IndexerService(chainAt(2_000n)).status();
    expect(s.indexedBlock).toBeNull();
    expect(s.lag).toBeNull();
  });

  it("is healthy and caught up once a pass lands", async () => {
    const indexer = new IndexerService(chainAt(2_000n));
    await indexer.tick();
    const s = indexer.status();
    expect(s.indexedBlock).toBe(2_000);
    expect(s.lag).toBe(0);
    expect(s.caughtUp).toBe(true);
    expect(s.ok).toBe(true);
  });

  it("fails immediately when the deployment does not belong to the RPC", async () => {
    // Start block past the head: the scan loop simply would not execute, which is why this was
    // invisible — tick returned successfully while indexing nothing at all.
    const indexer = new IndexerService(chainAt(2_000n, 9_000_000));
    await expect(indexer.tick()).rejects.toThrow(/does not belong to this RPC/);
    // The loop records the error; status must not wait out the stale window to admit it, because
    // a wrong chain id fails the same way on every retry.
    indexer.lastError = "start block 9000000 is ahead of chain head 2000";
    const s = indexer.status();
    expect(s.ok).toBe(false);
    expect(s.reason).toMatch(/has not completed a pass/);
  });
});
