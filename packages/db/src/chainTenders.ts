import { withTenant } from "./index.js";

/**
 * The link between a workspace request and the on-chain RFQ it became.
 *
 * Recorded at publication and never derived. Matching a request to an RFQ afterwards by title,
 * amount or timestamp would make the audit trail rest on a heuristic, and an evidence page whose
 * claims rest on a guess is worse than one that admits it has none.
 */
export class ChainTenderError extends Error {}

export type ChainTenderLink = {
  requestId: string;
  chainNamespace: string;
  chainId: number;
  registry: string;
  rfqId: bigint;
  /** The Concordium qualification period this tender gates on, or null when it gates on none. */
  tenderId: bigint | null;
  txHash: string;
};

export type ChainTender = ChainTenderLink & { id: string; recordedAt: Date };

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVM_TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const UINT256_MAX = (1n << 256n) - 1n;

/**
 * EVM casing is a typo guard rather than data, so eip155 values are stored lowercase and compared
 * directly — the same rule wallet_links uses, and the column CHECK enforces it. Other namespaces
 * may carry case as data (a Concordium address is base58, where lowercasing changes the address),
 * so they are left exactly as given.
 */
function normalise(namespace: string, value: string): string {
  return namespace === "eip155" ? value.toLowerCase() : value;
}

function validate(link: ChainTenderLink): ChainTenderLink {
  const { chainNamespace: ns } = link;
  if (ns === "") throw new ChainTenderError("a chain namespace is required");
  if (!Number.isInteger(link.chainId) || link.chainId < 0) {
    throw new ChainTenderError("a chain id is a non-negative integer");
  }
  if (ns === "eip155") {
    // Checked here as well as in the column, so a mistyped address is a sentence rather than a
    // constraint name. The column stays the authority; this must not be looser than it.
    if (!EVM_ADDRESS.test(link.registry)) {
      throw new ChainTenderError("a registry address is 0x followed by 40 hex characters");
    }
    if (!EVM_TX_HASH.test(link.txHash)) {
      throw new ChainTenderError("a transaction hash is 0x followed by 64 hex characters");
    }
  }
  if (link.rfqId < 0n || link.rfqId > UINT256_MAX) {
    throw new ChainTenderError("an RFQ id must fit in a uint256");
  }
  if (link.tenderId !== null && link.tenderId < 0n) {
    throw new ChainTenderError("a tender id cannot be negative");
  }
  return {
    ...link,
    registry: normalise(ns, link.registry),
    txHash: normalise(ns, link.txHash),
  };
}

/**
 * Record that a request was published as an on-chain RFQ.
 *
 * The policy admits this only for a request the active organization owns, and there is no UPDATE or
 * DELETE policy on the table at all: a transaction either happened or it did not, and a workspace
 * that can rewrite which RFQ a tender became can rewrite its own audit trail. A mistaken row is
 * superseded by publishing again to a different registry, which the uniqueness constraints allow.
 */
export async function recordChainTender(
  userId: string,
  orgId: string,
  link: ChainTenderLink,
): Promise<void> {
  const v = validate(link);
  await withTenant(userId, orgId, async (q) => {
    try {
      await q.query(
        `INSERT INTO chain_tenders
           (request_id, org_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          v.requestId,
          orgId,
          v.chainNamespace,
          v.chainId,
          v.registry,
          // numeric accepts a decimal string; a bigint would be coerced through a double by the
          // driver and an id above 2^53 would land on a different tender.
          v.rfqId.toString(),
          v.tenderId === null ? null : v.tenderId.toString(),
          v.txHash,
        ],
      );
    } catch (e) {
      const code = (e as { code?: string }).code;
      // 23505 unique_violation: either this RFQ is already claimed, or this request already
      // published to this registry. Both mean the caller is about to double-count a tender.
      if (code === "23505") {
        throw new ChainTenderError("this request or RFQ is already recorded on that registry");
      }
      // 42501 insufficient_privilege and a policy refusal both mean the caller may not write here.
      if (code === "42501")
        throw new ChainTenderError("you may not record a link for that request");
      throw e;
    }
  });
}

type Row = {
  id: string;
  request_id: string;
  chain_namespace: string;
  chain_id: number;
  registry: string;
  rfq_id: string;
  tender_id: string | null;
  tx_hash: string;
  recorded_at: Date;
};

const toChainTender = (r: Row): ChainTender => ({
  id: r.id,
  requestId: r.request_id,
  chainNamespace: r.chain_namespace,
  chainId: r.chain_id,
  registry: r.registry,
  // numeric comes back as a string precisely so nothing rounds it; parse to bigint, never Number.
  rfqId: BigInt(r.rfq_id),
  tenderId: r.tender_id === null ? null : BigInt(r.tender_id),
  txHash: r.tx_hash,
  recordedAt: r.recorded_at,
});

const COLUMNS =
  "id, request_id, chain_namespace, chain_id, registry, rfq_id, tender_id, tx_hash, recorded_at";

/**
 * Every link for one request. More than one is possible and is not an error: a request republished
 * to a second registry has two, and the audit surface should show both rather than pick one.
 *
 * Visible to the owning organization and to an organization invited to the request — the policy
 * decides, not this query. An invited supplier needs to reach the escrow and the qualification gate
 * for the tender it was actually invited to, and checking that is exactly what it should not have
 * to take on trust.
 */
export async function chainTendersForRequest(
  userId: string,
  orgId: string,
  requestId: string,
): Promise<ChainTender[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<Row>(
      `SELECT ${COLUMNS} FROM chain_tenders WHERE request_id = $1 ORDER BY recorded_at`,
      [requestId],
    );
    return rows.map(toChainTender);
  });
}

/** Every link this session can see, newest first. The audit surface's index. */
export async function chainTenders(userId: string, orgId: string): Promise<ChainTender[]> {
  return withTenant(userId, orgId, async (q) => {
    const { rows } = await q.query<Row>(
      `SELECT ${COLUMNS} FROM chain_tenders ORDER BY recorded_at DESC`,
    );
    return rows.map(toChainTender);
  });
}
