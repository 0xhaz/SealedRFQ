"use client";

import type { ProposalResult } from "@/app/app/[org]/requests/[id]/bid/actions";
import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Attach the proposal document a bid commits to.
 *
 * Shown beside `bidEligibility`'s `proposal-missing` refusal and nowhere else, because that refusal
 * names the one step that lifts it. A supplier told "attach your proposal, then bid" and given no
 * way to attach one is being told to go and find a page that does not exist.
 *
 * THE TENDER ID IS NOT IN THIS FORM, and that is the only security property here. The action is
 * handed down already bound to the route's own request id — `attachProposalAction.bind(null,
 * request.id)` on the page — because `putDocument` records `request_id` without checking that it
 * concerns the caller, and a form field is a value the caller chooses. There is no hidden input to
 * read, which is stronger than validating one.
 */
export function AttachProposal({
  attach,
}: {
  attach: (form: FormData) => Promise<ProposalResult>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string>();

  async function submit(form: FormData) {
    setBusy(true);
    setRefusal(undefined);
    const result = await attach(form);
    setBusy(false);
    if (!result.ok) {
      setRefusal(result.say);
      return;
    }
    // The page recomputes eligibility from the store, so the refusal above disappears on its own
    // rather than this component deciding it has been lifted.
    router.refresh();
  }

  return (
    <div className="panel">
      <div className="head">
        Your proposal<span className="hint">sealed with the price</span>
      </div>
      <form className="panel-body" action={submit}>
        <input type="file" name="proposal" required />
        <button className="btn-primary" type="submit" disabled={busy}>
          {busy ? "Attaching…" : "Attach this proposal"}
        </button>
        <span className="under-button">
          The commitment binds this document's hash, so it is final before the transaction: a
          proposal cannot be rewritten after rival bids are opened, any more than a price can. It
          goes into the private document store and stays sealed until the named unseal.
        </span>
      </form>
      {refusal && (
        <div className="note warn" role="alert">
          {refusal}
        </div>
      )}
    </div>
  );
}
