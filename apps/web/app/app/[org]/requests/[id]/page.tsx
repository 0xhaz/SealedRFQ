import { AwardStagingPanel } from "@/app/app/[org]/requests/[id]/opening/AwardStagingPanel";
import { ChainTenderLinks } from "@/components/workspace/ChainTenderLinks";
import { RequestActions } from "@/components/workspace/RequestActions";
import { phaseSays, readTenderPhase } from "@/lib/v2/opening";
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

  const [orgs, responses, suppliers, chainLinks, tender] = await Promise.all([
    myOrganizations(userId),
    responsesFor(userId, orgId, id),
    // Organisations that chose to be listed. Not every organisation: being findable is opt-in.
    directory(userId, { supplying: true }),
    // Visible to the owner and to an invited supplier: the policy decides, not this page. An
    // invited supplier needs to reach the escrow and the gate for the tender it was invited to.
    chainTendersForRequest(userId, orgId, id),
    /*
     * THE LIVE PHASE, AND THE REASON IT IS READ HERE AT ALL. `requests.status` is
     * draft/open/closed/converted/cancelled and nothing else; Bidding, Reveal, Award, Awarded,
     * NoAward and Cancelled are derived from `block.timestamp` by `RFQBase._phase` and exist
     * nowhere in Postgres. So a tender awarded last week read "open" on this page, which is true
     * of the request and badly misleading about the tender. `readTenderPhase` is three reads with
     * no event scan, and answers null — showing nothing — for every state that is not a phase.
     */
    readTenderPhase(userId, orgId, id),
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
          {tender && (
            <span className={`badge badge-inline p-${tender.phase.toLowerCase()}`}>
              {tender.phase}
            </span>
          )}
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
          {/*
            THE OPENING, OFFERED IN EVERY PHASE AND NOT ONLY AFTER THE BIDS ARE OPEN. It is
            informative throughout — in Bidding it says how many commitments exist and that nobody
            can read them, and in NoAward-with-status-Open it is the only place in this application
            from which the escrow can be released. Gated on owning the tender, because the opened
            prices of a rival's bids are the most valuable thing here to a bidder, and gated on a
            recorded tender, because with no RFQ number there is nothing to read.
          */}
          {isOwner && tender && (
            <div className="panel">
              <div className="head">
                The opening
                <span className={`badge p-${tender.phase.toLowerCase()}`}>{tender.phase}</span>
              </div>
              <div className="panel-body">
                <Link className="btn" href={`/app/${orgSegment}/requests/${request.id}/opening`}>
                  Open the bids
                </Link>
                <span className="under-button">{phaseSays(tender, true)}</span>
              </div>
            </div>
          )}
          {/*
            THE DELIVERY SURFACE, OFFERED TO BOTH SIDES AND GATED ON THE AWARD. An engagement
            begins in the award transaction itself — the registry hands the price and both stakes to
            the settlement adapter there — so phase Awarded is exactly when there is something to
            show, and `readTenderPhase` already answers that in three reads.

            Not gated on owning the tender, deliberately. The supplier has to reach it: they are the
            one who submits the delivery, and after a rejection they are the only account that can
            contest it. The workspace cannot tell which participant holds the winning wallet — that
            would need the reverse address-to-company lookup this schema refuses — so the gate is
            participation, and the page itself says which account each control needs. Nothing on it
            is private: the winner, the price and both stakes are public views on the registry.
          */}
          {tender?.phase === "Awarded" && (
            <div className="panel">
              <div className="head">
                Delivery<span className="hint">milestones and payment</span>
              </div>
              <div className="panel-body">
                <Link className="btn" href={`/app/${orgSegment}/requests/${request.id}/delivery`}>
                  Open the engagement
                </Link>
                <span className="under-button">
                  {isOwner
                    ? "One escrowed job per milestone, opened in turn. You accept or reject each delivery against a reason that is recorded, and if you say nothing the payment releases without you — silence cannot withhold it."
                    : "If you won this tender, this is where you submit each milestone and where the money is released. A delivery is recorded as a hash you produce; the contract never sees the thing itself."}
                </span>
              </div>
            </div>
          )}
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
                {/*
                  The phase in the supplier's own terms. `phaseSays(…, false)` says what is at stake
                  for them rather than for the buyer — the Reveal window is a wait for one and a
                  deadline with a forfeit behind it for the other, and the same sentence cannot
                  serve both.
                */}
                {tender && <span className="under-button">{phaseSays(tender, false)}</span>}
              </div>
            </div>
          )}
          {/*
            THE ANNOUNCED DECISION, AND THE ONE CONTROL A BIDDER HAS OVER IT.
            
            The standstill exists so an unsuccessful bidder can object while an objection is still
            cheap — and a decision they cannot read is a standstill they cannot use. The opening page
            is the buyer's alone (a supplier reaching it gets notFound, because the opened prices of
            a rival's bids are the most valuable thing here to a bidder), so the participant's half
            of the staging lives on the request page instead.
            
            It renders nothing until a decision has been ANNOUNCED: the policy on `award_decisions`
            admits a participant only once `notice_sent_at` is set, so a draft is invisible here by
            the database's own answer rather than by this condition.
          */}
          {!isOwner && chainLinks.length > 0 && (
            <AwardStagingPanel
              userId={userId}
              orgId={orgId}
              orgSegment={orgSegment}
              requestId={request.id}
              isOwner={false}
            />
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
