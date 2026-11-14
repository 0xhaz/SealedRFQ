import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ChainTenderError,
  type ChainTenderLink,
  chainTenders,
  chainTendersForRequest,
  recordChainTender,
} from "../src/chainTenders.js";
import { pool, withTenant } from "../src/index.js";

/**
 * Seeding and every assertion about stored state go through the privileged pool. Reading back
 * through the application pool is subject to RLS, so "it was not written" would pass whether or not
 * it had been.
 */
const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping chain tender tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

const BUYER = "11111111-1111-1111-1111-111111111111";
const SUPPLIER = "22222222-2222-2222-2222-222222222222";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const ORG_BUYER = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_SUPPLIER = "aaaaaaaa-0000-0000-0000-000000000002";
const ORG_STRANGER = "aaaaaaaa-0000-0000-0000-000000000003";
const REQUEST = "bbbbbbbb-0000-0000-0000-000000000001";
const OTHER_REQUEST = "bbbbbbbb-0000-0000-0000-000000000002";

const REGISTRY = "0x1234567890abcdef1234567890abcdef12345678";
const TX = `0x${"ab".repeat(32)}`;

const link = (over: Partial<ChainTenderLink> = {}): ChainTenderLink => ({
  requestId: REQUEST,
  chainNamespace: "eip155",
  chainId: 5042002,
  registry: REGISTRY,
  rfqId: 7n,
  tenderId: 272n,
  txHash: TX,
  ...over,
});

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE chain_tenders, request_invitations, requests, memberships, organizations, users
      RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${BUYER}','u_b'), ('${SUPPLIER}','u_s'), ('${STRANGER}','u_x');
    INSERT INTO organizations (id, name, clerk_org_id) VALUES
      ('${ORG_BUYER}','Northwind','o_b'),
      ('${ORG_SUPPLIER}','Supplier A','o_s'),
      ('${ORG_STRANGER}','Nobody','o_x');
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_BUYER}','${BUYER}','org:admin'),
      ('${ORG_SUPPLIER}','${SUPPLIER}','org:member'),
      ('${ORG_STRANGER}','${STRANGER}','org:admin');
    INSERT INTO requests (id, org_id, type, status, title, description) VALUES
      ('${REQUEST}','${ORG_BUYER}','RFQ','open','Cold chain haulage','Refrigerated haulage, Rotterdam to Lyon, weekly.'),
      ('${OTHER_REQUEST}','${ORG_BUYER}','RFQ','open','Something else','Something else entirely.');
    INSERT INTO request_invitations (request_id, org_id) VALUES ('${REQUEST}','${ORG_SUPPLIER}');
  `);
});
afterAll(async () => {
  await admin.end();
  await pool.end();
});

withDb("recording a link", () => {
  it("stores what the buyer published", async () => {
    await recordChainTender(BUYER, ORG_BUYER, link());
    const { rows } = await admin.query("SELECT * FROM chain_tenders");
    expect(rows).toHaveLength(1);
    expect(rows[0].rfq_id).toBe("7");
    expect(rows[0].tender_id).toBe("272");
    expect(rows[0].registry).toBe(REGISTRY);
  });

  it("lowercases an EVM address and hash, so one tender is not two rows", async () => {
    await recordChainTender(BUYER, ORG_BUYER, {
      ...link(),
      registry: REGISTRY.toUpperCase().replace("0X", "0x"),
      txHash: TX.toUpperCase().replace("0X", "0x"),
    });
    const { rows } = await admin.query("SELECT registry, tx_hash FROM chain_tenders");
    expect(rows[0].registry).toBe(REGISTRY);
    expect(rows[0].tx_hash).toBe(TX);
  });

  /**
   * A Solidity id can exceed 2^53. Passing it through a double would land on a different tender,
   * which is the one failure on this table nobody would notice until an audit disagreed.
   */
  it("keeps a uint256 id exact past Number.MAX_SAFE_INTEGER", async () => {
    const huge = (1n << 255n) + 12345n;
    await recordChainTender(BUYER, ORG_BUYER, link({ rfqId: huge }));
    const got = await chainTendersForRequest(BUYER, ORG_BUYER, REQUEST);
    expect(got[0].rfqId).toBe(huge);
    // Why bigint is not a style preference here: two different tenders collapse onto the same
    // double, so a Number round-trip would silently point this row at the wrong RFQ.
    expect(huge).not.toBe(huge - 1n);
    expect(Number(huge)).toBe(Number(huge - 1n));
  });

  it("accepts a tender with no Concordium gate", async () => {
    await recordChainTender(BUYER, ORG_BUYER, link({ tenderId: null }));
    const got = await chainTendersForRequest(BUYER, ORG_BUYER, REQUEST);
    expect(got[0].tenderId).toBeNull();
  });

  it("refuses the same RFQ twice, so one tender cannot be double-counted", async () => {
    await recordChainTender(BUYER, ORG_BUYER, link());
    await expect(
      recordChainTender(BUYER, ORG_BUYER, link({ requestId: OTHER_REQUEST })),
    ).rejects.toThrow(ChainTenderError);
  });

  it("refuses to publish one request twice to the same registry", async () => {
    await recordChainTender(BUYER, ORG_BUYER, link());
    await expect(recordChainTender(BUYER, ORG_BUYER, link({ rfqId: 8n }))).rejects.toThrow(
      ChainTenderError,
    );
  });

  it("allows the same request on a second registry, which is how a mistake is superseded", async () => {
    await recordChainTender(BUYER, ORG_BUYER, link());
    await recordChainTender(
      BUYER,
      ORG_BUYER,
      link({ registry: `0x${"cd".repeat(20)}`, rfqId: 1n }),
    );
    expect(await chainTendersForRequest(BUYER, ORG_BUYER, REQUEST)).toHaveLength(2);
  });

  it("rejects a malformed address, hash or id before reaching the database", async () => {
    for (const bad of [
      link({ registry: "0x123" }),
      link({ txHash: "not-a-hash" }),
      link({ rfqId: -1n }),
      link({ tenderId: -1n }),
      link({ chainId: -1 }),
    ]) {
      await expect(recordChainTender(BUYER, ORG_BUYER, bad)).rejects.toThrow(ChainTenderError);
    }
    const { rowCount } = await admin.query("SELECT 1 FROM chain_tenders");
    expect(rowCount).toBe(0);
  });
});

withDb("who may record a link", () => {
  it("refuses an organisation that does not own the request", async () => {
    // The supplier is invited, which is enough to read the link and not to create one.
    await expect(recordChainTender(SUPPLIER, ORG_SUPPLIER, link())).rejects.toThrow(
      ChainTenderError,
    );
    const { rowCount } = await admin.query("SELECT 1 FROM chain_tenders");
    expect(rowCount).toBe(0);
  });

  it("refuses an organisation with no relationship to the request at all", async () => {
    await expect(recordChainTender(STRANGER, ORG_STRANGER, link())).rejects.toThrow(
      ChainTenderError,
    );
  });

  /**
   * Naming an organization in the session is a claim, not a grant: app.active_org() returns NULL
   * unless the membership projection confirms it, and the WITH CHECK then matches no row.
   */
  it("refuses a user who names an organisation they do not belong to", async () => {
    await expect(recordChainTender(STRANGER, ORG_BUYER, link())).rejects.toThrow(ChainTenderError);
  });
});

withDb("who may read a link", () => {
  beforeEach(async () => {
    if (!reachable) return;
    await recordChainTender(BUYER, ORG_BUYER, link());
  });

  it("shows the buyer its own tender", async () => {
    expect(await chainTendersForRequest(BUYER, ORG_BUYER, REQUEST)).toHaveLength(1);
    expect(await chainTenders(BUYER, ORG_BUYER)).toHaveLength(1);
  });

  /**
   * The point of recording the link. A supplier asked to bid needs to reach the escrow and the
   * qualification gate for the tender it was actually invited to, and checking that for itself is
   * exactly what it should not have to take on trust.
   */
  it("shows an invited supplier the tender it was invited to", async () => {
    expect(await chainTendersForRequest(SUPPLIER, ORG_SUPPLIER, REQUEST)).toHaveLength(1);
  });

  it("hides it from an organisation that was not invited", async () => {
    expect(await chainTendersForRequest(STRANGER, ORG_STRANGER, REQUEST)).toEqual([]);
    expect(await chainTenders(STRANGER, ORG_STRANGER)).toEqual([]);
  });
});

/**
 * An on-chain fact is not editable. A workspace that can rewrite which RFQ a tender became can
 * rewrite its own audit trail, so neither an UPDATE nor a DELETE policy exists and the application
 * role holds no grant for either.
 */
withDb("a recorded link is immutable", () => {
  beforeEach(async () => {
    if (!reachable) return;
    await recordChainTender(BUYER, ORG_BUYER, link());
  });

  it("cannot be updated, even by the organisation that recorded it", async () => {
    await expect(
      withTenant(BUYER, ORG_BUYER, (q) => q.query("UPDATE chain_tenders SET rfq_id = 99")),
    ).rejects.toThrow(/permission denied|row-level security/);
    const { rows } = await admin.query("SELECT rfq_id FROM chain_tenders");
    expect(rows[0].rfq_id).toBe("7");
  });

  it("cannot be deleted", async () => {
    await expect(
      withTenant(BUYER, ORG_BUYER, (q) => q.query("DELETE FROM chain_tenders")),
    ).rejects.toThrow(/permission denied|row-level security/);
    const { rowCount } = await admin.query("SELECT 1 FROM chain_tenders");
    expect(rowCount).toBe(1);
  });

  it("does not let the application backdate a record", async () => {
    const { rows } = await admin.query(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE table_name = 'chain_tenders' AND grantee = 'sealedrfq_app'
          AND privilege_type = 'INSERT'`,
    );
    expect(rows.map((r) => r.column_name)).not.toContain("recorded_at");
  });
});
