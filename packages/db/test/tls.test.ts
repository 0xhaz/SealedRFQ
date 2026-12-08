import { describe, expect, it } from "vitest";
import { tlsFor } from "../src/index.js";

/**
 * Whether this connection is encrypted, and whether anyone checked who is on the other end.
 *
 * WHAT THIS GUARDS. A connection pooler will accept an UNENCRYPTED connection — Supabase's
 * Supavisor does, which is not a guess: connecting to it with no TLS configured at all succeeded
 * and ran queries. So "forgot to configure TLS" does not announce itself anywhere. Nothing errors,
 * nothing logs, and this connection carries sealed bids before their opening time and the
 * decrypted contents of private tender documents across the public internet in the clear. The
 * sealing is the product; losing it to an unset environment variable is the worst available bug.
 *
 * WHY NOT `sslmode=no-verify`, the usual advice for this provider: it makes the certificate error
 * disappear while accepting ANY certificate, so the connection is encrypted and unauthenticated —
 * whatever terminates the TCP session reads everything. Encryption without authentication is not
 * the property this data needs.
 */

const CA = "-----BEGIN CERTIFICATE-----\nnot a real one\n-----END CERTIFICATE-----";
const REMOTE = "postgres://u:p@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres";

describe("choosing TLS for the application's connection", () => {
  it("leaves a loopback connection alone", () => {
    // The local container and CI speak no TLS at all. `undefined` rather than a falsy `ssl` key is
    // the point: only an absent key leaves the connection string's own sslmode in charge.
    expect(tlsFor("postgres://sealedrfq_app:localdev@localhost:5433/sealedrfq", undefined)).toBe(
      undefined,
    );
    expect(tlsFor("postgres://u:p@127.0.0.1:5432/db", undefined)).toBe(undefined);
  });

  it("verifies against a pinned CA when one is supplied", () => {
    expect(tlsFor(REMOTE, CA)).toEqual({ ca: CA, rejectUnauthorized: true });
  });

  it("still verifies a remote host when no CA is supplied", () => {
    // THE REGRESSION THIS EXISTS FOR. Returning undefined here would connect in plaintext to a
    // pooler that accepts it, silently. A verifying config instead fails with a certificate error
    // the operator can act on.
    expect(tlsFor(REMOTE, undefined)).toEqual({ rejectUnauthorized: true });
  });

  it("never returns a configuration that skips verification", () => {
    // `rejectUnauthorized: false` must not be reachable by any input, because every route to it is
    // a route to an authenticated-looking connection that authenticates nothing.
    for (const url of [REMOTE, "postgres://u:p@localhost:5432/db", "not a url"]) {
      for (const ca of [CA, undefined]) {
        const chosen = tlsFor(url, ca);
        if (chosen && typeof chosen === "object") {
          expect(chosen).not.toHaveProperty("rejectUnauthorized", false);
        }
      }
    }
  });

  it("pins the CA even when the url cannot be parsed", () => {
    // `pg` gives a better message for a malformed url than this would, so parsing failure is not
    // this function's error to raise — but it must not become a reason to drop the CA.
    expect(tlsFor("not a url", CA)).toEqual({ ca: CA, rejectUnauthorized: true });
  });

  it("treats a loopback host with a CA as a pinned connection", () => {
    // Someone testing the production certificate through a local tunnel means it.
    expect(tlsFor("postgres://u:p@localhost:6543/postgres", CA)).toEqual({
      ca: CA,
      rejectUnauthorized: true,
    });
  });
});
