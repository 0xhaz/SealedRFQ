"use client";

import {
  MAX_PACK_DOCUMENT_BYTES,
  PACK_DOCUMENT_KINDS,
  type PackDocumentKind,
} from "@/lib/v2/packForm";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { type PackResult, addPackDocumentAction, publishPackAction } from "./actions";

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
