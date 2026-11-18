import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { linkWallet } from "../src/identity.js";
import { pool, withTenant } from "../src/index.js";
import {
  SignerError,
  issueWalletChallenge,
  listMemberWallets,
  listSigners,
  nominateSigner,
  revokeSigner,
  revokeWalletLink,
  signersFor,
} from "../src/signers.js";

// Seeding and every assertion on stored state use the privileged pool, as in tenancy.test.ts:
// reading back through the application pool is subject to RLS, so "nothing was written" would pass
// whether or not the refusal held.
const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) console.warn("\n  skipping signers tests: no database at localhost:5433.\n");
const withDb = reachable ? describe : describe.skip;

const U_ADMIN = "11111111-1111-1111-1111-111111111111";
const U_MEMBER = "44444444-4444-4444-4444-444444444444";
const U_OTHER = "22222222-2222-2222-2222-222222222222";
const ORG_A = "aaaaaaaa-0000-0000-0000-000000000001";
const ORG_B = "aaaaaaaa-0000-0000-0000-000000000002";
const L_ADMIN = "cccccccc-0000-0000-0000-000000000001";
const L_MEMBER = "cccccccc-0000-0000-0000-000000000002";
const L_OTHER = "cccccccc-0000-0000-0000-000000000003";
const L_REVOKED = "cccccccc-0000-0000-0000-000000000004";
// Obviously fake addresses, never a real key.
const ADDR = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

const BAND = {
  scope: "award" as const,
  minAmount: "0",
  maxAmount: "1000",
  currency: "USDC",
};

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users, membership_removals, wallet_challenges RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${U_ADMIN}','u_a'), ('${U_OTHER}','u_o'), ('${U_MEMBER}','u_m');
    INSERT INTO organizations (id, name, clerk_org_id, contact_email) VALUES
      ('${ORG_A}','Org A','org_a','a@example.com'), ('${ORG_B}','Org B','org_b','b@example.com');
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_A}','${U_ADMIN}','org:admin'), ('${ORG_B}','${U_OTHER}','org:admin'),
      ('${ORG_A}','${U_MEMBER}','org:member');
    INSERT INTO wallet_links (id, user_id, chain_namespace, chain_id, address, verified_at, revoked_at) VALUES
      ('${L_ADMIN}','${U_ADMIN}','eip155',5042002,'${ADDR(1)}', now(), NULL),
      ('${L_MEMBER}','${U_MEMBER}','eip155',5042002,'${ADDR(2)}', now(), NULL),
      ('${L_OTHER}','${U_OTHER}','eip155',5042002,'${ADDR(3)}', now(), NULL),
      ('${L_REVOKED}','${U_ADMIN}','eip155',5042002,'${ADDR(4)}', now(), now());
  `);
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

const signerRows = async () =>
  (await admin.query("SELECT * FROM organization_signers ORDER BY created_at")).rows;

withDb("wallet challenge issuer", () => {
  it("issues a challenge that linkWallet can spend once, for the address it was issued for", async () => {
    const { nonce } = await issueWalletChallenge(U_ADMIN, ADDR(9));
    const link = { userId: U_ADMIN, chainNamespace: "eip155", chainId: 5042002, address: ADDR(9) };
    await linkWallet({ ...link, challengeId: nonce });
    await expect(linkWallet({ ...link, challengeId: nonce })).rejects.toThrow(/spent|unknown/);
  });

  it("refuses to link a different address with a challenge issued for another", async () => {
    const { nonce } = await issueWalletChallenge(U_ADMIN, ADDR(9));
    await expect(
      linkWallet({
        userId: U_ADMIN,
        chainNamespace: "eip155",
        chainId: 5042002,
        address: ADDR(8),
        challengeId: nonce,
      }),
    ).rejects.toThrow(/different address/);
  });

  it("will not issue without an acting user", async () => {
    await expect(
      withTenant(null, null, (q) =>
        q.query("SELECT * FROM app.issue_wallet_challenge($1, interval '5 minutes')", [ADDR(9)]),
      ),
    ).rejects.toThrow(/no acting user/);
    expect((await admin.query("SELECT 1 FROM wallet_challenges")).rowCount).toBe(0);
  });

  it("caps the lifetime in the database, not in the caller", async () => {
    await expect(
      withTenant(U_ADMIN, null, (q) =>
        q.query("SELECT * FROM app.issue_wallet_challenge($1, interval '2 days')", [ADDR(9)]),
      ),
    ).rejects.toThrow(/at most 15 minutes/);
  });

  it("leaves wallet_challenges unreadable to the application", async () => {
    await issueWalletChallenge(U_ADMIN, ADDR(9));
    await expect(pool.query("SELECT * FROM wallet_challenges")).rejects.toThrow(
      /permission denied/,
    );
  });
});

withDb("signer nominations and the admin gate", () => {
  it("lets an administrator nominate a member's live wallet, recording who did", async () => {
    const id = await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    const [row] = await signerRows();
    expect(row.id).toBe(id);
    expect(row.nominated_by).toBe(U_ADMIN);
    expect(row.limits_json).toEqual({ min_amount: "0", max_amount: "1000", currency: "USDC" });
  });

  it("round-trips a nomination in the bid scope", async () => {
    const id = await nominateSigner(U_ADMIN, ORG_A, {
      ...BAND,
      scope: "bid",
      walletLinkId: L_MEMBER,
    });
    const [row] = await signerRows();
    expect(row.id).toBe(id);
    expect(row.approval_scope).toBe("bid");
  });

  it("refuses a plain member's nomination and writes nothing", async () => {
    await expect(
      nominateSigner(U_MEMBER, ORG_A, { ...BAND, walletLinkId: L_MEMBER }),
    ).rejects.toThrow(SignerError);
    expect(await signerRows()).toHaveLength(0);
  });

  it("refuses a member who writes the row directly, bypassing the accessor", async () => {
    await expect(
      withTenant(U_MEMBER, ORG_A, (q) =>
        q.query(
          `INSERT INTO organization_signers (organization_id, wallet_link_id, approval_scope, limits_json, nominated_by)
           VALUES ($1, $2, 'award', '{"min_amount":"0","max_amount":"1","currency":"USDC"}', $3)`,
          [ORG_A, L_MEMBER, U_MEMBER],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await signerRows()).toHaveLength(0);
  });

  it("refuses to record someone else as the nominator", async () => {
    await expect(
      withTenant(U_ADMIN, ORG_A, (q) =>
        q.query(
          `INSERT INTO organization_signers (organization_id, wallet_link_id, approval_scope, limits_json, nominated_by)
           VALUES ($1, $2, 'award', '{"min_amount":"0","max_amount":"1","currency":"USDC"}', $3)`,
          [ORG_A, L_MEMBER, U_MEMBER],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(await signerRows()).toHaveLength(0);
  });

  it("refuses a wallet owned by someone outside the organisation", async () => {
    await expect(
      nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_OTHER }),
    ).rejects.toThrow(SignerError);
    expect(await signerRows()).toHaveLength(0);
  });

  it("refuses a revoked wallet link", async () => {
    await expect(
      nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_REVOKED }),
    ).rejects.toThrow(SignerError);
    expect(await signerRows()).toHaveLength(0);
  });

  it("refuses an administrator of another organisation", async () => {
    await expect(
      nominateSigner(U_OTHER, ORG_B, { ...BAND, walletLinkId: L_MEMBER }),
    ).rejects.toThrow(SignerError);
    expect(await signerRows()).toHaveLength(0);
  });

  it("rejects a malformed band at the database too", async () => {
    const insert = (limits: string) =>
      admin.query(
        `INSERT INTO organization_signers (organization_id, wallet_link_id, approval_scope, limits_json)
         VALUES ('${ORG_A}','${L_MEMBER}','award','${limits}')`,
      );
    await expect(insert("{}")).rejects.toThrow(/organization_signers_band/);
    await expect(insert('{"min_amount":"5","max_amount":"1","currency":"USDC"}')).rejects.toThrow(
      /organization_signers_band/,
    );
    await expect(insert('{"min_amount":"abc","max_amount":"1","currency":"USDC"}')).rejects.toThrow(
      /organization_signers_band/,
    );
    await expect(
      admin.query(
        `INSERT INTO organization_signers (organization_id, wallet_link_id, approval_scope, limits_json)
         VALUES ('${ORG_A}','${L_MEMBER}','everything','{"min_amount":"0","max_amount":"1","currency":"USDC"}')`,
      ),
    ).rejects.toThrow(/organization_signers_scope/);
  });

  it("refuses a band whose minimum exceeds its maximum before reaching the database", async () => {
    await expect(
      nominateSigner(U_ADMIN, ORG_A, {
        ...BAND,
        minAmount: "10",
        maxAmount: "2",
        walletLinkId: L_MEMBER,
      }),
    ).rejects.toThrow(/above its maximum/);
  });
});

withDb("revocation", () => {
  it("lets an administrator revoke, and a member revoke nothing", async () => {
    const id = await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    expect(await revokeSigner(U_MEMBER, ORG_A, id)).toBe(0);
    expect((await signerRows())[0].revoked_at).toBeNull();
    expect(await revokeSigner(U_ADMIN, ORG_A, id)).toBe(1);
    expect((await signerRows())[0].revoked_at).not.toBeNull();
  });

  it("makes revocation one-way, even for the privileged role", async () => {
    const id = await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    await revokeSigner(U_ADMIN, ORG_A, id);
    await expect(
      admin.query("UPDATE organization_signers SET revoked_at = NULL WHERE id = $1", [id]),
    ).rejects.toThrow(/cannot be undone/);
  });

  it("lets an owner revoke their own link but not another person's", async () => {
    expect(await revokeWalletLink(U_MEMBER, L_ADMIN)).toBe(0);
    expect(
      (await admin.query("SELECT revoked_at FROM wallet_links WHERE id = $1", [L_ADMIN])).rows[0]
        .revoked_at,
    ).toBeNull();
    expect(await revokeWalletLink(U_MEMBER, L_MEMBER)).toBe(1);
  });

  it("cannot rewrite anything on a link except revoked_at", async () => {
    await expect(
      withTenant(U_MEMBER, null, (q) =>
        q.query("UPDATE wallet_links SET address = $1 WHERE id = $2", [ADDR(7), L_MEMBER]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

withDb("reads", () => {
  it("shows an administrator members' links but a member only their own", async () => {
    const forAdmin = (await listMemberWallets(U_ADMIN, ORG_A)).map((w) => w.id).sort();
    expect(forAdmin).toEqual([L_ADMIN, L_MEMBER].sort());
    expect((await listMemberWallets(U_MEMBER, ORG_A)).map((w) => w.id)).toEqual([L_MEMBER]);
    // The other organisation's member never appears.
    expect(forAdmin).not.toContain(L_OTHER);
  });

  it("does not show a nominee's address to a member who is not its owner", async () => {
    await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_ADMIN });
    expect(await listSigners(U_MEMBER, ORG_A)).toEqual([]);
    const [seen] = await listSigners(U_ADMIN, ORG_A);
    expect(seen.address).toBe(ADDR(1));
    expect(seen.nominated_by).toBe(U_ADMIN);
  });

  it("does not leak another organisation's signers", async () => {
    await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    expect(await listSigners(U_OTHER, ORG_B)).toEqual([]);
  });
});

withDb("signersFor", () => {
  it("returns only live signers whose band contains the amount", async () => {
    await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    await nominateSigner(U_ADMIN, ORG_A, {
      ...BAND,
      minAmount: "1000.01",
      maxAmount: "50000",
      walletLinkId: L_ADMIN,
    });
    const at = async (a: string) =>
      (await signersFor(U_ADMIN, ORG_A, "award", a, "USDC")).map((s) => s.wallet_link_id);
    expect(await at("500")).toEqual([L_MEMBER]);
    expect(await at("1000")).toEqual([L_MEMBER]);
    expect(await at("1000.01")).toEqual([L_ADMIN]);
    expect(await at("50001")).toEqual([]);
    expect(await signersFor(U_ADMIN, ORG_A, "payment", "500", "USDC")).toEqual([]);
    expect(await signersFor(U_ADMIN, ORG_A, "award", "500", "EURC")).toEqual([]);
  });

  it("excludes a revoked nomination, an expired one and one whose link was revoked", async () => {
    const a = await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    const b = await nominateSigner(U_ADMIN, ORG_A, {
      ...BAND,
      walletLinkId: L_ADMIN,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    expect(await signersFor(U_ADMIN, ORG_A, "award", "5", "USDC")).toHaveLength(2);

    await admin.query(
      "UPDATE organization_signers SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [b],
    );
    expect((await signersFor(U_ADMIN, ORG_A, "award", "5", "USDC")).map((s) => s.id)).toEqual([a]);

    await revokeWalletLink(U_MEMBER, L_MEMBER);
    expect(await signersFor(U_ADMIN, ORG_A, "award", "5", "USDC")).toEqual([]);
  });

  it("stops listing a signer whose owner has left the organisation, without revoking the record", async () => {
    await nominateSigner(U_ADMIN, ORG_A, { ...BAND, walletLinkId: L_MEMBER });
    await admin.query("DELETE FROM memberships WHERE user_id = $1", [U_MEMBER]);
    expect(await signersFor(U_ADMIN, ORG_A, "award", "5", "USDC")).toEqual([]);
    expect((await signerRows())[0].revoked_at).toBeNull();
  });
});
