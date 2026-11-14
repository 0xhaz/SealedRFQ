import { NewRequestForm } from "@/components/workspace/NewRequestForm";
import { requireOrg } from "@/lib/v2/tenant";
import { myOrganizations } from "@sealedrfq/db/workspace";
import Link from "next/link";

export const dynamic = "force-dynamic";

export default async function NewRequest({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  /*
   * Three different situations used to arrive here as one message, "This organisation cannot buy".
   * Only the third is about buying, and the first is the one that actually happens: membership rows
   * come from a Clerk webhook, while the user and organization rows are upserted from the session on
   * every request. So a brand-new organization has a row, has a user, and has no membership until
   * the webhook lands — and `app.active_org()` returns NULL without one, which empties this list and
   * every other org-scoped query. Telling someone their organisation cannot buy sends them to edit a
   * profile flag that is already correct.
   */
  const mine = await myOrganizations(userId);
  const acting = mine.find((o) => o.id === orgId);
  const buying = acting?.can_buy ? [acting] : [];

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">New request</h2>
        <p className="desk-head-sub">
          Start with an RFI when you want to know what is possible, and convert it to a tender once
          you know what to ask for.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          {!acting ? (
            <div className="panel">
              <div className="head">Your membership has not arrived yet</div>
              <div className="note" style={{ margin: "0 20px 18px" }}>
                You are signed in to this organisation, but this workspace has no membership record
                for you yet, so it cannot show you anything belonging to it. Membership arrives from
                your identity provider a moment after the organisation is created or you are added
                to it. If it does not appear after a reload, the webhook that delivers it has not
                reached this environment, and an administrator needs to look at it.{" "}
                <Link href={`/app/${orgSegment}/inbox`}>Back to the inbox</Link>.
              </div>
            </div>
          ) : buying.length === 0 ? (
            <div className="panel">
              <div className="head">This organisation is not set up to buy</div>
              <div className="note" style={{ margin: "0 20px 18px" }}>
                An administrator can turn buying on under{" "}
                <Link href={`/app/${orgSegment}/profile`}>Company profile</Link>, then post a
                request from here. <Link href={`/app/${orgSegment}/inbox`}>Back to the inbox</Link>.
              </div>
            </div>
          ) : (
            <NewRequestForm organisations={buying.map((o) => ({ id: o.id, name: o.name }))} />
          )}
        </div>

        <div className="right">
          <div className="panel">
            <div className="head">Which type to use</div>
            <div className="note">
              An <b>RFI</b> gathers information. It takes no deposit, starts no escrow, awards
              nothing and binds no supplier to a price, so suppliers can answer openly.
            </div>
            <div className="note">
              An <b>RFQ</b> is binding and enters the sealed-bid lifecycle. Converting an RFI
              produces a new request rather than rewriting the old one, because the people who
              answered did so knowing it committed them to nothing.
            </div>
            <div className="note">
              An <b>RFP</b> is an RFQ that also demands a proposal document. The registry holds the
              document's hash in the sealed bid and refuses a bid without one, so what a supplier
              promised cannot be revised after the prices are open. Choose it when the work is
              described rather than counted.
            </div>
          </div>

          {/*
            Beside the radios rather than inside them, because the consequence is longer than a
            radio's own line and it is the same consequence either way: the choice decides who may
            read the documents, and that is not recoverable once the pack is published.
          */}
          <div className="panel">
            <div className="head">What visibility decides</div>
            <div className="note">
              The <b>notice</b> — type, title, scope, closing date and the list of addenda — is what
              a supplier reads before spending anything. On an <b>open</b> request it is public, so
              anyone can find the tender and see that the requirement has moved. On an{" "}
              <b>invited</b> request nothing is public, not even that the tender exists.
            </div>
            <div className="note">
              The <b>documents</b> are never public. A company must register to download the pack or
              to use the clarification register, on either kind of request — the difference is who
              may register. On an open request any company may, and registration is automatic: a
              buyer who could decline it could exclude a supplier quietly, which is the thing open
              tendering exists to prevent. On an invited request only the organisations you name
              can.
            </div>
            <div className="note">
              Choose before you publish. Once the pack has a published version an open request
              cannot be made invited again: its page is the public record of what bidders were asked
              to price, and its address is written into the tender on chain, where it cannot be
              edited.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
