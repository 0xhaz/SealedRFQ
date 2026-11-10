"use server";

import { sessionTenant } from "@/lib/v2/tenant";
import { invite } from "@sealedrfq/db/requests";
import { supplierDirectory } from "@sealedrfq/db/workspace";
import { revalidatePath } from "next/cache";

export type InviteResult = { ok: true } | { ok: false; error: string };

/**
 * Record an invitation from the directory.
 *
 * This writes the application's `request_invitations` row and nothing on chain. The registry on
 * Arc is what refuses an uninvited bidder, and it does not read this table, so the message says
 * what was recorded and not that the supplier can now bid.
 *
 * The invitee must be one the directory itself would have listed to this caller. `invite` accepts
 * any organization id, and a uuid typed into a hand-made request would otherwise invite an
 * organization that never agreed to be findable.
 */
export async function inviteFromDirectoryAction(form: FormData): Promise<InviteResult> {
  try {
    const tenant = await sessionTenant();
    if (!tenant) return { ok: false, error: "you are not signed in to an organization" };
    const requestId = String(form.get("requestId") ?? "");
    const inviteeId = String(form.get("inviteeId") ?? "");
    if (!requestId) return { ok: false, error: "choose a request" };
    const listed = await supplierDirectory(tenant.userId, tenant.orgId);
    if (!listed.some((s) => s.id === inviteeId)) {
      return { ok: false, error: "that organisation is not in the directory" };
    }
    await invite(tenant.userId, tenant.orgId, requestId, inviteeId);
    revalidatePath(`/app/${tenant.orgSegment}/requests/${requestId}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "something went wrong" };
  }
}
