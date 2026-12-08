import { ChainTenderLinks } from "@/components/workspace/ChainTenderLinks";
import { PublishToArc } from "@/components/workspace/PublishToArc";
import { CHAIN_ID } from "@/lib/chain";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { publishedOnRegistry } from "@/lib/v2/publishLinks";
import {
  type PublishPack,
  currentPackVersion,
  publicPackUri,
  publishRefusal,
} from "@/lib/v2/publishParams";
import { requireOrgAdmin } from "@/lib/v2/tenant";
import { chainTendersForRequest } from "@sealedrfq/db/chainTenders";
import { packVersions } from "@sealedrfq/db/packs";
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

  const [links, versions] = await Promise.all([
    chainTendersForRequest(userId, orgId, id),
    packVersions(userId, orgId, id),
  ]);

  const publishRequest = {
    id: request.id,
    title: request.title,
    type: request.type,
    status: request.status,
    inviteOnly: request.invite_only,
  };

  /*
   * The pack the tender will commit to: the newest published version, by ordinal.
   *
   * A row in `pack_versions` exists only because somebody published, so "has a version" *is* "is
   * published" — the discriminator the data layer, migration 0022 and both pack pages already use,
   * and no second flag here to fall out of step with it.
   *
   * `currentPackVersion` is a function in `lib/v2/publishParams.ts` and not a `reduce` here because
   * it decides which permanent root goes on a chain: of every rule this page applies it is the one
   * whose failure is silent, so it lives where a unit test and a mutation can reach it.
   */
  const latest = currentPackVersion(versions);
  const pack: PublishPack | null =
    latest === null
      ? null
      : {
          manifestRoot: latest.manifestRoot,
          // The hash this version committed, carried through rather than recomputed: the chain has
          // to commit what the bidders priced against. See `PublishPack.rubricHash`.
          rubricHash: latest.rubricHash,
          ordinal: latest.ordinal,
          address: publicPackUri(publishRequest),
          /*
           * The closing date comes from here and from nowhere else, which is the fix this line is.
           * It is the instant hashed into `manifestRoot` above and the one the public pack page
           * prints as "Bidding closes"; `buildCreateParams` makes it the contract's `bidDeadline`,
           * so the date a supplier reads and the date the contract enforces are one value. The
           * publish form no longer asks for it.
           *
           * Seconds, floored, because that is the unit `RfqCreateParams` takes. Floored rather than
           * rounded so that the chain's instant is never *later* than the published one: the
           * contract must not accept a bid the pack declared late, because the pack is what every
           * bidder was shown. The cost is a sub-second window at the very end of bidding, and it
           * only exists for a stored instant carrying a fraction of a second — which this
           * application cannot produce, since `datetime-local` has minute resolution.
           */
          deadlineAt: Math.floor(latest.deadlineAt.getTime() / 1000),
        };

  /**
   * A second publish to *this* registry is refused rather than warned about.
   *
   * `chain_tenders` is unique on (request, chain_namespace, chain_id, registry), so the link could
   * never be recorded — while the transaction itself would succeed and escrow the budget and the
   * buyer's stake for real. The result is money committed to a tender the workspace cannot name,
   * reported to the buyer as a recording failure, which reads like something they could retry. The
   * control is therefore not offered at all: there is no outcome in which pressing it ends well.
   *
   * Publishing to a *different* registry stays available, because that is how a mistaken tender is
   * superseded and the constraint permits it.
   */
  const republish = publishedOnRegistry(
    links,
    CHAIN_ID,
    v2Contracts?.QualifiedRFQRegistryV2,
  );

  /**
   * Which refusal applies, decided once.
   *
   * It carries a `reason` and not only a sentence, because the panel below offers a way out of
   * exactly one of the three and must not offer it for the other two. This page previously asked
   * only "is the pack missing?" and so told a buyer on an RFI to go and publish a pack — above a
   * control that was refusing because an RFI binds nobody and will never be published at all.
   */
  const refusal = publishRefusal({
    request: publishRequest,
    republishedAs: republish ? String(republish.rfqId) : null,
    hasPack: pack !== null,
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
          {/*
            The refusal with somewhere to go, and ONLY where it is the operative one.
            `PublishToArc` renders `refusal` as a string, so the route out of this dead end lives
            here, where a link can be a link — but `reason === "no-pack"` is what gates it, not
            `pack === null`. An RFI has no pack and never needs one; a draft has no pack and is not
            a tender yet. Both of those are refused for a reason this link does not address, and
            offering it anyway puts a call to action above a control that is saying something else.
          */}
          {refusal?.reason === "no-pack" && (
            <div className="note warn">
              <b>This request has no published document pack.</b> A tender commits to its pack —{" "}
              <code>metadataHash</code> on chain is the pack version's manifest root, which is what a
              bid cites and what proves afterwards what suppliers were asked to price. There is
              nothing to put there yet and nothing honest to invent, so publishing is not offered.{" "}
              <Link className="linklike" href={`/app/${orgSegment}/requests/${request.id}/pack`}>
                Assemble and publish the document pack
              </Link>
              , then come back here.
            </div>
          )}
          {links.length > 0 && !republish && (
            <div className="note warn">
              <b>This request is already published on another registry.</b> Publishing here creates
              a second, separate tender with its own escrow; neither contract knows of the other.
              The links beside this are the ones already recorded.
            </div>
          )}
          <PublishToArc request={publishRequest} pack={pack} refusal={refusal?.error} />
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
              <b>Bids are scored against the standard rubric</b> — price 50, delivery 30, quality
              20 — and the tender commits to its hash on chain, so anyone can check afterwards that
              it was scored against what it said it would be. You cannot set criteria per tender
              yet; every tender published here carries these weights.
            </div>
            <div className="note">
              <b>The tender commits to the pack, not to its own name.</b>{" "}
              <code>metadataHash</code> is the current pack version's manifest root — one hash over
              the effective documents, the closing date and the rubric together — so a bid citing
              that root is provably priced against this pack and a bid citing an older one is
              provably not. Issue an addendum and the root changes; a tender already published keeps
              the root it was created with, because that is what its bidders were shown.
            </div>
            {/*
              The cause comes from `pack.address.absent`, not from the url being empty. There are
              two reasons a tender carries no address and they call for different sentences; a page
              that read the cause off the value would state the wrong one as fact to a buyer about
              to escrow money.
            */}
            {pack !== null && (
              <div className="note">
                {pack.address.uri !== null ? (
                  <>
                    <b>The pack's address goes on chain too.</b>{" "}
                    <span className="mono-sm">{pack.address.uri}</span> — an absolute url, because
                    whoever reads it off the chain has no idea which host this application runs on.
                    It serves this tender's <b>notice</b> to anyone with no account: what you are
                    asking for, the published version history with its manifest roots and closing
                    dates, and every addendum's number and summary. It does <b>not</b> serve the
                    documents or the clarification register — since migration 0031 those are served
                    to the companies registered on this tender, and the page tells a reader with no
                    account how to become one.
                  </>
                ) : pack.address.absent === "invite-only" ? (
                  <>
                    <b>No pack address goes on chain for this tender.</b> This request is
                    invite-only here, so its pack page serves nobody — not even an invited supplier
                    with an account, because that page is open to all or to none. A url that
                    resolved to a "no such tender" page for everybody would be worse than none, so
                    the tender carries the root and no url. The root is the commitment; the url
                    would only have been the convenience.
                  </>
                ) : (
                  <>
                    <b>No pack address goes on chain, because this build has no configured
                    address.</b>{" "}
                    <code>NEXT_PUBLIC_SITE_URL</code> is not set, so there is no host this
                    application can honestly name — and a guessed host written into contract storage
                    cannot be corrected afterwards. The root is committed as always; set that
                    variable at build time if this deployment should advertise its pack page.
                  </>
                )}
              </div>
            )}
            {/*
              "You can cancel a tender nobody has bid on" read as a control in this product and
              there is none: `cancelRFQ` has no caller in `apps/web`, and the contract reverts with
              `CannotCancel()` unless the tender is still open with no commitments. Said as the
              buyer's own transaction, with the cutoff, because this is the sentence somebody reads
              immediately before escrowing money.
            */}
            <div className="note">
              <b>Cancelling is the contract's, not this application's.</b> While nobody has bid, the
              buyer can call the registry's own cancel from their wallet and the contract credits
              the escrow back — it is not offered as a control on any page here, so it is a
              transaction you send yourself. Once a single bid is committed the contract refuses it,
              and from then on the tender runs to award or to a close with no award. The closing
              date cannot be moved at any point: it is the pack's, and the registry fixes it when
              the tender is created.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
