import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a half-configured deployment serves.
 *
 * THE BUG THIS PINS. `proxy.ts` decides whether Clerk can run by reading a key, and it read the
 * PUBLISHABLE key alone — the one the browser needs. `clerkMiddleware` runs on the server and
 * throws "Missing secretKey" just as readily, so a deployment holding one key and not the other
 * walked straight past the guard and answered HTTP 500 on every path in the matcher, including the
 * public pages the guard exists to keep serving. sealedrfq.com did exactly this between the
 * publishable key being set in Vercel and the secret key following it.
 *
 * WHY IT IS WORTH A TEST RATHER THAN A FIX ALONE. Setting a deployment up one variable at a time
 * means every deployment passes THROUGH the half-configured state. A guard that only handles
 * "no keys at all" is therefore a guard that is wrong during the exact window somebody is watching
 * the site come up.
 *
 * These import the module fresh per case, because `keyed` is computed once at module scope — which
 * is correct for a middleware that must not re-read the environment per request, and the reason
 * `vi.resetModules()` has to be here.
 */

const KEYS = [
  "CLERK_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  vi.resetModules();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

/**
 * A publishable key Clerk will actually parse: it decodes the instance domain, so a string of
 * filler is rejected before the branch under test is reached. Nothing here contacts Clerk.
 */
const PUBLISHABLE = "pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk";

/** The degraded branch answers this; the keyed branch never reaches it. */
const DEGRADED = "Accounts are not configured on this deployment.";

/**
 * Drive the real module against a path that is NOT public, which is the branch that separates the
 * two states: degraded answers 503 in plain text, keyed hands off to `clerkMiddleware`.
 */
async function responseForProtectedPath(): Promise<Response> {
  const { NextRequest } = await import("next/server");
  const proxy = (await import("../proxy")).default;
  const req = new NextRequest("https://example.test/app/acme/requests");
  // The event is only forwarded to Clerk, which the degraded branch never calls.
  return (await proxy(req, {} as never)) as unknown as Response;
}

describe("the Clerk configuration guard", () => {
  it("degrades when neither key is set", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await responseForProtectedPath();
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(DEGRADED);
  });

  it("degrades when the publishable key is set but the secret key is not", async () => {
    // THE REGRESSION. Before the fix this returned the keyed branch, and `clerkMiddleware` threw
    // `Missing secretKey` — a 500 on the landing page rather than a served page.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = PUBLISHABLE;
    const res = await responseForProtectedPath();
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(DEGRADED);
  });

  it("degrades when the secret key is set but the publishable key is not", async () => {
    // The mirror case: the browser bundle has no key to initialise with, so accounts cannot work
    // even though the server could authenticate. Degrading beats a half-signed-in session.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.CLERK_SECRET_KEY = "sk_test_aaaaaaaaaaaaaaaaaaaa";
    const res = await responseForProtectedPath();
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(DEGRADED);
  });

  it("names the key that is missing, not the one already set", async () => {
    // "No Clerk keys" sent the last person to re-check the key they had just added. The warning
    // has to name the one still absent.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = PUBLISHABLE;
    await responseForProtectedPath();
    const said = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain("CLERK_SECRET_KEY");
    expect(said).not.toContain("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY");
  });

  it("hands off to Clerk once both keys are present", async () => {
    // The positive case, so the guard cannot be "fixed" by degrading always — which would pass
    // every case above while taking accounts offline entirely.
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = PUBLISHABLE;
    process.env.CLERK_SECRET_KEY = "sk_test_aaaaaaaaaaaaaaaaaaaa";
    const res = await responseForProtectedPath();
    // Whatever Clerk decides, it is NOT this module's plain-text refusal.
    expect(await res.text()).not.toBe(DEGRADED);
  });
});
