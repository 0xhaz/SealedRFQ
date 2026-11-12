import { ChainTenderLinks } from "@/components/v2/ChainTenderLinks";
import { PublishToArc } from "@/components/v2/PublishToArc";
import { publishable } from "@/lib/v2/publishParams";
import { requireOrgAdmin } from "@/lib/v2/tenant";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { getRequest } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * Publishing commits money, so this page is for an administrator of the owning organisation.
 *
 * `requireOrgAdmin` here and the same check inside `recordPublishedRfqAction`: the page gate keeps a
 * member from arriving at a control they may not use, and the action's gate is what refuses a
 * crafted call. Hiding a control is not access control, which is the distinction `test/tenant.test.ts`
 * exists to keep — so neither of these is removable on the grounds that the other exists.
 *
 * It is a separate route rather than a panel on the request page because the request page is
 * readable by invited suppliers and by ordinary members, and `requireOrgAdmin` redirects everyone
 * else to their inbox.
 */
export default async function Page({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrgAdmin(org);

  const request = await getRequest(userId, orgId, id);
  // Invisible and absent are the same answer, as on the request page itself.
  if (!request) notFound();
  // An invited supplier's administrator can see the request but does not own it, and only the owner
  // escrows a budget against it.
  if (request.org_id !== orgId) notFound();

  const links = await chainTendersForRequest(userId, orgId, id);
  const blocked = publishable({
    id: request.id,
    title: request.title,
    type: request.type,
    status: request.status,
    inviteOnly: request.invite_only,
  });

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">Publish {request.title}</h2>
        <p className="desk-head-sub">
          {request.type} · {request.status} ·{" "}
          <Link className="linklike" href={`/app/${orgSegment}/requests/${request.id}`}>
            back to the request
          </Link>
        </p>
      </section>

      <div className="grid">
        <div className="col">
          {links.length > 0 && (
            <div className="note warn">
              <b>This request has already been published.</b> Publishing again creates a second,
              separate tender with its own escrow; the contract knows nothing of the first. The link
              below is the one already recorded.
            </div>
          )}
          {blocked ? <div className="note warn">{blocked}</div> : null}
          <PublishToArc
            request={{
              id: request.id,
              title: request.title,
              type: request.type,
              status: request.status,
              inviteOnly: request.invite_only,
            }}
          />
        </div>
        <div className="right">
          <ChainTenderLinks
            links={links}
            emptyNote="Nothing is recorded for this request yet. A link appears here the moment a tender is published and its RFQ number read from the receipt."
          />
          <div className="panel">
            <div className="head">
              What publishing does<span className="hint">before you sign</span>
            </div>
            <div className="note">
              The budget and your own stake leave your wallet into the registry's escrow. Suppliers
              commit sealed bids with a deposit, reveal them after bidding closes, and the award
              moves the budget into milestone settlement. None of that is reversible by this
              application: the contract holds the money and the contract returns it.
            </div>
            <div className="note">
              You can cancel a tender nobody has bid on and the contract credits the escrow back to
              you. Once a bid is committed, you cannot.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
