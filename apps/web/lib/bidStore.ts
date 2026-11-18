import { encodeAbiParameters, keccak256, parseAbiParameters } from "viem";

/**
 * A sealed bid can only be revealed by re-supplying its exact salt. Lose the salt and the bid
 * cannot be revealed, which forfeits the deposit — so every commit is saved locally *and* offered
 * as a downloadable reveal file before the transaction is sent.
 */
export type SavedBid = {
  chainId: number;
  rfqId: number;
  bidder: `0x${string}`;
  /** 6-decimal USDC units, as a string (JSON has no bigint). */
  price: string;
  deliverySeconds: number;
  /** sha256 of the proposal document in RFP mode; zero hash for a price-only RFQ. */
  proposalHash: `0x${string}`;
  salt: `0x${string}`;
  /**
   * The address whose signature the salt was derived from, or null when the salt is random.
   * Public and secret to nobody, but it is the answer to "which colleague signed this?" months
   * later, so the reveal surface can say "sign with 0xabc…, or use the file". It lives in the
   * bidder's own local record and file only; `lib/v2/bidSecret.ts` keeps it out of anything sent
   * to the server.
   */
  derivedBy: `0x${string}` | null;
  /** "random" means nothing can re-derive this salt: only this record and the file hold it. */
  saltSource: "signature" | "random";
  commitHash: `0x${string}`;
  savedAt: number;
};

const key = (chainId: number, rfqId: number, bidder: string) =>
  `sealedrfq.bid.${chainId}.${rfqId}.${bidder.toLowerCase()}`;

export function randomSalt(): `0x${string}` {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The message whose signature becomes the salt. It is scoped to one bid (chain, registry, RFQ,
 * bidder) so signing it elsewhere cannot reveal another bid's salt, and it is plain English
 * because the bidder sees it in the wallet.
 */
export function saltMessage(args: {
  registry: `0x${string}`;
  chainId: number;
  rfqId: number;
  bidder: `0x${string}`;
}) {
  // The format is line-delimited, so a value containing a newline could make two different bids
  // produce one message. Validate instead of reformatting: well-formed inputs are untouched.
  for (const [name, value] of [
    ["registry", args.registry],
    ["bidder", args.bidder],
  ] as const) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
      throw new Error(`saltMessage: ${name} is not a 20-byte hex address`);
    }
  }
  for (const [name, value] of [
    ["chainId", args.chainId],
    ["rfqId", args.rfqId],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`saltMessage: ${name} is not a non-negative integer`);
    }
  }
  return [
    "SealedRFQ — derive the secret for one sealed bid.",
    "",
    "Signing this does not move funds. It regenerates the secret that hides your bid price,",
    "so you can reveal later even if you lose the downloaded file.",
    "",
    `chain: ${args.chainId}`,
    // Lowercased so a checksummed and a lowercase address derive the same salt.
    `registry: ${args.registry.toLowerCase()}`,
    `rfq: ${args.rfqId}`,
    `bidder: ${args.bidder.toLowerCase()}`,
    // v1 lowercased nothing, so one address in two casings gave two salts. v2 lowercases.
    "version: sealedrfq.salt.v2",
  ].join("\n");
}

/**
 * Salt derived from a wallet signature rather than random bytes, so a bidder who loses both the
 * file and this browser can re-derive it from the same wallet.
 *
 * Wallets that follow RFC 6979 (MetaMask, Ledger and most others) sign deterministically, so the
 * same message always yields the same salt. That is not guaranteed by the spec, so the caller
 * must still keep the downloaded file: before revealing we re-derive and check the result against
 * the commitment recorded on-chain, and fall back to the file when it does not match.
 */
export function saltFromSignature(signature: `0x${string}`): `0x${string}` {
  return keccak256(signature);
}

/** Same preimage as RFQRegistry.computeCommitment: binds contract, chain, RFQ and bidder. */
export function computeCommitment(args: {
  registry: `0x${string}`;
  chainId: number;
  rfqId: number;
  bidder: `0x${string}`;
  price: bigint;
  deliverySeconds: number;
  proposalHash: `0x${string}`;
  salt: `0x${string}`;
}): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("address, uint256, uint256, address, uint128, uint32, bytes32, bytes32"),
      [
        args.registry,
        BigInt(args.chainId),
        BigInt(args.rfqId),
        args.bidder,
        args.price,
        args.deliverySeconds,
        args.proposalHash,
        args.salt,
      ],
    ),
  );
}

export function saveBid(bid: SavedBid) {
  try {
    localStorage.setItem(key(bid.chainId, bid.rfqId, bid.bidder), JSON.stringify(bid));
  } catch {
    // Private windows and blocked site data are fine: the downloaded file is the real backup.
  }
}

export function loadBid(chainId: number, rfqId: number, bidder: string): SavedBid | null {
  try {
    const raw = localStorage.getItem(key(chainId, rfqId, bidder));
    if (!raw) return null;
    const bid = JSON.parse(raw) as Partial<SavedBid>;
    // A record saved before these fields existed: its source is unknown, so it is treated as
    // random, which never offers to re-derive a salt nobody can vouch for.
    return {
      ...bid,
      derivedBy: bid.derivedBy ?? null,
      saltSource: bid.saltSource ?? "random",
    } as SavedBid;
  } catch {
    return null;
  }
}

/**
 * How long the object URL is kept alive after the click. Long enough that a browser which starts
 * the transfer asynchronously has finished reading the blob, and short enough that the page does
 * not hold it for the session.
 */
const REVOKE_AFTER_MS = 60_000;

/**
 * The file. It is the one recovery of a sealed bid that outlives this browser, and the gate in
 * `lib/v2/bidCommit.ts` will not offer the transaction until this function has run — so what this
 * function does when nothing lands on disk is the whole of that guarantee.
 *
 * TWO WAYS IT USED TO DO NOTHING AND SAY NOTHING. A detached anchor is ignored outright by some
 * browsers, so the anchor is appended to the document before it is clicked and removed afterwards.
 * And revoking the object URL on the next synchronous line can abort a transfer that had only just
 * begun, so the revoke is deferred rather than dropped — a leaked blob url costs a few kilobytes
 * until the tab closes, and the alternative costs a deposit.
 *
 * IT THROWS RATHER THAN SWALLOWING. A download that did not happen must not report that it did:
 * `take()` on the bid surface keeps the gate shut when this throws. Nothing here catches anything.
 *
 * Shared with the reveal surface, so the file's name and the names and types of the fields below
 * are not this function's to change. What it is handed is a `lib/v2/bidReceipt.ts` receipt — these
 * fields with five more added BESIDE them at the top level, which is the one shape
 * `readRevealFile` tolerates — and it serialises whatever own properties the object has, so the
 * receipt and the reveal file are one artifact and one download.
 */
export function downloadBid(bid: SavedBid) {
  const blob = new Blob([JSON.stringify(bid, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sealedrfq-bid-${bid.rfqId}-${bid.bidder.slice(0, 8)}.json`;
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}
