import { AwardTender } from "@/components/workspace/AwardControls";
import {
  AbandonDecision,
  AddScenario,
  AnnounceDecision,
  AnswerObjection,
  DeclareStandstill,
  RaiseObjection,
  SendSummary,
  SignOff,
} from "@/components/workspace/AwardStaging";
import { countdown } from "@/lib/rfq";
import { awaitingSummary, awardBlockedBecause, awardStaging, decisionDetail } from "@sealedrfq/db";
import Link from "next/link";
import type { Hex } from "viem";
import { formatUnits } from "viem";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
const usdc = (v: string) => `${formatUnits(BigInt(v), 6)} USDC`;
const instant = (iso: string) => `${iso.slice(0, 19).replace("T", " ")}Z`;

/**
 * The award, staged, on the buyer's own opening page.
 *
 * WHY A COMPONENT AND NOT MORE OF THE PAGE. This reads four things the opening does not otherwise
 * need and renders a sequence rather than a panel — the stage it shows depends on what has already
 * been recorded, so the alternative is four more reads and a five-branch conditional inside a page
 * that already has twelve sections. A server component is the cheap way to keep that whole subject
 * in one file.
 *
 * THE SEQUENCE IT WALKS, which is the substance of sub-project 3:
 *
 *   declare the standstill  → the period between deciding and binding, disclosed on the notice
 *   record a scenario       → a named candidate award; several may exist, nothing is committed
 *   send the summaries      → each participant's scoring, BEFORE the notice, which the database gates
 *   announce the decision   → draft → pending. The commitment moment. The standstill starts.
 *   answer any objection    → required before the award is sent; the clock does not pause for it
 *   send the award          → pending → final. Execution, not decision.
 *
 * THE LIMIT, SHOWN WHEREVER A CONTROL IS. `award()` authorises on `msg.sender == r.buyer ||
 * hasRole(AWARDER)` and knows nothing about any of this, so a buyer holding the private key can
 * award on day one. Every refusal here is the application's own, and none of the copy implies
 * otherwise.
 */
export async function AwardStagingPanel({
  userId,
  orgId,
  orgSegment,
  requestId,
  isOwner,
  tender,
}: {
  userId: string;
  orgId: string;
  orgSegment: string;
  requestId: string;
  isOwner: boolean;
  /**
   * The live tender facts the OWNER's half needs: the addresses and hashes an award is sent with,
   * and the clock a standstill has to fit inside.
   *
   * OPTIONAL BECAUSE THE PARTICIPANT'S HALF READS NONE OF THEM. A bidder sees the announced
   * decision, their own summary and the objection control; it needs no registry address, no rubric
   * hash and no award deadline. Requiring them would make the participant's call site invent `"0x"`
   * placeholders for fields nothing reads — values that look like data and are not, which is exactly
   * the kind of filler a later reader takes for a real address.
   */
  tender?: {
    rfqId: string;
    registry: Hex;
    buyer: Hex;
    rubricHash: Hex;
    awardDeadline: number;
    chainNow: number;
    /** The evaluation's recommendation, where it names a winner with an anchored hash. */
    recommendation: { winner: Hex; evaluationHash: Hex; price: string; tx: string | null } | null;
  };
}) {
  const staging = await awardStaging(userId, orgId, requestId);
  // The partial unique index means at most one of these exists.
  const live = staging.decisions.find((d) => d.state === "pending" || d.state === "final") ?? null;
  const drafts = staging.decisions.filter((d) => d.state === "draft");
  const abandoned = staging.decisions.filter((d) => d.state === "abandoned");

  const detail = live ? await decisionDetail(userId, orgId, live.id) : null;
  const blocked =
    live?.state === "pending" ? await awardBlockedBecause(userId, orgId, live.id) : null;
  // Per draft, because the announcement is gated on it and a buyer needs to know WHO is missing
  // rather than only that somebody is.
  const missing = await Promise.all(
    drafts.map(async (d) => ({
      decision: d,
      awaiting: await awaitingSummary(userId, orgId, d.id),
    })),
  );

  const standstillDays = Math.round((staging.standstillSeconds / 86_400) * 10) / 10;

  /*
   * A PARTICIPANT'S VIEW IS NOT A CUT-DOWN BUYER'S VIEW. They see the announced decision, their own
   * summary, and the one control that is theirs: the objection. They never see a draft — the
   * policies refuse it — so there is nothing here to hide by branching.
   */
  if (!isOwner) {
    if (!live || live.state !== "pending") return null;
    const mine = detail?.objections ?? [];
    return (
      <div className="panel">
        <div className="head">
          The decision
          <span className="hint">announced {instant(live.noticeSentAt ?? live.decidedAt)}</span>
        </div>
        <div className="kv">
          <span>Recommended winner</span>
          <b className="mono">{live.winner === null ? "—" : short(live.winner)}</b>
        </div>
        {live.standstillEndsAt && (
          <div className="kv">
            <span>Standstill ends</span>
            <b>{instant(live.standstillEndsAt)}</b>
          </div>
        )}
        <div className="note">
          This decision has been announced and is not yet binding. Your assessment summary is the
          buyer's account of how your bid scored; if you think the decision is wrong, this window is
          when saying so is still cheap. The buyer must answer an objection before this application
          will send the award.
        </div>
        {mine.length > 0 ? (
          mine.map((o) => (
            <div key={o.id}>
              <div className="memo">{o.body}</div>
              <div className="note">
                {o.response === null
                  ? "Raised, and not yet answered. The buyer cannot send the award from this application until they answer it."
                  : `Answered ${instant(o.respondedAt ?? "")}: ${o.response}`}
              </div>
            </div>
          ))
        ) : (
          <RaiseObjection requestId={requestId} decisionId={live.id} />
        )}
      </div>
    );
  }

  // ─────────────────────────────── the buyer ───────────────────────────────

  // Every branch below sends a transaction or budgets against the chain's clock, so there is
  // nothing to render without the tender's own facts.
  if (!tender) return null;

  if (live?.state === "final") {
    return (
      <div className="panel">
        <div className="head">
          Awarded<span className="hint">{live.name}</span>
        </div>
        <div className="kv">
          <span>Decision announced</span>
          <b>{instant(live.noticeSentAt ?? live.decidedAt)}</b>
        </div>
        <div className="kv">
          <span>Award sent</span>
          <b className="mono">{live.awardTx === null ? "—" : short(live.awardTx)}</b>
        </div>
        <div className="note">
          The decision and the act are two records with two timestamps, which is the whole point of
          staging them: the recommendation was anchored, the participants were told, the standstill
          ran, and then the money moved. Nothing here can be rewritten.
        </div>
        <div className="panel-body">
          <Link className="btn" href={`/app/${orgSegment}/requests/${requestId}/delivery`}>
            Follow the delivery
          </Link>
        </div>
      </div>
    );
  }

  return (
    <>
      {live?.state === "pending" && (
        <div className="panel">
          <div className="head">
            Decision announced<span className="hint">{live.name}</span>
          </div>
          <div className="kv">
            <span>Recommended winner</span>
            <b className="mono">{live.winner === null ? "—" : short(live.winner)}</b>
          </div>
          <div className="kv">
            <span>At</span>
            <b>{live.price === null ? "—" : usdc(live.price)}</b>
          </div>
          <div className="kv">
            <span>Announced</span>
            <b>{instant(live.noticeSentAt ?? live.decidedAt)}</b>
          </div>
          {live.standstillEndsAt && (
            <div className="kv">
              <span>Standstill ends</span>
              <b>
                {instant(live.standstillEndsAt)}
                {Date.parse(live.standstillEndsAt) > Date.now() && (
                  <span className="hint">
                    {" "}
                    ·{" "}
                    {countdown(
                      Math.floor(Date.parse(live.standstillEndsAt) / 1000),
                      Math.floor(Date.now() / 1000),
                    )}{" "}
                    left
                  </span>
                )}
              </b>
            </div>
          )}
          <div className="kv">
            <span>Summaries sent</span>
            <b className="num">{detail?.summaries.length ?? 0}</b>
          </div>
          {blocked !== null && <div className="note warn">{blocked}</div>}

          {(detail?.objections ?? []).map((o) =>
            o.response === null ? (
              <div key={o.id}>
                <div className="head">
                  An objection<span className="hint">answer required</span>
                </div>
                <AnswerObjection requestId={requestId} objectionId={o.id} body={o.body} />
              </div>
            ) : (
              <div key={o.id} className="note">
                <b>Objection answered.</b> {o.body} — {o.response}
              </div>
            ),
          )}

          {/*
            THE AWARD, AND ONLY ONCE THE RECORD SAYS IT MAY BE SENT. `blocked` carries the
            standstill, the unanswered objection and the sign-off threshold; when it is null the
            application has nothing further to refuse and the transaction is the buyer's own.
          */}
          {blocked === null && live.winner && live.evaluationHash && (
            <AwardTender
              rfqId={tender.rfqId}
              registry={tender.registry}
              buyer={tender.buyer}
              winner={live.winner as Hex}
              evaluationHash={live.evaluationHash as Hex}
              rubricHash={tender.rubricHash}
              price={live.price === null ? "0" : formatUnits(BigInt(live.price), 6)}
              recordTo={{ requestId, decisionId: live.id }}
            />
          )}
          <AbandonDecision requestId={requestId} decisionId={live.id} />
        </div>
      )}

      {live === null && (
        <>
          <div className="panel">
            <div className="head">
              The standstill<span className="hint">declared, and disclosed</span>
            </div>
            <DeclareStandstill
              requestId={requestId}
              seconds={staging.standstillSeconds}
              awardDeadline={tender.awardDeadline}
              chainNow={tender.chainNow}
            />
          </div>

          {tender.recommendation !== null && drafts.length === 0 && (
            <div className="panel">
              <div className="head">
                Stage the award<span className="hint">a scenario, not a decision</span>
              </div>
              <AddScenario
                requestId={requestId}
                winner={tender.recommendation.winner}
                price={tender.recommendation.price}
                evaluationHash={tender.recommendation.evaluationHash}
                rubricHash={tender.rubricHash}
              />
            </div>
          )}

          {missing.map(({ decision, awaiting }) => (
            <div className="panel" key={decision.id}>
              <div className="head">
                {decision.name}
                <span className="hint">draft · {awaiting.length} summaries outstanding</span>
              </div>
              <div className="kv">
                <span>Winner</span>
                <b className="mono">{decision.winner === null ? "—" : short(decision.winner)}</b>
              </div>
              <div className="kv">
                <span>At</span>
                <b>{decision.price === null ? "—" : usdc(decision.price)}</b>
              </div>

              {awaiting.map((p) => (
                <SendSummary
                  key={p.orgId}
                  requestId={requestId}
                  decisionId={decision.id}
                  toOrgId={p.orgId}
                  name={p.name}
                />
              ))}

              <SignOff requestId={requestId} decisionId={decision.id} />
              <AnnounceDecision
                requestId={requestId}
                decisionId={decision.id}
                // The evaluator's own anchoring transaction, passed through as null when there is
                // none: the control withholds itself rather than announcing a decision whose award
                // the registry would refuse.
                recommendationTx={tender.recommendation?.tx ?? null}
                missing={awaiting.length}
                standstillDays={standstillDays}
              />
              <AbandonDecision requestId={requestId} decisionId={decision.id} />
            </div>
          ))}
        </>
      )}

      {abandoned.map((d) => (
        <div className="panel" key={d.id}>
          <div className="head">
            Not awarded<span className="hint">{d.name}</span>
          </div>
          <div className="note">{d.abandonedReason}</div>
          <div className="note">
            Recorded {instant(d.decidedAt)}. The chain will show only the absence of an award,
            reached by the award deadline passing — this is the only record of the decision behind
            it, and the participants are owed the same reasoning as if an award had been made.
          </div>
        </div>
      ))}
    </>
  );
}
