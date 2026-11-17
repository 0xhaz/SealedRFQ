import { createHmac } from "node:crypto";

const MIN_SECRET_BYTES = 32;

// Part of a stored data format: digests already in qualification_subjects were made with this tag.
// The preimage is tag then DID with no length prefix, which is unambiguous only while there is one
// fixed tag and one variable field. If a second tag is ever added under this key, the tags must be
// equal-length or length-prefixed.
const TAG = "binding:v1";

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
  // The floor is on the decoded bytes, not on the characters of the variable. What is checked is
  // LENGTH, not entropy: "x".repeat(32) passes, and keeping the value random is the operator's
  // job. A hex-looking value shorter than 64 characters is read as utf-8, so its entropy is a
  // quarter of its byte count (32 hex characters is 32 bytes but only 128 bits).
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
  return createHmac("sha256", bindingSecret()).update(TAG).update(did).digest("hex");
}

/**
 * Whether `credentialDigest` can work at all, answerable without a DID.
 *
 * WHY A SEPARATE FUNCTION AND NOT JUST THE THROW. `credentialDigest` is called at one place — the
 * Concordium verify route — and at that point `verifyQualificationPresentation` has already
 * consumed the challenge. A secret that is missing or under 32 bytes therefore burned every
 * presentation anybody made, answered each with a sentence about this tender's seat, and reported
 * nothing anywhere that said the deployment was misconfigured. The route checks this BEFORE the
 * challenge is looked at, so a misconfiguration costs a supplier nothing and is named as ours.
 *
 * It deliberately does not say which of the two faults it found, and does not return the secret or
 * its length: the operator needs to look at the environment either way, and a route must not be
 * able to answer a caller with a fact about a key. The log line at the call site is where the
 * distinction belongs, and `bindingSecret`'s own two messages carry it.
 */
export function bindingSecretUsable(): boolean {
  try {
    bindingSecret();
    return true;
  } catch {
    return false;
  }
}
