"use client";

import {
  MAX_PACK_DOCUMENT_BYTES,
  PACK_DOCUMENT_KINDS,
  type PackDocumentKind,
} from "@/lib/v2/packForm";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  type PackResult,
  addPackDocumentAction,
  publishPackAction,
  setRubricAction,
} from "./actions";

/**
 * The controls that change a pack, and only the ones the pack's own state admits.
 *
 * Neither of these is rendered for a published pack: the page does not draw them, because
 * `addPackDocument` refuses a published pack and `publishPack` refuses a second publication, and a
 * button whose only possible outcome is an error message is a defect rather than a safety net. The
 * refusals still exist — they are the data layer's, on the connection that writes — and they are
 * what refuses a crafted POST. What the page decides is what a buyer is offered.
 *
 * Both forms are typed by `Record<PackDocumentKind, …>` where they describe a kind, so a kind
 * added to the manifest fails to compile here rather than quietly going unoffered. That is the RFP
 * bug's own shape: the type existed everywhere except the form.
 */
const KIND_LABELS: Record<PackDocumentKind, { label: string; says: string }> = {
  reference: {
    label: "Reference",
    says: "Read-only material: the specification, drawings, conditions of contract.",
  },
  returnable: {
    label: "Returnable",
    says: "A template the bidder completes and submits back: form of tender, pricing schedule.",
  },
  process: {
    label: "Process",
    says: "Material that changes during the tender: the question-and-answer register, addenda.",
  },
};

/**
 * Add a document, or replace one that is already in the pack.
 *
 * One form for both, because to the data layer they are one act with one extra field:
 * `supersedes` names the row this version replaces. That is also the only remedy for a document
 * added in error — the pack keeps every version of every file, so the earlier one leaves the
 * current set and stays readable, and nothing here removes it. A bid priced against the earlier
 * version has to stay checkable, which is the property the whole table exists for.
 */
export function AddPackDocument({
  requestId,
  replaceable,
}: {
  requestId: string;
  replaceable: Array<{ id: string; filename: string; kind: PackDocumentKind }>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  async function run(f: FormData) {
    /*
     * The size is checked here as well, which is what the spec means by enforcing a limit before
     * the upload begins. Without it the bytes travel first and the refusal arrives afterwards —
     * and past the framework's 1MB action limit the refusal is not even ours.
     */
    const file = f.get("file");
    if (file instanceof File && file.size > MAX_PACK_DOCUMENT_BYTES) {
      setError(
        `${file.name} is ${file.size} bytes. A document added here is at most ${MAX_PACK_DOCUMENT_BYTES}.`,
      );
      return;
    }
    setBusy(true);
    setAdded(null);
    const r: PackResult = await addPackDocumentAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) {
      setAdded(file instanceof File ? file.name : "the document");
      router.refresh();
    }
  }

  return (
    <form action={run} className="form panel-body">
      <input type="hidden" name="requestId" value={requestId} />
      <div className="field">
        <label htmlFor="pack-kind">What kind of document</label>
        <select id="pack-kind" name="kind" defaultValue="reference">
          {PACK_DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k].label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="pack-file">The file</label>
        <input id="pack-file" name="file" type="file" required />
      </div>
      {replaceable.length > 0 && (
        <div className="field full">
          <label htmlFor="pack-supersedes">Replaces</label>
          <select id="pack-supersedes" name="supersedes" defaultValue="">
            <option value="">nothing — this is a new document</option>
            {replaceable.map((d) => (
              <option key={d.id} value={d.id}>
                {d.filename} ({KIND_LABELS[d.kind].label.toLowerCase()})
              </option>
            ))}
          </select>
        </div>
      )}
      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? "Adding…" : "Add to the pack"}
      </button>
      <span className="under-button">
        At most {MAX_PACK_DOCUMENT_BYTES} bytes per file. A replacement is recorded as a new version
        and the one it replaces stays readable, because a bid priced against it has to stay
        checkable. Nothing on this page takes a document out of the pack.
      </span>
      {added && <div className="note">Added {added} to the pack.</div>}
      {error && (
        <div className="note warn" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}

/**
 * Publish the pack, with what publication fixes said beside the button that fixes it.
 *
 * The deadline is converted to an instant in the browser. `datetime-local` carries no zone, so a
 * value read on the server would be read in the server's zone — hours of bidding time nobody
 * agreed to, hashed into the manifest root, and movable afterwards only by an addendum. The
 * instant is echoed back under the field so the buyer can see what was understood.
 */
export function PublishPack({
  requestId,
  documentCount,
}: {
  requestId: string;
  documentCount: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState("");

  const instant = local === "" ? null : new Date(local);
  const readable = instant && !Number.isNaN(instant.getTime()) ? instant.toISOString() : null;

  async function run(f: FormData) {
    if (!readable) {
      setError("Set the date and time bidding closes.");
      return;
    }
    f.set("deadlineAt", readable);
    setBusy(true);
    const r: PackResult = await publishPackAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) router.refresh();
  }

  return (
    <form action={run} className="form panel-body">
      <input type="hidden" name="requestId" value={requestId} />
      <div className="field full">
        <label htmlFor="pack-deadline">Bidding closes</label>
        <input
          id="pack-deadline"
          type="datetime-local"
          value={local}
          onChange={(e) => setLocal(e.target.value)}
          required
        />
        <span className="under-button">
          {readable
            ? `${readable} — your browser's time zone, sent and stored as that instant.`
            : "Entered in your own time zone and stored as an instant, so the hour means the same thing to every bidder."}
        </span>
      </div>
      <label className="note" htmlFor="pack-acknowledge">
        <input id="pack-acknowledge" name="acknowledge" type="checkbox" /> I understand that
        publishing fixes these {documentCount} {documentCount === 1 ? "document" : "documents"},
        this deadline and the scoring rubric as one hash, that bids will be priced against it, and
        that any change after it is a numbered addendum.
      </label>
      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? "Publishing…" : "Publish the pack"}
      </button>
      <span className="under-button">
        There is no unpublish. Suppliers are invited against the published root and bids cite it, so
        from then on this tender cannot be deleted either.
      </span>
      {error && (
        <div className="note warn" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}

/**
 * The weights this tender's bids are scored against, before the pack fixes them.
 *
 * WEIGHTS AND NOT CRITERIA, and the form says so rather than offering a text field that would be
 * refused later. The evaluator reads a revealed bid and this deployment's own completed
 * engagements; it cannot read a proposal or form a view. A rubric hash is a commitment, so a
 * criterion nothing can measure is a promise the award path cannot keep — and the discovery would
 * come after the bids were in.
 *
 * WHOLE PERCENTAGES THAT MUST TOTAL 100, checked here so the buyer sees it immediately and checked
 * again by `parseRubric` on the way to the hash. The duplication is deliberate and narrow: this one
 * is a running total under the inputs, which is interface, and the other is the rule. "A rubric
 * that does not add up scores every bid against a different denominator."
 *
 * IT IS NOT RENDERED FOR A PUBLISHED PACK. The page draws the committed weights read-only instead,
 * because 0045's trigger refuses a change once any version exists and a control whose only outcome
 * is a refusal is a defect rather than a safety net — the same argument the two controls above make
 * for themselves.
 */
export function RubricWeights({
  requestId,
  initial,
}: {
  requestId: string;
  /** The weights already set, or null for the standard ones this tender would otherwise commit. */
  initial: { price: number; delivery: number; quality: number } | null;
}) {
  const router = useRouter();
  const [weights, setWeights] = useState(initial ?? { price: 50, delivery: 30, quality: 20 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const total = weights.price + weights.delivery + weights.quality;
  const balanced = total === 100;

  const run = async (next: typeof weights | null) => {
    setBusy(true);
    setError(null);
    setSaved(null);
    const out = await setRubricAction(requestId, next);
    setBusy(false);
    if (!out.ok) {
      setError(out.error);
      return;
    }
    setSaved(
      next === null
        ? "Cleared. This tender will commit to the standard weights, which is what it would have committed to anyway."
        : "Saved. This tender will commit to these weights when the pack is published, and they cannot change after that.",
    );
    router.refresh();
  };

  const field = (id: "price" | "delivery" | "quality", label: string, measuredBy: string) => (
    <div className="field" key={id}>
      <label htmlFor={`rubric-${id}`}>
        {label}
        <span className="hint"> · {measuredBy}</span>
      </label>
      <input
        id={`rubric-${id}`}
        type="number"
        min={0}
        max={100}
        step={1}
        value={weights[id]}
        disabled={busy}
        onChange={(e) => setWeights({ ...weights, [id]: Math.round(Number(e.target.value) || 0) })}
      />
    </div>
  );

  return (
    <div className="panel-body">
      {field("price", "Price", "the revealed price, against the lowest on this tender")}
      {field("delivery", "Delivery time", "the window the bid offered, against the shortest")}
      {field(
        "quality",
        "Track record",
        "engagements completed on this deployment — a count of events on a public chain",
      )}

      <div className="kv">
        <span>Total</span>
        <b className={balanced ? "num" : "num warn"}>{total}%</b>
      </div>
      {!balanced && (
        <div className="note warn">
          The weights total {total}% and must total exactly 100%. A rubric that does not add up
          scores every bid against a different denominator, so this is refused rather than
          normalised — scaling them for you would publish criteria you did not choose.
        </div>
      )}

      <div className="button-row">
        <button
          type="button"
          className="btn-primary"
          disabled={busy || !balanced}
          onClick={() => run(weights)}
        >
          {busy ? "Saving…" : "Set these weights"}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => run(null)}>
          Use the standard weights
        </button>
      </div>
      <span className="under-button">
        A zero is kept rather than dropped: a criterion weighted zero still appears in the published
        rubric, so a bidder reads "this tender considered delivery and gave it no weight" instead of
        guessing whether it was considered at all. These become part of the pack's hash at
        publication and cannot be changed afterwards — the tender's rubric hash goes into contract
        storage, where nothing can move it.
      </span>
      {error && <div className="note warn">{error}</div>}
      {saved && <div className="note">{saved}</div>}
    </div>
  );
}
