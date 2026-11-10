import {
  STALE_AFTER_MS,
  ageLabel,
  asFinding,
  isPlatformAgent,
} from "@/lib/v2/agentRecord";
import { requireOrg } from "@/lib/v2/tenant";
import { type AgentWithDelegations, delegationState, listAgents } from "@sealedrfq/db/agents";
import {
  GrantForm,
  RegisterAgentForm,
  ReverifyButton,
  RevokeAllButton,
  RevokeButton,
  RotateForm,
} from "./AgentControls";

export const dynamic = "force-dynamic";

/**
 * Each stored status gets its own wording and its own colour, and an outage is not red. A pass says
 * what it proves, which is provenance, because "verified" next to an agent reads as "approved" and
 * the badge approves nothing.
 */
const OUTCOME: Record<string, { cls: string; label: string; explain: string }> = {
  verified: {
    cls: "p-awarded",
    label: "Provenance verified",
    explain:
      "Every check passed when it was run: the agent is the one it claims to be and its owner controls the key it signs with. That is all it says. It does not say this organisation authorised the agent to do anything.",
  },
  failed: {
    cls: "p-noaward",
    label: "Badge check failed",
    explain: "A check ran and said no. This is a finding about the badge; the failing checks are listed.",
  },
  absent: {
    cls: "p-none",
    label: "No such agent on chain",
    explain: "The registry has no agent with this id. There is no badge to verify, which is different from a badge that fails.",
  },
  unreachable: {
    cls: "p-award",
    label: "Could not check",
    explain:
      "The Concordium node could not be asked. This is an outage, not a finding about the agent: nothing below is a verdict. Verify again when the node answers.",
  },
  unverified: {
    cls: "p-none",
    label: "Not verified",
    explain: "No verification is recorded. It is dropped whenever the badge id or endpoint changes.",
  },
};

const short = (s: string, n = 10) => (s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-4)}` : s);
const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);

function Check({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <div className="note" style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <span className="mono" aria-hidden style={{ fontWeight: 700 }}>
        {ok ? "✓" : "✕"}
      </span>
      <span>
        <b style={{ fontWeight: ok ? 500 : 700 }}>{label}</b>
        {detail && (
          <>
            <br />
            <span className="mono" style={{ fontSize: 10, whiteSpace: "pre-wrap", opacity: 0.75 }}>
              {detail}
            </span>
          </>
        )}
      </span>
      <span className="sr-only">{ok ? "passed" : "failed"}</span>
    </div>
  );
}

function AgentCard({ agent, isAdmin, now }: { agent: AgentWithDelegations; isAdmin: boolean; now: Date }) {
  const outcome = OUTCOME[agent.status] ?? OUTCOME.unverified;
  const finding = asFinding(agent.key_binding);
  const checkedAt = agent.verification_checked_at;
  const age = checkedAt ? now.getTime() - new Date(checkedAt).getTime() : null;
  const stale = age !== null && age > STALE_AFTER_MS;
  const live = agent.delegations.filter((d) => delegationState(d, now) === "active");
  const platform = isPlatformAgent(agent.concordium_agent_id);

  return (
    <div className="panel">
      <div className="head">
        {agent.name}
        <span className="hint">
          {live.length > 0
            ? `${live.length} active delegation${live.length === 1 ? "" : "s"}`
            : "no authority"}
        </span>
      </div>

      {platform && (
        <div className="note">
          This is the <b>platform&rsquo;s own evaluator agent</b>, not a supplier-owned one. It is
          listed so the badge checks have something real to show.
        </div>
      )}

      <div className="kv">
        <span>A2A endpoint</span>
        <b className="mono-sm">{agent.a2a_endpoint ?? "not set"}</b>
      </div>
      <div className="kv">
        <span>Concordium agent id</span>
        <b className="mono-sm">{agent.concordium_agent_id ?? "none"}</b>
      </div>

      {/* ---- Provenance: what the badge says ------------------------------------------- */}
      <div className="head">
        Provenance <span className="hint">the badge</span>
      </div>
      <div className="note">
        <span className={`badge ${outcome.cls}`}>{outcome.label}</span> {outcome.explain}
      </div>
      {finding.reason && <div className="note warn">{finding.reason}</div>}
      {checkedAt && (
        <div className="kv">
          <span>Last verified</span>
          <b title={checkedAt}>
            {ageLabel(checkedAt, now.getTime())}
            <span className="hint"> by this application, from the agent id</span>
          </b>
        </div>
      )}
      {stale && (
        <div className="note warn">
          This result is more than a day old. A badge is a fact about a moment; the key may have
          been revoked since.
        </div>
      )}
      {finding.keyBinding && (
        <>
          <div className="kv">
            <span>Bound key</span>
            <b className="mono-sm" title={finding.claimedKey?.publicKey}>
              {finding.claimedKey ? `${finding.claimedKey.keyType} ${short(finding.claimedKey.publicKey, 12)}` : "unknown"}
            </b>
          </div>
          <div className="kv">
            <span>Binding</span>
            <b className="mono-sm">
              {finding.keyBinding.status}, owned by {short(finding.keyBinding.owner, 8)}
            </b>
          </div>
        </>
      )}
      {agent.card_digest && (
        <div className="kv">
          <span>Card SHA-256</span>
          <b className="mono-sm" title={agent.card_digest}>
            {short(agent.card_digest, 12)}
          </b>
        </div>
      )}
      {finding.checks && finding.checks.length > 0 && (
        <details>
          <summary>
            {finding.checks.filter((c) => !c.ok).length === 0
              ? `All ${finding.checks.length} checks passed`
              : `${finding.checks.filter((c) => !c.ok).length} of ${finding.checks.length} checks failed`}
          </summary>
          {finding.checks.map((c) => (
            <Check key={c.id} ok={c.ok} label={c.label} detail={c.detail} />
          ))}
        </details>
      )}
      <div className="note">
        The status is what this application recorded, not something the database enforces. Anyone
        can re-run the checks from the agent id with <span className="mono-sm">verify-agent.mjs</span>.
      </div>

      {/* ---- Authority: what the organisation allows ----------------------------------- */}
      <div className="head">
        Authority <span className="hint">delegations</span>
      </div>
      {live.length === 0 && (
        <div className="note warn">
          No active delegation. This agent may do nothing for this organisation
          {agent.status === "verified" ? ", however its badge looks" : ""}.
        </div>
      )}
      {agent.delegations.length > 0 && (
        <table className="ledger">
          <thead>
            <tr>
              <th>State</th>
              <th>Allowed</th>
              <th>Scope</th>
              <th>Caps</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {agent.delegations.map((d) => {
              const state = delegationState(d, now);
              return (
                <tr className="row" key={d.id}>
                  <td data-label="State">
                    <span className={`badge ${state === "active" ? "p-awarded" : "p-none"}`}>{state}</span>
                  </td>
                  <td className="mono-sm" data-label="Allowed">
                    {d.allowed_actions.join(", ")}
                  </td>
                  <td className="mono-sm" data-label="Scope" title={d.tender_scope.join("\n")}>
                    {d.tender_scope.length} request{d.tender_scope.length === 1 ? "" : "s"}
                  </td>
                  <td className="mono-sm" data-label="Caps">
                    {Number(d.max_amount)} per action, {Number(d.daily_limit)} per day {d.currency}
                  </td>
                  <td className="mono-sm" data-label="Expires">
                    {d.revoked_at ? `revoked ${day(d.revoked_at)}` : day(d.expires_at)}
                  </td>
                  <td data-label="">{isAdmin && state === "active" && <RevokeButton delegationId={d.id} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {isAdmin && (
        <div style={{ padding: "0 20px 18px" }}>
          <div className="button-row">
            <ReverifyButton agentId={agent.id} />
            <RevokeAllButton agentId={agent.id} live={live.length} />
          </div>
          <GrantForm agentId={agent.id} />
          <RotateForm
            agentId={agent.id}
            name={agent.name}
            endpoint={agent.a2a_endpoint}
            concordiumAgentId={agent.concordium_agent_id}
          />
        </div>
      )}
    </div>
  );
}

export default async function Page({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  // The layout has already run this; a page cannot assume it did, as the inbox notes.
  const { userId, orgId, role } = await requireOrg(org);
  const agents = await listAgents(userId, orgId);
  // Decides which controls are drawn, nothing more. Every action re-checks, and the database's
  // policies are what actually refuse a member.
  const isAdmin = role === "admin";
  const now = new Date();

  return (
    <>
      <section className="desk-head">
        <h2 className="section-title">My agents</h2>
        <p className="desk-head-sub">
          An agent has two separate things said about it. The <b>badge</b> is provenance: this is the
          agent it claims to be, and its owner controls the key it signs with. A <b>delegation</b> is
          authority: what this organisation lets it do, up to which amounts, on which requests, until
          when. A badge is not authority, so a verified agent with no delegation can do nothing here,
          and delegations are bounded and revocable.
        </p>
        <p className="desk-head-sub">
          Delegations are recorded and bounded here. Whether an agent runtime honours them is up to
          what acts for it; nothing on this page enforces them against an agent that ignores them.
        </p>
      </section>

      <div className="grid">
        <div className="col">
          {agents.length === 0 ? (
            <div className="panel">
              <div className="head">No agents</div>
              <div className="note">This organisation has no agents registered.</div>
            </div>
          ) : (
            agents.map((a) => <AgentCard key={a.id} agent={a} isAdmin={isAdmin} now={now} />)
          )}
        </div>
        <div className="right">
          {isAdmin ? (
            <RegisterAgentForm />
          ) : (
            <div className="panel">
              <div className="head">Registering agents</div>
              <div className="note">
                Members can see every agent and what it may do. Registering an agent, granting a
                delegation and revoking one need an organisation administrator.
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
