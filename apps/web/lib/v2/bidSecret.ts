import {
  type SavedBid,
  computeCommitment,
  randomSalt,
  saltFromSignature,
  saltMessage,
} from "@/lib/bidStore";
import { recoverMessageAddress } from "viem";

/**
 * Where a sealed bid's salt comes from, by what kind of account the bidder is.
 *
 * | bidder account | salt derived by                                  | second recovery |
 * | `eoa`          | the bidding wallet itself                        | the file        |
 * | `contract`     | an ordinary wallet the committing person controls | the file        |
 *
 * WHY A SAFE CANNOT DERIVE ITS OWN SALT. A Safe is a contract. It does not produce an ECDSA
 * signature over a personal message; it answers EIP-1271, and a Safe's signature is ASSEMBLED from
 * its owners' signatures, so it depends on which owners signed and in what order. Signing the same
 * message twice need not give the same bytes, and `keccak256` of different bytes is a different
 * salt. `saltFromSignature` is only as repeatable as the signature, so for the custody arrangement
 * this project recommends it would be unreliable.
 *
 * THE SAFE REMAINS THE BIDDER; ONLY THE SIGNER DIFFERS. `saltMessage` still names the Safe as
 * `bidder`, because that is what the commitment binds, and nothing in the commitment preimage says
 * who produced the salt. So the message is signed with an ordinary wallet, whose ECDSA signature
 * is deterministic and therefore regenerable, while the Safe stays the address that commits, holds
 * the seat and pays the deposit. Do not "fix" this by signing with the Safe.
 *
 * The downloaded file stays the second recovery in both cases: RFC 6979 determinism is not
 * guaranteed by the spec, so a re-derived salt is still checked against the on-chain commitment
 * before it is trusted.
 */
// Both kinds derive; only who signs differs. If a kind that cannot derive ever exists, add it to
// this type then, rather than carrying a field that is always true.
export type SecretPlan = {
  /** Who signs: the bidding wallet itself, or a separate ordinary wallet. */
  signer: "bidder" | "separate";
  say: string;
};

export function secretPlanFor(kind: "eoa" | "contract"): SecretPlan {
  if (kind === "contract") {
    return {
      signer: "separate",
      say: "This bid is placed from a company Safe, whose own signature is assembled from its owners and is not the same twice. Sign the secret with an ordinary wallet you control instead; the Safe still commits, holds the seat and pays the deposit.",
    };
  }
  return {
    signer: "bidder",
    say: "Sign the secret with the bidding wallet itself; the same wallet can regenerate it later.",
  };
}

export const SECRET_REFUSALS = {
  safeSigned:
    "The company Safe cannot derive the secret, because a Safe's signature is assembled from its owners' signatures and is not the same twice. Sign with an ordinary wallet you control instead.",
  otherSigned:
    "An ordinary bidding wallet derives its own secret, so the signature must come from the bidding wallet and not from another address.",
  forged: "That signature does not come from the address named as the signer.",
} as const;

export type DerivedSecret = {
  salt: `0x${string}`;
  derivedBy: `0x${string}`;
  saltSource: "signature";
};

export type SecretRefusal = { refused: keyof typeof SECRET_REFUSALS; say: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Derive the salt for one bid. `bidder` is the address the commitment binds; `signer` is who signs
 * the message. For an EOA they are the same address; for a Safe they must differ.
 */
export async function deriveSecret(args: {
  kind: "eoa" | "contract";
  registry: `0x${string}`;
  chainId: number;
  rfqId: number;
  bidder: `0x${string}`;
  signer: `0x${string}`;
  sign: (message: string) => Promise<`0x${string}`>;
}): Promise<DerivedSecret | SecretRefusal> {
  const plan = secretPlanFor(args.kind);
  if (plan.signer === "separate" && same(args.signer, args.bidder)) {
    return { refused: "safeSigned", say: SECRET_REFUSALS.safeSigned };
  }
  if (plan.signer === "bidder" && !same(args.signer, args.bidder)) {
    return { refused: "otherSigned", say: SECRET_REFUSALS.otherSigned };
  }
  // The message names the bidder (the Safe, for a Safe), never the signer.
  const message = saltMessage({
    registry: args.registry,
    chainId: args.chainId,
    rfqId: args.rfqId,
    bidder: args.bidder,
  });
  const signature = await args.sign(message);
  // derivedBy is recorded as a fact, so it must be the key that actually signed.
  let recovered: string;
  try {
    recovered = await recoverMessageAddress({ message, signature });
  } catch {
    return { refused: "forged", say: SECRET_REFUSALS.forged };
  }
  if (!same(recovered, args.signer)) {
    return { refused: "forged", say: SECRET_REFUSALS.forged };
  }
  return {
    salt: saltFromSignature(signature),
    derivedBy: args.signer,
    saltSource: "signature",
  };
}

/** A random secret: nothing can re-derive it, and the record says so. */
export function randomSecret(): { salt: `0x${string}`; derivedBy: null; saltSource: "random" } {
  return { salt: randomSalt(), derivedBy: null, saltSource: "random" };
}

/** The bidder's own record and file. The commitment is computed here, preimage unchanged. */
export function buildSavedBid(args: {
  registry: `0x${string}`;
  chainId: number;
  rfqId: number;
  bidder: `0x${string}`;
  price: bigint;
  deliverySeconds: number;
  proposalHash: `0x${string}`;
  secret: {
    salt: `0x${string}`;
    derivedBy: `0x${string}` | null;
    saltSource: SavedBid["saltSource"];
  };
  now?: number;
}): SavedBid {
  return {
    chainId: args.chainId,
    rfqId: args.rfqId,
    bidder: args.bidder,
    price: args.price.toString(),
    deliverySeconds: args.deliverySeconds,
    proposalHash: args.proposalHash,
    salt: args.secret.salt,
    derivedBy: args.secret.derivedBy,
    saltSource: args.secret.saltSource,
    commitHash: computeCommitment({
      registry: args.registry,
      chainId: args.chainId,
      rfqId: args.rfqId,
      bidder: args.bidder,
      price: args.price,
      deliverySeconds: args.deliverySeconds,
      proposalHash: args.proposalHash,
      salt: args.secret.salt,
    }),
    savedAt: args.now ?? Date.now(),
  };
}

/**
 * What may leave the browser about a saved bid: an allowlist, so a field added to `SavedBid` later
 * is not sent by default. The salt and price stay hidden until reveal, and `derivedBy` never goes
 * at all: which PERSON inside a supplier signed is not a fact the tender needs.
 */
export function bidForServer(bid: SavedBid) {
  return {
    chainId: bid.chainId,
    rfqId: bid.rfqId,
    bidder: bid.bidder,
    commitHash: bid.commitHash,
  };
}
