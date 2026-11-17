import { createHmac } from "node:crypto";

const MIN_SECRET_BYTES = 32;

/**
 * Decoded the same way as the agent's QUALIFICATION_NULLIFIER_SECRET
 * (apps/agent/src/modules/qualifier/qualifier.service.ts): hex when it looks like hex, so
 * `openssl rand -hex 32` gives 32 bytes rather than 64. Two secrets decoding by different rules
 * would silently give one operator a different key strength in each place.
 */
function bindingSecret(): Buffer {
  const s = process.env.QUALIFICATION_BINDING_SECRET;
  if (!s) throw new Error("QUALIFICATION_BINDING_SECRET is not set");
  const key = /^(0x)?[0-9a-fA-F]{64,}$/.test(s)
    ? Buffer.from(s.replace(/^0x/, ""), "hex")
    : Buffer.from(s, "utf8");
  // The floor is on the decoded bytes, not on the characters of the variable.
  if (key.length < MIN_SECRET_BYTES) {
    throw new Error(`QUALIFICATION_BINDING_SECRET must decode to at least ${MIN_SECRET_BYTES} bytes`);
  }
  return key;
}

/**
 * A one-way digest of a credential DID, for the per-tender credential binding. The DID itself is
 * never stored; this is what is stored in its place. HMAC-SHA256 over "binding:v1" and the DID,
 * 64 lowercase hex characters. The secret is read at call time, so a missing one fails the request
 * that needs it, not the import.
 */
export function credentialDigest(did: string): string {
  return createHmac("sha256", bindingSecret()).update("binding:v1").update(did).digest("hex");
}
