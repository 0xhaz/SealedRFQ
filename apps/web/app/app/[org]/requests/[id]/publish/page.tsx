import { ChainTenderLinks } from "@/components/workspace/ChainTenderLinks";
import { PublishToArc } from "@/components/workspace/PublishToArc";
import { CHAIN_ID } from "@/lib/chain";
import { v2Contracts } from "@/lib/v2/arcEvidence";
import { publishedOnRegistry } from "@/lib/v2/publishLinks";
import { type PublishPack, publicPackUri, publishable } from "@/lib/v2/publishParams";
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

  /*
   * The pack the tender will commit to: the newest published version, by ordinal.
   *
   * A row in `pack_versions` exists only because somebody published, so "has a version" *is* "is
   * published" — the discriminator the data layer, migration 0022 and both pack pages already use,
   * and no second flag here to fall out of step with it. The newest by ordinal and not the last
   * element, for the reason `matchManifest` picks its "current" the same way.
   *
   * Highest ordinal rather than the first: an addendum mints a new version covering the amended
   * pack, and the tender must commit to the pack as it stands when the money is escrowed, not to
   * whatever it looked like before the amendments.
   */
  const latest = versions.reduce<(typeof versions)[number] | null>(
    (best, v) => (best === null || v.ordinal > best.ordinal ? v : best),
    null,
  );
  const pack: PublishPack | null =
    latest === null
      ? null
      : {
          manifestRoot: latest.manifestRoot,
          uri: publicPackUri({
            id: request.id,
            title: request.title,
            type: request.type,
            status: request.status,
            inviteOnly: request.invite_only,
          }),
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
   * Three refusals, in the order the buyer most needs to hear them.
   *
   * `republish` is first because it is the strongest statement: the request may be perfectly
   * publishable and still have nowhere for its link to go. `publishable` is second because an RFI
   * or a draft is not a tender at all, and telling such a request to go and publish a pack would
   * send the buyer to do work that would still not let them publish. The missing pack is last, and
   * it is the one a buyer can act on, so the panel below it carries the link rather than only the
   * sentence.
   */
  const blocked =
    (republish
      ? `This request is already published on this registry as RFQ ${republish.rfqId}. Publishing again would escrow a second budget against a tender nothing here could record, so it is not offered.`
      : publishable({
          id: request.id,
          title: request.title,
          type: request.type,
          status: request.status,
          inviteOnly: request.invite_only,
        })) ??
    (pack === null
      ? "This request has no published document pack, so there is nothing for the tender to commit to. Publish the pack first — the link to it is just above this panel."
      : null);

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
            The refusal with somewhere to go. `blocked` is a string and `PublishToArc` renders it as
            one, so the route out of this dead end lives here, where a link can be a link.
          */}
          {pack === null && !republish && (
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
          <PublishToArc
            request={{
              id: request.id,
              title: request.title,
              type: request.type,
              status: request.status,
              inviteOnly: request.invite_only,
            }}
            pack={pack}
            refusal={blocked ?? undefined}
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
            {pack !== null && (
              <div className="note">
                {pack.uri === null ? (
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
                    <b>The pack's address goes on chain too.</b>{" "}
                    <span className="mono-sm">{pack.uri}</span> — an absolute url, because whoever
                    reads it off the chain has no idea which host this application runs on. It
                    serves the documents, the addenda and the disclosed clarification register to
                    anyone, with no account.
                  </>
                )}
              </div>
            )}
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
