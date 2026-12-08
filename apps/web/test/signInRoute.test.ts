import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/sign-in`: that it exists at all, and that it cannot be aimed somewhere else.
 *
 * WHY IT EXISTS. `proxy.ts` lists `/sign-in(.*)` as public and `app/qualify/page.tsx` links to it,
 * but no file served that path — it was a 404 in production, on the signed-out branch of a public
 * page a supplier reaches from a tender notice.
 *
 * WHAT THESE MOSTLY GUARD. `returnBackUrl` becomes a redirect performed AFTER authentication, so an
 * unvalidated one turns a sign-in link into an open redirect wearing this deployment's name — the
 * single most useful shape a phishing link can have. The cases below are the inputs that defeat a
 * naive check: an absolute URL elsewhere, a protocol-relative `//host` that `new URL()` resolves to
 * another origin while reading as a path, and a backslash variant browsers have historically
 * normalised to `//`.
 */

const redirectToSignIn = vi.fn((opts?: { returnBackUrl?: string }) => ({
  // Stands in for Clerk's redirect response; the test only cares where it was pointed.
  returned: opts?.returnBackUrl,
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ redirectToSignIn }),
}));

beforeEach(() => {
  redirectToSignIn.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function get(url: string, headers: Record<string, string> = {}) {
  const { NextRequest } = await import("next/server");
  const { GET } = await import("../app/sign-in/route");
  return GET(new NextRequest(url, { headers }));
}

/** What `returnBackUrl` was set to on the one call. */
function sentBackTo(): string | undefined {
  expect(redirectToSignIn).toHaveBeenCalledTimes(1);
  return redirectToSignIn.mock.calls[0]?.[0]?.returnBackUrl;
}

describe("the /sign-in route", () => {
  it("forwards to Clerk rather than rendering a page of its own", async () => {
    // The whole point: three other files reach sign-in through `redirectToSignIn` because it knows
    // this instance's hosted sign-in url and its pending-organisation task. A `<SignIn />` page
    // here would be a second, divergent answer.
    await get("https://sealedrfq.com/sign-in");
    expect(redirectToSignIn).toHaveBeenCalledTimes(1);
  });

  it("returns the reader to an explicit same-origin path", async () => {
    await get("https://sealedrfq.com/sign-in?return=/qualify%3Ftender%3D7");
    expect(sentBackTo()).toBe("https://sealedrfq.com/qualify?tender=7");
  });

  it("falls back to the referring page, so an existing bare link still behaves", async () => {
    // `app/qualify/page.tsx` links to `/sign-in` with no query string, and should not have to.
    await get("https://sealedrfq.com/sign-in", {
      referer: "https://sealedrfq.com/qualify?tender=7",
    });
    expect(sentBackTo()).toBe("https://sealedrfq.com/qualify?tender=7");
  });

  it("prefers an explicit return over the referrer", async () => {
    await get("https://sealedrfq.com/sign-in?return=/evidence", {
      referer: "https://sealedrfq.com/qualify",
    });
    expect(sentBackTo()).toBe("https://sealedrfq.com/evidence");
  });

  it("refuses an absolute URL on another origin", async () => {
    await get("https://sealedrfq.com/sign-in?return=https://evil.test/harvest");
    expect(sentBackTo()).toBe("https://sealedrfq.com/");
  });

  it("refuses a protocol-relative host that reads as a path", async () => {
    // `new URL("//evil.test", base)` is https://evil.test — relative-looking, another origin.
    await get("https://sealedrfq.com/sign-in?return=//evil.test/harvest");
    expect(sentBackTo()).toBe("https://sealedrfq.com/");
  });

  it("refuses a backslash variant of the same trick", async () => {
    await get("https://sealedrfq.com/sign-in?return=/\\evil.test/harvest");
    const back = sentBackTo();
    expect(back?.startsWith("https://sealedrfq.com/")).toBe(true);
    expect(back).not.toContain("evil.test");
  });

  it("ignores a referrer from another origin", async () => {
    // A link from anywhere on the web carries its own Referer; it must not steer the return.
    await get("https://sealedrfq.com/sign-in", { referer: "https://evil.test/post" });
    expect(sentBackTo()).toBe("https://sealedrfq.com/");
  });

  it("degrades to 503 rather than 500 when Clerk cannot be reached", async () => {
    // `proxy.ts`'s keyless branch serves public routes without running `clerkMiddleware`, and
    // `auth()` raises there. A 500 on this path would break the promise that a keyless build still
    // serves its public pages.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
    vi.doMock("@clerk/nextjs/server", () => ({
      auth: async () => {
        throw new Error("clerkMiddleware() was not run");
      },
    }));
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../app/sign-in/route");
    const res = await GET(new NextRequest("https://sealedrfq.com/sign-in"));
    expect(res.status).toBe(503);
    vi.doUnmock("@clerk/nextjs/server");
  });
});
