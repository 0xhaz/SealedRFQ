"use client";

import { MAX_PACK_DOCUMENT_BYTES, PACK_DOCUMENT_KINDS } from "@/lib/v2/packForm";
import type { ChangeTier } from "@sealedrfq/shared";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { type AddendumResult, issueAddendumAction } from "./actions";

/**
 * The control that amends a published pack, which is the only control that may.
 *
 * Everything about this form is shaped by one fact: an addendum is a single numbered instrument
 * that does everything at once. It carries the documents, it may move the deadline, it says in
 * prose what moved, and it mints the version whose root covers the result — so the form posts them
 * together and `issueAddendum` writes them in one transaction. A bidder's defence is "I priced the
 * pack as amended by addenda 1 to 3", and that sentence only has a referent if the number, the
 * summary and the root are one record.
 *
 * The tier is a radio group and not a select with a first option, because the three choices are not
 * variations of one act. Two of them refuse: `clarification` restates what the pack already says
 * and mints no version, `fundamental` would have drawn a different field of bidders and is a new
 * tender. The buyer declares which, because no system can judge it, and the refusals are
 * `issueAddendum`'s rather than this form's — a disabled option would hide the reason, and the
 * reason is the thing worth reading.
 */
const TIER_CHOICES: Record<ChangeTier, { label: string; says: string }> = {
  material: {
    label: "Material — the pack changes",
    says: "Mints a new version and a new manifest root. Bids priced against the old root will read as stale at opening, which is the signal the buyer is meant to see.",
  },
  clarification: {
    label: "Clarification — the pack already said this",
    says: "Refused as an addendum: it mints no version, because bids priced against the current root stay valid and a new root would invalidate them for nothing. Answer it in the register instead.",
  },
  fundamental: {
    label: "Fundamental — different bidders would have come",
    says: "Refused as an addendum: a change that would have drawn a different field is a new tender, not an amendment. Replacing a tender is work outside this product — there is no cancel and no reissue control here, a tender already on chain has to be cancelled against the registry from your own wallet, and the contract refuses that once any bid has been committed.",
  },
};

/**
 * Fails to compile if a tier is added that this form does not offer.
 *
 * The RFP bug `packForm.ts` records is exactly this shape — a value that existed in the type, the
 * validator and the write path, and only the form had never offered it, so nobody could choose it
 * and nothing reported that it was missing. A `Record` keyed by the union is exhaustive by
 * construction, and this line says so out loud for a reader who might replace it with an array.
 */
type Exhaustive = Exclude<ChangeTier, keyof typeof TIER_CHOICES> extends never ? true : never;
const _exhaustive: Exhaustive = true;
void _exhaustive;

const TIERS = Object.keys(TIER_CHOICES) as ChangeTier[];

/**
 * Issue an addendum against a published pack.
 *
 * `notifies` is how many companies the buyer currently owes direct notice to: the organisations on
 * this tender's participant list, which is `request_invitations` — the table registration writes to
 * and `app.invited_to_request` tests. It is shown beside the button because publication to the pack
 * page is the primary notification and direct notice the secondary, and "reasonable efforts to
 * reach every supplier" is a duty the buyer cannot discharge without knowing the number.
 *
 * IT USED TO BE THE DOWNLOAD LOG, AND THAT IS THE CORRECTION WORTH READING. The prop was fed from
 * `downloadersFor` — a count of `pack_downloads` rows — which was the right set while a supplier
 * could hold the documents anonymously and appear nowhere on the invitee list. 0031 ended that: the
 * documents are served only to registered companies, so the participant list contains every holder
 * of a document, and the design says the reachability problem "dissolves rather than moves". With
 * no surface calling the download route, the old number was 0 for every tender and this control
 * told a buyer amending a published requirement that no notice was owed while every registered
 * participant was owed it.
 *
 * `taken` is how many of those companies have actually taken at least one file. That is what the
 * log is for now — evidence of which file a bidder was shown — and it is printed beside the scope
 * and never subtracted from it: a participant who has not downloaded yet is owed the addendum
 * precisely because they have not seen the pack. It replaces `oneShot`, which counted addressees
 * whose every fetch minted a fresh anonymous token and could not be non-zero for an
 * organisation-attributed row.
 *
 * `onChain` is whether this tender has been published to a chain. It removes the deadline field,
 * because the registry fixes `bidDeadline` when the tender is created and `issueAddendum` refuses
 * to move it afterwards — an extension the contract will not honour would be a false closing date
 * published to every supplier with the pack's own authority. The refusal stays in the data layer,
 * which is the authority; this only keeps a buyer from typing a date that cannot be accepted, and
 * says why.
 */
export function IssueAddendum({
  requestId,
  ordinal,
  deadlineAt,
  notifies,
  taken,
  onChain,
}: {
  requestId: string;
  ordinal: number;
  deadlineAt: string;
  notifies: number;
  taken: number;
  onChain: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ number: number; ordinal: number } | null>(null);
  const [local, setLocal] = useState("");

  const moved = local === "" ? null : new Date(local);
  const readable = moved && !Number.isNaN(moved.getTime()) ? moved.toISOString() : null;

  async function run(f: FormData) {
    /*
     * The same size check as `AddPackDocument`, and here for the same reason: past the framework's
     * 1MB action limit the refusal is not ours and says nothing a buyer can act on. An addendum
     * carrying an oversized document would also consume a number if the refusal arrived later,
     * which it cannot — `issueAddendum` writes the document and the number in one transaction — but
     * refusing before the bytes travel is still the cheaper answer.
     */
    const file = f.get("file");
    if (file instanceof File && file.size > MAX_PACK_DOCUMENT_BYTES) {
      setError(
        `${file.name} is ${file.size} bytes. A document carried by an addendum is at most ${MAX_PACK_DOCUMENT_BYTES}.`,
      );
      return;
    }
    /*
     * The deadline is converted in the browser or not sent at all. `datetime-local` carries no
     * zone, so a value read on the server would be read in the server's zone — and here that is
     * worse than at publication, because the value is compared against the previous deadline by
     * `checkDeadlineMove`: a misread zone could make an extension look like a shortening, which is
     * refused, or a shortening look like an extension, which is not.
     */
    if (local !== "") {
      if (!readable) {
        setError("That is not a date and time. Clear the field to leave the deadline where it is.");
        return;
      }
      f.set("deadlineAt", readable);
    } else {
      // Deleted rather than left empty: an empty string is a value, and the action distinguishes
      // "move it here" from "leave it alone" by presence.
      f.delete("deadlineAt");
    }

    setBusy(true);
    setIssued(null);
    const r: AddendumResult = await issueAddendumAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) {
      setIssued({ number: r.issued.number, ordinal: r.issued.ordinal });
      setLocal("");
      router.refresh();
    }
  }

  return (
    <form action={run} className="form panel-body">
      <input type="hidden" name="requestId" value={requestId} />

      <div className="field full">
        <label htmlFor="addendum-summary">What changed</label>
        <textarea id="addendum-summary" name="summary" rows={3} required maxLength={4000} />
        <span className="under-button">
          This is what tells a bidder what moved, so it is a required field and it is stored
          verbatim. Write it for somebody who has already priced the pack.
        </span>
      </div>

      <fieldset className="field full">
        <legend>What kind of change is this</legend>
        {TIERS.map((t) => (
          <label key={t} className="note" htmlFor={`addendum-tier-${t}`}>
            <input
              id={`addendum-tier-${t}`}
              type="radio"
              name="tier"
              value={t}
              defaultChecked={t === "material"}
            />{" "}
            <b>{TIER_CHOICES[t].label}</b>
            <br />
            {TIER_CHOICES[t].says}
          </label>
        ))}
      </fieldset>

      {onChain ? (
        <div className="field full">
          <span className="field-label">The deadline</span>
          <div className="note warn">
            <b>This tender is published on chain, so {deadlineAt} is final.</b> The registry takes
            the bidding deadline when the tender is created and nothing afterwards changes it, so an
            addendum extending it would publish a closing date the contract will not honour — a bid
            arriving after it is refused whatever this pack says. Nothing on this page and no call
            on the registry can move it.
            <br />
            <b>The rest of the addendum still works.</b> Documents and the rubric travel as normal,
            and the version it mints carries this same closing date.
            <br />
            <b>
              If this tender genuinely has to close later, it has to be replaced, and that is work
              outside this product.
            </b>{" "}
            Two steps, and there is no control here for either: the tender is cancelled against the
            registry from your own wallet, and the replacement is a new request with its own pack,
            root and address — this request keeps the pack and the recorded link it already has, and
            cancelling on the registry does not reopen this closing date. The contract also refuses
            a cancellation once any bid has been committed, so past the first bid nothing changes
            this tender at all.
          </div>
        </div>
      ) : (
        <div className="field full">
          <label htmlFor="addendum-deadline">Move the deadline to</label>
          <input
            id="addendum-deadline"
            type="datetime-local"
            value={local}
            onChange={(e) => setLocal(e.target.value)}
          />
          <span className="under-button">
            {readable
              ? `${readable} — your browser's time zone, sent and stored as that instant.`
              : `Leave this empty to keep ${deadlineAt}. A published deadline can only be moved later: an earlier one is a different tender, not an extension, and the data layer refuses it. Once this tender is published on chain it cannot move at all.`}
          </span>
        </div>
      )}

      <div className="field">
        <label htmlFor="addendum-kind">A document, if this addendum carries one</label>
        <select id="addendum-kind" name="kind" defaultValue="reference">
          {PACK_DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="addendum-file">The file</label>
        <input id="addendum-file" name="file" type="file" />
        <span className="under-button">
          Optional. An addendum may move only the deadline. To replace a document already in the
          pack, add the new version here and say so in the summary — the pack keeps every version,
          and nothing takes one out.
        </span>
      </div>

      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? "Issuing…" : `Issue addendum against version ${ordinal}`}
      </button>
      <span className="under-button">
        An addendum that changes nothing is refused. Issuing one mints version {ordinal + 1} and a
        new manifest root, and{" "}
        {notifies === 0
          ? "no company is registered on this tender yet, so there is no direct notice owed."
          : `${notifies} ${notifies === 1 ? "company is" : "companies are"} registered on this tender and ${notifies === 1 ? "is" : "are"} owed direct notice${
              taken === 0
                ? " — none of them has taken a document yet, which is why the amended pack is what they will read first."
                : ` — ${taken} of them ${taken === 1 ? "has" : "have"} already taken at least one document, so for ${taken === 1 ? "that one" : "those"} the addendum changes a pack they have read.`
            }`}
      </span>

      {issued && (
        <div className="note">
          Addendum {issued.number} issued. It minted version {issued.ordinal}, whose root is now the
          one a current bid cites.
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
