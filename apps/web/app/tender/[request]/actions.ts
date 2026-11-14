"use server";

import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { registerInterest } from "@sealedrfq/db/participation";
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

/**
 * The one action a stranger can take on a public notice: put their company on this tender.
 *
 * WHY THIS FILE EXISTS AT ALL, because its absence was the branch's Critical finding.
 * `registerInterest` and migration 0029 landed with no caller anywhere in `apps/web`, while this
 * notice told a visitor in bold to "sign in to the application and register this tender from
 * there". There is no "from there": a supplier who signs in cannot even see the tender, because
 * `visibleRequests` reads `requests` under `requests_owner_or_invited` and that term is false for
 * them until the row this action writes exists. So the page instructed an action the product could
 * not perform, about the plan's own subject, on a world-readable page.
 *
 * ONE ACTION AND NOT TWO, which is the shape the no-session case forces. A visitor with no session
 * cannot register and must not be told to go and find a control that is not in their workspace
 * either, so the same button serves both states: with no session it sends them to sign in and
 * names this notice as the place to come back to, and with a session it registers. Which of the two
 * happened is a fact the server knows and the caller does not have to guess at.
 *
 * THE SESSION IS THE SERVER'S OWN BELIEF AND NEVER THE FORM'S, as in
 * `app/app/[org]/requests/actions.ts`: the user and the organisation come from `sessionTenant`, and
 * the only thing this action takes from the caller is *which tender*. An `orgId` accepted here
 * would let anybody who can POST to a public page register any organisation as a participant on any
 * open tender — rows nothing in this product can delete through a surface, on the list a buyer reads
 * to decide who an addendum must reach.
 *
 * WHAT IS NOT CHECKED HERE, deliberately. There is no `invite_only` test, no publication test and no
 * participation test: `invitations_supplier_registers` (0029, narrowed by 0030) holds all four terms,
 * and `packages/db/test/participation.test.ts` proves them by mutation — a copy of any of them here
 * would make those proofs pass with the policy gone. The buyer's own case is the one exception and it
 * is pre-checked inside `registerInterest`, because that is the single state that must not receive
 * the shared refusal. See that module's docstring, which sets the whole arrangement out.
 */

/**
 * `registered: false` is a success and says nothing changed.
 *
 * It is the already-a-participant answer, and `registerInterest`'s `ON CONFLICT DO NOTHING` is what
 * makes it one statement rather than a read and a write: a supplier double-clicking on a slow
 * connection must not be shown an error about a tender it is in fact registered on.
 */
export type RegisterResult =
  | { ok: true; registered: boolean }
  | { ok: false; error: string }
  | { ok: false; signIn: true };

export async function registerInterestAction(requestId: string): Promise<RegisterResult> {
  /*
   * WRAPPED, BECAUSE THIS IS A SURFACE OUTSIDE `/app` THAT CALLS AN AUTHENTICATION PROVIDER — the
   * same hazard the download route's `resolveSession` carries and for the same reason. `proxy.ts`'s
   * keyless branch serves every public route with `NextResponse.next()` and never runs
   * `clerkMiddleware`, on the promise that "a clone with no Clerk keys still serves everything that
   * does not need an account". Clerk's `auth()` raises when it cannot tell that `clerkMiddleware`
   * ran, so an unwrapped call would make this button a 500 on such a clone instead of a sign-in
   * prompt. Degrading to the no-session branch grants nothing: that branch writes no row.
   */
  let tenant: Awaited<ReturnType<typeof sessionTenant>>;
  try {
    tenant = await sessionTenant();
  } catch (e) {
    console.error("register interest: no session could be resolved", e);
    tenant = null;
  }

  if (tenant === null) {
    /*
     * SENT TO SIGN IN AND RETURNED HERE, through Clerk's own helper rather than a hard-coded path:
     * `redirectToSignIn` knows this instance's sign-in url and its pending-task page, which is how
     * a user with no organisation reaches the organisation task rather than a dead end —
     * `lib/v2/tenant.ts` makes the same choice for the same reason. `returnBackUrl` is this notice,
     * because the notice is what they were reading and the page that will then show them the
     * button; `encodeURIComponent` on the segment because the id is whatever was in the url and
     * this value becomes part of a url again.
     *
     * The `signIn` result below is the fallback and not the ordinary path. `redirectToSignIn` throws
     * Next's redirect, so nothing after it runs when Clerk is configured — and `unstable_rethrow`
     * is what keeps this `catch` from swallowing that throw, which would leave the visitor on the
     * page with the button having silently done nothing. When `auth()` itself cannot be reached
     * there is no redirect to rethrow and no sign-in url to name, so the honest answer is a sentence
     * rather than a navigation to a page this build may not have.
     */
    try {
      const { redirectToSignIn } = await auth();
      redirectToSignIn({ returnBackUrl: `/tender/${encodeURIComponent(requestId)}` });
    } catch (e) {
      unstable_rethrow(e);
      console.error("register interest: no sign-in redirect could be issued", e);
    }
    return { ok: false, signIn: true };
  }

  try {
    const { registered } = await registerInterest(tenant.userId, tenant.orgId, requestId);
    /*
     * The notice is `force-dynamic`, so this is not about a data cache: it is what makes the action's
     * response carry a re-rendered page, so the panel that offered the button comes back saying the
     * company is a participant. Without it the button would succeed and the page would keep offering
     * it, which is the state a supplier reads as "that did not work".
     */
    revalidatePath(`/tender/${requestId}`);
    return { ok: true, registered };
  } catch (e) {
    /*
     * `ParticipationError`'s sentences are written for a supplier and safe to show — that is the
     * whole reason the module maps three SQLSTATEs onto one of them. Anything else is not: an
     * unmapped driver error names a constraint or a policy to somebody who cannot act on either.
     */
    unstable_rethrow(e);
    return { ok: false, error: e instanceof Error ? e.message : "that could not be registered" };
  }
}
