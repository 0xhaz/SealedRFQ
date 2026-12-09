"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The half of procurement that happens after the award, which is the half nobody demonstrates.
 *
 * WHY IT IS HERE. The four steps above this end at "payment followed delivery" — one paragraph for
 * everything that happens once the money is actually at stake. That is backwards: the award is a
 * decision taken in an afternoon, and what follows runs for the length of a contract, with two
 * parties who are each other's counterparty and real money moving between them. The sealed-bid
 * story is the interesting one to explain and this is the interesting one to watch.
 *
 * WHAT THE SCRIPT IS FAITHFUL TO. Every transition below is a transaction the contracts actually
 * require, in the order they require it: the supplier submits a deliverable hash to the escrowed
 * job, the buyer accepts with a reason, the adapter releases that milestone's share less retention
 * and opens the next job, and final acceptance pays out the retention and both stakes together.
 * Neither party can perform the other's half — `submit` refuses anyone but the job's provider and
 * `acceptMilestone` refuses anyone but the buyer — which is why the actor is named on every line.
 *
 * WHAT IT IS NOT. An illustration, with round figures chosen to agree with the hero above rather
 * than read off a particular tender. It says so in the caption, as the hero does. The arithmetic
 * is pinned to the contract's own in `test/afterTheAward.test.ts`: the last milestone takes the
 * REMAINDER of the price rather than its own basis points, which is a detail hand-written figures
 * drift away from silently.
 *
 * MOTION, AND WHY IT IS ALSO A CONTROL. It plays by itself, because the page has to show something
 * in a screenshot and in an unattended recording. The milestone chips are real buttons that jump
 * to and pin a state, because a reader who wants to look at milestone 2 should not have to wait
 * for the loop to come round. That makes this focusable and operable, so unlike `HeroRFQ` — which
 * is `aria-hidden` ornament — it carries button semantics and announces its state. Under
 * `prefers-reduced-motion` no timer is ever set and the finished contract is rendered outright.
 */

/** Six-decimal USDC, as the chain holds it. 2.80 USDC is the hero's award. */
const AWARD = 2_800_000n;
const MILESTONE_BPS = [3000, 3000, 4000] as const;
const RETENTION_BPS = 500;

/**
 * Each milestone's gross, with the LAST TAKING THE REMAINDER.
 *
 * Exported for the test that pins it to `milestoneGross` in `lib/v2/delivery`, which is itself a
 * replication of the adapter's `_fundCurrent`. Three shares of a price rarely divide evenly, and
 * the contract gives the rounding dust to the final milestone rather than losing it — so figures
 * computed the obvious way are a few units light and nothing on the page would ever say so.
 */
export function shares(price: bigint, bps: ReadonlyArray<number>): bigint[] {
  const out: bigint[] = [];
  let allocated = 0n;
  for (let i = 0; i < bps.length; i++) {
    const gross =
      i === bps.length - 1 ? price - allocated : (price * BigInt(bps[i] as number)) / 10_000n;
    out.push(gross);
    allocated += gross;
  }
  return out;
}

const GROSS = shares(AWARD, MILESTONE_BPS);
const RETAINED = GROSS.map((g) => (g * BigInt(RETENTION_BPS)) / 10_000n);
const NET = GROSS.map((g, i) => g - (RETAINED[i] as bigint));
const RETENTION_TOTAL = RETAINED.reduce((a, b) => a + b, 0n);

const usdc = (v: bigint) => {
  const s = (Number(v) / 1e6).toFixed(3);
  return s.endsWith("0") ? s.slice(0, -1) : s;
};

/**
 * The script. Two beats per milestone because the two halves are signed by different keys, then
 * one for the settlement that only final acceptance triggers.
 */
type Beat = {
  /** Zero-based milestone, or -1 for the closing settlement. */
  m: number;
  act: "deliver" | "accept" | "settle";
  who: string;
  say: string;
};

const SCRIPT: Beat[] = [
  { m: 0, act: "deliver", who: "Supplier", say: "submits the deliverable hash for milestone 1" },
  { m: 0, act: "accept", who: "Buyer", say: "accepts milestone 1 — escrow releases the payment" },
  { m: 1, act: "deliver", who: "Supplier", say: "submits the deliverable hash for milestone 2" },
  { m: 1, act: "accept", who: "Buyer", say: "accepts milestone 2 — escrow releases the payment" },
  { m: 2, act: "deliver", who: "Supplier", say: "submits the deliverable hash for milestone 3" },
  { m: 2, act: "accept", who: "Buyer", say: "accepts the final milestone" },
  { m: -1, act: "settle", who: "Contract", say: "releases the retention and returns both stakes" },
];

const LAST = SCRIPT.length - 1;

/** Where the loop restarts from when a chip is clicked: the first beat of that milestone. */
const firstBeatOf = (m: number) => SCRIPT.findIndex((b) => b.m === m);

export function AfterTheAward() {
  const [at, setAt] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [reduced, setReduced] = useState(false);

  // Read in an effect rather than during render: `matchMedia` does not exist on the server, and
  // reading it inline makes the first client render disagree with the server's.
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
      setAt(LAST);
      return;
    }
    if (pinned) return;
    const beat = SCRIPT[at] as Beat;
    const t = setTimeout(
      () => setAt((n) => (n >= LAST ? 0 : n + 1)),
      at === LAST ? 3600 : beat.act === "accept" ? 1700 : 1300,
    );
    return () => clearTimeout(t);
  }, [at, pinned, reduced]);

  /*
   * Clicking the milestone already held resumes the loop, because `aria-pressed` promises a
   * toggle and a control that only ever goes one way would be lying about itself. It also means
   * a reader who stopped to look at milestone 2 is never stuck there wondering what broke.
   */
  const jump = useCallback(
    (m: number) => {
      const i = firstBeatOf(m);
      if (i < 0) return;
      if (pinned && SCRIPT[at]?.m === m) {
        setPinned(false);
        return;
      }
      setPinned(true);
      setAt(i);
    },
    [at, pinned],
  );

  const beat = SCRIPT[at] as Beat;
  const settled = beat.act === "settle";
  /** How many milestones have been accepted and paid by now. */
  const paidCount = settled ? 3 : beat.m + (beat.act === "accept" ? 1 : 0);

  const stateOf = (m: number): "paid" | "delivered" | "open" | "waiting" => {
    if (settled || m < beat.m) return "paid";
    if (m > beat.m) return "waiting";
    return beat.act === "accept" ? "paid" : "delivered";
  };

  return (
    <section className="after">
      <h2 className="section-title">After the award, where the money actually moves</h2>
      <p className="story-lede">
        Most procurement software stops at the decision and hands the payment to an ERP. This is the
        part underneath: one escrowed job per milestone, released only against a delivery the buyer
        has accepted, with a slice of every payment held back until the last one lands. Both halves
        are signed by different keys — a supplier cannot accept their own work, and a buyer cannot
        deliver it.
      </p>

      <div className="after-grid">
        <div className="after-ledger">
          <div className="after-head">
            <span>CONTRACT</span>
            <b>{usdc(AWARD)} USDC</b>
          </div>

          <ol className="after-ms">
            {MILESTONE_BPS.map((bps, i) => {
              const st = stateOf(i);
              return (
                <li key={`m${bps}-${i + 1}`} className={`after-m is-${st}`}>
                  <button
                    type="button"
                    className="after-chip"
                    onClick={() => jump(i)}
                    aria-pressed={pinned && beat.m === i}
                    aria-label={`Milestone ${i + 1}, ${bps / 100}% of the contract`}
                  >
                    <span className="after-m-n">M{i + 1}</span>
                    <span className="after-m-pc">{bps / 100}%</span>
                  </button>
                  <div className="after-m-body">
                    <div className="after-bar">
                      <i className="after-bar-fill" />
                      <i className="after-bar-ret" />
                    </div>
                    <div className="after-m-figs">
                      <span className="after-m-state">
                        {st === "paid"
                          ? "accepted · paid"
                          : st === "delivered"
                            ? "delivered · awaiting acceptance"
                            : st === "waiting"
                              ? "not yet opened"
                              : "open"}
                      </span>
                      <b className="mono">
                        {st === "paid" ? `${usdc(NET[i] as bigint)} paid` : `${usdc(GROSS[i] as bigint)} escrowed`}
                      </b>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          <div className={`after-ret ${settled ? "is-released" : ""}`}>
            <span>RETENTION HELD · {RETENTION_BPS / 100}% of each milestone</span>
            <b className="mono">
              {settled ? `${usdc(RETENTION_TOTAL)} released` : usdc(RETAINED.slice(0, paidCount).reduce((a, b) => a + b, 0n))}
            </b>
          </div>
          <div className={`after-ret ${settled ? "is-released" : ""}`}>
            <span>PERFORMANCE STAKE · the supplier&apos;s own money at risk</span>
            <b className="mono">{settled ? "returned" : "held"}</b>
          </div>

          <div className="after-total">
            <span>{settled ? "SETTLED" : "PAID SO FAR"}</span>
            <b>
              {usdc(
                settled
                  ? AWARD
                  : NET.slice(0, paidCount).reduce((a, b) => a + b, 0n),
              )}{" "}
              USDC
            </b>
          </div>

          {settled && <div className="after-stamp">COMPLETED</div>}
        </div>

        <div className="after-side">
          <p className="after-live" aria-live="polite">
            <b>{beat.who}</b> {beat.say}
          </p>

          <ul className="after-notes">
            <li>
              <b>Delivery is a hash, not a promise.</b> The supplier commits to the artefact they
              sent; the buyer checks what they received against it.
            </li>
            <li>
              <b>Silence is not leverage.</b> If the buyer never answers, the acceptance window
              expires and <i>anyone</i> can trigger the release. A supplier who delivered cannot be
              held hostage.
            </li>
            <li>
              <b>Retention has to be earned back.</b> {usdc(RETENTION_TOTAL)} is withheld across the
              three milestones and paid only at final acceptance, alongside the performance stake.
            </li>
            <li>
              <b>The invoice is generated, not typed.</b> Every figure on it was fixed on chain
              before it was drawn up, so it restates the contract rather than asserting anything
              new.
            </li>
          </ul>

          <p className="after-caption">
            Illustrative loop, with the hero&apos;s award above. A real engagement ran this way on
            Arc, one transaction per step. Pick a milestone to hold it there.
          </p>
        </div>
      </div>
    </section>
  );
}
