"use client";

import { useState, useTransition } from "react";
import { type EvaluateResult, evaluateTender } from "./actions";

/**
 * Ask the evaluator to score the opened bids.
 *
 * THE ONLY CONTROL ON THIS SURFACE THAT IS NOT A TRANSACTION, which is why it is here and not in
 * `AwardControls`. It calls a server action, the action asks the agent, and the agent signs with
 * its own EVALUATOR key — so nothing in this component touches a wallet and nothing it does costs
 * the buyer gas.
 *
 * IT REPORTS A REFUSAL AS A REFUSAL. An evaluator that declines to score these bids has a reason
 * and the action passes that reason through verbatim; this renders it rather than retrying or
 * flattening it to "something went wrong". The commonest reason is the honest one — the reveal
 * window has not closed, so there is nothing settled to score.
 */
export function RequestEvaluation({ requestId }: { requestId: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<EvaluateResult | null>(null);

  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setResult(await evaluateTender(requestId));
          })
        }
      >
        {pending ? "Evaluating…" : "Ask the evaluator to score these bids"}
      </button>
      <span className="under-button">
        The agent scores the opened bids against the rubric this tender published before bidding
        opened, writes a memo you can read, and anchors that memo's hash on chain under its own
        EVALUATOR key. It recommends a winner; it cannot award one. The registry will not accept an
        award without this anchor, and will not accept one from the agent either.
      </span>
      {result && (
        <div className={result.ok ? "note" : "note warn"}>
          {result.ok
            ? "Scored and anchored. Reload to read the memo and, if it names a winner, to award." +
              (result.tx ? ` Attested in ${result.tx}.` : "")
            : result.error}
        </div>
      )}
    </div>
  );
}
