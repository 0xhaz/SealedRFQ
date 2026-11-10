"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  type AgentResult,
  grantDelegationAction,
  registerAgentAction,
  reverifyAgentAction,
  revokeAllAction,
  revokeDelegationAction,
  updateAgentAction,
} from "./actions";

/** One shape for every control: run, show the refusal if there is one, refresh the page if not. */
function useRun() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AgentResult | null>(null);
  async function run(fn: () => Promise<AgentResult>) {
    setBusy(true);
    setResult(null);
    const r = await fn();
    setBusy(false);
    setResult(r);
    if (r.ok) router.refresh();
  }
  return { busy, result, run };
}

function Outcome({ result }: { result: AgentResult | null }) {
  if (!result) return null;
  if (result.ok) {
    return result.note ? <div className="full note warn">{result.note}</div> : null;
  }
  return (
    <div className="full note warn" role="alert">
      {result.error}
      {result.checks?.map((c) => (
        <div key={c.label}>
          {c.ok ? "passed" : "FAILED"}: {c.label}
          {c.detail ? ` (${c.detail})` : ""}
        </div>
      ))}
    </div>
  );
}

export function RegisterAgentForm() {
  const { busy, result, run } = useRun();
  return (
    <form className="panel" action={(f) => run(() => registerAgentAction(f))}>
      <div className="head">Register or link an agent</div>
      <div className="form" style={{ padding: "0 20px 18px" }}>
        <div className="field">
          <label htmlFor="name">Name</label>
          <input id="name" name="name" required maxLength={120} placeholder="Quoting assistant" />
        </div>
        <div className="field">
          <label htmlFor="concordiumAgentId">Concordium agent id</label>
          <input id="concordiumAgentId" name="concordiumAgentId" required inputMode="numeric" placeholder="1" />
          <span className="field-hint">
            The CIS-8004 token id. The badge is checked from this alone, when you press the button.
          </span>
        </div>
        <div className="field full">
          <label htmlFor="endpoint">A2A endpoint</label>
          <input id="endpoint" name="endpoint" type="url" placeholder="https://agent.example.com/a2a" />
        </div>
        <Outcome result={result} />
        <div className="full button-row">
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "Checking the badge…" : "Verify and register"}
          </button>
          <span className="under-button">
            Registering grants the agent no authority. An agent whose badge fails the check is not
            stored.
          </span>
        </div>
      </div>
    </form>
  );
}

export function ReverifyButton({ agentId }: { agentId: string }) {
  const { busy, result, run } = useRun();
  return (
    <>
      <button type="button" className="btn sm" disabled={busy} onClick={() => run(() => reverifyAgentAction(agentId))}>
        {busy ? "Checking…" : "Verify again"}
      </button>
      {result && !result.ok && <span className="field-err">{result.error}</span>}
    </>
  );
}

export function RevokeButton({ delegationId }: { delegationId: string }) {
  const { busy, result, run } = useRun();
  return (
    <>
      <button type="button" className="btn sm" disabled={busy} onClick={() => run(() => revokeDelegationAction(delegationId))}>
        {busy ? "Revoking…" : "Revoke"}
      </button>
      {result && !result.ok && <span className="field-err">{result.error}</span>}
    </>
  );
}

export function RevokeAllButton({ agentId, live }: { agentId: string; live: number }) {
  const { busy, result, run } = useRun();
  if (live === 0) return null;
  return (
    <>
      <button type="button" className="btn sm" disabled={busy} onClick={() => run(() => revokeAllAction(agentId))}>
        {busy ? "Revoking…" : `Revoke all ${live} active`}
      </button>
      {result && !result.ok && <span className="field-err">{result.error}</span>}
    </>
  );
}

export function RotateForm(props: {
  agentId: string;
  name: string;
  endpoint: string | null;
  concordiumAgentId: string | null;
}) {
  const { busy, result, run } = useRun();
  return (
    <details>
      <summary>Rotate the badge or change the endpoint</summary>
      <form className="form" action={(f) => run(() => updateAgentAction(props.agentId, f))}>
        <input type="hidden" name="name" value={props.name} />
        <div className="field">
          <label htmlFor={`rot-id-${props.agentId}`}>Concordium agent id</label>
          <input id={`rot-id-${props.agentId}`} name="concordiumAgentId" required inputMode="numeric" defaultValue={props.concordiumAgentId ?? ""} />
        </div>
        <div className="field">
          <label htmlFor={`rot-ep-${props.agentId}`}>A2A endpoint</label>
          <input id={`rot-ep-${props.agentId}`} name="endpoint" type="url" defaultValue={props.endpoint ?? ""} />
        </div>
        <span className="field-hint full">
          Changing either discards the recorded verification. The new badge is checked straight
          away and its result, pass or fail, is what the page then shows.
        </span>
        <Outcome result={result} />
        <div className="full button-row">
          <button type="submit" className="btn sm" disabled={busy}>
            {busy ? "Checking…" : "Save and verify"}
          </button>
        </div>
      </form>
    </details>
  );
}

const ACTION_LABELS: [string, string][] = [
  ["read_tender", "Read the tender"],
  ["draft_response", "Draft a response"],
  ["ask_clarification", "Ask a clarifying question"],
  ["submit_response", "Submit a response (commits the organisation)"],
];

export function GrantForm({ agentId }: { agentId: string }) {
  const { busy, result, run } = useRun();
  return (
    <details>
      <summary>Grant a delegation</summary>
      <form className="form" action={(f) => run(() => grantDelegationAction(agentId, f))}>
        <div className="field full">
          <span className="field-label">Allowed actions</span>
          {ACTION_LABELS.map(([v, label]) => (
            <label key={v} style={{ display: "block" }}>
              <input type="checkbox" name="actions" value={v} /> {label}
            </label>
          ))}
        </div>
        <div className="field full">
          <label htmlFor={`g-t-${agentId}`}>Request ids it may act on</label>
          <textarea id={`g-t-${agentId}`} name="tenders" rows={3} required placeholder="One id per line" />
          <span className="field-hint">
            Required. There is no way to allow every tender; widening the scope means listing what
            you are widening to.
          </span>
        </div>
        <div className="field">
          <label htmlFor={`g-c-${agentId}`}>Currency</label>
          <input id={`g-c-${agentId}`} name="currency" defaultValue="USDC" required />
        </div>
        <div className="field">
          <label htmlFor={`g-m-${agentId}`}>Cap per action</label>
          <input id={`g-m-${agentId}`} name="maxAmount" inputMode="decimal" required />
        </div>
        <div className="field">
          <label htmlFor={`g-d-${agentId}`}>Daily limit</label>
          <input id={`g-d-${agentId}`} name="dailyLimit" inputMode="decimal" required />
        </div>
        <div className="field">
          <label htmlFor={`g-e-${agentId}`}>Lasts (days, up to 365)</label>
          <input id={`g-e-${agentId}`} name="expiresInDays" type="number" min={1} max={365} defaultValue={30} required />
        </div>
        <Outcome result={result} />
        <div className="full button-row">
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "Granting…" : "Grant"}
          </button>
          <span className="under-button">
            A grant cannot be edited, only revoked. To change one, revoke it and grant again.
          </span>
        </div>
      </form>
    </details>
  );
}
