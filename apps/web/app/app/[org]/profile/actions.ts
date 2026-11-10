"use server";

import { profileEditFromForm } from "@/lib/v2/profileForm";
import { sessionTenant } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { ProfileError, setListing, updateCompanyProfile } from "@sealedrfq/db/workspace";
import { revalidatePath } from "next/cache";

export type ProfileResult = { ok: true } | { ok: false; error: string };

/**
 * Add or remove a capability tag or a service region.
 *
 * Needs an administrator, checked here against the Clerk session and again inside `setListing`
 * against the membership row, because the tables' own policies admit any member of the
 * organization.
 */
export async function listingAction(form: FormData): Promise<ProfileResult> {
  try {
    const tenant = await sessionTenant();
    if (!tenant) return { ok: false, error: "you are not signed in to an organization" };
    const { has } = await auth();
    if (!has({ role: "org:admin" })) {
      return { ok: false, error: "only an organisation administrator can change this" };
    }
    const kind = form.get("kind") === "region" ? "region" : "capability";
    await setListing(tenant.userId, tenant.orgId, kind, String(form.get("value") ?? ""), form.get("op") !== "remove");
    revalidatePath(`/app/${tenant.orgSegment}/profile`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof ProfileError ? e.message : "something went wrong" };
  }
}

/**
 * Save the editable half of the company profile.
 *
 * Administrator twice over, like `listingAction`: once against the Clerk session here, and again
 * inside `updateCompanyProfile` against the membership row that `app.is_org_admin()` reads. The two
 * can disagree while a webhook is in flight, and the database is the one that decides.
 *
 * `verification_status` is not a field here and must never become one. It is withheld from the
 * UPDATE grant precisely so that no action in this application can award an organisation the badge
 * the directory shows to buyers.
 */
export async function profileAction(form: FormData): Promise<ProfileResult> {
  try {
    const tenant = await sessionTenant();
    if (!tenant) return { ok: false, error: "you are not signed in to an organization" };
    const { has } = await auth();
    if (!has({ role: "org:admin" })) {
      return { ok: false, error: "only an organisation administrator can change this" };
    }
    await updateCompanyProfile(tenant.userId, tenant.orgId, profileEditFromForm(form));
    revalidatePath(`/app/${tenant.orgSegment}/profile`);
    // The directory reads these columns, so a listing change must not serve a stale page.
    revalidatePath(`/app/${tenant.orgSegment}/directory`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof ProfileError ? e.message : "something went wrong" };
  }
}
