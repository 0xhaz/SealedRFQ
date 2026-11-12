import { StandingBadge } from "@/components/workspace/Standing";
import { requireOrg } from "@/lib/v2/tenant";
import { standing } from "@/lib/v2/trustTiers";
import { companyProfile } from "@sealedrfq/db/workspace";
import { ListingEditor, ProfileEditor } from "./ProfileControls";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId, role } = await requireOrg(org);
  const p = await companyProfile(userId, orgId);
  // Decides which controls are drawn. The refusal that counts is in the action and in setListing.
  const isAdmin = role === "admin";

  if (!p) {
    return (
      <section className="desk-head">
        <h2 className="section-title">Company profile</h2>
        <p className="desk-head-sub">This organisation has no profile record yet.</p>
      </section>
    );
  }
  const s = standing(p.verification_status);

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Company profile</h2>
        <p className="desk-head-sub">
          What other organisations can learn about {p.name}, and what they cannot. Separate from
          your personal account, which lives under the account menu.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              Published in the directory{" "}
              <span className="hint">{p.discoverable ? "listed" : "not listed"}</span>
            </div>
            {!p.discoverable && (
              <div className="note warn">
                This organisation is not listed, so none of the fields below are shown to anyone
                outside it.
              </div>
            )}
            <div className="kv">
              <span>Name</span>
              <b>{p.name}</b>
            </div>
            <div className="kv">
              <span>Country</span>
              <b>{p.country}</b>
            </div>
            <div className="kv">
              <span>Role</span>
              <b>
                {[p.can_buy && "buys", p.can_supply && "supplies"].filter(Boolean).join(" and ") || "neither"}
              </b>
            </div>
            <div className="kv">
              <span>Summary</span>
              <b>{p.summary ?? "none"}</b>
            </div>
            <div className="kv">
              <span>Website</span>
              <b className="mono-sm">{p.website ?? "none"}</b>
            </div>
            <div className="kv">
              <span>Contact address</span>
              <b className="mono-sm">{p.contact_email ?? "none set"}</b>
            </div>
            <div className="note">
              {p.contact_visibility === "public"
                ? "The address is shown to other organisations while you are listed."
                : "The address is visible only inside this organisation. Other organisations see 'not shared'."}
            </div>
            <div className="note">
              The organisation's name comes from your identity provider and is changed there, not
              here. Verification status is set by an issuer and cannot be changed from inside this
              application at all — that is deliberate, because the directory shows it to buyers
              deciding who may bid.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              Edit the profile <span className="hint">administrators</span>
            </div>
            {isAdmin ? (
              <ProfileEditor profile={p} />
            ) : (
              <div className="note">
                An organisation administrator can change these details.
              </div>
            )}
          </div>

          <div className="panel">
            <div className="head">
              Capability tags <span className="hint">searchable</span>
            </div>
            <div className="note">{p.capabilities.length > 0 ? p.capabilities.join(", ") : "none"}</div>
            {isAdmin ? (
              <ListingEditor kind="capability" values={p.capabilities} />
            ) : (
              <div className="note">An organisation administrator can change these.</div>
            )}
          </div>

          <div className="panel">
            <div className="head">
              Service regions <span className="hint">searchable</span>
            </div>
            <div className="note">{p.regions.length > 0 ? p.regions.join(", ") : "none"}</div>
            {isAdmin ? (
              <ListingEditor kind="region" values={p.regions} />
            ) : (
              <div className="note">An organisation administrator can change these.</div>
            )}
          </div>
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">Verification</div>
            <div className="note">
              <StandingBadge status={p.verification_status} /> {s.says}
            </div>
            <div className="note warn">{s.doesNotSay}</div>
            <div className="note">
              Not recorded for this organisation: <b>identity verified</b> (a verified person
              acting for it) and <b>criterion qualified</b> (qualified against a stated criterion).
              The data has nowhere to hold either, so neither is claimed.
            </div>
          </div>
          <div className="panel">
            <div className="head">Private legal details</div>
            <div className="note">
              Legal name, jurisdiction and company number are held for verification and are not
              readable by this application, by design. Their intended audience is set to{" "}
              <b>{p.legal_profile_visibility.replace("_", " ")}</b>, but no reader exists yet to
              act on that, so no organisation, including this one, is shown them.
            </div>
          </div>
          <div className="panel">
            <div className="head">Not recorded</div>
            <div className="note">
              Credential status, certification evidence and authorised contacts have no record in
              the schema, so none are shown.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
