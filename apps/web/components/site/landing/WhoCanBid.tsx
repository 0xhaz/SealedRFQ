"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The gate before the gates: who is allowed to bid at all.
 *
 * WHY IT IS HERE. The page described sealed bidding, two award gates and milestone payment, and
 * said nothing whatever about identity — on a product whose distinguishing claim is that the
 * bidders were checked against Concordium before any of it started. A reader could finish the
 * page believing anyone with a wallet can bid.
 *
 * IT COMES BEFORE THE FOUR STEPS because it happens before them. Eligibility is settled while the
 * tender is still open; the rubric and policy gates below decide what may be AWARDED, and this
 * one decides who may play. Folding it in as a fifth step would put it after the award it
 * precedes.
 *
 * THE REFUSALS ARE THE CONTENT. Three of the four rows are rejections, and each names a real
 * error from `ConcordiumQualifier` — `NullifierAlreadyUsed`, `NotQualified`, `QualificationExpired`
 * — rather than a sentence invented for a landing page. The last is the one worth reading twice:
 * eligibility is re-checked at AWARD, because the contract cannot see a revocation, and it refuses
 * the award rather than the reveal so a supplier whose proof lapsed loses the tender and not the
 * deposit they posted while they were still eligible.
 *
 * WHAT THIS SECTION MUST NOT CLAIM, and the reason three caveats are on the page rather than in a
 * footnote:
 *
 *   * Concordium's identity provider 0 on testnet is the TEST issuer and attests without checking
 *     anything. "Testnet identity", never "verified company".
 *   * A residence proof is an attribute of the PERSON SIGNING. It is not evidence that the company
 *     is trading, is solvent, or that the signer may contract for it.
 *   * The nullifier is an HMAC over a server-held secret. The chain enforces that one nullifier is
 *     claimed once per tender; deriving it honestly is the service's job, not the contract's.
 *
 * Those are load-bearing and `test/whoCanBid.test.ts` fails if any of them disappears.
 */

/** Mirrors `QUALIFICATION_POLICY` in `lib/v2/qualification`; the test pins them together. */
const COUNTRIES = ["DK", "FI", "NO", "SE"] as const;

type Row = {
  who: string;
  sub: string;
  ok: boolean;
  /** The contract's own error, or the call that succeeded. */
  verdict: string;
  say: string;
};

const ROWS: Row[] = [
  {
    who: "Nordwind Logistik",
    sub: "holds a current proof",
    ok: true,
    verdict: "commitBid accepted",
    say: "The proof is recorded against the company, and the sealed bid goes in.",
  },
  {
    who: "The same entity, second wallet",
    sub: "a fresh address, the same person behind it",
    ok: false,
    verdict: "NullifierAlreadyUsed",
    say: "Two wallets of one entity produce the same nullifier for this tender, so the second is refused. That is what makes a minimum-bidder rule mean independent bidders rather than independent addresses.",
  },
  {
    who: "An unverified bidder",
    sub: "no proof for this tender",
    ok: false,
    verdict: "NotQualified",
    say: "Refused at commit. A tender that demands a check it cannot perform takes no bids at all, rather than taking them unchecked.",
  },
  {
    who: "A supplier whose proof lapsed",
    sub: "eligible when they bid, not at the award",
    ok: false,
    verdict: "QualificationExpired",
    say: "Checked again when the money moves, because the contract cannot see a revocation. It refuses the award and not the reveal — they lose the tender, not the deposit they posted while they were eligible.",
  },
];

const LAST = ROWS.length - 1;

export function WhoCanBid() {
  const [at, setAt] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [reduced, setReduced] = useState(false);

  // In an effect, not during render: `matchMedia` does not exist on the server, and reading it
  // inline makes the first client render disagree with the server's.
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (reduced) {
      setAt(0);
      return;
    }
    if (pinned) return;
    const t = setTimeout(() => setAt((n) => (n >= LAST ? 0 : n + 1)), at === 0 ? 2600 : 3200);
    return () => clearTimeout(t);
  }, [at, pinned, reduced]);

  /** Clicking the row already held resumes, because `aria-pressed` promises a toggle. */
  const pick = useCallback(
    (i: number) => {
      if (pinned && at === i) {
        setPinned(false);
        return;
      }
      setPinned(true);
      setAt(i);
    },
    [at, pinned],
  );

  const row = ROWS[at] as Row;

  return (
    <section className="gate">
      <h2 className="section-title">Before any of that: who is allowed to bid</h2>
      <p className="story-lede">
        A sealed bid is only worth sealing if the bidders are who they say they are. Before bidding
        opens, a supplier proves on Concordium that the person signing satisfies the buyer&apos;s
        eligibility rule — residence within an accepted set of countries — and the proof discloses
        only that the rule is met. No name, no date of birth, not even which country. Each buyer
        sets the rule for their own tender, and the contract enforces it twice: once when the bid
        is placed, and again when the award is made.
      </p>

      <div className="gate-grid">
        <div className="gate-cred">
          <div className="gate-cred-head">
            <span>CONCORDIUM IDENTITY PROOF</span>
            <b>testnet</b>
          </div>
          <div className="gate-cred-row is-shown">
            <span>Country of residence</span>
            <b className="mono">∈ {COUNTRIES.join(" ")}</b>
          </div>
          {["Name", "Date of birth", "Document number", "Identity provider record"].map((f) => (
            <div className="gate-cred-row" key={f}>
              <span>{f}</span>
              <b className="gate-redact" aria-label="not disclosed">
                ██████████
              </b>
            </div>
          ))}
          <p className="gate-cred-foot">
            Membership of the set, not which country. An attribute of the person signing — not
            evidence the company is trading, is solvent, or that the signer may contract for it.
          </p>
        </div>

        <div className="gate-try">
          <ul className="gate-rows">
            {ROWS.map((r, i) => (
              <li key={r.verdict}>
                <button
                  type="button"
                  className={`gate-row ${i === at ? "is-on" : ""} ${r.ok ? "is-ok" : "is-no"}`}
                  onClick={() => pick(i)}
                  aria-pressed={pinned && i === at}
                >
                  <span className="gate-row-who">
                    <b>{r.who}</b>
                    <i>{r.sub}</i>
                  </span>
                  <span className={`gate-verdict ${r.ok ? "ok" : "no"}`}>
                    {r.ok ? "✓" : "✕"} {r.verdict}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="gate-say" aria-live="polite">
            {row.say}
          </p>
        </div>
      </div>

      <p className="gate-foot">
        Two caveats this page will not bury. Concordium&apos;s identity provider 0 on testnet is the
        test issuer and attests without checking anything, so this is a <b>testnet identity</b> and
        not a verified company. And the nullifier is an HMAC over a server-held secret: the contract
        enforces that one nullifier is claimed once per tender, while deriving it honestly is the
        verifier&apos;s job. <a href="/qualify">The policy, and what it does not establish →</a>
      </p>
    </section>
  );
}
