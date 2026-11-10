"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type ProfileResult, listingAction } from "./actions";

export function ListingEditor({
  kind,
  values,
}: {
  kind: "capability" | "region";
  values: string[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(f: FormData) {
    setBusy(true);
    const r: ProfileResult = await listingAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) router.refresh();
  }
  return (
    <div style={{ padding: "0 20px 18px" }}>
      <div className="button-row">
        {values.map((v) => (
          <form key={v} action={run}>
            <input type="hidden" name="kind" value={kind} />
            <input type="hidden" name="op" value="remove" />
            <input type="hidden" name="value" value={v} />
            <button type="submit" className="btn sm" disabled={busy} aria-label={`Remove ${v}`}>
              {v} (remove)
            </button>
          </form>
        ))}
      </div>
      <form action={run} className="form">
        <input type="hidden" name="kind" value={kind} />
        <div className="field">
          <label htmlFor={`add-${kind}`}>{kind === "capability" ? "Add a capability tag" : "Add a service region"}</label>
          <input
            id={`add-${kind}`}
            name="value"
            required
            maxLength={48}
            placeholder={kind === "capability" ? "cold-chain" : "MY or US-CA"}
          />
        </div>
        <button type="submit" className="btn sm" disabled={busy}>
          Add
        </button>
      </form>
      {error && (
        <div className="note warn" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
