import {
  ConfirmReceipt,
  ExtendDelivery,
  Permissionless,
  RaiseDispute,
  ReviewMilestone,
  SubmitDelivery,
  WithdrawCredit,
} from "@/components/workspace/DeliveryControls";
import { countdown } from "@/lib/rfq";
import { milestoneGross, readDelivery } from "@/lib/v2/delivery";
import { type DeliveryOffer, type DeliveryShow, deliveryPlan } from "@/lib/v2/deliveryPlan";
import { tenderExplorer } from "@/lib/v2/publishLinks";
import { requireOrg } from "@/lib/v2/tenant";
import { getRequest } from "@sealedrfq/db/workspace";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatUnits } from "viem";

export const dynamic = "force-dynamic";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;
const instant = (unix: number) =>
  unix === 0 ? "—" : `${new Date(unix * 1000).toISOString().slice(0, 19).replace("T", " ")}Z`;
const span = (seconds: number) =>
  seconds === 0
    ? "none"
    : seconds % 86_400 === 0
      ? `${seconds / 86_400}d`
      : `${(seconds / 3600).toFixed(1)}h`;

/**
 * The engagement: what happens after the award, and the only surface from which it can be moved on.
 *
 * WHY IT IS A PAGE OF ITS OWN. The opening is a decision taken once against figures that are
 * readable for a few hours. This is a relationship that runs for the length of a contract — one
 * ERC-8183 job per milestone, each with a delivery deadline, an acknowledgement, an inspection
 * window, and a dispute window behind it. It has two parties who are each other's counterparty, and
 * neither of them is the audience for the other's panel. Before this page existed, `getEngagement`
 * and `getJob` had no caller in the application at all: an awarded tender stopped being visible at
 * the moment the money actually started to move, and a supplier who had delivered could only be
 * paid through a block explorer.
 *
 * BOTH SIDES SEE IT, AND THAT IS FORCED BY THE SCHEMA RATHER THAN CHOSEN. The workspace cannot tell
 * which participating organisation is the supplier: the engagement names a wallet, and resolving a
 * wallet to a company would need the reverse lookup `orgWallet.ts` refuses to hold. So the gate is
 * participation in the request — the same gate the bid page uses — and the division of labour is
 * that the ORGANISATION decides what is offered while the connected WALLET decides what the
 * contract will accept. Each control says which account it needs and names the one connected.
 *
 * NOTHING HERE IS A NEW DISCLOSURE. The award price, the winner, both stakes and the next-cheapest
 * revealed bid are all public views on the registry, so a participant reading this learns nothing
 * the chain does not already publish. The opened prices of losing bids — the one genuinely
 * sensitive thing in this system — are on the opening page, which is the buyer's alone.
 *
 * WHAT IS SHOWN AND OFFERED IS NOT DECIDED HERE. `deliveryPlan` answers that from the engagement
 * status, the ERC-8183 job's status and the chain's clock, because "Active" covers awaiting
 * delivery, delivered-and-waiting, and a window that closed with nothing in it — three states that
 * offer disjoint controls to opposite parties.
 */
export default async function DeliveryPage({
  params,
}: {
  params: Promise<{ org: string; id: string }>;
}) {
  const { org, id } = await params;
  const { userId, orgId, orgSegment } = await requireOrg(org);

  // Absent rather than refused, the rule this application keeps everywhere: a request you were not
  // invited to is indistinguishable from one that does not exist, or the id becomes an oracle.
  const request = await getRequest(userId, orgId, id);
  if (!request) notFound();

  const side = request.org_id === orgId ? "buyer" : "supplier";
  const read = await readDelivery(userId, orgId, id);

  const head = (
    <section className="desk-head">
      <h2 className="section-title">Delivery · {request.title}</h2>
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
            Nothing to deliver against<span className="hint">read from the chain</span>
          </div>
          <div className="note">{read.say}</div>
        </div>
      </>
    );
  }

  const d = read.delivery;
  const credit = side === "buyer" ? d.buyerCredit : d.supplierCredit;
  const plan = deliveryPlan({
    status: d.status,
    jobStatus: d.job?.status ?? null,
    milestoneCount: d.milestoneCount,
    currentMilestone: d.currentMilestone,
    deliveryDeadline: d.deliveryDeadline,
    submittedAt: d.submittedAt,
    receivedAt: d.receivedAt,
    releasesAt: d.releasesAt,
    disputeDeadline: d.disputeDeadline,
    jobExpiresAt: d.job?.expiredAt ?? 0,
    transitWindow: d.transitWindow,
    chainNow: d.chainNow,
    side,
    hasCredit: credit > 0n,
  });
  const explorer = tenderExplorer(d.link);
  const shows = (s: DeliveryShow) => plan.shows.includes(s);
  const offers = (s: DeliveryOffer) => plan.offers.includes(s);
  const current = `milestone ${d.currentMilestone + 1}`;
  /*
   * The cap `extendDelivery` enforces, computed the way the contract computes it: the job has to
   * outlive the new deadline plus a full transit and inspection, or the supplier would be given
   * time to deliver into a job that expires before they can be paid. Subtracting ONE acceptance
   * window and not two is the contract's own arithmetic — the second was grace for somebody to call
   * `autoRelease`, and spending it on the extension is the trade the buyer is making. The comment
   * on `extendDelivery` records that subtracting both made every extension impossible.
   */
  const latestDeadline = d.job
    ? d.job.expiredAt - d.transitWindow - d.acceptanceWindow
    : d.deliveryDeadline;

  return (
    <>
      {head}

      <div className="panel">
        <div className="head">
          {plan.heading}
          <span className={`badge e-${d.status.toLowerCase()}`}>{d.status}</span>
          <span className="hint">
            RFQ {d.rfqId.toString()} · you are the {side}
          </span>
        </div>
        <div className="note">{plan.say}</div>
        {/*
          THE JOB IS WHERE THIS MILESTONE'S MONEY IS, so a job that could not be read is said out
          loud rather than left to be inferred from a missing panel: without it this page cannot
          tell whether the escrow has expired, which decides whether `settleExpired` is offered.
        */}
        {d.status === "Active" && d.currentJobId !== 0n && d.job === null && (
          <div className="note warn">
            The escrow job behind this milestone (id {d.currentJobId.toString()}) could not be read
            from the ERC-8183 instance at <span className="mono">{short(d.acp)}</span>. Its expiry
            is what decides whether this engagement can be settled for expiry, and it is also the
            cap on how far a delivery deadline can be extended — so both of those controls are
            withheld rather than offered against a figure nobody could read. Nothing is wrong with
            the engagement itself: every figure below came from the adapter.
          </div>
        )}
      </div>

      <div className="grid">
        <div className="col">
          {shows("milestones") && (
            <div className="panel">
              <div className="head">
                Milestones
                <span className="hint">
                  {d.milestoneCount === 0
                    ? "none"
                    : `${Math.min(d.currentMilestone + 1, d.milestoneCount)} of ${d.milestoneCount} open`}
                </span>
              </div>
              {d.milestoneBps.length === 0 ? (
                <div className="note">
                  This engagement has no milestone schedule, which means it was never started: the
                  adapter refuses terms with an empty schedule.
                </div>
              ) : (
                <table className="ledger">
                  <thead>
                    <tr>
                      <th>Milestone</th>
                      <th>Share</th>
                      <th>Gross</th>
                      <th>Retention</th>
                      <th>State</th>
                      <th>Invoice</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.milestoneBps.map((bps, i) => {
                      const gross = milestoneGross(d.price, d.milestoneBps, i);
                      const retention = (gross * BigInt(d.retentionBps)) / 10_000n;
                      const state =
                        d.status === "Completed" || i < d.currentMilestone
                          ? "accepted"
                          : i > d.currentMilestone
                            ? "not yet opened"
                            : d.status === "Active"
                              ? d.submittedAt === 0
                                ? "open, awaiting delivery"
                                : "delivered"
                              : d.status.toLowerCase();
                      return (
                        /*
                         * THE POSITION IS THE IDENTITY HERE, which is the one case an index key is
                         * correct for. `startEngagement` writes the schedule once and nothing can
                         * reorder it, insert into it or remove from it — and a schedule may
                         * legitimately repeat a share, so two 2500bps milestones have nothing else
                         * to tell them apart. "Milestone 2 of 4" is what the contract, the job
                         * description and the supplier all call it.
                         */
                        // biome-ignore lint/suspicious/noArrayIndexKey: the milestone's index IS its identity; the schedule is immutable from startEngagement.
                        <tr key={`m${i}`}>
                          <td>
                            <b>{i + 1}</b>
                            {i === d.currentMilestone && d.status === "Active" && (
                              <span className="badge badge-inline e-active">open</span>
                            )}
                          </td>
                          <td>{(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%</td>
                          <td>{usdc(gross)}</td>
                          <td>{usdc(retention)}</td>
                          <td>{state}</td>
                          {/*
                           * ONLY THE DELIVERED MILESTONE HAS ONE, and the empty cells are the
                           * honest answer rather than a missing feature. An invoice is dated from
                           * the delivery it bills for; the adapter keeps `submittedAt` for the
                           * open milestone only and no history, so an earlier milestone's date is
                           * not in contract state. The route refuses those rather than inventing
                           * a date, and a link that leads to a refusal is worse than no link.
                           */}
                          <td>
                            {i === d.currentMilestone && d.submittedAt !== 0 ? (
                              <Link
                                href={`/app/${orgSegment}/requests/${id}/delivery/invoice/${i + 1}`}
                                prefetch={false}
                              >
                                invoice
                              </Link>
                            ) : (
                              <span className="hint">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <div className="note">
                Each milestone is opened as its own escrowed job, one at a time and only when the
                one before it has been accepted — so the supplier is never asked to fund work the
                buyer has not yet paid for, and the buyer never escrows more than one milestone at a
                time. The last milestone takes the remainder of the price rather than its own
                percentage, so integer division across the schedule cannot leave money stranded.
                Retention is held back from every milestone and released only at the final
                acceptance.
              </div>
            </div>
          )}

          {shows("deliverable") && (
            <div className="panel">
              <div className="head">
                What was delivered<span className="hint">a commitment, not the thing</span>
              </div>
              <div className="kv">
                <span>Deliverable hash</span>
                <b className="mono">{d.deliverable}</b>
              </div>
              <div className="kv">
                <span>Submitted</span>
                <b>{instant(d.submittedAt)}</b>
              </div>
              {d.job && (
                <div className="kv">
                  <span>Escrow job</span>
                  <b className="mono">
                    {d.job.description} · #{d.job.id.toString()} · {d.job.status}
                  </b>
                </div>
              )}
              <div className="note">
                The chain holds 32 bytes and never the deliverable itself. That hash is what either
                party produces later to show what was handed over: the supplier keeps the file, the
                buyer keeps what they received, and the two agree or they do not. Nothing in this
                application uploaded it, and nothing here can produce it from the hash.
              </div>
            </div>
          )}

          {shows("outcome") && (
            <div className="panel">
              <div className="head">
                How it ended<span className="hint">as the adapter recorded it</span>
              </div>
              <div className="kv">
                <span>Status</span>
                <b>{d.status}</b>
              </div>
              <div className="kv">
                <span>Contract price</span>
                <b>{usdc(d.price)}</b>
              </div>
              <div className="kv">
                <span>Credited to the supplier, unclaimed</span>
                <b>{usdc(d.supplierCredit)}</b>
              </div>
              <div className="kv">
                <span>Credited to the buyer, unclaimed</span>
                <b>{usdc(d.buyerCredit)}</b>
              </div>
              <div className="note">
                These two figures are what each side has not yet withdrawn, and not what each side
                was paid in total: a withdrawal zeroes the credit without leaving a trace in it. The
                full history of who was credited what is in the adapter's own{" "}
                <span className="mono">Credited</span> and <span className="mono">Withdrawn</span>{" "}
                events.
              </div>
            </div>
          )}
        </div>

        <div className="right">
          {shows("clock") && (
            <div className="panel">
              <div className="head">
                Deadlines<span className="hint">the chain's clock</span>
              </div>
              <div className="kv">
                <span>Delivery due</span>
                <b>
                  {instant(d.deliveryDeadline)}
                  {d.chainNow < d.deliveryDeadline && (
                    <span className="hint">
                      {" "}
                      · {countdown(d.deliveryDeadline, d.chainNow)} left
                    </span>
                  )}
                </b>
              </div>
              <div className="kv">
                <span>Submitted</span>
                <b>{instant(d.submittedAt)}</b>
              </div>
              <div className="kv">
                <span>Receipt confirmed</span>
                <b>{d.receivedAt === 0 ? "not acknowledged" : instant(d.receivedAt)}</b>
              </div>
              <div className="kv">
                <span>Payment releases without the buyer</span>
                <b>
                  {instant(d.releasesAt)}
                  {d.releasesAt > 0 && d.chainNow < d.releasesAt && (
                    <span className="hint"> · {countdown(d.releasesAt, d.chainNow)} left</span>
                  )}
                </b>
              </div>
              {d.disputeDeadline > 0 && (
                <div className="kv">
                  <span>Dispute window closes</span>
                  <b>
                    {instant(d.disputeDeadline)}
                    {d.chainNow < d.disputeDeadline && (
                      <span className="hint">
                        {" "}
                        · {countdown(d.disputeDeadline, d.chainNow)} left
                      </span>
                    )}
                  </b>
                </div>
              )}
              {d.job && (
                <div className="kv">
                  <span>Escrow job expires</span>
                  <b>{instant(d.job.expiredAt)}</b>
                </div>
              )}
              <div className="kv">
                <span>Windows · delivery, transit, inspection</span>
                <b>
                  {span(d.deliveryWindow)} · {span(d.transitWindow)} · {span(d.acceptanceWindow)}
                </b>
              </div>
              <div className="note">
                Measured against the chain's own latest block, {instant(d.chainNow)}. The release
                time is the inspection window counted from the buyer's acknowledgement, or — if they
                never give one — from the submission plus the transit allowance, as though the goods
                had arrived on the last day they plausibly could. That is what stops silence from
                withholding a payment.
                {d.transitWindow === 0 &&
                  " This engagement has no transit allowance, which is what a deliverable handed over as a file looks like: the inspection window runs from the submission itself."}
              </div>
            </div>
          )}

          {shows("money") && (
            <div className="panel">
              <div className="head">
                The escrow<span className="hint">what is held where</span>
              </div>
              <div className="kv">
                <span>Contract price</span>
                <b>{usdc(d.price)}</b>
              </div>
              <div className="kv">
                <span>Opened so far</span>
                <b>{usdc(d.allocated)}</b>
              </div>
              <div className="kv">
                <span>In the open milestone's job</span>
                <b>{usdc(d.currentJobBudget)}</b>
              </div>
              <div className="kv">
                <span>Retention held</span>
                <b>
                  {usdc(d.retentionHeld)}
                  <span className="hint"> · {(d.retentionBps / 100).toFixed(2)}%</span>
                </b>
              </div>
              <div className="kv">
                <span>Buyer's stake</span>
                <b>{usdc(d.buyerStake)}</b>
              </div>
              <div className="kv">
                <span>Supplier's performance stake</span>
                <b>{usdc(d.performanceStake)}</b>
              </div>
              <div className="kv">
                <span>Measured re-procurement cost</span>
                <b>{d.excessCost === 0n ? "not measured" : usdc(d.excessCost)}</b>
              </div>
              <div className="note">
                If the supplier never delivers, the performance stake and the retention earned on
                milestones already accepted are available to cover the buyer's actual loss — taken
                as what re-procuring would have cost above this award, from the next cheapest opened
                bid — and whatever is left over goes back to the supplier. A stake here is security
                against a loss and not a penalty.
                {d.excessCost === 0n &&
                  " No cheaper alternative existed to measure against on this tender, and the contract reads that as no cap: an abandonment would apply the whole amount at risk."}
              </div>
            </div>
          )}

          {shows("credits") && (
            <div className="panel">
              <div className="head">
                Credited, unclaimed<span className="hint">pull, never push</span>
              </div>
              <div className="kv">
                <span>Yours</span>
                <b>{usdc(credit)}</b>
              </div>
              <div className="kv">
                <span>{side === "buyer" ? "The supplier's" : "The buyer's"}</span>
                <b>{usdc(side === "buyer" ? d.supplierCredit : d.buyerCredit)}</b>
              </div>
              <div className="note">
                The adapter never force-sends money: everything decided is credited and its owner
                withdraws it. That is deliberate — a recipient the settlement token refuses would
                otherwise be able to brick a milestone for everybody — and it means a figure sitting
                here is money already yours that nobody has asked for yet.
              </div>
            </div>
          )}

          {offers("submit") && d.job && (
            <div className="panel">
              <div className="head">
                Deliver {current}
                <span className="hint">hashed in your browser</span>
              </div>
              <SubmitDelivery
                jobId={d.job.id.toString()}
                acp={d.acp}
                supplier={d.supplier}
                deadline={d.deliveryDeadline}
              />
            </div>
          )}

          {offers("confirm-receipt") && (
            <div className="panel">
              <div className="head">
                The goods arrived<span className="hint">starts your inspection</span>
              </div>
              <ConfirmReceipt rfqId={d.rfqId.toString()} adapter={d.adapter} buyer={d.buyer} />
            </div>
          )}

          {offers("accept") && (
            <div className="panel">
              <div className="head">
                Review {current}
                <span className="hint">your decision, recorded</span>
              </div>
              <ReviewMilestone
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                buyer={d.buyer}
                milestone={current}
                amount={formatUnits(d.currentJobBudget, 6)}
              />
            </div>
          )}

          {/*
            GATED ON THE JOB AS WELL AS ON THE PLAN. `extendDelivery` is capped at the job's expiry
            less a transit and an inspection window, so without the job there is no cap to compute —
            and the control's own "no room to extend" sentence would then blame a job expiry that
            was never read. The warning at the top of the page is what says so instead.
          */}
          {offers("extend-delivery") && d.job && (
            <div className="panel">
              <div className="head">
                Give more time<span className="hint">before the deadline passes</span>
              </div>
              <ExtendDelivery
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                buyer={d.buyer}
                deadline={d.deliveryDeadline}
                latest={latestDeadline}
              />
            </div>
          )}

          {offers("auto-release") && (
            <div className="panel">
              <div className="head">
                Release the payment<span className="hint">anyone may send this</span>
              </div>
              <Permissionless
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                action="autoRelease"
                label="Release this milestone"
                busyLabel="Releasing…"
                explain={
                  "The inspection window has run out with no answer from the buyer, so this is " +
                  "permissionless — the supplier does not need them to send it. It records the " +
                  "release as automatic rather than as anybody's decision."
                }
                done={
                  "Released. The milestone has been credited to the supplier, less the retention " +
                  "held to the end, and the engagement has moved to the next milestone — or, if " +
                  "that was the last, the retention and both stakes have settled."
                }
              />
            </div>
          )}

          {offers("settle-expired") && (
            <div className="panel">
              <div className="head">
                Settle the expiry<span className="hint">anyone may send this</span>
              </div>
              <Permissionless
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                action="settleExpired"
                label={d.submittedAt === 0 ? "Abandon this engagement" : "Settle and pay out"}
                busyLabel="Settling…"
                explain={
                  d.submittedAt === 0
                    ? "Nothing was delivered inside the window, so this abandons the engagement: " +
                      "the unearned money and the buyer's stake go back to the buyer, and the " +
                      "supplier's stake covers the buyer's measured loss with any surplus " +
                      "returned. Permissionless, so neither side waits on the other."
                    : "The work was delivered and the escrow job outlived its own expiry without " +
                      "being reviewed. Settling pays the supplier for it anyway — delivered work " +
                      "is not forfeited because nobody pressed a button in time."
                }
                done={
                  d.submittedAt === 0
                    ? "Settled. The engagement is abandoned and both sides have been credited " +
                      "what the contract decided they are owed."
                    : "Settled. The delivered milestone has been credited to the supplier and the " +
                      "engagement has moved on."
                }
              />
            </div>
          )}

          {offers("raise-dispute") && (
            <div className="panel">
              <div className="head">
                Contest the rejection<span className="hint">yours alone</span>
              </div>
              <RaiseDispute
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                supplier={d.supplier}
                deadline={d.disputeDeadline}
              />
            </div>
          )}

          {offers("finalize-rejection") && (
            <div className="panel">
              <div className="head">
                Finalise the rejection<span className="hint">anyone may send this</span>
              </div>
              <Permissionless
                rfqId={d.rfqId.toString()}
                adapter={d.adapter}
                action="finalizeRejection"
                label="Finalise and pay the buyer"
                busyLabel="Finalising…"
                explain={
                  "The dispute window closed without the supplier escalating, so the outcome is " +
                  "already settled and only the transaction is outstanding. It credits the buyer " +
                  "with everything still escrowed on this engagement."
                }
                done={
                  "Finalised. Everything that was still escrowed — the milestone, both stakes and " +
                  "the retention — has been credited to the buyer."
                }
              />
            </div>
          )}

          {offers("withdraw") && (
            <div className="panel">
              <div className="head">
                Withdraw your credit<span className="hint">{usdc(credit)}</span>
              </div>
              <WithdrawCredit adapter={d.adapter} amount={formatUnits(credit, 6)} />
            </div>
          )}

          <div className="panel">
            <div className="head">
              The contracts<span className="hint">read live</span>
            </div>
            <div className="kv">
              <span>Settlement adapter</span>
              <b className="mono">
                {explorer ? (
                  <a href={explorer.addressUrl(d.adapter)} target="_blank" rel="noreferrer">
                    {short(d.adapter)} ↗
                  </a>
                ) : (
                  short(d.adapter)
                )}
              </b>
            </div>
            <div className="kv">
              <span>Job escrow (ERC-8183)</span>
              <b className="mono">
                {explorer ? (
                  <a href={explorer.addressUrl(d.acp)} target="_blank" rel="noreferrer">
                    {short(d.acp)} ↗
                  </a>
                ) : (
                  short(d.acp)
                )}
              </b>
            </div>
            {/*
              THE PARTIES ONLY WHEN THERE ARE PARTIES. `getEngagement` answers a ZEROED STRUCT for a
              tender that was never awarded — not a revert — so rendering these unconditionally
              prints `0x00000000…000000` under the word "Buyer", which reads as an address rather
              than as an absence. Every zero in that struct has the same trap in it, which is why
              the plan shows no figures at all in the None state.
            */}
            {d.status !== "None" && (
              <>
                <div className="kv">
                  <span>Buyer</span>
                  <b className="mono">{short(d.buyer)}</b>
                </div>
                <div className="kv">
                  <span>Supplier</span>
                  <b className="mono">{short(d.supplier)}</b>
                </div>
              </>
            )}
            <div className="note">
              The adapter's address was read from the registry this tender was published to, and the
              job escrow's from the adapter — not from this build's deployment file. A tender
              awarded through one adapter is not settled through another, so asking the contracts
              makes a stale deployment record a visible mismatch instead of a page about the wrong
              escrow.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
