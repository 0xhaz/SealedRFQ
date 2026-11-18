import { AttachProposal } from "@/components/workspace/AttachProposal";
import { CommitBid } from "@/components/workspace/CommitBid";
import { CHAIN_ID, chain } from "@/lib/chain";
import { authorityBeforePrice, biddingSeat } from "@/lib/v2/bidCommit";
import { bidEligibility } from "@/lib/v2/bidEligibility";
import { QUALIFICATION_UNREADABLE_SAY, bidderQualified, readBidTender } from "@/lib/v2/bidTender";
import { bidderAccountType } from "@/lib/v2/bidderWallet";
import { requireOrg } from "@/lib/v2/tenant";
import { documentsForRequest } from "@sealedrfq/db/documents";
import { acknowledgedOrdinal, relatedToRequest } from "@sealedrfq/db/packAccess";
import { packVersions } from "@sealedrfq/db/packs";
import { listMemberWallets, listSigners } from "@sealedrfq/db/signers";
import { getRequest } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { Hex } from "viem";
import { attachProposalAction } from "./actions";

/**
 * Where a supplier places a bid.
 *
 * THIS PAGE DECIDES NOTHING AND RENDERS WHAT WAS DECIDED. Every refusal a supplier can see here is
 * `bidEligibility`'s own sentence, rendered as it was written. That is not tidiness: a page that
 * reworded a refusal would leave `test/bidEligibility.test.ts` proving a sentence nobody is ever
 * shown, and the function's ORDER — the earliest, cheapest, most explanatory refusal first, and one
 * a supplier can fix never hidden behind one they cannot — would be reordered by whatever sequence
 * the JSX happened to be written in.
 *
 * THE THREE REFUSALS THAT ARE NOT ELIGIBILITY'S. `bidEligibility` judges the supplier against a
 * tender; it cannot judge whether there is a tender at all. "No tender is recorded", "the tender is
 * on another network" and "the chain would not answer" come from `readBidTender`, are checked before
 * the verdict, and each has its own sentence because they send a bidder to three different places.
 *
 * WHAT IT HANDS THE CLIENT, and what it deliberately does not. The terms and their hash, the pack
 * version's root, the deposit, the delivery window, the proposal hash and the nomination rows — all
 * server facts, passed down rather than fetched, so the browser cannot be the authority on any of
 * them. The salt is the opposite: it is derived in the browser, saved in the browser and never sent
 * anywhere, which is what makes the bid sealed from this deployment's operator as well as from the
 * buyer.
 */
export const dynamic = "force-dynamic";

/**
 * `SavedBid.rfqId` is a `number`, so the local record and the reveal file cannot carry an id past
 * 2^53. A tender numbered beyond that is refused here rather than silently rounded into a different
 * tender's reveal file.
 */
export const RFQ_ID_TOO_LARGE_SAY =
  "This tender's number is too large for this browser's bid record to hold exactly, so no bid is offered rather than one saved against a different number.";

const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;

export default async function BidPage({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  // Invisible and absent are the same answer, as on the request page: an id must not become an
  // oracle for tenders this organisation has no part in.
  const request = await getRequest(userId, orgId, id);
  if (!request) notFound();
  const isOwner = request.org_id === orgId;

  const [related, acknowledged, versions, signers, wallets, documents, read] = await Promise.all([
    relatedToRequest(userId, orgId, id),
    acknowledgedOrdinal(userId, orgId, id),
    packVersions(userId, orgId, id),
    // EVERY nomination row, revoked and expired included. `authorityBeforePrice` passes them whole
    // to `bidAuthority`, which is the only thing that can tell "nobody was ever nominated" from
    // "nothing nominated is still in force" — and those two states collapse into the permissive one
    // if a caller filters the lapsed rows out first.
    listSigners(userId, orgId),
    listMemberWallets(userId, orgId),
    documentsForRequest(userId, orgId, id),
    readBidTender(userId, orgId, id, request),
  ]);

  const seat = biddingSeat({ links: wallets, userId, chainId: CHAIN_ID });
  const walletKind = seat.bidder
    ? await bidderAccountType({ userId, orgId }, seat.bidder)
    : "unlinked";

  const head = (
    <section className="desk-head">
      <h2 className="section-title">Bid on {request.title}</h2>
      <p className="desk-head-sub">
        {request.type} from {request.org_name ?? "an organisation not shared with you"} ·{" "}
        {chain.name} ·{" "}
        <Link className="linklike" href={`/app/${orgSegment}/requests/${request.id}`}>
          back to the request
        </Link>
      </p>
    </section>
  );

  if (!read.ok) {
    return (
      <>
        {head}
        <div className="panel">
          <div className="head">
            Bidding<span className="hint">not offered</span>
          </div>
          <div className="note warn" role="alert">
            {read.say}
          </div>
        </div>
      </>
    );
  }
  const tender = read.tender;

  if (tender.rfqId > BigInt(Number.MAX_SAFE_INTEGER)) {
    return (
      <>
        {head}
        <div className="panel">
          <div className="head">
            Bidding<span className="hint">not offered</span>
          </div>
          <div className="note warn" role="alert">
            {RFQ_ID_TOO_LARGE_SAY}
          </div>
        </div>
      </>
    );
  }

  const qualification = await bidderQualified(tender, seat.bidder);
  if ("unreadable" in qualification) {
    return (
      <>
        {head}
        <div className="panel">
          <div className="head">
            Bidding<span className="hint">not offered</span>
          </div>
          <div className="note warn" role="alert">
            {QUALIFICATION_UNREADABLE_SAY}
          </div>
        </div>
      </>
    );
  }

  const latest = versions.at(-1) ?? null;
  // This organisation's own attachment, which is all a participant's policy lets it read here. The
  // newest is the proposal the bid commits to; `documentsForRequest` orders oldest first.
  const proposal = documents.at(-1) ?? null;

  const verdict = bidEligibility({
    isOwner,
    // `relatedToRequest` answers owns-or-invited in one statement, so with the owner already ruled
    // out a true answer is the invitation row — rather than a third definition of "a supplier on
    // this tender", which this schema does not need.
    isParticipant: !isOwner && related,
    phase: tender.phase,
    bidMode: tender.bidMode,
    acknowledgedOrdinal: acknowledged,
    latestOrdinal: latest === null ? null : latest.ordinal,
    qualified: qualification.qualified,
    seatHolder: seat.seatHolder,
    bidderWalletKind: walletKind,
    requiresProposal: tender.requiresProposal,
    hasProposal: proposal !== null,
    authority: authorityBeforePrice({
      // Mapped and not filtered. `link_revoked_at` folds into `revokedAt` because a nomination
      // whose wallet link was revoked no longer works — that is the row's own liveness, not a
      // caller's opinion about which rows count.
      nominated: signers.map((s) => ({
        scope: s.approval_scope,
        minAmount: s.min_amount,
        maxAmount: s.max_amount,
        currency: s.currency,
        address: s.address,
        revokedAt: s.revoked_at ?? s.link_revoked_at,
        expiresAt: s.expires_at,
      })),
      bidder: seat.bidder ?? ZERO_HASH,
      currency: "USDC",
      now: new Date(),
    }),
  });

  if (!verdict.can) {
    return (
      <>
        {head}
        <div className="panel">
          <div className="head">
            Bidding<span className="hint">not offered</span>
          </div>
          <div className="note warn" role="alert">
            {verdict.say}
          </div>
        </div>
        {verdict.because === "proposal-missing" && (
          <AttachProposal attach={attachProposalAction.bind(null, request.id)} />
        )}
      </>
    );
  }

  return (
    <>
      {head}
      <CommitBid
        requestId={request.id}
        rfqId={Number(tender.rfqId)}
        registry={tender.registry}
        chainId={tender.chainId}
        mode={tender.bidMode}
        walletKind={walletKind === "contract" ? "contract" : "eoa"}
        bidder={seat.bidder}
        deposit={tender.depositAmount.toString()}
        deliveryWindow={tender.deliveryWindow}
        terms={tender.terms}
        termsHash={tender.termsHash}
        manifestRoot={latest === null ? null : latest.manifestRoot}
        packOrdinal={latest === null ? null : latest.ordinal}
        tenderRoot={tender.metadataHash}
        proposalHash={proposal === null ? ZERO_HASH : (`0x${proposal.sha256}` as Hex)}
        warnings={verdict.warnings}
        nominated={signers.map((s) => ({
          scope: s.approval_scope,
          minAmount: s.min_amount,
          maxAmount: s.max_amount,
          currency: s.currency,
          address: s.address,
          revokedAt: s.revoked_at ?? s.link_revoked_at,
          expiresAt: s.expires_at,
        }))}
        nowMs={Date.now()}
      />
    </>
  );
}
