"use client";

import { useState } from "react";
import { type InviteResult, inviteFromDirectoryAction } from "./actions";

export function InviteControl({
  inviteeId,
  requests,
}: {
  inviteeId: string;
  requests: { id: string; title: string; type: string; status: string }[];
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<InviteResult | null>(null);
  if (requests.length === 0) return <span className="hint">no request to invite to</span>;
  return (
    <form
      action={async (f) => {
        setBusy(true);
        setResult(await inviteFromDirectoryAction(f));
        setBusy(false);
      }}
    >
      <input type="hidden" name="inviteeId" value={inviteeId} />
      <select name="requestId" aria-label="Request to invite to" defaultValue={requests[0]?.id}>
        {requests.map((r) => (
          <option key={r.id} value={r.id}>
            {r.type}: {r.title} ({r.status})
          </option>
        ))}
      </select>{" "}
      <button type="submit" className="btn sm" disabled={busy}>
        {busy ? "Inviting" : "Invite"}
      </button>
      {result?.ok && (
        <div className="note">
          Recorded in this application. It is not the on-chain invitation: the registry on Arc
          decides who may bid, and it does not read this list.
        </div>
      )}
      {result && !result.ok && (
        <div className="note warn" role="alert">
          {result.error}
        </div>
      )}
    </form>
  );
}
