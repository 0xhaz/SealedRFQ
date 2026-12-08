import { auth } from "@clerk/nextjs/server";
import { type NextRequest, NextResponse } from "next/server";

/**
 * `/sign-in`, which every other surface already assumed existed.
 *
 * WHAT WAS WRONG. `proxy.ts` lists `/sign-in(.*)` as a public route and `/qualify` links to it with
 * "Sign in to continue →", but nothing in `app/` ever served that path: it was HTTP 404, in every
 * environment, including production. The link sits on the signed-out branch of a public page a
 * supplier reaches from a tender notice, so the one reader most in need of an account is the one
 * who met a dead end.
 *
 * THIS IS A REDIRECT, NOT A SIGN-IN PAGE, and that is the established choice here rather than a new
 * one. `app/app/page.tsx`, `lib/v2/tenant.ts` and `tender/[request]/actions.ts` all reach sign-in
 * through `redirectToSignIn()` for a reason those files state: the helper "knows the instance's
 * sign-in URL and the pending-task page, which a hard-coded path would not" — this deployment uses
 * Clerk's hosted pages, and a user with no organisation has to arrive at the organisation task
 * rather than a dead end. Rendering `<SignIn />` here would hard-code a second, divergent answer to
 * a question those three files already answer. So the path now exists and forwards, and the links
 * pointing at it need no change.
 *
 * WHERE IT SENDS THEM BACK TO. `?return=` when given, else the `Referer`, so an existing link needs
 * no query string to behave well — both are accepted only when they are same-origin paths on this
 * deployment. That check is the point rather than a formality: `returnBackUrl` becomes a redirect
 * after authentication, so taking it unvalidated would make this an open redirect that borrows the
 * credibility of a sign-in flow, which is the shape a phishing link wants most.
 */
export const dynamic = "force-dynamic";

/**
 * A same-origin path and nothing else — no scheme, no host, no protocol-relative `//evil.test`,
 * which `new URL()` resolves to another ORIGIN while still looking relative to a reader.
 */
function sameOriginPath(candidate: string | null, base: URL): string | null {
  if (!candidate) return null;
  let url: URL;
  try {
    url = new URL(candidate, base);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  return `${url.pathname}${url.search}`;
}

export async function GET(req: NextRequest) {
  const here = new URL(req.url);
  const back =
    sameOriginPath(here.searchParams.get("return"), here) ??
    sameOriginPath(req.headers.get("referer"), here) ??
    "/";

  /*
   * WRAPPED, for the reason `tender/[request]/actions.ts` states about its own `auth()` call: on a
   * build with no Clerk keys `proxy.ts` serves public routes without ever running
   * `clerkMiddleware`, and `auth()` raises when it cannot tell that it ran. Unwrapped, this route
   * would answer 500 on exactly the deployment whose promise is that public pages still work.
   */
  try {
    const session = await auth();
    return session.redirectToSignIn({ returnBackUrl: new URL(back, here).toString() });
  } catch (e) {
    console.error("sign-in: no Clerk session context, so sign-in cannot be reached", e);
    return new NextResponse("Accounts are not configured on this deployment.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
