import { auditTenders } from "@/lib/v2/auditRecords";
import { byRequest, chainLabel } from "@/lib/v2/publishLinks";
import { requireOrg } from "@/lib/v2/tenant";
import { chainTenders } from "@sealedrfq/db/chainTenders";
import Link from "next/link";
import { DeploymentEvidence, PublicCheckForm, TwoViews } from "./_parts";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId, orgSegment } = await requireOrg(org);
  const [tenders, links] = await Promise.all([
    auditTenders(userId, orgId),
    chainTenders(userId, orgId),
  ]);
  // Grouped rather than joined in SQL: the link table and the request table are read through
  // separate accessors, each under the policy that owns it.
  const linksFor = byRequest(links);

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
                  {tenders.map((t) => {
                    const mine = linksFor.get(t.id) ?? [];
                    return (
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
                      <td data-label="On-chain">
                        {mine.length === 0 ? (
                          <span className="hint">no RFQ linked</span>
                        ) : (
                          <span className="mono-sm">
                            {mine.map((l) => `RFQ ${l.rfqId.toString()}`).join(", ")}
                            <br />
                            <span className="hint">{chainLabel(mine[0])}</span>
                          </span>
                        )}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <div className="note" style={{ margin: "0 20px 18px" }}>
              An RFQ number here was recorded when the tender was published, from the number in that
              transaction's own receipt, and it carries the network it was recorded on. "No RFQ
              linked" stays a statement about this workspace rather than about the chain: it means no
              link was recorded for that request, which is also what a tender published outside this
              application looks like from here.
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
