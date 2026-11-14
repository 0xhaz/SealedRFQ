"use client";

import { createRequestAction } from "@/app/app/[org]/requests/actions";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";

export function NewRequestForm({
  organisations,
}: {
  organisations: { id: string; name: string }[];
}) {
  const router = useRouter();
  const { org } = useParams<{ org: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /*
   * Controlled only so the scope's label can follow it. An RFP asks suppliers to propose a
   * solution, so the field above it is the *problem*; an RFQ and an RFI describe what is wanted, so
   * it is the *scope*. The V1 form made the same switch on the same field, and the word is the
   * instruction — a buyer told to write a "scope" for an RFP writes the answer they were asking
   * suppliers to supply.
   */
  const [type, setType] = useState<"RFI" | "RFQ" | "RFP">("RFI");
  /*
   * No initial value, deliberately. `invite_only` defaults to `true` in the database and nothing
   * ever set it, which is why every request here is invite-only; a default in this state would be
   * that same silence one layer up, dressed as a choice. Neither radio is checked until the buyer
   * checks one, the action refuses a submission without it, and 0027 freezes the decision once the
   * pack is published — so it is not a decision to make on their behalf.
   */
  const [visibility, setVisibility] = useState<"public" | "invited" | null>(null);

  async function submit(form: FormData) {
    setBusy(true);
    setError(null);
    const result = await createRequestAction(form);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    router.push(`/app/${org}/requests/${result.id}`);
  }

  return (
    <form className="panel" action={submit}>
      <div className="head">Details</div>
      <div className="form panel-body">
        <div className="field">
          <label htmlFor="orgId">Posting as</label>
          <select id="orgId" name="orgId" required>
            {organisations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <span className="field-hint">
            The organisation that owns the request, and the only one that can change it.
          </span>
        </div>

        <div className="field">
          <label htmlFor="type">Type</label>
          <select
            id="type"
            name="type"
            value={type}
            onChange={(e) => setType(e.target.value as "RFI" | "RFQ" | "RFP")}
          >
            <option value="RFI">RFI, to find out what is possible</option>
            <option value="RFQ">RFQ, binding, priced on the numbers</option>
            <option value="RFP">RFP, binding, with a proposal document</option>
          </select>
        </div>

        <div className="field full">
          <label htmlFor="title">Title</label>
          <input
            id="title"
            name="title"
            required
            maxLength={200}
            placeholder="Route-optimisation software for a 40-vehicle fleet"
          />
          <span className="field-hint">
            What you are asking about, specifically enough that a supplier can tell whether it is
            for them. At most 200 characters: this is the heading of a public notice and it cannot
            be changed afterwards, so the detail goes in the scope below.
          </span>
        </div>

        <div className="field full">
          <label htmlFor="description">{type === "RFP" ? "Problem statement" : "Scope"}</label>
          <textarea
            id="description"
            name="description"
            rows={5}
            required
            maxLength={4000}
            placeholder={
              type === "RFP"
                ? "Our depot despatch runs on spreadsheets and three people reconciling them. We want proposals for how to fix that, not a quote for software we have specified."
                : "Route-optimisation SaaS integration: connect our TMS to the carrier API, migrate historical routes, and hand over documentation."
            }
          />
          <span className="field-hint">
            {type === "RFP"
              ? "The problem you want solved, not the solution. Suppliers propose the method, and it is judged alongside price."
              : "What you are asking for, in enough detail that a supplier can decide whether to pursue it."}{" "}
            This is published with the notice, so write it for someone who has not registered yet
            and cannot open the documents.
          </span>
        </div>

        {/*
          A fieldset of two labelled options rather than a dropdown, which is what `.choice` was
          built for and what the V1 form used: a dropdown presents whatever is selected as a
          default nobody chose, and this is the moment a buyer decides whether their requirement is
          public. `required` on both inputs makes the browser say so before the submission leaves;
          the action refuses it again on the server, because a radio group is trivially omitted.
        */}
        <fieldset className="field full choice">
          <legend>Visibility</legend>
          <label className={visibility === "public" ? "opt selected" : "opt"}>
            <input
              type="radio"
              name="visibility"
              value="public"
              required
              checked={visibility === "public"}
              onChange={() => setVisibility("public")}
            />
            <span>
              <b>Open — any registered company may bid</b>
              {/*
                "you cannot decline it" was the first wording and it claimed more than the system
                enforces. Registration is automatic and nothing in this application lets a buyer
                refuse or remove one — that part is true and is the design's own decision, because
                "a buyer who could decline registrations on an open tender could exclude quietly,
                which is the thing open tendering exists to prevent". What is not true is the
                absolute: `invitations_buyer_revoke` (0004) is `app.owns_request(request_id)` with
                no term about what kind of row, so the owning organisation's connection may DELETE a
                self-registered participant. No surface does, and this one must not tell a buyer
                they are held to a rule the database does not hold them to.
              */}
              <em>
                The notice is public and anyone can read it. A company registers to get the
                documents, and registration is automatic — there is no acceptance step here and
                nothing in this application for you to decline one with.
              </em>
            </span>
          </label>
          <label className={visibility === "invited" ? "opt selected" : "opt"}>
            <input
              type="radio"
              name="visibility"
              value="invited"
              required
              checked={visibility === "invited"}
              onChange={() => setVisibility("invited")}
            />
            <span>
              <b>Invited — only suppliers you name</b>
              <em>
                Nothing about the tender is public, including that it exists. Only the organisations
                you invite can see it or answer it.
              </em>
            </span>
          </label>
          <span className="field-hint">
            Once the document pack is published, an open tender cannot be closed back up — the
            notice is already a public record.
          </span>
        </fieldset>

        {error && <div className="full note warn">{error}</div>}

        <div className="full button-row">
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "Creating…" : "Create as a draft"}
          </button>
          <span className="under-button">
            A draft is visible only to your organisation until you open it.
          </span>
        </div>
      </div>
    </form>
  );
}
