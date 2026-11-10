"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type ProfileResult, listingAction, profileAction } from "./actions";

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

/**
 * The editable company profile.
 *
 * Rendered only for an administrator; a member sees the read-only panel instead. That is a
 * convenience, not the control — `profileAction` and the row policy both refuse a member who
 * reaches this another way.
 */
export function ProfileEditor({
  profile,
}: {
  profile: {
    summary: string | null;
    website: string | null;
    contact_email: string | null;
    contact_visibility: string;
    discoverable: boolean;
    country: string;
    can_buy: boolean;
    can_supply: boolean;
  };
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function run(f: FormData) {
    setBusy(true);
    setSaved(false);
    const r: ProfileResult = await profileAction(f);
    setBusy(false);
    setError(r.ok ? null : r.error);
    setSaved(r.ok);
    if (r.ok) router.refresh();
  }

  return (
    <form action={run} className="form" style={{ padding: "0 20px 18px" }}>
      <div className="field">
        <label htmlFor="summary">Summary</label>
        <textarea
          id="summary"
          name="summary"
          rows={3}
          maxLength={2000}
          defaultValue={profile.summary ?? ""}
          placeholder="What this organisation does, in a sentence or two."
        />
      </div>
      <div className="field">
        <label htmlFor="website">Website</label>
        <input
          id="website"
          name="website"
          type="url"
          maxLength={300}
          defaultValue={profile.website ?? ""}
          placeholder="https://example.com"
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label htmlFor="country">Country</label>
        <input
          id="country"
          name="country"
          maxLength={2}
          defaultValue={profile.country}
          placeholder="MY"
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label htmlFor="contact_email">Contact address</label>
        <input
          id="contact_email"
          name="contact_email"
          type="email"
          maxLength={254}
          defaultValue={profile.contact_email ?? ""}
          placeholder="tenders@example.com"
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label htmlFor="contact_visibility">Who may see the contact address</label>
        <select
          id="contact_visibility"
          name="contact_visibility"
          defaultValue={profile.contact_visibility}
        >
          <option value="organization">This organisation only</option>
          <option value="public">Any organisation, while we are listed</option>
        </select>
      </div>
      <label className="note" htmlFor="discoverable">
        <input
          id="discoverable"
          name="discoverable"
          type="checkbox"
          defaultChecked={profile.discoverable}
        />{" "}
        List this organisation in the supplier directory
      </label>
      <label className="note" htmlFor="can_buy">
        <input id="can_buy" name="can_buy" type="checkbox" defaultChecked={profile.can_buy} /> We
        buy
      </label>
      <label className="note" htmlFor="can_supply">
        <input
          id="can_supply"
          name="can_supply"
          type="checkbox"
          defaultChecked={profile.can_supply}
        />{" "}
        We supply
      </label>
      <button type="submit" className="btn-primary" disabled={busy}>
        {busy ? "Saving…" : "Save profile"}
      </button>
      {saved && <div className="note">Saved.</div>}
      {error && (
        <div className="note warn" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
