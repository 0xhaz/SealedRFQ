import { Header } from "@/components/site/Header";
import { AfterTheAward } from "@/components/site/landing/AfterTheAward";
import { HeroRFQ } from "@/components/site/landing/HeroRFQ";
import { WhoCanBid } from "@/components/site/landing/WhoCanBid";
import { TrustBoundary } from "@/components/site/landing/TrustBoundary";
import { WhereThisFits } from "@/components/site/landing/WhereThisFits";
import { chain, contracts, explorerAddress } from "@/lib/chain";
import { evidence, evidenceChainName, evidenceIsLive, evidenceTx } from "@/lib/evidence";
import { PAUSE_REASON, isPaused } from "@/lib/siteStatus";
import Link from "next/link";

const FIREWALL_TX = evidence.steps.find((s) => s.status === "0x0")?.tx ?? "";

export default function Home() {
  return (
    <div className="shell">
      <Header />

      <div className={`desk-status ${isPaused ? "paused" : "live"}`}>
        <div className="desk-status-main">
          <span className={`ds-pill ${isPaused ? "paused" : "live"}`}>
            <i /> {isPaused ? "PAUSED" : "LIVE"} · {chain.name.toUpperCase()}
          </span>
          <span className="ds-text">
            {isPaused ? (
              <>
                <b>{PAUSE_REASON.headline}.</b> {PAUSE_REASON.body}
              </>
            ) : (
              <>
                The contracts are deployed on {chain.name} and a complete lifecycle{" "}
                <b>already ran</b> on {evidenceIsLive ? chain.name : evidenceChainName}; every
                transaction is linked below. What this site does today is earlier than that: it
                keeps organisations and requests, and <b>moves no USDC</b>.
              </>
            )}
          </span>
        </div>
      </div>

      <section className="hero">
        <div>
          {/* One clause per line: leaving the breaks to the browser split "Sealed bids. AI /
              scores." and lost the rhythm the line is built on. */}
          <h1>
            <span className="h1-line">Sealed bids.</span>
            <span className="h1-line">AI scores.</span>
            <span className="h1-line">Arc awards.</span>
            <span className="h1-line accent">Suppliers get paid.</span>
          </h1>
          <p className="hero-sub">
            SealedRFQ is sealed-bid procurement for B2B buyers, and the mechanism is built and
            proven on <span className="arc-word">Arc</span>: a full lifecycle ran on-chain — sealed
            bids backed by refundable <span className="arc-word">USDC</span> deposits, an AI
            evaluator scoring against a rubric fixed before bidding opened, an on-chain policy
            refusing an over-budget award, payment released milestone by milestone. Every
            transaction of it is linked below.
          </p>
          <p className="hero-sub">
            What this site offers today is the front of that lifecycle: organisations, RFIs and
            tenders, held in a database. <b>The sealed bid, the award and the escrow have no screen
            here.</b> They live in the contracts, and in the run you can re-check yourself.
          </p>
          <p className="hero-tagline">
            An AI can recommend the winner. <b>Only the contract can award.</b>
          </p>
          <div className="hero-cta">
            <Link className="btn-primary" href="/app">
              ▶ Open the app
            </Link>
            <Link className="btn-outline" href="/evidence">
              Check the evidence
            </Link>
          </div>
          <p className="hero-links">
            <a href={explorerAddress(contracts.RFQRegistry)} target="_blank" rel="noreferrer">
              View the contracts &amp; transaction evidence →
            </a>
          </p>
          <div className="hero-metrics">
            <div className="hm-red">
              <b>{evidence.steps.length}</b>
              <span>
                real Arc txs in one full lifecycle
                {!evidenceIsLive && <> on {evidenceChainName}</>}
              </span>
            </div>
            <div>
              <b>Sealed</b>
              <span>no price is visible until the reveal window</span>
            </div>
            <div>
              <b>On-chain</b>
              <span>award limits the AI cannot cross</span>
            </div>
          </div>
        </div>
        <HeroRFQ />
      </section>

      {/* ---- Who is allowed to bid: the Concordium eligibility gate ----
          Before the lifecycle below, because it happens before it. The two gates in that section
          decide what may be AWARDED; this one decides who may play, and it is settled while the
          tender is still open. */}
      <WhoCanBid />

      {/* ---- One RFQ, sealed bids, two gates, paid by milestone ----
          This section describes the run in the evidence pack, which is why its tenses are mixed
          on purpose: what happened is past, what the immutable contracts enforce is present. The
          one thing it must never do is use the present tense for a step a visitor could take here,
          because none of these four has a screen on this site. */}
      <section className="story">
        <h2 className="section-title">One RFQ. Sealed bids. Two gates. Paid by milestone.</h2>
        <p className="story-lede">
          This is the run in the evidence pack, not a sketch of one. Northwind needed a vendor.
          Three suppliers bid without seeing each other&apos;s prices, the award had to clear two
          gates before any money moved, and payment then followed delivery. Every arrow below
          happened on <span className="arc-word">Arc</span> and resolves in a block explorer — and
          none of it has a screen here: the steps describe the contracts and the transactions they
          produced.
        </p>
        <div className="flow">
          <div className="flow-step">
            <span className="flow-n">STEP 01 · SEALED</span>
            <h3>Bids went on-chain as hashes</h3>
            <p>
              Each supplier posted a commitment and a USDC deposit. A price is unreadable before
              the reveal window because only its hash is stored, and a supplier that never revealed{" "}
              <b>forfeited its deposit</b>.
            </p>
            <div className="gate-verdicts">
              <span className="gv ok">REVEAL ✓</span>
              <span className="gv no">NO-SHOW ✕</span>
            </div>
          </div>

          <div className="flow-step">
            <span className="flow-n">STEP 02 · GATE 1 · AI</span>
            <h3>Bids were scored against a published rubric</h3>
            <p>
              The rubric&apos;s hash is fixed when an RFQ opens, so it cannot be rewritten to fit a
              favoured bid, and the buyer&apos;s terms and requirements are fixed the same way.
              Revealed bids were screened against them automatically; a requirement no bid can
              prove, like a certification, is reported as <b>still needing a human</b> rather than
              quietly passed. The memo is anchored whether it recommends or rejects.
            </p>
            <div className="gate-verdicts">
              <span className="gv no">REJECT ✕</span>
              <span className="gv ok">RECOMMEND →</span>
            </div>
          </div>

          <div className="flow-step is-gate">
            <span className="flow-n">STEP 03 · GATE 2 · ARC</span>
            <h3>The contract decided whether the award was allowed</h3>
            <p>
              Budget cap, minimum bidders, deposit ratio, rubric match and concentration limits are
              enforced inside <span className="mono-sm">award()</span>. In this run an over-budget
              recommendation reverted with <span className="mono-sm">AwardExceedsBudget</span>.
            </p>
            <div className="gate-verdicts">
              <span className="gv no">BLOCK ⛔</span>
              <span className="gv ok">AWARD →</span>
            </div>
            {FIREWALL_TX && (
              <div className="flow-links">
                <a href={evidenceTx(FIREWALL_TX)} target="_blank" rel="noreferrer">
                  Open the real reverted transaction ↗
                  {!evidenceIsLive && <> (on {evidenceChainName})</>}
                </a>
              </div>
            )}
          </div>

          <div className="flow-step">
            <span className="flow-n">STEP 04 · MILESTONES</span>
            <h3>Payment followed delivery</h3>
            <p>
              One escrow job per milestone. The supplier submitted a deliverable hash and the buyer
              accepted or rejected it with a reason. If a buyer goes silent, payment{" "}
              <b>auto-releases</b> — <a href="#after">what that looks like, step by step</a>.
            </p>
            <div className="gate-verdicts">
              <span className="gv ok">ACCEPT ↗</span>
              <span className="gv ok">SILENCE ⏱</span>
            </div>
          </div>
        </div>
      </section>

      {/* ---- After the award: the post-award half, animated ---- */}
      <div id="after">
        <AfterTheAward />
      </div>

      {/* ---- What makes it different ---- */}
      <section className="caps">
        <h2 className="section-title">What makes it different</h2>
        <div className="caps-list">
          <div className="cap-row">
            <h3>
              <i>⛔</i> AI proposes, the contract disposes
            </h3>
            <p>
              Six caps live inside <span className="mono-sm">award()</span>. An AI-recommended bid
              above the published budget is <b>rejected by the contract itself</b>, and the
              evaluator&apos;s recommendation is bound to one winner, so an awarder key cannot
              quietly redirect it to someone else.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>🔒</i> Sealed until the reveal
            </h3>
            <p>
              Commit-reveal bids backed by USDC deposits. In RFP mode the proposal document is
              sealed alongside the price, so neither the number nor the method can be revised after
              rival bids open. Losing bidders are refunded automatically; the winner&apos;s deposit
              becomes a <b>performance stake</b>.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>⏱</i> Neither side can stall the other
            </h3>
            <p>
              Every state has a clock. No award means deposits refund. Buyer silence auto-releases
              payment, so a supplier who delivered is never held hostage by someone who stops
              answering. A missed delivery deadline ends the engagement in the buyer&apos;s favour.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>🔑</i> Least-privilege keys
            </h3>
            <p>
              The evaluator scores but cannot award. The awarder awards but cannot choose. The
              verifier releases payment but can never refund a deposit. Compromising one key does
              not compromise the outcome.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>🧾</i> Audit any award
            </h3>
            <p>
              Every AI decision is anchored as a hash. Re-hash the published memo and compare it
              with the chain: an edited rationale fails the check instead of reading plausibly.
              Rejections are recorded exactly like approvals.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>🪪</i> The agent has an identity you can check
            </h3>
            <p>
              The evaluator is registered as agent 1 in CIS-8004 on Concordium, and its{" "}
              <a href="/.well-known/agent-card.json">agent card</a> carries the Verified by
              Concordium badge. The card is trusted only for where to look: CIS-8 is then asked
              whether that owner owns the key the card names, so a card pointing at somebody
              else&apos;s binding fails. The key it binds is the address holding{" "}
              <span className="mono-sm">EVALUATOR</span> on Arc, so the agent carrying the badge
              is the agent Arc records decisions from. <a href="/evidence">Every check, re-run
              live</a>.
            </p>
          </div>

          <div className="cap-row">
            <h3>
              <i>🤖</i> The agent sells its work over x402
            </h3>
            <p>
              Scoring an RFQ ahead of its own schedule is sold rather than given away. An unpaid
              call returns <span className="mono-sm">HTTP 402</span> with the terms, the caller
              signs a USDC authorisation, and Circle&apos;s facilitator settles it on Arc without an
              API key, an account or an invoice. Reading a memo back and checking it against the
              chain stays <b>free, permanently</b>: a losing bidder must never have to pay to find
              out why they lost.
            </p>
          </div>
          <div className="cap-row">
            <h3>
              <i>💵</i> USDC end to end
            </h3>
            <p>
              Budgets, deposits and payouts are all USDC, which is also the gas on Arc. Buyers fund
              an RFQ in a single signature with ERC-2612 <span className="mono-sm">permit</span>,
              and payouts are pull-only so no recipient can block a milestone.
            </p>
          </div>
        </div>
      </section>

      <WhereThisFits />

      <TrustBoundary />

      {/* ---- Evidence ---- */}
      <section className="runit">
        <div className="runit-card">
          <div>
            <h2>Don&apos;t take our word for it. Open every transaction.</h2>
            <p>
              A complete lifecycle ran on {evidenceIsLive ? chain.name : evidenceChainName}:{" "}
              {evidence.steps.length} transactions from sealed bids to the final milestone,
              including the policy firewall rejecting an AI-recommended over-budget award. Every
              contract ended at a zero balance.
              {!evidenceIsLive && (
                <>
                  {" "}
                  The contracts below are the same code, deployed to {chain.name}; the run itself is
                  linked on {evidenceChainName} because that is where those transactions exist and
                  where their hashes resolve.
                </>
              )}
            </p>
          </div>
          <a
            className="btn-primary big"
            href={explorerAddress(contracts.RFQRegistry)}
            target="_blank"
            rel="noreferrer"
          >
            ▶ OPEN THE EVIDENCE
          </a>
        </div>
      </section>

      <footer className="foot">
        <div className="foot-warn">
          <b>Unaudited software.</b> These contracts have not been through a security audit. They
          hold escrow, so treat the amounts you commit as amounts you could lose, and read the code
          before trusting it with anything that matters.
        </div>
        <span className="foot-label">Contracts on {chain.name}</span>
        <nav className="page-nav">
          {(
            [
              ["RFQRegistry", contracts.RFQRegistry],
              ["SealedRFQAdapter", contracts.SealedRFQAdapter],
              ["AgenticCommerce · ERC-8183", contracts.AgenticCommerce],
              ["ProcurementPolicy", contracts.ProcurementPolicy],
              ["AttestationLog", contracts.AttestationLog],
            ] as const
          ).map(([name, address]) => (
            <a
              key={name}
              className="btn-nav ghost"
              href={explorerAddress(address)}
              target="_blank"
              rel="noreferrer"
              title={address}
            >
              {name} ↗
            </a>
          ))}
        </nav>
      </footer>
    </div>
  );
}
