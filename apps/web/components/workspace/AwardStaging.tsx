"use client";

import {
  type StagingResult,
  abandonDecision,
  announceDecision,
  answerObjection,
  createScenario,
  declareStandstill,
  objectToDecision,
  sendAssessmentSummary,
  signDecision,
} from "@/app/app/[org]/requests/[id]/opening/stagingActions";
import { useState, useTransition } from "react";

/**
 * The award, staged, as a buyer and a bidder each meet it.
 *
 * WHAT THIS SURFACE IS FOR. `RFQRegistry.award()` decides, binds and pays in one transaction, so on
 * chain there is no moment between "we have chosen" and "the money has moved". The research names
 * that as the defect — "a single 'Awarded' state conflates two different events" — and the chain
 * already holds the cure: `award()` refuses without an anchored AWARD_RECOMMENDATION for exactly
 * this winner, so the recommendation and the award are already two timestamped acts. Nothing used
 * the first half. These controls are the first half.
 *
 * THE COMMITMENT MOMENT IS ANNOUNCING, NOT AWARDING. Up to the announcement a scenario is the
 * buyer's own thinking and several may exist. Announcing sends every participant their assessment
 * summary, publishes the decision to them, and starts the standstill — after which the decision is
 * a record and the award transaction is execution. Every control below says which side of that line
 * it is on.
 *
 * EVERY REFUSAL HERE IS THE APPLICATION'S OWN AND THE COPY SAYS SO. `award()` authorises on
 * `msg.sender == r.buyer || hasRole(AWARDER)` and knows nothing about a standstill, a sign-off or an
 * unanswered objection — a buyer holding the private key can award on day one. Claiming otherwise
 * would be claiming a dual-control guarantee this system cannot keep, which is the same honesty its
 * row-level-security claims carry everywhere else.
 */

/** A server action's answer, held so the reader sees what happened rather than a silent reload. */
function useStep() {
  const [pending, start] = useTransition();
  const [said, setSaid] = useState<string | null>(null);
  const run = (go: () => Promise<StagingResult>, done?: string) =>
    start(async () => {
      setSaid(null);
      const r = await go();
      setSaid(r.ok ? (done ?? null) : r.error);
    });
  return { pending, said, run, clear: () => setSaid(null) };
}

const Said = ({ said }: { said: string | null }) =>
  said === null ? null : <div className="note">{said}</div>;

/**
 * Declare the standstill, before anything is announced.
 *
 * THE CLOCK IT HAS TO FIT INSIDE IS SHOWN BESIDE IT, because getting this wrong does not delay an
 * award — it destroys the tender. `awardDeadline` is fixed on chain at publication and cannot move,
 * and past it `closeNoAward()` is permissionless: a standstill that overruns leaves the chosen
 * supplier's award unreachable and then irrevocably gone at a stranger's convenience. The
 * arithmetic stays the buyer's because only they know what margin they want for the transaction.
 */
export function DeclareStandstill({
  requestId,
  seconds,
  awardDeadline,
  chainNow,
}: {
  requestId: string;
  seconds: number;
  awardDeadline: number;
  chainNow: number;
}) {
  const { pending, said, run } = useStep();
  const [days, setDays] = useState(Math.round((seconds / 86_400) * 10) / 10);
  const left = Math.max(0, awardDeadline - chainNow);
  const fits = days * 86_400 <= left;

  return (
    <div className="panel-body">
      <label className="field">
        <span>Standstill, in days</span>
        <input
          type="number"
          min={0}
          max={30}
          step={0.5}
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        />
      </label>
      {!fits && (
        <div className="note warn">
          That is longer than the {(left / 86_400).toFixed(1)} days left before this tender's award
          deadline. A standstill that overruns does not delay the award — it ends the tender,
          because past the deadline anyone may close it with no award and release your escrow.
          Shorten it.
        </div>
      )}
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() =>
          run(
            () => declareStandstill(requestId, Math.round(days * 86_400)),
            days === 0
              ? "Recorded: no standstill. The staging still applies — the decision is announced before the award is sent — there is simply no wait between them."
              : `Recorded. Once a decision is announced, the award will not be sent from this application for ${days} days.`,
          )
        }
      >
        {pending ? "Recording…" : "Declare it"}
      </button>
      <span className="under-button">
        Zero is the default and this regime's own answer: it declares no statutory minimum, so the
        period is yours to set. It is disclosed on the notice, because every day of it holds your
        budget and every unsuccessful bidder's deposit — they cannot reclaim one until the award
        lands, so the people paying for the wait should be able to read its length.
      </span>
      <Said said={said} />
    </div>
  );
}

/** Record a candidate award from the evaluation. Several may exist and be compared. */
export function AddScenario({
  requestId,
  winner,
  price,
  evaluationHash,
  rubricHash,
}: {
  requestId: string;
  winner: string;
  price: string;
  evaluationHash: string;
  rubricHash: string;
}) {
  const { pending, said, run } = useStep();
  const [name, setName] = useState("lowest compliant bid");

  return (
    <div className="panel-body">
      <div className="kv">
        <span>Winner</span>
        <b className="mono">{winner}</b>
      </div>
      <div className="kv">
        <span>Against evaluation</span>
        <b className="mono">{`${evaluationHash.slice(0, 10)}…${evaluationHash.slice(-6)}`}</b>
      </div>
      <label className="field">
        <span>Name this scenario</span>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
      </label>
      <button
        type="button"
        className="btn"
        disabled={pending || name.trim() === ""}
        onClick={() =>
          run(
            () => createScenario(requestId, { name, winner, price, evaluationHash, rubricHash }),
            "Recorded as a draft. Nothing is announced and nothing is anchored by this: it is a candidate award you can compare against another.",
          )
        }
      >
        {pending ? "Recording…" : "Record this as a scenario"}
      </button>
      <span className="under-button">
        A scenario is named so that two of them can be compared. It commits you to nothing — the
        chain already lets several recommendations coexist, one per candidate winner, of which at
        most one can ever be awarded.
      </span>
      <Said said={said} />
    </div>
  );
}

/** One participant's assessment summary. The step that must come before the notice. */
export function SendSummary({
  requestId,
  decisionId,
  toOrgId,
  name,
}: {
  requestId: string;
  decisionId: string;
  toOrgId: string;
  name: string | null;
}) {
  const { pending, said, run } = useStep();
  const [body, setBody] = useState("");

  return (
    <div className="panel-body">
      <div className="kv">
        <span>To</span>
        <b>{name ?? "a participant whose name is not shared with you"}</b>
      </div>
      <label className="field">
        <span>What they are owed: the scoring, the findings, and why this bid did not win</span>
        <textarea
          rows={4}
          value={body}
          maxLength={8000}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Scored 61 of 100 against rubric v1. Two returnables were missing from the submission. Priced against pack version 1, superseded by addendum 1."
        />
      </label>
      <button
        type="button"
        className="btn"
        disabled={pending || body.trim() === ""}
        onClick={() =>
          run(
            () => sendAssessmentSummary(requestId, { decisionId, toOrgId, body }),
            "Sent, and recorded against this decision. It cannot be edited or withdrawn.",
          )
        }
      >
        {pending ? "Sending…" : "Send this summary"}
      </button>
      <span className="under-button">
        No price disclosure is needed here and none is expected: every revealed price is already on
        chain, so an unsuccessful bidder can see they were not the cheapest without your help. What
        they cannot see is the quality scoring and the compliance findings, which is this whole
        document.
      </span>
      <Said said={said} />
    </div>
  );
}

/** draft → pending. The irreversible step, and the one the summaries gate. */
export function AnnounceDecision({
  requestId,
  decisionId,
  recommendationTx,
  missing,
  standstillDays,
}: {
  requestId: string;
  decisionId: string;
  /**
   * The evaluator's own anchoring transaction, or null when this page could not establish one.
   *
   * NULL WITHHOLDS THE CONTROL RATHER THAN SENDING A PLACEHOLDER. `award()` refuses unless an
   * AWARD_RECOMMENDATION is anchored under exactly the hash it is given, so a decision announced
   * without a real anchoring transaction is a decision whose award will revert — and the
   * announcement is the one step that cannot be taken back.
   */
  recommendationTx: string | null;
  /** Participants with no summary yet. The database refuses the announcement while any remain. */
  missing: number;
  standstillDays: number;
}) {
  const { pending, said, run } = useStep();
  const [confirmed, setConfirmed] = useState(false);

  if (recommendationTx === null) {
    return (
      <div className="note warn">
        This page could not establish the transaction that anchored the recommendation, so the
        decision cannot be announced against it. The registry refuses an award whose recommendation
        is not anchored under exactly the hash it is given, and announcing is the step that cannot
        be taken back — so it is withheld rather than offered. Ask the evaluator to score the bids
        again, which anchors afresh.
      </div>
    );
  }

  if (missing > 0) {
    return (
      <div className="note warn">
        {missing} participant{missing === 1 ? "" : "s"} have not been sent their assessment summary.
        The summary reaches each bidder <em>before</em> the award notice and the standstill runs
        from the notice, so a summary that arrives afterwards is one nobody can act on. Send them
        and this control appears.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <label style={{ display: "block", margin: "14px 0" }}>
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />{" "}
        I am announcing this decision to every participant.
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={pending || !confirmed}
        onClick={() =>
          run(
            () => announceDecision(requestId, { decisionId, recommendationTx }),
            standstillDays > 0
              ? `Announced. The standstill is running and the award will not be sent from here for ${standstillDays} days. The decision is now a record: it cannot be edited and no second decision can be announced on this tender.`
              : "Announced. The decision is now a record — it cannot be edited and no second decision can be announced on this tender. You declared no standstill, so the award can be sent as soon as any objection is answered.",
          )
        }
      >
        {pending ? "Announcing…" : "Announce this decision"}
      </button>
      <span className="under-button">
        This is the moment the decision stops being yours to revise. The award transaction
        afterwards is execution; <b>this</b> is the commitment. The recommendation it stands on is
        already anchored on chain by the evaluator, so what you are committing to is standing behind
        it.
      </span>
      <Said said={said} />
    </div>
  );
}

/** One officer's sign-off, where the organisation declared a threshold that needs two. */
export function SignOff({ requestId, decisionId }: { requestId: string; decisionId: string }) {
  const { pending, said, run } = useStep();
  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() =>
          run(
            () => signDecision(requestId, decisionId),
            "Signed, against the nomination you hold. The nomination is captured by reference, so revoking it later does not rewrite who signed.",
          )
        }
      >
        {pending ? "Signing…" : "Sign this decision off"}
      </button>
      <span className="under-button">
        Your organisation declared an amount above which two officers must sign. This is a record
        the application reads: the chain authorises the award on the sender's address and will never
        ask how many people agreed.
      </span>
      <Said said={said} />
    </div>
  );
}

/** Record a decision not to award, with the reason the chain cannot hold. */
export function AbandonDecision({
  requestId,
  decisionId,
}: {
  requestId: string;
  decisionId: string;
}) {
  const { pending, said, run } = useStep();
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);

  if (!open) {
    return (
      <div className="panel-body">
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Decide not to award
        </button>
        <span className="under-button">
          A deliberate decision not to award has no act on chain at all: after the first bid
          `cancelRFQ` is refused, so the only exit is the award deadline passing and a stranger
          calling `closeNoAward`. This records the decision itself, and its reason.
        </span>
      </div>
    );
  }

  return (
    <div className="panel-body">
      <label className="field">
        <span>Why this tender is not being awarded</span>
        <textarea
          rows={3}
          value={reason}
          maxLength={4000}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={pending || reason.trim() === ""}
        onClick={() =>
          run(
            () => abandonDecision(requestId, { decisionId, reason }),
            "Recorded. The bidders are owed the same reasoning as if an award had been made, and their deposits settle when the tender closes — which the award deadline, not this record, decides.",
          )
        }
      >
        {pending ? "Recording…" : "Record this decision"}
      </button>
      <span className="under-button">
        Required, and recorded against your organisation permanently. The chain will show only the
        absence of an award, reached by a clock; this is the only place the decision exists.
      </span>
      <Said said={said} />
    </div>
  );
}

/** A bidder's objection, during the standstill. Not administrator-gated: a remedy is not a role. */
export function RaiseObjection({
  requestId,
  decisionId,
}: {
  requestId: string;
  decisionId: string;
}) {
  const { pending, said, run } = useStep();
  const [body, setBody] = useState("");

  return (
    <div className="panel-body">
      <label className="field">
        <span>Why this decision is wrong</span>
        <textarea
          rows={4}
          value={body}
          maxLength={8000}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Our returnables were submitted before the deadline; the finding that two were missing is incorrect."
        />
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={pending || body.trim() === ""}
        onClick={() =>
          run(
            () => objectToDecision(requestId, { decisionId, body }),
            "Raised. The buyer must answer it before this application will send the award, and your objection cannot be edited or deleted by them — only answered.",
          )
        }
      >
        {pending ? "Raising…" : "Object to this decision"}
      </button>
      <span className="under-button">
        The clock does not pause for an objection, and that is deliberate rather than dismissive:
        the award deadline is fixed on chain and cannot move, so pausing would let a well-timed
        objection push the award past it — at which point anyone can close the tender with no award
        and nobody gets the contract, including you.
      </span>
      <Said said={said} />
    </div>
  );
}

/** The buyer's answer to an objection. Required before the award is sent. */
export function AnswerObjection({
  requestId,
  objectionId,
  body,
}: {
  requestId: string;
  objectionId: string;
  body: string;
}) {
  const { pending, said, run } = useStep();
  const [response, setResponse] = useState("");

  return (
    <div className="panel-body">
      <div className="memo">{body}</div>
      <label className="field">
        <span>Your answer</span>
        <textarea
          rows={3}
          value={response}
          maxLength={8000}
          onChange={(e) => setResponse(e.target.value)}
        />
      </label>
      <button
        type="button"
        className="btn"
        disabled={pending || response.trim() === ""}
        onClick={() =>
          run(
            () => answerObjection(requestId, { objectionId, response }),
            "Answered, and recorded beside the objection. The award can now be sent once the standstill has run.",
          )
        }
      >
        {pending ? "Answering…" : "Answer it"}
      </button>
      <span className="under-button">
        An answer is required and costs you nothing but the writing: an obligation to respond cannot
        be aimed at a tender the way a pause could.
      </span>
      <Said said={said} />
    </div>
  );
}
