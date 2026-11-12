"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  type DisclosureResult,
  type PackResult,
  answerClarificationAction,
  publishClarificationsAction,
} from "./actions";

/**
 * The buyer's side of the clarification register: write an answer, then disclose the batch.
 *
 * The two are separate controls because they are separate states, and the separation is the whole
 * point of the register. The buyer answers questions as they arrive, over days, and the answers go
 * out to every bidder in one piece at one instant. A private reply to one bidder is an unequal
 * advantage — the most common way a competitive process is quietly made uncompetitive — so nothing
 * here lets an answer reach one bidder before the others. Until disclosure the answer is visible to
 * the buyer alone, and not even to the bidder that asked; that is row-level security's doing, not
 * this component's.
 *
 * **The asker is never shown**, and not because this component withholds it. `sealedrfq_app` holds
 * no SELECT privilege on `clarifications.asked_by_org`, so no query this process can write returns
 * it, and `RegisterEntry` has no field for it. A buyer who knew which bidder was unsure about the
 * collection window would know something about that bidder's price.
 */
export type RegisterRow = {
  id: string;
  question: string;
  answer: string | null;
  /** An ISO instant, or null while the entry is undisclosed. Formatted on the server. */
  publishedAt: string | null;
};

/** Three states, named the way the register names them, because the labels carry the rule. */
function stateOf(row: RegisterRow): "asked" | "answered" | "disclosed" {
  if (row.publishedAt !== null) return "disclosed";
  return row.answer === null ? "asked" : "answered";
}

export function ClarificationRegister({
  requestId,
  rows,
}: {
  requestId: string;
  rows: RegisterRow[];
}) {
  const answered = rows.filter((r) => stateOf(r) === "answered");

  return (
    <>
      {rows.length === 0 ? (
        <div className="note">
          Nobody has asked anything yet. A question arrives here from an invited bidder, and the
          register records it without recording who asked — that is a column privilege, not a
          convention, so no screen in this application can show it.
        </div>
      ) : (
        rows.map((row) => <Entry key={row.id} requestId={requestId} row={row} />)
      )}
      <DiscloseRegister requestId={requestId} pending={answered.length} />
    </>
  );
}

/**
 * One entry, with the answer form only where an answer can still be written.
 *
 * A disclosed entry gets no form. `answerClarification` refuses to rewrite a disclosed answer in
 * three places — its own sentence, the `published_at IS NULL` in its UPDATE, and the UPDATE
 * policy's own term, of which only the last is a guarantee — so a form here could produce nothing
 * but that refusal. An answered-but-undisclosed entry does get one, because correcting an answer
 * before anybody has seen it is exactly the window the two states exist to provide.
 */
function Entry({ requestId, row }: { requestId: string; row: RegisterRow }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = stateOf(row);

  async function run(f: FormData) {
    setBusy(true);
    const r: PackResult = await answerClarificationAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) router.refresh();
  }

  return (
    <div className="kv">
      <span>Question</span>
      <b>{row.question}</b>
      <span>State</span>
      <b>
        {state === "disclosed"
          ? `disclosed to every bidder at ${row.publishedAt}`
          : state === "answered"
            ? "answered — nobody has been shown this yet"
            : "not answered"}
      </b>
      {state === "disclosed" ? (
        <>
          <span>Answer</span>
          <b>{row.answer}</b>
        </>
      ) : (
        <form action={run} className="form">
          <input type="hidden" name="requestId" value={requestId} />
          <input type="hidden" name="id" value={row.id} />
          <div className="field full">
            <label htmlFor={`answer-${row.id}`}>Your answer</label>
            <textarea
              id={`answer-${row.id}`}
              name="answer"
              rows={3}
              required
              maxLength={4000}
              defaultValue={row.answer ?? ""}
            />
          </div>
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Saving…" : row.answer === null ? "Save the answer" : "Replace the answer"}
          </button>
          <span className="under-button">
            Saving tells nobody. The answer goes out when the register is disclosed, and after that
            it cannot be changed or withdrawn.
          </span>
          {error && (
            <div className="note warn" role="alert">
              {error}
            </div>
          )}
        </form>
      )}
    </div>
  );
}

/**
 * Disclose every answered entry at once, which is the irreversible act on this panel.
 *
 * One UPDATE, so every row disclosed carries the same `published_at` — "at once" is a fact in the
 * data rather than a claim about this button. Unanswered entries are skipped rather than refused,
 * because a buyer forced to answer everything before disclosing anything is a buyer under pressure
 * to answer badly; they wait for the next disclosure.
 *
 * The acknowledgement is not a security control and is not pretending to be one — a crafted POST
 * can set it, and the action says so. It is here so that disclosure cannot happen from this page
 * without the sentence beside the button having been in front of somebody.
 */
function DiscloseRegister({ requestId, pending }: { requestId: string; pending: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [published, setPublished] = useState<number | null>(null);

  async function run(f: FormData) {
    setBusy(true);
    setPublished(null);
    const r: DisclosureResult = await publishClarificationsAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) {
      setPublished(r.published);
      router.refresh();
    }
  }

  if (pending === 0) {
    return (
      <div className="note">
        Nothing is waiting to be disclosed. An answer you save appears here as ready to go out, and
        the whole register goes out together.
      </div>
    );
  }

  return (
    <form action={run} className="form panel-body">
      <input type="hidden" name="requestId" value={requestId} />
      <label className="note" htmlFor="disclose-acknowledge">
        <input id="disclose-acknowledge" name="acknowledge" type="checkbox" /> I understand that
        disclosing sends {pending} {pending === 1 ? "answer" : "answers"} to every bidder at the
        same instant, and that a disclosed answer cannot be changed or withdrawn.
      </label>
      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? "Disclosing…" : `Disclose ${pending} ${pending === 1 ? "answer" : "answers"}`}
      </button>
      <span className="under-button">
        Only answered entries go out. An unanswered question is not disclosed, because publishing a
        question without its answer would tell every rival what one of them is unsure about and give
        them nothing for it.
      </span>
      {published !== null && (
        <div className="note">
          {published === 0
            ? "Nothing was waiting, so nothing was disclosed."
            : `${published} ${published === 1 ? "answer" : "answers"} disclosed, all carrying the same instant.`}
        </div>
      )}
      {error && (
        <div className="note warn" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
