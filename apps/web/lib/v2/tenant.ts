import { upsertOrganization, upsertUser } from "@sealedrfq/db/identity";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { cache } from "react";

/** `orgSegment` is a Clerk slug *or* a Clerk organization id; `segment` below says why. */
export type Tenant = { userId: string; orgId: string; orgSegment: string; role: string };

/**
 * The segment that names this organization in a URL.
 *
 * Clerk slugs are optional: an organization made through the Backend API or CLI can be active with
 * no slug at all. Falling back to the id keeps such a session usable instead of dead-ending, and
 * stays collision-free because an id cannot equal another organization's slug.
 *
 * Called a segment rather than a slug because it is sometimes not one. Anything building an
 * `/app/…` link has to apply this same rule: `components/workspace/OrgSwitcher.tsx` was
 * written against Clerk's `:slug` placeholder and dead-ended on `/app//inbox` for a
 * slugless organization.
 */
const segment = (orgSlug: string | null | undefined, orgId: string) => orgSlug || orgId;

async function resolve(
  s: { userId: string; orgId: string; orgRole?: string | null },
  segmentValue: string,
): Promise<Tenant> {
  // Upserted rather than looked up, so a first sign-in does not race the webhook. No name is passed:
  // auth() does not carry one, and the webhook supplies it.
  const [userId, orgId] = await Promise.all([upsertUser(s.userId), upsertOrganization(s.orgId)]);
  return { userId, orgId, orgSegment: segmentValue, role: (s.orgRole ?? "").replace(/^org:/, "") };
}

/**
 * The single place a Clerk session becomes a Postgres tenant.
 *
 * Access rests on two independent facts: Clerk says this session is acting for an organization,
 * and Postgres holds a membership row for that user in that organization. `app.active_org()` is
 * the intersection. That only holds if the organization comes from the verified session here, and
 * never from the membership projection: reading it back out of the projection would make both
 * gates the same gate, and a resurrected membership row would then grant access on its own.
 *
 * Returns null instead of redirecting, for server actions, where a redirect would be swallowed
 * into an error result. Memoised per request so five actions in one render pay for one lookup.
 */
export const sessionTenant = cache(async (): Promise<Tenant | null> => {
  const s = await auth();
  if (!s.userId || !s.orgId) return null;
  return resolve({ ...s, userId: s.userId, orgId: s.orgId }, segment(s.orgSlug, s.orgId));
});

/**
 * The same tenant, for a surface that is PUBLIC and gates an act rather than a page.
 *
 * Two differences from `sessionTenant`, and each exists for a surface that must still answer when
 * there is nobody there.
 *
 * IT SAYS WHICH KIND OF NOTHING. `sessionTenant` returns null for two unrelated facts — no session
 * at all, and a session with no active organization — and the next step differs: sign in, or
 * register a company. Telling somebody who is already signed in to sign in is a dead end, so
 * `signedIn` is reported alongside. `auth()` is consulted for that one bit only, and only when the
 * tenant did not resolve; which organization is active still comes from `sessionTenant` and
 * nowhere else.
 *
 * IT NEVER THROWS, for the reason the pack download route's `resolveSession` does not: `proxy.ts`'s
 * keyless branch serves every public route without running `clerkMiddleware`, on the promise that
 * "a clone with no Clerk keys still serves everything that does not need an account", and Clerk's
 * `auth()` raises when it cannot tell that `clerkMiddleware` ran. Unwrapped, that promise becomes a
 * 500 on exactly the pages it is most about.
 *
 * AND IT SAYS SO, rather than calling that caller signed out. The read also upserts the user and
 * the organization, so a Postgres outage lands in the same `catch` as a missing middleware — and
 * "sign in" is then the wrong diagnosis twice over: the person is signed in and can do nothing
 * about it, and whoever is on call sees a surface reporting an authentication problem it does not
 * have. `readable: false` is a third state for that, and it still grants nothing: there is no
 * tenant, so every caller refuses, which is the same failing closed as before.
 */
export type SessionRead = {
  tenant: Tenant | null;
  /** Whether Clerk says somebody is here. False whenever the read failed, since nothing is known. */
  signedIn: boolean;
  /** False only when the read itself failed. A refusal, not an answer about the caller. */
  readable: boolean;
};

export async function optionalTenant(): Promise<SessionRead> {
  try {
    const tenant = await sessionTenant();
    if (tenant) return { tenant, signedIn: true, readable: true };
    return { tenant: null, signedIn: Boolean((await auth()).userId), readable: true };
  } catch (e) {
    console.error("the session could not be read; refusing without blaming the caller", e);
    return { tenant: null, signedIn: false, readable: false };
  }
}

/**
 * Resolve the tenant for the URL's organization, or redirect.
 *
 * A segment that differs from the session's is sent to the session's own inbox without being looked
 * up, so a real foreign organization and one that never existed are indistinguishable. Doing the
 * lookup would turn the redirect into an oracle for other tenants' slugs.
 */
export const requireOrg = cache(async (slug: string): Promise<Tenant> => {
  const s = await auth();
  // Clerk treats a session that still owes the organization task as signed out, so with this
  // instance's configuration that is where a user without an organization arrives: here, not at
  // the branch below. redirectToSignIn knows the instance's sign-in URL and the pending-task page,
  // which a hard-coded path would not.
  if (!s.userId) return s.redirectToSignIn();
  // Defence in depth: this configuration enforces the task, so a signed-in session without an
  // organization should not reach here, but an instance that stops enforcing it would.
  if (!s.orgId) redirect("/app/choose-organization");
  const seg = segment(s.orgSlug, s.orgId);
  if (seg !== slug) redirect(`/app/${seg}/inbox`);
  return resolve({ ...s, userId: s.userId, orgId: s.orgId }, seg);
});

/**
 * The tenant, but only for an administrator of it.
 *
 * Hiding a link is not access control. The sidebar omits the settings entries for a member, and a
 * member who types the URL would still arrive — which is the mistake ADR-006 and ADR-022 both name
 * about this codebase's own ancestors: an app-level list is necessary for a tidy interface and
 * never sufficient for refusing anybody. The refusal has to live on the page.
 *
 * Redirects to the organization's inbox rather than erroring, because a member reaching an
 * administrator's page is ordinarily a stale link or a shared URL, not an attack, and an inbox is a
 * more useful answer than a wall. It discloses nothing either way: the page is never rendered and
 * nothing about it is read.
 */
export const requireOrgAdmin = cache(async (slug: string): Promise<Tenant> => {
  const tenant = await requireOrg(slug);
  const { has } = await auth();
  // The real Clerk role string. An invented slug makes has() return false forever, which fails
  // closed but renders the page for nobody and looks like a bug rather than a policy.
  if (!has({ role: "org:admin" })) redirect(`/app/${tenant.orgSegment}/inbox`);
  return tenant;
});
