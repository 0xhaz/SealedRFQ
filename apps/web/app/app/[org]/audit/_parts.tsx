import {
  type EvidenceLink,
  QUALIFICATION,
  RFQ_ONE,
  arcAddressUrl,
  arcEvidenceLinks,
  arcLabel,
  ccdAccountUrl,
  concordiumEvidenceLinks,
} from "@/lib/v2/auditEvidence";
import { agentRegistration } from "@/lib/v2/agentRegistration";
import Link from "next/link";

const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;

/** Why two audit pages exist, said once so both can show it. */
export function TwoViews({ here }: { here: "org" | "tender" }) {
  return (
    <div className="panel">
      <div className="head">
        Which audit is this?<span className="hint">two views, two jobs</span>
      </div>
      <div className="note">
        <b>This page is your organisation's own record.</b> It gathers what your organisation holds
        about its tenders and is visible only to its members. It proves nothing to anyone outside, and
        the hashes and links below are copies of where to look, not a verification.
      </div>
      <div className="note">
        <b>The public check proves a decision to anyone.</b> <code>/audit/&lt;rfq number&gt;</code>{" "}
        needs no account: it re-hashes the published decision memo and compares it with the anchor on
        Arc. It is deliberately not behind a login, and this page does not repeat its check
        {here === "tender" ? " — use the form below to run it." : "."}
      </div>
      <div className="note">
        The cross-chain system evidence (contracts, committee, the agent badge checks) is public too:{" "}
        <Link className="linklike" href="/evidence">
          open the evidence page
        </Link>
        .
      </div>
    </div>
  );
}

/** A GET form, so it works without script and lands on the page that does the real check. */
export function PublicCheckForm({ org }: { org: string }) {
  return (
    <form action={`/app/${org}/audit/check`} method="get" className="button-row">
      <label className="hint" htmlFor="rfq">
        On-chain RFQ number
      </label>
      <input id="rfq" name="rfq" inputMode="numeric" pattern="[1-9][0-9]*" required placeholder="1" />
      <button type="submit" className="btn-nav">
        Open public memo check
      </button>
    </form>
  );
}

function LinkRows({ links }: { links: EvidenceLink[] }) {
  return (
    <>
      {links.map((l) => (
        <div className="kv" key={l.href}>
          <span>
            {l.label} <span className="hint">· {l.network}</span>
          </span>
          <b className="mono">
            <a href={l.href} target="_blank" rel="noreferrer">
              {short(l.value)} ↗
            </a>
          </b>
        </div>
      ))}
    </>
  );
}

/**
 * What this deployment has on chain, with the network on every line.
 *
 * Scoped by the wording, not by the database: nothing links these records to a particular
 * organisation, so presenting them under a tender would assert an attribution nobody recorded.
 */
export function DeploymentEvidence() {
  const ccd = concordiumEvidenceLinks();
  return (
    <>
      <div className="panel">
        <div className="head">
          Arc transactions<span className="hint">{arcLabel}</span>
        </div>
        <div className="note">
          Recorded against {arcLabel} only. A hash here does not resolve on any other chain's
          explorer. These are this deployment's records, made before anything in the application
          could publish a tender, so no request or organisation is recorded against them and they
          are not shown as <i>yours</i>. A tender published from this workspace does carry that
          link, and it appears on the request rather than here.
        </div>
        <LinkRows links={arcEvidenceLinks()} />
        <div className="kv">
          <span>
            First qualification: bidder <span className="hint">· {arcLabel}</span>
          </span>
          <b className="mono">
            <a href={arcAddressUrl(QUALIFICATION.bidder)} target="_blank" rel="noreferrer">
              {short(QUALIFICATION.bidder)} ↗
            </a>
          </b>
        </div>
        <div className="kv">
          <span>Qualification tender · Concordium epoch</span>
          <b>
            tender {QUALIFICATION.tenderId} · epoch {QUALIFICATION.concordiumEpoch}
          </b>
        </div>
        <div className="note">
          Recorded from a real Concordium proof, but on Concordium <b>testnet</b>, whose identity
          provider 0 issues without checking documents. It shows the mechanism works end to end; it is
          not evidence about the supplier's trading status or standing. Tender {RFQ_ONE.id} here is the
          on-chain RFQ number, not a request in this workspace.
        </div>
      </div>

      <div className="panel">
        <div className="head">
          Concordium anchors<span className="hint">Concordium testnet</span>
        </div>
        {agentRegistration && ccd.length > 0 ? (
          <>
            <div className="kv">
              <span>Agent id (CIS-8004)</span>
              <b>{agentRegistration.agentId}</b>
            </div>
            <div className="kv">
              <span>
                Owner <span className="hint">· Concordium testnet</span>
              </span>
              <b className="mono">
                <a href={ccdAccountUrl(agentRegistration.owner)} target="_blank" rel="noreferrer">
                  {agentRegistration.owner.slice(0, 8)}…{agentRegistration.owner.slice(-5)} ↗
                </a>
              </b>
            </div>
            <div className="kv">
              <span>Card hash anchored</span>
              <b className="mono" style={{ fontSize: 10 }}>
                {agentRegistration.cardHash.slice(0, 26)}…
              </b>
            </div>
            <LinkRows links={ccd} />
            <div className="note">
              This lists what was recorded. Whether the card hash still matches the card served at its
              URL, and whether the bound key controls the Arc evaluator role, is re-checked live on
              the public evidence page, not here.
            </div>
          </>
        ) : (
          <div className="note">
            No Concordium agent registration is recorded in this build, so no badge is claimed.
          </div>
        )}
      </div>
    </>
  );
}
