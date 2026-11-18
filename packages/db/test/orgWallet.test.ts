import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/index.js";
import { OrgWalletError, orgLiveWalletKind } from "../src/orgWallet.js";
import { listMemberWallets } from "../src/signers.js";

/**
 * The wallet a seat may be claimed for belongs to the COMPANY, so the question is asked of the
 * company's links and not of the asker's.
 *
 * AGAINST A REAL POSTGRES, AND THAT IS THE WHOLE POINT OF THIS FILE. The defect this suite exists
 * for was invisible for exactly one reason: the only tests of the guard mocked
 * `listMemberWallets`, so they asserted the shape of an answer nobody had checked a database could
 * give. The rule being tested here is a `SECURITY DEFINER` function (0036), two permissive policies
 * on `wallet_links` (0011, 0016) and a unique index, and a mock passes with all four deleted.
 *
 * WHAT WAS BROKEN, stated so a reader can see which test is the regression. `listMemberWallets` has
 * no organisation filter in its SQL and leans on row-level security, and the policies OR together
 * to `user_id = app.current_user_id()` for anybody who is not an administrator. Meanwhile 0011's
 * `wallet_links_live_address` is a GLOBAL unique index on live
 * `(chain_namespace, chain_id, lower(address))`, so exactly one person in the cluster may hold a
 * live link for the company Safe. A colleague of the person who linked it therefore resolved to
 * "not linked", was refused by both qualification routes, and was told to link a wallet the index
 * forbids them to link — while sub-project 1's custody decision is that the bidding wallet should
 * be that Safe. "a member who is not an administrator finds a colleague's Safe" is that case, and
 * it is the one that fails against the old user-scoped read. The test below asserts the old read's
 * blindness as well, so the difference between the two is on the record rather than implied.
 *
 * SEEDING AND EVERY NEGATIVE ASSERTION GO THROUGH THE PRIVILEGED POOL, the discipline
 * `tenancy.test.ts`, `participation.test.ts` and `qualificationBinding.test.ts` all keep. It is
 * sharper here than anywhere, because every refusal in this file is a `null` — and a `null` arrives
 * whether the row is another organisation's, revoked, or simply never written. So each negative is
 * paired with a privileged read showing the row IS there and what state it is in, and `afterEach`
 * asserts all four fixtures are still what the file claims. Without that, deleting the seed would
 * leave this file green.
 */

const admin = new pg.Pool({
  connectionString:
    process.env.ADMIN_DATABASE_URL ?? "postgres://sealedrfq:localdev@localhost:5433/sealedrfq_test",
});
const reachable = await admin
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
if (!reachable) {
  console.warn("\n  skipping organisation wallet lookup tests: no database at localhost:5433\n");
}
const withDb = reachable ? describe : describe.skip;

/** The colleague who linked the company's wallets. An ordinary member, not an administrator. */
const U_LINKER = "11111111-1111-4111-8111-111111111111";
/** The colleague who asks. Deliberately NOT an administrator and holding no link of their own. */
const U_ASKER = "22222222-2222-4222-8222-222222222222";
/** A member of another company, and a stranger to this one. */
const U_RIVAL = "33333333-3333-4333-8333-333333333333";
/** Signed in, in no organisation at all: `app.active_org()` is NULL for them. */
const U_LONER = "44444444-4444-4444-4444-444444444444";
const ORG_X = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_Y = "aaaaaaaa-0000-4000-8000-000000000002";

const L_SAFE = "cccccccc-0000-4000-8000-000000000001";
const L_PERSONAL = "cccccccc-0000-4000-8000-000000000002";
const L_REVOKED = "cccccccc-0000-4000-8000-000000000003";
const L_RIVAL = "cccccccc-0000-4000-8000-000000000004";

/** Obviously fake addresses; nothing here is a key. Stored lowercase, as 0011's CHECK requires. */
const ADDR = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const SAFE = ADDR(0x5afe);
const PERSONAL = ADDR(0xe0a1);
const REVOKED = ADDR(0xdead);
const RIVAL = ADDR(0xb1b);
const ARC = 5042002;

/** The one wallet links are created with: `eip155` and `CHAIN_ID` (apps/web .../wallets/actions.ts). */
const arc = (address: string) => ({ chainNamespace: "eip155", chainId: ARC, address });

beforeEach(async () => {
  if (!reachable) return;
  await admin.query(`
    TRUNCATE request_responses, request_invitations, documents, requests, memberships,
             organizations, users, membership_removals, wallet_challenges RESTART IDENTITY CASCADE;
    INSERT INTO users (id, clerk_user_id) VALUES
      ('${U_LINKER}','u_linker'), ('${U_ASKER}','u_asker'),
      ('${U_RIVAL}','u_rival'), ('${U_LONER}','u_loner');
    INSERT INTO organizations (id, name, clerk_org_id, contact_email) VALUES
      ('${ORG_X}','Org X','org_x','x@example.com'),
      ('${ORG_Y}','Org Y','org_y','y@example.com');
    -- BOTH OF ORG X'S PEOPLE ARE 'org:member'. An administrator would see colleagues' links through
    -- 0016's policy, so making either one an admin would hide the defect this file is about.
    INSERT INTO memberships (org_id, user_id, clerk_role) VALUES
      ('${ORG_X}','${U_LINKER}','org:member'), ('${ORG_X}','${U_ASKER}','org:member'),
      ('${ORG_Y}','${U_RIVAL}','org:admin');
    INSERT INTO wallet_links
      (id, user_id, chain_namespace, chain_id, address, account_type, verified_at, revoked_at) VALUES
      ('${L_SAFE}','${U_LINKER}','eip155',${ARC},'${SAFE}','contract', now(), NULL),
      ('${L_PERSONAL}','${U_LINKER}','eip155',${ARC},'${PERSONAL}','eoa', now(), NULL),
      ('${L_REVOKED}','${U_LINKER}','eip155',${ARC},'${REVOKED}','contract', now(), now()),
      ('${L_RIVAL}','${U_RIVAL}','eip155',${ARC},'${RIVAL}','contract', now(), NULL);
  `);
});

/**
 * The fixtures are still there, and still in the state each test reasoned about.
 *
 * Every refusal in this file is a `null`, which an empty table also produces. This is what stops
 * the file passing vacuously: a seed that stopped running, a TRUNCATE from a sibling suite, or a
 * CASCADE that took the links with it would show up here rather than as four green tests.
 */
afterEach(async () => {
  if (!reachable) return;
  const { rows } = await admin.query<{
    id: string;
    user_id: string;
    account_type: string;
    revoked: boolean;
  }>(
    `SELECT id, user_id, account_type, (revoked_at IS NOT NULL) AS revoked
       FROM wallet_links ORDER BY id`,
  );
  expect(rows).toEqual([
    { id: L_SAFE, user_id: U_LINKER, account_type: "contract", revoked: false },
    { id: L_PERSONAL, user_id: U_LINKER, account_type: "eoa", revoked: false },
    { id: L_REVOKED, user_id: U_LINKER, account_type: "contract", revoked: true },
    { id: L_RIVAL, user_id: U_RIVAL, account_type: "contract", revoked: false },
  ]);
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

withDb("a member who is not an administrator", () => {
  /**
   * THE REGRESSION. One colleague links the company Safe — the global unique index means only one
   * of them can — and everybody else at the company has to be able to bid from it.
   */
  it("finds a colleague's live Safe, which is the case the old user-scoped read could not see", async () => {
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(SAFE))).toBe("contract");

    // The asker is not an administrator, so this did not pass through 0016's admin policy. Asserted
    // rather than assumed: a fixture drifting to 'org:admin' would make the test above prove
    // nothing, and the whole defect is about the non-admin case.
    const isAdmin = await (await import("../src/index.js")).withTenant(
      U_ASKER,
      ORG_X,
      async (q) => (await q.query<{ a: boolean }>("SELECT app.is_org_admin() AS a")).rows[0].a,
    );
    expect(isAdmin).toBe(false);

    // And what the old read answers for the same person and the same Safe: nothing at all. The row
    // exists — `afterEach` proves that — so this is row-level security being user-scoped, which is
    // why the guard could not be built on it.
    expect(await listMemberWallets(U_ASKER, ORG_X)).toEqual([]);
  });

  it("gets the account type the link records, for both kinds", async () => {
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(SAFE))).toBe("contract");
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(PERSONAL))).toBe("eoa");
  });

  it("finds their company's Safe whichever spelling of the address they type", async () => {
    // Checksum casing is a typo guard, not an identity: 0011 stores `eip155` addresses lowercase,
    // so an upper-cased spelling of a stored address is the same address and must answer the same.
    expect(
      await orgLiveWalletKind(U_ASKER, ORG_X, arc(SAFE.toUpperCase().replace("0X", "0x"))),
    ).toBe("contract");
  });

  it("does not find an address nobody at the company has linked", async () => {
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(ADDR(0xfeed)))).toBeNull();
    // Non-vacuous: that address is absent, and the links that are present are other addresses.
    expect(
      (await admin.query("SELECT 1 FROM wallet_links WHERE address = $1", [ADDR(0xfeed)])).rowCount,
    ).toBe(0);
  });

  it("does not find the same address on another chain", async () => {
    // The chain is part of the question. A Safe is a per-chain deployment, and the seat is claimed
    // on one chain, so a link made for another one is not an answer about this one.
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, { ...arc(SAFE), chainId: 1 })).toBeNull();
    expect(
      (await admin.query("SELECT chain_id FROM wallet_links WHERE address = $1", [SAFE])).rows,
    ).toEqual([{ chain_id: ARC }]);
  });
});

withDb("another organisation's wallet", () => {
  it("is not found, so a rival's Safe is not the asker's company's", async () => {
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(RIVAL))).toBeNull();

    // Non-vacuous twice over: the link is live, and it belongs to a member of the OTHER company. A
    // `null` from a row that had been revoked or deleted would prove nothing about scoping.
    const { rows } = await admin.query(
      `SELECT w.revoked_at, m.org_id FROM wallet_links w
         JOIN memberships m ON m.user_id = w.user_id WHERE w.id = $1`,
      [L_RIVAL],
    );
    expect(rows).toEqual([{ revoked_at: null, org_id: ORG_Y }]);
  });

  it("is found by its own company, so the address itself is answerable", async () => {
    // The pair that makes the test above about scoping rather than about a typo in the fixture.
    expect(await orgLiveWalletKind(U_RIVAL, ORG_Y, arc(RIVAL))).toBe("contract");
  });
});

withDb("a revoked link", () => {
  it("is not found, because revoking frees the address for somebody else to claim", async () => {
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(REVOKED))).toBeNull();

    // Non-vacuous: the row is there, it is this company's, and the only thing wrong with it is the
    // revocation. Without this read the test would pass against a missing fixture.
    const { rows } = await admin.query(
      `SELECT (w.revoked_at IS NOT NULL) AS revoked, m.org_id FROM wallet_links w
         JOIN memberships m ON m.user_id = w.user_id WHERE w.id = $1`,
      [L_REVOKED],
    );
    expect(rows).toEqual([{ revoked: true, org_id: ORG_X }]);
  });
});

withDb("the organisation the question is asked about", () => {
  /**
   * The definer function's own authorisation. It runs with every policy inert, so one that answered
   * about any organisation on request would let anybody who can reach the pool ask whether a known
   * address is a known rival's.
   */
  it("must be the one the session is acting for", async () => {
    await expect(orgLiveWalletKind(U_ASKER, ORG_Y, arc(RIVAL))).rejects.toThrow(OrgWalletError);
    await expect(orgLiveWalletKind(U_ASKER, ORG_Y, arc(RIVAL))).rejects.toThrow(
      "that organisation is not the one you are acting for, so its wallet links cannot be read on this session",
    );
  });

  it("is refused to somebody who is in no organisation at all", async () => {
    // `app.active_org()` is NULL here, and NULL must fail closed rather than fall through the
    // mismatch test: `p_org = NULL` is NULL, not false.
    await expect(orgLiveWalletKind(U_LONER, ORG_X, arc(SAFE))).rejects.toThrow(OrgWalletError);
  });

  it("is refused when the asker is a stranger to it", async () => {
    await expect(orgLiveWalletKind(U_RIVAL, ORG_X, arc(SAFE))).rejects.toThrow(OrgWalletError);
  });
});

withDb("the grant, which is not inherited", () => {
  /**
   * 0002's blanket `GRANT EXECUTE ON ALL FUNCTIONS` was point-in-time, so 0036 has to grant its own
   * and the grant looks redundant to anybody who remembers 0002. This proves it is load-bearing —
   * and that a missing grant does NOT come out as "you are not acting for that organisation", which
   * is the sentence Postgres's own 42501 would otherwise be dressed in. One sends a reader to the
   * session; the other sends them to the migration, which is where the fault would be.
   *
   * The revoke is undone in `finally`, so a failing assertion cannot leave the test database with
   * the grant missing and every later file red for the wrong reason.
   */
  it("is what lets the application role ask at all, and its absence says so", async () => {
    await admin.query(
      "REVOKE EXECUTE ON FUNCTION app.org_live_wallet_kind(uuid, text, integer, text) FROM sealedrfq_app",
    );
    try {
      await expect(orgLiveWalletKind(U_ASKER, ORG_X, arc(SAFE))).rejects.toThrow(
        "the organisation wallet lookup is not available in this database, which is a migration or grant that has not been applied",
      );
    } finally {
      await admin.query(
        "GRANT EXECUTE ON FUNCTION app.org_live_wallet_kind(uuid, text, integer, text) TO sealedrfq_app",
      );
    }
    // Restored, and asserted rather than assumed: this file must not be the reason a sibling suite
    // fails.
    expect(await orgLiveWalletKind(U_ASKER, ORG_X, arc(SAFE))).toBe("contract");
  });
});

withDb("what the lookup will not be asked", () => {
  it("refuses a user or organisation that is not a uuid, before any query", async () => {
    await expect(orgLiveWalletKind("not-a-uuid", ORG_X, arc(SAFE))).rejects.toThrow(
      "that is not a user and an organisation this lookup can be made for",
    );
  });

  it("refuses a wallet that is not one", async () => {
    await expect(
      orgLiveWalletKind(U_ASKER, ORG_X, { chainNamespace: "eip155", chainId: 1.5, address: SAFE }),
    ).rejects.toThrow(
      "that is not a wallet to ask about (a namespace, a whole chain number and an address are all needed)",
    );
    await expect(
      orgLiveWalletKind(U_ASKER, ORG_X, { chainNamespace: "", chainId: ARC, address: SAFE }),
    ).rejects.toThrow(OrgWalletError);
  });
});
