import { ChainTenderLinks } from "@/components/workspace/ChainTenderLinks";
import { auditTender } from "@/lib/v2/auditRecords";
import { requireOrg } from "@/lib/v2/tenant";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DeploymentEvidence, PublicCheckForm, TwoViews } from "../_parts";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ org: string; request: string }> }) {
  const { org, request } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);
  const [rec, chainLinks] = await Promise.all([
    auditTender(userId, orgId, request),
    chainTendersForRequest(userId, orgId, request),
  ]);
  // A request another organisation owns is invisible to RLS and lands here too, so this cannot be
  // used to tell "not yours" from "does not exist".
  if (!rec) notFound();
  const { tender, parent, derived, documents } = rec;
  const base = `/app/${orgSegment}/audit`;

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">{tender.title}</h2>
        <p className="desk-head-sub">
          {tender.type} · {tender.status} · created {new Date(tender.created_at).toISOString().slice(0, 10)}
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              Request and lineage<span className="hint">from this workspace</span>
            </div>
            <div className="kv">
              <span>Request id</span>
              <b className="mono" style={{ fontSize: 10 }}>
                {tender.id}
              </b>
            </div>
            <div className="kv">
              <span>Responses held</span>
              <b>{tender.response_count}</b>
            </div>
            <div className="kv">
              <span>Converted from</span>
              <b>
                {parent ? (
                  <Link className="linklike" href={`${base}/${parent.id}`}>
                    {parent.type}: {parent.title}
                  </Link>
                ) : (
                  "nothing: an original request"
                )}
              </b>
            </div>
            {derived.map((d) => (
              <div className="kv" key={d.id}>
                <span>Converted into</span>
                <b>
                  <Link className="linklike" href={`${base}/${d.id}`}>
                    {d.type}: {d.title}
                  </Link>
                </b>
              </div>
            ))}
            <div className="note">
              The workspace keeps no edit history, so there are no earlier versions of this request to
              show. What it does record is lineage: an RFI converted into an RFQ is a new request that
              names its parent.
            </div>
          </div>

          <div className="panel">
            <div className="head">
              Documents<span className="hint">{documents.length} held</span>
            </div>
            {documents.length === 0 ? (
              <div className="note" style={{ margin: "0 20px 18px" }}>
                No documents are attached to this request.
              </div>
            ) : (
              <>
                {documents.map((d) => (
                  <div className="kv" key={d.id}>
                    <span>{d.filename || "unnamed file"}</span>
                    <b className="mono" style={{ fontSize: 10 }}>
                      sha256 {d.sha256.slice(0, 16)}…
                    </b>
                  </div>
                ))}
                <div className="note">
                  These are the digests the workspace stored at upload. Nothing here has been
                  compared with a copy on chain.
                </div>
              </>
            )}
          </div>

          <ChainTenderLinks
            links={chainLinks}
            emptyNote="No on-chain tender is recorded for this request. This page cannot name the decision that belongs to it and will not guess one — a link is written when the request is published from here, and a tender published by any other route leaves none. If you know the RFQ number, the public check below re-hashes the published memo against its anchor."
          />

          <div className="panel">
            <div className="head">
              Decision anchor
              <span className="hint">
                {chainLinks.length > 0 ? "check this tender" : "nothing to check"}
              </span>
            </div>
            {chainLinks.length > 0 ? (
              <div className="note">
                <b>
                  This request is RFQ{" "}
                  {chainLinks.map((l) => l.rfqId.toString()).join(" and RFQ ")}.
                </b>{" "}
                The public check re-hashes the published decision memo for an RFQ number against its
                anchor on Arc, and needs no account. It is a different claim from the link above: the
                link says which tender this request became, and the check says whether the memo
                published for that tender is the one that was anchored. Neither is asserted by the
                other.
              </div>
            ) : (
              <div className="note">
                There is no RFQ number to check here. The form takes one anyway, so a number you hold
                from elsewhere can still be checked.
              </div>
            )}
            <div style={{ padding: "0 20px 18px" }}>
              <PublicCheckForm org={orgSegment} />
            </div>
          </div>

          <DeploymentEvidence />
          <nav className="page-nav">
            <Link className="btn-nav" href={base}>
              All tenders
            </Link>
          </nav>
        </div>
        <div className="right">
          <TwoViews here="tender" />
        </div>
      </div>
    </>
  );
}
