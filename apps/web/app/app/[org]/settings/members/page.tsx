import { arcAddressUrl } from "@/lib/v2/auditEvidence";
import { namesFor } from "@/lib/v2/memberNames";
import { requireOrgAdmin } from "@/lib/v2/tenant";
import { OrganizationProfile } from "@clerk/nextjs";
import { listSigners } from "@sealedrfq/db/signers";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId, orgSegment } = await requireOrgAdmin(org);
  const signers = (await listSigners(userId, orgId)).filter((s) => !s.revoked_at && !s.link_revoked_at);
  const names = await namesFor(signers.map((s) => s.nominated_by_clerk_id));

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Members &amp; roles</h2>
        <p className="desk-head-sub">
          Invitations, role changes and removals are Clerk&rsquo;s, below, and take effect from Clerk&rsquo;s
          own records. This page keeps no copy of the member list and no role of its own.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <OrganizationProfile
            routing="hash"
            appearance={{ elements: { rootBox: { width: "100%" }, cardBox: { width: "100%", maxWidth: "100%" } } }}
          />
        </div>
        <div className="right">
          <div className="panel">
            <div className="head">Who may sign for this organisation</div>
            {signers.length === 0 ? (
              <div className="note">No signer is nominated, so no wallet is recorded as authorised to sign.</div>
            ) : (
              signers.map((s) => (
                <div className="kv" key={s.id}>
                  <span>
                    <a className="mono-sm" href={arcAddressUrl(s.address)} target="_blank" rel="noreferrer">
                      {s.address.slice(0, 8)}…{s.address.slice(-6)}
                    </a>{" "}
                    {s.approval_scope === "award" ? "awards" : "payments"}
                  </span>
                  <b className="mono-sm">
                    {s.min_amount} to {s.max_amount} {s.currency}
                    <span className="hint"> by {names.get(s.nominated_by_clerk_id ?? "") ?? "unknown"}</span>
                  </b>
                </div>
              ))
            )}
            <div className="note">
              Being a member decides what a person may see; being a signer decides what may be signed. They
              are separate. Removing a member in Clerk does not revoke their wallet&rsquo;s nomination: the
              record stays, and this application stops counting it once its membership copy catches up,
              which can lag. Revoke it on{" "}
              <Link href={`/app/${encodeURIComponent(orgSegment)}/settings/wallets`}>Wallets &amp; signers</Link>.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
