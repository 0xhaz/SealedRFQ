"use client";

import {
  type EnvelopeResult,
  lockScoringAction,
  openEnvelopesAction,
} from "@/app/app/[org]/requests/[id]/opening/envelopeActions";
import { useState, useTransition } from "react";

/**
 * Opening the quality envelopes, as a ceremony with minutes rather than a button with an effect.
 *
 * WHAT THE READER HAS TO UNDERSTAND BEFORE PRESSING IT. The price half of a bid is sealed by the
 * commitment hash and opened by the chain's own reveal window — nobody can read a price early, and
 * this control has nothing to do with it. The quality half is a document, off chain by necessity
 * because the chain holds only `proposalHash`, and its seal is row-level security. Lifting that seal
 * is irreversible: the minutes are append-only, the row cannot be deleted, and a buyer who has read
 * a proposal has read it.
 *
 * SELECTIVE, WITH A CHECKBOX PER BIDDER, because a staged process opens the envelopes of suppliers
 * who passed a selection stage and leaves the rest sealed. A control that opened all of them would
 * make the selectivity decorative and would make every opening the maximum one.
 */

function useAct() {
  const [pending, start] = useTransition();
  const [said, setSaid] = useState<string | null>(null);
  const run = (go: () => Promise<EnvelopeResult>, done?: string) =>
    start(async () => {
      setSaid(null);
      const r = await go();
      setSaid(r.ok ? (done ?? null) : r.error);
    });
  return { pending, said, run };
}

const Said = ({ said }: { said: string | null }) =>
  said === null ? null : <div className="note">{said}</div>;

export function OpenEnvelopes({
  requestId,
  /** The bidders with a registered envelope that no opening has unsealed yet. */
  sealed,
  /** Colleagues who can be granted access at the unseal. */
  colleagues,
}: {
  requestId: string;
  sealed: { orgId: string; name: string | null; sha256: string }[];
  colleagues: { id: string; name: string }[];
}) {
  const { pending, said, run } = useAct();
  const [chosen, setChosen] = useState<string[]>([]);
  const [granted, setGranted] = useState<string[]>([]);
  const [validity, setValidity] = useState(90);
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);

  const toggle = (list: string[], set: (v: string[]) => void, id: string) =>
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  if (sealed.length === 0) {
    return (
      <div className="note">
        Every registered envelope on this tender has been opened. The minutes below say when, by
        whom, and who was granted access.
      </div>
    );
  }

  return (
    <div className="panel-body">
      <span className="under-button">
        Choose whose envelopes this act opens. The others stay sealed, which is what lets a
        selection stage happen before a quality assessment — and it is a property of the quality
        envelope only: the chain publishes every revealed price to everyone regardless.
      </span>
      {sealed.map((b) => (
        <label key={b.orgId} style={{ display: "block", margin: "8px 0" }}>
          <input
            type="checkbox"
            checked={chosen.includes(b.orgId)}
            onChange={() => toggle(chosen, setChosen, b.orgId)}
          />{" "}
          {b.name ?? "a bidder whose name is not shared with you"}{" "}
          <span className="hint mono">{`${b.sha256.slice(0, 10)}…`}</span>
        </label>
      ))}

      {colleagues.length > 0 && (
        <>
          <span className="under-button">
            And who is granted access. An evaluator is a person in your organisation; the address
            holding the EVALUATOR role on chain is how a memo gets anchored, not who is being named
            here.
          </span>
          {colleagues.map((c) => (
            <label key={c.id} style={{ display: "block", margin: "8px 0" }}>
              <input
                type="checkbox"
                checked={granted.includes(c.id)}
                onChange={() => toggle(granted, setGranted, c.id)}
              />{" "}
              {c.name}
            </label>
          ))}
        </>
      )}

      <label className="field">
        <span>Bid validity, in days</span>
        <input
          type="number"
          min={1}
          max={3650}
          value={validity}
          onChange={(e) => setValidity(Number(e.target.value))}
        />
      </label>
      <label className="field">
        <span>Note for the minutes (optional)</span>
        <input
          type="text"
          value={note}
          maxLength={4000}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>

      <label style={{ display: "block", margin: "14px 0" }}>
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
        />{" "}
        I am opening {chosen.length} of {sealed.length} sealed envelopes.
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={pending || chosen.length === 0 || !confirmed}
        onClick={() =>
          run(
            () =>
              openEnvelopesAction(requestId, {
                unseal: chosen,
                evaluators: granted,
                bidValidityDays: validity,
                note: note.trim() === "" ? undefined : note,
              }),
            `Opened. ${chosen.length} proposal${chosen.length === 1 ? "" : "s"} are now readable by your organisation, and the minutes record who did it, when, and whose envelopes. That record cannot be edited or removed.`,
          )
        }
      >
        {pending ? "Opening…" : "Open these envelopes"}
      </button>
      <span className="under-button">
        Irreversible, and the seal it lifts is row-level security — it stopped this application
        showing you the document, and it never stopped anyone with database access. The document
        released is provably the one submitted: its hash is bound into the commitment on chain, so a
        changed byte no longer matches.
      </span>
      <Said said={said} />
    </div>
  );
}

/** The scoring lock: a timestamp whose only use is being compared against the chain's. */
export function LockScoring({
  requestId,
  openingId,
}: {
  requestId: string;
  openingId: string;
}) {
  const { pending, said, run } = useAct();
  return (
    <div className="panel-body">
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() =>
          run(
            () => lockScoringAction(requestId, openingId),
            "Locked. The timestamp is recorded and cannot be moved. A reader can now compare it against the chain's own reveal times and see which came first.",
          )
        }
      >
        {pending ? "Locking…" : "Lock the scoring"}
      </button>
      <span className="under-button">
        This prevents nothing, and saying otherwise would be the lie. Bidders reveal when they
        choose, so no interval is guaranteed price-free and no lock could stop a score being written
        after a price was visible. What it does is make the ordering checkable: this workspace
        timestamps the unseal and the lock, the chain timestamps every reveal, and anyone can
        compare them. After-the-fact re-checkability, which is the claim this system makes
        everywhere.
      </span>
      <Said said={said} />
    </div>
  );
}
