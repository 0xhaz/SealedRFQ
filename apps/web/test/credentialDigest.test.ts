import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialDigest } from "../lib/v2/credentialDigest";

const DID = "did:ccd:testnet:cred:" + "ab12".repeat(23); // about 110 characters, the real shape
const HEX_SECRET = "0123456789abcdef".repeat(4); // 64 hex chars: 32 bytes when decoded as hex
const hmac = (key: Buffer, did: string) =>
  createHmac("sha256", key).update("binding:v1").update(did).digest("hex");

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.QUALIFICATION_BINDING_SECRET;
  process.env.QUALIFICATION_BINDING_SECRET = HEX_SECRET;
});
afterEach(() => {
  if (saved === undefined) delete process.env.QUALIFICATION_BINDING_SECRET;
  else process.env.QUALIFICATION_BINDING_SECRET = saved;
});

describe("credentialDigest", () => {
  // One-wayness rests on HMAC-SHA256 under a secret key, not on any test here. These tests pin the
  // shape the column CHECK needs and that the output really depends on the DID; they cannot prove
  // the DID is unrecoverable, and do not pretend to.
  it("is exactly 64 lowercase hex characters", () => {
    expect(credentialDigest(DID)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable for the same DID", () => {
    expect(credentialDigest(DID)).toBe(credentialDigest(DID));
  });

  it("changing one character of the DID gives an unrelated digest", () => {
    const a = credentialDigest(DID);
    const b = credentialDigest(DID.slice(0, -1) + (DID.endsWith("b") ? "c" : "b"));
    expect(b).not.toBe(a);
    let same = 0;
    for (let i = 0; i < 64; i++) if (a[i] === b[i]) same++;
    expect(same).toBeLessThan(20); // unrelated hex agrees in ~4 of 64 places; a prefix-keeping bug agrees in most
  });

  // A fixed vector, written out as a literal and compared against nothing derived. This digest is
  // a stored data format: rows in qualification_subjects were made this way, and changing the tag,
  // the preimage order or the hash orphans them, silently disabling the one-seat-per-credential
  // rule. So this test is deliberately immune to being "updated to match". If it goes red, the fix
  // is to revert the change, not to paste a new value. The secret and DID are obviously fake.
  it("matches the known-answer vector", () => {
    process.env.QUALIFICATION_BINDING_SECRET = "fake-test-secret-do-not-use-0123456789";
    expect(credentialDigest("did:ccd:testnet:cred:fake0000")).toBe(
      "526a612f02383e6bb8c405f6a966c56e64624a4de6cb47a389b0f65461d7dd9b",
    );
  });

  it("depends on the secret", () => {
    const a = credentialDigest(DID);
    process.env.QUALIFICATION_BINDING_SECRET = "f".repeat(64);
    expect(credentialDigest(DID)).not.toBe(a);
  });

  it("reads a 64-hex secret as 32 bytes, not as 64 utf-8 bytes", () => {
    expect(credentialDigest(DID)).toBe(hmac(Buffer.from(HEX_SECRET, "hex"), DID));
    expect(credentialDigest(DID)).not.toBe(hmac(Buffer.from(HEX_SECRET, "utf8"), DID));
  });

  it("accepts a 0x prefix on a hex secret", () => {
    process.env.QUALIFICATION_BINDING_SECRET = "0x" + HEX_SECRET;
    expect(credentialDigest(DID)).toBe(hmac(Buffer.from(HEX_SECRET, "hex"), DID));
  });

  it("reads a non-hex secret as utf-8", () => {
    const s = "a passphrase that is certainly long enough!";
    process.env.QUALIFICATION_BINDING_SECRET = s;
    expect(credentialDigest(DID)).toBe(hmac(Buffer.from(s, "utf8"), DID));
  });

  it("throws when the secret is unset or empty", () => {
    delete process.env.QUALIFICATION_BINDING_SECRET;
    expect(() => credentialDigest(DID)).toThrow(/not set/);
    process.env.QUALIFICATION_BINDING_SECRET = "";
    expect(() => credentialDigest(DID)).toThrow(/not set/);
  });

  it("throws under 32 decoded bytes, and accepts exactly 32", () => {
    process.env.QUALIFICATION_BINDING_SECRET = "x".repeat(31);
    expect(() => credentialDigest(DID)).toThrow(/32 bytes/);
    process.env.QUALIFICATION_BINDING_SECRET = "x".repeat(32);
    expect(() => credentialDigest(DID)).not.toThrow();
  });

  it("measures the floor in bytes, not characters", () => {
    process.env.QUALIFICATION_BINDING_SECRET = "é".repeat(16); // 16 characters, 32 utf-8 bytes
    expect(() => credentialDigest(DID)).not.toThrow();
    process.env.QUALIFICATION_BINDING_SECRET = "é".repeat(15); // 30 bytes
    expect(() => credentialDigest(DID)).toThrow(/32 bytes/);
  });
});
