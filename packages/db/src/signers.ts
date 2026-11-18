import { withTenant, withUser } from "./index.js";

/**
 * Which wallets belong to the organisation's people, and which of them it has nominated to sign.
 *
 * Linking a wallet and nominating a signer are different acts by different people. A person proves
 * they control a key (identity.ts `linkWallet`); an administrator then says this organisation
 * will let that wallet sign within a band. A nomination is a RECORD the application reads: no
 * contract consults it, so it does not stop anyone transacting on-chain. What the database does
 * enforce is who may write it (`app.is_org_admin()`), that the wallet is live and its owner is a
 * member (`app.wallet_nominable`), and that the band is well-formed. Nothing here filters by
 * organisation in SQL: row-level security decides whose rows these are.
 */

export class SignerError extends Error {}

export const SIGNER_SCOPES = ["award", "payment", "bid"] as const;
export type SignerScope = (typeof SIGNER_SCOPES)[number];

/** Same shape the CHECK in migration 0016 accepts; refused here first only for a readable message. */
const DECIMAL = /^[0-9]{1,20}(\.[0-9]{1,6})?$/;

export type WalletLinkRow = {
  id: string;
  user_id: string;
  clerk_user_id: string | null;
  chain_namespace: string;
  chain_id: number;
  address: string;
  account_type: "eoa" | "contract";
  verified_at: string;
  revoked_at: string | null;
};

export type SignerRow = {
  id: string;
  wallet_link_id: string;
  approval_scope: SignerScope;
  min_amount: string;
  max_amount: string;
  currency: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  nominated_by: string | null;
  nominated_by_clerk_id: string | null;
  address: string;
  chain_namespace: string;
  chain_id: number;
  account_type: "eoa" | "contract";
  /** The wallet's owner revoked the link after the nomination; the nomination no longer works. */
  link_revoked_at: string | null;
};

/** A single-use challenge for linking `address`, issued by the server. */
export async function issueWalletChallenge(
  userId: string,
  address: string,
): Promise<{ nonce: string; expiresAt: Date }> {
  return withUser(userId, async (q) => {
    const { rows } = await q.query(
      "SELECT nonce, expires_at FROM app.issue_wallet_challenge($1, interval '10 minutes')",
      [address],
    );
    return { nonce: rows[0].nonce, expiresAt: new Date(rows[0].expires_at) };
  });
}

/**
 * Live links of the organisation's members. An administrator sees colleagues' links through the
 * policy in 0016; anyone else sees only their own, so this is not a way to list wallets.
 *
 * ⚠ DO NOT BUILD A GUARD ON THIS. It answers "which live links may I see?", never "does this
 * organisation hold a live link for X?", and the gap between those two questions is not visible in
 * the SQL below — there is no organisation filter in it at all, and the scoping is entirely the two
 * permissive policies on `wallet_links` (0016), which OR together to `user_id =
 * app.current_user_id()` for anybody who is not an administrator. So for most callers this returns
 * the asker's OWN links and nothing else, and a guard that reads the absence of an address here as
 * "nobody at this company has linked it" is wrong for every non-administrator at the company.
 *
 * THAT IS NOT HYPOTHETICAL — IT SHIPPED ON THIS BRANCH. Both Concordium routes refused a bidder
 * address unless it appeared in this list. 0011's `wallet_links_live_address` is a GLOBAL unique
 * index on a live `(chain_namespace, chain_id, lower(address))`, so exactly one person in the
 * cluster may hold a live link for the company Safe — which meant every one of their colleagues was
 * refused and told to link a wallet that index forbids them to link, on the custody path
 * sub-project 1 recommends. The function was correct throughout; the question asked of it was not.
 *
 * FOR AN ORGANISATION-WIDE QUESTION USE `app.org_live_wallet_kind` (0036), through
 * `orgLiveWalletKind` in `src/orgWallet.ts`. It is `SECURITY DEFINER`, so it answers for a live link
 * held by ANY member of the acting organisation, and it answers about one address the caller names
 * rather than returning a list — which is what keeps a colleague's wallets invisible while still
 * letting the company vouch for its own Safe.
 *
 * This function's own behaviour is right for what it serves — the wallet settings page, where a
 * member should see their own links and an administrator the organisation's — and nothing here
 * changes it.
 */
export async function listMemberWallets(userId: string, orgId: string): Promise<WalletLinkRow[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<WalletLinkRow>(
      `SELECT w.id, w.user_id, u.clerk_user_id, w.chain_namespace, w.chain_id, w.address,
              w.account_type, w.verified_at, w.revoked_at
         FROM wallet_links w JOIN users u ON u.id = w.user_id
        WHERE w.revoked_at IS NULL
        ORDER BY w.verified_at DESC`,
    );
    return rows;
  });
}

const SIGNER_SELECT = `SELECT s.id, s.wallet_link_id, s.approval_scope,
       s.limits_json->>'min_amount' AS min_amount, s.limits_json->>'max_amount' AS max_amount,
       s.limits_json->>'currency' AS currency, s.expires_at, s.revoked_at, s.created_at,
       s.nominated_by, nb.clerk_user_id AS nominated_by_clerk_id,
       w.address, w.chain_namespace, w.chain_id, w.account_type, w.revoked_at AS link_revoked_at
  FROM organization_signers s
  JOIN wallet_links w ON w.id = s.wallet_link_id
  LEFT JOIN users nb ON nb.id = s.nominated_by`;

/**
 * Every nomination, revoked ones included. The inner join to wallet_links is subject to RLS, which
 * is why only an administrator (or the wallet's owner) sees a signer's address.
 */
export async function listSigners(userId: string, orgId: string): Promise<SignerRow[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<SignerRow>(`${SIGNER_SELECT} ORDER BY s.created_at DESC`);
    return rows;
  });
}

export type Nomination = {
  walletLinkId: string;
  scope: SignerScope;
  minAmount: string;
  maxAmount: string;
  currency: string;
  expiresAt?: Date | null;
};

export async function nominateSigner(
  userId: string,
  orgId: string,
  n: Nomination,
): Promise<string> {
  if (!SIGNER_SCOPES.includes(n.scope)) throw new SignerError("unknown scope");
  if (!DECIMAL.test(n.minAmount) || !DECIMAL.test(n.maxAmount)) {
    throw new SignerError("amounts must be decimal numbers with at most 6 decimal places");
  }
  if (Number(n.minAmount) > Number(n.maxAmount)) {
    throw new SignerError("the band's minimum is above its maximum");
  }
  try {
    return await withTenant(userId, orgId, async (q) => {
      const { rows } = await q.query(
        `INSERT INTO organization_signers
           (organization_id, wallet_link_id, approval_scope, limits_json, expires_at, nominated_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
        [
          orgId,
          n.walletLinkId,
          n.scope,
          JSON.stringify({
            min_amount: n.minAmount,
            max_amount: n.maxAmount,
            currency: n.currency,
          }),
          n.expiresAt ?? null,
          userId,
        ],
      );
      return rows[0].id as string;
    });
  } catch (e) {
    // 42501 is RLS refusing the row: not an administrator, or a wallet that is not nominable.
    if ((e as { code?: string }).code === "42501") {
      throw new SignerError(
        "not allowed: only an administrator can nominate, and only a live wallet linked by a member",
      );
    }
    if ((e as { code?: string }).code === "23514") throw new SignerError("that band is not valid");
    throw e;
  }
}

/** Rows revoked; 0 means already revoked, or not this organisation's, or the caller is not an administrator. */
export async function revokeSigner(userId: string, orgId: string, id: string): Promise<number> {
  return withTenant(userId, orgId, async (q) => {
    const r = await q.query(
      "UPDATE organization_signers SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [id],
    );
    return r.rowCount ?? 0;
  });
}

/** A person revokes their own link. RLS confines it to their rows, so another's id revokes nothing. */
export async function revokeWalletLink(userId: string, id: string): Promise<number> {
  return withUser(userId, async (q) => {
    const r = await q.query(
      "UPDATE wallet_links SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [id],
    );
    return r.rowCount ?? 0;
  });
}

/**
 * Who may sign `scope` for `amount` right now: nominated, not revoked, not expired, wallet link
 * still live, owner still a member (by the membership projection, which can lag a Clerk removal),
 * band contains the amount. This is the read a consumer must make; it is a lookup,
 * not an enforcement, and says nothing about what a chain will accept.
 */
export async function signersFor(
  userId: string,
  orgId: string,
  scope: SignerScope,
  amount: string,
  currency: string,
): Promise<SignerRow[]> {
  if (!DECIMAL.test(amount)) throw new SignerError("amount must be a decimal number");
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<SignerRow>(
      `${SIGNER_SELECT}
        WHERE s.approval_scope = $1 AND s.limits_json->>'currency' = $2
          AND s.revoked_at IS NULL AND w.revoked_at IS NULL
          AND app.is_org_member(w.user_id)
          AND (s.expires_at IS NULL OR s.expires_at > now())
          AND $3::numeric BETWEEN (s.limits_json->>'min_amount')::numeric
                              AND (s.limits_json->>'max_amount')::numeric
        ORDER BY s.created_at`,
      [scope, currency, amount],
    );
    return rows;
  });
}
