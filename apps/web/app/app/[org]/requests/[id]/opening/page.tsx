import { CancelTender, CloseNoAward, SettleDeposits } from "@/components/workspace/AwardControls";
import { LockScoring, OpenEnvelopes } from "@/components/workspace/EnvelopeControls";
import { countdown } from "@/lib/rfq";
import { type OpenedBid, depositsHeld, readOpening, recommendationOf } from "@/lib/v2/opening";
import { type OpeningOffer, type OpeningShow, openingPlan } from "@/lib/v2/openingPlan";
import { tenderExplorer } from "@/lib/v2/publishLinks";
import { requireOrg } from "@/lib/v2/tenant";
import { openingsFor, proposalsAtOpening } from "@sealedrfq/db";
import { getRequest } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatUnits } from "viem";
import { AwardStagingPanel } from "./AwardStagingPanel";
import { RequestEvaluation } from "./OpeningControls";

export const dynamic = "force-dynamic";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const instant = (unix: number) =>
  unix === 0 ? "—" : `${new Date(unix * 1000).toISOString().slice(0, 19).replace("T", " ")}Z`;
const days = (seconds: number) =>
  seconds === 0 ? "no limit" : `${(seconds / 86_400).toFixed(seconds % 86_400 === 0 ? 0 : 1)}d`;

/**
 * The opening: what a buyer sees after bidding closes, and the only surface in this application
 * from which a tender can be awarded, closed or settled.
 *
 * WHY IT IS A PAGE OF ITS OWN AND NOT A PANEL ON THE REQUEST. The request page is the record of a
 * request — who was invited, what they answered, which pack is published. This is the record of a
 * DECISION, taken once, against figures that are only readable for a few hours and only from the
 * chain. The two have different audiences in the same organisation and different lifetimes, and
 * folding the decision into the request page is what produced the state this page was written to
 * fix: a workspace that could publish a tender and seal a bid, and then had no surface for the
 * award at all. Six phases existed on chain and two of them appeared anywhere in the product.
 *
 * WHAT IS SHOWN AND OFFERED IS NOT DECIDED HERE. `openingPlan` answers that from the phase and the
 * STORED status, and this file renders its answer — the discipline `bidReveal.ts` arrived at after
 * three rounds of review kept finding the same defect, a control gated on a proxy for the state
 * rather than on the state. The clearest case is the one the fixture hit: a tender past its award
 * deadline reports NoAward while its status is still Open, and in that state every `settleDeposit`
 * reverts. Here that state offers the close and says why, instead of offering a settle that cannot
 * work.
 *
 * THE BUYER ONLY, AND ABSENT RATHER THAN REFUSED. A supplier reaching this URL gets `notFound`,
 * the same as a stranger and the same as a request that does not exist. The opened prices of a
 * rival's bids are the single most valuable thing in this system to a bidder, and a page that said
 * "not for you" would confirm that a tender with bids worth hiding exists at that id.
 */
export default async function OpeningPage({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  const request = await getRequest(userId, orgId, id);
  if (!request) notFound();
  // The buyer's own tender, judged against the organisation being ACTED AS rather than every
  // organisation this user belongs to — the rule the request page states: acting as A on a tender
  // owned by their other organisation B must not show B's buyer surfaces.
  if (request.org_id !== orgId) notFound();

  const read = await readOpening(userId, orgId, id);
  /*
   * THE QUALITY ENVELOPES AND THE MINUTES OF ANY OPENING HELD OVER THEM.
   *
   * Read here rather than inside `readOpening` because they are a different subject with a different
   * cost: `readOpening` is a chain read with an event scan, and these are two statements from
   * Postgres. Both answer empty for every state that is not "here they are" — a tender this
   * organisation does not own, one with no published pack, one still open for bidding — by the same
   * time condition `bid_bindings_at_opening` carries, so neither can fail this page.
   */
  const [envelopes, openings] = await Promise.all([
    proposalsAtOpening(userId, orgId, id).catch(() => []),
    openingsFor(userId, orgId, id).catch(() => []),
  ]);
  // Which envelopes no opening has unsealed yet. The set rather than the list, because an envelope
  // can legitimately appear in more than one opening's scope over a staged process.
  const unsealedOrgs = new Set(openings.flatMap((o) => o.unsealed));
  const stillSealed = envelopes.filter((e) => !unsealedOrgs.has(e.orgId));

  const head = (
    <section className="desk-head">
      <h2 className="section-title">Opening · {request.title}</h2>
      <p className="desk-head-sub">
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
            Nothing to open<span className="hint">read from the chain</span>
          </div>
          <div className="note">{read.say}</div>
        </div>
      </>
    );
  }

  const o = read.opening;
  const rec = recommendationOf(o);
  const held = o.bids.filter((b) => b.deposit === "Held");
  const plan = openingPlan({
    phase: o.phase,
    statusOpen: o.statusOpen,
    commitCount: o.commitCount,
    revealCount: o.revealCount,
    minRevealedBids: o.minRevealedBids,
    depositsHeld: depositsHeld(o.bids),
    recommendation: rec,
  });
  const explorer = tenderExplorer(o.link);
  // Named so that every section below reads as the question it is asking, and typed against the
  // plan's own unions so that a section name this plan cannot produce is a compile error rather
  // than a panel that silently never renders.
  const shows = (s: OpeningShow) => plan.shows.includes(s);
  const offers = (s: OpeningOffer) => plan.offers.includes(s);

  return (
    <>
      {head}

      <div className="panel">
        <div className="head">
          {plan.heading}
          <span className={`badge p-${o.phase.toLowerCase()}`}>{o.phase}</span>
          <span className="hint">RFQ {o.rfqId.toString()}</span>
        </div>
        <div className="note">{plan.say}</div>
        {/*
          THE PHASE AND THE STATUS ARE SHOWN SEPARATELY WHEN THEY DISAGREE, because the disagreement
          is not a glitch to be smoothed over: it is the difference between what the clock implies
          and what the money reads, and it is the reason a deposit can sit held on a tender that
          every other surface calls finished.
        */}
        {o.phase === "NoAward" && o.statusOpen && (
          <div className="note warn">
            The registry's derived phase is NoAward and its stored status is still Open. The phase
            follows the clock; the escrow follows the status. Nothing moves until the tender is
            closed.
          </div>
        )}
        {!o.bidsComplete && (
          <div className="note warn">
            The registry counts {o.commitCount} bid{o.commitCount === 1 ? "" : "s"} on this tender
            and this page found {o.bids.length}. The list below is incomplete: bids are recovered
            from the chain's event log, which is scanned within a budget rather than from genesis.
            Treat the contract's own count as the truth and the agent's indexer as the complete
            record.
          </div>
        )}
      </div>

      <div className="grid">
        <div className="col">
          {shows("outcome") && (
            <div className="panel">
              <div className="head">
                The award<span className="hint">as the registry recorded it</span>
              </div>
              <div className="kv">
                <span>Winner</span>
                <b className="mono">
                  {explorer ? (
                    <a href={explorer.addressUrl(o.winner)} target="_blank" rel="noreferrer">
                      {o.winner} ↗
                    </a>
                  ) : (
                    o.winner
                  )}
                </b>
              </div>
              <div className="kv">
                <span>Award price</span>
                <b>{usdc(o.awardPrice)}</b>
              </div>
              <div className="kv">
                <span>Budget</span>
                <b>{usdc(o.budget)}</b>
              </div>
              <div className="kv">
                <span>Returned to you unspent</span>
                <b>{usdc(o.budget - o.awardPrice)}</b>
              </div>
              <div className="kv">
                <span>Against evaluation</span>
                <b className="mono">{short(o.evaluationHash)}</b>
              </div>
              <div className="note">
                The price, your stake of {usdc(o.buyerStake)} and the winner's deposit of{" "}
                {usdc(o.depositAmount)} moved into the escrow at this award; the deposit became
                their performance stake, which is why it is not listed below as refunded. The
                unspent budget was credited back to you and is yours to withdraw.
              </div>
              {/*
                WHERE THE TENDER ENDS AND THE CONTRACT BEGINS. The opening is a decision taken once;
                everything the money does after it belongs to the engagement, on its own page. A
                buyer who finishes here with no way forward is the state this whole surface was
                written to remove, one step later.
              */}
              <div className="panel-body">
                <Link className="btn" href={`/app/${orgSegment}/requests/${request.id}/delivery`}>
                  Follow the delivery
                </Link>
                <span className="under-button">
                  The milestones, each delivery, and the acceptance or rejection of it. That is
                  where this award is settled and where your stake comes back.
                </span>
              </div>
            </div>
          )}

          {shows("revealed-bids") && (
            <div className="panel">
              <div className="head">
                Bids
                <span className="hint">
                  {o.revealCount} of {o.commitCount} opened
                </span>
              </div>
              {o.bids.length === 0 ? (
                <div className="note">
                  No bid was found on this tender. The registry counts {o.commitCount}, so this is
                  either a tender nobody bid on or a scan that reached its budget — the warning
                  above says which.
                </div>
              ) : (
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Bidder</th>
                      <th>Price</th>
                      <th>Delivery</th>
                      <th>Priced against</th>
                      <th>Deposit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {o.bids.map((b) => (
                      <tr key={b.bidder}>
                        <td>
                          <b className="mono">{short(b.bidder)}</b>
                          {o.winner.toLowerCase() === b.bidder.toLowerCase() && (
                            <span className="badge badge-inline p-awarded">won</span>
                          )}
                        </td>
                        <td>{bidPrice(b, o.requiresProposal)}</td>
                        <td>{b.revealed ? days(b.deliverySeconds) : "—"}</td>
                        {/*
                          WHICH PACK VERSION THIS PRICE ANSWERS, on the same row as the price, which
                          is the entire reason 0039 exists. Before it, the pack version a bid priced
                          and the price itself were two tables on this page with a paragraph between
                          them explaining they could not be joined — so a buyer comparing two offers
                          could not tell whether the cheaper one had read the addendum.

                          AN EMPTY REGISTER IS A DASH AND NOT A FINDING, and the difference is the
                          one the bindings panel below already had to make. `bid_bindings_at_opening`
                          returns NO ROWS until the PACK's own closing date has passed, which can
                          lag the tender's on-chain bid deadline — so in the reveal window every row
                          here can be unrecorded for a reason that is about the clock and about no
                          bidder at all. "Not recorded" is reserved for the case where the register
                          has opened and holds rows, and this bid is not among them, which is a
                          statement about this bid: it was sent straight to the contract.
                        */}
                        <td>
                          {b.binding ? (
                            <>
                              <b className="mono">{short(b.binding.manifestRoot)}</b>
                              <span className="hint"> · {b.binding.verdict.heading}</span>
                            </>
                          ) : o.bindings.length === 0 ? (
                            <span className="muted">—</span>
                          ) : (
                            <span className="muted">not recorded</span>
                          )}
                        </td>
                        <td>{b.deposit}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {o.revealCount >= 2 && (
                <div className="kv">
                  <span>Cheapest opened · next cheapest</span>
                  <b>
                    {usdc(o.lowestRevealed)} · {usdc(o.secondLowestRevealed)}
                  </b>
                </div>
              )}
              <div className="note">
                A bid with no price has not been opened: a sealed commitment's stored price is zero
                until its holder reveals it, and zero is not an offer of nothing. The registry keeps
                the two cheapest opened prices as they arrive so the next-best alternative is known
                without ever looping over bidders — that figure is what measures the cost of
                re-procuring if a winner walks away.
                {o.bidMode === "open" &&
                  " This is an open tender: each bid was published as it arrived, so it makes no sealed-bid claim."}
              </div>
            </div>
          )}

          {shows("recommendation") && (
            <div className="panel">
              <div className="head">
                The evaluation<span className="hint">advisory, and a precondition</span>
              </div>
              {!o.agentReachable && !o.evaluation.evaluated ? (
                <div className="note warn">
                  The evaluator could not be reached, so whether these bids have been scored is not
                  known here. That is a statement about the agent service. An evaluation may already
                  be anchored on chain; this page cannot see it without the agent, and the award
                  control is withheld rather than offered against a hash nobody could read.
                </div>
              ) : !o.evaluation.evaluated ? (
                <div className="note">Nothing has been scored on this tender yet.</div>
              ) : (
                <>
                  <div className="kv">
                    <span>Recommends</span>
                    <b className="mono">
                      {o.evaluation.winner ? short(o.evaluation.winner) : "awarding nobody"}
                    </b>
                  </div>
                  {o.evaluation.payloadHash && (
                    <div className="kv">
                      <span>Memo hash, anchored</span>
                      <b className="mono">{short(o.evaluation.payloadHash)}</b>
                    </div>
                  )}
                  {o.evaluation.model && (
                    <div className="kv">
                      <span>Model</span>
                      <b className="mono">{o.evaluation.model}</b>
                    </div>
                  )}
                  {o.evaluation.anchoredOnly && (
                    <div className="note warn">
                      The recommendation is anchored on chain but this agent does not hold the memo
                      behind it — it was made by another operator or by a script. The hash is
                      checkable; the reasoning is not readable here.
                    </div>
                  )}
                  {o.evaluation.memo && (
                    <>
                      <div className="memo">{o.evaluation.memo.rationale}</div>
                      <table className="ledger">
                        <thead>
                          <tr>
                            <th>Bidder</th>
                            <th>Price</th>
                            <th>Score</th>
                            <th>Flags</th>
                          </tr>
                        </thead>
                        <tbody>
                          {o.evaluation.memo.scores.map((s) => (
                            <tr key={s.bidder}>
                              <td>
                                <b className="mono">{short(s.bidder)}</b>
                              </td>
                              <td>{usdc(BigInt(s.price))}</td>
                              <td>{(s.totalBps / 100).toFixed(1)}%</td>
                              <td>
                                {s.redFlags.length === 0 && (s.unverified?.length ?? 0) === 0
                                  ? "—"
                                  : [...s.redFlags, ...(s.unverified ?? [])].join("; ")}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div className="note">
                        Against rubric <span className="mono">{short(o.rubricHash)}</span>, which
                        this tender fixed before bidding opened and which the policy compares at the
                        award. A score here ranks nothing on its own: the award is a transaction you
                        sign, and the registry will refuse one sent by the agent.
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {/*
            THE QUALITY ENVELOPE, AND THE CEREMONY THAT OPENS IT.
            
            A bid has two envelopes and only one of them is the chain's. The price is sealed by the
            commitment hash — stronger than any policy, because during Bidding only `commitHash` is
            on chain and nobody can read a price, including whoever operates this workspace. The
            proposal is off chain by necessity, since the chain holds only `proposalHash`, so its
            seal is row-level security: it stops this application showing the buyer the document, and
            it never stopped anyone with database access. 0042 says that plainly and so does this
            panel.
            
            IT WAS NOT SEALED AT ALL UNTIL 0042. `documents_owner_or_buyer` admitted
            `app.owns_request(request_id)`, so the buyer could read every proposal from the moment it
            was uploaded — during the bidding window, before any reveal. The policy was right about
            what 0002 wrote it for, an RFI response reaching the person who asked for it; a sealed
            bid's proposal inherited it by sharing a table.
          */}
          {shows("envelopes") && (
            <div className="panel">
              <div className="head">
                Quality envelopes
                <span className="hint">
                  {envelopes.length === 0
                    ? "none registered"
                    : `${envelopes.length - stillSealed.length} of ${envelopes.length} opened`}
                </span>
              </div>
              {envelopes.length === 0 ? (
                <div className="note">
                  No bidder has registered a proposal document on this tender. That is a statement
                  about the record and not a finding about anybody: only a bid placed through this
                  application registers one, and a price-only RFQ asks for no proposal at all — the
                  registry refuses a bid without one only where the tender set{" "}
                  <span className="mono">requiresProposal</span>.
                </div>
              ) : (
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Bidder</th>
                      <th>Document</th>
                      <th>Submitted</th>
                      <th>Envelope</th>
                    </tr>
                  </thead>
                  <tbody>
                    {envelopes.map((e) => (
                      <tr key={e.orgId}>
                        <td>
                          <b className="mono">{e.orgId.slice(0, 8)}</b>
                        </td>
                        <td className="mono">{e.sha256.slice(0, 12)}…</td>
                        <td>{instant(Date.parse(e.submittedAt) / 1000)}</td>
                        <td>
                          {unsealedOrgs.has(e.orgId) ? (
                            "opened"
                          ) : (
                            <span className="muted">sealed</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {envelopes.length > 0 && (
                <OpenEnvelopes
                  requestId={request.id}
                  sealed={stillSealed.map((e) => ({
                    orgId: e.orgId,
                    // No name: `users` and the membership projection carry no display names — those
                    // live in Clerk — and there is no reader here for another organisation's name
                    // that row-level security would admit. The organisation id is what the unseal is
                    // performed against, so it is what is shown rather than a label invented for it.
                    name: null,
                    sha256: e.sha256,
                  }))}
                  // Naming additional evaluators needs the Clerk membership list, which is a read
                  // this page does not make. The officer is always recorded as `opened_by`, so the
                  // minutes are complete about who held the ceremony either way.
                  colleagues={[]}
                />
              )}
              <div className="note">
                The document released at an opening is provably the one submitted: its hash is bound
                into the bid's commitment on chain, so changing a byte makes it no longer match.
                That holds against you, against the bidder and against whoever operates this
                workspace, and it needs no new trust — the seal is what this application adds, and
                the evidence was already there.
              </div>
            </div>
          )}

          {shows("envelopes") && openings.length > 0 && (
            <div className="panel">
              <div className="head">
                Minutes of the opening<span className="hint">append-only</span>
              </div>
              {openings.map((o) => (
                <div key={o.id}>
                  <div className="kv">
                    <span>Opened</span>
                    <b>{instant(Date.parse(o.openedAt) / 1000)}</b>
                  </div>
                  <div className="kv">
                    <span>Envelopes opened</span>
                    <b className="num">{o.unsealed.length}</b>
                  </div>
                  <div className="kv">
                    <span>Granted access</span>
                    <b className="num">{o.evaluators.length + 1}</b>
                  </div>
                  <div className="kv">
                    <span>Bid validity</span>
                    <b>{o.bidValidityDays} days</b>
                  </div>
                  <div className="kv">
                    <span>Scoring locked</span>
                    <b>
                      {o.scoresLockedAt === null
                        ? "not locked"
                        : instant(Date.parse(o.scoresLockedAt) / 1000)}
                    </b>
                  </div>
                  {o.note && <div className="note">{o.note}</div>}
                  {o.scoresLockedAt === null && (
                    <LockScoring requestId={request.id} openingId={o.id} />
                  )}
                </div>
              ))}
              <div className="note">
                These minutes cannot be edited or removed, by this application or by the role that
                owns the schema. A ceremony whose minutes can be rewritten is not a ceremony — the
                same reason an addendum is a numbered instrument.
                <br />
                <br />
                <b>Late bids have no row here, by construction.</b> Both commit paths require the
                Bidding phase, so a late submission is refused by the registry and never arrives.
                The usual record of "late bids held unopened, with a decision" has nothing to record
                on this tender, which is an improvement on paper procurement rather than a gap.
              </div>
            </div>
          )}

          {shows("bindings") && (
            <div className="panel">
              <div className="head">
                What each bid was priced against
                <span className="hint">
                  {o.bindings.length === 0 ? "nothing recorded" : `${o.bindings.length} recorded`}
                </span>
              </div>
              {o.bindings.length === 0 ? (
                <div className="note">
                  Nothing is recorded here yet. Two different things produce that, and they are not
                  the same: the register only opens once the <em>pack's</em> own closing date has
                  passed, which can lag the tender's on-chain bid deadline — and separately, only a
                  bid placed through this application records what it was priced against at all. A
                  bid sent straight to the contract records nothing. Either way this is a statement
                  about the record and not a finding about any bidder.
                </div>
              ) : (
                o.bindings.map((b) => (
                  <div key={b.orgId}>
                    <div className="kv">
                      <span>
                        Pack version
                        <span className="hint"> · {instant(Date.parse(b.committedAt) / 1000)}</span>
                      </span>
                      <b className="mono">{short(b.manifestRoot)}</b>
                    </div>
                    <div className="kv">
                      <span>Terms accepted</span>
                      <b className="mono">{short(b.termsHash)}</b>
                    </div>
                    <div className="kv">
                      <span>
                        Bid from
                        <span className="hint"> · its own commitment transaction</span>
                      </span>
                      <b className="mono">
                        {b.bidder && b.sentToRegistry && b.succeeded ? (
                          explorer ? (
                            <a href={explorer.txUrl(b.commitTx)} target="_blank" rel="noreferrer">
                              {short(b.bidder)} ↗
                            </a>
                          ) : (
                            short(b.bidder)
                          )
                        ) : (
                          <span className="muted">unresolved</span>
                        )}
                      </b>
                    </div>
                    <div className="note">
                      <b>{b.verdict.heading}.</b> {b.verdict.detail}
                    </div>
                    {/*
                      EACH WAY THE CLAIM CAN FAIL IS ITS OWN SENTENCE, because they are three
                      different findings. A transaction nobody could read is a statement about this
                      page or about the hash; one sent elsewhere, or one that reverted, is a
                      statement about the record the bidder wrote.
                    */}
                    {b.bidder === null ? (
                      <div className="note warn">
                        The transaction this company named,{" "}
                        <span className="mono">{b.commitTx}</span>, could not be read from the
                        chain, so this record is not matched to any bid above. That may be a
                        transaction on another network, a hash that is not one, or an RPC that would
                        not answer just now.
                      </div>
                    ) : !b.succeeded ? (
                      <div className="note warn">
                        The transaction this company named was sent by{" "}
                        <span className="mono">{short(b.bidder)}</span> and reverted, so it
                        committed nothing. The record is left unmatched rather than attributed to
                        that address.
                      </div>
                    ) : !b.sentToRegistry ? (
                      <div className="note warn">
                        The transaction this company named was sent by{" "}
                        <span className="mono">{short(b.bidder)}</span> to a contract other than
                        this tender's registry, so it says nothing about a bid here.
                      </div>
                    ) : null}
                  </div>
                ))
              )}
              {/*
                THE JOIN IS THE BIDDER'S OWN CLAIM AND THE PAGE SAYS SO. It resolves on the chain
                rather than in this database, which is what keeps `orgWallet.ts`'s rule intact: no
                reverse address-to-company index exists, so no wallet is discoverable through a
                tender its owner did not bid on. What a buyer gets is the bidder's statement about
                which transaction was theirs, checkable by following it.
              */}
              <div className="note">
                Each record names the transaction that carried its commitment, and the address above
                is that transaction's own sender — read from the chain, not from this workspace.
                Nothing here proves who bid: it is what the bidding company recorded about itself
                when it bid, and the hash is public so you can follow it. A company's name is not
                shown because this surface is keyed to the organisation that bid and not to a
                directory listing.
              </div>
            </div>
          )}
        </div>

        <div className="right">
          {shows("timetable") && (
            <div className="panel">
              <div className="head">
                Timetable<span className="hint">the chain's clock</span>
              </div>
              <div className="kv">
                <span>Bidding closed</span>
                <b>
                  {instant(o.bidDeadline)}
                  {o.chainNow < o.bidDeadline && (
                    <span className="hint"> · {countdown(o.bidDeadline, o.chainNow)} left</span>
                  )}
                </b>
              </div>
              <div className="kv">
                <span>Reveal closes</span>
                <b>
                  {instant(o.revealDeadline)}
                  {o.chainNow < o.revealDeadline && (
                    <span className="hint"> · {countdown(o.revealDeadline, o.chainNow)} left</span>
                  )}
                </b>
              </div>
              <div className="kv">
                <span>Award deadline</span>
                <b>
                  {instant(o.awardDeadline)}
                  {o.chainNow < o.awardDeadline && (
                    <span className="hint"> · {countdown(o.awardDeadline, o.chainNow)} left</span>
                  )}
                </b>
              </div>
              <div className="note">
                Measured against the chain's own latest block, {instant(o.chainNow)}, and not
                against this server's clock. The contract derives the phase from{" "}
                <span className="mono">block.timestamp</span>, so a countdown taken from anywhere
                else disagrees with it by whatever the drift is — and the only minute that matters
                is the one either side of a deadline.
              </div>
            </div>
          )}

          {shows("sealed-count") && (
            <div className="panel">
              <div className="head">
                Sealed<span className="hint">counted, not read</span>
              </div>
              <div className="kv">
                <span>Commitments</span>
                <b className="num">{o.commitCount}</b>
              </div>
              <div className="kv">
                <span>Opened</span>
                <b className="num">{o.revealCount}</b>
              </div>
              <div className="kv">
                <span>Deposit each</span>
                <b>{usdc(o.depositAmount)}</b>
              </div>
            </div>
          )}

          {shows("no-award-reason") && (
            <div className="panel">
              <div className="head">
                Why no award<span className="hint">the policy's own test</span>
              </div>
              <div className="kv">
                <span>Bids opened</span>
                <b className="num">{o.revealCount}</b>
              </div>
              <div className="kv">
                <span>Policy minimum</span>
                <b className="num">{o.minRevealedBids ?? "unreadable"}</b>
              </div>
              <div className="note">
                {o.minRevealedBids === null
                  ? "The policy's minimum could not be read just now, so this page does not say whether the award was refused for that reason."
                  : o.revealCount < o.minRevealedBids
                    ? `Fewer bids were opened than policy requires, so the registry refuses an award from anyone — including you. A bidder who sealed a price and never opened it is counted as a commitment and not as a bid.`
                    : "Enough bids were opened to award; the award deadline passed without one being made."}
              </div>
            </div>
          )}

          {offers("evaluate") && (
            <div className="panel">
              <div className="head">
                Score the bids<span className="hint">needed before awarding</span>
              </div>
              <RequestEvaluation requestId={request.id} />
            </div>
          )}

          {/*
            THE AWARD IS STAGED AND NO LONGER A BUTTON. `RFQRegistry.award()` decides, binds and pays
            in one transaction, so on chain there is no moment between "we have chosen" and "the
            money has moved" — the research names that conflation as the defect and the chain already
            holds the cure, because `award()` refuses without an anchored AWARD_RECOMMENDATION for
            exactly this winner. Nothing used the first half.

            So this panel walks the sequence instead: declare the standstill, record a named
            scenario, send every participant their assessment summary, announce the decision — which
            is the commitment moment, not the award — answer any objection, and then send the
            transaction. `AwardTender` still exists and is rendered by that panel, at the one point
            where the record says there is nothing left to refuse.

            IT IS RENDERED IN THE AWARD PHASE AND AFTERWARDS. `offers("award")` is false once a
            tender reads Awarded, and the staged decision still has a final state to show and a
            delivery to link to — so the condition is the phase, not the offer.
          */}
          {(o.phase === "Award" || o.phase === "Awarded") && (
            <AwardStagingPanel
              userId={userId}
              orgId={orgId}
              orgSegment={orgSegment}
              requestId={request.id}
              isOwner={true}
              tender={{
                rfqId: o.rfqId.toString(),
                registry: o.registry,
                buyer: o.buyer,
                rubricHash: o.rubricHash,
                awardDeadline: o.awardDeadline,
                chainNow: o.chainNow,
                recommendation:
                  rec === "winner" && o.evaluation.winner && o.evaluation.payloadHash
                    ? {
                        winner: o.evaluation.winner,
                        evaluationHash: o.evaluation.payloadHash,
                        price: o.evaluation.memo?.decision?.amount ?? "0",
                        tx: o.evaluation.tx ?? null,
                      }
                    : null,
              }}
            />
          )}

          {offers("close-no-award") && (
            <div className="panel">
              <div className="head">
                Close with no award<span className="hint">releases the escrow</span>
              </div>
              <CloseNoAward rfqId={o.rfqId.toString()} registry={o.registry} />
            </div>
          )}

          {offers("cancel-tender") && (
            <div className="panel">
              <div className="head">
                Withdraw this tender<span className="hint">while nothing is sealed</span>
              </div>
              <CancelTender
                rfqId={o.rfqId.toString()}
                registry={o.registry}
                buyer={o.buyer}
                budget={formatUnits(o.budget, 6)}
                stake={formatUnits(o.buyerStake, 6)}
              />
            </div>
          )}

          {offers("settle-deposits") && (
            <div className="panel">
              <div className="head">
                Settle the deposits
                <span className="hint">
                  {held.length} held · {usdc(o.depositAmount)} each
                </span>
              </div>
              <SettleDeposits
                rfqId={o.rfqId.toString()}
                registry={o.registry}
                held={held.map((b) => ({ bidder: b.bidder, revealed: b.revealed }))}
              />
            </div>
          )}

          {shows("deposits") && (
            <div className="panel">
              <div className="head">
                Deposits<span className="hint">where each one went</span>
              </div>
              {o.bids.length === 0 ? (
                <div className="note">No bid was found, so there is no deposit to account for.</div>
              ) : (
                o.bids.map((b) => (
                  <div className="kv" key={b.bidder}>
                    <span className="mono">{short(b.bidder)}</span>
                    <b>{b.deposit}</b>
                  </div>
                ))
              )}
              <div className="note">
                <b>Refunded</b> went back to a bidder who opened their bid. <b>Forfeited</b> went to
                you from one who sealed a price and never opened it. <b>RolledOver</b> is the
                winner's, which became their performance stake at the award. <b>Held</b> is still
                with the registry and has moved nowhere.
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

/**
 * A bid's price, or the honest absence of one.
 *
 * SEPARATE FROM THE TABLE because the rule is not obvious and is easy to get wrong in a template:
 * an unopened bid's stored price is zero, and rendering it as `0.00 USDC` presents the cheapest
 * possible offer where there is no offer at all. On an RFP the proposal hash is part of the bid, so
 * a bid that carries one says so — a price alone is not what was tendered.
 */
function bidPrice(b: OpenedBid, requiresProposal: boolean) {
  if (!b.revealed) return <span className="muted">sealed · {short(b.commitHash)}</span>;
  const hasProposal = b.proposalHash !== `0x${"00".repeat(32)}`;
  return (
    <>
      <b>{usdc(b.price)}</b>
      {requiresProposal && (
        <span className="hint">
          {" "}
          · {hasProposal ? `proposal ${short(b.proposalHash)}` : "no proposal"}
        </span>
      )}
    </>
  );
}
