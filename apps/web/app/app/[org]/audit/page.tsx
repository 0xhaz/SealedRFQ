import { auditTenders } from "@/lib/v2/auditRecords";
import { requireOrg } from "@/lib/v2/tenant";
import Link from "next/link";
import { DeploymentEvidence, PublicCheckForm, TwoViews } from "./_parts";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId, orgSegment } = await requireOrg(org);
  const tenders = await auditTenders(userId, orgId);

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Audit</h2>
        <p className="desk-head-sub">
          Your organisation's own tenders and the evidence held for each. Row-level security decides
          what appears: only requests your active organisation owns.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              Tenders
              <span className="hint">
                {tenders.length === 0 ? "none yet" : `${tenders.length} owned`}
              </span>
            </div>
            {tenders.length === 0 ? (
              <div className="note" style={{ margin: "0 20px 18px" }}>
                Your organisation has no requests, so there is nothing to audit. Evidence is gathered
                per request once one exists.
              </div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>Tender</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th>Documents</th>
                    <th>On-chain</th>
                  </tr>
                </thead>
                <tbody>
                  {tenders.map((t) => (
                    <tr className="row" key={t.id}>
                      <td data-label="Tender">
                        <Link className="linklike" href={`/app/${orgSegment}/audit/${t.id}`}>
                          {t.title}
                        </Link>
                      </td>
                      <td className="mono-sm" data-label="Type">
                        {t.type}
                      </td>
                      <td className="hint" data-label="Status">
                        {t.status}
                      </td>
                      <td data-label="Documents">{t.document_count}</td>
                      <td className="hint" data-label="On-chain">
                        no RFQ linked
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="note" style={{ margin: "0 20px 18px" }}>
              "No RFQ linked" is a statement about this workspace, not about the chain: it records no
              link between a request and an on-chain RFQ number, so nothing here can say whether one
              exists.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              Check a decision publicly<span className="hint">no account needed</span>
            </div>
            <div style={{ padding: "0 20px 18px" }}>
              <PublicCheckForm org={orgSegment} />
            </div>
          </div>

          <DeploymentEvidence />
        </div>
        <div className="right">
          <TwoViews here="org" />
        </div>
      </div>
    </>
  );
}
