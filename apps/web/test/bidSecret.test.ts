import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCommitment, loadBid, saltFromSignature, saltMessage } from "../lib/bidStore";
import {
  bidForServer,
  buildSavedBid,
  deriveSecret,
  randomSecret,
  secretPlanFor,
} from "../lib/v2/bidSecret";

const REGISTRY = "0x00000000000000000000000000000000000000c1" as const;
const CHAIN = 5042002;
const RFQ = 7;
const person = privateKeyToAccount(generatePrivateKey());
const colleague = privateKeyToAccount(generatePrivateKey());
const SAFE = "0x5afe00000000000000000000000000000000a1a1" as const;

const base = { registry: REGISTRY, chainId: CHAIN, rfqId: RFQ };
const isRefusal = (r: object): r is { refused: string; say: string } => "refused" in r;

describe("bid secret", () => {
  it("derives from the bidding wallet for an EOA", async () => {
    const r = await deriveSecret({
      ...base,
      kind: "eoa",
      bidder: person.address,
      signer: person.address,
      sign: (message) => person.signMessage({ message }),
    });
    expect(isRefusal(r)).toBe(false);
    if (isRefusal(r)) return;
    expect(r.derivedBy).toBe(person.address);
    const msg = saltMessage({ ...base, bidder: person.address });
    expect(r.salt).toBe(saltFromSignature(await person.signMessage({ message: msg })));
    expect(secretPlanFor("eoa").signer).toBe("bidder");
  });

  it("refuses an EOA secret signed by some other address", async () => {
    const r = await deriveSecret({
      ...base,
      kind: "eoa",
      bidder: person.address,
      signer: colleague.address,
      sign: (message) => colleague.signMessage({ message }),
    });
    expect(r).toEqual({
      refused: "otherSigned",
      say: "An ordinary bidding wallet derives its own secret, so the signature must come from the bidding wallet and not from another address.",
    });
  });

  it("derives from a separate signer for a Safe, because a Safe signature is not deterministic", async () => {
    expect(secretPlanFor("contract").signer).toBe("separate");
    const args = {
      ...base,
      kind: "contract" as const,
      bidder: SAFE,
      signer: person.address,
      sign: (message: string) => person.signMessage({ message }),
    };
    const a = await deriveSecret(args);
    const b = await deriveSecret(args);
    expect(isRefusal(a) || isRefusal(b)).toBe(false);
    if (isRefusal(a) || isRefusal(b)) return;
    // Regenerable: same ordinary wallet, same message, same salt.
    expect(a.salt).toBe(b.salt);
    // The message that was signed names the Safe, not the person.
    const signed: string[] = [];
    await deriveSecret({
      ...args,
      sign: (message) => {
        signed.push(message);
        return person.signMessage({ message });
      },
    });
    expect(signed[0]).toContain(`bidder: ${SAFE}`);
    expect(signed[0]).not.toContain(person.address);
  });

  it("refuses to derive a Safe's secret with the Safe itself", async () => {
    const r = await deriveSecret({
      ...base,
      kind: "contract",
      bidder: SAFE,
      signer: SAFE,
      sign: async () => "0x1234",
    });
    expect(r).toEqual({
      refused: "safeSigned",
      say: "The company Safe cannot derive the secret, because a Safe's signature is assembled from its owners' signatures and is not the same twice. Sign with an ordinary wallet you control instead.",
    });
  });

  it("refuses a signature that does not come from the named signer", async () => {
    const r = await deriveSecret({
      ...base,
      kind: "contract",
      bidder: SAFE,
      signer: person.address,
      sign: (message) => colleague.signMessage({ message }),
    });
    expect(r).toEqual({
      refused: "forged",
      say: "That signature does not come from the address named as the signer.",
    });
  });

  it("records which address derived the secret, so the reveal surface can name it", async () => {
    const secret = await deriveSecret({
      ...base,
      kind: "contract",
      bidder: SAFE,
      signer: person.address,
      sign: (message) => person.signMessage({ message }),
    });
    if (isRefusal(secret)) throw new Error("unexpected refusal");
    const bid = buildSavedBid({
      ...base,
      bidder: SAFE,
      price: 2_500_000n,
      deliverySeconds: 604800,
      proposalHash: `0x${"11".repeat(32)}`,
      secret,
    });
    expect(bid.bidder).toBe(SAFE);
    expect(bid.derivedBy).toBe(person.address);
    expect(bid.saltSource).toBe("signature");
    expect(JSON.parse(JSON.stringify(bid)).derivedBy).toBe(person.address);
  });

  it("records a random secret as random, so nothing later offers to re-derive it", () => {
    const s = randomSecret();
    expect(s.saltSource).toBe("random");
    expect(s.derivedBy).toBeNull();
    expect(s.salt).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("keeps the deriving address out of anything sent to the server", async () => {
    const secret = await deriveSecret({
      ...base,
      kind: "contract",
      bidder: SAFE,
      signer: person.address,
      sign: (message) => person.signMessage({ message }),
    });
    if (isRefusal(secret)) throw new Error("unexpected refusal");
    const bid = buildSavedBid({
      ...base,
      bidder: SAFE,
      price: 2_500_000n,
      deliverySeconds: 604800,
      proposalHash: `0x${"11".repeat(32)}`,
      secret,
    });
    const sent = JSON.stringify(bidForServer(bid)).toLowerCase();
    expect(sent).not.toContain(person.address.toLowerCase());
    expect(sent).not.toContain("derivedby");
    expect(sent).not.toContain(secret.salt.slice(2));
  });

  it("still produces the same commitment the contract computes", () => {
    const args = {
      ...base,
      bidder: "0x00000000000000000000000000000000000000a1" as const,
      price: 2_500_000n,
      deliverySeconds: 604800,
      proposalHash: `0x${"11".repeat(32)}` as const,
      salt: `0x${"22".repeat(32)}` as const,
    };
    // keccak256(abi.encode(registry, chainId, rfqId, bidder, price, deliverySeconds,
    // proposalHash, salt)) as computed by `cast` for RFQRegistry.computeCommitment.
    const literal = "0x773ad57ad8a7a55254c9622f8aabe6a2d26b8a1ffbad012339ff48dfa8951b06";
    expect(computeCommitment(args)).toBe(literal);
    const bid = buildSavedBid({
      ...base,
      bidder: args.bidder,
      price: args.price,
      deliverySeconds: args.deliverySeconds,
      proposalHash: args.proposalHash,
      secret: { salt: args.salt, derivedBy: null, saltSource: "random" },
    });
    expect(bid.commitHash).toBe(literal);
  });
});

describe("loadBid on a record saved before derivedBy existed", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("loads with derivedBy null and saltSource random, so only the file is offered", () => {
    const old = {
      chainId: CHAIN,
      rfqId: RFQ,
      bidder: SAFE,
      price: "2500000",
      deliverySeconds: 604800,
      proposalHash: `0x${"11".repeat(32)}`,
      salt: `0x${"22".repeat(32)}`,
      commitHash: `0x${"33".repeat(32)}`,
      savedAt: 1,
    };
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(old) });
    const bid = loadBid(CHAIN, RFQ, SAFE);
    expect(bid?.derivedBy).toBeNull();
    expect(bid?.saltSource).toBe("random");
    expect(bid?.salt).toBe(old.salt);
  });
});

describe("saltMessage scoping", () => {
  const args = { ...base, bidder: SAFE };
  const sign = (m: string) => person.signMessage({ message: m });
  const OTHER = "0x00000000000000000000000000000000000000d2" as const;
  it.each([
    ["chainId", { chainId: CHAIN + 1 }],
    ["registry", { registry: OTHER }],
    ["rfqId", { rfqId: RFQ + 1 }],
    ["bidder", { bidder: OTHER }],
  ])("a different %s gives a different message and salt", async (_n, change) => {
    const a = saltMessage(args);
    const b = saltMessage({ ...args, ...change });
    expect(b).not.toBe(a);
    expect(saltFromSignature(await sign(b))).not.toBe(saltFromSignature(await sign(a)));
  });
  it("is independent of address casing", () => {
    const upper = (x: string) => `0x${x.slice(2).toUpperCase()}` as `0x${string}`;
    expect(saltMessage({ ...args, bidder: upper(SAFE), registry: upper(REGISTRY) })).toBe(
      saltMessage(args),
    );
    expect(saltMessage(args)).toContain("version: sealedrfq.salt.v2");
  });
  it("refuses a value that could smuggle a newline or a malformed id", () => {
    expect(() => saltMessage({ ...args, bidder: "0x\nrfq: 9" as `0x${string}` })).toThrow(
      "saltMessage: bidder is not a 20-byte hex address",
    );
    expect(() => saltMessage({ ...args, registry: "0x12" as `0x${string}` })).toThrow(
      "saltMessage: registry is not a 20-byte hex address",
    );
    expect(() => saltMessage({ ...args, rfqId: -1 })).toThrow(
      "saltMessage: rfqId is not a non-negative integer",
    );
    expect(() => saltMessage({ ...args, chainId: 1.5 })).toThrow(
      "saltMessage: chainId is not a non-negative integer",
    );
  });
});
