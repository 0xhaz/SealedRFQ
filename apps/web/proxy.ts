import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { type NextFetchEvent, type NextRequest, NextResponse } from "next/server";

/*
 * Next.js 16 renamed `middleware.ts` to `proxy.ts`; Clerk's handler is unchanged.
 *
 * The agent card is public by design and must stay untouched: its SHA-256 is anchored on
 * Concordium, so any redirect or rewritten body would make the on-chain claim false. The webhook
 * is public because Clerk calls it unauthenticated and proves itself by signature.
 *
 * The verification surfaces are public because that is the project's central claim: anyone can
 * re-check a decision against the chain. `/audit` re-hashes a published memo, `/qualify` states the
 * qualification policy and its limits, and `/api/concordium` reads a badge off a public chain, and
 * `docs/verifying-a-decision.md` sends anonymous readers straight to `/audit/{id}`. Requiring an
 * account to check a decision would be the end of the claim, not a tightening of it.
 *
 * `/qualify` AND `/api/concordium` STAY LISTED ALTHOUGH PROVING NOW NEEDS A SESSION, which is the
 * same arrangement as the download route below and for the same reason. A qualification is recorded
 * against the *organisation*, so the organisation must come from the verified session — otherwise a
 * competitor could claim another company's one seat on a tender against an address they control.
 * But `auth.protect()` here would redirect a stranger who followed a public notice to a sign-in
 * page, dropping the page that carries the policy's disclosures; and it would answer an API call
 * with a redirect to HTML. So the matcher leaves both reachable and each surface refuses in its own
 * words: the page shows the next step in place of the button, the routes refuse with a reason
 * naming sign-in or registration. The page is public to *read*; the act is what is gated, and the
 * gate lives where it can explain itself.
 *
 * The tender's *notice* is public, and after migration 0031 that is all of `/tender` that is: the
 * supplier participation design decides "A public notice, a gated pack", so the request's own facts,
 * its published version history and its addenda are served with no account, while the documents and
 * the clarification register require a registered company. What the notice reaches is served by the
 * three sessionless accessors in `@sealedrfq/db/publicPack`, whose transactions run with no session
 * at all, so what they return is only what 0026's two surviving public policies admit — a published
 * tender that is not invite-only. The entries make the path *reachable*; they decide nothing about
 * what is served there.
 *
 * AND THE DOWNLOAD ROUTE UNDER IT STAYS PUBLIC ALTHOUGH IT NOW SERVES NOBODY WITHOUT A SESSION,
 * which looks backwards and is the point. `auth.protect()` would redirect a reader with no account
 * to a sign-in page, which assumes they have one and drops the tender they were looking at; the
 * route instead answers `303` to that tender's own notice, which is the page that can tell them that
 * the pack needs a registered company and how to register. A refusal that explains itself has to be
 * written by the surface that knows what was asked for, so the matcher leaves it reachable and the
 * route decides. A 404 there would also be a lie — the tender exists and its notice answers 200.
 *
 * TWO ENTRIES AND NOT `/tender(.*)`, which is a departure from the `/audit(.*)` house style above
 * and is deliberate. These patterns are prefixes, not segments: `/audit(.*)` publishes `/auditfoo`
 * as well as `/audit/1`, and `/tender(.*)` would publish `/tenderfoo`. Nothing of either name exists
 * today, so neither is a live defect — but the pack surface is the one that will grow siblings
 * (`/tenders`, a `/tender-admin`), and a sibling that is public because of a prefix nobody re-read
 * is the shape of accident this file exists to prevent. `"/tender"` plus `"/tender/(.*)"` publishes
 * the segment and its children and nothing whose name merely starts with it.
 *
 * Neither entry can match a path under `/app` — Clerk's matcher anchors at the start — and
 * `test/nav.test.ts` asserts that, plus the prefix neighbourhood, against this very list rather than
 * against a copy of it.
 *
 * Added only now, and that is worth knowing rather than tidying away. The task that built the
 * buyer's half of the pack deliberately left these out: `/tender` served nothing then, and a public
 * matcher in front of a route that does not exist is a standing invitation for whatever lands there
 * next to be public by accident instead of by decision.
 *
 * `/robots.txt` is public because a `robots.txt` behind a sign-in redirect is not a `robots.txt`.
 * It was needed *because* of the entries above: `app/robots.ts` disallows `/tender/`, which was the
 * only one of the three crawl controls that prevented a fetch rather than an indexing — and a fetch
 * of a pack download url wrote a permanent, unremovable row into the buyer's addendum notification
 * scope. 0031 removed the download links from the public notice, so there is no longer a url there
 * for a crawler to follow and no row it can forge; the `Disallow` and this entry both outlive their
 * reason, and whether an openly advertised tender should be discoverable at all is the product
 * decision 0026 deferred by name. Neither is removed here. The `config.matcher` at the bottom of
 * this file skips paths by file extension and `.txt` is not among them, so while `app/robots.ts`
 * exists this entry is what keeps Clerk from protecting it.
 */
const isPublicRoute = createRouteMatcher([
  "/",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/evidence(.*)",
  "/docs(.*)",
  "/audit(.*)",
  "/tender",
  "/tender/(.*)",
  "/robots.txt",
  "/qualify",
  "/api/concordium(.*)",
  "/.well-known/agent-card.json",
  "/api/clerk/webhook",
  // Must be public: a pending session (organization not yet chosen) is sent by the server to the
  // hosted /tasks page, never to `taskUrls`, so protecting this route would make it unreachable.
  "/app/choose-organization",
]);

const guarded = clerkMiddleware(async (auth, req) => {
  if (!isPublicRoute(req)) await auth.protect();
});

/*
 * A clone with no Clerk keys still serves everything that does not need an account.
 *
 * `clerkMiddleware` throws at request time without its keys, and because the matcher below covers
 * nearly every path that used to mean HTTP 500 on the landing page and on `/evidence` — the two
 * pages a stranger is sent to first. Degrading instead of throwing keeps `pnpm local` honest for
 * someone who has not signed up to Clerk.
 *
 * IT TAKES BOTH KEYS, AND THE HALF-CONFIGURED CASE IS WHY. This read the publishable key alone,
 * which is the key the BROWSER needs; `clerkMiddleware` runs on the server and throws
 * "Missing secretKey" just as readily. A deployment holding one and not the other therefore
 * sailed past this guard and answered 500 on every page in the matcher, including the public ones
 * this exists to keep serving. That is not hypothetical: it is what sealedrfq.com did for the
 * window between the publishable key being set in Vercel and the secret key following it, and the
 * landing page was the casualty. Half-configured is the NORMAL state of a deployment being set up
 * one variable at a time, so it is the state the guard most has to survive.
 *
 * It degrades one way only. Public routes serve; everything else answers 503, because a protected
 * route that cannot authenticate anyone must refuse rather than admit. The alternative — skipping
 * the gate when a key is missing — would turn a missing environment variable in production into
 * an open tenant boundary.
 */
const publishableKey =
  process.env.CLERK_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
const keyed = Boolean(publishableKey && process.env.CLERK_SECRET_KEY);
let warned = false;

export default function proxy(req: NextRequest, event: NextFetchEvent) {
  if (keyed) return guarded(req, event);
  if (!warned) {
    warned = true;
    // Name the key that is actually missing. "No Clerk keys" sent the last person to check the
    // one they had already set.
    const missing = [
      publishableKey ? "" : "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
      process.env.CLERK_SECRET_KEY ? "" : "CLERK_SECRET_KEY",
    ].filter(Boolean);
    console.warn(
      `Clerk is not fully configured (missing: ${missing.join(", ")}): serving public pages ` +
        "only, and everything under /app answers 503. Set these in apps/web/.env.local, or in " +
        "the deployment's environment, to enable accounts.",
    );
  }
  if (isPublicRoute(req)) return NextResponse.next();
  return new NextResponse("Accounts are not configured on this deployment.", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export const config = {
  matcher: [
    // Skip Next internals and static files, unless they appear in the search params.
    "/((?!_next|\\.well-known|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
