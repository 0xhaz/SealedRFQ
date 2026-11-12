import { StandingBadge } from "@/components/workspace/Standing";
import { requireOrg } from "@/lib/v2/tenant";
import { UNREPRESENTED_TIERS } from "@/lib/v2/trustTiers";
import { invitableRequests, supplierDirectory } from "@sealedrfq/db/workspace";
import { InviteControl } from "./InviteControl";

export const dynamic = "force-dynamic";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ org: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { org } = await params;
  const sp = await searchParams;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId } = await requireOrg(org);
  const filter = { text: one(sp.q), capability: one(sp.capability), region: one(sp.region) };
  const [suppliers, requests] = await Promise.all([
    supplierDirectory(userId, orgId, filter),
    invitableRequests(userId, orgId),
  ]);

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Directory</h2>
        <p className="desk-head-sub">
          Suppliers that chose to be listed. A supplier appears here with only what it agreed to
          publish, and an address only if it chose to share one. Its requests, responses and
          documents stay as private as before.
        </p>
        <p className="desk-head-sub">
          The standing shown on each row is what that organisation&rsquo;s record says, and the
          record can represent two of the RFC&rsquo;s four tiers. Read the panel at the side before
          relying on it to decide who may bid.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <form className="panel" method="get">
            <div className="head">Search</div>
            <div className="form" style={{ padding: "0 20px 18px" }}>
              <div className="field">
                <label htmlFor="q">Name</label>
                <input id="q" name="q" defaultValue={filter.text} maxLength={80} />
              </div>
              <div className="field">
                <label htmlFor="capability">Capability tag</label>
                <input id="capability" name="capability" defaultValue={filter.capability} placeholder="cold-chain" maxLength={48} />
              </div>
              <div className="field">
                <label htmlFor="region">Service region</label>
                <input id="region" name="region" defaultValue={filter.region} placeholder="MY or US-CA" maxLength={6} />
              </div>
              <div className="button-row">
                <button type="submit" className="btn sm">
                  Search
                </button>
              </div>
            </div>
          </form>

          <div className="panel">
            <div className="head">
              Suppliers <span className="hint">{suppliers.length} listed</span>
            </div>
            {suppliers.length === 0 ? (
              <div className="note">No listed supplier matches.</div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>Supplier</th>
                    <th>Standing</th>
                    <th>Offers</th>
                    <th>Contact</th>
                    <th>Invite</th>
                  </tr>
                </thead>
                <tbody>
                  {suppliers.map((s) => (
                    <tr className="row" key={s.id}>
                      <td data-label="Supplier">
                        <b>{s.name}</b> <span className="mono-sm">{s.country}</span>
                        {s.summary && <div className="note">{s.summary}</div>}
                        {s.website && (
                          <div className="mono-sm">
                            <a href={s.website} target="_blank" rel="noopener noreferrer">
                              {s.website}
                            </a>
                          </div>
                        )}
                      </td>
                      <td data-label="Standing">
                        <StandingBadge status={s.verification_status} />
                      </td>
                      <td className="mono-sm" data-label="Offers">
                        {s.capabilities.length > 0 ? s.capabilities.join(", ") : "no tags"}
                        <br />
                        {s.regions.length > 0 ? s.regions.join(", ") : "no regions"}
                      </td>
                      <td className="mono-sm" data-label="Contact">
                        {s.contact_email ?? "not shared"}
                      </td>
                      <td data-label="Invite">
                        <InviteControl inviteeId={s.id} requests={requests} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">What the standing means</div>
            <div className="note">
              <b>Self-declared</b>: the organisation described itself; nobody checked.
            </div>
            <div className="note">
              <b>Company verified (as recorded)</b>: the record says an issuer verified the company.
              It holds no issuer, date or evidence, nothing in this application sets it, and nothing
              expires it. Treat it as a claim to follow up, not as proof.
            </div>
            {UNREPRESENTED_TIERS.map((t) => (
              <div className="note warn" key={t.tier}>
                <b>{t.tier}: not shown, and not available.</b> {t.needs}
              </div>
            ))}
          </div>
          <div className="panel">
            <div className="head">About inviting</div>
            <div className="note">
              An invitation here is a record in this application. The tender&rsquo;s invitation gate
              is enforced by the registry contract on Arc, which refuses an uninvited supplier even
              one holding valid qualification, and it does not read this list.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
