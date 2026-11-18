import { ChainTenderLinks } from "@/components/workspace/ChainTenderLinks";
import { RequestActions } from "@/components/workspace/RequestActions";
import { publishable } from "@/lib/v2/publishParams";
import { requireOrg } from "@/lib/v2/tenant";
import { auth } from "@clerk/nextjs/server";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { directory, getRequest, myOrganizations, responsesFor } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function RequestPage({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  // Invisible and absent are the same answer here, deliberately. A request you were not invited to
  // should not be distinguishable from one that does not exist, or the id becomes an oracle.
  const request = await getRequest(userId, orgId, id);
  if (!request) notFound();

  const [orgs, responses, suppliers, chainLinks] = await Promise.all([
    myOrganizations(userId),
    responsesFor(userId, orgId, id),
    // Organisations that chose to be listed. Not every organisation: being findable is opt-in.
    directory(userId, { supplying: true }),
    // Visible to the owner and to an invited supplier: the policy decides, not this page. An
    // invited supplier needs to reach the escrow and the gate for the tender it was invited to.
    chainTendersForRequest(userId, orgId, id),
  ]);
  // Against the organization acted as, not every organization the user belongs to: acting as A on
  // a request owned by their other organization B must not show B's buyer controls.
  const isOwner = request.org_id === orgId;
  const mySupplierOrgs = orgs.filter((o) => o.id === orgId && o.can_supply && !isOwner);
  // Only to decide whether to offer the link. The publish page runs `requireOrgAdmin` itself and
  // the server action checks again, so a member who types the URL is refused there, not here.
  const { has } = await auth();
  const isOrgAdmin = has({ role: "org:admin" });
  const canPublish = isOwner && isOrgAdmin;
  const cannotPublishBecause = publishable({
    id: request.id,
    title: request.title,
    type: request.type,
    status: request.status,
    inviteOnly: request.invite_only,
  });

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">{request.title}</h2>
        <p className="desk-head-sub">
          {request.type} from {request.org_name ?? "an organisation not shared with you"},{" "}
          {request.status}
          {request.parent_rfi_id && (
            <>
              {" · converted from "}
              <Link
                className="linklike"
                href={`/app/${orgSegment}/requests/${request.parent_rfi_id}`}
              >
                the original RFI
              </Link>
            </>
          )}
        </p>
      </section>

      <div className="grid">
        <div className="col">
          <div className="panel">
            <div className="head">
              Responses
              <span className="hint">
                {isOwner ? "every answer to this request" : "yours only"}
              </span>
            </div>
            {responses.length === 0 ? (
              <div className="note" style={{ margin: "0 20px 18px" }}>
                {isOwner
                  ? "Nobody has answered yet. Invited suppliers see this request in their own organization."
                  : "You have not answered yet."}
              </div>
            ) : (
              <table className="ledger">
                <thead>
                  <tr>
                    <th>From</th>
                    <th>Answer</th>
                  </tr>
                </thead>
                <tbody>
                  {responses.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <b>{r.org_name ?? "Supplier (name not shared)"}</b>
                      </td>
                      <td>{r.body}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {isOwner && responses.length > 0 && (
              <div className="note" style={{ margin: "0 20px 18px" }}>
                Suppliers invited to the same request cannot see each other's answers. That is
                enforced by the database rather than by this page.
              </div>
            )}
          </div>
        </div>

        <div className="right">
          {canPublish && (
            <div className="panel">
              <div className="head">
                Document pack<span className="hint">what a bid answers</span>
              </div>
              <div className="panel-body">
                <Link className="btn" href={`/app/${orgSegment}/requests/${request.id}/pack`}>
                  Assemble the document pack
                </Link>
                <span className="under-button">
                  The specification, the returnable templates and the conditions, published as one
                  versioned set. A bid is priced against its hash, so publishing the pack fixes it:
                  after that a change travels as a numbered addendum.
                </span>
              </div>
            </div>
          )}
          <ChainTenderLinks
            links={chainLinks}
            emptyNote={
              isOwner
                ? "This request has not been published as an on-chain RFQ. That is a statement about this workspace: it records the link when a tender is published, and holds none for this request."
                : "The buyer has not published this request as an on-chain RFQ, or has not recorded which one it became. Either way there is no tender here for you to check."
            }
          />
          {canPublish && chainLinks.length === 0 && (
            <div className="panel">
              <div className="head">
                Publish to Arc<span className="hint">escrows USDC</span>
              </div>
              {cannotPublishBecause ? (
                <div className="note">{cannotPublishBecause}</div>
              ) : (
                <div className="panel-body">
                  <Link
                    className="btn-primary"
                    href={`/app/${orgSegment}/requests/${request.id}/publish`}
                  >
                    Publish this request
                  </Link>
                  <span className="under-button">
                    Your wallet signs and the budget leaves it. Nothing is committed until you
                    approve the transaction there.
                  </span>
                </div>
              )}
            </div>
          )}
          {/*
            THE BID LINK GOES TO A PARTICIPANT AND NOT TO THE OWNER, which is the whole of the
            condition: `isOwner` is already the branch this page is built on, and a buyer cannot bid
            on its own tender — `bidEligibility` refuses it first and in as many words, so offering
            the link would be offering a page that exists only to say no.

            Gated on a recorded tender as well, because that is the one refusal the bid page cannot
            do anything about: with no `chain_tenders` row there is no RFQ id, no registry and
            nothing to commit into. Everything else a supplier might be refused for — the phase, the
            pack, the proposal, the seat — is theirs to act on and belongs on the page that explains
            it, not in this condition.
          */}
          {!isOwner && chainLinks.length > 0 && (
            <div className="panel">
              <div className="head">
                Bid on this tender<span className="hint">posts a deposit</span>
              </div>
              <div className="panel-body">
                <Link
                  className="btn-primary"
                  href={`/app/${orgSegment}/requests/${request.id}/bid`}
                >
                  Place your bid
                </Link>
                <span className="under-button">
                  You accept the terms, your price is sealed in this browser, and the reveal file is
                  downloaded before any transaction is offered. A sealed bid that is never revealed
                  forfeits its deposit, so the file is a gate and not a reminder.
                </span>
              </div>
            </div>
          )}
          {isOwner && request.type === "RFI" && responses.length > 0 && (
            <div className="panel">
              <div className="head">
                Analyse the responses<span className="hint">advisory</span>
              </div>
              <div className="panel-body">
                <Link className="btn" href={`/app/${orgSegment}/requests/${request.id}/analysis`}>
                  Read what the market said
                </Link>
                <span className="under-button">
                  A summary with citations you can follow back to the responses, and a draft tender
                  you edit and approve. It produces no score and ranks nobody.
                </span>
              </div>
            </div>
          )}
          <RequestActions
            requestId={request.id}
            status={request.status}
            type={request.type}
            title={request.title}
            isOwner={isOwner}
            invitedCount={request.invited_count}
            supplierOrgs={mySupplierOrgs.map((o) => ({ id: o.id, name: o.name }))}
            directory={suppliers
              .filter((s) => s.id !== request.org_id)
              .map((s) => ({ id: s.id, name: s.name, country: s.country }))}
            hasResponded={responses.some((r) => mySupplierOrgs.some((o) => o.id === r.org_id))}
          />
        </div>
      </div>
    </>
  );
}
